import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

await import('./build.mjs')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const rawElectronPath = require('electron')

/**
 * Windows lowers a spawned process to Low Integrity when the executable file
 * carries `Mandatory Label\Low Mandatory Level` (e.g. inherited from a sandboxed
 * workspace root), causing Chromium's USER32.dll delay-load to fail with 1114.
 * Mirror the Electron runtime into %LOCALAPPDATA% (Medium Integrity) when needed.
 */
function resolveRunnableElectron(electronPath) {
  if (process.platform !== 'win32') return electronPath

  const acl = spawnSync('icacls', [electronPath], { encoding: 'utf8' })
  const out = acl.stdout || ''
  if (!out.includes('Low Mandatory Level') && !out.includes('S-1-16-4096')) {
    return electronPath
  }

  const srcDir = path.dirname(electronPath)
  let version = 'default'
  try {
    const rawVersion = fs.readFileSync(path.join(srcDir, 'version'), 'utf8').trim()
    const sanitized = rawVersion.replace(/[^a-zA-Z0-9._-]/g, '')
    if (sanitized) version = sanitized
  } catch {
    // Fallback to 'default'
  }

  const baseDir = process.env.LOCALAPPDATA || os.tmpdir()
  const targetDir = path.join(baseDir, 'superagent-desktop', 'electron-runtime', version)
  const targetExe = path.join(targetDir, 'electron.exe')

  const needsMirror =
    !fs.existsSync(targetExe) ||
    fs.statSync(targetExe).size !== fs.statSync(electronPath).size ||
    !fs.existsSync(path.join(targetDir, 'resources', 'default_app.asar'))

  if (needsMirror) {
    fs.mkdirSync(targetDir, { recursive: true })
    fs.cpSync(srcDir, targetDir, { recursive: true, force: true })
  }

  console.log(`[desktop] detected Low Mandatory Level on ${electronPath}; launching Electron from ${targetExe}`)
  return targetExe
}

const electronPath = resolveRunnableElectron(rawElectronPath)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronPath, ['.', ...process.argv.slice(2)], {
  cwd: desktopRoot,
  env,
  stdio: 'inherit',
  windowsHide: false,
})

child.on('error', (error) => {
  console.error(`[desktop] failed to launch electron: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (code !== 0) {
    console.error(
      `[desktop] electron exited unexpectedly (code=${code ?? 'null'}, hex=0x${((code ?? 0) >>> 0).toString(16)}, signal=${signal ?? 'null'})`,
    )
    process.exit(code ?? 1)
  }
  process.exit(0)
})
