import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import type { AppContext } from '../context.js'
import { channels } from '../../db/schema.js'
import { forbidden, badRequest } from '../../errors.js'
import { parseBody, parseQuery, requireUser, setSessionCookie } from '../../http/helpers.js'
import { generateWecomBotQr, queryWecomBotQr } from '../../im/wecom-qr.js'
import { requireProjectAccess } from '../../services/access.js'
import { createSession } from '../../services/auth.js'
import { notifications } from '../../services/notifications.js'
import { bindChannel, updateProject } from '../../services/projects.js'
import { ensureChannelRoom } from '../../services/rooms.js'
import {
  ensureDesktopOwner,
  getDesktopSystemStatus,
  readDesktopSettings,
  testGithubTokenConnection,
  testLlmConnection,
  testWecomBotConnection,
  updateDesktopSettings,
} from '../../services/desktop.js'

const updateSettingsSchema = z.object({
  AGENT_RUNTIME: z.enum(['fake', 'command', 'openai']).optional(),
  CORE_ROUTER: z.enum(['rule', 'llm']).optional(),
  LLM_BASE_URL: z.string().max(400).optional(),
  LLM_MODEL: z.string().max(120).optional(),
  LLM_API_KEY: z.string().max(500).optional(),
  WECOM_BOT_NAME: z.string().max(80).optional(),
  WECOM_BOT_ID: z.string().max(200).optional(),
  WECOM_BOT_SECRET: z.string().max(400).optional(),
  WECOM_OWNER_USER_ID: z.string().max(120).optional(),
  WECOM_CORP_ID: z.string().max(120).optional(),
  WECOM_AGENT_ID: z.string().max(60).optional(),
  WECOM_SECRET: z.string().max(400).optional(),
  GITHUB_MODE: z.enum(['auto', 'app', 'pat', 'mock']).optional(),
  GITHUB_TOKEN: z.string().max(500).optional(),
  GITHUB_APP_ID: z.string().max(80).optional(),
  GITHUB_APP_SLUG: z.string().max(120).optional(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().max(500).optional(),
})

const testLlmSchema = z.object({
  baseUrl: z.string().url().optional(),
  model: z.string().min(1).max(120).optional(),
  apiKey: z.string().max(500).optional(),
})

const testWecomSchema = z.object({
  botId: z.string().max(200).optional(),
  secret: z.string().max(400).optional(),
})

const testGithubSchema = z.object({
  token: z.string().max(500).optional(),
})

const qrPollQuerySchema = z.object({
  scode: z.string().trim().min(1).max(200),
})

const bindPendingChatSchema = z.object({
  chatId: z.string().trim().min(1).max(200),
  projectId: z.string().uuid(),
  name: z.string().trim().max(120).optional(),
})

const dismissPendingChatSchema = z.object({
  chatId: z.string().trim().min(1).max(200),
})

function requireDesktopAdmin(user: { isAdmin: boolean }, desktopMode: boolean): void {
  if (!user.isAdmin && !desktopMode) {
    throw forbidden('仅管理员可读取或修改本地引擎配置')
  }
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

export function registerDesktopRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/v1/auth/desktop-auto', async (request, reply) => {
    if (!ctx.config.DESKTOP_MODE) throw forbidden('仅桌面端模式支持免登')
    if (!isLoopbackIp(request.ip) || request.headers['x-superagent-csrf'] !== '1') {
      throw forbidden('桌面端自动登录仅允许本机回环请求')
    }
    const user = await ensureDesktopOwner(ctx)
    const session = await createSession(ctx, user.id, {
      userAgent: request.headers['user-agent'] ?? 'electron',
      ip: request.ip,
    })
    setSessionCookie(ctx.config, reply, session.token, session.expiresAt)
    return { user: session.user }
  })

  app.get('/v1/desktop/status', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    return getDesktopSystemStatus(ctx)
  })

  app.get('/v1/desktop/settings', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    return readDesktopSettings(ctx)
  })

  app.put('/v1/desktop/settings', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(updateSettingsSchema, request)
    const res = await updateDesktopSettings(ctx, body)
    const nextBotId = body.WECOM_BOT_ID?.trim() || ctx.config.WECOM_BOT_ID
    const nextBotSecret = body.WECOM_BOT_SECRET?.trim() || ctx.config.WECOM_BOT_SECRET
    const touchedBot = res.updatedKeys.includes('WECOM_BOT_ID') || res.updatedKeys.includes('WECOM_BOT_SECRET')
    if (touchedBot && nextBotId && nextBotSecret && ctx.reloadWecomBot) {
      await ctx.reloadWecomBot({
        botId: nextBotId,
        secret: nextBotSecret,
        ...(body.WECOM_BOT_NAME?.trim() ? { botName: body.WECOM_BOT_NAME.trim() } : {}),
      })
    }
    return { saved: true, requiresRestart: true, ...res }
  })

  app.post('/v1/desktop/test-llm', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(testLlmSchema, request)
    const requestedBaseUrl = body.baseUrl?.trim()
    const baseUrl = requestedBaseUrl || ctx.config.LLM_BASE_URL
    const model = body.model?.trim() || ctx.config.LLM_MODEL
    const baseDiffers = Boolean(requestedBaseUrl && requestedBaseUrl !== ctx.config.LLM_BASE_URL)
    const apiKey = body.apiKey?.trim() || (baseDiffers ? '' : ctx.config.LLM_API_KEY)
    if (!apiKey) throw badRequest('请先填写 LLM API Key')
    return await testLlmConnection({ baseUrl, model, apiKey, allowPrivate: ctx.config.DESKTOP_MODE })
  })

  app.post('/v1/desktop/test-wecom', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(testWecomSchema, request)
    const botId = body.botId?.trim() || ctx.config.WECOM_BOT_ID
    const secret = body.secret?.trim() || ctx.config.WECOM_BOT_SECRET
    if (!botId || !secret) throw badRequest('请先填写企微智能机器人 BotID 与 Secret')
    return await testWecomBotConnection({
      botId,
      secret,
      ...(ctx.config.WECOM_BOT_WS_URL ? { wsUrl: ctx.config.WECOM_BOT_WS_URL } : {}),
    })
  })

  app.post('/v1/desktop/test-github', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(testGithubSchema, request)
    const token = body.token?.trim() || ctx.config.GITHUB_TOKEN
    if (!token) throw badRequest('请先填写 GitHub Personal Access Token')
    return await testGithubTokenConnection({ token, apiBase: ctx.config.GITHUB_API_BASE })
  })

  app.post('/v1/desktop/wecom/qr/start', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    return await generateWecomBotQr()
  })

  app.get('/v1/desktop/wecom/qr/poll', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const query = parseQuery(qrPollQuerySchema, request)
    const result = await queryWecomBotQr(query.scode)
    if (result.status === 'success') {
      if (ctx.config.NODE_ENV !== 'test' || Boolean(process.env.SUPERAGENT_ENV_FILE)) {
        await updateDesktopSettings(ctx, { WECOM_BOT_ID: result.botId, WECOM_BOT_SECRET: result.secret })
      }
      const status = await ctx.reloadWecomBot?.({ botId: result.botId, secret: result.secret })
      return {
        status: 'success' as const,
        botId: result.botId,
        wsConnected: status?.wsConnected ?? false,
      }
    }
    return { status: result.status }
  })

  app.get('/v1/desktop/wecom/pending-chats', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const items = ctx.wecomDiscovery ? await ctx.wecomDiscovery.listUnbound(ctx.db) : []
    return { items }
  })

  app.post('/v1/desktop/wecom/pending-chats/bind', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(bindPendingChatSchema, request)
    const access = await requireProjectAccess(ctx, body.projectId, user.id, user.isAdmin, 'owner')
    const project = access.project
    const chatName = body.name?.trim() || `${project.name} · 企微群`

    await bindChannel(ctx, body.projectId, user, {
      provider: 'wecom',
      externalChatId: body.chatId,
      name: chatName,
    })

    const [channel] = await ctx.db
      .select()
      .from(channels)
      .where(and(eq(channels.projectId, body.projectId), eq(channels.status, 'active')))
      .limit(1)
    if (channel) {
      await ensureChannelRoom(ctx.db, body.projectId, channel, ctx.now())
      await notifications.message(
        ctx,
        project,
        channel.id,
        `✅ 本群已成功绑定到项目「${project.name}」！团队成员在群里 @${ctx.config.WECOM_BOT_NAME} 发布需求即可开始工作。`,
        undefined,
        `desktop-bind:${project.id}:${body.chatId}:${Date.now()}`,
      )
    }

    if (project.status === 'draft') {
      await updateProject(ctx, body.projectId, user, { status: 'active' })
    }
    ctx.wecomDiscovery?.remove(body.chatId)

    return { ok: true, projectId: body.projectId, chatId: body.chatId }
  })

  app.post('/v1/desktop/wecom/pending-chats/dismiss', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(dismissPendingChatSchema, request)
    ctx.wecomDiscovery?.remove(body.chatId)
    return { ok: true }
  })

  app.get('/v1/desktop/wecom/contacts', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const wecom = ctx.im.wecom as { listOrgUsers?: () => Promise<Array<{ userId: string; name: string; departmentIds: number[] }>> } | undefined
    if (!wecom || typeof wecom.listOrgUsers !== 'function') {
      return {
        available: false,
        users: [],
        reason: '未配置企业微信自建应用（CorpID / Secret）',
      }
    }
    try {
      const users = await wecom.listOrgUsers()
      return { available: true, users }
    } catch (error) {
      return {
        available: false,
        users: [],
        reason: error instanceof Error ? error.message : '读取企业通讯录失败',
      }
    }
  })
}
