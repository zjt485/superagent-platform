import type { FastifyInstance } from 'fastify'
import { count, eq, sql } from 'drizzle-orm'
import type { AppContext } from '../context.js'
import { outboxEvents, sessionTurns, tickets } from '../../db/schema.js'
import { unauthorized } from '../../errors.js'
import { constantTimeEqual } from '../../security/tokens.js'

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  let metricsCache: { body: string; expiresAt: number } | null = null

  app.get('/healthz', async () => ({
    status: 'ok',
    uptimeSeconds: Math.round((Date.now() - ctx.startedAt.getTime()) / 1000),
    version: process.env.npm_package_version ?? '0.1.0',
  }))

  app.get('/readyz', async (request, reply) => {
    try {
      await ctx.db.execute(sql`select 1`)
      if (ctx.config.QUEUE_DRIVER === 'redis' && ctx.queue.ping) {
        await ctx.queue.ping()
      }
      return { status: 'ok', database: 'ok', ...(ctx.config.QUEUE_DRIVER === 'redis' ? { redis: 'ok' } : {}) }
    } catch (error) {
      request.log.error({ err: error }, 'readiness check failed')
      reply.code(503)
      return { status: 'degraded', database: 'unavailable' }
    }
  })

  app.get('/metrics', async (request, reply) => {
    if (ctx.config.NODE_ENV === 'production') {
      const auth = request.headers.authorization
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
      if (!token || !constantTimeEqual(token, ctx.config.INTERNAL_TOKEN)) {
        throw unauthorized('内部服务 token 无效')
      }
    }

    const nowMs = Date.now()
    if (metricsCache && metricsCache.expiresAt > nowMs) {
      reply.type('text/plain; version=0.0.4; charset=utf-8')
      return metricsCache.body
    }

    const [runRows, ticketRows, [pending]] = await Promise.all([
      ctx.db
        .select({ status: sessionTurns.status, value: count() })
        .from(sessionTurns)
        .where(eq(sessionTurns.kind, 'execute'))
        .groupBy(sessionTurns.status),
      ctx.db.select({ status: tickets.status, value: count() }).from(tickets).groupBy(tickets.status),
      ctx.db.select({ value: count() }).from(outboxEvents).where(eq(outboxEvents.status, 'pending')),
    ])
    const lines = [
      '# HELP superagent_runs_total Executor turns by status.',
      '# TYPE superagent_runs_total gauge',
      ...runRows.map((row) => `superagent_runs_total{status="${row.status}"} ${Number(row.value)}`),
      '# HELP superagent_tickets_total Tickets by status.',
      '# TYPE superagent_tickets_total gauge',
      ...ticketRows.map((row) => `superagent_tickets_total{status="${row.status}"} ${Number(row.value)}`),
      '# HELP superagent_outbox_pending Pending notification deliveries.',
      '# TYPE superagent_outbox_pending gauge',
      `superagent_outbox_pending ${Number(pending?.value ?? 0)}`,
      '# HELP superagent_up Whether the control plane is up.',
      '# TYPE superagent_up gauge',
      'superagent_up 1',
      '',
    ]
    const body = lines.join('\n')
    metricsCache = { body, expiresAt: nowMs + 10_000 }
    reply.type('text/plain; version=0.0.4; charset=utf-8')
    return body
  })
}
