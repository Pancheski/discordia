import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, shell, session } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { autoUpdater } from 'electron-updater'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const GITHUB_OWNER = 'Pancheski'
const GITHUB_REPO = 'discordia'
const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
const FALLBACK_INSTALLER_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest/download/Discordia-Setup.exe`

const DESKTOP_SOURCE_ID_RE = /^(screen|window):[A-Za-z0-9:_-]{1,128}$/
const ACCELERATOR_RE = /^[A-Za-z0-9+\-_]{1,64}$/
const MAX_GAMEPAD_BUTTONS = 17

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'error'

export interface AppUpdateState {
  status: AppUpdateStatus
  currentVersion: string
  version?: string
  percent?: number
  message?: string
  manualDownloadUrl?: string
}

function parseValidSlot(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4 ? value : null
}

function clampNumber(value: unknown, min: number, max: number, fallback = 0): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/**
 * Sanitiza pacotes IPC de gamepad sem descartar controles mobile/TV com >17 botões
 * ou eixos fora de [-1, 1] (aplica slice e clamp).
 */
function sanitizeIpcGamepadState(raw: unknown): GamepadPacket | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.type !== undefined && obj.type !== 'gamepad:state') return null

  const slot = parseValidSlot(obj.slot ?? obj.player ?? 1)
  if (slot === null) return null
  if (!Array.isArray(obj.buttons) || !Array.isArray(obj.axes)) return null

  const slicedButtons = obj.buttons.slice(0, MAX_GAMEPAD_BUTTONS)
  const buttons: number[] = []
  for (let i = 0; i < MAX_GAMEPAD_BUTTONS; i++) {
    buttons.push(clampNumber(i < slicedButtons.length ? slicedButtons[i] : 0, 0, 1, 0))
  }

  const axes: [number, number, number, number] = [
    clampNumber(obj.axes[0], -1, 1, 0),
    clampNumber(obj.axes[1], -1, 1, 0),
    clampNumber(obj.axes[2], -1, 1, 0),
    clampNumber(obj.axes[3], -1, 1, 0),
  ]

  const triggers: [number, number] =
    Array.isArray(obj.triggers) && obj.triggers.length >= 2
      ? [clampNumber(obj.triggers[0], 0, 1, buttons[6]), clampNumber(obj.triggers[1], 0, 1, buttons[7])]
      : [buttons[6] ?? 0, buttons[7] ?? 0]

  return {
    type: 'gamepad:state',
    slot,
    player: slot,
    buttons,
    axes,
    triggers,
  }
}

function parseValidAccelerator(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64 || !ACCELERATOR_RE.test(trimmed)) return null
  const parts = trimmed.split('+').filter(Boolean)
  if (parts.length === 0 || parts.length > 5) return null
  return trimmed
}

function isAllowedAppUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  const devServerUrl = process.env.VITE_DEV_SERVER_URL
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') return true
    if (devServerUrl) {
      const devParsed = new URL(devServerUrl)
      return parsed.origin === devParsed.origin
    }
  } catch {
    return false
  }
  return false
}

function isAllowedExternalDownloadUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'https:') return false
    const allowedHosts = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])
    if (!allowedHosts.has(parsed.hostname)) return false
    if (parsed.hostname === 'github.com' && !parsed.pathname.toLowerCase().startsWith(`/${GITHUB_OWNER.toLowerCase()}/${GITHUB_REPO.toLowerCase()}/`)) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function isFromMainWindow(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents)
}

/**
 * Encerra processos órfãos/fantasmas de `DiscordiaHost.exe` no Windows para evitar:
 * 1) Conflito de porta `127.0.0.1:8765` / token antigo de sessão anterior;
 * 2) Bloqueio de arquivo (`EBUSY` / lock no NSIS) durante o `quitAndInstall` do Auto-Update.
 */
function killGhostDiscordiaHostProcesses(): void {
  if (process.platform !== 'win32') return
  try {
    execFileSync('taskkill', ['/IM', 'DiscordiaHost.exe', '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3500,
    })
  } catch {
    /* Nenhuma instância anterior ativa — ignorar silenciosamente */
  }
}

interface GamepadPacket {
  type: 'gamepad:state' | 'gamepad:release' | 'gamepad:connect' | 'gamepad:disconnect' | 'driver:install'
  player?: number
  slot?: number
  buttons?: number[]
  axes?: [number, number, number, number]
  triggers?: [number, number]
}

interface NativeVigemController {
  connect: () => void
  disconnect?: () => void
  axis: {
    leftX: { setValue: (v: number) => void }
    leftY: { setValue: (v: number) => void }
    rightX: { setValue: (v: number) => void }
    rightY: { setValue: (v: number) => void }
    leftTrigger: { setValue: (v: number) => void }
    rightTrigger: { setValue: (v: number) => void }
    dpadHorz: { setValue: (v: number) => void }
    dpadVert: { setValue: (v: number) => void }
  }
  button: Record<string, { setValue: (pressed: boolean) => void }>
  update?: () => void
}

/**
 * Gerenciador do processo Companion (`DiscordiaHost.exe` / `discordia_companion.py`)
 * e ponte local `ws://127.0.0.1:8765`.
 */
