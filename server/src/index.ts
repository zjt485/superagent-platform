import { startServer } from './server.js'

const running = await startServer()

let stopping = false
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return
  stopping = true
  running.ctx.log.info({ signal }, 'api shutting down')
  const watchdog = setTimeout(() => {
    running.ctx.log.error({ signal }, 'api shutdown timed out after 15s, forcing exit')
    process.exit(1)
  }, 15_000)
  watchdog.unref()
  await running.stop().catch(() => {})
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
  running.ctx.log.fatal({ err: error }, 'uncaught exception in api')
  void shutdown('uncaughtException', 1)
})
process.on('unhandledRejection', (error) => running.ctx.log.error({ err: error }, 'unhandled rejection'))
