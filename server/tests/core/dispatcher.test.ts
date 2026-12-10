import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import { openTestDatabase } from '../helpers/db.js'
import type { DatabaseHandle } from '../../src/db/client.js'
import {
  agentSessions,
  channels,
  outboxEvents,
  projects,
  reports,
  sessionTurns,
  ticketInputs,
  tickets,
  users,
} from '../../src/db/schema.js'
import { newId } from '../../src/domain/ids.js'
import { DEFAULT_MODEL_CONFIG, DEFAULT_POLICY } from '../../src/domain/policy.js'
import { insertTicket } from '../../src/core/store/tickets.js'
import { insertTurn } from '../../src/core/store/turns.js'
import { insertTicketInput } from '../../src/core/store/inputs.js'
import { dispatchOnce } from '../../src/core/worker/dispatcher.js'
import { FakeExecutor } from '../../src/core/worker/fake-executor.js'
import { RuntimeExecutor } from '../../src/core/worker/runtime-executor.js'
import type { ExecutorTurnPacket, TurnRuntime, TurnRuntimeInput, TurnRuntimeResult } from '../../src/core/agent/types.js'

let handle: DatabaseHandle

beforeAll(async () => {
  handle = await openTestDatabase()
})

afterAll(async () => {
  await handle.close()
})

async function seedTurn() {
  const userId = newId()
  const projectId = newId()
  const channelId = newId()
  await handle.db.insert(users).values({ id: userId, name: 'Alice' })
  await handle.db.insert(projects).values({
    id: projectId,
    name: 'Demo',
    slug: `demo-${projectId.slice(0, 8)}`,
    ownerId: userId,
    status: 'active',
    policyJson: DEFAULT_POLICY,
    modelConfig: DEFAULT_MODEL_CONFIG,
  })
  await handle.db.insert(channels).values({
    id: channelId,
    projectId,
    provider: 'feishu',
    externalChatId: `chat-${channelId.slice(0, 8)}`,
    status: 'active',
    config: {},
  })
  const at = new Date('2026-11-22T00:00:00Z')
  const ticket = await insertTicket(handle.db, {
    id: newId(),
    projectId,
    channelId,
    threadKey: `thread-${projectId.slice(0, 6)}`,
    title: 'Fix login',
    body: 'details',
    shortName: `t-${projectId.slice(0, 6)}`,
    stage: 'queued',
    at,
  })
  const sessionId = newId()
  await handle.db.insert(agentSessions).values({
    id: sessionId,
    projectId,
    role: 'executor',
    ticketId: ticket.id,
    status: 'idle',
  })
  const input = await insertTicketInput(handle.db, {
    id: newId(),
    projectId,
    ticketId: ticket.id,
    source: 'trigger',
    kind: 'message',
    text: '修复登录页',
    isPerson: true,
    at,
  })
  const turn = await insertTurn(handle.db, {
    id: newId(),
    projectId,
    sessionId,
    ticketId: ticket.id,
    seq: 1,
    inputIds: [input.id],
    at,
  })
  return { projectId, channelId, ticket, sessionId, turn, input }
}

class FakeRuntime implements TurnRuntime {
  readonly name = 'fake'
  calls: TurnRuntimeInput[] = []
  async run(input: TurnRuntimeInput): Promise<TurnRuntimeResult> {
    this.calls.push(input)
    return { output: { status: 'ready', summary: 'runtime done', changedFiles: ['src/a.ts'] }, tokens: 3, cost: 0 }
  }
}

