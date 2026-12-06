import { startServer } from './server.js'

const running = await startServer()

async function shutdown(signal: string): Promise<void> {
  running.ctx.log.info({ signal }, 'api shutting down')
  await running.stop()
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', (error) => running.ctx.log.error({ err: error }, 'unhandled rejection'))
