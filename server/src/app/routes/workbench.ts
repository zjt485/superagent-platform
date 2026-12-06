import { and, desc, eq, inArray } from 'drizzle-orm'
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
const RUNNING_STAGES = new Set(['queued', 'working', 'plan_review', 'waiting_approval', 'answer'])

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

    const system = getDesktopSystemStatus(ctx)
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
    const [repoRows, channelRows, botRows, ticketRows, approvalRows, usageRows] = await Promise.all([
      ctx.db.select().from(repos).where(inArray(repos.projectId, ids)),
      ctx.db.select().from(channels).where(and(inArray(channels.projectId, ids), eq(channels.status, 'active'))),
      ctx.db.select().from(bots).where(and(inArray(bots.projectId, ids), eq(bots.status, 'active'))),
      ctx.db.select().from(tickets).where(inArray(tickets.projectId, ids)).orderBy(desc(tickets.updatedAt)),
      ctx.db
        .select()
        .from(actionApprovals)
        .where(and(inArray(actionApprovals.projectId, ids), eq(actionApprovals.status, 'pending')))
        .orderBy(desc(actionApprovals.createdAt))
        .limit(20),
      ctx.db.select().from(usage).where(and(inArray(usage.projectId, ids), eq(usage.day, today))),
    ])

    const repoByProject = new Map(repoRows.map((r) => [r.projectId, r]))
    const channelByProject = new Map(channelRows.map((c) => [c.projectId, c]))
    const botById = new Map(botRows.map((b) => [b.id, b]))
    const projectById = new Map(projectRows.map((p) => [p.id, p]))

    const botsByProject = new Map<string, typeof botRows>()
    for (const bot of botRows) {
      const list = botsByProject.get(bot.projectId) ?? []
      list.push(bot)
      botsByProject.set(bot.projectId, list)
    }

    const ticketsByProject = new Map<string, typeof ticketRows>()
    for (const ticket of ticketRows) {
      const list = ticketsByProject.get(ticket.projectId) ?? []
      list.push(ticket)
      ticketsByProject.set(ticket.projectId, list)
    }

    const approvalsByProject = new Map<string, number>()
    for (const item of approvalRows) {
      approvalsByProject.set(item.projectId, (approvalsByProject.get(item.projectId) ?? 0) + 1)
    }

    let totalTickets = 0
    let doneTickets = 0
    let runningTickets = 0
    let reviewTickets = 0
    let failedTickets = 0
    const activeWorkers: Array<{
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
    }> = []

    const projectCards = projectRows.map((proj) => {
      const repo = repoByProject.get(proj.id)
      const channel = channelByProject.get(proj.id)
      const projBots = botsByProject.get(proj.id) ?? []
      const projTickets = ticketsByProject.get(proj.id) ?? []

      let done = 0
      let running = 0
      let review = 0
      let queued = 0
      let failed = 0
      const projActiveWorkers: typeof activeWorkers = []

      for (const t of projTickets) {
        const st = t.stage ?? (t.status === 'done' ? 'done' : t.status === 'failed' ? 'failed' : 'queued')
        if (st === 'done') done += 1
        else if (st === 'failed' || st === 'cancelled') failed += 1
        else if (st === 'review') review += 1
        else if (st === 'queued' || st === 'working' || st === 'plan_review' || st === 'waiting_approval' || st === 'answer') {
          if (st === 'queued') queued += 1
          else running += 1
          if (st === 'plan_review' || st === 'waiting_approval') review += 1
        }
        if (RUNNING_STAGES.has(st) && t.botId) {
          const bot = botById.get(t.botId)
          if (bot && projActiveWorkers.length < 6) {
            const entry = {
              projectId: proj.id,
              projectName: proj.name,
              botId: bot.id,
              slug: bot.slug,
              name: bot.name,
              avatar: bot.avatar,
              ticketId: t.id,
              ticketShortName: t.shortName,
              ticketTitle: t.title,
              stage: st,
              updatedAt: t.updatedAt,
            }
            projActiveWorkers.push(entry)
            activeWorkers.push(entry)
          }
        }
      }

      const total = projTickets.length
      totalTickets += total
      doneTickets += done
      runningTickets += running + queued
      reviewTickets += review
      failedTickets += failed
      const completionRate = total > 0 ? Math.round((done / total) * 100) : 0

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
        botCount: projBots.length,
        tickets: { total, done, running, review, queued, failed },
        completionRate,
        pendingApprovals: approvalsByProject.get(proj.id) ?? 0,
        activeWorkers: projActiveWorkers,
        updatedAt: proj.updatedAt,
      }
    })

    const todayTokens = usageRows.reduce((sum, r) => sum + Number(r.tokens ?? 0), 0)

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
        pendingApprovals: approvalRows.length,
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

    const [botRows, ticketRows, turnRows] = await Promise.all([
      ctx.db.select().from(bots).where(eq(bots.projectId, projectId)),
      ctx.db.select().from(tickets).where(eq(tickets.projectId, projectId)).orderBy(desc(tickets.updatedAt)),
      ctx.db
        .select({
          botId: sessionTurns.botId,
          tokens: sessionTurns.tokens,
          cost: sessionTurns.cost,
          status: sessionTurns.status,
        })
        .from(sessionTurns)
        .where(eq(sessionTurns.projectId, projectId)),
    ])

    const ticketsByBot = new Map<string, typeof ticketRows>()
    const unassignedTickets: typeof ticketRows = []
    for (const ticket of ticketRows) {
      if (!ticket.botId) {
        unassignedTickets.push(ticket)
        continue
      }
      const list = ticketsByBot.get(ticket.botId) ?? []
      list.push(ticket)
      ticketsByBot.set(ticket.botId, list)
    }

    const usageByBot = new Map<string, { tokens: number; cost: number; turns: number }>()
    for (const t of turnRows) {
      if (!t.botId) continue
      const prev = usageByBot.get(t.botId) ?? { tokens: 0, cost: 0, turns: 0 }
      prev.tokens += Number(t.tokens ?? 0)
      prev.cost += Number(t.cost ?? 0)
      prev.turns += 1
      usageByBot.set(t.botId, prev)
    }

    const workers = botRows.map((bot) => {
      const list = ticketsByBot.get(bot.id) ?? []
      const u = usageByBot.get(bot.id) ?? { tokens: 0, cost: 0, turns: 0 }
      let done = 0
      let review = 0
      let running = 0
      let waitingApproval = 0
      let failed = 0
      let activeTicket: (typeof list)[number] | null = null

      for (const item of list) {
        const st = item.stage ?? (item.status === 'done' ? 'done' : item.status === 'failed' ? 'failed' : 'queued')
        if (st === 'done') done += 1
        else if (st === 'failed' || st === 'cancelled') failed += 1
        else if (st === 'waiting_approval') {
          waitingApproval += 1
          review += 1
          if (!activeTicket) activeTicket = item
        } else if (st === 'review' || st === 'plan_review') {
          review += 1
          if (!activeTicket && st === 'plan_review') activeTicket = item
        } else if (ACTIVE_STAGES.has(st)) {
          running += 1
          if (!activeTicket) activeTicket = item
        }
      }

      const total = list.length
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
          total,
          done,
          review,
          running,
          waitingApproval,
          failed,
          completionRate: total > 0 ? Math.round((done / total) * 100) : 0,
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
        recentTickets: list.slice(0, 5).map((item) => ({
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
      unassignedCount: unassignedTickets.length,
    }
  })
}
