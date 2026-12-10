/** Standalone Router/Dispatcher worker for the unified core engine. */

import { githubMode, loadConfig } from './config.js'
import { loadLocalEnv } from './env.js'
import { createLogger } from './logger.js'
import { openDatabase } from './db/client.js'
import { createTurnRuntime } from './core/agent/runtime.js'
import { createGithub } from './github/index.js'
import { routerModelFromConfig } from './core/router/from-config.js'
import { GitDeliveryProvider } from './core/worker/delivery.js'
import { RuntimeExecutor } from './core/worker/runtime-executor.js'
import { createDbWorkspaceProvider } from './core/worker/workspace-provider.js'
import { startCoreLoop } from './core/worker/loop.js'
import { createSandboxProvider } from './core/sandbox/docker.js'
import { McpClient } from './core/mcp/client.js'
import { defaultEventBus } from './services/events.js'
import { FakeGitOps } from './worker/fake-git.js'
import { RealGitOps } from './worker/git.js'

loadLocalEnv()
const config = loadConfig()
const log = createLogger(config, { role: 'core-worker' })
const handle = await openDatabase(config)
if (config.REDIS_URL) {
  await defaultEventBus.connectRedis(config.REDIS_URL, log).catch((error) => {
    log.warn({ err: error }, 'failed to connect Redis event bus bridge in core worker')
  })
}

const github = createGithub(config, log)
const workspace = createDbWorkspaceProvider({
  db: handle.db,
  rootDir: config.WORKSPACES_DIR,
  github,
  webBase: config.GITHUB_WEB_BASE,
})
const delivery = new GitDeliveryProvider({
  db: handle.db,
  git: githubMode(config) === 'mock' ? new FakeGitOps() : new RealGitOps(),
  localGit: new RealGitOps(),
  github,
  author: { name: config.GIT_AUTHOR_NAME, email: config.GIT_AUTHOR_EMAIL },
  webBase: config.GITHUB_WEB_BASE,
})

const shutdownController = new AbortController()
const loop = startCoreLoop({
  db: handle.db,
  model: routerModelFromConfig(config),
  executor: new RuntimeExecutor(createTurnRuntime(config, log)),
  workspace,
  delivery,
  sandbox: createSandboxProvider({
    rootDir: config.WORKSPACES_DIR,
    defaultDockerImage: config.SANDBOX_IMAGE,
  }),
  mcpClient: new McpClient(),
  artifactsRoot: config.WORKSPACES_DIR,
  now: () => new Date(),
  intervalMs: config.CORE_POLL_INTERVAL_MS,
  concurrency: config.WORKER_CONCURRENCY,
  leaseSeconds: config.RUN_LEASE_SECONDS,
  worktreeRoot: config.WORKSPACES_DIR,
  keepWorkspaces: config.KEEP_WORKSPACES,
  events: defaultEventBus,
  signal: shutdownController.signal,
  log,
})
log.info({ workspaces: config.WORKSPACES_DIR, concurrency: config.WORKER_CONCURRENCY }, 'core worker started')

let stopping = false
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return
  stopping = true
  shutdownController.abort()
  log.info({ signal }, 'core worker shutting down')
  const watchdog = setTimeout(() => {
    log.error({ signal }, 'core worker shutdown timed out after 15s, forcing exit')
    process.exit(1)
  }, 15_000)
  watchdog.unref()
  await loop.stop().catch(() => {})
  await defaultEventBus.close().catch(() => {})
  await handle.close().catch(() => {})
  clearTimeout(watchdog)
  process.exit(exitCode)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('message', (msg) => {
  if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'shutdown') {
    void shutdown('IPC')
  }
})
process.on('uncaughtException', (error) => {
  log.fatal({ err: error }, 'uncaught exception in core worker')
  void shutdown('uncaughtException', 1)
})
process.on('unhandledRejection', (error) => log.error({ err: error }, 'unhandled rejection'))
