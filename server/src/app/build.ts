import { existsSync } from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import { ZodError } from 'zod'
import type { AppContext } from './context.js'
import { AppError, errorBody, rateLimited } from '../errors.js'
import { userBySession } from '../services/auth.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerInviteRoutes } from './routes/invites.js'
import { registerJoinRoutes } from './routes/join.js'
import { registerRepoRoutes } from './routes/repo.js'
import { registerChannelRoutes } from './routes/channels.js'
import { registerTicketRoutes } from './routes/tickets.js'
import { registerWebhookRoutes } from './routes/webhooks.js'
import { registerInternalRoutes } from './routes/internal.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerBotRoutes } from './routes/bots.js'
import { registerRoomRoutes } from './routes/rooms.js'
import { registerApprovalRoutes } from './routes/approvals.js'
import { registerConnectorRoutes } from './routes/connectors.js'
import { registerRoutineRoutes } from './routes/routines.js'
import { registerDesktopRoutes } from './routes/desktop.js'
import { registerWorkbenchRoutes } from './routes/workbench.js'

const SPA_PREFIXES = ['/v1', '/webhooks', '/internal', '/healthz', '/readyz', '/metrics']

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.log as unknown as FastifyBaseLogger,
    trustProxy: ctx.config.TRUST_PROXY,
    bodyLimit: 4 * 1024 * 1024,
    // Signed join/invite tokens are longer than Fastify's default 100 chars.
    routerOptions: { maxParamLength: 2048 },
  })

  app.decorateRequest('user', null)
  app.decorateRequest('rawBody', null)

  await app.register(cookie)
  await app.register(rateLimit, {
    global: true,
    max: 600,
    timeWindow: '1 minute',
    allowList: [],
  })

  // Keep the raw payload for webhook signatures while still handing routes a
  // parsed JSON object.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
    request.rawBody = raw
    try {
      const text = raw.toString('utf8')
      done(null, text ? JSON.parse(text) : {})
    } catch (error) {
      done(error as Error)
    }
  })
  app.addContentTypeParser(['text/xml', 'application/xml'], { parseAs: 'buffer' }, (request, body, done) => {
    const raw = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
    request.rawBody = raw
    done(null, raw.toString('utf8'))
  })
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body.trim() : ''
    if (!text) return done(null, {})
    try {
      done(null, JSON.parse(text))
    } catch {
      done(null, text)
    }
  })

  let publicOrigin: string | null = null
  try {
    publicOrigin = new URL(ctx.config.PUBLIC_BASE_URL).origin
  } catch {
    publicOrigin = null
  }

  app.addHook('onRequest', async (request) => {
    const token = request.cookies?.sa_session
    if (token) {
      request.user = await userBySession(ctx, token)
    }
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    if (unsafe && request.url.startsWith('/v1/') && request.cookies?.sa_session) {
      const header = request.headers['x-superagent-csrf']
      let sameOrigin = false
      const origin = request.headers.origin
      if (origin) {
        try {
          const originUrl = new URL(origin)
          sameOrigin =
            ctx.config.NODE_ENV === 'production' && publicOrigin
              ? originUrl.origin === publicOrigin
              : originUrl.origin === publicOrigin || originUrl.host === request.headers.host
        } catch {
          sameOrigin = false
        }
      }
      if (header !== '1' && !sameOrigin) throw new AppError(403, 'forbidden', 'CSRF 校验失败，请刷新页面重试')
    }
  })

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff')
    reply.header('x-frame-options', 'DENY')
    reply.header('referrer-policy', 'no-referrer')
    if (!reply.hasHeader('content-security-policy')) {
      reply.header(
        'content-security-policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
      )
    }
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()')
    if (ctx.config.PUBLIC_BASE_URL.startsWith('https://')) {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains')
    }
    if (request.url.startsWith('/v1/') && !reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store')
    }
    return payload
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 400) {
        request.log.warn({ code: error.code, statusCode: error.statusCode, message: error.message }, 'request error')
      }
      reply.code(error.statusCode).send(errorBody(error))
      return
    }
    if (error instanceof ZodError) {
      reply.code(400).send({
        error: {
          code: 'bad_request',
          message: '请求参数不合法',
          details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      })
      return
    }
    const statusCode = (error as { statusCode?: number }).statusCode
    if (statusCode === 429) {
      reply.code(429).send(errorBody(rateLimited()))
      return
    }
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      reply.code(statusCode).send({
        error: {
          code: 'bad_request',
          message: statusCode === 413 ? '请求体过大' : '请求参数或格式不合法',
        },
      })
      return
    }
    request.log.error({ err: error }, 'unhandled request error')
    reply.code(500).send({ error: { code: 'internal', message: '服务器内部错误' } })
  })

  registerHealthRoutes(app, ctx)
  registerAuthRoutes(app, ctx)
  registerProjectRoutes(app, ctx)
  registerInviteRoutes(app, ctx)
  registerJoinRoutes(app, ctx)
  registerRepoRoutes(app, ctx)
  registerChannelRoutes(app, ctx)
  registerTicketRoutes(app, ctx)
  registerBotRoutes(app, ctx)
  registerRoomRoutes(app, ctx)
  registerApprovalRoutes(app, ctx)
  registerConnectorRoutes(app, ctx)
  registerRoutineRoutes(app, ctx)
  registerDesktopRoutes(app, ctx)
  registerWorkbenchRoutes(app, ctx)
  registerWebhookRoutes(app, ctx)
  registerInternalRoutes(app, ctx)

  const distDir = path.resolve(process.cwd(), ctx.config.WEB_DIST_DIR)
  const hasWeb = ctx.config.SERVE_WEB && existsSync(path.join(distDir, 'index.html'))
  if (hasWeb) {
    // `@fastify/static` registers the directory index route itself, so `/` is
    // deliberately not declared twice.
    await app.register(fastifyStatic, { root: distDir, wildcard: false, index: ['index.html'] })
  } else {
    app.get('/', async () => ({
      name: ctx.config.APP_NAME,
      version: '0.1.0',
      message: 'Superagent 控制台尚未构建。运行 pnpm --filter @superagent/web build 后重启，或使用 Vite 开发服务器。',
      api: '/v1/session',
    }))
  }

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0] ?? request.url
    const isApi = SPA_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
    const looksLikeAsset = /\.[a-zA-Z0-9]{1,8}$/.test(pathname)
    if (!isApi && !looksLikeAsset && hasWeb && request.method === 'GET') {
      return reply.sendFile('index.html')
    }
    return reply.code(404).send({ error: { code: 'not_found', message: '资源不存在' } })
  })

  return app
}
