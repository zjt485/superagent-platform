import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from 'electron'
import path from 'node:path'
import { BackendDaemon } from './daemon.js'

const SMOKE_TEST = process.argv.includes('--smoke-test') || process.env.GROK_BOT_SMOKE_TEST === '1'
const START_HIDDEN = process.argv.includes('--hidden')

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let daemon: BackendDaemon | null = null
let isQuitting = false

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
    show: !START_HIDDEN && !SMOKE_TEST,
    title: 'Grok Bot — Local AI R&D Workbench',
    backgroundColor: '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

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
      label: '打开 Grok Bot 工作台',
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
      label: '退出 Grok Bot',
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
  tray.setToolTip('Grok Bot — 本地多 Agent 研发工作台（后台运行中）')
  tray.on('double-click', () => showOrCreateWindow('/'))
  buildTrayMenu()
}

function registerIpc() {
  ipcMain.handle('desktop:pick-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: '选择本地项目文件夹',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('desktop:open-folder', async (_event, folderPath: unknown) => {
    if (typeof folderPath === 'string' && folderPath.trim()) {
      await shell.openPath(folderPath)
    }
  })

  ipcMain.handle('desktop:open-external', async (_event, url: unknown) => {
    if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url)
    }
  })

  ipcMain.handle('desktop:restart-backend', async () => {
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
      console.log(`[desktop] Grok Bot daemon listening on http://127.0.0.1:${port}`)

      registerIpc()
      setupTray()
      showOrCreateWindow('/')

      if (SMOKE_TEST) {
        await new Promise((r) => setTimeout(r, 800))
        console.log('[desktop] smoke test passed')
        isQuitting = true
        await daemon.stop()
        app.exit(0)
      }
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error)
      console.error('[desktop] startup failed:', message)
      if (!SMOKE_TEST) {
        dialog.showErrorBox('Grok Bot 启动失败', message)
      }
      isQuitting = true
      await daemon?.stop()
      app.exit(1)
    }
  })

  app.on('window-all-closed', () => {
    // Keep running in system tray on Windows/macOS unless explicitly quitting.
    if (isQuitting || !tray) {
      app.quit()
    }
  })

  app.on('before-quit', async (event) => {
    if (daemon && daemon.isRunning()) {
      event.preventDefault()
      isQuitting = true
      await daemon.stop()
      app.quit()
    }
  })
}
