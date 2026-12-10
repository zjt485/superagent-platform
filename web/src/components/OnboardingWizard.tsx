import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, type DesktopSystemStatus, type WecomQrSession } from '../api'
import { Badge, Button, ErrorNotice, Field, Modal, Spinner, useToast } from '../components'
import { getDesktopBridge } from '../desktop'
import { safeUrl } from '../format'

export const LLM_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hint: '性价比高，国内直连稳定' },
  { id: 'qwen', label: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', hint: '阿里云百炼兼容模式' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', hint: '需要可访问 OpenAI 的网络' },
  { id: 'custom', label: '自定义', baseUrl: '', model: '', hint: '兼容 OpenAI 协议的任意网关或本地 Ollama' },
] as const

interface OnboardingWizardProps {
  open: boolean
  status: DesktopSystemStatus
  initialStep?: 1 | 2 | 3
  onClose: () => void
  onCompleted: () => void
  onCreateFirstProject: () => void
}

export function OnboardingWizard({
  open,
  status,
  initialStep = 1,
  onClose,
  onCompleted,
  onCreateFirstProject,
}: OnboardingWizardProps) {
  const { notify } = useToast()
  const bridge = getDesktopBridge()
  const [step, setStep] = useState<1 | 2 | 3>(initialStep)

  // Step 1: WeCom QR
  const [qr, setQr] = useState<WecomQrSession | null>(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrState, setQrState] = useState<'idle' | 'pending' | 'scanned' | 'expired' | 'connected'>('idle')
  const [qrError, setQrError] = useState<string | null>(null)
  const [forceRescan, setForceRescan] = useState(false)
  const [manualBotId, setManualBotId] = useState('')
  const [manualSecret, setManualSecret] = useState('')
  const [manualSaving, setManualSaving] = useState(false)

  // Step 2: AI model preset
  const [presetId, setPresetId] = useState<'deepseek' | 'qwen' | 'openai' | 'custom'>('deepseek')
  const [baseUrl, setBaseUrl] = useState<string>(LLM_PRESETS[0].baseUrl)
  const [model, setModel] = useState<string>(LLM_PRESETS[0].model)
  const [apiKey, setApiKey] = useState('')
  const [editingLlm, setEditingLlm] = useState(false)
  const [llmBusy, setLlmBusy] = useState(false)
  const [llmError, setLlmError] = useState<string | null>(null)

  const isWecomReady = qrState === 'connected' || (status.wecom.wsConnected && !forceRescan) || (status.wecom.botConfigured && !forceRescan)
  const isLlmReady = status.llm.configured && status.llm.runtime !== 'fake'

  useEffect(() => {
    if (open) {
      setStep(initialStep)
      setForceRescan(false)
      setQrError(null)
      setLlmError(null)
      setEditingLlm(false)
    }
  }, [open, initialStep])

  const loadQr = useCallback(async () => {
    setQrLoading(true)
    setQrError(null)
    setQrState('pending')
    try {
      const session = await api.desktop.wecomQrStart()
      setQr(session)
    } catch (cause) {
      setQrState('idle')
      setQrError(cause instanceof ApiError ? cause.message : '获取企业微信二维码失败，请检查网络连接或展开下方手动填写')
    } finally {
      setQrLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open || step !== 1 || isWecomReady) return
    if (!qr && !qrLoading && !qrError) {
      void loadQr()
    }
  }, [open, step, isWecomReady, qr, qrLoading, qrError, loadQr])

  useEffect(() => {
    if (!open || step !== 1 || !qr || qrState === 'expired' || qrState === 'connected') return
    let cancelled = false
    const timer = window.setInterval(async () => {
      if (cancelled) return
      try {
        const res = await api.desktop.wecomQrPoll(qr.scode)
        if (cancelled) return
        if (res.status === 'scanned') {
          setQrState('scanned')
        } else if (res.status === 'expired') {
          setQrState('expired')
        } else if (res.status === 'success') {
          setQrState('connected')
          setForceRescan(false)
          notify('企业微信绑定成功，长连接已就绪', 'success')
          onCompleted()
        }
      } catch {
        // Ignore transient poll errors and retry on next tick
      }
    }, 2500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [open, step, qr, qrState, notify, onCompleted])

  const saveManualBot = async () => {
    if (!manualBotId.trim() || !manualSecret.trim()) return
    setManualSaving(true)
    setQrError(null)
    try {
      await api.desktop.saveSettings({
        WECOM_BOT_ID: manualBotId.trim(),
        WECOM_BOT_SECRET: manualSecret.trim(),
      })
      setQrState('connected')
      setForceRescan(false)
      notify('已保存机器人凭证并连接企业微信', 'success')
      onCompleted()
    } catch (cause) {
      setQrError(cause instanceof ApiError ? cause.message : '保存失败')
    } finally {
      setManualSaving(false)
    }
  }

  const selectPreset = (id: 'deepseek' | 'qwen' | 'openai' | 'custom') => {
    setPresetId(id)
    const found = LLM_PRESETS.find((p) => p.id === id)
    if (found && id !== 'custom') {
      setBaseUrl(found.baseUrl)
      setModel(found.model)
    } else if (id === 'custom' && !baseUrl) {
      setBaseUrl(status.llm.baseUrl || '')
      setModel(status.llm.model || '')
    }
  }

  const saveAndTestLlm = async () => {
    if (!baseUrl.trim() || !model.trim() || !apiKey.trim()) {
      setLlmError('请填写完整的 API 地址、模型名称和 API Key')
      return
    }
    setLlmBusy(true)
    setLlmError(null)
    try {
      const probe = await api.desktop.testLlm({
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: apiKey.trim(),
      })
      if (!probe.ok) {
        setLlmError(probe.message)
        return
      }
      await api.desktop.saveSettings({
        AGENT_RUNTIME: 'openai',
        CORE_ROUTER: 'llm',
        LLM_BASE_URL: baseUrl.trim(),
        LLM_MODEL: model.trim(),
        LLM_API_KEY: apiKey.trim(),
      })
      if (bridge) {
        await bridge.restartBackend().catch(() => {})
      }
      notify('AI 模型配置已保存并生效', 'success')
      onCompleted()
      setStep(3)
    } catch (cause) {
      setLlmError(cause instanceof ApiError ? cause.message : '配置保存失败')
    } finally {
      setLlmBusy(false)
    }
  }

  const safeQr = qr?.qrDataUrl ? safeUrl(qr.qrDataUrl, true) : null

  return (
    <Modal open={open} title="企业微信接入向导" wide onClose={onClose}>
      <div className="stack-lg">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {[
            { n: 1 as const, label: '1. 扫码绑定企业微信' },
            { n: 2 as const, label: '2. 配置 AI 大脑' },
            { n: 3 as const, label: '3. 建项目拉群协作' },
          ].map((item) => (
            <button
              key={item.n}
              type="button"
              onClick={() => setStep(item.n)}
              className={`btn btn--sm ${step === item.n ? 'btn--primary' : 'btn--subtle'}`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {step === 1 ? (
          <div className="stack">
            {isWecomReady ? (
              <div className="stack">
                <div className="notice notice--success" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <strong>企业微信已连接</strong>
                    <div className="small" style={{ marginTop: 4 }}>
                      {status.wecom.wsConnected
                        ? `智能机器人「${status.wecom.botName}」已在线。请打开手机企业微信给机器人发一句「你好」，即可自动确认你的管理员身份。`
                        : `已保存机器人凭证（${status.wecom.botName}），正在建立长连接。`}
                    </div>
                  </div>
                  <Badge tone="success" label={status.wecom.wsConnected ? 'WS 在线' : '已绑定'} />
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <Button
                    type="button"
                    variant="subtle"
                    onClick={() => {
                      setForceRescan(true)
                      setQr(null)
                      setQrState('idle')
                    }}
                  >
                    重新扫码更换机器人
                  </Button>
                  <Button type="button" variant="primary" onClick={() => setStep(2)}>
                    下一步：AI 模型 →
                  </Button>
                </div>
              </div>
            ) : (
              <div className="stack" style={{ alignItems: 'center', textAlign: 'center' }}>
                <p style={{ margin: 0, maxWidth: 460 }}>
                  打开手机 <strong>企业微信</strong> 扫一扫，确认后将自动为你创建智能机器人并建立加密长连接，无需公网 IP 或手动复制密钥。
                </p>
                {qrLoading ? (
                  <div style={{ padding: 32 }}>
                    <Spinner label="正在生成企业微信接入二维码…" />
                  </div>
                ) : safeQr ? (
                  <div style={{ padding: 14, borderRadius: 14, background: '#fff', display: 'inline-block', boxShadow: '0 4px 20px rgba(0,0,0,0.18)' }}>
                    <img src={safeQr} alt="企业微信扫码绑定二维码" style={{ width: 220, height: 220, display: 'block' }} />
                  </div>
                ) : null}

                {qrState === 'scanned' ? (
                  <div className="notice notice--info">手机已扫码，请在企业微信上点击「确认授权」…</div>
                ) : qrState === 'expired' ? (
                  <div className="notice notice--warning" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span>二维码已过期</span>
                    <Button type="button" size="sm" variant="primary" onClick={() => void loadQr()}>
                      刷新二维码
                    </Button>
                  </div>
                ) : safeQr ? (
                  <span className="small muted">等待手机扫码确认中（自动刷新检测）…</span>
                ) : null}

                <ErrorNotice message={qrError} />

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                  {!qrLoading ? (
                    <Button type="button" size="sm" variant="subtle" onClick={() => void loadQr()}>
                      刷新二维码
                    </Button>
                  ) : null}
                  {qr?.pageUrl ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="subtle"
                      onClick={() => {
                        if (bridge) void bridge.openExternal(qr.pageUrl)
                        else window.open(qr.pageUrl, '_blank', 'noopener,noreferrer')
                      }}
                    >
                      在浏览器打开二维码页 ↗
                    </Button>
                  ) : null}
                </div>

                <details style={{ width: '100%', textAlign: 'left', marginTop: 8 }}>
                  <summary className="small muted" style={{ cursor: 'pointer' }}>
                    企业网络限制无法扫码？展开手动填写 Bot ID / Secret
                  </summary>
                  <div className="form-stack" style={{ marginTop: 10 }}>
                    <div className="form-grid-2">
                      <Field label="Bot ID">
                        <input className="input" value={manualBotId} onChange={(e) => setManualBotId(e.target.value)} placeholder="bot_..." />
                      </Field>
                      <Field label="Secret">
                        <input type="password" className="input" value={manualSecret} onChange={(e) => setManualSecret(e.target.value)} placeholder="输入 Secret" />
                      </Field>
                    </div>
                    <Button type="button" size="sm" variant="primary" loading={manualSaving} disabled={!manualBotId.trim() || !manualSecret.trim()} onClick={saveManualBot}>
                      保存并连接
                    </Button>
                  </div>
                </details>
              </div>
            )}
          </div>
        ) : null}

        {step === 2 ? (
          <div className="stack">
            {isLlmReady && !editingLlm ? (
              <div className="stack">
                <div className="notice notice--success" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <strong>AI 模型已就绪</strong>
                    <div className="small" style={{ marginTop: 4 }}>
                      当前模型：<code>{status.llm.model || status.llm.runtime}</code>
                    </div>
                  </div>
                  <Badge tone="success" label="可用" />
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <Button type="button" variant="subtle" onClick={() => setEditingLlm(true)}>
                    更换模型或 API Key
                  </Button>
                  <Button type="button" variant="primary" onClick={() => setStep(3)}>
                    下一步：建项目拉群 →
                  </Button>
                </div>
              </div>
            ) : (
              <div className="stack">
                <p style={{ margin: 0 }}>选择一家常用大模型供应商并填入 API Key（仅保存在你本机）：</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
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
                      <input className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.deepseek.com/v1" />
                    </Field>
                    <Field label="模型名称">
                      <input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="deepseek-chat" />
                    </Field>
                  </div>
                ) : null}

                <Field label={`${LLM_PRESETS.find((p) => p.id === presetId)?.label ?? ''} API Key`}>
                  <input type="password" className="input" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-..." />
                </Field>

                <ErrorNotice message={llmError} />

                <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <Button type="button" variant="subtle" onClick={() => setStep(1)}>
                    ← 上一步
                  </Button>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {isLlmReady ? (
                      <Button type="button" variant="subtle" onClick={() => setStep(3)}>
                        跳过
                      </Button>
                    ) : null}
                    <Button type="button" variant="primary" loading={llmBusy} onClick={saveAndTestLlm}>
                      测试并保存
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {step === 3 ? (
          <div className="stack">
            <div className="notice notice--info">
              <strong>一切准备就绪！只需两步即可让 AI 团队进群干活：</strong>
              <ol style={{ margin: '8px 0 0', paddingLeft: 18, lineHeight: 1.8 }}>
                <li>点击下方「创建第一个项目」，起个名字并选一个本地项目文件夹（无需复杂配置）。</li>
                <li>在企业微信里新建一个群，把需要参与的同事和刚创建的机器人拉进去，在群里 <code>@机器人</code> 说一句「你好」，桌面端就会弹出<strong>一键绑定</strong>按钮。</li>
              </ol>
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <Button type="button" variant="subtle" onClick={onClose}>
                先逛逛工作台
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  onClose()
                  onCreateFirstProject()
                }}
              >
                创建第一个项目 →
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
