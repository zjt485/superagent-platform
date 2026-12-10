import type { Database } from '../../db/client.js'
import type { Logger } from '../../logger.js'
import type { ProjectEventBus } from '../../services/events.js'
import type { McpClient } from '../mcp/client.js'
import type { RouterModel } from '../router/model.js'
import { tickRoutines } from '../routines/scheduler.js'
import type { SandboxProvider } from '../sandbox/provider.js'
import { dispatchOnce } from './dispatcher.js'
import type { DeliveryProvider } from './delivery.js'
import type { Executor } from './executor.js'
import { reapStaleCoreTurns } from './reaper.js'
import type { WorkspaceProvider } from './workspace-provider.js'
import { coreTick } from './tick.js'

export interface CoreLoopOptions {
  db: Database
  model: RouterModel
  executor: Executor
  now: () => Date
  intervalMs?: number
  maxRounds?: number
  concurrency?: number
  leaseSeconds?: number
  reapIntervalMs?: number
  routineIntervalMs?: number
  worktreeRoot?: string
  keepWorkspaces?: boolean
  workspace?: WorkspaceProvider
  delivery?: DeliveryProvider
  sandbox?: SandboxProvider
  mcpClient?: McpClient
  artifactsRoot?: string
  timeoutMs?: number
  heartbeatMs?: number
  env?: Record<string, string>
  events?: ProjectEventBus
  signal?: AbortSignal
  log?: Logger
}

export interface CoreLoop {
  stop(): Promise<void>
}

/** Run Router sweeps, Routines, Reaper, and concurrent Executor dispatchers until stopped. */
export function startCoreLoop(options: CoreLoopOptions): CoreLoop {
  let stopping = Boolean(options.signal?.aborted)
  const intervalMs = options.intervalMs ?? 1000
  const reapIntervalMs = options.reapIntervalMs ?? 30_000
  const routineIntervalMs = options.routineIntervalMs ?? 15_000
  const concurrency = Math.max(1, options.concurrency ?? 1)

  let routerRunning = false
  let reapRunning = false
  let routineRunning = false
  const inFlightDispatches = new Set<Promise<void>>()

  const onAbort = () => {
    stopping = true
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const runRouterSweep = async () => {
    if (stopping || routerRunning) return
    routerRunning = true
    try {
      const routed = await coreTick({
        db: options.db,
        model: options.model,
        now: options.now,
        maxThreads: 10,
        ...(options.log ? { log: options.log } : {}),
      })
      if (routed.runs > 0 || routed.errors > 0) {
        options.log?.info(routed, 'core router sweep')
      }
      if (!stopping && routed.runs > 0) {
        fillDispatchSlots()
      }
    } catch (error) {
      options.log?.error({ err: error }, 'core router sweep error')
    } finally {
      routerRunning = false
    }
  }

  const runReaperSweep = async () => {
    if (stopping || reapRunning || options.leaseSeconds === undefined) return
    reapRunning = true
    try {
      await reapStaleCoreTurns({
        db: options.db,
        now: options.now,
        leaseSeconds: options.leaseSeconds,
        ...(options.worktreeRoot !== undefined ? { worktreeRoot: options.worktreeRoot } : {}),
        ...(options.keepWorkspaces !== undefined ? { keepWorkspaces: options.keepWorkspaces } : {}),
      })
    } catch (error) {
      options.log?.error({ err: error }, 'core reaper sweep error')
    } finally {
      reapRunning = false
    }
  }

  const runRoutineSweep = async () => {
    if (stopping || routineRunning) return
    routineRunning = true
    try {
      await tickRoutines({
        db: options.db,
        now: options.now,
        ...(options.events ? { events: options.events } : {}),
      })
    } catch (error) {
      options.log?.error({ err: error }, 'core routine sweep error')
    } finally {
      routineRunning = false
    }
  }

  const dispatchWorker = async () => {
    let dispatched = 0
    while (!stopping) {
      const ran = await dispatchOnce({
        db: options.db,
        executor: options.executor,
        now: options.now,
        ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
        ...(options.mcpClient === undefined ? {} : { mcpClient: options.mcpClient }),
        ...(options.artifactsRoot === undefined ? {} : { artifactsRoot: options.artifactsRoot }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.events === undefined ? {} : { events: options.events }),
        ...(options.log === undefined ? {} : { log: options.log }),
      })
      if (!ran) break
      dispatched += 1
      options.log?.info({ dispatched }, 'core executor turn completed')
      if (options.maxRounds !== undefined && dispatched >= options.maxRounds) break
    }
  }

  const fillDispatchSlots = () => {
    if (stopping) return
    while (!stopping && inFlightDispatches.size < concurrency) {
      const p = dispatchWorker()
        .catch((error) => {
          options.log?.error({ err: error }, 'core dispatcher worker error')
        })
        .finally(() => {
          inFlightDispatches.delete(p)
        })
      inFlightDispatches.add(p)
      if (inFlightDispatches.size >= concurrency) break
      // Avoid launching multiple workers simultaneously until first slot is claimed or on next tick
      break
    }
  }

  // Trigger initial sweeps immediately.
  void runReaperSweep()
  void runRoutineSweep()
  void runRouterSweep()
  fillDispatchSlots()

  const routerTimer = setInterval(() => {
    void runRouterSweep()
  }, intervalMs)

  const dispatchTimer = setInterval(() => {
    while (!stopping && inFlightDispatches.size < concurrency) {
      const prevSize = inFlightDispatches.size
      fillDispatchSlots()
      if (inFlightDispatches.size === prevSize) break
    }
  }, intervalMs)

  const reapTimer =
    options.leaseSeconds !== undefined
      ? setInterval(() => {
          void runReaperSweep()
        }, reapIntervalMs)
      : null

  const routineTimer = setInterval(() => {
    void runRoutineSweep()
  }, routineIntervalMs)

  return {
    async stop() {
      stopping = true
      options.signal?.removeEventListener('abort', onAbort)
      clearInterval(routerTimer)
      clearInterval(dispatchTimer)
      if (reapTimer !== null) clearInterval(reapTimer)
      clearInterval(routineTimer)
      await Promise.allSettled([...inFlightDispatches])
    },
  }
}
