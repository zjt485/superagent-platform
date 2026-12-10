import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { api, type ProjectSummary } from './api'
import { RequireAuth, SessionProvider, useSession } from './session'
import { BrandMark, ErrorBoundary, Icon, Spinner, ToastProvider } from './components'
import { ProjectsPage } from './pages/ProjectsPage'
import { LoginPage } from './pages/LoginPage'
import './styles.css'

const ProjectPage = lazy(() => import('./pages/ProjectPage').then((m) => ({ default: m.ProjectPage })))
const TicketPage = lazy(() => import('./pages/TicketPage').then((m) => ({ default: m.TicketPage })))
const DesktopSettingsPage = lazy(() => import('./pages/DesktopSettingsPage').then((m) => ({ default: m.DesktopSettingsPage })))
const InvitePage = lazy(() => import('./pages/InvitePage').then((m) => ({ default: m.InvitePage })))
const WecomJoinPage = lazy(() => import('./pages/WecomJoinPage').then((m) => ({ default: m.WecomJoinPage })))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })))

type Theme = 'light' | 'dark'

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = window.localStorage.getItem('sa.theme') ?? window.localStorage.getItem('sa-theme')
      if (saved === 'light' || saved === 'dark') return saved
      return 'dark'
    } catch {
      return 'dark'
    }
  })
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('sa.theme', theme)
    } catch {
      // ignore storage errors
    }
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#090a0d' : '#f8f9fb')
  }, [theme])
  return [theme, () => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))]
}

