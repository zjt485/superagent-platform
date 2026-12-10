import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { parseBody, queryOf, requireUser, uuidParam } from '../../http/helpers.js'
import { requireProjectAccess } from '../../services/access.js'
import { bindRepo, listInstallations, recordInstallation, unbindRepo } from '../../services/projects.js'
import { projectInstallations, repos } from '../../db/schema.js'
import { signValue, verifyValue } from '../../security/tokens.js'
import { AppError, badRequest, conflict, forbidden } from '../../errors.js'

const run = promisify(execFile)
const BRANCH_NAME_RE = /^[a-zA-Z0-9._/-]+$/

function isValidBranchName(branch: string): boolean {
  return BRANCH_NAME_RE.test(branch) && !branch.startsWith('-') && !branch.includes('..')
}

function redactRemoteCredentials(remoteUrl: string): string {
  return remoteUrl.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1***@')
}

async function assertLocalRepoAllowed(ctx: AppContext, resolvedPath: string): Promise<void> {
  const rootsRaw = ctx.config.LOCAL_REPO_ALLOWED_ROOTS
  const allowedRoots = (rootsRaw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(entry))

  if (ctx.config.NODE_ENV === 'production' && !ctx.config.DESKTOP_MODE && allowedRoots.length === 0) {
    throw forbidden('生产环境未配置 LOCAL_REPO_ALLOWED_ROOTS，禁止访问本地文件系统')
  }
  if (allowedRoots.length === 0) return

  const canonical = await realpath(resolvedPath).catch(() => resolvedPath)
  const allowed = await Promise.all(
    allowedRoots.map(async (root) => {
      const canonicalRoot = await realpath(root).catch(() => root)
      return canonical === canonicalRoot || canonical.startsWith(`${canonicalRoot}${sep}`)
    }),
  )
  if (!allowed.some(Boolean)) {
    throw forbidden('本地仓库路径不在允许的根目录范围内')
  }
}

/** Parse `owner/repo` from HTTPS or SSH GitHub remote URLs. */
export function parseGithubFullName(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  const ssh = /^git@[^:]+:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed)
  if (ssh?.[1]) return ssh[1]
  try {
    const url = new URL(trimmed)
    if (!/github\.com$/i.test(url.hostname)) return null
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/')
    if (parts.length >= 2 && parts[0] && parts[1]) return `${parts[0]}/${parts[1]}`
  } catch {
    return null
  }
  return null
}

const inspectLocalSchema = z.object({
  path: z.string().trim().min(1).max(1000),
})

const localRepoSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  defaultBranch: z.string().trim().min(1).max(100).optional(),
  initGitIfMissing: z.boolean().optional(),
})

const bindRepoSchema = z.object({
  installationId: z.string().min(1).max(40),
  owner: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(100),
  defaultBranch: z.string().trim().min(1).max(100).optional(),
  private: z.boolean().optional(),
})

const installStateSchema = z.object({ projectId: z.string().uuid(), userId: z.string().uuid(), exp: z.number() })

