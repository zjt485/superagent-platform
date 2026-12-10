import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { and, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm'

import type { Database } from '../../db/client.js'
import { actionApprovals, agentSessions, outboxEvents, repos, sessionTurns, tickets } from '../../db/schema.js'
import { newId } from '../../domain/ids.js'
import { setTicketStage } from '../store/tickets.js'
import { removeTicketWorktree } from './worktree.js'

export interface ReapCoreTurnsOptions {
  db: Database
  now: () => Date
  leaseSeconds?: number
  worktreeRoot?: string
  keepWorkspaces?: boolean
}

/**
 * Mark running core turns whose heartbeat expired as `timeout`, expire stale
 * pending action approvals, clean up old terminal ticket worktrees when
 * `!keepWorkspaces`, and move affected tickets to `failed`.
 */
export async function reapStaleCoreTurns(options: ReapCoreTurnsOptions): Promise<number> {
  const at = options.now()
  const leaseSeconds = options.leaseSeconds ?? 120
  const cutoff = new Date(at.getTime() - leaseSeconds * 1000)

  const stale = await options.db
    .select()
    .from(sessionTurns)
    .where(
      and(
        eq(sessionTurns.status, 'running'),
        lt(sql`coalesce(${sessionTurns.heartbeatAt}, ${sessionTurns.startedAt}, ${sessionTurns.createdAt})`, cutoff),
      ),
    )

  let reaped = 0
  for (const turn of stale) {
    const [updated] = await options.db
      .update(sessionTurns)
      .set({
        status: 'timeout',
        error: `Turn 心跳超时（超过 ${leaseSeconds}s 未响应）`,
        endedAt: at,
      })
      .where(and(eq(sessionTurns.id, turn.id), eq(sessionTurns.status, 'running')))
      .returning()
    if (updated === undefined) continue
    reaped += 1

    await options.db
      .update(agentSessions)
      .set({ status: 'idle', updatedAt: at })
      .where(eq(agentSessions.id, turn.sessionId))

    if (turn.ticketId !== null) {
      const [ticket] = await options.db.select().from(tickets).where(eq(tickets.id, turn.ticketId))
      if (ticket !== undefined && ticket.stage === 'working') {
        await setTicketStage(options.db, ticket.id, 'failed', at)
        if (ticket.channelId !== null) {
          await options.db
            .insert(outboxEvents)
            .values({
              id: newId(),
              projectId: ticket.projectId,
              channelId: ticket.channelId,
              kind: 'failed',
              dedupeKey: `timeout:${turn.id}`,
              payload: {
                text: `工单「${ticket.title}」（${ticket.shortName ?? ticket.id.slice(0, 8)}）执行超时，已标记为失败，可发送 /retry 重试。`,
              },
              status: 'pending',
              nextAttemptAt: at,
              createdAt: at,
            })
            .onConflictDoNothing({ target: outboxEvents.dedupeKey })
        }
      }
    }
  }

  // Expire stale pending tool approvals past their expiresAt deadline.
  const expiredApprovals = await options.db
    .select()
    .from(actionApprovals)
    .where(and(eq(actionApprovals.status, 'pending'), isNotNull(actionApprovals.expiresAt), lt(actionApprovals.expiresAt, at)))
    .limit(50)

  for (const approval of expiredApprovals) {
    const [marked] = await options.db
      .update(actionApprovals)
      .set({ status: 'expired' })
      .where(and(eq(actionApprovals.id, approval.id), eq(actionApprovals.status, 'pending')))
      .returning()
    if (!marked) continue

    await options.db
      .update(sessionTurns)
      .set({ status: 'timeout', error: '操作审批超时已过期', endedAt: at })
      .where(and(eq(sessionTurns.id, approval.turnId), eq(sessionTurns.status, 'waiting_approval')))

    const [ticket] = await options.db.select().from(tickets).where(eq(tickets.id, approval.ticketId))
    if (ticket && ticket.stage === 'waiting_approval') {
      await setTicketStage(options.db, ticket.id, 'failed', at)
    }
  }

  // Clean up old terminal ticket worktrees when KEEP_WORKSPACES is false.
  if (options.worktreeRoot && options.keepWorkspaces === false) {
    const worktreeCutoff = new Date(at.getTime() - 24 * 3_600_000)
    const oldTickets = await options.db
      .select({
        id: tickets.id,
        projectId: tickets.projectId,
        worktreePath: tickets.worktreePath,
      })
      .from(tickets)
      .where(
        and(
          inArray(tickets.stage, ['done', 'cancelled']),
          isNotNull(tickets.worktreePath),
          lt(tickets.endedAt, worktreeCutoff),
        ),
      )
      .limit(20)

    for (const item of oldTickets) {
      if (!item.worktreePath || !existsSync(item.worktreePath)) {
        await options.db.update(tickets).set({ worktreePath: null }).where(eq(tickets.id, item.id))
        continue
      }
      const [repo] = await options.db.select().from(repos).where(eq(repos.projectId, item.projectId))
      const mirrorDir = join(options.worktreeRoot, 'projects', item.projectId, 'repo.git')
      if (repo && existsSync(mirrorDir)) {
        await removeTicketWorktree({ mirrorDir, worktreeDir: item.worktreePath, force: true }).catch(() => {})
      } else {
        await rm(item.worktreePath, { recursive: true, force: true }).catch(() => {})
      }
      await options.db.update(tickets).set({ worktreePath: null }).where(eq(tickets.id, item.id))
    }
  }

  return reaped
}
