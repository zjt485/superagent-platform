import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import AiBot from '@wecom/aibot-node-sdk'

import type { AppContext } from '../app/context.js'
import { githubMode, hasWecom, hasWecomBot } from '../config.js'
import { identities, projectMembers, projects, users } from '../db/schema.js'
import { newId } from '../domain/ids.js'
import { resolveEnvFilePath } from '../env.js'
import { assertSafeHttpUrl } from '../security/net.js'
import { loginWithIdentity } from './auth.js'

export interface DesktopSystemStatus {
  desktopMode: boolean
  uptimeSeconds: number
  port: number
  pgliteDir: string
  workspacesDir: string
  envFile: string
  llm: {
    runtime: string
    router: string
    baseUrl: string
    model: string
    configured: boolean
  }
  wecom: {
    botConfigured: boolean
    botName: string
    wsConnected: boolean
    lastConnectedAt: string | null
    lastError: string | null
    ownerUserId: string | null
    appConfigured: boolean
  }
  github: {
    mode: 'app' | 'pat' | 'mock'
    configured: boolean
    appSlug: string | null
  }
}

export function resolveWritableEnvPath(): string {
  const explicit = resolveEnvFilePath()
  if (explicit) return path.resolve(explicit)
  const local = path.resolve(process.cwd(), '.env')
  if (existsSync(local)) return local
  const parent = path.resolve(process.cwd(), '..', '.env')
  if (existsSync(parent)) return parent
  return local
}

function parseEnvText(raw: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    let val = line.slice(eqIdx + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    map.set(key, val)
  }
  return map
}

function parseEnvFile(filePath: string): Map<string, string> {
  if (!existsSync(filePath)) return new Map()
  return parseEnvText(readFileSync(filePath, 'utf8'))
}

async function parseEnvFileAsync(filePath: string): Promise<Map<string, string>> {
  const raw = await readFile(filePath, 'utf8').catch(() => null)
  return raw === null ? new Map() : parseEnvText(raw)
}

function serializeEnvValue(val: string): string {
  if (/[\s#"'`]/.test(val)) {
    return JSON.stringify(val)
  }
  return val
}

export function getDesktopSystemStatus(ctx: AppContext): DesktopSystemStatus {
  const wecomBot = ctx.wecomBotStatus?.() ?? {
    configured: hasWecomBot(ctx.config),
    botName: ctx.config.WECOM_BOT_NAME,
    wsConnected: false,
    lastConnectedAt: null,
    lastError: null,
  }
  const ghMode = githubMode(ctx.config)
  return {
    desktopMode: ctx.config.DESKTOP_MODE,
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - ctx.startedAt.getTime()) / 1000)),
    port: ctx.config.PORT,
    pgliteDir: ctx.config.PGLITE_DIR,
    workspacesDir: ctx.config.WORKSPACES_DIR,
    envFile: resolveWritableEnvPath(),
    llm: {
      runtime: ctx.config.AGENT_RUNTIME,
      router: ctx.config.CORE_ROUTER,
      baseUrl: ctx.config.LLM_BASE_URL,
      model: ctx.config.LLM_MODEL,
      configured: ctx.config.AGENT_RUNTIME !== 'openai' || Boolean(ctx.config.LLM_API_KEY),
    },
    wecom: {
      botConfigured: wecomBot.configured,
      botName: wecomBot.botName,
      wsConnected: wecomBot.wsConnected,
      lastConnectedAt: wecomBot.lastConnectedAt,
      lastError: wecomBot.lastError,
      ownerUserId: ctx.config.WECOM_OWNER_USER_ID ?? null,
      appConfigured: hasWecom(ctx.config),
    },
    github: {
      mode: ghMode,
      configured: ghMode !== 'mock',
      appSlug: ctx.config.GITHUB_APP_SLUG ?? null,
    },
  }
}