export function registerRepoRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/v1/projects/:id/repo', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin)
    const [repo] = await ctx.db.select().from(repos).where(eq(repos.projectId, projectId))
    return { repo: repo ?? null, installations: await listInstallations(ctx, projectId), mode: ctx.github.mode }
  })

  app.post('/v1/projects/:id/repo', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    const body = parseBody(bindRepoSchema, request)
    if (ctx.github.mode === 'app') {
      const [inst] = await ctx.db
        .select({ id: projectInstallations.id })
        .from(projectInstallations)
        .where(and(eq(projectInstallations.projectId, projectId), eq(projectInstallations.installationId, body.installationId)))
        .limit(1)
      if (!inst) throw forbidden('该 GitHub App installation 不属于当前项目')
    }
    if (ctx.github.mode === 'app' || ctx.github.mode === 'pat') {
      const info = await ctx.github.repoInfo(body.installationId, body.owner, body.name)
      await bindRepo(ctx, projectId, user, {
        installationId: body.installationId,
        owner: info.owner,
        name: info.name,
        defaultBranch: body.defaultBranch ?? info.defaultBranch,
        private: body.private ?? info.private,
      })
    } else {
      await bindRepo(ctx, projectId, user, {
        installationId: body.installationId,
        owner: body.owner,
        name: body.name,
        ...(body.defaultBranch ? { defaultBranch: body.defaultBranch } : {}),
        ...(body.private === undefined ? {} : { private: body.private }),
      })
    }
    const [repo] = await ctx.db.select().from(repos).where(eq(repos.projectId, projectId))
    return { repo: repo ?? null }
  })

  /** Inspect a local directory for Electron/Web local project binding. */
  app.post('/v1/local-fs/inspect', async (request) => {
    const user = requireUser(request)
    if (ctx.config.NODE_ENV === 'production' && !user.isAdmin && !ctx.config.DESKTOP_MODE) {
      throw forbidden('生产环境仅管理员可执行本地目录检查')
    }
    const body = parseBody(inspectLocalSchema, request)
    if (!isAbsolute(body.path)) throw badRequest('本地仓库路径必须是绝对路径')
    const resolvedPath = resolve(body.path)
    await assertLocalRepoAllowed(ctx, resolvedPath)
    const info = await stat(resolvedPath).catch(() => null)
    if (info === null || !info.isDirectory()) {
      return {
        exists: false,
        isDirectory: false,
        isGitRepo: false,
        name: basename(resolvedPath),
        resolvedPath,
        branch: null,
        defaultBranch: 'main',
        remoteUrl: null,
        githubFullName: null,
        dirtyCount: 0,
      }
    }
    const isGitRepo = await run('git', ['-C', resolvedPath, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true })
      .then((r) => r.stdout.trim() === 'true')
      .catch(() => false)
    if (!isGitRepo) {
      return {
        exists: true,
        isDirectory: true,
        isGitRepo: false,
        name: basename(resolvedPath),
        resolvedPath,
        branch: null,
        defaultBranch: 'main',
        remoteUrl: null,
        githubFullName: null,
        dirtyCount: 0,
      }
    }
    const [branchRes, remoteRes, statusRes] = await Promise.all([
      run('git', ['-C', resolvedPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { windowsHide: true }).catch(() => ({ stdout: 'main' })),
      run('git', ['-C', resolvedPath, 'remote', 'get-url', 'origin'], { windowsHide: true }).catch(() => ({ stdout: '' })),
      run('git', ['-C', resolvedPath, 'status', '--porcelain'], { windowsHide: true }).catch(() => ({ stdout: '' })),
    ])
    const branch = branchRes.stdout.trim() || 'main'
    const rawRemoteUrl = remoteRes.stdout.trim() || null
    const remoteUrl = rawRemoteUrl ? redactRemoteCredentials(rawRemoteUrl) : null
    const dirtyCount = statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length
    return {
      exists: true,
      isDirectory: true,
      isGitRepo: true,
      name: basename(resolvedPath),
      resolvedPath,
      branch,
      defaultBranch: branch === 'HEAD' ? 'main' : branch,
      remoteUrl,
      githubFullName: remoteUrl ? parseGithubFullName(remoteUrl) : null,
      dirtyCount,
    }
  })

  /** Bind a local directory instead of a GitHub repository. */
  app.post('/v1/projects/:id/local-repo', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    const body = parseBody(localRepoSchema, request)
    if (body.defaultBranch && !isValidBranchName(body.defaultBranch)) {
      throw badRequest('默认分支名称不合法')
    }
    if (!isAbsolute(body.path)) throw badRequest('本地仓库路径必须是绝对路径')
    const resolvedPath = resolve(body.path)
    await assertLocalRepoAllowed(ctx, resolvedPath)
    const info = await stat(resolvedPath).catch(() => null)
    if (info === null || !info.isDirectory()) throw badRequest('本地仓库目录不存在')
    let isGit = await run('git', ['-C', resolvedPath, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true })
      .then(() => true)
      .catch(() => false)
    if (!isGit) {
      if (!body.initGitIfMissing) throw badRequest('目录不是 git 仓库')
      const defaultBranch = body.defaultBranch ?? 'main'
      await run('git', ['-C', resolvedPath, 'init', '-b', defaultBranch], { windowsHide: true })
      await run('git', ['-C', resolvedPath, 'add', '-A'], { windowsHide: true }).catch(() => {})
      await run(
        'git',
        [
          '-C',
          resolvedPath,
          '-c',
          `user.name=${ctx.config.GIT_AUTHOR_NAME}`,
          '-c',
          `user.email=${ctx.config.GIT_AUTHOR_EMAIL}`,
          'commit',
          '--allow-empty',
          '-m',
          'chore: initialize repository for Superagent',
        ],
        { windowsHide: true },
      )
      isGit = true
    }
    const detectedBranch =
      body.defaultBranch ??
      (await run('git', ['-C', resolvedPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { windowsHide: true })
        .then((r) => (r.stdout.trim() && r.stdout.trim() !== 'HEAD' ? r.stdout.trim() : 'main'))
        .catch(() => 'main'))
    await bindRepo(ctx, projectId, user, {
      installationId: 'local',
      owner: 'local',
      name: basename(resolvedPath),
      fullName: resolvedPath,
      defaultBranch: detectedBranch,
      private: true,
      provider: 'local',
    })
    const [repo] = await ctx.db.select().from(repos).where(eq(repos.projectId, projectId))
    return { repo: repo ?? null }
  })

  app.delete('/v1/projects/:id/repo', async (request, reply) => {
    const user = requireUser(request)
    await unbindRepo(ctx, uuidParam(request), user)
    reply.code(204)
    return null
  })

  app.get('/v1/projects/:id/repo/candidates', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    const query = queryOf(request)
    let installationId = query.installationId
    if (!installationId) {
      const installations = await listInstallations(ctx, projectId)
      installationId = installations[0]?.installationId ?? (ctx.github.mode === 'pat' ? 'pat' : undefined)
    }
    if (!installationId) throw conflict('请先安装 GitHub App 或配置 GitHub PAT')
    const items = await ctx.github.installationRepos(installationId)
    return { items, mode: ctx.github.mode }
  })

  app.get('/v1/github/install/start', async (request, reply) => {
    const user = requireUser(request)
    const projectId = queryOf(request).projectId
    if (!projectId) throw badRequest('缺少 projectId')
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    const state = signValue(ctx.config.SESSION_SECRET, {
      projectId,
      userId: user.id,
      exp: Date.now() + 10 * 60_000,
    })
    return reply.redirect(ctx.github.installUrl(state))
  })

  app.get('/v1/github/install/callback', async (request, reply) => {
    if (!request.user) return reply.redirect('/login?next=/projects')
    const query = queryOf(request)
    const installationId = query.installation_id
    const state = query.state
    if (!installationId || !state) throw badRequest('安装回调缺少参数')
    const parsed = verifyValue<{ projectId?: string; userId?: string; exp?: number }>(ctx.config.SESSION_SECRET, state)
    if (!parsed?.projectId || !parsed.exp || parsed.exp < Date.now()) throw badRequest('安装状态已过期，请重新安装')
    if (parsed.userId !== request.user.id) throw new AppError(403, 'forbidden', '安装状态与当前用户不匹配')
    await requireProjectAccess(ctx, parsed.projectId, request.user.id, request.user.isAdmin, 'owner')
    const account = await ctx.github
      .installationAccount(installationId)
      .catch(() => ({ login: 'unknown', type: 'Organization' }))
    await recordInstallation(ctx, parsed.projectId, {
      installationId,
      accountLogin: account.login,
      accountType: account.type,
    })
    return reply.redirect(`/projects/${parsed.projectId}?installed=1`)
  })

}
