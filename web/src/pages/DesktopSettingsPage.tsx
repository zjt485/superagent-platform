import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError, type DesktopSettingsView, type DesktopSystemStatus } from '../api'
import { Badge, Button, Card, ErrorNotice, ErrorState, Field, PageHeader, Select, Spinner, StatCard, useAsync, useToast } from '../components'
import { LLM_PRESETS, OnboardingWizard } from '../components/OnboardingWizard'
import { getDesktopBridge } from '../desktop'

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`
  const hours = Math.floor(seconds / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`
}

interface ProbeState {
  busy: boolean
  ok: boolean | null
  message: string | null
}

const IDLE_PROBE: ProbeState = { busy: false, ok: null, message: null }

export function DesktopSettingsPage() {
  const navigate = useNavigate()
  const { notify } = useToast()
  const bridge = getDesktopBridge()
  const state = useAsync(async () => {
    const [status, settings] = await Promise.all([api.desktop.status(), api.desktop.settings()])
    return { status, settings }
  }, [])

  const [form, setForm] = useState({
    AGENT_RUNTIME: 'openai' as DesktopSettingsView['AGENT_RUNTIME'],
    CORE_ROUTER: 'llm' as DesktopSettingsView['CORE_ROUTER'],
    LLM_BASE_URL: '',
    LLM_MODEL: '',
    LLM_API_KEY: '',
    WECOM_BOT_ID: '',
    WECOM_BOT_SECRET: '',
    WECOM_BOT_NAME: 'Superagent',
    WECOM_OWNER_USER_ID: '',
    GITHUB_MODE: 'auto' as DesktopSettingsView['GITHUB_MODE'],
    GITHUB_TOKEN: '',
  })

  const [presetId, setPresetId] = useState<'deepseek' | 'qwen' | 'openai' | 'custom'>('deepseek')
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1)
  const [saving, setSaving] = useState(false)
  const [savingLlm, setSavingLlm] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [requiresRestart, setRequiresRestart] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [llmProbe, setLlmProbe] = useState<ProbeState>(IDLE_PROBE)
  const [wecomProbe, setWecomProbe] = useState<ProbeState>(IDLE_PROBE)
  const [githubProbe, setGithubProbe] = useState<ProbeState>(IDLE_PROBE)

  useEffect(() => {
    const s: DesktopSettingsView | undefined = state.data?.settings
    if (!s) return
    setForm({
      AGENT_RUNTIME: s.AGENT_RUNTIME || 'openai',
      CORE_ROUTER: s.CORE_ROUTER || 'llm',
      LLM_BASE_URL: s.LLM_BASE_URL || '',
      LLM_MODEL: s.LLM_MODEL || '',
      LLM_API_KEY: '',
      WECOM_BOT_ID: s.WECOM_BOT_ID || '',
      WECOM_BOT_SECRET: '',
      WECOM_BOT_NAME: s.WECOM_BOT_NAME || 'Superagent',
      WECOM_OWNER_USER_ID: s.WECOM_OWNER_USER_ID || '',
      GITHUB_MODE: s.GITHUB_MODE || 'auto',
      GITHUB_TOKEN: '',
    })
    const matched = LLM_PRESETS.find((p) => p.id !== 'custom' && p.baseUrl === s.LLM_BASE_URL)
    setPresetId(matched ? matched.id : 'custom')
  }, [state.data])

  const status: DesktopSystemStatus | undefined = state.data?.status
  const settings: DesktopSettingsView | undefined = state.data?.settings

  const selectPreset = (id: 'deepseek' | 'qwen' | 'openai' | 'custom') => {
    setPresetId(id)
    const found = LLM_PRESETS.find((p) => p.id === id)
    if (found && id !== 'custom') {
      setForm((prev) => ({ ...prev, LLM_BASE_URL: found.baseUrl, LLM_MODEL: found.model }))
    }
  }

  const saveQuickLlm = async () => {
    setSavingLlm(true)
    setLlmProbe(IDLE_PROBE)
    try {
      const payload: Record<string, string> = {
        AGENT_RUNTIME: 'openai',
        CORE_ROUTER: 'llm',
        LLM_BASE_URL: form.LLM_BASE_URL.trim(),
        LLM_MODEL: form.LLM_MODEL.trim(),
      }
      if (form.LLM_API_KEY.trim()) {
        payload.LLM_API_KEY = form.LLM_API_KEY.trim()
      }
      const probe = await api.desktop.testLlm({
        baseUrl: form.LLM_BASE_URL.trim() || undefined,
        model: form.LLM_MODEL.trim() || undefined,
        apiKey: form.LLM_API_KEY.trim() || undefined,
      })
      setLlmProbe({ busy: false, ok: probe.ok, message: probe.message })
      if (!probe.ok) return

      const res = await api.desktop.saveSettings(payload)
      setRequiresRestart(res.requiresRestart)
      if (bridge) {
        await bridge.restartBackend()
        setRequiresRestart(false)
        notify('AI 模型配置已保存并立即生效', 'success')
      } else {
        notify('AI 模型配置已保存', 'success')
      }
      state.reload()
    } catch (cause) {
      setLlmProbe({ busy: false, ok: false, message: cause instanceof ApiError ? cause.message : '保存失败' })
    } finally {
      setSavingLlm(false)
    }
  }

  const saveAll = async (event: React.FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const payload: Record<string, string> = {
        AGENT_RUNTIME: form.AGENT_RUNTIME,
        CORE_ROUTER: form.CORE_ROUTER,
        LLM_BASE_URL: form.LLM_BASE_URL.trim(),
        LLM_MODEL: form.LLM_MODEL.trim(),
        WECOM_BOT_ID: form.WECOM_BOT_ID.trim(),
        WECOM_BOT_NAME: form.WECOM_BOT_NAME.trim() || 'Superagent',
        WECOM_OWNER_USER_ID: form.WECOM_OWNER_USER_ID.trim(),
        GITHUB_MODE: form.GITHUB_MODE,
      }
      if (form.LLM_API_KEY.trim()) payload.LLM_API_KEY = form.LLM_API_KEY.trim()
      if (form.WECOM_BOT_SECRET.trim()) payload.WECOM_BOT_SECRET = form.WECOM_BOT_SECRET.trim()
      if (form.GITHUB_TOKEN.trim()) payload.GITHUB_TOKEN = form.GITHUB_TOKEN.trim()

      const res = await api.desktop.saveSettings(payload)
      setRequiresRestart(res.requiresRestart)
      notify(`已保存 ${res.updatedKeys.length} 项配置到 ${res.envFile}`, 'success')
      state.reload()
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '保存配置失败')
    } finally {
      setSaving(false)
    }
  }

  const handleRestartBackend = async () => {
    if (!bridge) return
    setRestarting(true)
    try {
      await bridge.restartBackend()
      notify('后台服务已重启并应用新配置', 'success')
      setRequiresRestart(false)
      state.reload()
    } catch {
      notify('重启后台失败，请手动重启桌面应用', 'danger')
    } finally {
      setRestarting(false)
    }
  }

  const testWecom = async () => {
    setWecomProbe({ busy: true, ok: null, message: null })
    try {
      const res = await api.desktop.testWecom({
        botId: form.WECOM_BOT_ID.trim() || undefined,
        secret: form.WECOM_BOT_SECRET.trim() || undefined,
      })
      setWecomProbe({ busy: false, ok: res.ok, message: res.message })
    } catch (cause) {
      setWecomProbe({ busy: false, ok: false, message: cause instanceof ApiError ? cause.message : '检测失败' })
    }
  }

  const testGithub = async () => {
    setGithubProbe({ busy: true, ok: null, message: null })
    try {
      const res = await api.desktop.testGithub({
        token: form.GITHUB_TOKEN.trim() || undefined,
      })
      setGithubProbe({ busy: false, ok: res.ok, message: res.message })
    } catch (cause) {
      setGithubProbe({ busy: false, ok: false, message: cause instanceof ApiError ? cause.message : '验证失败' })
    }
  }

  if (state.loading && !state.data) {
    return (
      <div className="full-page-center" style={{ minHeight: 260 }}>
        <Spinner label="正在读取本机配置与服务状态…" />
      </div>
    )
  }

  if (state.error && !state.data) {
    return (
      <Card>
        <ErrorState message={state.error} onRetry={state.reload} />
      </Card>
    )
  }

  return (
    <div className="stack-lg">
      <PageHeader
        title="连接与设置"
        subtitle="扫码绑定企业微信、选择 AI 模型，无需理解底层配置即可使用。"
        actions={
          requiresRestart && bridge ? (
            <Button variant="primary" loading={restarting} onClick={handleRestartBackend}>
              立即重启后台应用新配置
            </Button>
          ) : null
        }
      />

      <ErrorNotice message={error || state.error} />

      {status ? (
        <div className="stats-row">
          <StatCard
            label="运行状态"
            value={status.desktopMode ? '本地桌面工作台' : 'Web 服务'}
            hint={`已运行 ${formatUptime(status.uptimeSeconds)}`}
            tone="brand"
          />
          <StatCard
            label="企业微信连接"
            value={status.wecom.wsConnected ? '已在线' : status.wecom.botConfigured ? '连接中' : '未绑定'}
            hint={status.wecom.lastError || (status.wecom.botConfigured ? status.wecom.botName : '点击下方扫码一键绑定')}
            tone={status.wecom.wsConnected ? 'success' : status.wecom.botConfigured ? 'warning' : 'neutral'}
          />
          <StatCard
            label="AI 大脑"
            value={status.llm.configured ? status.llm.model || status.llm.runtime : '未配置'}
            hint={status.llm.configured ? '模型已就绪' : '请选择模型并填入 API Key'}
            tone={status.llm.configured ? 'success' : 'warning'}
          />
          <StatCard
            label="企业负责人"
            value={status.wecom.ownerUserId ? status.wecom.ownerUserId : '待自动关联'}
            hint={status.wecom.ownerUserId ? '已绑定企微管理员' : '在企微给机器人发句「你好」自动识别'}
            tone={status.wecom.ownerUserId ? 'info' : 'neutral'}
          />
        </div>
      ) : null}

      {requiresRestart ? (
        <div className="notice notice--info" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span>新配置已写入本机文件，重启后台服务后立即生效。</span>
          {bridge ? (
            <Button size="sm" variant="primary" loading={restarting} onClick={handleRestartBackend}>
              重启后台服务
            </Button>
          ) : null}
        </div>
      ) : null}

      <Card
        title="1. 企业微信连接"
        extra={
          status ? (
            <Badge
              tone={status.wecom.wsConnected ? 'success' : status.wecom.botConfigured ? 'warning' : 'neutral'}
              label={status.wecom.wsConnected ? '已连接' : status.wecom.botConfigured ? '连接中' : '未绑定'}
            />
          ) : null
        }
      >
        <div className="stack">
          <p className="muted" style={{ margin: 0 }}>
            用手机企业微信扫一下二维码即可自动创建机器人并连接本机电脑，无需公网 IP、域名或手动复制密钥。绑定后在企微里给机器人发一句「你好」即可自动绑定企业负责人身份。
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setWizardStep(1)
                setWizardOpen(true)
              }}
            >
              {status?.wecom.botConfigured ? '扫码更换 / 重新绑定企业微信' : '扫码一键绑定企业微信'}
            </Button>
            <Button type="button" variant="subtle" loading={wecomProbe.busy} onClick={testWecom}>
              检测当前连接
            </Button>
          </div>
          {wecomProbe.message ? (
            <div className={`notice ${wecomProbe.ok ? 'notice--success' : 'notice--danger'}`}>{wecomProbe.message}</div>
          ) : null}
        </div>
      </Card>

      <Card
        title="2. AI 模型设置"
        extra={
          status?.llm.configured ? <Badge tone="success" label={status.llm.model || '已就绪'} /> : <Badge tone="warning" label="待配置" />
        }
      >
        <div className="stack">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
            {LLM_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => selectPreset(preset.id)}
                className={`btn ${presetId === preset.id ? 'btn--primary' : 'btn--subtle'}`}
                style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '10px 12px', height: 'auto', textAlign: 'left' }}
              >
                <strong>{preset.label}</strong>
                <span className="small" style={{ opacity: 0.8, fontWeight: 400 }}>{preset.hint}</span>
              </button>
            ))}
          </div>

          {presetId === 'custom' ? (
            <div className="form-grid-2">
              <Field label="API 地址 (Base URL)">
                <input
                  className="input"
                  value={form.LLM_BASE_URL}
                  onChange={(e) => setForm({ ...form, LLM_BASE_URL: e.target.value })}
                  placeholder="https://api.deepseek.com/v1"
                />
              </Field>
              <Field label="模型名称">
                <input
                  className="input"
                  value={form.LLM_MODEL}
                  onChange={(e) => setForm({ ...form, LLM_MODEL: e.target.value })}
                  placeholder="deepseek-chat"
                />
              </Field>
            </div>
          ) : null}

          <Field
            label="API Key"
            hint={settings?.hasLlmApiKey ? '已在本机保存密钥；留空点击测试可验证现有密钥，或输入新密钥覆盖' : '仅保存在你本机 .env 文件中'}
          >
            <input
              type="password"
              className="input"
              value={form.LLM_API_KEY}
              onChange={(e) => setForm({ ...form, LLM_API_KEY: e.target.value })}
              placeholder={settings?.hasLlmApiKey ? '已保存（如需更换请重新输入）' : 'sk-...'}
            />
          </Field>

          <div style={{ display: 'flex', gap: 10 }}>
            <Button type="button" variant="primary" loading={savingLlm} onClick={saveQuickLlm}>
              测试并保存模型
            </Button>
          </div>
          {llmProbe.message ? (
            <div className={`notice ${llmProbe.ok ? 'notice--success' : 'notice--danger'}`}>{llmProbe.message}</div>
          ) : null}
        </div>
      </Card>

      <details>
        <summary className="small muted" style={{ cursor: 'pointer', padding: '6px 0' }}>
          开发者高级配置（手动填写 Bot ID / Secret、自建应用、GitHub Token 与本机目录）
        </summary>
        <form className="stack-lg" style={{ marginTop: 14 }} onSubmit={saveAll}>
          <Card title="高级运行时与模型参数">
            <div className="form-grid-2">
              <Field label="运行时引擎 (AGENT_RUNTIME)">
                <Select
                  ariaLabel="运行时引擎"
                  value={form.AGENT_RUNTIME}
                  onChange={(value) => setForm({ ...form, AGENT_RUNTIME: value as DesktopSettingsView['AGENT_RUNTIME'] })}
                  options={[
                    { value: 'openai', label: 'openai（OpenAI 兼容协议）' },
                    { value: 'fake', label: 'fake（离线演示模式）' },
                    { value: 'command', label: 'command（外部 CLI 执行器）' },
                  ]}
                />
              </Field>
              <Field label="群聊路由模式 (CORE_ROUTER)">
                <Select
                  ariaLabel="群聊路由模式"
                  value={form.CORE_ROUTER}
                  onChange={(value) => setForm({ ...form, CORE_ROUTER: value as DesktopSettingsView['CORE_ROUTER'] })}
                  options={[
                    { value: 'llm', label: 'llm（智能多 Bot 调度）' },
                    { value: 'rule', label: 'rule（规则调度）' },
                  ]}
                />
              </Field>
              <Field label="API Base URL">
                <input className="input" value={form.LLM_BASE_URL} onChange={(e) => setForm({ ...form, LLM_BASE_URL: e.target.value })} />
              </Field>
              <Field label="默认模型名称">
                <input className="input" value={form.LLM_MODEL} onChange={(e) => setForm({ ...form, LLM_MODEL: e.target.value })} />
              </Field>
            </div>
          </Card>

          <Card title="企业微信底层凭据（手动覆盖）">
            <div className="form-grid-2">
              <Field label="WECOM_BOT_ID">
                <input className="input" value={form.WECOM_BOT_ID} onChange={(e) => setForm({ ...form, WECOM_BOT_ID: e.target.value })} placeholder="bot_..." />
              </Field>
              <Field label="WECOM_BOT_SECRET" hint={settings?.hasWecomBotSecret ? '已保存，留空保持不变' : undefined}>
                <input
                  type="password"
                  className="input"
                  value={form.WECOM_BOT_SECRET}
                  onChange={(e) => setForm({ ...form, WECOM_BOT_SECRET: e.target.value })}
                  placeholder={settings?.hasWecomBotSecret ? '已保存' : '输入 Secret'}
                />
              </Field>
              <Field label="WECOM_BOT_NAME">
                <input className="input" value={form.WECOM_BOT_NAME} onChange={(e) => setForm({ ...form, WECOM_BOT_NAME: e.target.value })} />
              </Field>
              <Field label="WECOM_OWNER_USER_ID">
                <input className="input" value={form.WECOM_OWNER_USER_ID} onChange={(e) => setForm({ ...form, WECOM_OWNER_USER_ID: e.target.value })} />
              </Field>
            </div>
          </Card>

          <Card
            title="GitHub 仓库关联与 PR 合并"
            extra={
              <Button type="button" size="sm" variant="subtle" loading={githubProbe.busy} onClick={testGithub}>
                验证 Token
              </Button>
            }
          >
            <div className="form-grid-2">
              <Field label="GitHub 接入模式">
                <Select
                  ariaLabel="GitHub 接入模式"
                  value={form.GITHUB_MODE}
                  onChange={(value) => setForm({ ...form, GITHUB_MODE: value as DesktopSettingsView['GITHUB_MODE'] })}
                  options={[
                    { value: 'auto', label: 'auto（自动优先 App / PAT）' },
                    { value: 'pat', label: 'pat（Personal Access Token）' },
                    { value: 'app', label: 'app（GitHub App）' },
                    { value: 'mock', label: 'mock（仅模拟）' },
                  ]}
                />
              </Field>
              <Field label="GitHub Personal Access Token" hint={settings?.hasGithubToken ? '已保存 Token，留空保持不变' : undefined}>
                <input
                  type="password"
                  className="input"
                  value={form.GITHUB_TOKEN}
                  onChange={(e) => setForm({ ...form, GITHUB_TOKEN: e.target.value })}
                  placeholder={settings?.hasGithubToken ? '已保存' : 'ghp_...'}
                />
              </Field>
            </div>
            {githubProbe.message ? (
              <div className={`notice ${githubProbe.ok ? 'notice--success' : 'notice--danger'}`}>{githubProbe.message}</div>
            ) : null}
          </Card>

          {status ? (
            <Card title="本机数据与目录">
              <div className="kv-list">
                <div>
                  <span>配置文件 (.env)</span>
                  <code className="mono">{status.envFile ?? '—'}</code>
                </div>
                <div>
                  <span>嵌入式数据库 (PGlite)</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <code className="mono">{status.pgliteDir ?? '—'}</code>
                    {bridge && status.pgliteDir ? (
                      <Button type="button" size="sm" variant="subtle" onClick={() => status.pgliteDir && void bridge.openFolder(status.pgliteDir)}>
                        打开文件夹
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div>
                  <span>Agent 沙盒工作区</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <code className="mono">{status.workspacesDir ?? '—'}</code>
                    {bridge && status.workspacesDir ? (
                      <Button type="button" size="sm" variant="subtle" onClick={() => status.workspacesDir && void bridge.openFolder(status.workspacesDir)}>
                        打开文件夹
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            </Card>
          ) : null}

          <div className="page-footer-bar">
            <Button type="submit" variant="primary" loading={saving}>
              保存全部高级设置
            </Button>
          </div>
        </form>
      </details>

      {status ? (
        <OnboardingWizard
          open={wizardOpen}
          status={status}
          initialStep={wizardStep}
          onClose={() => setWizardOpen(false)}
          onCompleted={() => state.reload()}
          onCreateFirstProject={() => {
            setWizardOpen(false)
            navigate('/?new=1')
          }}
        />
      ) : null}
    </div>
  )
}