export interface DesktopSettingsView {
  envFile: string
  AGENT_RUNTIME: 'fake' | 'command' | 'openai'
  CORE_ROUTER: 'rule' | 'llm'
  LLM_BASE_URL: string
  LLM_MODEL: string
  hasLlmApiKey: boolean
  WECOM_BOT_NAME: string
  WECOM_BOT_ID: string
  WECOM_OWNER_USER_ID: string
  hasWecomBotSecret: boolean
  WECOM_CORP_ID: string
  WECOM_AGENT_ID: string
  hasWecomSecret: boolean
  GITHUB_MODE: 'auto' | 'app' | 'pat' | 'mock'
  GITHUB_APP_ID: string
  GITHUB_APP_SLUG: string
  GITHUB_APP_PRIVATE_KEY_PATH: string
  hasGithubToken: boolean
  hasGithubPrivateKey: boolean
}

export function readDesktopSettings(ctx: AppContext): DesktopSettingsView {
  const envPath = resolveWritableEnvPath()
  const fileMap = parseEnvFile(envPath)
  const get = (key: string, fallback = '') => fileMap.get(key) ?? (process.env[key] ?? fallback)
  return {
    envFile: envPath,
    AGENT_RUNTIME: (get('AGENT_RUNTIME', ctx.config.AGENT_RUNTIME) as DesktopSettingsView['AGENT_RUNTIME']) || 'fake',
    CORE_ROUTER: (get('CORE_ROUTER', ctx.config.CORE_ROUTER) as DesktopSettingsView['CORE_ROUTER']) || 'rule',
    LLM_BASE_URL: get('LLM_BASE_URL', ctx.config.LLM_BASE_URL),
    LLM_MODEL: get('LLM_MODEL', ctx.config.LLM_MODEL),
    hasLlmApiKey: Boolean(get('LLM_API_KEY', ctx.config.LLM_API_KEY ?? '')),
    WECOM_BOT_NAME: get('WECOM_BOT_NAME', ctx.config.WECOM_BOT_NAME),
    WECOM_BOT_ID: get('WECOM_BOT_ID', ctx.config.WECOM_BOT_ID ?? ''),
    WECOM_OWNER_USER_ID: get('WECOM_OWNER_USER_ID', ctx.config.WECOM_OWNER_USER_ID ?? ''),
    hasWecomBotSecret: Boolean(get('WECOM_BOT_SECRET', ctx.config.WECOM_BOT_SECRET ?? '')),
    WECOM_CORP_ID: get('WECOM_CORP_ID', ctx.config.WECOM_CORP_ID ?? ''),
    WECOM_AGENT_ID: get('WECOM_AGENT_ID', ctx.config.WECOM_AGENT_ID ?? ''),
    hasWecomSecret: Boolean(get('WECOM_SECRET', ctx.config.WECOM_SECRET ?? '')),
    GITHUB_MODE: (get('GITHUB_MODE', ctx.config.GITHUB_MODE) as DesktopSettingsView['GITHUB_MODE']) || 'auto',
    GITHUB_APP_ID: get('GITHUB_APP_ID', ctx.config.GITHUB_APP_ID ?? ''),
    GITHUB_APP_SLUG: get('GITHUB_APP_SLUG', ctx.config.GITHUB_APP_SLUG ?? ''),
    GITHUB_APP_PRIVATE_KEY_PATH: get('GITHUB_APP_PRIVATE_KEY_PATH', ctx.config.GITHUB_APP_PRIVATE_KEY_PATH ?? ''),
    hasGithubToken: Boolean(get('GITHUB_TOKEN', ctx.config.GITHUB_TOKEN ?? '')),
    hasGithubPrivateKey: Boolean(
      get('GITHUB_APP_PRIVATE_KEY', ctx.config.GITHUB_APP_PRIVATE_KEY ?? '') ||
        get('GITHUB_APP_PRIVATE_KEY_PATH', ctx.config.GITHUB_APP_PRIVATE_KEY_PATH ?? ''),
    ),
  }
}