function Shell() {
  const { user, logout } = useSession()
  const location = useLocation()
  const navigate = useNavigate()
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [theme, toggleTheme] = useTheme()

  useEffect(() => {
    if (!user?.id) {
      setProjects([])
      return
    }
    let alive = true
    api.projects
      .list()
      .then((result) => alive && setProjects(result.items))
      .catch(() => alive && setProjects([]))
    return () => {
      alive = false
    }
  }, [user?.id])

  useEffect(() => {
    const onChange = () => {
      if (!user?.id) return
      void api.projects.list().then((result) => setProjects(result.items)).catch(() => {})
    }
    window.addEventListener('projects:changed', onChange)
    return () => window.removeEventListener('projects:changed', onChange)
  }, [user?.id])

  const projectMatch = location.pathname.match(/^\/projects\/([^/]+)/)
  const activeProjectId = projectMatch?.[1]
  const ticketMatch = location.pathname.match(/^\/projects\/[^/]+\/tickets\/([^/]+)/)
  const activeTicketId = ticketMatch?.[1]
  const isTicketDetail = Boolean(activeTicketId)
  const isSettings = location.pathname === '/settings'
  const activeProject = activeProjectId ? projects.find((project) => project.id === activeProjectId) : undefined

  useEffect(() => {
    if (isSettings) {
      document.title = '桌面与通道设置 · Superagent'
    } else if (isTicketDetail && activeTicketId) {
      const shortTicket = activeTicketId.replace(/-/g, '').slice(0, 8)
      document.title = activeProject ? `工单 #${shortTicket} · ${activeProject.name} · Superagent` : `工单 #${shortTicket} · Superagent`
    } else if (activeProject) {
      document.title = `${activeProject.name} · Superagent`
    } else {
      document.title = 'Superagent 工作台'
    }
  }, [isSettings, isTicketDetail, activeTicketId, activeProject])

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar__brand">
          <BrandMark />
          <div>
            <strong>Superagent</strong>
            <span>AI R&amp;D Studio</span>
          </div>
        </div>
        <nav className="sidebar__nav" aria-label="项目导航">
          <div className="nav-section">工作台</div>
          <NavLink to="/" end className={({ isActive }) => `nav-link ${isActive ? 'nav-link--active' : ''}`}>
            <Icon name="compass" size={14} />
            <span className="nav-link__name">全局工作台</span>
          </NavLink>
          <NavLink to="/settings" className={({ isActive }) => `nav-link ${isActive ? 'nav-link--active' : ''}`}>
            <Icon name="settings" size={14} />
            <span className="nav-link__name">桌面与通道设置</span>
          </NavLink>
          <div className="nav-section" style={{ marginTop: 10 }}>项目</div>
          {projects.length === 0 ? <div className="nav-empty">还没有项目。创建第一个项目并绑定仓库。</div> : null}
          {projects.map((project) => (
            <NavLink
              key={project.id}
              to={`/projects/${project.id}`}
              className={({ isActive }) => `nav-link ${isActive || activeProjectId === project.id ? 'nav-link--active' : ''}`}
            >
              <span className="nav-dot" data-status={project.status} aria-hidden />
              <span className="nav-link__name">{project.name}</span>
              {project.openTickets > 0 ? <span className="tab__count">{project.openTickets}</span> : null}
            </NavLink>
          ))}
          <button type="button" className="nav-link nav-link--action" onClick={() => navigate('/?new=1')}>
            <Icon name="plus" size={14} />
            <span className="nav-link__name">新建项目</span>
          </button>
        </nav>
        <div className="sidebar__foot">
          <div className="user-chip">
            <span className="avatar avatar--sm">{(user?.name || '?').slice(0, 1).toUpperCase()}</span>
            <div className="user-chip__meta">
              <strong>{user?.name}</strong>
              <span>{user?.isAdmin ? '平台管理员' : '项目成员'}</span>
            </div>
          </div>
          <div className="sidebar__actions">
            <button type="button" className="icon-btn" onClick={toggleTheme} aria-label="切换主题" title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}>
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="退出登录"
              title="退出登录"
              onClick={async () => {
                await logout()
                navigate('/login')
              }}
            >
              <Icon name="power" size={15} />
            </button>
          </div>
        </div>
      </aside>
      <div className="app-main">
        <header className="topbar">
          <div className="topbar__crumbs">
            <Link to="/">控制台</Link>
            <Icon name="chevron-right" size={13} />
            {isSettings ? (
              <strong>桌面与通道设置</strong>
            ) : activeProjectId ? (
              isTicketDetail && activeTicketId ? (
                <>
                  <Link to={`/projects/${encodeURIComponent(activeProjectId)}`}>{activeProject?.name ?? '项目'}</Link>
                  <Icon name="chevron-right" size={13} />
                  <strong>工单 #{activeTicketId.replace(/-/g, '').slice(0, 8)}</strong>
                </>
              ) : (
                <strong>{activeProject?.name ?? '项目'}</strong>
              )
            ) : (
              <strong>全部项目</strong>
            )}
          </div>
          <div className="topbar__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={toggleTheme}
              aria-label="切换深浅主题"
              title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={13} />
              <span>{theme === 'dark' ? '浅色' : '深色'}</span>
            </button>
          </div>
        </header>
        <main className="content">
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense
              fallback={
                <div className="full-page-center">
                  <Spinner label="正在加载页面…" />
                </div>
              }
            >
              <Routes>
                <Route index element={<ProjectsPage />} />
                <Route path="settings" element={<DesktopSettingsPage />} />
                <Route path="projects/:projectId" element={<ProjectPage />} />
                <Route path="projects/:projectId/tickets/:ticketId" element={<TicketPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  )
}

function LoginRoute() {
  const { user, loading } = useSession()
  const location = useLocation()
  const next = new URLSearchParams(location.search).get('next') ?? '/'
  if (!loading && user) return <Navigate to={next.startsWith('/') && !next.startsWith('//') ? next : '/'} replace />
  return <LoginPage />
}

export function App() {
  return (
    <BrowserRouter>
      <SessionProvider>
        <ToastProvider>
          <Suspense
            fallback={
              <div className="full-page-center">
                <Spinner label="正在加载…" />
              </div>
            }
          >
            <Routes>
              <Route path="/login" element={<LoginRoute />} />
              <Route path="/invite/:token" element={<InvitePage />} />
              <Route path="/join/:token" element={<WecomJoinPage />} />
              <Route
                path="/*"
                element={
                  <RequireAuth>
                    <Shell />
                  </RequireAuth>
                }
              />
            </Routes>
          </Suspense>
        </ToastProvider>
      </SessionProvider>
    </BrowserRouter>
  )
}
