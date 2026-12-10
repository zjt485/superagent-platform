import { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  api,
  ApiError,
  type DiscoveredWecomChat,
  type LocalFsInspectResult,
  type WorkbenchActiveWorker,
  type WorkbenchProjectProgress,
  type WorkbenchSummary,
} from '../api'
import {
  Avatar,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNotice,
  ErrorState,
  Field,
  Icon,
  Modal,
  PageHeader,
  Select,
  Spinner,
  StatCard,
  useAsync,
  useToast,
} from '../components'
import { OnboardingWizard } from '../components/OnboardingWizard'
import { getDesktopBridge } from '../desktop'
import { ROLE_LABELS, botAccent, formatDate, labelOf, relativeTime } from '../format'

function ProjectCard({ project }: { project: WorkbenchProjectProgress }) {
  const isLocal = project.repo?.provider === 'local'
  return (
    <article className="project-card">
      <div className="project-card__head">
        <div className="project-card__title">
          <Link to={`/projects/${project.id}`}>{project.name}</Link>
          <span>{project.slug}</span>
        </div>
        <Badge
          status={project.status}
          label={project.status === 'draft' ? '草稿' : project.status === 'active' ? '运行中' : project.status === 'paused' ? '已暂停' : '已归档'}
        />
      </div>

      <div className="project-card__meta">
        <div className="meta-line">
          <span className="meta-icon" aria-hidden>
            <Icon name={isLocal ? 'folder' : 'git-branch'} size={13} />
          </span>
          <span className="truncate">{project.repo ? project.repo.fullName : '尚未绑定本地目录 / GitHub 仓库'}</span>
        </div>
        <div className="meta-line">
          <span className="meta-icon" aria-hidden>
            <Icon name="chat" size={13} />
          </span>
          <span>
            {project.channel
              ? `${project.channel.provider === 'feishu' ? '飞书' : '企业微信'} · ${project.channel.name ?? project.channel.externalChatId}`
              : '尚未绑定 IM 群'}
          </span>
        </div>
      </div>

      <div className="progress-block">
        <div className="progress-block__head">
          <span>工单进度</span>
          <span>
            <strong>
              {project.tickets.done}/{project.tickets.total}
            </strong>{' '}
            ({project.completionRate}%)
          </span>
        </div>
        <div className="progress-track" aria-hidden>
          <div className="progress-fill" style={{ width: `${project.completionRate}%` }} />
        </div>
      </div>

      <div className="project-card__stats">
        <span>
          <strong>{project.tickets.running}</strong> 执行中
        </span>
        <span>
          <strong>{project.tickets.review}</strong> 待评审
        </span>
        <span>
          <strong>{project.botCount}</strong> Worker
        </span>
        <span>
          <strong>{project.role ? ROLE_LABELS[project.role] : '—'}</strong>
        </span>
        <span style={{ marginLeft: 'auto' }}>{relativeTime(project.updatedAt)}更新</span>
      </div>
    </article>
  )
}

function ActiveWorkerPill({ worker }: { worker: WorkbenchActiveWorker }) {
  return (
    <Link to={`/projects/${worker.projectId}/tickets/${worker.ticketId}`} className="worker-pill">
      <Avatar name={worker.name} size="sm" accent={botAccent(worker.slug)} />
      <div className="worker-pill__body">
        <div className="worker-pill__top">
          <strong>{worker.name}</strong>
          <span className="muted">@{worker.projectName}</span>
        </div>
        <div className="worker-pill__ticket">
          <code>{worker.ticketShortName ?? worker.ticketId.slice(0, 8)}</code> {worker.ticketTitle}
        </div>
      </div>
      <Badge status={worker.stage} label={labelOf(worker.stage)} />
    </Link>
  )
}

