import { and, desc, eq, isNull } from 'drizzle-orm'

import type { Database } from '../db/client.js'
import { actionApprovals, mandates, outboxEvents, sessionTurns, tickets, type TicketRow } from '../db/schema.js'
import { newId } from '../domain/ids.js'
import type { ParsedCommand } from '../domain/intake.js'
import { atLeast, type MemberRole } from '../domain/status.js'
import { nextStage } from './domain/stage.js'
import type { TicketStage } from './domain/types.js'
import { insertTicketInput } from './store/inputs.js'
import { ensureExecutorSession } from './store/sessions.js'
import { setTicketStage } from './store/tickets.js'
import { insertTurn, nextTurnSeq } from './store/turns.js'
import { getTicketDiff, mergeTicketDelivery, type CoreContext } from './operations.js'
import { decideActionApproval } from '../services/approvals.js'

export interface CoreCommandInput {
  db: Database
  projectId: string
  channelId: string | null
  threadKey: string
  role: MemberRole | null
  command: ParsedCommand
  at: Date
  dedupeKey?: string
  actor?: { id: string; name: string; isAdmin?: boolean }
  ctx?: CoreContext
}

export interface CoreCommandResult {
  action: 'command' | 'ignored'
  reply?: string
  reason?: string
}

async function ticketsForThread(input: CoreCommandInput): Promise<TicketRow[]> {
  const arg = input.command.arg?.trim()
  if (arg) {
    const byShort = await input.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.projectId, input.projectId), eq(tickets.shortName, arg.toLowerCase())))
      .orderBy(desc(tickets.updatedAt))
    if (byShort.length > 0) return byShort
  }

  const conditions = [
    eq(tickets.projectId, input.projectId),
    eq(tickets.threadKey, input.threadKey),
    input.channelId === null ? isNull(tickets.channelId) : eq(tickets.channelId, input.channelId),
  ]
  const inThread = await input.db.select().from(tickets).where(and(...conditions)).orderBy(desc(tickets.updatedAt))
  if (inThread.length > 0) return inThread

  // Providers without native threads (e.g. WeCom) issue a fresh threadKey per
  // message; fall back to the latest ticket in the same bound channel.
  if (input.channelId !== null) {
    return input.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.projectId, input.projectId), eq(tickets.channelId, input.channelId)))
      .orderBy(desc(tickets.updatedAt))
      .limit(5)
  }
  return []
}

async function reply(input: CoreCommandInput, ticketId: string | null, text: string): Promise<void> {
  void ticketId
  if (input.channelId === null) return
  await input.db
    .insert(outboxEvents)
    .values({
      id: newId(),
      projectId: input.projectId,
      channelId: input.channelId,
      kind: 'command',
      dedupeKey: input.dedupeKey ?? `cmd:${newId()}`,
      payload: { text },
      status: 'pending',
      nextAttemptAt: input.at,
      createdAt: input.at,
    })
    .onConflictDoNothing({ target: outboxEvents.dedupeKey })
}

