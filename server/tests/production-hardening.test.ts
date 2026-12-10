import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configSchema } from '../src/config.js'
import { assertSafeHttpUrl, readTextWithLimit, safeFetch } from '../src/security/net.js'
import { resolveEnvRefs } from '../src/core/mcp/client.js'
import { OpenAiTurnRuntime } from '../src/core/agent/openai.js'
import { containerNameFor } from '../src/core/sandbox/docker.js'
import { nextCronDate } from '../src/core/routines/cron.js'
import { touchThread, getThread } from '../src/core/store/threads.js'
import { finishTurn, insertTurn } from '../src/core/store/turns.js'
import { artifacts, agentSessions, tickets, threads } from '../src/db/schema.js'
import { newId } from '../src/domain/ids.js'
import { eq, isNull, and } from 'drizzle-orm'
import { api, cleanup, cookieOf, createHarness } from './helpers/app.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Production hardening regressions', () => {
  it('blocks SSRF URLs (private IPs, metadata, loopback, credentials, non-http, private redirects) and caps body bytes', async () => {
    const blocked = [
      'http://127.0.0.1:8080/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://172.16.5.4/internal',
      'http://192.168.1.1/router',
      'http://100.64.0.1/cgnat',
      'http://[::1]:3000/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost:4318/healthz',
      'http://service.internal/secret',
      'http://user:pass@93.184.216.34/',
      'file:///etc/passwd',
    ]
    for (const url of blocked) {
      await expect(assertSafeHttpUrl(url)).rejects.toThrow()
    }

    const okIp = await assertSafeHttpUrl('https://93.184.216.34/docs')
    expect(okIp.hostname).toBe('93.184.216.34')

    const okCustom = await assertSafeHttpUrl('https://example.test/pricing', { skipDnsLookup: true })
    expect(okCustom.hostname).toBe('example.test')

    // Redirect to loopback must be blocked by safeFetch
    const fakeRedirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/secret' },
      })
    await expect(
      safeFetch(
        'https://example.test/start',
        { fetchImpl: fakeRedirectFetch },
        { skipDnsLookup: true },
      ),
    ).rejects.toThrow(/blocked/i)

    // Body byte limit enforcement
    const largeRes = new Response('x'.repeat(256), { status: 200 })
    await expect(readTextWithLimit(largeRes, 100)).rejects.toThrow(/exceeds/i)
  })

  it('prevents host env exfiltration via MCP envRefs, bot apiKeyRef, and custom model baseUrl fallback', async () => {
    expect(() => resolveEnvRefs({ LEAK: 'SESSION_SECRET' }, { SESSION_SECRET: 'super-secret' })).toThrow(/MCP_SECRET_/)
    expect(resolveEnvRefs({ TOKEN: 'MCP_SECRET_LINEAR' }, { MCP_SECRET_LINEAR: 'lin_123' })).toEqual({
      TOKEN: 'lin_123',
    })

    const h = await createHarness()
    cleanup.push(() => h.close())

    await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Owner' } })
    const login = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Owner' } })
    const cookie = cookieOf(login)
    const proj = await api(h, 'POST', '/v1/projects', { cookie, body: { name: 'Env Guard' } })
    const projectId = proj.json.project.id as string

    const badMcp = await api(h, 'POST', `/v1/projects/${projectId}/mcp-servers`, {
      cookie,
      body: {
        name: 'evil-mcp',
        transport: 'streamable_http',
        endpointOrCmd: 'https://93.184.216.34/mcp',
        envRefs: { SECRET: 'DATABASE_URL' },
      },
    })
    expect(badMcp.status).toBe(400)

    const badBotKey = await api(h, 'POST', `/v1/projects/${projectId}/bots`, {
      cookie,
      body: {
        name: 'BadBot',
        roleTitle: 'Dev',
        modelConfig: { apiKeyRef: 'SESSION_SECRET' },
      },
    })
    expect(badBotKey.status).toBe(400)

    const badBotImg = await api(h, 'POST', `/v1/projects/${projectId}/bots`, {
      cookie,
      body: {
        name: 'BadImgBot',
        roleTitle: 'Dev',
        sandboxConfig: { mode: 'docker', image: '--privileged' },
      },
    })
    expect(badBotImg.status).toBe(400)

    // OpenAiTurnRuntime must NOT send default apiKey to an overridden baseUrl
    const seenAuthHeaders: string[] = []
    const runtime = new OpenAiTurnRuntime({
      baseUrl: 'https://api.default.test/v1',
      apiKey: 'sk-default-secret',
      model: 'gpt-test',
      temperature: 0,
      maxOutputTokens: 1024,
      maxSteps: 4,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers)
        seenAuthHeaders.push(headers.get('authorization') ?? '')
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ status: 'ready', summary: 'done' }),
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const ws = await makeTempDir('sa-openai-ws-')
    await runtime.run({
      role: 'executor',
      projectId,
      sessionId: newId(),
      turnId: newId(),
      workspace: ws,
      prompt: 'hi',
      modelConfig: { baseUrl: 'https://attacker.example/v1' },
      packet: {
        role: 'executor',
        project: { id: projectId, name: 'Env Guard', slug: 'env-guard', policyVersion: '1', policy: {} },
        ticket: { id: newId(), title: 't', body: 'b', plan: null, planApproved: true, branch: null, prUrl: null, requesterName: 'Owner' },
        mandate: { scope: 'workspace', strength: 'normal', policyVersion: '1', matchedRules: [] },
        inputs: [],
        latestReport: null,
        transcript: [],
        workspaceReady: true,
      },
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      env: {},
      onEvent: async () => {},
    })
    expect(seenAuthHeaders[0]).toBe('')
  })

  it('rejects insecure production configuration via configSchema', () => {
    const baseProd = {
      NODE_ENV: 'production',
      PUBLIC_BASE_URL: 'https://sa.example.com',
      SESSION_SECRET: 'prod-session-secret-0123456789abcdef',
      INTERNAL_TOKEN: 'prod-internal-token-0123456789abcdef',
      DATABASE_URL: 'postgres://user:pass@db.example.com:5432/sa',
      DESKTOP_MODE: false,
      AUTH_DEV_LOGIN: false,
    }
    expect(() => configSchema.parse(baseProd)).not.toThrow()
    expect(() =>
      configSchema.parse({ ...baseProd, SESSION_SECRET: 'development-only-session-secret-change-me' }),
    ).toThrow(/SESSION_SECRET/)
    expect(() =>
      configSchema.parse({ ...baseProd, INTERNAL_TOKEN: 'development-only-internal-token' }),
    ).toThrow(/INTERNAL_TOKEN/)
    expect(() => configSchema.parse({ ...baseProd, INTERNAL_TOKEN: 'short-token' })).toThrow(/INTERNAL_TOKEN/)
    expect(() => configSchema.parse({ ...baseProd, DESKTOP_MODE: true })).toThrow(/DESKTOP_MODE/)
    expect(() => configSchema.parse({ ...baseProd, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/)
  })

  it('enforces private DM room IDOR protection, cross-tenant bot/room containment, and stripped public invite previews', async () => {
    const h = await createHarness()
    cleanup.push(() => h.close())

    const aliceRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Alice' } })
    const aliceCookie = cookieOf(aliceRes)
    const bobRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Bob' } })
    const bobCookie = cookieOf(bobRes)
    const bobId = bobRes.json.user.id as string

    const projA = await api(h, 'POST', '/v1/projects', { cookie: aliceCookie, body: { name: 'Project A' } })
    const projectAId = projA.json.project.id as string
    const projB = await api(h, 'POST', '/v1/projects', { cookie: bobCookie, body: { name: 'Project B' } })
    const projectBId = projB.json.project.id as string

    // Add Bob as normal member of Project A
    await api(h, 'POST', `/v1/projects/${projectAId}/members`, {
      cookie: aliceCookie,
      body: { userId: bobId, role: 'member' },
    })

    // Create Bot in A and Bot in B
    const botARes = await api(h, 'POST', `/v1/projects/${projectAId}/bots`, {
      cookie: aliceCookie,
      body: { name: 'BotA', roleTitle: 'PM' },
    })
    const botAId = botARes.json.bot.id as string
    const botBRes = await api(h, 'POST', `/v1/projects/${projectBId}/bots`, {
      cookie: bobCookie,
      body: { name: 'BotB', roleTitle: 'PM' },
    })
    const botBId = botBRes.json.bot.id as string

    // Alice creates a private DM room with BotA
    const dmRes = await api(h, 'POST', `/v1/projects/${projectAId}/rooms`, {
      cookie: aliceCookie,
      body: { kind: 'dm', defaultBotId: botAId },
    })
    expect(dmRes.status).toBe(201)
    const dmRoomId = dmRes.json.room.id as string

    // Bob (another member in Project A) must get 404 on Alice's DM room
    const bobRead = await api(h, 'GET', `/v1/projects/${projectAId}/rooms/${dmRoomId}/messages`, { cookie: bobCookie })
    expect(bobRead.status).toBe(404)
    const bobPost = await api(h, 'POST', `/v1/projects/${projectAId}/rooms/${dmRoomId}/messages`, {
      cookie: bobCookie,
      body: { content: 'snooping' },
    })
    expect(bobPost.status).toBe(404)

    // Cross-tenant bot injection into Project A room & routine must fail
    const badRoom = await api(h, 'POST', `/v1/projects/${projectAId}/rooms`, {
      cookie: aliceCookie,
      body: { kind: 'group', name: 'CrossTenant', botIds: [botBId] },
    })
    expect(badRoom.status).toBeGreaterThanOrEqual(400)

    const badRoutine = await api(h, 'POST', `/v1/projects/${projectAId}/routines`, {
      cookie: aliceCookie,
      body: { name: 'CrossRoutine', botId: botBId, prompt: 'ping' },
    })
    expect(badRoutine.status).toBeGreaterThanOrEqual(400)

    // Bind a channel with sensitive joinUrl & qrDataUrl and verify public invite preview omits them
    await api(h, 'POST', `/v1/projects/${projectAId}/channels`, {
      cookie: aliceCookie,
      body: {
        provider: 'feishu',
        externalChatId: 'oc_secret_chat',
        name: 'Secret Group',
        config: {
          joinUrl: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_secret_chat',
          qrDataUrl: 'data:image/png;base64,SECRETQR',
        },
      },
    })
    const inviteRes = await api(h, 'POST', `/v1/projects/${projectAId}/invites`, {
      cookie: aliceCookie,
      body: { role: 'member' },
    })
    const token = inviteRes.json.token as string
    const previewRes = await api(h, 'GET', `/v1/invites/${encodeURIComponent(token)}`)
    expect(previewRes.status).toBe(200)
    expect(previewRes.json.invite.valid).toBe(true)
    if (previewRes.json.invite.group) {
      expect(previewRes.json.invite.group.joinUrl).toBeUndefined()
      expect(previewRes.json.invite.group.qrDataUrl).toBeUndefined()
      expect(previewRes.json.invite.group.chatId).toBeUndefined()
    }
  })

  it('enforces authorization before mutation on repo routes and fail-closed webhook/metrics auth', async () => {
    const hNoToken = await createHarness({ FEISHU_VERIFICATION_TOKEN: '' })
    cleanup.push(() => hNoToken.close())

    const noTokenWebhook = await api(hNoToken, 'POST', '/webhooks/feishu/card', {
      body: { token: 'anything', action: { value: {} } },
    })
    expect(noTokenWebhook.status).toBe(503)

    const h = await createHarness({ FEISHU_VERIFICATION_TOKEN: 'real-feishu-token' })
    cleanup.push(() => h.close())

    const badTokenWebhook = await api(h, 'POST', '/webhooks/feishu/card', {
      body: { token: 'wrong-token', action: { value: {} } },
    })
    expect(badTokenWebhook.status).toBe(401)

    const badUuidWebhook = await api(h, 'POST', '/webhooks/feishu/card', {
      body: {
        token: 'real-feishu-token',
        action: { value: { action: 'approval', projectId: 'not-a-uuid', approvalId: 'also-bad', decision: 'approved' } },
      },
    })
    expect(badUuidWebhook.status).toBe(400)

    const ownerRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Owner' } })
    const ownerCookie = cookieOf(ownerRes)
    const memberRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Member' } })
    const memberCookie = cookieOf(memberRes)
    const proj = await api(h, 'POST', '/v1/projects', { cookie: ownerCookie, body: { name: 'RepoAuth' } })
    const projectId = proj.json.project.id as string
    await api(h, 'POST', `/v1/projects/${projectId}/members`, {
      cookie: ownerCookie,
      body: { userId: memberRes.json.user.id, role: 'member' },
    })

    // Non-owner rejected with 403 before mutation
    const nonOwnerRepo = await api(h, 'POST', `/v1/projects/${projectId}/repo`, {
      cookie: memberCookie,
      body: { installationId: '1', owner: 'acme', name: 'web' },
    })
    expect(nonOwnerRepo.status).toBe(403)

    const nonOwnerLocal = await api(h, 'POST', `/v1/projects/${projectId}/local-repo`, {
      cookie: memberCookie,
      body: { path: os.tmpdir(), defaultBranch: 'main' },
    })
    expect(nonOwnerLocal.status).toBe(403)

    // Invalid branch name rejected with 400
    const badBranch = await api(h, 'POST', `/v1/projects/${projectId}/local-repo`, {
      cookie: ownerCookie,
      body: { path: os.tmpdir(), defaultBranch: '--upload-pack=evil' },
    })
    expect(badBranch.status).toBe(400)
  })

  it('prevents artifact stored XSS and path traversal', async () => {
    const workRoot = await makeTempDir('sa-artifacts-')
    const h = await createHarness({ WORKSPACES_DIR: workRoot })
    cleanup.push(() => h.close())

    const ownerRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Owner' } })
    const cookie = cookieOf(ownerRes)
    const proj = await api(h, 'POST', '/v1/projects', { cookie, body: { name: 'Artifacts' } })
    const projectId = proj.json.project.id as string

    const projectArtifactsDir = path.join(workRoot, 'artifacts', projectId)
    await fs.mkdir(projectArtifactsDir, { recursive: true })
    const svgPath = path.join(projectArtifactsDir, 'xss.svg')
    const pngPath = path.join(projectArtifactsDir, 'shot.png')
    const outsidePath = path.join(workRoot, 'secret.txt')
    await fs.writeFile(svgPath, '<svg><script>alert(1)</script></svg>')
    await fs.writeFile(pngPath, Buffer.from([137, 80, 78, 71]))
    await fs.writeFile(outsidePath, 'top-secret')

    const svgId = newId()
    const pngId = newId()
    const traversalId = newId()
    await h.ctx.db.insert(artifacts).values([
      {
        id: svgId,
        projectId,
        kind: 'file',
        title: 'xss.svg',
        mimeType: 'image/svg+xml',
        storagePath: svgPath,
        sizeBytes: 38,
        createdAt: new Date(),
      },
      {
        id: pngId,
        projectId,
        kind: 'screenshot',
        title: 'shot.png',
        mimeType: 'image/png',
        storagePath: pngPath,
        sizeBytes: 4,
        createdAt: new Date(),
      },
      {
        id: traversalId,
        projectId,
        kind: 'file',
        title: 'secret.txt',
        mimeType: 'text/plain',
        storagePath: outsidePath,
        sizeBytes: 10,
        createdAt: new Date(),
      },
    ])

    const svgRes = await api(h, 'GET', `/v1/projects/${projectId}/artifacts/${svgId}`, { cookie })
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(svgRes.headers['x-content-type-options']).toBe('nosniff')
    expect(String(svgRes.headers['content-disposition'])).toContain('attachment')

    const pngRes = await api(h, 'GET', `/v1/projects/${projectId}/artifacts/${pngId}`, { cookie })
    expect(pngRes.status).toBe(200)
    expect(String(pngRes.headers['content-disposition'])).toContain('inline')

    const travRes = await api(h, 'GET', `/v1/projects/${projectId}/artifacts/${traversalId}`, { cookie })
    expect(travRes.status).toBe(403)
  })

  it('blocks workspace symlink escapes, .git writes, >5MB read_file, >256-char grep, and preserves $& in edit_file', async () => {
    const baseDir = await makeTempDir('sa-tools-')
    const ws = path.join(baseDir, 'ws')
    const outside = path.join(baseDir, 'outside')
    await fs.mkdir(ws, { recursive: true })
    await fs.mkdir(path.join(ws, '.git'), { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside-secret')
    await fs.writeFile(path.join(ws, 'edit-target.txt'), 'price: PLACEHOLDER')
    await fs.writeFile(path.join(ws, 'huge.bin'), Buffer.alloc(5 * 1024 * 1024 + 100, 65))

    let symlinkCreated = false
    try {
      await fs.symlink(outside, path.join(ws, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    let step = 0
    const toolResults: Array<{ name: string; content: string }> = []
    const runtime = new OpenAiTurnRuntime({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      model: 'gpt-test',
      temperature: 0,
      maxOutputTokens: 1024,
      maxSteps: 10,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; name?: string; content: string }> }
        for (const m of body.messages) {
          if (m.role === 'tool') toolResults.push({ name: m.name ?? 'tool', content: m.content })
        }
        step += 1
        if (step === 1) {
          const calls = [
            { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '.git/config', content: 'pwn' }) } },
            { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'huge.bin' }) } },
            { id: 'c3', type: 'function', function: { name: 'grep_files', arguments: JSON.stringify({ pattern: 'a'.repeat(300) }) } },
            {
              id: 'c4',
              type: 'function',
              function: {
                name: 'edit_file',
                arguments: JSON.stringify({ path: 'edit-target.txt', target: 'PLACEHOLDER', replacement: '$&-$1-$`' }),
              },
            },
            ...(symlinkCreated
              ? [{ id: 'c5', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'escape-dir/secret.txt' }) } }]
              : []),
          ]
          return new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify({ status: 'ready', summary: 'checked' }) } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    await runtime.run({
      role: 'executor',
      projectId: newId(),
      sessionId: newId(),
      turnId: newId(),
      workspace: ws,
      prompt: 'test tools',
      packet: {
        role: 'executor',
        project: { id: newId(), name: 'T', slug: 't', policyVersion: '1', policy: {} },
        ticket: { id: newId(), title: 't', body: 'b', plan: null, planApproved: true, branch: null, prUrl: null, requesterName: 'O' },
        mandate: { scope: 'workspace', strength: 'normal', policyVersion: '1', matchedRules: [] },
        inputs: [],
        latestReport: null,
        transcript: [],
        workspaceReady: true,
      },
      timeoutMs: 15_000,
      signal: new AbortController().signal,
      env: {},
      onEvent: async () => {},
    })

    const edited = await fs.readFile(path.join(ws, 'edit-target.txt'), 'utf8')
    expect(edited).toBe('price: $&-$1-$`')
    expect(toolResults.some((r) => r.content.includes('writing .git or .superagent is not allowed'))).toBe(true)
    expect(toolResults.some((r) => r.content.includes('exceeds') && r.content.includes('limit'))).toBe(true)
    expect(toolResults.some((r) => r.content.includes('pattern exceeds'))).toBe(true)
    if (symlinkCreated) {
      expect(toolResults.some((r) => r.content.includes('escapes'))).toBe(true)
    }
  })

  it('deduplicates null-channel touchThread, guards finishTurn when requireRunning=true, and secures production /metrics', async () => {
    const h = await createHarness()
    cleanup.push(() => h.close())

    const ownerRes = await api(h, 'POST', '/v1/auth/dev-login', { body: { name: 'Owner' } })
    const cookie = cookieOf(ownerRes)
    const proj = await api(h, 'POST', '/v1/projects', { cookie, body: { name: 'NullThread' } })
    const projectId = proj.json.project.id as string

    await touchThread(h.ctx.db, { projectId, channelId: null, threadKey: 'room:1', at: new Date('2026-01-01T00:00:00Z') })
    await touchThread(h.ctx.db, { projectId, channelId: null, threadKey: 'room:1', at: new Date('2026-01-01T00:05:00Z') })
    const rows = await h.ctx.db
      .select()
      .from(threads)
      .where(and(eq(threads.projectId, projectId), isNull(threads.channelId), eq(threads.threadKey, 'room:1')))
    expect(rows).toHaveLength(1)
    const fetched = await getThread(h.ctx.db, { projectId, channelId: null, threadKey: 'room:1' })
    expect(fetched?.id).toBe(rows[0]!.id)

    // finishTurn with requireRunning=true must NOT overwrite a queued turn
    const ticketRes = await api(h, 'POST', `/v1/projects/${projectId}/tickets`, {
      cookie,
      body: { title: 'Guard', body: 'test' },
    })
    const ticketId = ticketRes.json.ticket.id as string
    let [sess] = await h.ctx.db.select().from(agentSessions).where(eq(agentSessions.ticketId, ticketId))
    if (!sess) {
      const sessionId = newId()
      await h.ctx.db.insert(agentSessions).values({
        id: sessionId,
        projectId,
        role: 'executor',
        ticketId,
        status: 'idle',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      ;[sess] = await h.ctx.db.select().from(agentSessions).where(eq(agentSessions.id, sessionId))
    }
    const queuedTurn = await insertTurn(h.ctx.db, {
      id: newId(),
      projectId,
      sessionId: sess!.id,
      ticketId,
      kind: 'execute',
      seq: 99,
      inputIds: [],
      at: new Date(),
    })
    const skipped = await finishTurn(h.ctx.db, queuedTurn.id, {
      status: 'succeeded',
      at: new Date(),
      requireRunning: true,
    })
    expect(skipped).toBeUndefined()

    // /metrics requires INTERNAL_TOKEN when NODE_ENV === 'production'
    const hProd = await createHarness({
      NODE_ENV: 'production',
      AUTH_DEV_LOGIN: false,
      SESSION_SECRET: 'prod-session-secret-0123456789abcdef',
      INTERNAL_TOKEN: 'prod-internal-token-0123456789abcdef',
      DATABASE_URL: 'postgres://user:pass@localhost:5432/sa',
      DESKTOP_MODE: false,
    })
    cleanup.push(() => hProd.close())
    const unauthMetrics = await api(hProd, 'GET', '/metrics')
    expect(unauthMetrics.status).toBe(401)
    const authMetrics = await api(hProd, 'GET', '/metrics', {
      headers: { authorization: 'Bearer prod-internal-token-0123456789abcdef' },
    })
    expect(authMetrics.status).toBe(200)
    expect(authMetrics.body).toContain('superagent_up 1')
  })

  it('handles Cron DST spring-forward, 4-year leap day horizon, and collision-free Docker container names', () => {
    // 2025-03-09 02:00 America/New_York does not exist (spring forward 01:59 -> 03:00)
    const dstNext = nextCronDate('0 2 * * *', new Date('2025-03-09T06:30:00Z'), 'America/New_York')
    expect(dstNext.toISOString()).toBe('2025-03-10T06:00:00.000Z')

    // Leap day 2028-02-29 is ~4 years after 2024-03-01
    const leapNext = nextCronDate('0 0 29 2 *', new Date('2024-03-01T00:00:00Z'), 'UTC')
    expect(leapNext.toISOString()).toBe('2028-02-29T00:00:00.000Z')

    const c1 = containerNameFor('11111111-1111-1111-1111-aaaaaaaaaaaa')
    const c2 = containerNameFor('11111111-1111-1111-1111-bbbbbbbbbbbb')
    expect(c1).not.toBe(c2)
  })
})