class IntegratedGamepadHost {
  private vigemController: NativeVigemController | null = null
  private workerProcess: ChildProcess | null = null
  private wsSocket: WebSocket | null = null
  private wsConnecting = false
  private pendingPackets: GamepadPacket[] = []
  private stopped = false
  private readonly sessionToken = crypto.randomBytes(32).toString('hex')

  getSessionToken(): string {
    return this.sessionToken
  }

  start(): void {
    this.stopped = false
    killGhostDiscordiaHostProcesses()
    this.tryInitNativeVigem()
    this.spawnEmbeddedWorker()
  }

  ensureRunning(): boolean {
    if (this.stopped) return false
    if (!this.workerProcess) {
      this.spawnEmbeddedWorker()
    }
    return Boolean(this.workerProcess || this.vigemController)
  }

  private tryInitNativeVigem(): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ViGEmClient = require('node-vigem')
      const client = new ViGEmClient()
      if (client.connect() === null) {
        const controller = client.createX360Controller()
        if (controller.connect() === null) {
          this.vigemController = controller as NativeVigemController
        }
      }
    } catch {
      this.vigemController = null
    }
  }

  private spawnEmbeddedWorker(): void {
    if (process.platform !== 'win32' || this.workerProcess || this.stopped) return

    const candidates = [
      path.join(process.resourcesPath, 'DiscordiaHost.exe'),
      path.join(app.getAppPath(), 'release', 'DiscordiaHost.exe'),
      path.join(app.getAppPath(), 'public', 'DiscordiaHost.exe'),
      path.join(app.getAppPath(), 'DiscordiaHost.exe'),
    ]

    for (const exePath of candidates) {
      if (fs.existsSync(exePath)) {
        try {
          const child = spawn(exePath, ['--session-token', this.sessionToken], {
            windowsHide: true,
            stdio: 'ignore',
            detached: false,
            env: { ...process.env, DISCORDIA_SESSION_TOKEN: this.sessionToken },
          })
          this.workerProcess = child
          child.on('exit', () => {
            if (this.workerProcess === child) {
              this.workerProcess = null
            }
          })
          return
        } catch {
          /* fallback para python se disponível */
        }
      }
    }

    const scriptCandidates = [
      path.join(process.resourcesPath, 'discordia_companion.py'),
      path.join(app.getAppPath(), 'discordia_companion.py'),
    ]
    for (const scriptPath of scriptCandidates) {
      if (fs.existsSync(scriptPath)) {
        try {
          const child = spawn('python', [scriptPath, '--session-token', this.sessionToken], {
            windowsHide: true,
            stdio: 'ignore',
            detached: false,
            env: { ...process.env, DISCORDIA_SESSION_TOKEN: this.sessionToken },
          })
          this.workerProcess = child
          child.on('exit', () => {
            if (this.workerProcess === child) {
              this.workerProcess = null
            }
          })
          return
        } catch {
          /* ignore */
        }
      }
    }
  }

  private applyToNativeVigem(packet: GamepadPacket): boolean {
    const ctrl = this.vigemController
    if (!ctrl) return false
    if (packet.type === 'driver:install') return false

    try {
      if (packet.type === 'gamepad:release' || packet.type === 'gamepad:disconnect') {
        ctrl.axis.leftX.setValue(0)
        ctrl.axis.leftY.setValue(0)
        ctrl.axis.rightX.setValue(0)
        ctrl.axis.rightY.setValue(0)
        ctrl.axis.leftTrigger.setValue(0)
        ctrl.axis.rightTrigger.setValue(0)
        for (const btn of Object.values(ctrl.button)) {
          btn.setValue(false)
        }
        ctrl.update?.()
        return true
      }

      if (packet.type === 'gamepad:connect') {
        return true
      }

      const b = packet.buttons ?? []
      const axes = packet.axes ?? [0, 0, 0, 0]
      const triggers = packet.triggers ?? [b[6] ?? 0, b[7] ?? 0]

      const buttonMap: [number, string][] = [
        [0, 'A'],
        [1, 'B'],
        [2, 'X'],
        [3, 'Y'],
        [4, 'LEFT_SHOULDER'],
        [5, 'RIGHT_SHOULDER'],
        [8, 'BACK'],
        [9, 'START'],
        [10, 'LEFT_THUMB'],
        [11, 'RIGHT_THUMB'],
      ]
      for (const [idx, name] of buttonMap) {
        ctrl.button[name]?.setValue(Boolean((b[idx] ?? 0) > 0.5))
      }

      const dpadX = (b[15] ?? 0) > 0.5 ? 1 : (b[14] ?? 0) > 0.5 ? -1 : 0
      const dpadY = (b[12] ?? 0) > 0.5 ? 1 : (b[13] ?? 0) > 0.5 ? -1 : 0
      ctrl.axis.dpadHorz?.setValue(dpadX)
      ctrl.axis.dpadVert?.setValue(dpadY)

      ctrl.axis.leftTrigger.setValue(Math.max(0, Math.min(1, triggers[0] ?? 0)))
      ctrl.axis.rightTrigger.setValue(Math.max(0, Math.min(1, triggers[1] ?? 0)))
      ctrl.axis.leftX.setValue(Math.max(-1, Math.min(1, axes[0] ?? 0)))
      ctrl.axis.leftY.setValue(Math.max(-1, Math.min(1, -(axes[1] ?? 0))))
      ctrl.axis.rightX.setValue(Math.max(-1, Math.min(1, axes[2] ?? 0)))
      ctrl.axis.rightY.setValue(Math.max(-1, Math.min(1, -(axes[3] ?? 0))))
      ctrl.update?.()
      return true
    } catch {
      return false
    }
  }

  private forwardToLocalLoopback(packet: GamepadPacket): void {
    if (this.stopped) return
    if (this.wsSocket && this.wsSocket.readyState === WebSocket.OPEN) {
      try {
        this.wsSocket.send(JSON.stringify(packet))
      } catch {
        /* ignore */
      }
      return
    }

    if (this.pendingPackets.length < 24) {
      this.pendingPackets.push(packet)
    }

    if (this.wsConnecting) return
    this.wsConnecting = true
    this.ensureRunning()

    const probe = new net.Socket()
    probe.setTimeout(400)
    probe.once('connect', () => {
      probe.destroy()
      try {
        const ws = new WebSocket('ws://127.0.0.1:8765')
        this.wsSocket = ws
        ws.onopen = () => {
          this.wsConnecting = false
          try {
            ws.send(JSON.stringify({ type: 'auth', token: this.sessionToken }))
            while (this.pendingPackets.length > 0) {
              const queued = this.pendingPackets.shift()
              if (queued) ws.send(JSON.stringify(queued))
            }
          } catch {
            /* ignore */
          }
        }
        ws.onclose = () => {
          this.wsSocket = null
          this.wsConnecting = false
        }
        ws.onerror = () => {
          this.wsSocket = null
          this.wsConnecting = false
        }
      } catch {
        this.wsConnecting = false
      }
    })
    probe.once('error', () => {
      probe.destroy()
      this.wsConnecting = false
    })
    probe.once('timeout', () => {
      probe.destroy()
      this.wsConnecting = false
    })
    probe.connect(8765, '127.0.0.1')
  }

  handlePacket(packet: GamepadPacket): void {
    if (this.applyToNativeVigem(packet)) return
    this.forwardToLocalLoopback(packet)
  }

  stop(forceKill = true): void {
    this.stopped = true
    this.pendingPackets = []

    if (this.wsSocket && this.wsSocket.readyState === WebSocket.OPEN) {
      try {
        this.wsSocket.send(JSON.stringify({ type: 'gamepad:release' }))
      } catch {
        /* ignore */
      }
    }

    try {
      this.vigemController?.disconnect?.()
    } catch {
      /* ignore */
    }
    this.vigemController = null

    if (this.wsSocket) {
      try {
        this.wsSocket.close()
      } catch {
        /* ignore */
      }
      this.wsSocket = null
    }
    this.wsConnecting = false

    if (this.workerProcess) {
      const child = this.workerProcess
      this.workerProcess = null
      try {
        child.kill('SIGKILL')
      } catch {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
    }

    if (forceKill) {
      killGhostDiscordiaHostProcesses()
    }
  }
}

