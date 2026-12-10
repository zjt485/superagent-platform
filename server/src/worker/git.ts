import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface GitCloneInput {
  url: string
  dir: string
  branch: string
  env: Record<string, string>
}

export interface GitCommitInput {
  dir: string
  branch: string
  baseBranch?: string
  message: string
  author: { name: string; email: string }
  env: Record<string, string>
}

/** The git operations a run needs; tests and demos substitute a fake. */
export interface GitOps {
  clone(input: GitCloneInput): Promise<void>
  createBranchAndCommit(input: GitCommitInput): Promise<boolean>
  push(input: { dir: string; branch: string; env: Record<string, string> }): Promise<void>
  diffStat(dir: string): Promise<string>
}

/**
 * GitHub App auth for git over HTTPS without writing tokens to disk or argv:
 * the token travels in GIT_CONFIG_* environment variables.
 */
export function gitAuthEnv(token: string, webBase = 'https://github.com'): Record<string, string> {
  const cleanBase = webBase.replace(/\/+$/, '')
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${cleanBase}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  }
}

export class RealGitOps implements GitOps {
  async clone(input: GitCloneInput): Promise<void> {
    await this.exec(['clone', '--depth', '1', '--branch', input.branch, input.url, input.dir], { env: input.env })
  }

  async createBranchAndCommit(input: GitCommitInput): Promise<boolean> {
    // Reuse the ticket branch on follow-up turns; create it on the first turn.
    try {
      await this.exec(['checkout', input.branch], { cwd: input.dir, env: input.env })
    } catch {
      await this.exec(['checkout', '-b', input.branch], { cwd: input.dir, env: input.env })
    }
    await this.exec(['add', '-A', '--', '.', ':!.superagent', ':!.agent-home', ':!.agent-tmp'], {
      cwd: input.dir,
      env: input.env,
    })
    const status = await this.exec(['status', '--porcelain'], { cwd: input.dir, env: input.env })
    if (!status.stdout.trim()) {
      // The agent runtime may have already committed its changes directly on
      // the ticket branch. Still treat the branch as deliverable if HEAD is
      // ahead of the base branch.
      const base = input.baseBranch?.trim() || 'main'
      for (const ref of [`origin/${base}`, base]) {
        try {
          const ahead = await this.exec(['rev-list', '--count', `${ref}..HEAD`], { cwd: input.dir, env: input.env })
          if (Number(ahead.stdout.trim()) > 0) return true
          return false
        } catch {
          // try next base ref
        }
      }
      return false
    }
    await this.exec(
      [
        '-c',
        `user.name=${input.author.name}`,
        '-c',
        `user.email=${input.author.email}`,
        'commit',
        '-m',
        input.message,
      ],
      { cwd: input.dir, env: input.env },
    )
    return true
  }

  async push(input: { dir: string; branch: string; env: Record<string, string> }): Promise<void> {
    // Ticket worktrees are checked out from a bare `--mirror` repo whose
    // config sets `remote.origin.mirror = true`, which rejects explicit refspecs.
    await this.exec(['-c', 'remote.origin.mirror=false', 'push', 'origin', `HEAD:refs/heads/${input.branch}`], {
      cwd: input.dir,
      env: input.env,
    })
  }

  async diffStat(dir: string): Promise<string> {
    const result = await this.exec(['show', '--stat', '--oneline', '-1'], { cwd: dir, env: {} })
    return result.stdout.slice(0, 4000)
  }

  private async exec(args: string[], options: { cwd?: string; env: Record<string, string> }): Promise<{ stdout: string; stderr: string }> {
    try {
      const result = await run('git', args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
        windowsHide: true,
      })
      return { stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`git ${args[0] ?? ''} failed: ${redact(message)}`)
    }
  }
}

function redact(value: string): string {
  return value
    .replace(/AUTHORIZATION: basic [A-Za-z0-9+/=]+/g, 'AUTHORIZATION: basic [redacted]')
    .replace(/x-access-token:[^@\s]+/g, 'x-access-token:[redacted]')
    .slice(0, 2000)
}

/** Read git diff stat and unified diff against baseBranch (capped for UI/IM display). */
export async function readGitDiff(
  worktreeDir: string,
  baseBranch = 'main',
): Promise<{ diffStat: string; diff: string; headCommit: string | null }> {
  const exec = async (args: string[]) =>
    run('git', args, { cwd: worktreeDir, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
  const headCommit = await exec(['rev-parse', '--short', 'HEAD'])
    .then((r) => r.stdout.trim() || null)
    .catch(() => null)
  const baseCandidates = [`origin/${baseBranch}`, baseBranch, 'HEAD~1']
  let baseRef: string | null = null
  for (const candidate of baseCandidates) {
    const ok = await exec(['rev-parse', '--verify', candidate])
      .then(() => true)
      .catch(() => false)
    if (ok) {
      baseRef = candidate
      break
    }
  }
  if (!baseRef) {
    const stat = await exec(['show', '--stat', '--oneline', '-1']).then((r) => r.stdout).catch(() => '')
    const diff = await exec(['show', '--no-color', '-1']).then((r) => r.stdout).catch(() => '')
    return { diffStat: stat.slice(0, 4000), diff: diff.slice(0, 32_000), headCommit }
  }
  const [statRes, diffRes] = await Promise.all([
    exec(['diff', '--stat', `${baseRef}...HEAD`]).catch(() => ({ stdout: '' })),
    exec(['diff', '--no-color', `${baseRef}...HEAD`]).catch(() => ({ stdout: '' })),
  ])
  return {
    diffStat: statRes.stdout.slice(0, 4000),
    diff: diffRes.stdout.slice(0, 32_000),
    headCommit,
  }
}

/** Merge a completed agent branch (from worktreeDir if provided) into targetBranch inside a bound local repository. */
export async function mergeLocalRepoBranch(input: {
  repoDir: string
  branch: string
  targetBranch: string
  worktreeDir?: string | null
}): Promise<{ sha: string; message: string }> {
  const exec = async (args: string[]) => {
    try {
      return await run('git', args, { cwd: input.repoDir, maxBuffer: 8 * 1024 * 1024, timeout: 120_000, windowsHide: true })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`git ${args[0] ?? ''} failed: ${redact(msg)}`)
    }
  }
  const status = await exec(['status', '--porcelain'])
  if (status.stdout.trim()) {
    throw new Error('本地项目文件夹存在未提交改动，请先暂存或提交后再合并')
  }
  if (input.worktreeDir) {
    await exec(['fetch', input.worktreeDir, `${input.branch}:refs/heads/${input.branch}`])
  }
  const branchOk = await exec(['rev-parse', '--verify', `refs/heads/${input.branch}`])
    .then(() => true)
    .catch(() => false)
  if (!branchOk) {
    throw new Error(`本地仓库未找到分支 ${input.branch}`)
  }
  await exec(['checkout', input.targetBranch])
  try {
    await exec(['merge', '--no-ff', input.branch, '-m', `Merge ${input.branch} into ${input.targetBranch}`])
  } catch (error) {
    await exec(['merge', '--abort']).catch(() => {})
    throw error
  }
  const head = await exec(['rev-parse', '--short', 'HEAD'])
  return { sha: head.stdout.trim(), message: `已将 ${input.branch} 合并到本地 ${input.targetBranch}` }
}