/** Deterministic commands over the core ticket model. */
export async function handleCoreCommand(input: CoreCommandInput): Promise<CoreCommandResult> {
  const rows = await ticketsForThread(input)
  const ticket = rows[0]

  if (input.command.name === 'unknown') return { action: 'ignored', reason: 'unknown_command' }
  if (!atLeast(input.role, 'viewer')) return { action: 'ignored', reason: 'not_member' }

  if (input.command.name === 'help') {
    const helpText = '命令：/status /diff /approve /reject /merge /retry /cancel'
    await reply(input, ticket?.id ?? null, helpText)
    return { action: 'command', reply: helpText }
  }

  if (input.command.name === 'status') {
    const text =
      ticket === undefined
        ? '当前线程没有工单。'
        : `${ticket.shortName ?? ticket.id} · ${ticket.stage ?? 'unknown'} · ${ticket.title}${ticket.prUrl ? `\nPR：${ticket.prUrl}` : ''}`
    await reply(input, ticket?.id ?? null, text)
    return { action: 'command', reply: text }
  }

  if (ticket === undefined) {
    await reply(input, null, '当前线程没有可操作的工单。')
    return { action: 'command', reply: 'no_ticket' }
  }

  if (input.command.name === 'diff') {
    const deps = input.ctx ?? ({ db: input.db } as CoreContext)
    const info = await getTicketDiff(deps, input.projectId, ticket.id)
    const body = info.diffStat
      ? `📋 ${ticket.shortName ?? ticket.id} 改动概览${info.branch ? ` (${info.branch})` : ''}：\n${info.diffStat}${info.diff ? `\n\n\`\`\`diff\n${info.diff.slice(0, 1800)}\n\`\`\`` : ''}${info.prUrl ? `\nPR：${info.prUrl}` : ''}`
      : `${ticket.shortName ?? ticket.id} 暂无代码 Diff${info.prUrl ? `（PR：${info.prUrl}）` : ''}。`
    await reply(input, ticket.id, body)
    return { action: 'command', reply: body }
  }

  const stage = (ticket.stage ?? 'queued') as TicketStage

  if (input.command.name === 'approve') {
    if (!atLeast(input.role, 'maintainer')) return { action: 'ignored', reason: 'insufficient_role' }
    if (stage === 'waiting_approval' && input.ctx && input.actor) {
      const [pendingApproval] = await input.db
        .select()
        .from(actionApprovals)
        .where(and(eq(actionApprovals.projectId, input.projectId), eq(actionApprovals.ticketId, ticket.id), eq(actionApprovals.status, 'pending')))
        .orderBy(desc(actionApprovals.createdAt))
        .limit(1)
      if (pendingApproval) {
        await decideActionApproval(
          input.ctx,
          input.projectId,
          pendingApproval.id,
          { id: input.actor.id, name: input.actor.name, isAdmin: Boolean(input.actor.isAdmin) },
          { decision: 'approved' },
        )
        const msg = `✅ 已批准 ${ticket.shortName ?? ticket.id} 的待审操作「${pendingApproval.title}」，Bot 已继续执行。`
        await reply(input, ticket.id, msg)
        return { action: 'command', reply: msg }
      }
    }
    if (stage !== 'plan_review') {
      await reply(input, ticket.id, '当前工单不在计划审批或工具审批阶段。')
      return { action: 'command', reply: 'not_plan_review' }
    }
    const approval = await insertTicketInput(input.db, {
      id: newId(),
      projectId: input.projectId,
      ticketId: ticket.id,
      source: 'approval',
      kind: 'approval',
      text: 'approved',
      isPerson: true,
      at: input.at,
    })
    const sessionId = await ensureExecutorSession(input.db, input.projectId, ticket.id, input.at)
    const seq = await nextTurnSeq(input.db, ticket.id)
    await insertTurn(input.db, {
      id: newId(),
      projectId: input.projectId,
      sessionId,
      ticketId: ticket.id,
      seq,
      inputIds: [approval.id],
      at: input.at,
    })
    await input.db
      .update(tickets)
      .set({ planApprovedAt: input.at, updatedAt: input.at })
      .where(eq(tickets.id, ticket.id))
    await setTicketStage(input.db, ticket.id, nextStage('plan_review', { type: 'approve' }), input.at)
    await reply(input, ticket.id, `已批准 ${ticket.shortName ?? ticket.id} 的计划，下一回合继续。`)
    return { action: 'command', reply: 'approved' }
  }

  if (input.command.name === 'reject') {
    if (!atLeast(input.role, 'maintainer')) return { action: 'ignored', reason: 'insufficient_role' }
    if (!input.ctx || !input.actor) {
      await reply(input, ticket.id, '当前上下文不支持拒绝工具审批，请在工作台审批收件箱操作。')
      return { action: 'command', reply: 'reject_unavailable' }
    }
    const [pendingApproval] = await input.db
      .select()
      .from(actionApprovals)
      .where(and(eq(actionApprovals.projectId, input.projectId), eq(actionApprovals.ticketId, ticket.id), eq(actionApprovals.status, 'pending')))
      .orderBy(desc(actionApprovals.createdAt))
      .limit(1)
    if (!pendingApproval) {
      await reply(input, ticket.id, `${ticket.shortName ?? ticket.id} 当前没有待人工审批的高风险操作。`)
      return { action: 'command', reply: 'no_pending_approval' }
    }
    const reason = input.command.arg && input.command.arg.toLowerCase() !== ticket.shortName?.toLowerCase() ? input.command.arg : undefined
    await decideActionApproval(
      input.ctx,
      input.projectId,
      pendingApproval.id,
      { id: input.actor.id, name: input.actor.name, isAdmin: Boolean(input.actor.isAdmin) },
      { decision: 'rejected', ...(reason ? { comment: reason } : {}) },
    )
    const msg = `🛑 已拒绝 ${ticket.shortName ?? ticket.id} 的操作「${pendingApproval.title}」。`
    await reply(input, ticket.id, msg)
    return { action: 'command', reply: msg }
  }

  if (input.command.name === 'merge') {
    if (!atLeast(input.role, 'maintainer')) return { action: 'ignored', reason: 'insufficient_role' }
    if (!input.ctx || !input.actor) {
      await reply(input, ticket.id, '当前上下文不支持执行合并。')
      return { action: 'command', reply: 'merge_unavailable' }
    }
    try {
      const merged = await mergeTicketDelivery(input.ctx, input.projectId, ticket.id, {
        id: input.actor.id,
        name: input.actor.name,
      })
      const msg = `✅ ${merged.message}${merged.sha ? ` (${merged.sha.slice(0, 7)})` : ''}`
      await reply(input, ticket.id, msg)
      return { action: 'command', reply: msg }
    } catch (error) {
      const msg = `⚠️ 合并失败：${error instanceof Error ? error.message : String(error)}`
      await reply(input, ticket.id, msg)
      return { action: 'command', reply: msg }
    }
  }

  if (input.command.name === 'cancel') {
    if (!atLeast(input.role, 'maintainer')) return { action: 'ignored', reason: 'insufficient_role' }
    await input.db
      .update(mandates)
      .set({ revokedAt: input.at })
      .where(and(eq(mandates.ticketId, ticket.id), isNull(mandates.revokedAt)))
    await setTicketStage(input.db, ticket.id, 'cancelled', input.at)
    await input.db
      .update(sessionTurns)
      .set({ status: 'cancelled', endedAt: input.at })
      .where(and(eq(sessionTurns.ticketId, ticket.id), eq(sessionTurns.status, 'queued')))
    await input.db
      .update(sessionTurns)
      .set({ cancelRequestedAt: input.at })
      .where(and(eq(sessionTurns.ticketId, ticket.id), eq(sessionTurns.status, 'running')))
    await reply(input, ticket.id, `已取消 ${ticket.shortName ?? ticket.id}。`)
    return { action: 'command', reply: 'cancelled' }
  }

  if (input.command.name === 'retry') {
    if (!atLeast(input.role, 'maintainer')) return { action: 'ignored', reason: 'insufficient_role' }
    if (stage !== 'failed' && stage !== 'blocked') {
      await reply(input, ticket.id, '只有 failed / blocked 工单可以重试。')
      return { action: 'command', reply: 'not_retryable' }
    }
    const sessionId = await ensureExecutorSession(input.db, input.projectId, ticket.id, input.at)
    const seq = await nextTurnSeq(input.db, ticket.id)
    await insertTurn(input.db, {
      id: newId(),
      projectId: input.projectId,
      sessionId,
      ticketId: ticket.id,
      seq,
      inputIds: [],
      at: input.at,
    })
    await setTicketStage(input.db, ticket.id, nextStage(stage, { type: 'retry' }), input.at)
    await reply(input, ticket.id, `已重新排队 ${ticket.shortName ?? ticket.id}。`)
    return { action: 'command', reply: 'retried' }
  }

  return { action: 'ignored', reason: 'unhandled_command' }
}
