import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import type { AppContext } from '../context.js'
import { forbidden, badRequest } from '../../errors.js'
import { parseBody, requireUser, setSessionCookie } from '../../http/helpers.js'
import { createSession } from '../../services/auth.js'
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

function requireDesktopAdmin(user: { isAdmin: boolean }, desktopMode: boolean): void {
  if (!user.isAdmin && !desktopMode) {
    throw forbidden('仅管理员可读取或修改本地引擎配置')
  }
}

export function registerDesktopRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/v1/auth/desktop-auto', async (request, reply) => {
    if (!ctx.config.DESKTOP_MODE) throw forbidden('仅桌面端模式支持免登')
    const user = await ensureDesktopOwner(ctx)
    const session = await createSession(ctx, user.id, {
      userAgent: request.headers['user-agent'] ?? 'electron',
      ip: request.ip,
    })
    setSessionCookie(ctx.config, reply, session.token, session.expiresAt)
    return { user: session.user }
  })

  app.get('/v1/desktop/status', async (request) => {
    requireUser(request)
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
    const res = updateDesktopSettings(ctx, body)
    return { saved: true, requiresRestart: true, ...res }
  })

  app.post('/v1/desktop/test-llm', async (request) => {
    const user = requireUser(request)
    requireDesktopAdmin(user, ctx.config.DESKTOP_MODE)
    const body = parseBody(testLlmSchema, request)
    const baseUrl = body.baseUrl?.trim() || ctx.config.LLM_BASE_URL
    const model = body.model?.trim() || ctx.config.LLM_MODEL
    const apiKey = body.apiKey?.trim() || ctx.config.LLM_API_KEY
    if (!apiKey) throw badRequest('请先填写 LLM API Key')
    return await testLlmConnection({ baseUrl, model, apiKey })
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
}