const gamepadHost = new IntegratedGamepadHost()
let mainWindow: BrowserWindow | null = null
let selectedDesktopSourceId: string | null = null
let isQuittingForUpdate = false

// ─── Sistema de Log Persistente e Estado do Auto-Updater ─────────────────────

function getUpdaterLogPath(): string {
  try {
    return path.join(app.getPath('userData'), 'updater.log')
  } catch {
    return path.join(process.cwd(), 'updater.log')
  }
}

function writeUpdaterLog(level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', message: string, detail?: unknown): void {
  const ts = new Date().toISOString()
  let extra = ''
  if (detail !== undefined) {
    if (detail instanceof Error) {
      extra = ` | ${detail.name}: ${detail.message}${detail.stack ? `\n${detail.stack}` : ''}`
    } else if (typeof detail === 'string') {
      extra = ` | ${detail}`
    } else {
      try {
        extra = ` | ${JSON.stringify(detail)}`
      } catch {
        extra = ` | ${String(detail)}`
      }
    }
  }
  const line = `[${ts}] [${level}] [v${app.getVersion()}] ${message}${extra}\n`
  try {
    const logPath = getUpdaterLogPath()
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.appendFileSync(logPath, line, 'utf8')
  } catch {
    /* ignore falha de escrita em disco */
  }
  if (level === 'ERROR') {
    console.error('[autoUpdater]', message, detail ?? '')
  } else if (level === 'WARN') {
    console.warn('[autoUpdater]', message, detail ?? '')
  }
}