describe('core dispatcher', () => {
  it('runs a ready turn, records a report and opens the review stage', async () => {
    const { projectId, ticket, turn, input } = await seedTurn()
    const executor = new FakeExecutor(() => ({
      status: 'ready',
      summary: 'opened a PR',
      changedFiles: ['src/login.ts'],
      tokens: 12,
    }))

    expect(await dispatchOnce({ db: handle.db, executor, now: () => new Date('2026-11-22T00:01:00Z') })).toBe(true)

    const [finished] = await handle.db.select().from(sessionTurns).where(eq(sessionTurns.id, turn.id))
    expect(finished?.status).toBe('succeeded')
    const [stored] = await handle.db.select().from(tickets).where(eq(tickets.id, ticket.id))
    expect(stored?.stage).toBe('review')
    expect(await handle.db.select().from(reports).where(eq(reports.ticketId, ticket.id))).toHaveLength(1)
    expect(await handle.db.select().from(outboxEvents).where(eq(outboxEvents.projectId, projectId))).toHaveLength(1)
    const [delivered] = await handle.db.select().from(ticketInputs).where(eq(ticketInputs.id, input.id))
    expect(delivered?.deliveredTurnId).toBe(turn.id)
  })

  it('moves a waiting plan to plan_review and a thrown executor to failed', async () => {
    const planned = await seedTurn()
    const planExecutor = new FakeExecutor(() => ({
      status: 'waiting',
      summary: 'plan ready',
      plan: '1. change timeout',
    }))
    await dispatchOnce({ db: handle.db, executor: planExecutor, now: () => new Date('2026-11-22T00:02:00Z') })
    const [plannedTicket] = await handle.db.select().from(tickets).where(eq(tickets.id, planned.ticket.id))
    expect(plannedTicket?.stage).toBe('plan_review')

    const failed = await seedTurn()
    const badExecutor = new FakeExecutor(() => {
      throw new Error('model exploded')
    })
    await dispatchOnce({ db: handle.db, executor: badExecutor, now: () => new Date('2026-11-22T00:03:00Z') })
    const [failedTicket] = await handle.db.select().from(tickets).where(eq(tickets.id, failed.ticket.id))
    expect(failedTicket?.stage).toBe('failed')
    const [failedTurn] = await handle.db.select().from(sessionTurns).where(eq(sessionTurns.id, failed.turn.id))
    expect(failedTurn?.status).toBe('failed')
  })

  it('persists branch and PR after delivering a ready report', async () => {
    const { ticket } = await seedTurn()
    const delivery = {
      async deliver() {
        return { branch: 'agent/t-deliver', prUrl: 'https://github.com/demo/pull/1', committed: true }
      },
    }
    await dispatchOnce({
      db: handle.db,
      executor: new FakeExecutor(() => ({ status: 'ready', summary: 'done', changedFiles: ['a.ts'] })),
      now: () => new Date('2026-11-22T00:05:00Z'),
      delivery,
    })
    const [stored] = await handle.db.select().from(tickets).where(eq(tickets.id, ticket.id))
    expect(stored?.stage).toBe('review')
    expect(stored?.branch).toBe('agent/t-deliver')
    expect(stored?.prUrl).toBe('https://github.com/demo/pull/1')
    const [report] = await handle.db.select().from(reports).where(eq(reports.ticketId, ticket.id))
    expect(report?.prUrl).toBe('https://github.com/demo/pull/1')
  })

  it('builds the executor packet for a real runtime', async () => {
    const { ticket } = await seedTurn()
    const runtime = new FakeRuntime()
    await dispatchOnce({
      db: handle.db,
      executor: new RuntimeExecutor(runtime),
      now: () => new Date('2026-11-22T00:04:00Z'),
      worktreeRoot: '/tmp/superagent-test',
    })

    const input = runtime.calls[0]
    const packet = input?.packet as ExecutorTurnPacket
    expect(packet.role).toBe('executor')
    expect(packet.ticket.title).toBe('Fix login')
    expect(packet.ticket.body).toBe('details')
    expect(packet.inputs[0]?.text).toBe('修复登录页')
    expect(input?.prompt).toContain('Fix login')
    expect(input?.workspace).toContain(ticket.id)
    const [stored] = await handle.db.select().from(tickets).where(eq(tickets.id, ticket.id))
    expect(stored?.stage).toBe('review')
  })

  it('automatically queues a continuation turn when executor reports progress', async () => {
    const { ticket } = await seedTurn()

    const first = await dispatchOnce({
      db: handle.db,
      executor: new FakeExecutor(() => ({ status: 'progress', summary: 'halfway done' })),
      now: () => new Date('2026-11-22T00:05:00Z'),
    })
    expect(first).toBe(true)

    const [mid] = await handle.db.select().from(tickets).where(eq(tickets.id, ticket.id))
    expect(mid?.stage).toBe('working')

    const second = await dispatchOnce({
      db: handle.db,
      executor: new FakeExecutor(() => ({ status: 'ready', summary: 'all done', changedFiles: ['a.rs'] })),
      now: () => new Date('2026-11-22T00:06:00Z'),
    })
    expect(second).toBe(true)

    const [done] = await handle.db.select().from(tickets).where(eq(tickets.id, ticket.id))
    expect(done?.stage).toBe('review')
  })
})