export function ProjectsPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { notify } = useToast()
  const bridge = getDesktopBridge()
  const state = useAsync<WorkbenchSummary>(() => api.workbench.summary(), [])
  const [modalOpen, setModalOpen] = useState(searchParams.get('new') === '1')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [inspectResult, setInspectResult] = useState<LocalFsInspectResult | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [initGitIfMissing, setInitGitIfMissing] = useState(true)
  const [installRdBots, setInstallRdBots] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardAutoChecked, setWizardAutoChecked] = useState(false)
  const [pendingChats, setPendingChats] = useState<DiscoveredWecomChat[]>([])
  const [selectedTargets, setSelectedTargets] = useState<Record<string, string>>({})
  const [bindingChatId, setBindingChatId] = useState<string | null>(null)

  useEffect(() => {
    setModalOpen(searchParams.get('new') === '1')
  }, [searchParams])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) state.reload()
    }, 8000)
    const onVisibility = () => {
      if (!document.hidden) state.reload()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [state.reload])

  const closeModal = () => {
    setModalOpen(false)
    setError(null)
    setInspectResult(null)
    if (searchParams.get('new')) {
      searchParams.delete('new')
      setSearchParams(searchParams, { replace: true })
    }
  }

  const runInspect = async (targetPath: string) => {
    const trimmed = targetPath.trim()
    if (!trimmed) {
      setInspectResult(null)
      return
    }
    setInspecting(true)
    setError(null)
    try {
      const info = await api.localFs.inspect(trimmed)
      setInspectResult(info)
      if (!name.trim() && info.name) {
        setName(info.name)
      }
    } catch (cause) {
      setInspectResult(null)
      setError(cause instanceof ApiError ? cause.message : '目录检查失败')
    } finally {
      setInspecting(false)
    }
  }

  const handlePickFolder = async () => {
    if (!bridge) return
    const selected = await bridge.pickFolder()
    if (!selected) return
    setLocalPath(selected)
    await runInspect(selected)
  }

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await api.projects.create({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) })
      const projectId = result.project.id
      if (localPath.trim()) {
        await api.repo.bindLocal(projectId, {
          path: localPath.trim(),
          ...(inspectResult?.defaultBranch ? { defaultBranch: inspectResult.defaultBranch } : {}),
          initGitIfMissing,
        })
      }
      if (installRdBots) {
        await api.bots.installRdTemplates(projectId)
      }
      notify('项目工作台已就绪', 'success')
      window.dispatchEvent(new Event('projects:changed'))
      closeModal()
      navigate(`/projects/${projectId}`)
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  const summary = state.data
  const system = summary?.system

  useEffect(() => {
    if (!system?.desktopMode || wizardAutoChecked) return
    setWizardAutoChecked(true)
    if (!system.wecom.botConfigured) {
      try {
        if (!window.sessionStorage.getItem('sa.onboarding.dismissed')) {
          setWizardOpen(true)
        }
      } catch {
        setWizardOpen(true)
      }
    }
  }, [system?.desktopMode, system?.wecom.botConfigured, wizardAutoChecked])

  useEffect(() => {
    if (!system?.desktopMode) return
    let alive = true
    const loadPending = async () => {
      try {
        const res = await api.desktop.wecomPendingChats()
        if (alive) setPendingChats(res.items)
      } catch {
        // Ignore polling errors
      }
    }
    void loadPending()
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadPending()
    }, 5000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [system?.desktopMode])

  const defaultTargetProjectId =
    summary?.projects.find((p) => !p.channel)?.id ?? summary?.projects[0]?.id ?? ''

  const handleBindPendingChat = async (chatId: string) => {
    const projectId = selectedTargets[chatId] || defaultTargetProjectId
    if (!projectId) {
      setModalOpen(true)
      return
    }
    setBindingChatId(chatId)
    try {
      await api.desktop.wecomBindPendingChat({ chatId, projectId })
      setPendingChats((prev) => prev.filter((item) => item.chatId !== chatId))
      notify('已将该企业微信群绑定到项目，团队成员现在可以在群里 @机器人 协作了', 'success')
      state.reload()
      window.dispatchEvent(new Event('projects:changed'))
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : '绑定群失败', 'danger')
    } finally {
      setBindingChatId(null)
    }
  }

  const handleDismissPendingChat = async (chatId: string) => {
    await api.desktop.wecomDismissPendingChat(chatId).catch(() => {})
    setPendingChats((prev) => prev.filter((item) => item.chatId !== chatId))
  }

  return (
    <>
      <PageHeader
        title="Superagent 工作台"
        subtitle="全局追踪每个项目的交付进度、正在执行任务的 Worker 以及企业微信实时通道。"
        actions={
          <div style={{ display: 'flex', gap: 8 }}>
            {system?.desktopMode ? (
              <Button variant={system.wecom.wsConnected ? 'subtle' : 'primary'} onClick={() => setWizardOpen(true)}>
                {system.wecom.wsConnected ? '企业微信已连接' : '扫码绑定企业微信'}
              </Button>
            ) : null}
            <Button variant="subtle" onClick={() => navigate('/settings')}>
              <Icon name="settings" size={14} />
              设置
            </Button>
            <Button variant="primary" onClick={() => setModalOpen(true)}>
              <Icon name="plus" size={14} />
              新建项目
            </Button>
          </div>
        }
      />

      {system ? (
        <div className="system-strip">
          <div className="system-strip__item">
            <span className={`dot-live ${system.wecom.wsConnected ? 'dot-live--ok' : system.wecom.botConfigured ? 'dot-live--warn' : ''}`} />
            <span>
              企业微信：
              <strong>{system.wecom.wsConnected ? `${system.wecom.botName} 在线` : system.wecom.botConfigured ? '连接中' : '未绑定'}</strong>
            </span>
          </div>
          <div className="system-strip__item">
            <span className={`dot-live ${system.llm.configured ? 'dot-live--ok' : 'dot-live--warn'}`} />
            <span>
              AI 模型：<strong>{system.llm.configured ? system.llm.model : '未配置 API Key'}</strong>
            </span>
          </div>
          {system.desktopMode ? (
            <button
              type="button"
              className="system-strip__link"
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
              onClick={() => setWizardOpen(true)}
            >
              {system.wecom.wsConnected ? '接入向导 / 更换 →' : '立即扫码绑定 →'}
            </button>
          ) : (
            <Link to="/settings" className="system-strip__link">
              配置管理 →
            </Link>
          )}
        </div>
      ) : null}

      {pendingChats.length > 0 ? (
        <Card title="发现新的企业微信群，等待绑定项目">
          <div className="stack">
            {pendingChats.map((chat) => {
              const chosenId = selectedTargets[chat.chatId] || defaultTargetProjectId
              const projectOptions = (summary?.projects ?? []).map((p) => ({
                value: p.id,
                label: p.channel ? `${p.name}（已绑群，将替换）` : p.name,
              }))
              return (
                <div
                  key={chat.chatId}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '10px 12px',
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-subtle, rgba(255,255,255,0.02))',
                  }}
                >
                  <div style={{ minWidth: 220, flex: 1 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <Badge tone="info" label="新企微群" />
                      <strong className="small">消息触发：{chat.lastMessage || '（群内 @ 机器人）'}</strong>
                    </div>
                    <div className="small muted" style={{ marginTop: 4 }}>
                      发送人：{chat.senderExternalId} · {relativeTime(chat.seenAt)} · 群标识 <code className="mono">{chat.chatId}</code>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    {projectOptions.length > 0 ? (
                      <>
                        <Select
                          ariaLabel="选择绑定项目"
                          value={chosenId}
                          onChange={(value) => setSelectedTargets((prev) => ({ ...prev, [chat.chatId]: value }))}
                          options={projectOptions}
                        />
                        <Button
                          variant="primary"
                          size="sm"
                          loading={bindingChatId === chat.chatId}
                          onClick={() => void handleBindPendingChat(chat.chatId)}
                        >
                          一键绑定到此项目
                        </Button>
                      </>
                    ) : (
                      <Button variant="primary" size="sm" onClick={() => setModalOpen(true)}>
                        先新建项目再绑定
                      </Button>
                    )}
                    <Button variant="subtle" size="sm" onClick={() => void handleDismissPendingChat(chat.chatId)}>
                      忽略
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </Card>
      ) : null}

      {state.loading && !summary ? (
        <Card>
          <Spinner label="正在加载工作台总览…" />
        </Card>
      ) : null}
      {state.error && !summary ? (
        <Card>
          <ErrorState message={state.error} onRetry={state.reload} />
        </Card>
      ) : null}

      {summary ? (
        <div className="stack-lg">
          <div className="stats-row">
            <StatCard label="托管项目" value={summary.totals.projects} hint="支持本机目录 + GitHub 仓库" />
            <StatCard
              label="已完成工单"
              value={`${summary.totals.doneTickets} / ${summary.totals.totalTickets}`}
              tone="success"
              hint={`进行中 ${summary.totals.runningTickets} · 待评审 ${summary.totals.reviewTickets}`}
            />
            <StatCard label="活跃 Worker" value={summary.activeWorkers.length} tone={summary.activeWorkers.length > 0 ? 'info' : 'neutral'} hint="正在运行 Turn 的 Bot" />
            <StatCard
              label="待人工审批"
              value={summary.totals.pendingApprovals}
              tone={summary.totals.pendingApprovals > 0 ? 'warning' : 'neutral'}
              hint="高风险命令 / Diff 确认"
            />
          </div>

          {summary.activeWorkers.length > 0 ? (
            <Card title="正在工作的 Worker">
              <div className="worker-pill-grid">
                {summary.activeWorkers.map((worker) => (
                  <ActiveWorkerPill key={`${worker.botId}-${worker.ticketId}`} worker={worker} />
                ))}
              </div>
            </Card>
          ) : null}

          {summary.pendingApprovals.length > 0 ? (
            <Card title="待人工审批队列">
              <div className="stack-sm">
                {summary.pendingApprovals.map((approval) => (
                  <Link key={approval.id} to={`/projects/${approval.projectId}/tickets/${approval.ticketId}`} className="approval-banner">
                    <div>
                      <strong>{approval.title}</strong>
                      <div className="small muted">
                        {approval.botName ?? 'Worker'} · {approval.projectName} · 风险级别 {approval.riskLevel}
                      </div>
                    </div>
                    <Badge status="blocked" label="去审批 →" />
                  </Link>
                ))}
              </div>
            </Card>
          ) : null}

          {summary.projects.length === 0 ? (
            <Card>
              <EmptyState
                title="还没有项目"
                hint="选择本机项目文件夹或关联 GitHub 仓库，一键初始化 4 位研发 Bot 即可开始。"
                action={
                  <Button variant="primary" onClick={() => setModalOpen(true)}>
                    创建第一个项目
                  </Button>
                }
              />
            </Card>
          ) : (
            <>
              <div className="project-grid">
                {summary.projects.map((project) => (
                  <ProjectCard key={project.id} project={project} />
                ))}
              </div>
              <p className="small muted">
                共 {summary.projects.length} 个项目 · 最近更新{' '}
                {formatDate(
                  summary.projects.reduce(
                    (latest, item) => (!latest || new Date(item.updatedAt) > new Date(latest) ? item.updatedAt : latest),
                    '',
                  ),
                )}
              </p>
            </>
          )}
        </div>
      ) : null}

      <Modal
        open={modalOpen}
        title="新建项目"
        wide
        onClose={closeModal}
        footer={
          <>
            <Button type="button" onClick={closeModal} disabled={busy}>
              取消
            </Button>
            <Button type="button" variant="primary" onClick={create} loading={busy} disabled={!name.trim()}>
              创建并打开工作台
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="关联本机项目文件夹（可选，也可创建后再绑定 GitHub）" hint="选择本机文件夹后将自动检测 Git 分支与远程仓库。">
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                value={localPath}
                onChange={(event) => setLocalPath(event.target.value)}
                onBlur={() => localPath.trim() && void runInspect(localPath)}
                placeholder="例如：D:\workspace\my-app"
              />
              {bridge ? (
                <Button type="button" variant="subtle" onClick={handlePickFolder}>
                  选择文件夹…
                </Button>
              ) : null}
              <Button type="button" variant="ghost" loading={inspecting} onClick={() => void runInspect(localPath)} disabled={!localPath.trim()}>
                检测
              </Button>
            </div>
          </Field>

          {inspectResult ? (
            <div className={`notice ${inspectResult.exists && inspectResult.isDirectory ? 'notice--info' : 'notice--danger'}`}>
              {!inspectResult.exists || !inspectResult.isDirectory ? (
                <span>目录不存在或不是文件夹：{inspectResult.resolvedPath}</span>
              ) : inspectResult.isGitRepo ? (
                <span>
                  已识别 Git 仓库 · 默认分支 <code>{inspectResult.defaultBranch ?? inspectResult.branch ?? 'main'}</code>
                  {inspectResult.githubFullName ? ` · 关联 GitHub ${inspectResult.githubFullName}` : ''}
                </span>
              ) : (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span>目录存在但尚无 .git 仓库</span>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                    <input type="checkbox" checked={initGitIfMissing} onChange={(e) => setInitGitIfMissing(e.target.checked)} />
                    绑定时自动 git init
                  </label>
                </div>
              )}
            </div>
          ) : null}

          <Field label="项目名称" hint="创建后可在设置中修改。">
            <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：增长实验平台" maxLength={80} autoFocus />
          </Field>
          <Field label="项目说明（可选）">
            <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这个项目负责什么？" maxLength={2000} />
          </Field>

          <label className="checkbox-row">
            <input type="checkbox" checked={installRdBots} onChange={(e) => setInstallRdBots(e.target.checked)} />
            <span>自动安装 4 位内置研发 Worker（PM / 架构师 / 开发工程师 / 测试工程师）</span>
          </label>

          <ErrorNotice message={error} />
        </div>
      </Modal>

      {system ? (
        <OnboardingWizard
          open={wizardOpen}
          status={system}
          onClose={() => {
            setWizardOpen(false)
            try {
              window.sessionStorage.setItem('sa.onboarding.dismissed', '1')
            } catch {
              // ignore storage errors
            }
          }}
          onCompleted={() => state.reload()}
          onCreateFirstProject={() => setModalOpen(true)}
        />
      ) : null}
    </>
  )
}
