import { afterEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { api, cookieOf, createHarness, type Harness } from './helpers/app.js'
import { generateWecomBotQr, queryWecomBotQr } from '../src/im/wecom-qr.js'
import { WecomAdapter } from '../src/im/wecom.js'
import { autoClaimDesktopOwnerWecomId, createWecomDiscoveryStore } from '../src/services/wecom-discovery.js'
import { createProject, bindChannel } from '../src/services/projects.js'
import { ensureDesktopOwner } from '../src/services/desktop.js'
import { ingestInboundEvent } from '../src/services/intake.js'
import { channels, identities, outboxEvents, projectMembers, projects } from '../src/db/schema.js'

const harnesses: Harness[] = []
afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.close()
})

async function harness(overrides: Record<string, unknown> = {}): Promise<Harness> {
  const h = await createHarness({ DESKTOP_MODE: true, ...overrides })
  harnesses.push(h)
  return h
}

describe('WeCom zero-config onboarding & desktop binding', () => {
  it('generates and polls WeCom QR bot credentials', async () => {
    const genFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: { scode: 'sc_123', auth_url: 'https://work.weixin.qq.com/ai/qc/c?s=sc_123' },
        }),
        { status: 200 },
      )
    const qr = await generateWecomBotQr(genFetch)
    expect(qr.scode).toBe('sc_123')
    expect(qr.qrDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(qr.pageUrl).toContain('sc_123')

    const statuses = [
      { data: { status: 'init' } },
      { data: { status: 'scanned' } },
      { data: { status: 'expired' } },
      { data: { status: 'success', bot_info: { botid: 'bot_abc', secret: 'sec_xyz' } } },
    ]
    let idx = 0
    const pollFetch: typeof fetch = async () => new Response(JSON.stringify(statuses[idx++]), { status: 200 })

    expect(await queryWecomBotQr('sc_123', pollFetch)).toEqual({ status: 'pending' })
    expect(await queryWecomBotQr('sc_123', pollFetch)).toEqual({ status: 'scanned' })
    expect(await queryWecomBotQr('sc_123', pollFetch)).toEqual({ status: 'expired' })
    expect(await queryWecomBotQr('sc_123', pollFetch)).toEqual({ status: 'success', botId: 'bot_abc', secret: 'sec_xyz' })
  })

  it('tracks unbound WeCom group chats and binds & activates a draft project without GitHub repo', async () => {
    const h = await harness()
    const store = createWecomDiscoveryStore()
    h.ctx.wecomDiscovery = store

    store.record({ chatId: 'p2p:user1', senderExternalId: 'user1', lastMessage: 'hi', seenAt: '2026-12-08T00:00:00.000Z' })
    store.record({ chatId: 'wr_group_1', senderExternalId: 'boss', lastMessage: '在吗', seenAt: '2026-12-08T00:01:00.000Z' })

    const loginRes = await api(h, 'POST', '/v1/auth/desktop-auto')
    expect(loginRes.status).toBe(200)
    const cookie = cookieOf(loginRes)

    const [ownerIdentity] = await h.ctx.db
      .select()
      .from(identities)
      .where(and(eq(identities.provider, 'desktop'), eq(identities.externalId, 'local-owner')))
    const owner = { id: ownerIdentity!.userId, name: 'Owner', isAdmin: true }
    const project = await createProject(h.ctx, owner, { name: '无需仓库先绑群' })
    await h.ctx.db.update(projects).set({ status: 'draft' }).where(eq(projects.id, project.id))

    const pendingRes = await api(h, 'GET', '/v1/desktop/wecom/pending-chats', { cookie })
    expect(pendingRes.status).toBe(200)
    expect(pendingRes.json.items).toHaveLength(1)
    expect(pendingRes.json.items[0].chatId).toBe('wr_group_1')

    const bindRes = await api(h, 'POST', '/v1/desktop/wecom/pending-chats/bind', {
      cookie,
      body: { chatId: 'wr_group_1', projectId: project.id },
    })
    expect(bindRes.status).toBe(200)
    expect(bindRes.json).toEqual({ ok: true, projectId: project.id, chatId: 'wr_group_1' })

    const [updatedProject] = await h.ctx.db.select().from(projects).where(eq(projects.id, project.id))
    expect(updatedProject?.status).toBe('active')

    const [boundChannel] = await h.ctx.db
      .select()
      .from(channels)
      .where(and(eq(channels.projectId, project.id), eq(channels.externalChatId, 'wr_group_1')))
    expect(boundChannel?.status).toBe('active')

    const outbox = await h.ctx.db.select().from(outboxEvents).where(eq(outboxEvents.projectId, project.id))
    expect(outbox.length).toBeGreaterThanOrEqual(1)

    const afterRes = await api(h, 'GET', '/v1/desktop/wecom/pending-chats', { cookie })
    expect(afterRes.json.items).toHaveLength(0)
  })

  it('auto-claims desktop owner WeCom identity once and grants owner membership', async () => {
    const h = await harness()
    const owner = await ensureDesktopOwner(h.ctx)
    const project = await createProject(h.ctx, owner, { name: '自动认主项目' })

    const claimedFirst = await autoClaimDesktopOwnerWecomId(h.ctx, 'wx_boss_01')
    expect(claimedFirst).toBe(true)
    expect(h.ctx.config.WECOM_OWNER_USER_ID).toBe('wx_boss_01')

    const [wecomIdent] = await h.ctx.db
      .select()
      .from(identities)
      .where(and(eq(identities.userId, owner.id), eq(identities.provider, 'wecom')))
    expect(wecomIdent?.externalId).toBe('wx_boss_01')

    const [membership] = await h.ctx.db
      .select()
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, owner.id)))
    expect(membership?.role).toBe('owner')

    // Second different user must not overwrite already-claimed owner
    const claimedSecond = await autoClaimDesktopOwnerWecomId(h.ctx, 'wx_other_02')
    expect(claimedSecond).toBe(false)
    expect(h.ctx.config.WECOM_OWNER_USER_ID).toBe('wx_boss_01')
  })

  it('auto-admits WeCom employees speaking in a bound active project group in desktop mode', async () => {
    const h = await harness()
    const owner = await ensureDesktopOwner(h.ctx)
    const project = await createProject(h.ctx, owner, { name: '员工自动加入' })
    await bindChannel(h.ctx, project.id, owner, { provider: 'wecom', externalChatId: 'wr_team_chat', name: '研发群' })
    await h.ctx.db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id))

    const results = await ingestInboundEvent(h.ctx, {
      provider: 'wecom',
      deliveryId: 'msg_emp_1',
      eventType: 'aibot_msg_callback',
      messages: [
        {
          provider: 'wecom',
          providerMessageId: 'msg_emp_1',
          externalChatId: 'wr_team_chat',
          threadKey: 'wr_team_chat',
          sender: { externalId: 'wx_emp_lisi', name: '李四', isBot: false },
          text: '帮我看下登录接口',
          mentionBot: true,
        },
      ],
    })

    expect(results[0]?.action).toBe('trigger_evaluated')

    const [empIdent] = await h.ctx.db
      .select()
      .from(identities)
      .where(and(eq(identities.provider, 'wecom'), eq(identities.externalId, 'wx_emp_lisi')))
    expect(empIdent?.userId).toBeTruthy()

    const [empMember] = await h.ctx.db
      .select()
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, empIdent!.userId)))
    expect(empMember?.role).toBe('member')
  })

  it('lists organization users via WecomAdapter.listOrgUsers and reports permission errors cleanly', async () => {
    const fetchOk: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/cgi-bin/gettoken')) {
        return new Response(JSON.stringify({ errcode: 0, access_token: 'tok_1', expires_in: 7200 }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          errcode: 0,
          userlist: [
            { userid: 'ZhangSan', name: '张三', department: [1] },
            { userid: 'LiSi', name: '李四', department: [1, 2] },
          ],
        }),
        { status: 200 },
      )
    }

    const adapter = new WecomAdapter({
      corpId: 'ww_1',
      agentId: '1000002',
      secret: 'sec_1',
      apiBase: 'https://qyapi.weixin.qq.com',
      botName: 'Superagent',
      fetchImpl: fetchOk,
    })
    const users = await adapter.listOrgUsers()
    expect(users).toEqual([
      { userId: 'ZhangSan', name: '张三', departmentIds: [1] },
      { userId: 'LiSi', name: '李四', departmentIds: [1, 2] },
    ])

    const fetchErr: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/cgi-bin/gettoken')) {
        return new Response(JSON.stringify({ errcode: 0, access_token: 'tok_1', expires_in: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ errcode: 60011, errmsg: 'no privilege to access/modify contact' }), { status: 200 })
    }
    const deniedAdapter = new WecomAdapter({
      corpId: 'ww_1',
      agentId: '1000002',
      secret: 'sec_1',
      apiBase: 'https://qyapi.weixin.qq.com',
      botName: 'Superagent',
      fetchImpl: fetchErr,
    })
    await expect(deniedAdapter.listOrgUsers()).rejects.toThrow(/60011/)
  })

  it('allows re-binding an unbound WeCom chat to another project', async () => {
    const h = await createHarness({ DESKTOP_MODE: true })
    harnesses.push(h)

    const login = await api(h, 'POST', '/v1/auth/desktop-auto', { headers: { 'x-superagent-csrf': '1' } })
    const cookie = cookieOf(login)

    const p1 = await api(h, 'POST', '/v1/projects', { cookie, body: { name: 'First Proj', slug: 'first-proj' } })
    const p2 = await api(h, 'POST', '/v1/projects', { cookie, body: { name: 'Second Proj', slug: 'second-proj' } })

    const b1 = await api(h, 'POST', `/v1/projects/${p1.json.project.id}/channels`, {
      cookie,
      body: { provider: 'wecom', externalChatId: 'wr_move_chat', name: 'Move Group' },
    })
    expect(b1.status).toBe(201)

    // Trying to bind the active chat directly to another project fails with 409
    const conflictRes = await api(h, 'POST', `/v1/projects/${p2.json.project.id}/channels`, {
      cookie,
      body: { provider: 'wecom', externalChatId: 'wr_move_chat' },
    })
    expect(conflictRes.status).toBe(409)

    // Unbind from first project, then bind to second project cleanly succeeds
    const unbindRes = await api(h, 'DELETE', `/v1/projects/${p1.json.project.id}/channels/${b1.json.channel.id}`, {
      cookie,
    })
    expect(unbindRes.status).toBe(204)

    const b2 = await api(h, 'POST', `/v1/projects/${p2.json.project.id}/channels`, {
      cookie,
      body: { provider: 'wecom', externalChatId: 'wr_move_chat', name: 'Moved Group' },
    })
    expect(b2.status).toBe(201)
    expect(b2.json.channel.projectId).toBe(p2.json.project.id)
    expect(b2.json.channel.status).toBe('active')
  })
})
