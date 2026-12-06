import { useEffect, useState } from 'react'
import { api, ApiError, type DesktopSettingsView, type DesktopSystemStatus } from '../api'
import { Button, Card, ErrorNotice, Field, PageHeader, Spinner, StatCard, useAsync, useToast } from '../components'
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
    WECOM_BOT_NAME: 'Grok Bot',
    WECOM_OWNER_USER_ID: '',
    GITHUB_MODE: 'auto' as DesktopSettingsView['GITHUB_MODE'],
    GITHUB_TOKEN: '',
  })

  const [saving, setSaving] = useState(false)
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
      WECOM_BOT_NAME: s.WECOM_BOT_NAME || 'Grok Bot',
      WECOM_OWNER_USER_ID: s.WECOM_OWNER_USER_ID || '',
      GITHUB_MODE: s.GITHUB_MODE || 'auto',
      GITHUB_TOKEN: '',
    })
  }, [state.data])

  const status: DesktopSystemStatus | undefined = state.data?.status
  const settings: DesktopSettingsView | undefined = state.data?.settings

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
        WECOM_BOT_NAME: form.WECOM_BOT_NAME.trim() || 'Grok Bot',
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

  const testLlm = async () => {
    setLlmProbe({ busy: true, ok: null, message: null })
    try {
      const res = await api.desktop.testLlm({
        baseUrl: form.LLM_BASE_URL.trim() || undefined,
        model: form.LLM_MODEL.trim() || undefined,
        apiKey: form.LLM_API_KEY.trim() || undefined,
      })
      setLlmProbe({ busy: false, ok: res.ok, message: res.message })
    } catch (cause) {
      setLlmProbe({ busy: false, ok: false, message: cause instanceof ApiError ? cause.message : '测试请求失败' })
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

  return (
    <div className="stack-lg">
      <PageHeader
        title="桌面端设置与通道"
        subtitle="无需手动编辑 .env：在本机配置大模型、企业微信零穿透长连接与 GitHub Token。"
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
            label="运行时"
            value={status.desktopMode ? 'Desktop 自托管' : 'Web 服务'}
            hint={`端口 ${status.port} · 已运行 ${formatUptime(status.uptimeSeconds)}`}
            tone="brand"
          />
          <StatCard
            label="企业微信长连接"
            value={status.wecom.wsConnected ? 'WS 已在线' : status.wecom.botConfigured ? '已配置待重连' : '未配置'}
            hint={status.wecom.lastError || (status.wecom.botConfigured ? status.wecom.botName : '填写 Bot ID / Secret 即可零穿透接入')}
            tone={status.wecom.wsConnected ? 'success' : status.wecom.botConfigured ? 'warning' : 'neutral'}
          />
          <StatCard
            label="大模型内核"
            value={status.llm.configured ? status.llm.model || status.llm.runtime : '未配置密钥'}
            hint={status.llm.baseUrl || status.llm.runtime}
            tone={status.llm.configured ? 'success' : 'warning'}
          />
          <StatCard
            label="GitHub 模式"
            value={status.github.mode.toUpperCase()}
            hint={status.github.configured ? '可直接创建分支与 PR' : '未配置 Token / App，仅本地 Git'}
            tone={status.github.configured ? 'info' : 'neutral'}
          />
        </div>
      ) : null}

      {requiresRestart ? (
        <div className="notice notice--info" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span>新配置已写入本机环境文件，重启后台服务后立即生效。</span>
          {bridge ? (
            <Button size="sm" variant="primary" loading={restarting} onClick={handleRestartBackend}>
              重启后台服务
            </Button>
          ) : null}
        </div>
      ) : null}

      <form className="stack-lg" onSubmit={saveAll}>
        <Card
          title="1. 大模型推理接入（LLM）"
          extra={
            <Button type="button" size="sm" variant="subtle" loading={llmProbe.busy} onClick={testLlm}>
              测试连通性
            </Button>
          }
        >
          <div className="form-grid-2">
            <Field label="运行时引擎" hint="推荐 openai（兼容 OpenAI / Grok / DeepSeek / Ollama 等协议）">
              <select
                className="input"
                value={form.AGENT_RUNTIME}
                onChange={(e) => setForm({ ...form, AGENT_RUNTIME: e.target.value as DesktopSettingsView['AGENT_RUNTIME'] })}
              >
                <option value="openai">openai（OpenAI 兼容协议）</option>
                <option value="fake">fake（离线演示模式）</option>
                <option value="command">command（外部 CLI 执行器）</option>
              </select>
            </Field>
            <Field label="群聊路由模式" hint="llm 使用模型智能分派 Bot；rule 按规则与 @ 提及分派">
              <select
                className="input"
                value={form.CORE_ROUTER}
                onChange={(e) => setForm({ ...form, CORE_ROUTER: e.target.value as DesktopSettingsView['CORE_ROUTER'] })}
              >
                <option value="llm">llm（智能多 Bot 调度）</option>
                <option value="rule">rule（规则调度）</option>
              </select>
            </Field>
            <Field label="API Base URL" hint="例如 https://api.x.ai/v1、https://api.deepseek.com/v1 或本机 Ollama">
              <input
                className="input"
                value={form.LLM_BASE_URL}
                onChange={(e) => setForm({ ...form, LLM_BASE_URL: e.target.value })}
                placeholder="https://api.openai.com/v1"
              />
            </Field>
            <Field label="默认模型名称" hint="单个 Bot 也可在花名册里单独覆盖模型与密钥引用">
              <input
                className="input"
                value={form.LLM_MODEL}
                onChange={(e) => setForm({ ...form, LLM_MODEL: e.target.value })}
                placeholder="grok-3 / gpt-4o / deepseek-chat"
              />
            </Field>
          </div>
          <Field
            label="API Key"
            hint={
              settings?.hasLlmApiKey
                ? '已在本机保存密钥，留空表示保持现有密钥不变'
                : '仅保存在你本机 .env 文件中，不会上传到任何第三方服务器'
            }
          >
            <input
              type="password"
              className="input"
              value={form.LLM_API_KEY}
              onChange={(e) => setForm({ ...form, LLM_API_KEY: e.target.value })}
              placeholder={settings?.hasLlmApiKey ? '已保存（如需更换请重新输入）' : 'sk-...'}
            />
          </Field>
          {llmProbe.message ? (
            <div className={`notice ${llmProbe.ok ? 'notice--success' : 'notice--danger'}`}>{llmProbe.message}</div>
          ) : null}
        </Card>

        <Card
          title="2. 企业微信智能机器人（零公网 IP / 免内网穿透）"
          extra={
            <Button type="button" size="sm" variant="subtle" loading={wecomProbe.busy} onClick={testWecom}>
              检测 WS 长连接
            </Button>
          }
        >
          <p className="muted" style={{ marginTop: 0 }}>
            通过企业微信智能机器人 Outbound WebSocket 长连接主动连向腾讯服务器，家中闲置电脑无需公网 IP、无需域名或 ngrok，拉进群即可在群里 @ 机器人下发任务、查看 <code>/diff</code> 或执行 <code>/merge</code>。
          </p>
          <div className="form-grid-2">
            <Field label="智能机器人 Bot ID" hint="在企业微信管理后台「安全与管理 → 智能机器人 → 长连接模式」获取">
              <input
                className="input"
                value={form.WECOM_BOT_ID}
                onChange={(e) => setForm({ ...form, WECOM_BOT_ID: e.target.value })}
                placeholder="bot_..."
              />
            </Field>
            <Field
              label="Bot Secret"
              hint={settings?.hasWecomBotSecret ? '已在本机保存 Secret，留空保持不变' : '智能机器人长连接密钥'}
            >
              <input
                type="password"
                className="input"
                value={form.WECOM_BOT_SECRET}
                onChange={(e) => setForm({ ...form, WECOM_BOT_SECRET: e.target.value })}
                placeholder={settings?.hasWecomBotSecret ? '已保存（如需更换请重新输入）' : '输入 Secret'}
              />
            </Field>
            <Field label="机器人展示名称">
              <input
                className="input"
                value={form.WECOM_BOT_NAME}
                onChange={(e) => setForm({ ...form, WECOM_BOT_NAME: e.target.value })}
                placeholder="Grok Bot"
              />
            </Field>
            <Field label="你的企微 UserID（自动提权）" hint="填入你在企业微信通讯录里的账号 ID，桌面端管理员将自动拥有群内 /approve /merge 权限">
              <input
                className="input"
                value={form.WECOM_OWNER_USER_ID}
                onChange={(e) => setForm({ ...form, WECOM_OWNER_USER_ID: e.target.value })}
                placeholder="例如 ZhangSan"
              />
            </Field>
          </div>
          {wecomProbe.message ? (
            <div className={`notice ${wecomProbe.ok ? 'notice--success' : 'notice--danger'}`}>{wecomProbe.message}</div>
          ) : null}
        </Card>

        <Card
          title="3. GitHub 仓库关联与 PR 合并（PAT 零配置推荐）"
          extra={
            <Button type="button" size="sm" variant="subtle" loading={githubProbe.busy} onClick={testGithub}>
              验证 Token
            </Button>
          }
        >
          <div className="form-grid-2">
            <Field label="GitHub 接入模式" hint="家中自部署推荐 auto 或 pat（仅需一个 Personal Access Token，无需注册 GitHub App）">
              <select
                className="input"
                value={form.GITHUB_MODE}
                onChange={(e) => setForm({ ...form, GITHUB_MODE: e.target.value as DesktopSettingsView['GITHUB_MODE'] })}
              >
                <option value="auto">auto（自动优先 App / PAT）</option>
                <option value="pat">pat（Personal Access Token）</option>
                <option value="app">app（GitHub App）</option>
                <option value="mock">mock（仅模拟）</option>
              </select>
            </Field>
            <Field
              label="GitHub Personal Access Token"
              hint={settings?.hasGithubToken ? '已保存 Token，留空保持不变' : '需要 repo 权限，用于自动创建分支、发起 PR 与合并 PR'}
            >
              <input
                type="password"
                className="input"
                value={form.GITHUB_TOKEN}
                onChange={(e) => setForm({ ...form, GITHUB_TOKEN: e.target.value })}
                placeholder={settings?.hasGithubToken ? '已保存（如需更换请重新输入）' : 'ghp_... / github_pat_...'}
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
                <code className="mono">{status.envFile}</code>
              </div>
              <div>
                <span>嵌入式数据库 (PGlite)</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <code className="mono">{status.pgliteDir}</code>
                  {bridge ? (
                    <Button type="button" size="sm" variant="subtle" onClick={() => void bridge.openFolder(status.pgliteDir)}>
                      打开文件夹
                    </Button>
                  ) : null}
                </div>
              </div>
              <div>
                <span>Agent 沙盒工作区</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <code className="mono">{status.workspacesDir}</code>
                  {bridge ? (
                    <Button type="button" size="sm" variant="subtle" onClick={() => void bridge.openFolder(status.workspacesDir)}>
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
            保存全部设置到本地
          </Button>
        </div>
      </form>
    </div>
  )
}
