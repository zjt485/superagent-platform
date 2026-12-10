import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ApiError } from '../api'
import { useSession } from '../session'
import { BrandMark, Button, ErrorNotice, ErrorState, Field, Spinner } from '../components'

function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/'
  return value
}

function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const { hostname } = new URL(rawUrl)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0'
  } catch {
    return false
  }
}

function oauthErrorMessage(code: string | null): string | null {
  if (code === 'wecom_local_callback') {
    return '当前服务地址为本地回环地址，企业微信网页 OAuth 必须使用企微后台配置的可信公网域名。桌面模式请直接点击「一键进入本地桌面工作台」，企微机器人长连接无需网页 OAuth。'
  }
  if (code === 'oauth_failed') {
    return '第三方 OAuth 登录失败，请检查回调域名与凭据配置，或使用本地登录。'
  }
  return null
}

export function LoginPage() {
  const { session, loading, error: sessionError, refresh, loginDev, loginDesktop } = useSession()
  const location = useLocation()
  const navigate = useNavigate()
  const params = new URLSearchParams(location.search)
  const next = safeNext(params.get('next'))
  const queryError = oauthErrorMessage(params.get('error'))
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [desktopBusy, setDesktopBusy] = useState(false)

  useEffect(() => {
    document.title = '登录 · Superagent'
  }, [])

  if (loading) {
    return (
      <div className="full-page-center">
        <Spinner label="正在加载…" />
      </div>
    )
  }

  const oauth = session?.auth.oauth ?? { feishu: false, wecom: false }
  const isDesktopMode = Boolean(session?.auth.desktopMode)
  const publicBaseUrl = session?.publicBaseUrl
  const isLoopbackPublic = isLoopbackUrl(publicBaseUrl)
  const wecomOAuthBlockedByLocal = isDesktopMode || isLoopbackPublic

  let publicOrigin: string | null = null
  try {
    if (publicBaseUrl) publicOrigin = new URL(publicBaseUrl).origin
  } catch {
    publicOrigin = null
  }
  const originMismatch =
    !wecomOAuthBlockedByLocal &&
    Boolean(publicOrigin && typeof window !== 'undefined' && window.location.origin !== publicOrigin)

  const canShowWecomButton = oauth.wecom && !wecomOAuthBlockedByLocal
  const hasAnyOauth = oauth.feishu || canShowWecomButton

  const startOauth = (provider: 'feishu' | 'wecom') => {
    window.location.href = `/v1/auth/${provider}/start?returnTo=${encodeURIComponent(next)}`
  }

  return (
    <div className="auth-page">
      <main className="auth-main">
        <div className="auth-hero">
          <BrandMark size={44} large />
          <h1>Superagent</h1>
          <p>你的 AI 产研团队，7×24 在线协作。</p>
          <div className="auth-chips" aria-hidden="true">
            <span className="auth-chip">Multi-Bot Handoff</span>
            <span className="auth-chip">Tool Approval Gate</span>
            <span className="auth-chip">Isolated Worktree PR</span>
          </div>
        </div>

        <div className="auth-card">
          <h2>登录</h2>
          <p>使用飞书 / 企业微信账号进入工作台，成员身份由项目邀请决定。</p>

          {sessionError && !session ? (
            <ErrorState message={sessionError} onRetry={refresh} />
          ) : (
            <>
              {isDesktopMode ? (
                <div className="form-stack">
                  <Button
                    variant="primary"
                    className="btn--block"
                    loading={desktopBusy}
                    onClick={async () => {
                      setDesktopBusy(true)
                      setError(null)
                      try {
                        await loginDesktop()
                        navigate(next, { replace: true })
                      } catch (cause) {
                        setError(cause instanceof ApiError ? cause.message : '桌面免登失败')
                      } finally {
                        setDesktopBusy(false)
                      }
                    }}
                  >
                    一键进入本地桌面工作台
                  </Button>
                </div>
              ) : null}

              {hasAnyOauth ? (
                <div className="form-stack">
                  {oauth.feishu ? (
                    <Button variant={isDesktopMode ? 'ghost' : 'primary'} className="btn--block" onClick={() => startOauth('feishu')}>
                      使用飞书登录
                    </Button>
                  ) : null}
                  {canShowWecomButton ? (
                    <Button variant={oauth.feishu || isDesktopMode ? 'ghost' : 'primary'} className="btn--block" onClick={() => startOauth('wecom')}>
                      使用企业微信登录
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {oauth.wecom && wecomOAuthBlockedByLocal ? (
                <div className="form-stack">
                  <div className="notice notice--info">
                    企业微信网页扫码登录必须在企微后台配置可信公网回调域名（本地 <code>{publicBaseUrl || '127.0.0.1'}</code> 会被企微拦截）。
                    {isDesktopMode
                      ? '当前桌面端支持本机免登，且企微智能机器人通过 WebSocket 长连接收发消息，无需网页 OAuth。'
                      : '若需本地调试，请使用下方开发登录，或通过公网 HTTPS 域名访问并配置 PUBLIC_BASE_URL。'}
                  </div>
                </div>
              ) : null}

              {originMismatch ? (
                <div className="form-stack">
                  <div className="notice notice--warning">
                    当前访问地址（<code>{window.location.origin}</code>）与 <code>PUBLIC_BASE_URL</code>（<code>{publicBaseUrl}</code>）不一致，直接发起企业微信登录会导致回调域名或 Cookie 校验失败。请改用 <code>{publicBaseUrl}</code> 打开本页，或使用下方开发登录。
                  </div>
                </div>
              ) : null}

              {!oauth.feishu && !oauth.wecom && !isDesktopMode ? (
                <div className="form-stack">
                  <div className="notice notice--info">
                    部署尚未配置飞书 / 企业微信 OAuth。开发环境可使用下方开发登录。
                  </div>
                </div>
              ) : null}

              {session?.auth.devLogin ? (
                <>
                  <div className="auth-divider">{hasAnyOauth || isDesktopMode ? '或使用开发登录' : '开发登录'}</div>
                  <form
                    className="form-stack"
                    onSubmit={async (event) => {
                      event.preventDefault()
                      setBusy(true)
                      setError(null)
                      try {
                        await loginDev(name.trim())
                        navigate(next, { replace: true })
                      } catch (cause) {
                        setError(cause instanceof ApiError ? cause.message : '登录失败')
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    <Field label="昵称" hint="开发登录仅用于本地调试；生产环境应关闭 AUTH_DEV_LOGIN。">
                      <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：Alice" maxLength={60} required />
                    </Field>
                    <Button variant={isDesktopMode || hasAnyOauth ? 'ghost' : 'primary'} className="btn--block" type="submit" loading={busy} disabled={!name.trim()}>
                      进入控制台
                    </Button>
                  </form>
                </>
              ) : null}
              <ErrorNotice message={error ?? queryError} />
            </>
          )}
          <p className="auth-foot">扫码加入项目？请打开项目 Owner 发送的邀请链接。</p>
        </div>
      </main>
    </div>
  )
}
