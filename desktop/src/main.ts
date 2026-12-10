import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, session, shell, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BackendDaemon } from './daemon.js'

const SMOKE_TEST = process.argv.includes('--smoke-test') || process.env.GROK_BOT_SMOKE_TEST === '1'
const START_HIDDEN = process.argv.includes('--hidden')

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let daemon: BackendDaemon | null = null
let isQuitting = false
let quitCleanupDone = false

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  if (!daemon) throw new Error('Backend daemon not initialized')
  const senderUrl = event.senderFrame?.url ?? ''
  let parsed: URL
  try {
    parsed = new URL(senderUrl)
  } catch {
    throw new Error('Untrusted IPC sender origin')
  }
  const expectedOrigin = new URL(daemon.baseUrl).origin
  if (parsed.origin !== expectedOrigin) {
    throw new Error(`Untrusted IPC sender origin: ${parsed.origin}`)
  }
}

function isSafeExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function createTrayIcon() {
  // Generate a crisp 16x16 rounded indigo badge RGBA bitmap in memory (no binary icon asset needed).
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4
      const dx = Math.abs(x - 7.5)
      const dy = Math.abs(y - 7.5)
      const inside = dx * dx + dy * dy <= 52
      if (!inside) {
        buf[idx] = 0
        buf[idx + 1] = 0
        buf[idx + 2] = 0
        buf[idx + 3] = 0
        continue
      }
      const isLetter =
        (x >= 4 && x <= 11 && (y === 4 || y === 11)) ||
        (y >= 4 && y <= 11 && x === 4) ||
        (y >= 8 && y <= 11 && x === 11) ||
        (y === 8 && x >= 8 && x <= 11)
      if (isLetter) {
        buf[idx] = 255
        buf[idx + 1] = 255
        buf[idx + 2] = 255
        buf[idx + 3] = 255
      } else {
        buf[idx] = 0
        buf[idx + 1] = 113
        buf[idx + 2] = 227
        buf[idx + 3] = 255
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

function showOrCreateWindow(targetPath = '/') {
  if (!daemon) return
  const targetUrl = `${daemon.baseUrl}${targetPath.startsWith('/') ? targetPath : '/'}`

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    if (targetPath !== '/') {
      void mainWindow.loadURL(targetUrl)
    }
    return
  }

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    show: false,
    title: 'Superagent — 本地多 Agent 研发工作台',
    backgroundColor: '#090a0d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => {
    if (!START_HIDDEN && !SMOKE_TEST) {
      mainWindow?.show()
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const handleForeignNavigation = (event: Electron.Event, url: string) => {
    if (!daemon) {
      event.preventDefault()
      return
    }
    try {
      const targetOrigin = new URL(url).origin
      const allowedOrigin = new URL(daemon.baseUrl).origin
      if (targetOrigin !== allowedOrigin) {
        event.preventDefault()
        if (isSafeExternalHttpUrl(url)) {
          void shell.openExternal(url)
        }
      }
    } catch {
      event.preventDefault()
    }
  }

  mainWindow.webContents.on('will-navigate', handleForeignNavigation)
  mainWindow.webContents.on('will-redirect', handleForeignNavigation)

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray && !SMOKE_TEST) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  void mainWindow.loadURL(targetUrl)
}

function buildTrayMenu() {
  if (!tray) return
  const loginSettings = process.platform === 'win32' || process.platform === 'darwin' ? app.getLoginItemSettings() : { openAtLogin: false }
  const menu = Menu.buildFromTemplate([
    {
      label: '打开 Superagent 工作台',
      click: () => showOrCreateWindow('/'),
    },
    {
      label: '桌面与通道设置（企微 / LLM / GitHub）',
      click: () => showOrCreateWindow('/settings'),
    },
    { type: 'separator' },
    ...(process.platform === 'win32' || process.platform === 'darwin'
      ? [
          {
            label: '开机自启动（7×24 待命）',
            type: 'checkbox' as const,
            checked: loginSettings.openAtLogin,
            click: (item: Electron.MenuItem) => {
              app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] })
              buildTrayMenu()
            },
          },
        ]
      : []),
    {
      label: '重启后台服务',
      click: async () => {
        if (!daemon) return
        await daemon.restart()
        if (mainWindow && !mainWindow.isDestroyed()) {
          await mainWindow.loadURL(daemon.baseUrl)
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出 Superagent',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
}

function setupTray() {
  if (SMOKE_TEST) return
  tray = new Tray(createTrayIcon())
  tray.setToolTip('Superagent — 本地多 Agent 研发工作台（后台运行中）')
  tray.on('double-click', () => showOrCreateWindow('/'))
  buildTrayMenu()
}

function registerIpc() {
  ipcMain.handle('desktop:pick-folder', async (event) => {
    assertTrustedSender(event)
    const options: Electron.OpenDialogOptions = {
      title: '选择本地项目文件夹',
      properties: ['openDirectory', 'createDirectory'],
    }
    const result =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('desktop:open-folder', async (event, folderPath: unknown) => {
    assertTrustedSender(event)
    if (typeof folderPath !== 'string' || !folderPath.trim()) return
    const resolved = path.resolve(folderPath.trim())
    const stats = await fs.stat(resolved).catch(() => null)
    if (!stats || !stats.isDirectory()) {
      throw new Error('Target path is not an existing directory')
    }
    await shell.openPath(resolved)
  })

  ipcMain.handle('desktop:open-external', async (event, url: unknown) => {
    assertTrustedSender(event)
    if (typeof url === 'string' && isSafeExternalHttpUrl(url)) {
      await shell.openExternal(url)
    }
  })

  ipcMain.handle('desktop:restart-backend', async (event) => {
    assertTrustedSender(event)
    if (!daemon) throw new Error('Backend daemon not initialized')
    const port = await daemon.restart()
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(`${daemon.baseUrl}/settings`)
    }
    return { ok: true, port }
  })
}

const singleLock = app.requestSingleInstanceLock()
if (!singleLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showOrCreateWindow('/')
  })

  app.whenReady().then(async () => {
    try {
      daemon = new BackendDaemon({
        isPackaged: app.isPackaged,
        userDataDir: app.getPath('userData'),
        repoRoot: path.resolve(__dirname, '../..'),
        resourcesPath: process.resourcesPath,
        preferredPort: process.env.PORT ? Number(process.env.PORT) : 4318,
      })

      const port = await daemon.start()
      console.log(`[desktop] Superagent daemon listening on http://127.0.0.1:${port}`)

      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        const headers = { ...(details.responseHeaders ?? {}) }
        if (!headers['Content-Security-Policy'] && !headers['content-security-policy']) {
          headers['Content-Security-Policy'] = [
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'",
          ]
        }
        callback({ responseHeaders: headers })
      })

      registerIpc()
      setupTray()
      showOrCreateWindow('/')

      if (SMOKE_TEST) {
        await new Promise((r) => setTimeout(r, 800))
        console.log('[desktop] smoke test passed')
        isQuitting = true
        await daemon.stop()
        quitCleanupDone = true
        app.exit(0)
      }
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error)
      console.error('[desktop] startup failed:', message)
      if (!SMOKE_TEST) {
        dialog.showErrorBox('Superagent 启动失败', message)
      }
      isQuitting = true
      await daemon?.stop()
      quitCleanupDone = true
      app.exit(1)
    }
  })

  app.on('window-all-closed', () => {
    // Keep running in system tray on Windows/macOS unless explicitly quitting.
    if (isQuitting || !tray) {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    if (quitCleanupDone || !daemon || !daemon.isRunning()) return
    event.preventDefault()
    isQuitting = true
    void daemon.stop().finally(() => {
      quitCleanupDone = true
      app.quit()
    })
  })
}
