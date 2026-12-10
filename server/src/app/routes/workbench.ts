import { and, count, desc, eq, inArray, isNotNull, max, sql, sum } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import type { AppContext } from '../context.js'
import {
  actionApprovals,
  bots,
  channels,
  projectMembers,
  projects,
  repos,
  sessionTurns,
  tickets,
  usage,
} from '../../db/schema.js'
import { requireUser, uuidParam } from '../../http/helpers.js'
import { requireProjectAccess } from '../../services/access.js'
import { getDesktopSystemStatus } from '../../services/desktop.js'
import { dayKey } from '../../services/usage.js'

const ACTIVE_STAGES = new Set(['queued', 'working', 'plan_review', 'waiting_approval', 'review', 'answer', 'blocked', 'idle'])
const RUNNING_STAGE_LIST = ['queued', 'working', 'plan_review', 'waiting_approval', 'answer'] as const

export function registerWorkbenchRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/v1/workbench/summary', async (request) => {
    const user = requireUser(request)
    const memberships = await ctx.db
      .select({ projectId: projectMembers.projectId, role: projectMembers.role })
      .from(projectMembers)
      .where(eq(projectMembers.userId, user.id))
    const roleMap = new Map(memberships.map((m) => [m.projectId, m.role]))

    const projectRows = user.isAdmin
      ? await ctx.db.select().from(projects).orderBy(desc(projects.updatedAt))
      : memberships.length === 0
        ? []
        : await ctx.db
            .select()
            .from(projects)
            .where(inArray(projects.id, [...roleMap.keys()]))
            .orderBy(desc(projects.updatedAt))

    const fullSystem = getDesktopSystemStatus(ctx)
    const system =
      user.isAdmin || ctx.config.DESKTOP_MODE
        ? fullSystem
        : {
            desktopMode: fullSystem.desktopMode,
            uptimeSeconds: fullSystem.uptimeSeconds,
            llm: {
              runtime: fullSystem.llm.runtime,
              router: fullSystem.llm.router,
              model: fullSystem.llm.model,
              configured: fullSystem.llm.configured,
            },
            wecom: {
              botConfigured: fullSystem.wecom.botConfigured,
              botName: fullSystem.wecom.botName,
              wsConnected: fullSystem.wecom.wsConnected,
              lastConnectedAt: fullSystem.wecom.lastConnectedAt,
              appConfigured: fullSystem.wecom.appConfigured,
            },
            github: fullSystem.github,
          }
    if (projectRows.length === 0) {
      return {
        system,
        totals: {
          projects: 0,
          activeProjects: 0,
          totalTickets: 0,
          doneTickets: 0,
          runningTickets: 0,
          reviewTickets: 0,
          failedTickets: 0,
          pendingApprovals: 0,
          todayTokens: 0,
        },
        projects: [],
        activeWorkers: [],
        pendingApprovals: [],
      }
    }

    const ids = projectRows.map((p) => p.id)
    const today = dayKey(ctx.now())
    const stageExpr = sql<string>`coalesce(${tickets.stage}, case when ${tickets.status} = 'done' then 'done' when ${tickets.status} = 'failed' then 'failed' else 'queued' end)`

    const [
      repoRows,
      channelRows,
      botCountRows,
      ticketAggRows,
      runningTicketRows,
      approvalAggRows,
      approvalRows,
      usageRows,
    ] = await Promise.all([
      ctx.db.select().from(repos).where(inArray(repos.projectId, ids)),
      ctx.db.select().from(channels).where(and(inArray(channels.projectId, ids), eq(channels.status, 'active'))),
      ctx.db
        .select({ projectId: bots.projectId, value: count() })
        .from(bots)
        .where(and(inArray(bots.projectId, ids), eq(bots.status, 'active')))
        .groupBy(bots.projectId),
      ctx.db
        .select({
          projectId: tickets.projectId,
          stage: stageExpr,
          value: count(),
          maxUpdatedAt: max(tickets.updatedAt),
        })
        .from(tickets)
        .where(inArray(tickets.projectId, ids))
        .groupBy(tickets.projectId, stageExpr),
      ctx.db
        .select({
          id: tickets.id,
          projectId: tickets.projectId,
          botId: tickets.botId,
          shortName: tickets.shortName,
          title: tickets.title,
          stage: tickets.stage,
          status: tickets.status,
          updatedAt: tickets.updatedAt,
        })
        .from(tickets)
        .where(and(inArray(tickets.projectId, ids), inArray(tickets.stage, [...RUNNING_STAGE_LIST]), isNotNull(tickets.botId)))
        .orderBy(desc(tickets.updatedAt))
        .limit(40),
      ctx.db
        .select({ projectId: actionApprovals.projectId, value: count() })
        .from(actionApprovals)
        .where(and(inArray(actionApprovals.projectId, ids), eq(actionApprovals.status, 'pending')))
        .groupBy(actionApprovals.projectId),
      ctx.db
        .select()
        .from(actionApprovals)
        .where(and(inArray(actionApprovals.projectId, ids), eq(actionApprovals.status, 'pending')))
        .orderBy(desc(actionApprovals.createdAt))
        .limit(10),
      ctx.db.select().from(usage).where(and(inArray(usage.projectId, ids), eq(usage.day, today))),
    ])

    const activeBotIds = [...new Set([
      ...runningTicketRows.map((t) => t.botId).filter((v): v is string => Boolean(v)),
      ...approvalRows.map((a) => a.botId).filter((v): v is string => Boolean(v)),
    ])]
    const botRows = activeBotIds.length > 0 ? await ctx.db.select().from(bots).where(inArray(bots.id, activeBotIds)) : []

    const repoByProject = new Map(repoRows.map((r) => [r.projectId, r]))
    const channelByProject = new Map(channelRows.map((c) => [c.projectId, c]))
    const botById = new Map(botRows.map((b) => [b.id, b]))
    const projectById = new Map(projectRows.map((p) => [p.id, p]))
    const botCountByProject = new Map(botCountRows.map((r) => [r.projectId, Number(r.value)]))
    const approvalsByProject = new Map(approvalAggRows.map((r) => [r.projectId, Number(r.value)]))

    const countsByProject = new Map<
      string,
      { done: number; running: number; review: number; queued: number; failed: number; total: number; maxTicketUpdatedAt: Date | null }
    >()
    for (const row of ticketAggRows) {
      const entry = countsByProject.get(row.projectId) ?? {
        done: 0,
        running: 0,
        review: 0,
        queued: 0,
        failed: 0,
        total: 0,
        maxTicketUpdatedAt: null,
      }
      const n = Number(row.value)
      const st = row.stage
      entry.total += n
      if (st === 'done') entry.done += n
      else if (st === 'failed' || st === 'cancelled') entry.failed += n
      else if (st === 'review') entry.review += n
      else if (st === 'queued' || st === 'working' || st === 'plan_review' || st === 'waiting_approval' || st === 'answer') {
        if (st === 'queued') entry.queued += n
        else entry.running += n
        if (st === 'plan_review' || st === 'waiting_approval') entry.review += n
      }
      if (row.maxUpdatedAt && (!entry.maxTicketUpdatedAt || row.maxUpdatedAt > entry.maxTicketUpdatedAt)) {
        entry.maxTicketUpdatedAt = row.maxUpdatedAt
      }
      countsByProject.set(row.projectId, entry)
    }

    type ActiveWorkerEntry = {
      projectId: string
      projectName: string
      botId: string
      slug: string
      name: string
      avatar: string | null
      ticketId: string
      ticketShortName: string | null
      ticketTitle: string
      stage: string
      updatedAt: Date
    }
    const activeWorkers: ActiveWorkerEntry[] = []
    const workersByProject = new Map<string, ActiveWorkerEntry[]>()
    for (const t of runningTicketRows) {
      if (!t.botId) continue
      const bot = botById.get(t.botId)
      const proj = projectById.get(t.projectId)
      if (!bot || !proj) continue
      const list = workersByProject.get(t.projectId) ?? []
      if (list.length >= 6) continue
      const entry: ActiveWorkerEntry = {
        projectId: proj.id,
        projectName: proj.name,
        botId: bot.id,
        slug: bot.slug,
        name: bot.name,
        avatar: bot.avatar,
        ticketId: t.id,
        ticketShortName: t.shortName,
        ticketTitle: t.title,
        stage: t.stage ?? t.status,
        updatedAt: t.updatedAt,
      }
      list.push(entry)
      workersByProject.set(t.projectId, list)
      activeWorkers.push(entry)
    }

    let totalTickets = 0
    let doneTickets = 0
    let runningTickets = 0
    let reviewTickets = 0
    let failedTickets = 0

    const projectCards = projectRows.map((proj) => {
      const repo = repoByProject.get(proj.id)
      const channel = channelByProject.get(proj.id)
      const c = countsByProject.get(proj.id) ?? {
        done: 0,
        running: 0,
        review: 0,
        queued: 0,
        failed: 0,
        total: 0,
        maxTicketUpdatedAt: null,
      }
      totalTickets += c.total
      doneTickets += c.done
      runningTickets += c.running + c.queued
      reviewTickets += c.review
      failedTickets += c.failed
      const completionRate = c.total > 0 ? Math.round((c.done / c.total) * 100) : 0
      const updatedAt =
        c.maxTicketUpdatedAt && c.maxTicketUpdatedAt > proj.updatedAt ? c.maxTicketUpdatedAt : proj.updatedAt

      return {
        id: proj.id,
        name: proj.name,
        slug: proj.slug,
        description: proj.description,
        status: proj.status,
        role: roleMap.get(proj.id) ?? (user.isAdmin ? 'owner' : null),
        repo: repo
          ? {
              provider: repo.provider,
              owner: repo.owner,
              name: repo.name,
              fullName: repo.fullName,
              defaultBranch: repo.defaultBranch,
            }
          : null,
        channel: channel
          ? { provider: channel.provider, name: channel.name, externalChatId: channel.externalChatId }
          : null,
        botCount: botCountByProject.get(proj.id) ?? 0,
        tickets: { total: c.total, done: c.done, running: c.running, review: c.review, queued: c.queued, failed: c.failed },
        completionRate,
        pendingApprovals: approvalsByProject.get(proj.id) ?? 0,
        activeWorkers: workersByProject.get(proj.id) ?? [],
        updatedAt,
      }
    })

    const todayTokens = usageRows.reduce((acc, r) => acc + Number(r.tokens ?? 0), 0)
    const totalPendingApprovals = [...approvalsByProject.values()].reduce((acc, n) => acc + n, 0)

    return {
      system,
      totals: {
        projects: projectRows.length,
        activeProjects: projectRows.filter((p) => p.status === 'active').length,
        totalTickets,
        doneTickets,
        runningTickets,
        reviewTickets,
        failedTickets,
        pendingApprovals: totalPendingApprovals,
        todayTokens,
      },
      projects: projectCards,
      activeWorkers: activeWorkers.slice(0, 20),
      pendingApprovals: approvalRows.slice(0, 10).map((a) => ({
        id: a.id,
        projectId: a.projectId,
        projectName: projectById.get(a.projectId)?.name ?? '项目',
        ticketId: a.ticketId,
        toolName: a.toolName,
        riskLevel: a.riskLevel,
        title: a.title,
        botName: a.botId ? botById.get(a.botId)?.name ?? null : null,
        createdAt: a.createdAt,
      })),
    }
  })

  app.get('/v1/projects/:id/workers-stats', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin)

    const stageExpr = sql<string>`coalesce(${tickets.stage}, case when ${tickets.status} = 'done' then 'done' when ${tickets.status} = 'failed' then 'failed' else 'queued' end)`

    const [botRows, ticketAggRows, recentTicketRows, [unassignedRow], turnAggRows] = await Promise.all([
      ctx.db.select().from(bots).where(eq(bots.projectId, projectId)),
      ctx.db
        .select({
          botId: tickets.botId,
          stage: stageExpr,
          value: count(),
        })
        .from(tickets)
        .where(and(eq(tickets.projectId, projectId), isNotNull(tickets.botId)))
        .groupBy(tickets.botId, stageExpr),
      ctx.db
        .select({
          id: tickets.id,
          botId: tickets.botId,
          shortName: tickets.shortName,
          title: tickets.title,
          stage: tickets.stage,
          status: tickets.status,
          prUrl: tickets.prUrl,
          branch: tickets.branch,
          updatedAt: tickets.updatedAt,
        })
        .from(tickets)
        .where(and(eq(tickets.projectId, projectId), isNotNull(tickets.botId)))
        .orderBy(desc(tickets.updatedAt))
        .limit(100),
      ctx.db
        .select({ value: count() })
        .from(tickets)
        .where(and(eq(tickets.projectId, projectId), sql`${tickets.botId} is null`)),
      ctx.db
        .select({
          botId: sessionTurns.botId,
          turns: count(),
          tokens: sum(sessionTurns.tokens),
          cost: sum(sessionTurns.cost),
        })
        .from(sessionTurns)
        .where(and(eq(sessionTurns.projectId, projectId), isNotNull(sessionTurns.botId)))
        .groupBy(sessionTurns.botId),
    ])

    const statsByBot = new Map<
      string,
      { total: number; done: number; review: number; running: number; waitingApproval: number; failed: number }
    >()
    for (const row of ticketAggRows) {
      if (!row.botId) continue
      const entry = statsByBot.get(row.botId) ?? {
        total: 0,
        done: 0,
        review: 0,
        running: 0,
        waitingApproval: 0,
        failed: 0,
      }
      const n = Number(row.value)
      const st = row.stage
      entry.total += n
      if (st === 'done') entry.done += n
      else if (st === 'failed' || st === 'cancelled') entry.failed += n
      else if (st === 'waiting_approval') {
        entry.waitingApproval += n
        entry.review += n
      } else if (st === 'review' || st === 'plan_review') {
        entry.review += n
      } else if (ACTIVE_STAGES.has(st)) {
        entry.running += n
      }
      statsByBot.set(row.botId, entry)
    }

    const recentByBot = new Map<string, typeof recentTicketRows>()
    for (const ticket of recentTicketRows) {
      if (!ticket.botId) continue
      const list = recentByBot.get(ticket.botId) ?? []
      list.push(ticket)
      recentByBot.set(ticket.botId, list)
    }

    const usageByBot = new Map<string, { tokens: number; cost: number; turns: number }>()
    for (const t of turnAggRows) {
      if (!t.botId) continue
      usageByBot.set(t.botId, {
        turns: Number(t.turns ?? 0),
        tokens: Number(t.tokens ?? 0),
        cost: Number(t.cost ?? 0),
      })
    }

    const workers = botRows.map((bot) => {
      const s = statsByBot.get(bot.id) ?? {
        total: 0,
        done: 0,
        review: 0,
        running: 0,
        waitingApproval: 0,
        failed: 0,
      }
      const recent = recentByBot.get(bot.id) ?? []
      const u = usageByBot.get(bot.id) ?? { tokens: 0, cost: 0, turns: 0 }

      let activeTicket: (typeof recent)[number] | null = null
      for (const item of recent) {
        const st = item.stage ?? (item.status === 'done' ? 'done' : item.status === 'failed' ? 'failed' : 'queued')
        if (st === 'waiting_approval') {
          activeTicket = item
          break
        }
        if (st === 'plan_review' || (ACTIVE_STAGES.has(st) && st !== 'review')) {
          if (!activeTicket) activeTicket = item
        }
      }

      return {
        bot: {
          id: bot.id,
          slug: bot.slug,
          name: bot.name,
          roleTitle: bot.roleTitle,
          avatar: bot.avatar,
          status: bot.status,
          sandboxState: bot.sandboxState,
          model: bot.modelConfig?.model ?? ctx.config.LLM_MODEL,
          lastActiveAt: bot.lastActiveAt,
        },
        stats: {
          total: s.total,
          done: s.done,
          review: s.review,
          running: s.running,
          waitingApproval: s.waitingApproval,
          failed: s.failed,
          completionRate: s.total > 0 ? Math.round((s.done / s.total) * 100) : 0,
          turns: u.turns,
          tokens: u.tokens,
          cost: u.cost,
        },
        activeTicket: activeTicket
          ? {
              id: activeTicket.id,
              shortName: activeTicket.shortName,
              title: activeTicket.title,
              stage: activeTicket.stage ?? activeTicket.status,
              updatedAt: activeTicket.updatedAt,
            }
          : null,
        recentTickets: recent.slice(0, 5).map((item) => ({
          id: item.id,
          shortName: item.shortName,
          title: item.title,
          stage: item.stage ?? item.status,
          prUrl: item.prUrl,
          branch: item.branch,
          updatedAt: item.updatedAt,
        })),
      }
    })

    return {
      workers,
      unassignedCount: Number(unassignedRow?.value ?? 0),
    }
  })
}
