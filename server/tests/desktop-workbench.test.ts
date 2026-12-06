import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { GithubPatClient } from '../src/github/client.js'
import { githubMode } from '../src/config.js'
import { parseGithubFullName } from '../src/app/routes/repo.js'
import { api, cookieOf, createHarness, testConfig } from './helpers/app.js'
import { bots, tickets, users, projectMembers, projects } from '../src/db/schema.js'
import { newId } from '../src/domain/ids.js'
import { DEFAULT_MODEL_CONFIG, DEFAULT_POLICY } from '../src/domain/policy.js'

const run = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('GitHub PAT mode & Desktop Workbench APIs', () => {
  it('supports githubMode pat and GithubPatClient API calls', async () => {
    const cfg = testConfig({ GITHUB_MODE: 'auto', GITHUB_TOKEN: 'ghp_test_token_123' })
    expect(githubMode(cfg)).toBe('pat')

    const seen: string[] = []
    const fetchMock = (async (url: string | URL) => {
      seen.push(String(url))
      const u = String(url)
      if (u.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'home-dev', type: 'User' }), { status: 200 })
      }
      if (u.includes('/user/repos')) {
        return new Response(
          JSON.stringify([{ name: 'my-app', full_name: 'home-dev/my-app', default_branch: 'main', private: true, owner: { login: 'home-dev' } }]),
          { status: 200 },
        )
      }
      if (u.endsWith('/pulls/12/merge')) {
        return new Response(JSON.stringify({ merged: true, sha: 'abc1234', message: 'Merged' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const client = new GithubPatClient(cfg, fetchMock)
    expect(await client.installationAccount()).toEqual({ login: 'home-dev', type: 'User' })
    const reposList = await client.installationRepos()
    expect(reposList[0]?.fullName).toBe('home-dev/my-app')
    const merged = await client.mergePullRequest({ installationId: 'pat', owner: 'home-dev', name: 'my-app', pullNumber: 12 })
    expect(merged.merged).toBe(true)
    expect(merged.sha).toBe('abc1234')
    expect(seen.length).toBe(3)
  })

  it('parses GitHub owner/repo from SSH and HTTPS remotes', () => {
    expect(parseGithubFullName('https://github.com/zjt485/superagent-platform.git')).toBe('zjt485/superagent-platform')
    expect(parseGithubFullName('git@github.com:zjt485/superagent-wecom-sandbox.git')).toBe('zjt485/superagent-wecom-sandbox')
    expect(parseGithubFullName('https://gitlab.com/foo/bar.git')).toBeNull()
  })

  it('supports desktop auto-login, local-fs inspect, workbench summary, per-worker stats, and PR merge', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sa-desktop-test-'))
    tempDirs.push(dir)
    const envFile = join(dir, '.env')
    process.env.SUPERAGENT_ENV_FILE = envFile

    const harness = await createHarness({ DESKTOP_MODE: true, WECOM_OWNER_USER_ID: 'ZhouJinTao' })
    try {
      const loginRes = await api(harness, 'POST', '/v1/auth/desktop-auto')
      expect(loginRes.status).toBe(200)
      const cookie = cookieOf(loginRes)
      expect(cookie).toContain('sa_session=')

      // Create local git repo to inspect and bind
      const repoDir = join(dir, 'my-local-app')
      await mkdtemp(join(dir, 'tmp-unused')).catch(() => {})
      await run('git', ['init', '-b', 'main', repoDir], { windowsHide: true })
      await run('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { windowsHide: true })
      await run('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { windowsHide: true })
      await writeFile(join(repoDir, 'README.md'), '# hello\n', 'utf8')
      await run('git', ['-C', repoDir, 'add', '-A'], { windowsHide: true })
      await run('git', ['-C', repoDir, 'commit', '-qm', 'init'], { windowsHide: true })
      await run('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/zjt485/my-local-app.git'], { windowsHide: true })

      const inspectRes = await api(harness, 'POST', '/v1/local-fs/inspect', { cookie, body: { path: repoDir } })
      expect(inspectRes.status).toBe(200)
      expect(inspectRes.json).toMatchObject({
        exists: true,
        isGitRepo: true,
        branch: 'main',
        githubFullName: 'zjt485/my-local-app',
      })

      // Create project and verify workbench + workers-stats
      const projRes = await api(harness, 'POST', '/v1/projects', { cookie, body: { name: 'HomeBot' } })
      expect(projRes.status).toBe(201)
      const projectId = projRes.json.project.id as string

      await api(harness, 'POST', `/v1/projects/${projectId}/bots/templates/rd`, { cookie })
      const botsRes = await api(harness, 'GET', `/v1/projects/${projectId}/bots`, { cookie })
      const engineer = (botsRes.json.items as Array<{ id: string; slug: string }>).find((b) => b.slug === 'engineer')!

      // Seed one done ticket & one waiting_review PR ticket
      const tDoneId = newId()
      const tPrId = newId()
      await harness.ctx.db.insert(tickets).values([
        {
          id: tDoneId,
          projectId,
          title: 'Done Task',
          body: 'done',
          status: 'done',
          stage: 'done',
          shortName: 't-done01',
          botId: engineer.id,
        },
        {
          id: tPrId,
          projectId,
          title: 'Review PR Task',
          body: 'pr',
          status: 'waiting_review',
          stage: 'review',
          shortName: 't-pr0001',
          botId: engineer.id,
          prUrl: 'https://github.com/demo-org/hello-world/pull/42',
          branch: 'agent/t-pr0001',
        },
      ])

      const summary = await api(harness, 'GET', '/v1/workbench/summary', { cookie })
      expect(summary.status).toBe(200)
      expect(summary.json.totals.totalTickets).toBe(2)
      expect(summary.json.totals.doneTickets).toBe(1)
      expect(summary.json.projects[0]?.completionRate).toBe(50)

      const workerStats = await api(harness, 'GET', `/v1/projects/${projectId}/workers-stats`, { cookie })
      expect(workerStats.status).toBe(200)
      const engStats = (workerStats.json.workers as Array<{ bot: { slug: string }; stats: { total: number; done: number; review: number; completionRate: number } }>).find(
        (w) => w.bot.slug === 'engineer',
      )
      expect(engStats?.stats).toMatchObject({ total: 2, done: 1, review: 1, completionRate: 50 })

      // Bind mock GitHub repo and test merge route
      await api(harness, 'POST', `/v1/projects/${projectId}/repo`, {
        cookie,
        body: { installationId: '1', owner: 'demo-org', name: 'hello-world' },
      })
      const mergeRes = await api(harness, 'POST', `/v1/projects/${projectId}/tickets/${tPrId}/merge`, {
        cookie,
        body: { mergeMethod: 'squash' },
      })
      expect(mergeRes.status).toBe(200)
      expect(mergeRes.json.ticket.stage).toBe('done')

      // Settings save & read without echoing secrets
      const saveSettings = await api(harness, 'PUT', '/v1/desktop/settings', {
        cookie,
        body: { LLM_MODEL: 'deepseek-v4.1-flash', GITHUB_TOKEN: 'ghp_secret_abc' },
      })
      expect(saveSettings.status).toBe(200)
      const readSettings = await api(harness, 'GET', '/v1/desktop/settings', { cookie })
      expect(readSettings.status).toBe(200)
      expect(readSettings.json.LLM_MODEL).toBe('deepseek-v4.1-flash')
      expect(readSettings.json.hasGithubToken).toBe(true)
      expect(JSON.stringify(readSettings.json)).not.toContain('ghp_secret_abc')

      // Unused schema import guard cleanly validated
      expect(bots && users && projectMembers && projects && DEFAULT_MODEL_CONFIG && DEFAULT_POLICY).toBeTruthy()
    } finally {
      delete process.env.SUPERAGENT_ENV_FILE
      await harness.close()
    }
  })
})
