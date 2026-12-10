import { useEffect, useState } from 'react'
import { api, ApiError, type DiscoveredWecomChat, type ProjectJoinLink, type WecomOrgUser } from '../../api'
import { Badge, Button, Card, CopyButton, ErrorNotice, Field, Spinner, useAsync, useToast } from '../../components'
import { formatDate, relativeTime, safeUrl } from '../../format'
import { canMaintain, isOwner, type ProjectTabProps } from './types'

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0'
  } catch {
    return false
  }
}

export function WecomJoinCard({ project, role, refresh, onNavigate }: ProjectTabProps) {
  const { notify } = useToast()
  const maintainer = canMaintain(role)
  const owner = isOwner(role)
  const [created, setCreated] = useState<ProjectJoinLink | null>(null)
  const [creating, setCreating] = useState(false)
  const [bindingChatId, setBindingChatId] = useState<string | null>(null)
  const [pendingChats, setPendingChats] = useState<DiscoveredWecomChat[]>([])
  const [contactsLoaded, setContactsLoaded] = useState(false)
  const [contactsLoading, setContactsLoading] = useState(false)
  const [contactsAvailable, setContactsAvailable] = useState(false)
  const [orgUsers, setOrgUsers] = useState<WecomOrgUser[]>([])
  const [contactFilter, setContactFilter] = useState('')
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([])
  const [ownerUserId, setOwnerUserId] = useState('')
  const [memberUserIdsText, setMemberUserIdsText] = useState('')
  const [error, setError] = useState<string | null>(null)

  const state = useAsync(
    async () => {
      if (!maintainer) return { channel: null, join: null as ProjectJoinLink | null, reason: 'forbidden' }
      return api.projects.joinLink(project.id)
    },
    [project.id, maintainer],
  )

  const join = created ?? state.data?.join ?? null
  const activeChannel = state.data?.channel ?? project.channel
  const managed = activeChannel?.provider === 'wecom' && (state.data?.join || created)
  const boundExistingWecom = activeChannel?.provider === 'wecom' && !managed
  const otherGroup = activeChannel && activeChannel.provider !== 'wecom'

  useEffect(() => {
    if (!owner || activeChannel) return
    let alive = true
    const loadPending = async () => {
      try {
        const res = await api.desktop.wecomPendingChats()
        if (alive) setPendingChats(res.items)
      } catch {
        // Ignore if not in desktop/admin mode
      }
    }
    void loadPending()
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadPending()
    }, 4000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [owner, activeChannel])

  const loadContacts = async () => {
    if (contactsLoaded || contactsLoading) return
    setContactsLoading(true)
    try {
      const res = await api.desktop.wecomContacts()
      setContactsAvailable(res.available)
      setOrgUsers(res.users)
    } catch {
      setContactsAvailable(false)
      setOrgUsers([])
    } finally {
      setContactsLoaded(true)
      setContactsLoading(false)
    }
  }

  if (!maintainer) {
    return (
      <Card title="关联企业微信项目群">
        <p className="small muted">请联系项目 Owner 或 Maintainer 绑定企业微信群。</p>
      </Card>
    )
  }

  const bindPendingChat = async (chatId: string) => {
    setBindingChatId(chatId)
    setError(null)
    try {
      await api.desktop.wecomBindPendingChat({ chatId, projectId: project.id, name: `${project.name} · 企微群` })
      setPendingChats((prev) => prev.filter((item) => item.chatId !== chatId))
      notify(`已将企业微信群绑定到「${project.name}」`, 'success')
      state.reload()
      refresh()
      window.dispatchEvent(new Event('projects:changed'))
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '绑定群失败')
    } finally {
      setBindingChatId(null)
    }
  }

  const createAppChat = async () => {
    setCreating(true)
    setError(null)
    try {
      const parsedManualMembers = memberUserIdsText
        .split(/[\s,，;；]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      const memberUserIds = [...new Set([...selectedUserIds, ...parsedManualMembers])]
      const result = await api.projects.createWecomGroup(project.id, {
        ...(ownerUserId.trim() ? { ownerUserId: ownerUserId.trim() } : {}),
        ...(memberUserIds.length ? { memberUserIds } : {}),
      })
      setCreated(result.join)
      notify('企业微信群已创建，团队成员可在群内直接协作', 'success')
      refresh()
      window.dispatchEvent(new Event('projects:changed'))
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建企业微信群失败')
    } finally {
      setCreating(false)
    }
  }

  const filteredUsers = orgUsers.filter((u) => {
    const q = contactFilter.trim().toLowerCase()
    if (!q) return true
    return u.name.toLowerCase().includes(q) || u.userId.toLowerCase().includes(q)
  })

  return (
    <Card
      title="关联企业微信项目群"
      extra={
        managed ? (
          <Badge tone="success" label="应用群 · 已绑定" />
        ) : boundExistingWecom ? (
          <Badge tone="success" label="企微群 · 已绑定" />
        ) : otherGroup ? (
          <Badge tone="warning" label="已绑定其他平台" />
        ) : (
          <Badge tone="neutral" label="待绑定" />
        )
      }
    >
      <ErrorNotice message={error ?? state.error} />
      {state.loading && !created ? <Spinner label="正在检查群绑定状态…" /> : null}

      {otherGroup ? (
        <div className="stack">
          <p className="small muted">
            项目已绑定 {activeChannel?.provider === 'feishu' ? '飞书' : '其他'} 群。如需改绑企业微信群，请先在「IM 群」解绑。
          </p>
          <Button size="sm" onClick={() => onNavigate('channel')}>
            去 IM 群设置
          </Button>
        </div>
      ) : join ? (
        <div className="qr-panel">
          {(() => {
            const safeQr = safeUrl(join.qrDataUrl, true)
            return safeQr ? <img src={safeQr} alt="企业微信扫码入群二维码" /> : null
          })()}
          <div className="qr-panel__meta">
            <strong style={{ fontSize: 14 }}>企业微信群已创建并绑定到 {project.name}</strong>
            <span className="small muted">
              团队成员直接在企业微信群内 <code>@机器人</code> 发言即可自动参与协作（或在企微群里直接点 + 拉同事进群）。二维码有效期至 {formatDate(join.expiresAt)}。
            </span>
            {isLoopbackUrl(join.url) ? (
              <div className="notice notice--info">
                当前链接为本机地址，手机外部扫码暂不可达；请在企业微信群内直接点右上角 <code>+</code> 邀请同事进群，员工在群里说话即可自动加入本项目。
              </div>
            ) : (
              <div className="invite-link">
                <code>{join.url}</code>
                <CopyButton value={join.url} label="复制链接" />
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" variant="subtle" onClick={state.reload} loading={state.loading}>
                刷新状态
              </Button>
            </div>
          </div>
        </div>
      ) : boundExistingWecom ? (
        <div className="stack">
          <div className="notice notice--success">
            已绑定企业微信群 <strong>{activeChannel?.name ?? activeChannel?.externalChatId}</strong>。
            在企业微信群里直接 <code>+</code> 拉入同事、<code>@机器人</code> 发布需求即可开始工作（无需员工额外注册或登录）。
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button size="sm" variant="subtle" onClick={() => onNavigate('channel')}>
              管理群绑定
            </Button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <div className="notice notice--info">
            <strong>推荐方式（零配置）：</strong>
            <ol style={{ margin: '6px 0 0', paddingLeft: 18, lineHeight: 1.8 }}>
              <li>打开手机或电脑企业微信，新建一个项目群并把需要参与的同事加进来，再把已绑定的机器人拉进群。</li>
              <li>在群里 <code>@机器人</code> 发一句「你好」，下方会自动出现该新群，点一下<strong>一键绑定</strong>即可（后续随时在企微群里 <code>+</code> 拉人就能用）。</li>
            </ol>
          </div>

          {pendingChats.length > 0 ? (
            <div className="stack-sm">
              <strong className="small">检测到尚未绑定的企业微信群：</strong>
              {pendingChats.map((chat) => (
                <div
                  key={chat.chatId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    padding: '10px 12px',
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                  }}
                >
                  <div>
                    <div className="small">
                      <strong>触发消息：</strong>
                      {chat.lastMessage || '（群内 @ 机器人）'}
                    </div>
                    <div className="small muted">
                      发送人：{chat.senderExternalId} · {relativeTime(chat.seenAt)}
                    </div>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    loading={bindingChatId === chat.chatId}
                    onClick={() => void bindPendingChat(chat.chatId)}
                  >
                    一键绑定到「{project.name}」
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          {owner ? (
            <details
              onToggle={(event) => {
                if ((event.currentTarget as HTMLDetailsElement).open) {
                  void loadContacts()
                }
              }}
            >
              <summary className="small muted" style={{ cursor: 'pointer' }}>
                高级选项：通过企业自建应用勾选同事直接建群
              </summary>
              <div className="stack" style={{ marginTop: 12 }}>
                {!project.repo ? (
                  <p className="small muted">
                    使用自建应用建群需要先在「仓库」页绑定代码目录或 GitHub 仓库（使用上方「企微拉群一键绑定」则无需先绑仓库）。
                  </p>
                ) : contactsLoading ? (
                  <Spinner label="正在读取企业通讯录成员…" />
                ) : contactsAvailable && orgUsers.length > 0 ? (
                  <div className="form-stack">
                    <Field label="筛选同事">
                      <input
                        className="input"
                        value={contactFilter}
                        onChange={(e) => setContactFilter(e.target.value)}
                        placeholder="按姓名或账号搜索…"
                      />
                    </Field>
                    <div
                      style={{
                        maxHeight: 200,
                        overflowY: 'auto',
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        padding: 8,
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                        gap: 6,
                      }}
                    >
                      {filteredUsers.map((u) => {
                        const checked = selectedUserIds.includes(u.userId)
                        return (
                          <label key={u.userId} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSelectedUserIds((prev) =>
                                  e.target.checked ? [...prev, u.userId] : prev.filter((id) => id !== u.userId),
                                )
                              }}
                            />
                            <span className="truncate">
                              {u.name} <span className="muted">({u.userId})</span>
                            </span>
                          </label>
                        )
                      })}
                    </div>
                    <Button variant="primary" onClick={createAppChat} loading={creating}>
                      勾选创建企业微信群
                    </Button>
                  </div>
                ) : (
                  <div className="form-stack">
                    <div className="form-grid-2">
                      <Field label="群主企微 UserID（已自动识别可留空）">
                        <input
                          className="input"
                          value={ownerUserId}
                          onChange={(e) => setOwnerUserId(e.target.value)}
                          placeholder="例如：zhangsan"
                          maxLength={128}
                        />
                      </Field>
                      <Field label="初始群成员企微 UserID（逗号或空格分隔）" hint="企微 appchat/create 要求初始建群至少 2 人（含群主）">
                        <input
                          className="input"
                          value={memberUserIdsText}
                          onChange={(e) => setMemberUserIdsText(e.target.value)}
                          placeholder="例如：lisi, wangwu"
                          maxLength={500}
                        />
                      </Field>
                    </div>
                    <Button variant="primary" onClick={createAppChat} loading={creating}>
                      创建企业微信群
                    </Button>
                  </div>
                )}
              </div>
            </details>
          ) : null}
        </div>
      )}
    </Card>
  )
}
