import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

export interface DaemonOptions {
  isPackaged: boolean
  userDataDir: string
  repoRoot: string
  resourcesPath: string
  preferredPort?: number
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, '127.0.0.1')
  })
}

async function pickPort(preferred = 4318): Promise<number> {
  if (await isPortFree(preferred)) return preferred
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : preferred
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(
  url: string,
  child: ChildProcess,
  getExitError: () => string | null,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const exitErr = getExitError()
    if (exitErr) {
      throw new Error(exitErr)
    }
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.once('error', () => resolve(false))
      req.setTimeout(1500, () => {
        req.destroy()
        resolve(false)
      })
    })
    if (ok) return
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = getExitError()
      throw new Error(tail || `Backend exited prematurely (code=${child.exitCode}, signal=${child.signalCode})`)
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Timed out waiting for backend health at ${url}`)
}

export class BackendDaemon {
  private child: ChildProcess | null = null
  private currentPort = 4318
  private stopping = false
  private recentLogs: string[] = []

  constructor(private readonly options: DaemonOptions) {}

  get port(): number {
    return this.currentPort
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.currentPort}`
  }

  get logs(): string[] {
    return [...this.recentLogs]
  }

  private pushLog(line: string): void {
    const text = line.trimEnd()
    if (!text) return
    this.recentLogs.push(text)
    if (this.recentLogs.length > 200) {
      this.recentLogs.splice(0, this.recentLogs.length - 200)
    }
  }

  private resolveServerEntry(): { entry: string; cwd: string; envFile: string; dataRoot: string } {
    if (this.options.isPackaged) {
      const serverRoot = path.join(this.options.resourcesPath, 'server')
      const dataRoot = this.options.userDataDir
      return {
        entry: path.join(serverRoot, 'dist/index.js'),
        cwd: serverRoot,
        envFile: process.env.SUPERAGENT_ENV_FILE || path.join(dataRoot, '.env'),
        dataRoot,
      }
    }

    const serverRoot = path.join(this.options.repoRoot, 'server')
    const dataRoot = this.options.userDataDir
    const repoEnv = path.join(this.options.repoRoot, '.env')
    const defaultEnvFile = fs.existsSync(repoEnv) ? repoEnv : path.join(dataRoot, '.env')
    return {
      entry: path.join(serverRoot, 'dist/index.js'),
      cwd: serverRoot,
      envFile: process.env.SUPERAGENT_ENV_FILE || defaultEnvFile,
      dataRoot,
    }
  }

  async start(): Promise<number> {
    if (this.child) return this.currentPort
    this.stopping = false

    const { entry, cwd, envFile, dataRoot } = this.resolveServerEntry()
    if (!fs.existsSync(entry)) {
      throw new Error(`Server build not found at ${entry}. Run "pnpm build" first.`)
    }

    fs.mkdirSync(dataRoot, { recursive: true })
    fs.mkdirSync(path.dirname(envFile), { recursive: true })

    const port = await pickPort(this.options.preferredPort ?? 4318)
    this.currentPort = port

    const pgliteDir = process.env.PGLITE_DIR || path.join(dataRoot, 'pglite')
    const workspacesDir = process.env.WORKSPACES_DIR || path.join(dataRoot, 'workspaces')
    const artifactsDir = process.env.ARTIFACTS_DIR || path.join(dataRoot, 'artifacts')
    fs.mkdirSync(pgliteDir, { recursive: true })
    fs.mkdirSync(workspacesDir, { recursive: true })
    fs.mkdirSync(artifactsDir, { recursive: true })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DESKTOP_MODE: 'true',
      INLINE_WORKER: 'true',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      SUPERAGENT_ENV_FILE: envFile,
      PGLITE_DIR: pgliteDir,
      WORKSPACES_DIR: workspacesDir,
      ARTIFACTS_DIR: artifactsDir,
    }

    const child = spawn(process.execPath, [entry], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })
    this.child = child

    let earlyExitMessage: string | null = null
    child.stdout?.on('data', (chunk: Buffer) => this.pushLog(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => this.pushLog(chunk.toString('utf8')))
    child.once('exit', (code, signal) => {
      this.pushLog(`[daemon] exited code=${code ?? 'null'} signal=${signal ?? 'null'}`)
      if (this.child === child) {
        this.child = null
        if (!this.stopping) {
          const tail = this.recentLogs.slice(-15).join('\n')
          earlyExitMessage = `Backend process exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`
        }
      }
    })

    await waitForHealth(`${this.baseUrl}/readyz`, child, () => earlyExitMessage, 90_000)
    return port
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    this.stopping = true
    this.child = null

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      }, 5000)

      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })

      try {
        if (child.connected) {
          child.send({ type: 'shutdown' })
        }
      } catch {
        // ignore IPC send error
      }
      try {
        child.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  async restart(): Promise<number> {
    await this.stop()
    return this.start()
  }

  isRunning(): boolean {
    return this.child !== null && !this.stopping
  }
}