function parseSemverTuple(rawVersion: string): [number, number, number] | null {
  const cleaned = rawVersion.trim().replace(/^v/i, '').split('-')[0]
  const parts = cleaned.split('.')
  if (parts.length < 2) return null
  const major = Number(parts[0] ?? 0)
  const minor = Number(parts[1] ?? 0)
  const patch = Number(parts[2] ?? 0)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null
  return [major, minor, patch]
}

function compareSemver(a: string, b: string): number {
  const ta = parseSemverTuple(a)
  const tb = parseSemverTuple(b)
  if (!ta || !tb) return 0
  for (let i = 0; i < 3; i++) {
    if (ta[i] > tb[i]) return 1
    if (ta[i] < tb[i]) return -1
  }
  return 0
}

let currentUpdateState: AppUpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
}

function emitUpdateState(patch: Partial<AppUpdateState> & { status: AppUpdateStatus }): AppUpdateState {
  currentUpdateState = {
    currentVersion: app.getVersion(),
    ...patch,
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:state', currentUpdateState)
    if (currentUpdateState.status === 'available' || currentUpdateState.status === 'downloading') {
      mainWindow.webContents.send('update-available', { version: currentUpdateState.version })
    } else if (currentUpdateState.status === 'downloaded') {
      mainWindow.webContents.send('update-downloaded', { version: currentUpdateState.version })
    }
  }
  return currentUpdateState
}

