import { lt } from 'drizzle-orm'
import { githubMode, loadConfig } from './config.js'
import { loadLocalEnv } from './env.js'
import { createLogger } from './logger.js'
import { openDatabase } from './db/client.js'
import { webhookDeliveries } from './db/schema.js'
import { createDbQueue, createRedisQueue } from './queue/index.js'
import { createGithub } from './github/index.js'
import { createIm } from './im/index.js'
import { startWecomBot, type WecomBotHandle } from './im/wecom-bot.js'
import { createWecomDiscoveryStore } from './services/wecom-discovery.js'
import { buildApp } from './app/build.js'
import type { AppContext } from './app/context.js'
import { depsOf } from './services/deps.js'
import { flushOutbox } from './services/outbox.js'
import { cleanupExpiredSessions } from './services/auth.js'
import { ensureDesktopOwner } from './services/desktop.js'
import { createTurnRuntime } from './core/agent/runtime.js'
import { RealGitOps } from './worker/git.js'
import { FakeGitOps } from './worker/fake-git.js'
import { startCoreLoop } from './core/worker/loop.js'
import { RuntimeExecutor } from './core/worker/runtime-executor.js'
import { routerModelFromConfig } from './core/router/from-config.js'
import { GitDeliveryProvider } from './core/worker/delivery.js'
import { createDbWorkspaceProvider } from './core/worker/workspace-provider.js'
import { reapStaleCoreTurns } from './core/worker/reaper.js'
import { createSandboxProvider } from './core/sandbox/docker.js'
import { McpClient } from './core/mcp/client.js'

export interface RunningServer {
  app: Awaited<ReturnType<typeof buildApp>>
  ctx: AppContext
  stop(): Promise<void>
}