export interface UpdateDesktopSettingsInput {
  AGENT_RUNTIME?: 'fake' | 'command' | 'openai'
  CORE_ROUTER?: 'rule' | 'llm'
  LLM_BASE_URL?: string
  LLM_MODEL?: string
  LLM_API_KEY?: string
  WECOM_BOT_NAME?: string
  WECOM_BOT_ID?: string
  WECOM_BOT_SECRET?: string
  WECOM_OWNER_USER_ID?: string
  WECOM_CORP_ID?: string
  WECOM_AGENT_ID?: string
  WECOM_SECRET?: string
  GITHUB_MODE?: 'auto' | 'app' | 'pat' | 'mock'
  GITHUB_TOKEN?: string
  GITHUB_APP_ID?: string
  GITHUB_APP_SLUG?: string
  GITHUB_APP_PRIVATE_KEY_PATH?: string
}

const SECRET_FIELDS = new Set(['LLM_API_KEY', 'WECOM_BOT_SECRET', 'WECOM_SECRET', 'GITHUB_TOKEN'])

export async function updateDesktopSettings(
  ctx: AppContext,
  input: UpdateDesktopSettingsInput,
): Promise<{ envFile: string; updatedKeys: string[] }> {
  const envPath = resolveWritableEnvPath()
  await mkdir(path.dirname(envPath), { recursive: true })
  const existed = existsSync(envPath)
  const current = await parseEnvFileAsync(envPath)
  const updatedKeys: string[] = []

  // Seed essential secrets for standalone home-PC installs if creating a brand-new .env.
  if (!existed) {
    if (!current.has('SESSION_SECRET') && ctx.config.SESSION_SECRET) current.set('SESSION_SECRET', ctx.config.SESSION_SECRET)
    if (!current.has('INTERNAL_TOKEN') && ctx.config.INTERNAL_TOKEN) current.set('INTERNAL_TOKEN', ctx.config.INTERNAL_TOKEN)
  }

  for (const [key, rawValue] of Object.entries(input)) {
    if (rawValue === undefined) continue
    const val = String(rawValue).trim()
    if (SECRET_FIELDS.has(key) && val === '') {
      // Blank secret means "keep existing value".
      continue
    }
    if (val === '') {
      current.delete(key)
    } else {
      current.set(key, val)
    }
    updatedKeys.push(key)
  }

  const lines = ['# Superagent Desktop configuration (managed by Workbench Settings)', '']
  for (const [k, v] of current.entries()) {
    lines.push(`${k}=${serializeEnvValue(v)}`)
  }
  const tmpPath = `${envPath}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(tmpPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(tmpPath, 0o600).catch(() => {})
  await rename(tmpPath, envPath)
  await chmod(envPath, 0o600).catch(() => {})

  return { envFile: envPath, updatedKeys }
}

/**
 * Ensures the local desktop owner user exists and, when `WECOM_OWNER_USER_ID` is
 * set, links that WeCom userid to the desktop owner so home-PC users can run
 * `/bind`, `/approve`, `/merge` directly from WeCom without OAuth or a tunnel.
 */
export async function ensureDesktopOwner(ctx: AppContext): Promise<{
  id: string
  name: string
  avatar: string | null
  email: string | null
  isAdmin: boolean
}> {
  const localName = userInfo().username?.trim() || 'Desktop Owner'
  const desktopUser = await loginWithIdentity(ctx, 'desktop', {
    externalId: 'local-owner',
    name: localName,
  })
  if (!desktopUser.isAdmin) {
    await ctx.db.update(users).set({ isAdmin: true, updatedAt: ctx.now() }).where(eq(users.id, desktopUser.id))
  }

  const wecomOwnerId = ctx.config.WECOM_OWNER_USER_ID?.trim()
  let effectiveUser = { ...desktopUser, isAdmin: true }

  if (wecomOwnerId) {
    const [existingWecom] = await ctx.db
      .select()
      .from(identities)
      .where(and(eq(identities.provider, 'wecom'), eq(identities.externalId, wecomOwnerId)))
      .limit(1)
    if (!existingWecom) {
      await ctx.db
        .insert(identities)
        .values({
          id: newId(),
          userId: desktopUser.id,
          provider: 'wecom',
          externalId: wecomOwnerId,
          displayName: localName,
          createdAt: ctx.now(),
        })
        .onConflictDoNothing()
    } else {
      const [linkedUser] = await ctx.db.select().from(users).where(eq(users.id, existingWecom.userId)).limit(1)
      if (linkedUser) {
        if (!linkedUser.isAdmin) {
          await ctx.db.update(users).set({ isAdmin: true, updatedAt: ctx.now() }).where(eq(users.id, linkedUser.id))
        }
        effectiveUser = {
          id: linkedUser.id,
          name: linkedUser.name,
          avatar: linkedUser.avatar,
          email: linkedUser.email,
          isAdmin: true,
        }
      }
    }

    // Ensure the linked WeCom user has owner membership on existing projects in single-user desktop setups.
    const allProjects = await ctx.db.select({ id: projects.id }).from(projects)
    for (const proj of allProjects) {
      await ctx.db
        .insert(projectMembers)
        .values({
          id: newId(),
          projectId: proj.id,
          userId: effectiveUser.id,
          role: 'owner',
          joinedAt: ctx.now(),
        })
        .onConflictDoNothing()
    }
  }

  return effectiveUser
}

export async function testLlmConnection(input: {
  baseUrl: string
  model: string
  apiKey: string
  allowPrivate?: boolean
}): Promise<{
  ok: boolean
  message: string
  latencyMs: number
}> {
  const t0 = Date.now()
  const base = input.baseUrl.replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  try {
    await assertSafeHttpUrl(url, { allowPrivate: Boolean(input.allowPrivate) })
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(12_000),
    })
    const latencyMs = Date.now() - t0
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      return { ok: false, message: `HTTP ${res.status}: ${body.slice(0, 200)}`, latencyMs }
    }
    const data = (await res.json()) as { model?: string; choices?: Array<{ message?: { content?: string } }> }
    const reply = data.choices?.[0]?.message?.content?.trim() ?? ''
    return {
      ok: true,
      message: `连接成功（模型 ${data.model ?? input.model}，回复 "${reply.slice(0, 40)}"，耗时 ${latencyMs}ms）`,
      latencyMs,
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), latencyMs: Date.now() - t0 }
  }
}

export async function testWecomBotConnection(input: { botId: string; secret: string; wsUrl?: string }): Promise<{
  ok: boolean
  message: string
  latencyMs: number
}> {
  const t0 = Date.now()
  return await new Promise((resolve) => {
    let settled = false
    const client = new AiBot.WSClient({
      botId: input.botId,
      secret: input.secret,
      ...(input.wsUrl ? { wsUrl: input.wsUrl } : {}),
      maxReconnectAttempts: 0,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const finish = (ok: boolean, message: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.disconnect()
      } catch {
        // ignore
      }
      resolve({ ok, message, latencyMs: Date.now() - t0 })
    }
    const timer = setTimeout(() => finish(false, '10 秒内未收到企微 WebSocket 鉴权响应，请检查 BotID / Secret'), 10_000)
    client.on('authenticated', () => finish(true, `企业微信智能机器人长连接鉴权成功（${Date.now() - t0}ms）`))
    client.on('error', (error) => finish(false, error instanceof Error ? error.message : String(error)))
    client.connect()
  })
}

export async function testGithubTokenConnection(input: { token: string; apiBase?: string }): Promise<{
  ok: boolean
  message: string
  login?: string
}> {
  const apiBase = (input.apiBase || 'https://api.github.com').replace(/\/+$/, '')
  try {
    const res = await fetch(`${apiBase}/user`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${input.token}`,
        'user-agent': 'superagent-platform',
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { ok: false, message: `GitHub PAT 验证失败 HTTP ${res.status}: ${text.slice(0, 200)}` }
    }
    const data = (await res.json()) as { login?: string; name?: string }
    return {
      ok: true,
      message: `GitHub PAT 验证通过，当前账号：${data.login ?? 'unknown'}`,
      ...(data.login ? { login: data.login } : {}),
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