async function checkGitHubReleasesFallback(originalErrorMsg: string): Promise<AppUpdateState> {
  writeUpdaterLog('INFO', `Consultando fallback GitHub Releases API: ${GITHUB_RELEASES_API}`)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)

  try {
    const response = await fetch(GITHUB_RELEASES_API, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Discordia-Desktop/${app.getVersion()}`,
      },
      signal: controller.signal,
    })

    if (!response.ok) {
      writeUpdaterLog('WARN', `GitHub Releases API retornou HTTP ${response.status}`)
      return emitUpdateState({
        status: 'error',
        message: originalErrorMsg || `Falha ao verificar atualizações (HTTP ${response.status}).`,
      })
    }

    const release = (await response.json()) as {
      tag_name?: string
      draft?: boolean
      prerelease?: boolean
      assets?: Array<{ name?: string; browser_download_url?: string }>
    }

    const latestTag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
    const latestVersion = latestTag.replace(/^v/i, '')
    const currentVersion = app.getVersion()

    writeUpdaterLog('INFO', `GitHub Releases API respondeu tag=${latestTag} (atual=${currentVersion})`)

    if (latestVersion && !release.draft && !release.prerelease && compareSemver(latestVersion, currentVersion) > 0) {
      const assets = Array.isArray(release.assets) ? release.assets : []
      const preferredExe =
        assets.find((a) => typeof a.name === 'string' && a.name.toLowerCase() === 'discordia-setup.exe') ??
        assets.find((a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.exe'))
      const downloadUrl =
        preferredExe?.browser_download_url && isAllowedExternalDownloadUrl(preferredExe.browser_download_url)
          ? preferredExe.browser_download_url
          : FALLBACK_INSTALLER_URL

      writeUpdaterLog('INFO', `Nova versão v${latestVersion} detectada via fallback! URL manual: ${downloadUrl}`)
      return emitUpdateState({
        status: 'error',
        version: latestVersion,
        message: `Nova versão v${latestVersion} disponível (o instalador automático falhou: ${originalErrorMsg}).`,
        manualDownloadUrl: downloadUrl,
      })
    }

    // Se já está na versão mais recente ou acima da última release publicada, não assusta o usuário
    writeUpdaterLog('INFO', `Versão local v${currentVersion} já está atualizada em relação à release ${latestTag || 'nenhuma'}.`)
    return emitUpdateState({
      status: 'up-to-date',
      version: currentVersion,
      message: `Você já está na versão mais recente (v${currentVersion}).`,
    })
  } catch (fallbackErr) {
    writeUpdaterLog('ERROR', 'Falha ao consultar fallback GitHub Releases API', fallbackErr)
    return emitUpdateState({
      status: 'error',
      message: originalErrorMsg || 'Não foi possível verificar atualizações no GitHub.',
    })
  } finally {
    clearTimeout(timeout)
  }
}

let updaterInitialized = false
let checkInFlight = false

function setupAutoUpdater(): void {
  if (updaterInitialized) return
  updaterInitialized = true

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false

  // Trata builds Windows sem certificado Authenticode evitando falha na verificação pós-download
  ;(autoUpdater as unknown as {
    verifyUpdateCodeSignature?: (publisherNames: string[], unescapedTempUpdateFile: string) => Promise<string | null>
  }).verifyUpdateCodeSignature = async () => null

  autoUpdater.logger = {
    info: (msg: unknown) => writeUpdaterLog('INFO', String(msg)),
    warn: (msg: unknown) => writeUpdaterLog('WARN', String(msg)),
    error: (msg: unknown) => writeUpdaterLog('ERROR', String(msg)),
    debug: (msg: unknown) => writeUpdaterLog('DEBUG', String(msg)),
  }

  writeUpdaterLog(
    'INFO',
    `AutoUpdater configurado (isPackaged=${app.isPackaged}, provider=github:${GITHUB_OWNER}/${GITHUB_REPO}, log=${getUpdaterLogPath()})`,
  )

  autoUpdater.on('checking-for-update', () => {
    writeUpdaterLog('INFO', `Verificando atualizações em https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`)
    emitUpdateState({ status: 'checking', message: 'Verificando atualizações...' })
  })

  autoUpdater.on('update-available', (info) => {
    writeUpdaterLog('INFO', `Nova atualização disponível: v${info.version}`, info)
    emitUpdateState({
      status: 'available',
      version: info.version,
      percent: 0,
      message: `Nova versão v${info.version} encontrada. Iniciando download...`,
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)))
    emitUpdateState({
      status: 'downloading',
      version: currentUpdateState.version,
      percent: pct,
      message: `Baixando atualização${currentUpdateState.version ? ` v${currentUpdateState.version}` : ''} (${pct}%)...`,
    })
  })

  autoUpdater.on('update-not-available', (info) => {
    checkInFlight = false
    writeUpdaterLog('INFO', `Nenhuma atualização pendente (remota=${info?.version ?? 'atual'})`)
    emitUpdateState({
      status: 'up-to-date',
      version: app.getVersion(),
      message: `Você já está na versão mais recente (v${app.getVersion()}).`,
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    checkInFlight = false
    writeUpdaterLog('INFO', `Atualização v${info.version} baixada e pronta para instalar!`, info)
    emitUpdateState({
      status: 'downloaded',
      version: info.version,
      percent: 100,
      message: `Atualização v${info.version} pronta para instalar.`,
    })
  })

  autoUpdater.on('error', (err) => {
    checkInFlight = false
    const summary = (err?.message || String(err)).split('\n')[0].slice(0, 180)
    writeUpdaterLog('ERROR', `Erro reportado pelo electron-updater: ${summary}`, err)
    void checkGitHubReleasesFallback(summary)
  })
}

async function triggerUpdateCheck(manual = false): Promise<AppUpdateState> {
  setupAutoUpdater()

  if (!app.isPackaged) {
    writeUpdaterLog('INFO', `Ignorando autoUpdater nativo em modo desenvolvimento (manual=${manual}).`)
    if (manual) {
      emitUpdateState({ status: 'checking', message: 'Verificando versão no GitHub Releases...' })
      return await checkGitHubReleasesFallback('Modo de desenvolvimento local')
    }
    return currentUpdateState
  }

  if (checkInFlight) {
    return currentUpdateState
  }
  if (currentUpdateState.status === 'downloaded') {
    return currentUpdateState
  }

  checkInFlight = true
  try {
    emitUpdateState({ status: 'checking', message: 'Verificando atualizações...' })
    await autoUpdater.checkForUpdates()
    checkInFlight = false
    return currentUpdateState
  } catch (err) {
    checkInFlight = false
    const summary = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 180)
    writeUpdaterLog('ERROR', `Exceção em autoUpdater.checkForUpdates(): ${summary}`, err)
    return await checkGitHubReleasesFallback(summary)
  }
}

function prepareAndInstallUpdate(): void {
  if (!app.isPackaged) return
  isQuittingForUpdate = true
  writeUpdaterLog('INFO', 'Encerrando DiscordiaHost.exe, WebSockets locais e atalhos antes de quitAndInstall(false, true)...')
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* ignore */
  }
  // CRÍTICO: Encerra o DiscordiaHost.exe e libera qualquer arquivo bloqueado na pasta resources/
  gamepadHost.stop(true)
  setTimeout(() => {
    try {
      autoUpdater.quitAndInstall(false, true)
    } catch (err) {
      writeUpdaterLog('ERROR', 'Falha ao executar autoUpdater.quitAndInstall(false, true)', err)
    }
  }, 250)
}

function getAppIcon(): string {
  const candidates = [
    path.join(__dirname, '../public/icon.ico'),
    path.join(__dirname, '../dist/icon.ico'),
    path.join(app.getAppPath(), 'public/icon.ico'),
    path.join(app.getAppPath(), 'dist/icon.ico'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return path.join(__dirname, '../public/icon.ico')
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    title: 'Discordia',
    icon: getAppIcon(),
    width: 1360,
    height: 840,
    minWidth: 940,
    minHeight: 620,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#1e1f22',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  })

  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen', 'window'] })
      .then((sources) => {
        const targetId = selectedDesktopSourceId
        selectedDesktopSourceId = null
        const chosen = targetId ? sources.find((s) => s.id === targetId) : sources[0]
        if (chosen) {
          callback({ video: chosen, audio: 'loopback' })
        } else {
          callback({})
        }
      })
      .catch(() => callback({}))
  })

  const devServerUrl = process.env.VITE_DEV_SERVER_URL
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  // Dispara verificação automática de atualização poucos segundos após a UI terminar de carregar
  mainWindow.webContents.once('did-finish-load', () => {
    if (app.isPackaged) {
      setTimeout(() => {
        if (!isQuittingForUpdate) {
          void triggerUpdateCheck(false)
        }
      }, 2800)
    }
  })

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl)) {
      event.preventDefault()
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(parsed.href)
      }
    } catch {
      /* URL inválida bloqueada */
    }
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ─── IPC Janela (Minimize / Maximize / Close) ─────────────────────────────────
ipcMain.on('window:minimize', (event) => {
  if (!isFromMainWindow(event)) return
  mainWindow?.minimize()
})

ipcMain.on('window:maximize', (event) => {
  if (!isFromMainWindow(event) || !mainWindow) return
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow.maximize()
  }
})

ipcMain.on('window:close', (event) => {
  if (!isFromMainWindow(event)) return
  mainWindow?.close()
})

// ─── IPC Remote Play & Companion ──────────────────────────────────────────────
ipcMain.handle('companion:get-token', (event) => {
  if (!isFromMainWindow(event)) return ''
  return gamepadHost.getSessionToken()
})

ipcMain.handle('companion:ensure-host', (event) => {
  if (!isFromMainWindow(event)) return false
  return gamepadHost.ensureRunning()
})

ipcMain.on('gamepad:state', (event, payload: unknown) => {
  if (!isFromMainWindow(event)) return
  if (
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    (payload as { type?: unknown }).type === 'driver:install'
  ) {
    gamepadHost.handlePacket({ type: 'driver:install' })
    return
  }
  const clean = sanitizeIpcGamepadState(payload)
  if (clean) {
    gamepadHost.handlePacket(clean)
  }
})

ipcMain.on('gamepad:connect', (event, slot: unknown) => {
  if (!isFromMainWindow(event)) return
  const validSlot = parseValidSlot(slot)
  if (validSlot !== null) {
    gamepadHost.handlePacket({ type: 'gamepad:connect', slot: validSlot })
  }
})

ipcMain.on('gamepad:disconnect', (event, slot: unknown) => {
  if (!isFromMainWindow(event)) return
  const validSlot = parseValidSlot(slot)
  if (validSlot !== null) {
    gamepadHost.handlePacket({ type: 'gamepad:disconnect', slot: validSlot })
  }
})

ipcMain.on('gamepad:release', (event, slot?: unknown) => {
  if (!isFromMainWindow(event)) return
  if (slot === undefined || slot === null) {
    gamepadHost.handlePacket({ type: 'gamepad:release' })
    return
  }
  const validSlot = parseValidSlot(slot)
  if (validSlot !== null) {
    gamepadHost.handlePacket({ type: 'gamepad:release', slot: validSlot })
  }
})

// ─── Captura de Janelas e Telas (Desktop Capturer) ───────────────────────────
ipcMain.handle('get-desktop-sources', async (event) => {
  if (!isFromMainWindow(event)) return []
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    })
    return sources.map((s) => ({
      id: s.id,
      name: s.name,
      thumbnail: s.thumbnail.toDataURL(),
      appIcon: s.appIcon ? s.appIcon.toDataURL() : null,
      isScreen: s.id.startsWith('screen:'),
    }))
  } catch (err) {
    console.warn('[desktopCapturer] Erro ao buscar fontes de captura:', err)
    return []
  }
})

ipcMain.handle('select-desktop-source', (event, sourceId: unknown) => {
  if (!isFromMainWindow(event)) return false
  if (sourceId === null) {
    selectedDesktopSourceId = null
    return true
  }
  if (typeof sourceId !== 'string' || !DESKTOP_SOURCE_ID_RE.test(sourceId)) {
    return false
  }
  selectedDesktopSourceId = sourceId
  return true
})

// ─── Global Shortcuts (Mute / Deafen) ────────────────────────────────────────
ipcMain.on('register-global-shortcuts', (event, rawShortcuts: unknown) => {
  if (!isFromMainWindow(event)) return
  globalShortcut.unregisterAll()
  if (!rawShortcuts || typeof rawShortcuts !== 'object' || Array.isArray(rawShortcuts)) return

  const shortcuts = rawShortcuts as Record<string, unknown>
  const toggleMute = parseValidAccelerator(shortcuts.toggleMute)
  const toggleDeafen = parseValidAccelerator(shortcuts.toggleDeafen)

  if (toggleMute) {
    try {
      globalShortcut.register(toggleMute, () => {
        mainWindow?.webContents.send('shortcut-triggered', 'toggle-mute')
      })
    } catch (err) {
      console.warn('[globalShortcut] Erro ao registrar mute:', toggleMute, err)
    }
  }

  if (toggleDeafen && toggleDeafen !== toggleMute) {
    try {
      globalShortcut.register(toggleDeafen, () => {
        mainWindow?.webContents.send('shortcut-triggered', 'toggle-deafen')
      })
    } catch (err) {
      console.warn('[globalShortcut] Erro ao registrar deafen:', toggleDeafen, err)
    }
  }
})

// ─── IPC Auto-Update e Versão ─────────────────────────────────────────────────
ipcMain.handle('app:get-version', (event) => {
  if (!isFromMainWindow(event)) return ''
  return app.getVersion()
})

ipcMain.handle('update:get-state', (event) => {
  if (!isFromMainWindow(event)) {
    return { status: 'idle', currentVersion: app.getVersion() } satisfies AppUpdateState
  }
  return currentUpdateState
})

ipcMain.handle('update:check', async (event) => {
  if (!isFromMainWindow(event)) {
    return { status: 'idle', currentVersion: app.getVersion() } satisfies AppUpdateState
  }
  return await triggerUpdateCheck(true)
})

ipcMain.on('update:install', (event) => {
  if (!isFromMainWindow(event)) return
  prepareAndInstallUpdate()
})

ipcMain.on('update:restart-and-install', (event) => {
  if (!isFromMainWindow(event)) return
  prepareAndInstallUpdate()
})

ipcMain.handle('app:open-external', async (event, url: unknown) => {
  if (!isFromMainWindow(event)) return false
  if (!isAllowedExternalDownloadUrl(url)) return false
  await shell.openExternal(url)
  return true
})

// Desativa congelamento e throttling em segundo plano no Chromium
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '100')
app.commandLine.appendSwitch('enable-features', 'WebRtcHideLocalIpsWithMdns,MediaSession')

app.whenReady().then(() => {
  // Tratamento completo de permissões de mídia (somente para a origem local do app)
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (!isAllowedAppUrl(webContents.getURL())) return callback(false)
    const perm = permission as string
    if (
      perm === 'media' ||
      perm === 'videoCapture' ||
      perm === 'audioCapture' ||
      perm === 'display-capture' ||
      perm === 'fullscreen' ||
      perm === 'notifications'
    ) {
      return callback(true)
    }
    callback(false)
  })

  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const checkUrl = requestingOrigin || webContents?.getURL() || ''
    if (checkUrl && !isAllowedAppUrl(checkUrl)) return false
    const perm = permission as string
    if (
      perm === 'media' ||
      perm === 'videoCapture' ||
      perm === 'audioCapture' ||
      perm === 'display-capture' ||
      perm === 'fullscreen' ||
      perm === 'notifications'
    ) {
      return true
    }
    return false
  })

  setupAutoUpdater()
  gamepadHost.start()
  createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow()
    }
  })
})

app.on('before-quit', () => {
  globalShortcut.unregisterAll()
  gamepadHost.stop(true)
})

app.on('window-all-closed', () => {
  globalShortcut.unregisterAll()
  gamepadHost.stop(true)
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  gamepadHost.stop(true)
})