export async function startServer(): Promise<RunningServer> {
  loadLocalEnv()
  const config = loadConfig()
  const log = createLogger(config, { role: 'api' })
  const handle = await openDatabase(config)
  const deps = depsOf({ config, db: handle.db, log })
  const eventBus = deps.events
  if (config.REDIS_URL && eventBus) {
    await eventBus.connectRedis(config.REDIS_URL, log).catch((error) => {
      log.warn({ err: error }, 'failed to connect Redis event bus bridge')
    })
  }
  const redis = config.QUEUE_DRIVER === 'redis' ? createRedisQueue(config, log) : null
  const queue = redis?.queue ?? createDbQueue()
  const im = createIm(config, log)
  const github = createGithub(config, log)

  const ctx: AppContext = {
    ...deps,
    queue,
    im: im.adapters,
    oauth: im.oauth,
    github,
    senders: im.senders,
    wecomDiscovery: createWecomDiscoveryStore(),
    startedAt: new Date(),
  }

  // WeCom smart robots receive group @ mentions over a long connection. The app
  // chat adapter remains responsible for OAuth, group creation and addMembers.
  let wecomBot: WecomBotHandle | null = null
  const attachWecomBot = (bot: WecomBotHandle | null) => {
    wecomBot = bot
    if (!bot) return
    ctx.wecomBotStatus = () => bot.getStatus()
    const botSender = bot.sender
    ctx.senders.set('wecom', {
      provider: 'wecom',
      async send(input) {
        try {
          return await botSender.send(input)
        } catch (error) {
          // The bot may not be in this chat; appchat can still send to it.
          ctx.log.warn({ err: error, chatId: input.chatId }, 'wecom bot send failed; falling back to appchat')
          const adapter = ctx.im.wecom
          if (!adapter) throw error
          return adapter.send(input)
        }
      },
    })
  }
  attachWecomBot(startWecomBot(ctx))

  ctx.reloadWecomBot = async (creds) => {
    await wecomBot?.stop().catch(() => {})
    ctx.config.WECOM_BOT_ID = creds.botId
    ctx.config.WECOM_BOT_SECRET = creds.secret
    if (creds.botName !== undefined) ctx.config.WECOM_BOT_NAME = creds.botName
    if (creds.wsUrl !== undefined) ctx.config.WECOM_BOT_WS_URL = creds.wsUrl
    const nextBot = startWecomBot(ctx)
    attachWecomBot(nextBot)
    if (!nextBot) {
      return {
        configured: false,
        botName: ctx.config.WECOM_BOT_NAME,
        wsConnected: false,
        lastConnectedAt: null,
        lastError: 'WeCom bot credentials missing',
      }
    }
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const status = nextBot.getStatus()
      if (status.wsConnected) return status
      await new Promise((r) => setTimeout(r, 250))
    }
    return nextBot.getStatus()
  }

  if (config.DESKTOP_MODE || config.WECOM_OWNER_USER_ID) {
    await ensureDesktopOwner(ctx).catch((error) => log.warn({ err: error }, 'ensureDesktopOwner failed'))
  }

  const app = await buildApp(ctx)

  const coreLoop =
    config.INLINE_WORKER || config.DESKTOP_MODE
      ? startCoreLoop({
        db: handle.db,
        model: routerModelFromConfig(config, log),
        executor: new RuntimeExecutor(createTurnRuntime(config, log)),
        workspace: createDbWorkspaceProvider({
          db: handle.db,
          rootDir: config.WORKSPACES_DIR,
          github,
          webBase: config.GITHUB_WEB_BASE,
        }),
        delivery: new GitDeliveryProvider({
          db: handle.db,
          git: githubMode(config) === 'mock' ? new FakeGitOps() : new RealGitOps(),
          localGit: new RealGitOps(),
          github,
          author: { name: config.GIT_AUTHOR_NAME, email: config.GIT_AUTHOR_EMAIL },
          webBase: config.GITHUB_WEB_BASE,
        }),
        sandbox: createSandboxProvider({
          rootDir: config.WORKSPACES_DIR,
          defaultDockerImage: config.SANDBOX_IMAGE,
        }),
        mcpClient: new McpClient(),
        artifactsRoot: config.WORKSPACES_DIR,
        now: deps.now,
        intervalMs: config.CORE_POLL_INTERVAL_MS,
        concurrency: config.WORKER_CONCURRENCY,
        leaseSeconds: config.RUN_LEASE_SECONDS,
        worktreeRoot: config.WORKSPACES_DIR,
        keepWorkspaces: config.KEEP_WORKSPACES,
        events: deps.events,
        log,
      })
    : null

  const timers: NodeJS.Timeout[] = []
  const scheduleNonOverlapping = (intervalMs: number, task: () => Promise<void>) => {
    let inFlight = false
    timers.push(
      setInterval(() => {
        if (inFlight) return
        inFlight = true
        void task().finally(() => {
          inFlight = false
        })
      }, intervalMs),
    )
  }

  scheduleNonOverlapping(config.OUTBOX_INTERVAL_MS, async () => {
    await flushOutbox(ctx, ctx.senders, config.OUTBOX_BATCH_SIZE).catch((error) =>
      log.warn({ err: error }, 'outbox flush failed'),
    )
  })
  scheduleNonOverlapping(30_000, async () => {
    await reapStaleCoreTurns({
      db: handle.db,
      now: deps.now,
      leaseSeconds: config.RUN_LEASE_SECONDS,
      worktreeRoot: config.WORKSPACES_DIR,
      keepWorkspaces: config.KEEP_WORKSPACES,
    }).catch((error) => log.warn({ err: error }, 'core turn reaper failed'))
  })
  scheduleNonOverlapping(3_600_000, async () => {
    await cleanupExpiredSessions(ctx).catch((error) => log.warn({ err: error }, 'session cleanup failed'))
    const deliveryCutoff = new Date(deps.now().getTime() - 14 * 24 * 3_600_000)
    await handle.db
      .delete(webhookDeliveries)
      .where(lt(webhookDeliveries.receivedAt, deliveryCutoff))
      .catch((error) => log.warn({ err: error }, 'webhook deliveries cleanup failed'))
  })

  await app.listen({ host: config.HOST, port: config.PORT })
  log.info(
    { port: config.PORT, queue: config.QUEUE_DRIVER, github: github.mode, database: handle.kind, desktop: config.DESKTOP_MODE },
    'api listening',
  )

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    for (const timer of timers) clearInterval(timer)
    await coreLoop?.stop().catch(() => {})
    await wecomBot?.stop().catch(() => {})
    await app.close().catch(() => {})
    await eventBus?.close().catch(() => {})
    if (redis) await redis.close().catch(() => {})
    else await queue.close().catch(() => {})
    await handle.close().catch(() => {})
  }

  return { app, ctx, stop }
}
