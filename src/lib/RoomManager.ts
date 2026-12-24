import Peer from 'peerjs'
import type { DataConnection, MediaConnection } from 'peerjs'
import { LocalSpeakingDetector, RemoteSpeakingDetector, closeAudioContext, createSilentStream } from './audio'
import { ChatService } from './ChatService'
import { randomId } from './fileUtils'
import { getIceServers } from './iceConfig'
import { getPresence } from './presence'
import type { PresenceRoomMember } from './presence'
import {
  BOT_PEER_ID,
  applyTrioAction,
  chooseBotTrioAction,
  createInitialTrioState,
  resolveTrioTurnAfterDelay,
} from './trioEngine'
import {
  APP_PREFIX,
  MAX_PEERS,
  clamp,
  generateSessionPeerId,
  getOrCreateSessionId,
  safeLocalGet,
  safeLocalSet,
  sanitizeName,
  slotPeerId,
  slugifyRoom,
} from './utils'
import {
  sanitizeGamepadPayload,
  sanitizeGolfHole,
  sanitizeGolfReset,
  sanitizeGolfStroke,
  sanitizeUsername,
  stripHtmlAndControl,
} from '../utils/sanitize'
import { playSoundboardSfx, playUiSfx } from '../hooks/useAudioSystem'
import type {
  AppActivityId,
  ChatSnapshot,
  GamepadStatePayload,
  GolfHoleEvent,
  GolfResetEvent,
  GolfStrokeEvent,
  LocalState,
  MediaKind,
  PeerMessage,
  RemoteParticipant,
  RemotePlayGrant,
  RemotePlayState,
  RoomSnapshot,
  RoomStatus,
  RpsChoice,
  RpsDuelState,
  ScreenSharePreset,
  ToastKind,
  TrioAction,
  TrioGameState,
  WheelState,
} from '../types'

/**
 * ARQUITETURA
 * ───────────
 * • Descoberta híbrida (Firebase Presence + Assentos Determinísticos PeerJS):
 *   cada sala tem MAX_PEERS "assentos" (`discordia-v1-<sala>-<0..5>`).
 * • Malha completa (Full Mesh):
 *   - Os veteranos que já estão na sala detectam a entrada do novato e iniciam
 *     `peer.connect` (DataChannel) e `peer.call` (voz/tela) em direção ao novato.
 *   - O novato atende automaticamente `peer.on('call')` com seu stream atual
 *     (microfone ou stream silencioso se estiver sem microfone) e `peer.on('connection')`.
 * • DataConnection DEDICADO a arquivos (metadata.channel = 'files'), aberto sob demanda
 *   pelo remetente — ver ChatService (chunking 16 KB + backpressure).
 */

/** Rótulo do DataConnection dedicado à transferência de arquivos. */
const FILES_CHANNEL = 'files'
/** Rótulo do RTCDataChannel dedicado ao Remote Play (UDP-like, sem retransmissão). */
const REMOTE_GAMEPAD_CHANNEL = 'remote-gamepad'
/** Endpoint do Discordia Host Companion local no PC do Host. */
const COMPANION_WS_URL = 'ws://127.0.0.1:8765'

interface PeerLink {
  id: string
  data: DataConnection | null
  gamepadChannel: RTCDataChannel | null
  micOut: MediaConnection | null
  screenOut: MediaConnection | null
  cameraOut: MediaConnection | null
  micIn: MediaConnection | null
  screenIn: MediaConnection | null
  cameraIn: MediaConnection | null
  detector: RemoteSpeakingDetector | null
  teardownTimer: number | null
  helloTimer: number | null
  retryTimer: number | null
  iceDisconnectTimer: number | null
  discoveredAt: number
  visible: boolean
  greeted: boolean
  info: RemoteParticipant
}

interface PeerErrorLike {
  type: string
  message: string
}

export interface RoomManagerCallbacks {
  onChange: (snapshot: RoomSnapshot) => void
  onToast: (kind: ToastKind, message: string) => void
  onDiagnosticError?: (reason: string) => void
  onChat: (snapshot: ChatSnapshot) => void
  onKicked?: () => void
  onRpsChange: (duel: RpsDuelState | null) => void
  onTrioChange: (state: TrioGameState | null) => void
  onActiveAppChange: (appId: AppActivityId) => void
  onWheelChange: (state: WheelState) => void
  onGolfStroke: (stroke: GolfStrokeEvent | null) => void
  onGolfReset: (reset: GolfResetEvent | null) => void
  onGolfHole: (hole: GolfHoleEvent | null) => void
  onRemotePlayChange: (state: RemotePlayState) => void
}

const DISCOVERY_INTERVAL_MS = 3000
const CONNECT_TIMEOUT_MS = 7000
const CLAIM_TIMEOUT_MS = 12000
const DATA_TEARDOWN_GRACE_MS = 3000
const ORPHAN_LINK_TIMEOUT_MS = 20000
const JOIN_QUIET_PERIOD_MS = 3500
const EMPTY_SLOT_COOLDOWN_MS = 4500
const PEER_RECONNECT_DELAY_MS = 3000
const MIC_ACQUIRE_TIMEOUT_MS = 6000

function isPeerError(err: unknown): err is PeerErrorLike {
  return typeof err === 'object' && err !== null && 'type' in err && typeof (err as PeerErrorLike).type === 'string'
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (isPeerError(err)) return `${err.type}: ${err.message}`
  return String(err)
}

export class RoomManager {
  private readonly cb: RoomManagerCallbacks
  private peer: Peer | null = null
  private readonly links = new Map<string, PeerLink>()
  private readonly pending = new Map<string, DataConnection>()
  private readonly emptySlotCooldowns = new Map<string, number>()
  private reconnectAttempts = 0
  private reconnectTimer: number | null = null
  private micStream: MediaStream | null = null
  private screenStream: MediaStream | null = null
  private cameraStream: MediaStream | null = null
  private readonly voiceStreams: Record<string, MediaStream> = {}
  private readonly screenStreams: Record<string, MediaStream> = {}
  private readonly cameraStreams: Record<string, MediaStream> = {}
  private localDetector: LocalSpeakingDetector | null = null
  private discoveryTimer: number | null = null
  private statsTimer: number | null = null
  private presenceUnsub: (() => void) | null = null
  private destroyed = false
  private joinedAt = 0
  private lastSignalWarnAt = 0
  private room = ''
  private status: RoomStatus = 'idle'
  private rpsDuel: RpsDuelState | null = null
  private rpsRevealTimer: number | null = null
  private trioState: TrioGameState | null = null
  private trioResolveTimer: number | null = null
  private trioBotTimer: number | null = null
  private activeApp: AppActivityId = null
  private wheelState: WheelState = {
    options: ['Pizza 🍕', 'Hambúrguer 🍔', 'Sushi 🍣', 'Tacos 🌮'],
    lastSpin: null,
  }
  private spinSeq = 0
  private golfSeq = 0
  private remoteControllers: Record<string, number> = {}
  private remotePlayGrant: RemotePlayGrant | null = null
  private companionWs: WebSocket | null = null
  private companionConnected = false
  private driverReady = false
  private installingDriver = false
  private companionError: string | null = null
  private packetsReceived = 0
  private lastPacketAt = 0
  private remotePlayEmitTimer: number | null = null
  private companionPendingQueue: string[] = []
  private companionRetryTimer: number | null = null
  private ownerId: string | null = null
  private ownerUnsub: (() => void) | null = null
  private hasSeenSelfInPresence = false
  private kickedOut = false
  private readonly activePresencePeerIds = new Set<string>()
  private readonly sentCustomSfxByPeer = new Map<string, Set<string>>()
  private local: LocalState = {
    peerId: '',
    name: '',
    slot: -1,
    muted: false,
    isMuted: false,
    deafened: false,
    micAvailable: false,
    hasMicrophone: false,
    listenerMode: false,
    speaking: false,
    cameraEnabled: false,
    cameraStream: null,
    screenStream: null,
    screenHasAudio: false,
    screenPreset: 'quality',
  }
  private screenPreset: ScreenSharePreset = 'quality'

  constructor(callbacks: RoomManagerCallbacks) {
    this.cb = callbacks
    this.chat = new ChatService(
      {
        localId: () => this.local.peerId,
        localName: () => this.local.name,
        peers: () =>
          [...this.links.values()]
            .filter((l) => l.data?.open)
            .map((l) => ({ id: l.id, name: l.info.name, data: l.data as DataConnection })),
        peerName: (id) => this.links.get(id)?.info.name ?? 'Anônimo',
        sendControl: (conn, msg) => this.send(conn, msg),
        openFileChannel: (peerId) => this.openFileChannel(peerId),
      },
      { onChange: callbacks.onChat, onToast: callbacks.onToast },
    )
  }

  /** Chat de texto + arquivos P2P (DataChannel). */
  readonly chat: ChatService

  // ════════════════════════════════════════════════════════════════════
  //  API pública
  // ════════════════════════════════════════════════════════════════════

  async join(name: string, rawRoom: string): Promise<boolean> {
    const room = slugifyRoom(rawRoom)
    if (!room) {
      const msg = `Nome de sala inválido ("${String(rawRoom).slice(0, 32)}"). Use letras e números.`
      this.toast('error', msg)
      this.reportDiagnostic(msg)
      return false
    }

    const hasWebRTC =
      typeof window !== 'undefined' &&
      (typeof window.RTCPeerConnection !== 'undefined' ||
        typeof (window as unknown as { webkitRTCPeerConnection?: unknown }).webkitRTCPeerConnection !== 'undefined')
    if (!hasWebRTC) {
      const proto = typeof window !== 'undefined' ? window.location?.protocol : ''
      const msg = `Este navegador/TV não expôs WebRTC (RTCPeerConnection indefinido · protocolo ${proto || 'desconhecido'}). Acesse via HTTPS.`
      this.toast('error', msg)
      this.reportDiagnostic(msg)
      return false
    }

    this.room = room
    this.local.name = sanitizeName(name)
    this.status = 'connecting'
    this.emit()

    // 1) Desacopla completamente a captura de microfone da entrada na sala (Modo Ouvinte / Smart TV):
    //    Se navigator.mediaDevices?.getUserMedia não existir ou falhar (NotFoundError / NotAllowedError),
    //    entra normalmente em Modo Ouvinte (isMuted: true, hasMicrophone: false) sem bloquear a conexão.
    try {
      await this.acquireMicrophone(true)
    } catch (err) {
      console.warn('[WebRTC] Falha inesperada ao capturar microfone na entrada, ativando Modo Ouvinte:', err)
      this.useSilentMicrophone()
      this.toast('info', 'Modo Ouvinte ativado (sem microfone detectado).')
    }
    if (this.destroyed) return false

    // 2) Reivindica um peerId determinístico e único por aba via sessionStorage (sem colisão de slots)
    let lastError: unknown = null
    const baseSessionId = getOrCreateSessionId(room)

    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.destroyed) return false
      const sessionId =
        attempt === 0
          ? baseSessionId
          : `${baseSessionId}-${attempt}-${Math.random().toString(36).slice(2, 6)}`
      const targetPeerId = generateSessionPeerId(room, sessionId)
      try {
        const peer = await this.claimSlot(targetPeerId)
        if (this.destroyed) {
          peer.destroy()
          return false
        }
        this.peer = peer
        this.local.slot = 0
        this.local.peerId = peer.id
        break
      } catch (err) {
        lastError = err
        if (isPeerError(err) && err.type === 'unavailable-id') {
          continue
        }
        break
      }
    }

    if (!this.peer || !this.local.peerId) {
      const detail = lastError ? describeError(lastError) : 'sem resposta do servidor PeerJS'
      const msg = `Não foi possível entrar na sala "${room}" (${detail}).`
      this.toast('error', msg)
      this.reportDiagnostic(msg)
      this.releaseLocalMedia()
      this.status = 'error'
      this.emit()
      return false
    }

    // 3) Somente APÓS peer.on('open') ter disparado:
    //    vincula listeners, publica presença no Firebase e inicia descoberta Full Mesh
    this.bindPeerEvents(this.peer)
    this.status = 'connected'
    this.joinedAt = Date.now()
    playUiSfx('join')
    window.addEventListener('pagehide', this.handleUnload)
    window.addEventListener('beforeunload', this.handleUnload)

    const presence = getPresence()
    // Publica presença ANTES de iniciar conexões P2P para que os pares remotos
    // validem nosso peerId no Firebase imediatamente ao receberem call/connection.
    try {
      await presence.heartbeat(
        this.room,
        this.room,
        { id: this.local.peerId, name: this.local.name, joinedAt: this.joinedAt, hasCamera: Boolean(this.cameraStream) },
        1,
      )
      this.hasSeenSelfInPresence = true
    } catch (err) {
      console.warn('[WebRTC] Falha ao registrar presença inicial:', err)
    }
    if (this.destroyed) return false

    // Identifica ou reivindica o dono/criador da sala (`ownerId`) no Firebase (isolado contra falhas de rede)
    try {
      this.ownerId = await presence.claimRoomOwner(this.room, this.local.peerId)
      if (this.destroyed) return false
      this.ownerUnsub = presence.watchRoomOwner(this.room, (nextOwnerId) => {
        if (this.destroyed) return
        if (this.ownerId !== nextOwnerId) {
          this.ownerId = nextOwnerId
          this.emit()
        }
      })
    } catch (err) {
      console.warn('[WebRTC] Falha ao sincronizar ownerId da sala:', err)
    }
    if (this.destroyed) return false

    // Escuta em tempo real `discordia_rooms/${roomId}/members` via Firebase onValue
    try {
      this.presenceUnsub = presence.watchRoomMembers(this.room, (members) => {
        this.handlePresenceMembersChanged(members)
      })
    } catch (err) {
      console.warn('[WebRTC] Falha ao iniciar listener de membros da sala:', err)
    }
    void this.syncPresenceAndDiscover()
    this.discoveryTimer = window.setInterval(() => void this.syncPresenceAndDiscover(), DISCOVERY_INTERVAL_MS)
    this.statsTimer = window.setInterval(() => void this.collectPeerStats(), 1500)
    this.emit()
    return true
  }

  async switchMicrophone(deviceId: string): Promise<boolean> {
    if (this.destroyed) return false
    safeLocalSet('discordia:selected-microphone', deviceId)
    const ok = await this.acquireMicrophone(false, deviceId)
    this.emit()
    return ok
  }

  async switchCamera(deviceId: string): Promise<void> {
    if (this.destroyed) return
    safeLocalSet('discordia:selected-camera', deviceId)
    if (this.cameraStream) {
      this.stopCamera(true)
      await this.startCamera(deviceId)
    }
  }

  toggleMute(): void {
    if (this.destroyed) return
    if (!this.local.micAvailable) {
      void this.acquireMicrophone(false).then(() => this.emit())
      return
    }
    const track = this.micStream?.getAudioTracks()[0]
    if (!track) return
    track.enabled = !track.enabled
    this.local.muted = !track.enabled
    this.local.isMuted = this.local.muted
    if (this.local.muted) this.local.speaking = false
    // Se estava ensurdecido e desmutou o microfone, desfaz o ensurdecer
    if (!this.local.muted && this.local.deafened) {
      this.local.deafened = false
    }
    playUiSfx(this.local.muted ? 'mute' : 'unmute')
    this.broadcastState()
    this.emit()
  }

  toggleDeafen(): void {
    if (this.destroyed) return
    const nextDeafen = !this.local.deafened
    this.local.deafened = nextDeafen

    if (nextDeafen) {
      // Ao ensurdecer: muta também o microfone local
      const track = this.micStream?.getAudioTracks()[0]
      if (track && track.enabled) {
        track.enabled = false
      }
      this.local.muted = true
      this.local.isMuted = true
      this.local.speaking = false
      playUiSfx('mute')
    } else {
      // Ao desensurdecer: desmuta o microfone apenas se houver microfone real disponível
      if (this.local.micAvailable) {
        const track = this.micStream?.getAudioTracks()[0]
        if (track) {
          track.enabled = true
          this.local.muted = false
          this.local.isMuted = false
        }
      }
      playUiSfx('unmute')
    }

    this.broadcastState()
    this.emit()
  }

  setScreenPreset(preset: ScreenSharePreset): void {
    this.screenPreset = preset
    this.local.screenPreset = preset

    if (this.screenStream) {
      const videoTrack = this.screenStream.getVideoTracks()[0]
      if (videoTrack) {
        try {
          videoTrack.contentHint = preset === 'game' ? 'motion' : 'detail'
        } catch {
          /* ignore */
        }
      }

      this.toast(
        'info',
        preset === 'game'
          ? '⚡ Modo Jogo ativado (720p 60 FPS • Latência Zero)'
          : '🎬 Alta Qualidade ativada (1080p 60 FPS)',
      )
    }

    this.emit()
  }

  async startScreenShare(preferredPreset?: ScreenSharePreset): Promise<void> {
    if (this.destroyed || this.screenStream) return
    const md = typeof navigator !== 'undefined' ? navigator?.mediaDevices : undefined
    if (!md?.getDisplayMedia) {
      this.toast(
        'error',
        'Seu navegador não suporta compartilhamento de tela (getDisplayMedia). Use Chrome, Edge ou Firefox no desktop.',
      )
      return
    }

    const isRemotePlayHost = this.remotePlayGrant?.hostId === this.local.peerId
    const preset = preferredPreset ?? (isRemotePlayHost ? 'game' : this.screenPreset)
    this.screenPreset = preset
    this.local.screenPreset = preset

    let stream: MediaStream
    try {
      /**
       * PREVENÇÃO DE ECO E BAIXA LATÊNCIA
       */
      const isGame = preset === 'game'
      const options = {
        video: isGame
          ? {
              width: { max: 1280 },
              height: { max: 720 },
              frameRate: { max: 60 },
            }
          : {
              width: { max: 1920 },
              height: { max: 1080 },
              frameRate: { max: 60 },
            },
        audio: {
          suppressLocalAudioPlayback: false,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
        surfaceSwitching: 'include',
        selfBrowserSurface: 'exclude', // Evita loop visual da própria chamada
        systemAudio: 'include',
        preferCurrentTab: false,
      } as DisplayMediaStreamOptions
      stream = await md.getDisplayMedia(options)
    } catch (err) {
      const name = err instanceof DOMException ? err.name : ''
      if (name === 'NotAllowedError' || name === 'AbortError') {
        this.toast('info', 'Compartilhamento de tela cancelado.')
      } else if (name === 'NotReadableError') {
        this.toast('error', 'Não foi possível capturar a tela (fonte em uso ou bloqueada pelo sistema).')
      } else {
        this.toast('error', `Falha ao compartilhar tela: ${describeError(err)}`)
      }
      return
    }

    if (this.destroyed) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }

    const videoTrack = stream.getVideoTracks()[0]
    if (videoTrack) {
      // 'motion' prioriza fluidez e latência mínima; 'detail' preserva nitidez de texto
      videoTrack.contentHint = preset === 'game' ? 'motion' : 'detail'
      videoTrack.addEventListener('ended', () => this.stopScreenShare())
    }

    const hasAudio = stream.getAudioTracks().length > 0
    const surface = (videoTrack?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface
    if (!hasAudio) {
      this.toast(
        'warning',
        'Transmitindo sem áudio. Para incluir som, escolha "Guia do Chrome" e marque "Compartilhar áudio da guia".',
      )
    } else {
      stream.getAudioTracks().forEach((t) => {
        t.contentHint = 'music'
      })
      if (surface === 'monitor' && !this.supportsOwnAudioRestriction()) {
        this.toast(
          'warning',
          'Você está transmitindo o áudio do sistema inteiro: os outros podem ouvir eco das próprias vozes. Para vídeos/músicas, prefira compartilhar uma "Guia do Chrome".',
        )
      }
    }

    this.screenStream = stream
    this.local.screenHasAudio = hasAudio
    for (const link of this.links.values()) {
      this.callPeer(link, 'screen')
    }
    this.broadcastState()
    this.toast(
      'success',
      preset === 'game'
        ? '⚡ Transmitindo em Modo Jogo: 720p 60 FPS e Latência Zero!'
        : '🎬 Transmitindo em Alta Qualidade: 1080p 60 FPS.',
    )
    this.emit()
  }

  stopScreenShare(silent = false): void {
    const stream = this.screenStream
    if (!stream) return
    this.screenStream = null
    this.local.screenHasAudio = false
    stream.getTracks().forEach((t) => t.stop())
    for (const link of this.links.values()) {
      if (link.screenOut) {
        const call = link.screenOut
        link.screenOut = null
        call.close()
      }
    }
    if (!this.destroyed) {
      this.broadcastState()
      if (!silent) this.toast('info', 'Transmissão de tela encerrada.')
      this.emit()
    }
  }

  requestScreenStream(targetPeerId: string): void {
    if (this.destroyed || !this.local.peerId || !targetPeerId || targetPeerId === this.local.peerId) return
    const currentStream = this.screenStreams[targetPeerId]
    const track = currentStream?.getVideoTracks()[0]
    const isLive = track && track.readyState === 'live'

    if (isLive) return

    const link = this.links.get(targetPeerId)
    if (link?.data?.open) {
      this.send(link.data, {
        type: 'screen:request-stream',
        fromPeerId: this.local.peerId,
        toPeerId: targetPeerId,
      })
    } else {
      this.broadcastMsg({
        type: 'screen:request-stream',
        fromPeerId: this.local.peerId,
        toPeerId: targetPeerId,
      })
    }
  }

  // ─── Webcam (Chamada de Vídeo Independente) ────────────────────────────

  toggleCamera(): void {
    if (this.destroyed) return
    if (this.cameraStream) {
      this.stopCamera()
    } else {
      void this.startCamera()
    }
  }

  async startCamera(preferredDeviceId?: string): Promise<void> {
    if (this.destroyed || this.cameraStream) return
    const md = typeof navigator !== 'undefined' ? navigator?.mediaDevices : undefined
    if (!md?.getUserMedia) {
      this.toast('warning', 'Este dispositivo/TV não possui suporte a captura de câmera (getUserMedia).')
      return
    }

    const savedCameraId = preferredDeviceId || safeLocalGet('discordia:selected-camera') || undefined

    let stream: MediaStream
    try {
      // 1ª tentativa: Resolução ideal de 720p ou câmera selecionada
      stream = await md.getUserMedia({
        video: savedCameraId
          ? {
              deviceId: { exact: savedCameraId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            }
          : {
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            },
        audio: false,
      })
    } catch (firstErr: unknown) {
      console.warn('[WebRTC] 1ª tentativa de getUserMedia (câmera) falhou, tentando fallback:', firstErr)
      try {
        // Fallback progressivo: tenta dispositivo selecionado sem constraints de resolução
        if (savedCameraId) {
          stream = await md.getUserMedia({
            video: { deviceId: { exact: savedCameraId } },
            audio: false,
          })
        } else {
          // Fallback absoluto sem constraints
          stream = await md.getUserMedia({ video: true, audio: false })
        }
      } catch (fallbackErr: unknown) {
        // Último fallback absoluto
        try {
          stream = await md.getUserMedia({ video: true })
        } catch (finalErr: unknown) {
          this.handleCameraError(finalErr || fallbackErr || firstErr)
          return
        }
      }
    }

    if (this.destroyed) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }

    const videoTrack = stream.getVideoTracks()[0]
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        if (this.cameraStream === stream) {
          this.stopCamera()
        }
      })
    }

    // Atualiza imediatamente o estado da câmera local para aparecer na tela na mesma hora
    this.cameraStream = stream
    this.local.cameraEnabled = true
    this.local.cameraStream = stream
    this.toast('success', '📹 Câmera ativada.')
    this.emit()

    // Sincroniza presença e inicia chamadas com os peers em try/catch isolado
    try {
      this.updatePresenceHeartbeat()
      for (const link of this.links.values()) {
        try {
          this.callPeer(link, 'camera')
        } catch (callErr) {
          console.warn(`[WebRTC] Falha ao enviar chamada de câmera para ${link.id}:`, callErr)
        }
      }
      this.broadcastState()
    } catch (err) {
      console.warn('[WebRTC] Erro ao sincronizar estado de câmera com peers:', err)
    }
  }

  private handleCameraError(err: unknown): void {
    const errObj = err as { name?: string; message?: string }
    const name = err instanceof DOMException ? err.name : errObj?.name || 'Error'
    const message = errObj?.message || describeError(err)

    console.error(`[WebRTC] Erro ao iniciar câmera (${name}: ${message})`, err)

    if (name === 'NotReadableError' || name === 'TrackStartError') {
      this.toast(
        'error',
        'A câmera está sendo usada por outro aplicativo (ou outra aba/janela aberta). Feche os outros programas que usam a câmera e tente novamente.',
      )
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      this.toast('warning', 'Nenhuma câmera encontrada conectada ao PC.')
    } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      this.toast(
        'warning',
        `Bloqueado pelo navegador ou pelo Windows (${message}). Verifique Configurações do Windows > Privacidade > Câmera.`,
      )
    } else {
      this.toast('error', `Erro ao iniciar câmera (${name}: ${message})`)
    }
  }

  stopCamera(silent = false): void {
    const stream = this.cameraStream
    if (!stream) return
    this.cameraStream = null
    this.local.cameraEnabled = false
    this.local.cameraStream = null

    stream.getTracks().forEach((t) => t.stop())

    for (const link of this.links.values()) {
      if (link.cameraOut) {
        const call = link.cameraOut
        link.cameraOut = null
        try {
          call.close()
        } catch {
          /* ignore */
        }
      }
    }

    if (!this.destroyed) {
      this.updatePresenceHeartbeat()
      if (this.local.peerId) {
        this.broadcastMsg({ type: 'camera:stop', peerId: this.local.peerId })
      }
      this.broadcastState()
      if (!silent) this.toast('info', 'Câmera desligada.')
      this.emit()
    }
  }

  requestCameraStream(targetPeerId: string): void {
    if (this.destroyed || !this.local.peerId || !targetPeerId || targetPeerId === this.local.peerId) return
    const currentStream = this.cameraStreams[targetPeerId]
    const track = currentStream?.getVideoTracks()[0]
    const isLive = track && track.readyState === 'live'
    if (isLive) return

    const link = this.links.get(targetPeerId)
    if (link?.data?.open) {
      this.send(link.data, {
        type: 'camera:request-stream',
        fromPeerId: this.local.peerId,
        toPeerId: targetPeerId,
      })
    } else {
      this.broadcastMsg({
        type: 'camera:request-stream',
        fromPeerId: this.local.peerId,
        toPeerId: targetPeerId,
      })
    }
  }

  private updatePresenceHeartbeat(): void {
    if (this.destroyed || !this.room || !this.local.peerId) return
    const activePeers = [...this.links.values()].filter((l) => l.visible || l.greeted).length + 1
    void getPresence()
      .heartbeat(
        this.room,
        this.room,
        {
          id: this.local.peerId,
          name: this.local.name,
          joinedAt: this.joinedAt,
          hasCamera: Boolean(this.cameraStream),
        },
        activePeers,
      )
      .catch(() => undefined)
  }

  setParticipantVolume(peerId: string, kind: MediaKind, value: number): void {
    const link = this.links.get(peerId)
    if (!link) return
    if (kind === 'mic') link.info.voiceVolume = clamp(value)
    else link.info.screenVolume = clamp(value)
    this.emit()
  }

  sendChat(text: string): boolean {
    if (this.destroyed) return false
    return this.chat.sendText(text)
  }

  sendFiles(files: Iterable<File>): void {
    if (this.destroyed) return
    this.chat.sendFiles(files)
  }

  cancelTransfer(id: string): void {
    this.chat.cancelTransfer(id)
  }

  saveTransfer(id: string): void {
    this.chat.saveTransfer(id)
  }

  // ─── Soundboard P2P ────────────────────────────────────────────────────

  playSfx(sfxId: string, custom?: { name: string; dataUrl: string }): void {
    if (this.destroyed) return
    playSoundboardSfx(sfxId, custom?.dataUrl, custom?.name)

    for (const link of this.links.values()) {
      if (!link.greeted || !link.data?.open) continue
      if (custom) {
        let sentSet = this.sentCustomSfxByPeer.get(link.id)
        if (!sentSet) {
          sentSet = new Set()
          this.sentCustomSfxByPeer.set(link.id, sentSet)
        }
        if (!sentSet.has(sfxId)) {
          sentSet.add(sfxId)
          this.send(link.data, {
            type: 'play-sfx',
            sfxId,
            customName: custom.name,
            dataUrl: custom.dataUrl,
          })
          continue
        }
      }
      this.send(link.data, { type: 'play-sfx', sfxId })
    }
  }

  // ─── Duelo 1v1: Pedra, Papel e Tesoura (Melhor de 3) ───────────────────

  challengeRps(opponentId: string): void {
    if (this.destroyed) return
    const link = this.links.get(opponentId)
    if (!link?.data?.open || !link.greeted) {
      this.toast('warning', 'Não foi possível desafiar este participante agora.')
      return
    }
    this.clearRpsTimer()
    const matchId = randomId()
    this.rpsDuel = {
      matchId,
      status: 'waiting-accept',
      opponentId,
      opponentName: link.info.name,
      round: 1,
      myScore: 0,
      opponentScore: 0,
      myChoice: null,
      opponentChoice: null,
      opponentLockedIn: false,
      roundWinner: null,
      matchWinner: null,
    }
    this.send(link.data, { type: 'rps-challenge', matchId })
    this.cb.onRpsChange({ ...this.rpsDuel })
  }

  acceptRps(): void {
    const duel = this.rpsDuel
    if (!duel || duel.status !== 'incoming-invite') return
    const link = this.links.get(duel.opponentId)
    if (!link?.data?.open) {
      this.closeRps()
      return
    }
    duel.status = 'playing'
    this.send(link.data, { type: 'rps-accept', matchId: duel.matchId })
    this.cb.onRpsChange({ ...duel })
  }

  declineRps(): void {
    const duel = this.rpsDuel
    if (!duel) return
    const link = this.links.get(duel.opponentId)
    if (link?.data?.open) {
      this.send(link.data, { type: 'rps-decline', matchId: duel.matchId })
    }
    this.clearRpsTimer()
    this.rpsDuel = null
    this.cb.onRpsChange(null)
  }

  chooseRps(choice: RpsChoice): void {
    const duel = this.rpsDuel
    if (!duel || duel.status !== 'playing' || duel.myChoice) return
    const link = this.links.get(duel.opponentId)
    if (!link?.data?.open) {
      this.closeRps()
      return
    }
    duel.myChoice = choice
    this.send(link.data, { type: 'rps-move', matchId: duel.matchId, round: duel.round, choice })
    if (duel.opponentChoice) {
      this.resolveRpsRound()
    } else {
      this.cb.onRpsChange({ ...duel })
    }
  }

  rematchRps(): void {
    const duel = this.rpsDuel
    if (!duel) return
    const link = this.links.get(duel.opponentId)
    if (!link?.data?.open) {
      this.closeRps()
      return
    }
    this.clearRpsTimer()
    duel.status = 'playing'
    duel.round = 1
    duel.myScore = 0
    duel.opponentScore = 0
    duel.myChoice = null
    duel.opponentChoice = null
    duel.opponentLockedIn = false
    duel.roundWinner = null
    duel.matchWinner = null
    this.send(link.data, { type: 'rps-rematch', matchId: duel.matchId })
    this.cb.onRpsChange({ ...duel })
  }

  closeRps(): void {
    const duel = this.rpsDuel
    if (!duel) return
    const link = this.links.get(duel.opponentId)
    if (link?.data?.open) {
      this.send(link.data, { type: 'rps-close', matchId: duel.matchId })
    }
    this.clearRpsTimer()
    this.rpsDuel = null
    this.cb.onRpsChange(null)
  }

  // ─── Minigame de Sala: Jogo de Cartas TRIO ─────────────────────────────

  startTrioGame(): void {
    if (this.destroyed || !this.local.peerId) return
    this.clearTrioTimers()
    const roster = [
      { peerId: this.local.peerId, name: this.local.name },
      ...[...this.links.values()]
        .filter((l) => l.greeted && l.data?.open)
        .map((l) => ({ peerId: l.id, name: l.info.name })),
    ]
    const state = createInitialTrioState(this.local.peerId, roster)
    this.trioState = state
    this.broadcastTrioState(state)
    this.cb.onTrioChange(state)
    this.scheduleTrioBotIfNeeded()
  }

  sendTrioAction(action: TrioAction): void {
    if (this.destroyed || !this.trioState) return
    if (action.kind === 'restart') {
      this.startTrioGame()
      return
    }
    if (this.trioState.hostId === this.local.peerId) {
      this.handleHostTrioAction(this.local.peerId, action)
    } else {
      const hostLink = this.links.get(this.trioState.hostId)
      if (hostLink?.data?.open) {
        this.send(hostLink.data, { type: 'game-action', action })
      } else {
        this.toast('warning', 'O anfitrião da mesa desconectou. Inicie uma nova partida.')
      }
    }
  }

  endTrioGame(): void {
    this.clearTrioTimers()
    this.trioState = null
    this.broadcastTrioState(null)
    this.cb.onTrioChange(null)
    if (this.activeApp === 'trio') {
      this.activeApp = null
      this.broadcastMsg({ type: 'app:launch', appId: null })
      this.cb.onActiveAppChange(null)
    }
  }

  // ─── Hub de Atividades P2P (Apps / Roleta 3D / Mini Golf 3D) ───────────

  launchApp(appId: AppActivityId): void {
    if (this.destroyed) return
    this.activeApp = appId
    if (appId === 'trio' && !this.trioState) {
      this.startTrioGame()
    } else if (appId === null && this.trioState) {
      this.clearTrioTimers()
      this.trioState = null
      this.broadcastTrioState(null)
      this.cb.onTrioChange(null)
    }
    this.broadcastMsg({ type: 'app:launch', appId })
    this.cb.onActiveAppChange(appId)
  }

  updateWheelOptions(options: string[]): void {
    if (this.destroyed) return
    this.wheelState = { ...this.wheelState, options }
    this.broadcastMsg({ type: 'wheel:update', options })
    this.cb.onWheelChange(this.wheelState)
  }

  spinWheel(winnerIndex: number, targetAngle: number, options: string[]): void {
    if (this.destroyed) return
    const spinId = ++this.spinSeq
    const startedBy = this.local.name || 'Você'
    this.wheelState = {
      options,
      lastSpin: {
        spinId,
        targetAngle,
        winnerIndex,
        startedBy,
        options,
      },
    }
    this.broadcastMsg({
      type: 'wheel:spin',
      targetAngle,
      winnerIndex,
      startedBy,
      options,
    })
    this.cb.onWheelChange(this.wheelState)
  }

  sendGolfStroke(vx: number, vz: number): void {
    if (this.destroyed || !this.local.peerId) return
    const stroke: GolfStrokeEvent = {
      seq: ++this.golfSeq,
      peerId: this.local.peerId,
      name: this.local.name || 'Você',
      vx,
      vz,
    }
    this.cb.onGolfStroke(stroke)
    this.broadcastMsg({
      type: 'golf:stroke',
      peerId: stroke.peerId,
      name: stroke.name,
      vx,
      vz,
    })
  }

  sendGolfReset(): void {
    if (this.destroyed) return
    const reset: GolfResetEvent = {
      seq: ++this.golfSeq,
      courseIndex: 0,
    }
    this.cb.onGolfReset(reset)
    this.broadcastMsg({
      type: 'golf:reset',
      courseIndex: 0,
    })
  }

  sendGolfHole(seed?: number, holeNumber?: number, par?: number): void {
    if (this.destroyed) return
    const actualSeed = typeof seed === 'number' ? seed : Math.floor(Math.random() * 1000000)
    const hole: GolfHoleEvent = {
      seq: ++this.golfSeq,
      seed: actualSeed,
      holeNumber: holeNumber ?? 1,
      par: par ?? 3,
    }
    this.cb.onGolfHole(hole)
    this.broadcastMsg({
      type: 'golf:hole',
      seed: hole.seed,
      holeNumber: hole.holeNumber,
      par: hole.par,
    })
  }

  // ─── Remote Play / Jogar Junto (Gamepad API -> WebRTC -> ViGEmBus) ──────

  grantRemotePlay(guestId: string | null): void {
    if (this.destroyed || !this.local.peerId) return

    // Se guestId for nulo, revoga o acesso de todos os convidados
    if (!guestId) {
      for (const slot of Object.values(this.remoteControllers)) {
        this.sendCompanionControl({ type: 'gamepad:disconnect', slot })
      }
      this.sendCompanionRelease()
      this.remoteControllers = {}
      this.remotePlayGrant = null
      this.broadcastMsg({
        type: 'gamepad:grant',
        hostId: this.local.peerId,
        hostName: this.local.name || 'Host',
        controllers: {},
        guestId: null,
        guestName: null,
      })
      this.notifyRemotePlay()
      this.toast('info', '🎮 Todos os controles virtuais foram revogados.')
      return
    }

    // Se o convidado já possui um slot, revoga o slot dele (comportamento de toggle)
    if (this.remoteControllers[guestId]) {
      this.revokeRemotePlay(guestId)
      return
    }

    // Atribui automaticamente o menor slot livre (1, 2, 3 ou 4)
    const usedSlots = new Set(Object.values(this.remoteControllers))
    const availableSlot = [1, 2, 3, 4].find((s) => !usedSlots.has(s))

    if (!availableSlot) {
      this.toast('warning', '⚠️ Limite máximo de 4 controles simultâneos atingido!')
      return
    }

    this.remoteControllers[guestId] = availableSlot
    const link = this.links.get(guestId)
    const guestName = link?.info.name ?? `Jogador ${availableSlot}`

    this.remotePlayGrant = {
      hostId: this.local.peerId,
      hostName: this.local.name || 'Host',
      controllers: { ...this.remoteControllers },
      guestId,
      guestName,
    }

    this.connectCompanionBridge()
    this.sendCompanionControl({ type: 'gamepad:connect', slot: availableSlot })

    this.broadcastMsg({
      type: 'gamepad:grant',
      hostId: this.local.peerId,
      hostName: this.local.name || 'Host',
      controllers: { ...this.remoteControllers },
      guestId,
      guestName,
    })

    this.toast('success', `🎮 Controle (Jogador ${availableSlot}) liberado para ${guestName}!`)
    if (this.screenStream && this.screenPreset !== 'game') {
      void this.setScreenPreset('game')
    }
    this.notifyRemotePlay()
  }

  revokeRemotePlay(guestId: string): void {
    if (this.destroyed || !this.local.peerId) return
    const slot = this.remoteControllers[guestId]
    if (!slot) return

    delete this.remoteControllers[guestId]
    this.sendCompanionControl({ type: 'gamepad:disconnect', slot })

    const remainingKeys = Object.keys(this.remoteControllers)
    if (remainingKeys.length === 0) {
      this.sendCompanionRelease()
      this.remotePlayGrant = null
    } else {
      const firstGuestId = remainingKeys[0]
      const firstLink = this.links.get(firstGuestId)
      this.remotePlayGrant = {
        hostId: this.local.peerId,
        hostName: this.local.name || 'Host',
        controllers: { ...this.remoteControllers },
        guestId: firstGuestId,
        guestName: firstLink?.info.name ?? null,
      }
    }

    this.broadcastMsg({
      type: 'gamepad:grant',
      hostId: this.local.peerId,
      hostName: this.local.name || 'Host',
      controllers: { ...this.remoteControllers },
      guestId: this.remotePlayGrant?.guestId ?? null,
      guestName: this.remotePlayGrant?.guestName ?? null,
    })

    const link = this.links.get(guestId)
    const name = link?.info.name ?? `Jogador ${slot}`
    this.toast('info', `🎮 Controle do ${name} (Slot ${slot}) revogado.`)
    this.notifyRemotePlay()
  }

  sendGamepadState(payload: GamepadStatePayload): void {
    if (this.destroyed || !this.remotePlayGrant) return
    const mySlot = this.remotePlayGrant.controllers?.[this.local.peerId]
    if (!mySlot) return
    const hostId = this.remotePlayGrant.hostId
    if (!hostId || hostId === this.local.peerId) return

    const link = this.links.get(hostId)
    if (!link) return

    const fullPayload: GamepadStatePayload = {
      ...payload,
      player: mySlot,
      slot: mySlot,
    }

    // Tenta enviar pelo RTCDataChannel dedicado "remote-gamepad" (ordered: false, maxRetransmits: 0)
    const ch = this.ensureGamepadChannel(link)
    if (ch && ch.readyState === 'open') {
      try {
        ch.send(JSON.stringify(fullPayload))
        return
      } catch {
        /* fallback para o DataConnection principal */
      }
    }

    if (link.data?.open) {
      this.send(link.data, fullPayload)
    }
  }

  connectCompanionBridge(): void {
    if (this.destroyed) return
    if (typeof window !== 'undefined' && window.electron?.isElectron) {
      void window.electron.ensureCompanionHost?.().catch(() => undefined)
    }
    if (
      this.companionWs &&
      (this.companionWs.readyState === WebSocket.OPEN || this.companionWs.readyState === WebSocket.CONNECTING)
    ) {
      return
    }

    if (this.companionRetryTimer !== null) {
      window.clearTimeout(this.companionRetryTimer)
      this.companionRetryTimer = null
    }

    const openSocket = async () => {
      if (this.destroyed) return
      if (
        this.companionWs &&
        (this.companionWs.readyState === WebSocket.OPEN || this.companionWs.readyState === WebSocket.CONNECTING)
      ) {
        return
      }

      let token = ''
      if (typeof window !== 'undefined' && window.electron?.getCompanionToken) {
        try {
          token = (await window.electron.getCompanionToken()) || ''
        } catch {
          token = ''
        }
      }
      if (this.destroyed) return

      let ws: WebSocket
      try {
        ws = new WebSocket(COMPANION_WS_URL)
      } catch (err) {
        this.companionConnected = false
        this.driverReady = false
        this.companionError = `Falha ao abrir WebSocket ${COMPANION_WS_URL}: ${describeError(err)}`
        this.notifyRemotePlay()
        this.scheduleCompanionReconnect()
        return
      }

      this.companionWs = ws

      ws.onopen = () => {
        if (this.destroyed || this.companionWs !== ws) {
          ws.close()
          return
        }
        const wasConnected = this.companionConnected
        this.companionConnected = true
        this.companionError = null
        try {
          if (token) {
            ws.send(JSON.stringify({ type: 'auth', token }))
          }
          ws.send(JSON.stringify({ type: 'gamepad:ping' }))
          while (this.companionPendingQueue.length > 0) {
            const nextMsg = this.companionPendingQueue.shift()
            if (nextMsg) ws.send(nextMsg)
          }
          // Re-sincroniza slots ativos caso o socket tenha reconectado
          for (const slot of Object.values(this.remoteControllers)) {
            ws.send(JSON.stringify({ type: 'gamepad:connect', slot }))
          }
        } catch {
          /* ignore */
        }
        this.notifyRemotePlay()
        if (!wasConnected && !window.electron?.isElectron) {
          this.toast('success', '🟢 Discordia Host conectado em ws://127.0.0.1:8765!')
        }
      }

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as {
            type?: string
            driverReady?: boolean
            installed?: boolean
            error?: string
            message?: string
          }
          if (msg.type === 'companion:status' || msg.type === 'gamepad:pong') {
            if (typeof msg.driverReady === 'boolean') {
              const wasReady = this.driverReady
              this.driverReady = msg.driverReady
              if (msg.driverReady) {
                this.companionError = null
                if (!wasReady && msg.installed) {
                  this.toast('success', '🟢 Driver ViGEmBus instalado e conectado ao barramento!')
                }
              } else if (typeof msg.error === 'string' && msg.error) {
                this.companionError = msg.error
              }
            }
            if (msg.installed) {
              this.installingDriver = false
            }
            this.notifyRemotePlay()
          } else if (msg.type === 'companion:error') {
            const errText = typeof msg.message === 'string' && msg.message ? msg.message : 'Erro no DiscordiaHost.'
            this.companionError = errText
            if (typeof msg.driverReady === 'boolean') {
              this.driverReady = msg.driverReady
            }
            this.installingDriver = false
            this.notifyRemotePlay()
          } else if (msg.type === 'gamepad:ack') {
            if (typeof msg.driverReady === 'boolean') {
              this.driverReady = msg.driverReady
            }
            this.companionError = null
            this.notifyRemotePlay()
          }
        } catch {
          /* ignore */
        }
      }

      ws.onclose = (ev) => {
        if (this.companionWs === ws) {
          this.companionWs = null
          this.companionConnected = false
          this.driverReady = false
          if (ev.code === 1008 && ev.reason) {
            this.companionError = `Conexão recusada pelo DiscordiaHost (${ev.reason}).`
          }
          this.notifyRemotePlay()
          if (
            (typeof window !== 'undefined' && Boolean(window.electron?.isElectron)) ||
            (this.remotePlayGrant?.hostId === this.local.peerId && Object.keys(this.remoteControllers).length > 0)
          ) {
            this.scheduleCompanionReconnect()
          }
        }
      }

      ws.onerror = () => {
        if (this.companionWs === ws) {
          this.companionConnected = false
          this.driverReady = false
          if (!this.companionError) {
            this.companionError = 'Não foi possível conectar a ws://127.0.0.1:8765 (DiscordiaHost inativo).'
          }
          this.notifyRemotePlay()
        }
      }
    }

    void openSocket()
  }

  private scheduleCompanionReconnect(): void {
    if (this.destroyed || this.companionRetryTimer !== null) return
    this.companionRetryTimer = window.setTimeout(() => {
      this.companionRetryTimer = null
      if (this.destroyed) return
      if (
        (typeof window !== 'undefined' && Boolean(window.electron?.isElectron)) ||
        (this.remotePlayGrant?.hostId === this.local.peerId && Object.keys(this.remoteControllers).length > 0)
      ) {
        this.connectCompanionBridge()
      }
    }, 1500)
  }

  private sendCompanionControl(msg: { type: string; slot?: number; [k: string]: unknown }): void {
    const serialized = JSON.stringify(msg)
    if (this.companionWs && this.companionWs.readyState === WebSocket.OPEN) {
      try {
        this.companionWs.send(serialized)
        return
      } catch {
        /* fallback queue */
      }
    }
    if (this.companionPendingQueue.length < 16) {
      this.companionPendingQueue.push(serialized)
    }
    this.connectCompanionBridge()
  }

  private sendCompanionRelease(slot?: number): void {
    const payload = { type: 'gamepad:release', ...(slot ? { slot } : {}) }
    if (this.companionWs && this.companionWs.readyState === WebSocket.OPEN) {
      try {
        this.companionWs.send(JSON.stringify(payload))
      } catch {
        /* ignore */
      }
    }
  }

  private closeCompanionBridge(): void {
    if (this.companionRetryTimer !== null) {
      window.clearTimeout(this.companionRetryTimer)
      this.companionRetryTimer = null
    }
    if (this.remotePlayEmitTimer !== null) {
      window.clearTimeout(this.remotePlayEmitTimer)
      this.remotePlayEmitTimer = null
    }
    this.companionPendingQueue = []
    this.sendCompanionRelease()
    if (this.companionWs) {
      const ws = this.companionWs
      this.companionWs = null
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
    this.companionConnected = false
    this.driverReady = false
  }

  installVigemDriver(): void {
    if (this.destroyed) return
    this.installingDriver = true
    this.companionError = null
    this.notifyRemotePlay()

    if (!this.companionWs || this.companionWs.readyState !== WebSocket.OPEN) {
      this.sendCompanionControl({ type: 'driver:install' })
      this.toast('info', '⚙️ Conectando ao DiscordiaHost e solicitando instalação do driver ViGEmBus...')
      return
    }

    try {
      this.companionWs.send(JSON.stringify({ type: 'driver:install' }))
      this.toast('info', '⚙️ Iniciando instalação do driver ViGEmBus... Confirme o prompt do Windows (UAC).')
    } catch (err) {
      this.installingDriver = false
      this.companionError = `Falha ao solicitar instalação: ${describeError(err)}`
      this.notifyRemotePlay()
    }
  }

  /**
   * Teste ponta a ponta direto em `ws://127.0.0.1:8765`:
   * Envia `gamepad:connect` (Slot 1) + pulso real de 500ms no botão A e aguarda confirmação do ViGEmBus.
   */
  async testCompanionController(): Promise<{ ok: boolean; message: string }> {
    if (typeof window !== 'undefined' && window.electron?.isElectron) {
      await window.electron.ensureCompanionHost?.().catch(() => undefined)
    }

    let token = ''
    if (typeof window !== 'undefined' && window.electron?.getCompanionToken) {
      try {
        token = (await window.electron.getCompanionToken()) || ''
      } catch {
        token = ''
      }
    }

    return new Promise((resolve) => {
      let settled = false
      let ws: WebSocket | null = null
      let pulseTimer: number | null = null

      const finish = (ok: boolean, message: string) => {
        if (settled) return
        settled = true
        window.clearTimeout(timeoutId)
        if (pulseTimer !== null) window.clearTimeout(pulseTimer)
        if (ws) {
          try {
            ws.close()
          } catch {
            /* ignore */
          }
        }
        if (ok) {
          this.companionConnected = true
          this.driverReady = true
          this.companionError = null
        } else {
          this.companionError = message
        }
        this.notifyRemotePlay()
        this.connectCompanionBridge()
        resolve({ ok, message })
      }

      const timeoutId = window.setTimeout(() => {
        finish(false, 'Timeout ao aguardar resposta de ws://127.0.0.1:8765 (verifique se o DiscordiaHost está ativo).')
      }, 4500)

      try {
        ws = new WebSocket(COMPANION_WS_URL)
      } catch (err) {
        finish(false, `Erro ao conectar em ${COMPANION_WS_URL}: ${describeError(err)}`)
        return
      }

      let stage: 'connecting' | 'pressing' | 'releasing' = 'connecting'

      ws.onopen = () => {
        if (!ws || settled) return
        try {
          if (token) {
            ws.send(JSON.stringify({ type: 'auth', token }))
          }
          ws.send(JSON.stringify({ type: 'gamepad:connect', slot: 1, ack: true }))
        } catch (err) {
          finish(false, `Falha ao enviar gamepad:connect: ${describeError(err)}`)
        }
      }

      ws.onmessage = (ev) => {
        if (!ws || settled) return
        try {
          const msg = JSON.parse(ev.data as string) as {
            type?: string
            action?: string
            message?: string
            error?: string
            driverReady?: boolean
          }

          if (msg.type === 'companion:error') {
            finish(false, msg.message || 'Erro retornado pelo DiscordiaHost / ViGEmBus.')
            return
          }

          if (msg.type === 'gamepad:ack' && msg.action === 'gamepad:connect' && stage === 'connecting') {
            stage = 'pressing'
            const pressedButtons = [1, ...Array.from({ length: 16 }, () => 0)]
            ws.send(
              JSON.stringify({
                type: 'gamepad:state',
                slot: 1,
                player: 1,
                buttons: pressedButtons,
                axes: [0, 0, 0, 0],
                triggers: [0, 0],
                ack: true,
              }),
            )
            return
          }

          if (msg.type === 'gamepad:ack' && msg.action === 'gamepad:state' && stage === 'pressing') {
            stage = 'releasing'
            pulseTimer = window.setTimeout(() => {
              if (!ws || settled || ws.readyState !== WebSocket.OPEN) return
              const releasedButtons = Array.from({ length: 17 }, () => 0)
              ws.send(
                JSON.stringify({
                  type: 'gamepad:state',
                  slot: 1,
                  player: 1,
                  buttons: releasedButtons,
                  axes: [0, 0, 0, 0],
                  triggers: [0, 0],
                  ack: true,
                }),
              )
            }, 500)
            return
          }

          if (msg.type === 'gamepad:ack' && msg.action === 'gamepad:state' && stage === 'releasing') {
            finish(true, 'OK — Slot 1 conectado e pulso de 500ms no botão A entregue ao ViGEmBus!')
          }
        } catch {
          /* ignore */
        }
      }

      ws.onerror = () => {
        finish(false, 'Não foi possível conectar ao WebSocket local ws://127.0.0.1:8765.')
      }

      ws.onclose = (ev) => {
        if (!settled) {
          const reason = ev.reason ? ` (${ev.reason})` : ` (código ${ev.code})`
          finish(false, `Conexão encerrada antes de concluir o teste${reason}.`)
        }
      }
    })
  }

  private notifyRemotePlayThrottled(): void {
    if (this.remotePlayEmitTimer !== null || this.destroyed) return
    this.remotePlayEmitTimer = window.setTimeout(() => {
      this.remotePlayEmitTimer = null
      if (!this.destroyed) this.notifyRemotePlay()
    }, 150)
  }

  private notifyRemotePlay(): void {
    this.cb.onRemotePlayChange({
      grant: this.remotePlayGrant
        ? {
            ...this.remotePlayGrant,
            controllers: { ...this.remoteControllers },
          }
        : null,
      companionConnected: this.companionConnected,
      driverReady: this.driverReady,
      installingDriver: this.installingDriver,
      companionError: this.companionError,
      packetsReceived: this.packetsReceived,
      lastPacketAt: this.lastPacketAt,
    })
  }

  /** Expulsa um participante da sala (exclusivo do dono `ownerId`). */
  async kickParticipant(targetPeerId: string): Promise<void> {
    if (this.destroyed || !this.room) return
    if (!this.ownerId || this.ownerId !== this.local.peerId) {
      this.toast('error', 'Apenas o criador da sala pode expulsar participantes.')
      return
    }
    if (!targetPeerId || targetPeerId === this.local.peerId) return

    const link = this.links.get(targetPeerId)
    const targetName = link?.info.name || 'Participante'

    // 1) Envia sinal direto `{ type: 'kick' }` pelo DataChannel antes de encerrar
    if (link?.data?.open) {
      this.send(link.data, { type: 'kick' })
    }

    // 2) Remove imediatamente do nó `members` no Firebase
    this.activePresencePeerIds.delete(targetPeerId)
    try {
      await getPresence().kickMember(this.room, targetPeerId)
    } catch (err) {
      console.warn('[Moderação] Falha ao remover membro expulso no Firebase:', err)
    }

    // 3) Encerra todas as conexões P2P locais com o alvo
    if (link) {
      window.setTimeout(() => {
        if (!this.destroyed) this.removeLink(targetPeerId, true)
      }, 120)
    }
    this.toast('info', `${targetName} foi removido da sala.`)
  }

  private handleKicked(): void {
    if (this.destroyed || this.kickedOut) return
    this.kickedOut = true
    this.leave()
    this.cb.onKicked?.()
  }

  leave(): void {
    if (this.destroyed) return
    this.destroyed = true
    window.removeEventListener('pagehide', this.handleUnload)
    window.removeEventListener('beforeunload', this.handleUnload)
    if (this.presenceUnsub) {
      this.presenceUnsub()
      this.presenceUnsub = null
    }
    if (this.ownerUnsub) {
      this.ownerUnsub()
      this.ownerUnsub = null
    }
    this.hasSeenSelfInPresence = false
    if (this.room && this.local.peerId && !this.kickedOut) {
      const remainingPeers = [...this.links.values()].filter((l) => l.visible || l.greeted).length
      getPresence().leave(this.room, this.local.peerId, remainingPeers === 0)
    }
    if (this.discoveryTimer !== null) {
      window.clearInterval(this.discoveryTimer)
      this.discoveryTimer = null
    }
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearRpsTimer()
    this.clearTrioTimers()
    for (const slot of Object.values(this.remoteControllers)) {
      this.sendCompanionControl({ type: 'gamepad:disconnect', slot })
    }
    this.remoteControllers = {}
    this.closeCompanionBridge()
    this.remotePlayGrant = null
    this.activePresencePeerIds.clear()
    this.sentCustomSfxByPeer.clear()
    playUiSfx('leave')

    for (const link of this.links.values()) {
      if (link.data) this.send(link.data, { type: 'bye' })
    }

    this.stopScreenShare(true)
    this.stopCamera(true)
    this.chat.dispose()

    for (const id of [...this.links.keys()]) {
      this.destroyLink(id)
    }
    for (const conn of this.pending.values()) conn.close()
    this.pending.clear()
    this.emptySlotCooldowns.clear()

    this.releaseLocalMedia()

    if (this.peer) {
      this.peer.destroy()
      this.peer = null
    }
    void closeAudioContext()
    this.status = 'idle'
  }

  // ════════════════════════════════════════════════════════════════════
  //  Mídia local (Desacoplada da Entrada na Sala)
  // ════════════════════════════════════════════════════════════════════

  private async acquireMicrophone(initial: boolean, preferredDeviceId?: string): Promise<boolean> {
    let stream: MediaStream | null = null
    const md = typeof navigator !== 'undefined' ? navigator?.mediaDevices : undefined
    const savedMicId = preferredDeviceId || safeLocalGet('discordia:selected-microphone') || undefined

    // Dispositivos sem API de mídia (ex.: Smart TV Tizen) entram imediatamente em Modo Ouvinte sem atraso
    if (!md?.getUserMedia) {
      this.useSilentMicrophone()
      if (initial) {
        this.toast('info', 'Modo Ouvinte ativado (dispositivo sem microfone).')
      } else {
        this.toast('warning', 'Este navegador/TV não disponibiliza captura de microfone.')
      }
      return false
    }

    try {
      if (typeof md.enumerateDevices === 'function') {
        const devices = await md.enumerateDevices().catch(() => [] as MediaDeviceInfo[])
        if (devices.length > 0 && !devices.some((d) => d.kind === 'audioinput')) {
          this.useSilentMicrophone()
          if (initial) {
            this.toast('info', 'Modo Ouvinte ativado (nenhum microfone conectado).')
          } else {
            this.toast('warning', 'Nenhum microfone detectado neste dispositivo.')
          }
          return false
        }
      }

      const requestMic = async () => {
        try {
          return await md.getUserMedia({
            audio: {
              deviceId: savedMicId ? { ideal: savedMicId } : undefined,
              echoCancellation: true,
              noiseSuppression: true,
              // autoGainControl DESATIVADO evita o bombeamento dinâmico que corta o início/fim das palavras
              autoGainControl: false,
              channelCount: 1,
              sampleRate: 48000,
              sampleSize: 16,
            },
            video: false,
          })
        } catch (constraintErr) {
          const errName = constraintErr instanceof DOMException ? constraintErr.name : ''
          if (errName === 'OverconstrainedError' || constraintErr instanceof TypeError) {
            return await md.getUserMedia({ audio: true, video: false })
          }
          throw constraintErr
        }
      }

      stream = await Promise.race([
        requestMic(),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), MIC_ACQUIRE_TIMEOUT_MS)),
      ])
      if (!stream) {
        throw new Error('Tempo esgotado ao solicitar microfone')
      }
    } catch (err) {
      this.reportMicError(err, initial)
    }

    if (this.destroyed) {
      stream?.getTracks().forEach((t) => t.stop())
      return false
    }

    if (stream) {
      const track = stream.getAudioTracks()[0]
      if (track) {
        try {
          track.contentHint = 'speech'
        } catch {
          /* navegadores antigos podem não suportar contentHint */
        }
        track.addEventListener?.('ended', () => {
          if (this.destroyed || this.micStream !== stream) return
          this.toast('warning', 'Microfone desconectado — Modo Ouvinte ativado.')
          this.useSilentMicrophone()
          this.emit()
        })
      }
      this.swapMicStream(stream)
      this.local.micAvailable = true
      this.local.hasMicrophone = true
      this.local.listenerMode = false
      this.local.muted = false
      this.local.isMuted = false
      this.restartLocalDetector()
      if (!initial) {
        this.toast('success', 'Microfone ativado.')
        this.broadcastState()
      }
      return true
    }

    this.useSilentMicrophone()
    return false
  }

  /**
   * Coloca o cliente em Modo Ouvinte (`isMuted: true`, `hasMicrophone: false`),
   * utilizando faixa silenciosa do `AudioContext` ou fallback `recvonly` sem stream local.
   */
  private useSilentMicrophone(): void {
    try {
      this.swapMicStream(createSilentStream())
    } catch (err) {
      console.warn('[WebRTC] Falha ao criar stream silencioso, operando sem stream local:', err)
      this.micStream = null
    }
    this.local.micAvailable = false
    this.local.hasMicrophone = false
    this.local.listenerMode = true
    this.local.muted = true
    this.local.isMuted = true
    this.local.speaking = false
    this.localDetector?.stop()
    this.localDetector = null
    this.broadcastState()
  }

  private swapMicStream(next: MediaStream | null): void {
    const previous = this.micStream
    this.micStream = next
    const newTrack = next?.getAudioTracks()[0] ?? null
    for (const link of this.links.values()) {
      for (const call of [link.micOut, link.micIn]) {
        const pc = call?.peerConnection as RTCPeerConnection | undefined
        if (!pc || typeof pc.getSenders !== 'function') continue
        const sender = pc.getSenders().find((s) => s.track?.kind === 'audio') ?? pc.getSenders()[0]
        if (sender && typeof sender.replaceTrack === 'function') {
          void sender.replaceTrack(newTrack).catch((e) => console.warn('[WebRTC] replaceTrack', e))
        }
      }
    }
    previous?.getTracks().forEach((t) => t.stop())
  }

  private restartLocalDetector(): void {
    this.localDetector?.stop()
    this.localDetector = null
    if (!this.micStream || !this.local.micAvailable) return
    try {
      this.localDetector = new LocalSpeakingDetector(this.micStream, (speaking) => {
        this.local.speaking = speaking && !this.local.muted
        this.emit()
      })
    } catch (err) {
      console.warn('[WebRTC] detector local indisponível', err)
    }
  }

  private reportMicError(err: unknown, initial: boolean): void {
    const name = err instanceof DOMException ? err.name : (err as { name?: string } | null)?.name ?? ''
    console.warn('[WebRTC] Microfone indisponível/recusado (entrando em Modo Ouvinte):', name || err)
    if (initial) {
      this.toast('info', 'Modo Ouvinte ativado (sem microfone disponível).')
      return
    }
    switch (name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
      case 'SecurityError':
        this.toast('warning', 'Microfone bloqueado (permissão negada pelo navegador). Mantendo Modo Ouvinte.')
        break
      case 'NotFoundError':
      case 'DevicesNotFoundError':
      case 'OverconstrainedError':
        this.toast('warning', 'Nenhum microfone detectado neste dispositivo.')
        break
      case 'NotReadableError':
      case 'TrackStartError':
        this.toast('error', 'O microfone está em uso por outro aplicativo ou bloqueado pelo sistema.')
        break
      default:
        this.toast('warning', 'Microfone indisponível — operando em Modo Ouvinte.')
    }
  }

  private releaseLocalMedia(): void {
    this.localDetector?.stop()
    this.localDetector = null
    this.micStream?.getTracks().forEach((t) => t.stop())
    this.micStream = null
    this.screenStream?.getTracks().forEach((t) => t.stop())
    this.screenStream = null
    this.cameraStream?.getTracks().forEach((t) => t.stop())
    this.cameraStream = null
  }

  // ════════════════════════════════════════════════════════════════════
  //  Sinalização / descoberta / Full Mesh
  // ════════════════════════════════════════════════════════════════════

  private async claimSlot(id: string): Promise<Peer> {
    const iceServers = await getIceServers()
    const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:'

    return new Promise((resolve, reject) => {
      const peer = new Peer(id, {
        debug: 1,
        secure: isHttps,
        config: {
          iceServers,
          iceCandidatePoolSize: 10,
          bundlePolicy: 'max-bundle',
          rtcpMuxPolicy: 'require',
        },
      })
      let settled = false
      const finish = (err?: unknown, registeredId?: string) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        peer.off('open', onOpen)
        peer.off('error', onError)
        if (err) {
          peer.destroy()
          reject(err)
        } else {
          console.info(`[WebRTC] Peer registrado com ID: ${registeredId ?? peer.id}`)
          resolve(peer)
        }
      }
      const onOpen = (openId: string) => finish(undefined, openId)
      const onError = (err: unknown) => finish(err ?? new Error('erro desconhecido'))
      const timer = window.setTimeout(
        () => finish(new Error('tempo esgotado ao contatar o servidor PeerJS')),
        CLAIM_TIMEOUT_MS,
      )
      peer.on('open', onOpen)
      peer.on('error', onError)
    })
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.peer || this.peer.destroyed || this.reconnectTimer !== null) return
    const delay = Math.min(1200 * Math.pow(1.4, this.reconnectAttempts), 8000)
    this.reconnectAttempts++
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (this.destroyed || !this.peer || this.peer.destroyed || !this.peer.disconnected) return
      try {
        console.info('[WebRTC] Tentando reconectar ao servidor de sinalização PeerJS...')
        this.peer.reconnect()
      } catch (err) {
        console.warn('[WebRTC] reconnect error', err)
        this.scheduleReconnect()
      }
    }, delay)
  }

  /** Valida se o peerId possui o prefixo estrito da sala atual (`discordia-v1-${room}-`). */
  private hasCurrentRoomPeerPrefix(peerId: unknown): peerId is string {
    if (typeof peerId !== 'string' || !this.room) return false
    const expectedPrefix = `${APP_PREFIX}-${this.room}-`
    if (!peerId.startsWith(expectedPrefix)) return false
    const suffix = peerId.slice(expectedPrefix.length)
    return /^[A-Za-z0-9_-]{1,32}$/.test(suffix)
  }

  /**
   * Verificador de identidade P2P: exige prefixo exato da sala atual E presença ativa
   * no Firebase (com lookup sob demanda para evitar falsos negativos em corrida de entrada).
   */
  private async verifyPeerInActiveRoom(peerId: string): Promise<boolean> {
    if (!this.hasCurrentRoomPeerPrefix(peerId)) return false
    const presence = getPresence()
    if (presence.kind === 'off') return true
    if (this.activePresencePeerIds.has(peerId)) return true
    try {
      const members = await presence.getRoomMembers(this.room)
      if (this.destroyed) return false
      for (const m of members) {
        if (m.id && this.hasCurrentRoomPeerPrefix(m.id)) {
          this.activePresencePeerIds.add(m.id)
        }
      }
      return this.activePresencePeerIds.has(peerId)
    } catch {
      return false
    }
  }

  private acceptVerifiedConnection(conn: DataConnection): void {
    if (this.destroyed) {
      conn.close()
      return
    }
    this.emptySlotCooldowns.delete(conn.peer)
    const meta = (conn.metadata ?? {}) as { channel?: unknown }
    if (meta.channel === FILES_CHANNEL) {
      // Canal dedicado de arquivos (unidirecional: o par remoto envia, nós recebemos)
      if (conn.open) {
        this.chat.acceptFileChannel(conn)
      } else {
        conn.on('open', () => this.chat.acceptFileChannel(conn))
      }
      conn.on('error', (err) => console.warn('[WebRTC] files (in)', err))
      return
    }
    this.prepareIncomingData(conn)
  }

  private bindPeerEvents(peer: Peer): void {
    peer.on('connection', (conn) => {
      if (this.destroyed || !this.hasCurrentRoomPeerPrefix(conn.peer)) {
        console.warn('[AppSec] Conexão P2P rejeitada (prefixo de sala inválido):', conn.peer)
        try {
          conn.close()
        } catch {
          /* ignore */
        }
        return
      }

      if (getPresence().kind === 'off' || this.activePresencePeerIds.has(conn.peer)) {
        this.acceptVerifiedConnection(conn)
        return
      }

      // Não processa dados até confirmar que o peer consta na lista ativa da sala no Firebase
      void this.verifyPeerInActiveRoom(conn.peer).then((authorized) => {
        if (!authorized || this.destroyed) {
          console.warn('[AppSec] Conexão P2P rejeitada (peer ausente na presença da sala):', conn.peer)
          try {
            conn.close()
          } catch {
            /* ignore */
          }
          return
        }
        this.acceptVerifiedConnection(conn)
      })
    })

    peer.on('call', (call) => this.handleIncomingCall(call))

    peer.on('open', (id) => {
      console.info(`[WebRTC] Peer registrado com ID: ${id}`)
      if (this.reconnectAttempts > 0) {
        this.reconnectAttempts = 0
        this.toast('success', 'Reconectado ao servidor de sinalização!')
        void this.syncPresenceAndDiscover()
      }
    })

    peer.on('disconnected', () => {
      if (this.destroyed || peer.destroyed) return
      this.scheduleReconnect()
    })

    peer.on('error', (err: unknown) => this.handlePeerError(err))
  }

  private handlePeerError(err: unknown): void {
    if (!isPeerError(err)) {
      console.warn('[WebRTC] erro desconhecido', err)
      return
    }
    switch (err.type) {
      case 'peer-unavailable': {
        const match = /peer\s+([\w-]+)/i.exec(err.message)
        if (match) {
          const peerId = match[1]
          this.emptySlotCooldowns.set(peerId, Date.now() + EMPTY_SLOT_COOLDOWN_MS)
          const conn = this.pending.get(peerId)
          if (conn) {
            this.pending.delete(peerId)
            conn.close()
          }
        }
        return
      }
      case 'network':
      case 'socket-error':
      case 'socket-closed':
      case 'server-error':
      case 'disconnected': {
        const now = Date.now()
        if (now - this.lastSignalWarnAt > 15000) {
          this.lastSignalWarnAt = now
          this.toast('warning', 'Conexão com o servidor de sinalização instável. Reconectando...')
        }
        this.scheduleReconnect()
        return
      }
      case 'browser-incompatible': {
        const msg = `Seu navegador não suporta recursos obrigatórios de WebRTC (${err.message || 'browser-incompatible'}).`
        this.toast('error', msg)
        this.reportDiagnostic(msg)
        return
      }
      case 'webrtc':
        console.warn('[WebRTC] webrtc error:', err.message)
        return
      default:
        console.warn('[WebRTC] peer error:', err.type, err.message)
    }
  }

  /**
   * Processa em tempo real a lista de membros vinda de `discordia_rooms/${roomId}/members`:
   * 1. Itera sobre todos os IDs em `members`, ignorando o próprio `peerId`.
   * 2. Alimenta a lista de participantes da interface com o nome/avatar do Firebase ("A ligar..." -> "Conectado").
   * 3. Regra determinística anti-colisão: o utilizador cujo `peerId` for alfanumericamente maior
   *    (`this.local.peerId > remotePeerId`) assume a responsabilidade primária de iniciar `peer.call` e `peer.connect`.
   *    Se após 2.5s a ligação ainda não tiver sido estabelecida, o outro par também tenta como fallback.
   */
  private handlePresenceMembersChanged(members: PresenceRoomMember[]): void {
    const peer = this.peer
    if (this.destroyed || !peer || peer.destroyed) return
    if (peer.disconnected) {
      this.scheduleReconnect()
      return
    }

    const selfInFirebase = members.some((m) => m.id === this.local.peerId)
    if (selfInFirebase) {
      this.hasSeenSelfInPresence = true
    } else if (
      this.hasSeenSelfInPresence &&
      Date.now() - this.joinedAt > 3000 &&
      members.length > 0 &&
      getPresence().kind !== 'off'
    ) {
      // Detectou remoção do nó `members` no Firebase -> usuário foi expulso
      this.handleKicked()
      return
    }

    const activeIds = new Set<string>()
    for (const m of members) {
      if (!m.id || m.id === this.local.peerId) continue
      if (!this.hasCurrentRoomPeerPrefix(m.id)) continue
      activeIds.add(m.id)
      this.emptySlotCooldowns.delete(m.id)

      const link = this.ensureLink(m.id, m.name, true)
      const hasData = !!link.data?.open
      const hasMedia = !!link.info.micStream || !!link.micOut || !!link.micIn

      // Regra determinística: peerId alfanumericamente maior inicia imediatamente;
      // o menor aguarda atender em peer.on('call') / peer.on('connection'), com fallback após 2.5s
      const iAmHigherId = this.local.peerId > m.id
      const fallbackElapsed = Date.now() - link.discoveredAt > 2500

      if (iAmHigherId || fallbackElapsed) {
        if (!hasData && !this.pending.has(m.id)) {
          this.connectTo(m.id)
        }
        if (!hasMedia) {
          this.callPeer(link, 'mic')
        }
      } else if (!hasData || !hasMedia) {
        // Agenda verificação de fallback caso o par com ID maior demore mais de 2.5s
        this.schedulePeerRecovery(m.id)
      }

      if (this.screenStream && !link.screenOut) {
        this.callPeer(link, 'screen')
      }
      if (this.cameraStream && !link.cameraOut) {
        this.callPeer(link, 'camera')
      }
    }

    // Atualiza o snapshot de membros autorizados desta sala no Firebase
    this.activePresencePeerIds.clear()
    for (const id of activeIds) this.activePresencePeerIds.add(id)

    // Remove links que saíram do nó `members` no Firebase e não têm canal P2P aberto
    for (const [id, link] of this.links.entries()) {
      if (!activeIds.has(id) && !link.data?.open && !link.info.micStream) {
        this.removeLink(id, false)
      }
    }

    this.emit()
  }

  private async syncPresenceAndDiscover(): Promise<void> {
    const peer = this.peer
    if (this.destroyed || !peer || peer.destroyed) return
    if (peer.disconnected) {
      this.scheduleReconnect()
      return
    }

    try {
      const members = await getPresence().getRoomMembers(this.room)
      if (this.destroyed) return
      if (members.length > 0) {
        this.handlePresenceMembersChanged(members)
      }
    } catch (err) {
      console.warn('[WebRTC] Falha ao consultar membros da sala:', err)
    }

    this.discover()
  }

  private discover(): void {
    const peer = this.peer
    if (this.destroyed || !peer || peer.destroyed || peer.disconnected) return

    const now = Date.now()
    for (let slot = 0; slot < MAX_PEERS; slot++) {
      const id = slotPeerId(this.room, slot)
      if (id === this.local.peerId) continue
      const link = this.links.get(id)
      if (link?.data?.open) {
        if (!link.greeted) {
          this.sendHello(link.data)
        }
        if (!link.micOut && !link.info.micStream) this.callPeer(link, 'mic')
        if (this.screenStream && !link.screenOut) this.callPeer(link, 'screen')
        if (this.cameraStream && !link.cameraOut) this.callPeer(link, 'camera')
        continue
      }
      if (this.pending.has(id)) continue

      // Para descoberta cega de slots (quando Firebase está off), aplica a mesma regra determinística
      // de preferência pelo peerId maior na primeira janela de 2.5s para evitar chamadas duplicadas
      if (this.local.peerId < id && now - this.joinedAt < 2500) continue

      const cd = this.emptySlotCooldowns.get(id)
      if (cd && now < cd) continue

      this.connectTo(id)
    }
  }

  private connectTo(id: string): void {
    const peer = this.peer
    if (!peer || peer.destroyed || peer.disconnected) return
    const existing = this.links.get(id)
    if (existing?.data?.open) return

    const conn = peer.connect(id, {
      reliable: true,
      metadata: { name: this.local.name, joinedAt: this.joinedAt },
    })
    if (!conn) return
    this.pending.set(id, conn)

    // Escuta dados imediatamente antes mesmo de 'open' para nunca perder pacotes iniciais
    conn.on('data', (raw) => this.handleData(id, raw))

    const clear = () => {
      window.clearTimeout(timer)
      if (this.pending.get(id) === conn) this.pending.delete(id)
    }
    const timer = window.setTimeout(() => {
      if (this.pending.get(id) === conn) {
        this.pending.delete(id)
        if (!conn.open) conn.close()
      }
    }, CONNECT_TIMEOUT_MS)

    conn.on('open', () => {
      clear()
      this.emptySlotCooldowns.delete(id)
      this.attachData(conn, 'out')
    })
    conn.on('error', (err) => {
      clear()
      console.warn('[WebRTC] data (out) error:', err)
    })
    conn.on('close', clear)
  }

  private prepareIncomingData(conn: DataConnection): void {
    const id = conn.peer
    const meta = (conn.metadata ?? {}) as { name?: unknown }
    this.ensureLink(id, meta.name, true)
    this.emit()

    // Registra o listener de dados IMEDIATAMENTE (antes de 'open') para não perder o 'hello'
    conn.on('data', (raw) => this.handleData(id, raw))
    conn.on('error', (err) => console.warn('[WebRTC] data (in) error:', err))

    if (conn.open) {
      this.attachData(conn, 'in')
    } else {
      conn.on('open', () => this.attachData(conn, 'in'))
    }
  }

  // ════════════════════════════════════════════════════════════════════
  //  Links (um por participante remoto)
  // ════════════════════════════════════════════════════════════════════

  private ensureLink(id: string, name?: unknown, markVisible = false): PeerLink {
    let link = this.links.get(id)
    if (link) {
      if (typeof name === 'string' && name.trim() && (link.info.name === 'Conectando…' || !link.greeted)) {
        link.info.name = sanitizeName(name)
      }
      if (markVisible) link.visible = true
      return link
    }
    link = {
      id,
      data: null,
      gamepadChannel: null,
      micOut: null,
      screenOut: null,
      cameraOut: null,
      micIn: null,
      screenIn: null,
      cameraIn: null,
      detector: null,
      teardownTimer: null,
      helloTimer: null,
      retryTimer: null,
      iceDisconnectTimer: null,
      discoveredAt: Date.now(),
      visible: markVisible,
      greeted: false,
      info: {
        peerId: id,
        name: typeof name === 'string' && name.trim() ? sanitizeName(name) : 'Conectando…',
        muted: false,
        sharing: false,
        hasCamera: false,
        speaking: false,
        micStream: null,
        screenStream: null,
        cameraStream: null,
        voiceVolume: 1,
        screenVolume: 1,
        connectionState: 'connecting',
      },
    }
    link.teardownTimer = window.setTimeout(async () => {
      const l = this.links.get(id)
      if (!l || l.data?.open || l.info.micStream) return
      try {
        const members = await getPresence().getRoomMembers(this.room)
        if (members.some((m) => m.id === id)) {
          l.visible = true
          this.schedulePeerRecovery(id)
          return
        }
      } catch {
        /* ignore */
      }
      this.removeLink(id, false)
    }, ORPHAN_LINK_TIMEOUT_MS * 2)
    this.links.set(id, link)
    return link
  }

  private attachData(conn: DataConnection, _direction: 'in' | 'out'): void {
    const id = conn.peer
    if (this.destroyed) {
      conn.close()
      return
    }
    const meta = (conn.metadata ?? {}) as { name?: unknown }
    const link = this.ensureLink(id, meta.name, true)

    // Se já houver um canal aberto e funcional, mantém o atual sem derrubar o handshake,
    // mas também envia 'hello' no novo canal para garantir que ambos os lados recebam.
    if (!link.data || !link.data.open) {
      link.data = conn
    }

    if (link.teardownTimer !== null) {
      window.clearTimeout(link.teardownTimer)
      link.teardownTimer = null
    }
    if (link.retryTimer !== null) {
      window.clearTimeout(link.retryTimer)
      link.retryTimer = null
    }

    conn.on('close', () => this.handleDataClosed(id, conn))
    this.watchDataIce(link, conn)

    this.sendHello(conn)
    if (link.data && link.data !== conn && link.data.open) {
      this.sendHello(link.data)
    }

    // Garante reenvio de hello até receber confirmação (evita perda silenciosa em glare)
    if (link.helloTimer !== null) window.clearInterval(link.helloTimer)
    link.helloTimer = window.setInterval(() => {
      const l = this.links.get(id)
      if (!l || l.greeted || this.destroyed) {
        if (l?.helloTimer) {
          window.clearInterval(l.helloTimer)
          l.helloTimer = null
        }
        return
      }
      if (l.data?.open) this.sendHello(l.data)
    }, 1200)

    // Evita colisão de chamadas duplicadas de voz quando ambos os lados abrem o DataChannel:
    // só inicia micOut se ainda não houver stream/chamada de voz ativa e este peer tiver precedência
    const hasVoice = !!link.info.micStream || !!link.micOut || !!link.micIn
    if (!hasVoice && (this.local.peerId > id || Date.now() - link.discoveredAt > 2500)) {
      this.callPeer(link, 'mic')
    } else if (!link.info.micStream) {
      this.schedulePeerRecovery(id)
    }
    if (this.screenStream && !link.screenOut) this.callPeer(link, 'screen')
    if (this.cameraStream && !link.cameraOut) this.callPeer(link, 'camera')
    this.emit()
  }

  private sendHello(conn: DataConnection): void {
    this.send(conn, {
      type: 'hello',
      name: this.local.name,
      muted: this.local.muted,
      sharing: !!this.screenStream,
      hasCamera: !!this.cameraStream,
    })
  }

  private ensureGamepadChannel(link: PeerLink): RTCDataChannel | null {
    if (link.gamepadChannel && link.gamepadChannel.readyState !== 'closed') {
      return link.gamepadChannel
    }
    const pc = (link.data as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection
    if (!pc || pc.signalingState === 'closed') return null

    try {
      const ch = pc.createDataChannel(REMOTE_GAMEPAD_CHANNEL, {
        ordered: false,
        maxRetransmits: 0,
      })
      this.bindGamepadChannel(link, ch)
      return ch
    } catch {
      return null
    }
  }

  private bindGamepadChannel(link: PeerLink, ch: RTCDataChannel): void {
    link.gamepadChannel = ch
    ch.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        this.forwardGamepadPacketFromPeer(link.id, ev.data)
      }
    }
    ch.onclose = () => {
      if (link.gamepadChannel === ch) {
        link.gamepadChannel = null
      }
    }
  }

  private forwardGamepadPacketFromPeer(fromId: string, rawJson: string): void {
    if (this.destroyed) return
    if (this.remotePlayGrant?.hostId !== this.local.peerId) return
    if (!Object.prototype.hasOwnProperty.call(this.remoteControllers, fromId)) return
    const slot = this.remoteControllers[fromId]
    if (!slot || !Number.isInteger(slot) || slot < 1 || slot > 4) return

    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch {
      return
    }

    // Type Guard resiliente: normaliza botões (17, 0..1) e eixos (4, -1..1) sem descartar controles mobile/TV
    const cleanPacket = sanitizeGamepadPayload(parsed, slot)
    if (!cleanPacket) return

    this.packetsReceived++
    this.lastPacketAt = Date.now()
    this.notifyRemotePlayThrottled()

    if (!this.companionWs || this.companionWs.readyState !== WebSocket.OPEN) {
      this.connectCompanionBridge()
      return
    }
    try {
      this.companionWs.send(JSON.stringify(cleanPacket))
    } catch {
      /* ignore */
    }
  }

  private watchDataIce(link: PeerLink, conn: DataConnection): void {
    const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection
    if (!pc) return

    pc.addEventListener('datachannel', (ev) => {
      if (ev.channel?.label === REMOTE_GAMEPAD_CHANNEL) {
        this.bindGamepadChannel(link, ev.channel)
      }
    })

    const check = () => {
      if (this.destroyed || !this.links.has(link.id)) return
      const ice = pc.iceConnectionState
      const state = pc.connectionState
      if (ice === 'connected' || ice === 'completed' || state === 'connected') {
        if (link.iceDisconnectTimer !== null) {
          window.clearTimeout(link.iceDisconnectTimer)
          link.iceDisconnectTimer = null
        }
        if (link.info.connectionState !== 'connected') {
          link.info.connectionState = 'connected'
          this.emit()
        }
      } else if (ice === 'disconnected') {
        if (link.info.connectionState === 'connected') {
          link.info.connectionState = 'reconnecting'
          this.emit()
        }
        if (link.iceDisconnectTimer === null) {
          link.iceDisconnectTimer = window.setTimeout(() => {
            link.iceDisconnectTimer = null
            if (this.destroyed || !this.links.has(link.id)) return
            const curIce = pc.iceConnectionState
            if (curIce === 'disconnected' || curIce === 'failed') {
              console.warn(`[WebRTC] DataChannel permaneceu disconnected por 15s com ${link.id}. Reiniciando...`)
              try {
                pc.restartIce?.()
              } catch {
                /* ignore */
              }
              this.schedulePeerRecovery(link.id)
            }
          }, 15_000)
        }
      } else if (ice === 'failed' || state === 'failed') {
        console.warn(`[WebRTC] DataChannel ICE/Conexão falhou com ${link.id}: ice=${ice} state=${state}. Renegociando...`)
        if (link.iceDisconnectTimer !== null) {
          window.clearTimeout(link.iceDisconnectTimer)
          link.iceDisconnectTimer = null
        }
        link.info.connectionState = 'reconnecting'
        this.emit()
        try {
          pc.restartIce?.()
        } catch {
          /* ignore */
        }
        this.schedulePeerRecovery(link.id)
      }
    }
    pc.oniceconnectionstatechange = check
    pc.addEventListener('connectionstatechange', check)
  }

  /**
   * Se a conexão falhar ou cair para algum membro específico, dispara reconexão automática
   * (`peer.reconnect()`) e recria a chamada/DataChannel após 3 segundos.
   */
  private schedulePeerRecovery(peerId: string): void {
    const link = this.links.get(peerId)
    if (!link || this.destroyed || link.retryTimer !== null) return

    link.retryTimer = window.setTimeout(() => {
      link.retryTimer = null
      if (this.destroyed) return
      const current = this.links.get(peerId)
      if (!current) return

      console.info(`[WebRTC] Tentando recuperar conexão P2P com ${peerId} após 3s...`)
      if (this.peer && this.peer.disconnected && !this.peer.destroyed) {
        try {
          this.peer.reconnect()
        } catch (err) {
          console.warn('[WebRTC] Falha em peer.reconnect():', err)
        }
      }

      this.emptySlotCooldowns.delete(peerId)
      if (!current.data?.open && !this.pending.has(peerId)) {
        current.info.connectionState = 'reconnecting'
        this.emit()
        this.connectTo(peerId)
      }
      const isCallHealthy = (c: MediaConnection | null) => {
        const pc = c?.peerConnection as RTCPeerConnection | undefined
        if (!pc) return false
        return pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' || pc.connectionState === 'connected'
      }
      if (!current.info.micStream && !isCallHealthy(current.micOut) && !isCallHealthy(current.micIn)) {
        this.callPeer(current, 'mic')
      }
      if (this.screenStream && !current.screenOut) {
        this.callPeer(current, 'screen')
      }
      if (this.cameraStream && !current.cameraOut) {
        this.callPeer(current, 'camera')
      }
    }, PEER_RECONNECT_DELAY_MS)
  }

  private handleDataClosed(id: string, conn: DataConnection): void {
    const link = this.links.get(id)
    if (!link || link.data !== conn) return
    link.data = null
    link.info.connectionState = 'error'
    this.emit()
    this.schedulePeerRecovery(id)

    if (link.teardownTimer !== null) window.clearTimeout(link.teardownTimer)
    link.teardownTimer = window.setTimeout(async () => {
      const l = this.links.get(id)
      if (!l || l.data?.open) return
      // Verifica se o membro ainda está ativo na presença antes de removê-lo
      try {
        const activeMembers = await getPresence().getRoomMembers(this.room)
        if (activeMembers.some((m) => m.id === id)) {
          this.schedulePeerRecovery(id)
          return
        }
      } catch {
        /* ignore */
      }
      if (!l.data?.open) this.removeLink(id, true)
    }, DATA_TEARDOWN_GRACE_MS * 2)
  }

  private markPeerGreeted(
    link: PeerLink,
    name: string,
    muted: boolean,
    sharing: boolean,
    hasCamera?: boolean,
  ): void {
    link.info.name = sanitizeName(name)
    link.info.muted = muted
    link.info.connectionState = 'connected'
    link.visible = true
    this.applyRemoteSharing(link, sharing)
    if (typeof hasCamera === 'boolean') {
      this.applyRemoteCamera(link, hasCamera)
    }
    if (this.cameraStream && !link.cameraOut) {
      this.callPeer(link, 'camera')
    }

    if (link.helloTimer !== null) {
      window.clearInterval(link.helloTimer)
      link.helloTimer = null
    }
    if (link.teardownTimer !== null) {
      window.clearTimeout(link.teardownTimer)
      link.teardownTimer = null
    }

    if (!link.greeted) {
      link.greeted = true
      if (Date.now() - this.joinedAt > JOIN_QUIET_PERIOD_MS) {
        this.toast('info', `${link.info.name} entrou na sala.`)
        playUiSfx('join')
      }
      this.chat.addSystemMessage(`${link.info.name} entrou na sala.`)
      if (this.trioState && this.trioState.hostId === this.local.peerId && link.data?.open) {
        this.send(link.data, { type: 'game-state', state: this.trioState })
      }
      if (this.activeApp && link.data?.open) {
        this.send(link.data, { type: 'app:launch', appId: this.activeApp })
        if (this.activeApp === 'wheel') {
          this.send(link.data, { type: 'wheel:update', options: this.wheelState.options })
        }
      }
      if (this.remotePlayGrant && this.remotePlayGrant.hostId === this.local.peerId && link.data?.open) {
        this.send(link.data, {
          type: 'gamepad:grant',
          hostId: this.remotePlayGrant.hostId,
          hostName: this.remotePlayGrant.hostName,
          controllers: { ...this.remoteControllers },
          guestId: this.remotePlayGrant.guestId,
          guestName: this.remotePlayGrant.guestName,
        })
      }
    }
  }

  private handleData(id: string, raw: unknown): void {
    if (this.destroyed || !this.hasCurrentRoomPeerPrefix(id)) return
    if (!raw || typeof raw !== 'object' || !('type' in raw)) return
    const msg = raw as PeerMessage
    const link = this.ensureLink(id, undefined, true)

    switch (msg.type) {
      case 'hello': {
        this.markPeerGreeted(link, msg.name, !!msg.muted, !!msg.sharing, msg.hasCamera)
        if (link.data?.open) {
          this.send(link.data, {
            type: 'hello-ack',
            name: this.local.name,
            muted: this.local.muted,
            sharing: !!this.screenStream,
            hasCamera: !!this.cameraStream,
          })
        }
        break
      }
      case 'hello-ack': {
        this.markPeerGreeted(link, msg.name, !!msg.muted, !!msg.sharing, msg.hasCamera)
        break
      }
      case 'state': {
        link.info.muted = !!msg.muted
        link.info.connectionState = 'connected'
        this.applyRemoteSharing(link, !!msg.sharing)
        if (typeof msg.hasCamera === 'boolean') {
          this.applyRemoteCamera(link, msg.hasCamera)
        }
        break
      }
      case 'screen:request-stream': {
        if (msg.toPeerId === this.local.peerId && this.screenStream) {
          const requesterLink = this.links.get(id)
          if (requesterLink) {
            console.info(`[WebRTC] Retransmitindo stream de tela sob demanda para ${id}`)
            this.callPeer(requesterLink, 'screen')
          }
        }
        return
      }
      case 'camera:stop': {
        const targetLink = this.links.get(id)
        if (targetLink) {
          this.applyRemoteCamera(targetLink, false)
        } else {
          delete this.cameraStreams[id]
        }
        this.emit()
        return
      }
      case 'camera:request-stream': {
        if (msg.toPeerId === this.local.peerId && this.cameraStream) {
          const requesterLink = this.links.get(id)
          if (requesterLink) {
            this.callPeer(requesterLink, 'camera')
          }
        }
        return
      }
      case 'bye': {
        this.removeLink(id, true)
        return
      }
      case 'kick': {
        // Somente o dono/criador da sala pode disparar expulsão
        if (this.ownerId !== null && id === this.ownerId) {
          this.handleKicked()
        }
        return
      }
      case 'chat':
      case 'file-offer':
      case 'file-cancel': {
        this.chat.handleControl(id, msg)
        return
      }
      case 'play-sfx': {
        if (typeof msg.sfxId === 'string' && msg.sfxId.length > 0 && msg.sfxId.length <= 64) {
          const safeDataUrl =
            typeof msg.dataUrl === 'string' && /^data:audio\/[a-z0-9.+-]+;base64,/i.test(msg.dataUrl)
              ? msg.dataUrl
              : undefined
          const safeCustomName =
            typeof msg.customName === 'string' ? stripHtmlAndControl(msg.customName, false).trim().slice(0, 40) : undefined
          playSoundboardSfx(msg.sfxId, safeDataUrl, safeCustomName)
          this.toast('info', `🔊 ${link.info.name} tocou um som no Soundboard`)
        }
        return
      }
      case 'rps-challenge':
      case 'rps-accept':
      case 'rps-decline':
      case 'rps-move':
      case 'rps-rematch':
      case 'rps-close': {
        this.handleRpsMessage(id, link.info.name, msg)
        return
      }
      case 'game-state': {
        this.clearTrioTimers()
        this.trioState = msg.state
        this.cb.onTrioChange(msg.state)
        if (msg.state && !this.activeApp) {
          this.activeApp = 'trio'
          this.cb.onActiveAppChange('trio')
        }
        return
      }
      case 'game-action': {
        if (this.trioState && this.trioState.hostId === this.local.peerId) {
          this.handleHostTrioAction(id, msg.action)
        }
        return
      }
      case 'app:launch': {
        this.activeApp = msg.appId
        this.cb.onActiveAppChange(msg.appId)
        if (msg.appId) {
          const labels: Record<Exclude<AppActivityId, null>, string> = {
            trio: 'TRIO',
            wheel: 'Roleta',
            golf: 'Mini Golf',
          }
          this.toast('info', `🚀 ${link.info.name} iniciou ${labels[msg.appId]}`)
        }
        return
      }
      case 'wheel:update': {
        if (Array.isArray(msg.options)) {
          const cleanOptions = msg.options
            .filter((o): o is string => typeof o === 'string')
            .map((o) => stripHtmlAndControl(o, false).trim().slice(0, 64))
            .filter(Boolean)
            .slice(0, 32)
          if (cleanOptions.length > 0) {
            this.wheelState = { ...this.wheelState, options: cleanOptions }
            this.cb.onWheelChange(this.wheelState)
          }
        }
        return
      }
      case 'wheel:spin': {
        if (typeof msg.targetAngle === 'number' && Number.isFinite(msg.targetAngle) && Number.isInteger(msg.winnerIndex)) {
          const cleanOptions = Array.isArray(msg.options)
            ? msg.options
                .filter((o): o is string => typeof o === 'string')
                .map((o) => stripHtmlAndControl(o, false).trim().slice(0, 64))
                .filter(Boolean)
                .slice(0, 32)
            : this.wheelState.options
          if (cleanOptions.length === 0 || msg.winnerIndex < 0 || msg.winnerIndex >= cleanOptions.length) return
          const spinId = ++this.spinSeq
          this.wheelState = {
            options: cleanOptions,
            lastSpin: {
              spinId,
              targetAngle: msg.targetAngle,
              winnerIndex: msg.winnerIndex,
              startedBy: sanitizeUsername(msg.startedBy || link.info.name),
              options: cleanOptions,
            },
          }
          this.cb.onWheelChange(this.wheelState)
        }
        return
      }
      case 'golf:stroke': {
        const cleanStroke = sanitizeGolfStroke(msg)
        if (cleanStroke) {
          this.cb.onGolfStroke({
            seq: ++this.golfSeq,
            peerId: id,
            name: sanitizeUsername(msg.name || link.info.name),
            vx: cleanStroke.vx,
            vz: cleanStroke.vz,
          })
        }
        return
      }
      case 'golf:reset': {
        const cleanReset = sanitizeGolfReset(msg)
        if (cleanReset) {
          this.cb.onGolfReset({
            seq: ++this.golfSeq,
            courseIndex: cleanReset.courseIndex,
          })
        }
        return
      }
      case 'golf:hole': {
        const cleanHole = sanitizeGolfHole(msg)
        if (cleanHole) {
          this.cb.onGolfHole({
            seq: ++this.golfSeq,
            seed: cleanHole.seed,
            holeNumber: cleanHole.holeNumber,
            par: cleanHole.par,
          })
        }
        return
      }
      case 'gamepad:grant': {
        const rawControllers =
          msg.controllers && typeof msg.controllers === 'object' && !Array.isArray(msg.controllers)
            ? (msg.controllers as Record<string, unknown>)
            : {}
        const controllers: Record<string, number> = {}
        for (const [peerId, slotVal] of Object.entries(rawControllers)) {
          if (Object.keys(controllers).length >= 4) break
          if (
            this.hasCurrentRoomPeerPrefix(peerId) &&
            typeof slotVal === 'number' &&
            Number.isInteger(slotVal) &&
            slotVal >= 1 &&
            slotVal <= 4
          ) {
            controllers[peerId] = slotVal
          }
        }

        const mySlot = this.local.peerId ? controllers[this.local.peerId] : undefined
        const wasAuthorized = Boolean(this.remotePlayGrant?.controllers?.[this.local.peerId])
        const isNowAuthorized = Boolean(mySlot)

        if (Object.keys(controllers).length === 0) {
          this.remoteControllers = {}
          this.remotePlayGrant = null
          this.notifyRemotePlay()
          if (wasAuthorized) {
            this.toast('info', '🎮 O Host encerrou a sessão de Remote Play.')
          }
          return
        }

        this.remoteControllers = { ...controllers }
        this.remotePlayGrant = {
          hostId: id,
          hostName: sanitizeUsername(msg.hostName || link.info.name),
          controllers,
          guestId: Object.keys(controllers)[0] || null,
          guestName: typeof msg.guestName === 'string' ? sanitizeUsername(msg.guestName) : null,
        }
        this.notifyRemotePlay()

        if (!wasAuthorized && isNowAuthorized) {
          this.ensureGamepadChannel(link)
          this.toast('success', `🎮 Controle ativado (Jogador ${mySlot})! Conecte seu joystick para jogar.`)
        } else if (wasAuthorized && !isNowAuthorized) {
          this.toast('info', '🎮 Seu acesso ao controle no Remote Play foi encerrado.')
        }
        return
      }
      case 'gamepad:state': {
        this.forwardGamepadPacketFromPeer(id, JSON.stringify(msg))
        return
      }
      case 'gamepad:release': {
        if (this.remotePlayGrant?.hostId !== this.local.peerId) return
        if (!Object.prototype.hasOwnProperty.call(this.remoteControllers, id)) return
        const slot = this.remoteControllers[id]
        if (slot && Number.isInteger(slot) && slot >= 1 && slot <= 4) {
          this.sendCompanionControl({ type: 'gamepad:release', slot })
        }
        return
      }
      default:
        return
    }
    this.emit()
  }

  private applyRemoteSharing(link: PeerLink, sharing: boolean): void {
    link.info.sharing = sharing
    if (!sharing) {
      link.info.screenStream = null
      delete this.screenStreams[link.id]
      if (link.screenIn) {
        const call = link.screenIn
        link.screenIn = null
        call.close()
      }
    }
  }

  private applyRemoteCamera(link: PeerLink, hasCamera: boolean): void {
    link.info.hasCamera = hasCamera
    if (!hasCamera) {
      link.info.cameraStream = null
      delete this.cameraStreams[link.id]
      if (link.cameraIn) {
        const call = link.cameraIn
        link.cameraIn = null
        try {
          call.close()
        } catch {
          /* ignore */
        }
      }
    }
  }

  private removeLink(id: string, notify: boolean): void {
    const link = this.links.get(id)
    if (!link) return
    const name = link.info.name
    const wasGreeted = link.greeted
    this.destroyLink(id)
    this.sentCustomSfxByPeer.delete(id)
    if (!this.destroyed) {
      this.chat.handlePeerLeft(id)
      if (wasGreeted) {
        this.chat.addSystemMessage(`${name} saiu da sala.`)
        playUiSfx('leave')
      }
      if (this.rpsDuel?.opponentId === id) {
        this.clearRpsTimer()
        this.rpsDuel = null
        this.cb.onRpsChange(null)
        this.toast('warning', `Duelo encerrado (${name} saiu da sala).`)
      }
      if (this.remoteControllers[id]) {
        const slot = this.remoteControllers[id]
        delete this.remoteControllers[id]
        this.sendCompanionControl({ type: 'gamepad:disconnect', slot })

        const remainingKeys = Object.keys(this.remoteControllers)
        if (remainingKeys.length === 0) {
          this.sendCompanionRelease()
          this.remotePlayGrant = null
        } else {
          const firstGuestId = remainingKeys[0]
          const firstLink = this.links.get(firstGuestId)
          this.remotePlayGrant = {
            hostId: this.local.peerId,
            hostName: this.local.name || 'Host',
            controllers: { ...this.remoteControllers },
            guestId: firstGuestId,
            guestName: firstLink?.info.name ?? null,
          }
        }

        this.broadcastMsg({
          type: 'gamepad:grant',
          hostId: this.local.peerId,
          hostName: this.local.name || 'Host',
          controllers: { ...this.remoteControllers },
          guestId: this.remotePlayGrant?.guestId ?? null,
          guestName: this.remotePlayGrant?.guestName ?? null,
        })
        this.notifyRemotePlay()
      } else if (this.remotePlayGrant?.hostId === id) {
        this.remoteControllers = {}
        this.remotePlayGrant = null
        this.notifyRemotePlay()
      }
    }
    if (notify && wasGreeted && !this.destroyed) this.toast('info', `${name} saiu da sala.`)
    this.emit()
  }

  private destroyLink(id: string): void {
    const link = this.links.get(id)
    if (!link) return
    this.links.delete(id)
    delete this.voiceStreams[id]
    delete this.screenStreams[id]
    delete this.cameraStreams[id]
    if (link.teardownTimer !== null) window.clearTimeout(link.teardownTimer)
    if (link.helloTimer !== null) window.clearInterval(link.helloTimer)
    if (link.retryTimer !== null) window.clearTimeout(link.retryTimer)
    if (link.iceDisconnectTimer !== null) window.clearTimeout(link.iceDisconnectTimer)
    link.detector?.stop()
    link.detector = null
    if (link.gamepadChannel) {
      try {
        link.gamepadChannel.close()
      } catch {
        /* ignore */
      }
      link.gamepadChannel = null
    }
    for (const call of [link.micOut, link.screenOut, link.cameraOut, link.micIn, link.screenIn, link.cameraIn]) {
      try {
        call?.close()
      } catch {
        /* ignore */
      }
    }
    link.micOut = link.screenOut = link.cameraOut = link.micIn = link.screenIn = link.cameraIn = null
    link.info.micStream?.getTracks().forEach((t) => t.stop())
    link.info.screenStream?.getTracks().forEach((t) => t.stop())
    link.info.cameraStream?.getTracks().forEach((t) => t.stop())
    link.info.micStream = null
    link.info.screenStream = null
    link.info.cameraStream = null
    if (link.data) {
      const data = link.data
      link.data = null
      try {
        data.close()
      } catch {
        /* ignore */
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════
  //  Chamadas de mídia (separação rígida de voz e tela + SDP tuning)
  // ════════════════════════════════════════════════════════════════════

  private attachRemoteMicStream(link: PeerLink, call: MediaConnection, stream: MediaStream): void {
    // Nunca permite que uma chamada com trilha de vídeo sobrescreva o stream de voz
    if (stream.getVideoTracks().length > 0) {
      this.attachRemoteScreenStream(link, call, stream)
      return
    }
    const audioTracks = stream.getAudioTracks()
    if (audioTracks.length === 0) return

    if (link.info.micStream?.id === stream.id && this.voiceStreams[link.id]?.id === stream.id) return
    link.info.micStream = stream
    this.voiceStreams[link.id] = stream
    link.info.connectionState = 'connected'
    link.visible = true
    link.detector?.stop()

    const pc = call.peerConnection as RTCPeerConnection | undefined
    if (pc) {
      link.detector = new RemoteSpeakingDetector(pc, (speaking) => {
        link.info.speaking = speaking
        this.emit()
      })
    }
    this.emit()
  }

  private attachRemoteScreenStream(link: PeerLink, _call: MediaConnection, stream: MediaStream): void {
    const isNew = link.info.screenStream?.id !== stream.id
    link.info.screenStream = stream
    this.screenStreams[link.id] = stream
    link.info.sharing = true
    link.info.connectionState = 'connected'
    link.visible = true

    // Monitora adição ou desbloqueio (unmute) tardio de faixas de vídeo/áudio para evitar tela preta
    const onTrackChange = () => {
      if (this.destroyed || this.screenStreams[link.id]?.id !== stream.id) return
      this.emit()
    }
    stream.addEventListener('addtrack', onTrackChange)
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('unmute', onTrackChange)
      track.addEventListener('ended', onTrackChange)
    }

    if (isNew) {
      this.toast('info', `🔴 ${link.info.name} iniciou uma transmissão de tela.`)
    }
    this.emit()
  }

  private attachRemoteCameraStream(link: PeerLink, _call: MediaConnection, stream: MediaStream): void {
    link.info.cameraStream = stream
    this.cameraStreams[link.id] = stream
    link.info.hasCamera = true
    link.info.connectionState = 'connected'
    link.visible = true

    const onTrackChange = () => {
      if (this.destroyed || this.cameraStreams[link.id]?.id !== stream.id) return
      const live = stream.getVideoTracks().some((t) => t.readyState === 'live')
      if (!live) {
        this.applyRemoteCamera(link, false)
      }
      this.emit()
    }
    stream.addEventListener('addtrack', onTrackChange)
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('unmute', onTrackChange)
      track.addEventListener('ended', onTrackChange)
    }

    this.emit()
  }

  private hasLiveAudioTrack(stream: MediaStream | null | undefined): boolean {
    if (!stream) return false
    return stream.getAudioTracks().some((t) => t.readyState === 'live')
  }

  private callPeer(link: PeerLink, kind: MediaKind): void {
    const peer = this.peer
    if (!peer || peer.destroyed || peer.disconnected) return
    if (kind === 'mic' && !this.micStream && !this.local.listenerMode) {
      this.useSilentMicrophone()
    }
    let stream =
      kind === 'mic' ? this.micStream : kind === 'screen' ? this.screenStream : this.cameraStream

    // Em Modo Ouvinte extremo (TV sem microfone e sem suporte a AudioContext.createMediaStreamDestination),
    // cria um MediaStream vazio para iniciar a oferta PeerJS com offerToReceiveAudio/Video = true.
    if (kind === 'mic' && !stream && typeof MediaStream !== 'undefined') {
      try {
        stream = new MediaStream()
      } catch {
        stream = null
      }
    }
    if (!stream) return

    const callSuffix = kind === 'screen' ? 'screen' : kind === 'camera' ? 'camera' : 'voice'
    const callId = `${this.local.peerId}-${callSuffix}`
    const callOptions = {
      metadata: {
        type: callSuffix,
        kind,
        streamId: stream.id,
        callId,
        streamType: callSuffix,
        name: this.local.name,
      },
      constraints: {
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      },
    } as Parameters<Peer['call']>[2] & {
      constraints: RTCOfferOptions
    }

    const call = peer.call(link.id, stream, callOptions)
    if (!call) return

    // Se a chamada de voz iniciou sem faixa de áudio local (Modo Ouvinte puro), garante transceiver recvonly
    if (kind === 'mic' && stream.getAudioTracks().length === 0) {
      try {
        const pc = call.peerConnection as RTCPeerConnection | undefined
        if (pc && typeof pc.addTransceiver === 'function') {
          const hasAudioTransceiver =
            typeof pc.getTransceivers === 'function' &&
            pc.getTransceivers().some((t) => t.receiver?.track?.kind === 'audio' || t.sender?.track?.kind === 'audio')
          if (!hasAudioTransceiver) {
            pc.addTransceiver('audio', { direction: 'recvonly' })
          }
        }
      } catch {
        /* constraints offerToReceiveAudio já cobre navegadores legados */
      }
    }

    if (kind === 'mic') {
      if (link.micOut && link.micOut !== call) {
        try {
          link.micOut.close()
        } catch {
          /* ignore */
        }
      }
      link.micOut = call
    } else if (kind === 'screen') {
      if (link.screenOut && link.screenOut !== call) {
        try {
          link.screenOut.close()
        } catch {
          /* ignore */
        }
      }
      link.screenOut = call
    } else {
      if (link.cameraOut && link.cameraOut !== call) {
        try {
          link.cameraOut.close()
        } catch {
          /* ignore */
        }
      }
      link.cameraOut = call
    }

    // Se o par responder call.answer(stream), separamos estritamente voz vs tela vs câmera
    call.on('stream', (remoteStream) => {
      const l = this.links.get(link.id)
      if (!l || this.destroyed) return
      if (kind === 'camera') {
        this.attachRemoteCameraStream(l, call, remoteStream)
      } else if (kind === 'screen' || remoteStream.getVideoTracks().length > 0) {
        this.attachRemoteScreenStream(l, call, remoteStream)
      } else if (remoteStream.getAudioTracks().length > 0) {
        this.attachRemoteMicStream(l, call, remoteStream)
      }
    })

    call.on('close', () => {
      const l = this.links.get(link.id)
      if (!l) return
      if (kind === 'mic' && l.micOut === call) {
        l.micOut = null
        // Só limpa o stream de voz se não houver outra chamada de voz ativa com áudio vivo
        if (!l.micIn && !this.hasLiveAudioTrack(l.info.micStream)) {
          l.info.micStream = null
          delete this.voiceStreams[link.id]
          this.emit()
        }
      } else if (kind === 'screen' && l.screenOut === call) {
        l.screenOut = null
      } else if (kind === 'camera' && l.cameraOut === call) {
        l.cameraOut = null
      }
    })
    call.on('error', (err) => {
      console.warn(`[WebRTC] call ${kind} (out)`, err)
      this.schedulePeerRecovery(link.id)
    })
    this.watchConnection(link, call, kind, true)
  }

  private handleIncomingCall(call: MediaConnection): void {
    if (this.destroyed || !this.hasCurrentRoomPeerPrefix(call.peer)) {
      console.warn('[AppSec] Chamada P2P rejeitada (prefixo de sala inválido):', call.peer)
      try {
        call.close()
      } catch {
        /* ignore */
      }
      return
    }

    if (getPresence().kind === 'off' || this.activePresencePeerIds.has(call.peer)) {
      this.acceptVerifiedCall(call)
      return
    }

    // Não chama call.answer() nem negocia ICE até confirmar presença ativa no Firebase
    void this.verifyPeerInActiveRoom(call.peer).then((authorized) => {
      if (!authorized || this.destroyed) {
        console.warn('[AppSec] Chamada P2P rejeitada (peer ausente na presença da sala):', call.peer)
        try {
          call.close()
        } catch {
          /* ignore */
        }
        return
      }
      this.acceptVerifiedCall(call)
    })
  }

  private acceptVerifiedCall(call: MediaConnection): void {
    if (this.destroyed) {
      call.close()
      return
    }
    const id = call.peer
    this.emptySlotCooldowns.delete(id)
    const meta = (call.metadata ?? {}) as {
      type?: unknown
      kind?: unknown
      callId?: unknown
      streamType?: unknown
      name?: unknown
    }
    const callIdStr = typeof meta.callId === 'string' ? meta.callId : ''
    const isCameraMeta =
      meta.type === 'camera' ||
      meta.kind === 'camera' ||
      meta.streamType === 'camera' ||
      callIdStr.endsWith('-camera')
    const isScreenMeta =
      !isCameraMeta &&
      (meta.type === 'screen' ||
        meta.kind === 'screen' ||
        meta.streamType === 'screen' ||
        callIdStr.endsWith('-screen'))
    const kind: MediaKind = isCameraMeta ? 'camera' : isScreenMeta ? 'screen' : 'mic'
    const link = this.ensureLink(id, meta.name, true)
    this.emit()

    // Chamadas de voz são atendidas com o microfone local, stream silenciosa ou call.answer() puro (Modo Ouvinte / TV)
    if (kind === 'mic') {
      if (!this.micStream && !this.local.listenerMode) {
        this.useSilentMicrophone()
      }
      const hasLocalAudioTrack = Boolean(this.micStream && this.micStream.getAudioTracks().length > 0)
      if (hasLocalAudioTrack && this.micStream) {
        call.answer(this.micStream)
      } else {
        call.answer()
      }
      if (link.micIn && link.micIn !== call) {
        try {
          link.micIn.close()
        } catch {
          /* ignore */
        }
      }
      link.micIn = call
    } else if (kind === 'camera') {
      call.answer()
      if (link.cameraIn && link.cameraIn !== call) {
        try {
          link.cameraIn.close()
        } catch {
          /* ignore */
        }
      }
      link.cameraIn = call
    } else {
      call.answer(undefined)
      if (link.screenIn && link.screenIn !== call) {
        try {
          link.screenIn.close()
        } catch {
          /* ignore */
        }
      }
      link.screenIn = call
    }

    // Garante que o DataChannel também esteja ativo
    if (!link.data?.open && !this.pending.has(id)) {
      this.connectTo(id)
    }

    call.on('stream', (stream) => {
      const l = this.links.get(id)
      if (!l || this.destroyed) return
      if (kind === 'camera') {
        l.cameraIn = call
        this.attachRemoteCameraStream(l, call, stream)
      } else if (kind === 'screen' || stream.getVideoTracks().length > 0) {
        l.screenIn = call
        this.attachRemoteScreenStream(l, call, stream)
      } else {
        this.attachRemoteMicStream(l, call, stream)
      }
    })

    call.on('close', () => {
      const l = this.links.get(id)
      if (!l) return
      if (kind === 'camera' && l.cameraIn === call) {
        l.cameraIn = null
        l.info.cameraStream = null
        l.info.hasCamera = false
        delete this.cameraStreams[id]
      } else if (kind === 'screen' && l.screenIn === call) {
        l.screenIn = null
        l.info.screenStream = null
        delete this.screenStreams[id]
      } else if (kind === 'mic' && l.micIn === call) {
        l.micIn = null
        // Preserva o áudio caso l.micOut continue ativo e fornecendo trilha viva
        if (!l.micOut || !this.hasLiveAudioTrack(l.info.micStream)) {
          l.info.micStream = null
          delete this.voiceStreams[id]
          l.detector?.stop()
          l.detector = null
          l.info.speaking = false
        }
      }
      this.emit()
    })
    call.on('error', (err) => {
      console.warn(`[WebRTC] call ${kind} (in)`, err)
      this.schedulePeerRecovery(id)
    })
    this.watchConnection(link, call, kind, false)
  }

  private async collectPeerStats(): Promise<void> {
    if (this.destroyed) return

    let changed = false
    for (const link of this.links.values()) {
      const pc = (
        link.screenIn?.peerConnection ||
        link.screenOut?.peerConnection ||
        (link.data as unknown as { peerConnection?: RTCPeerConnection })?.peerConnection ||
        link.micIn?.peerConnection ||
        link.micOut?.peerConnection
      ) as RTCPeerConnection | undefined

      if (!pc || !pc.getStats || pc.connectionState === 'closed') continue

      try {
        const stats = await pc.getStats()
        let selectedPair: any = null
        for (const report of stats.values()) {
          if (
            report.type === 'candidate-pair' &&
            (report.selected || report.state === 'succeeded' || report.nominated)
          ) {
            selectedPair = report
            break
          }
        }

        if (selectedPair) {
          let rttMs: number | null = null
          if (typeof selectedPair.currentRoundTripTime === 'number') {
            rttMs = Math.round(selectedPair.currentRoundTripTime * 1000)
          } else if (typeof selectedPair.totalRoundTripTime === 'number' && selectedPair.responsesReceived > 0) {
            rttMs = Math.round((selectedPair.totalRoundTripTime / selectedPair.responsesReceived) * 1000)
          }

          let isRelay = false
          let candidateType = 'host'
          const localCand = stats.get(selectedPair.localCandidateId)
          const remoteCand = stats.get(selectedPair.remoteCandidateId)
          if (localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay') {
            isRelay = true
            candidateType = 'relay'
          } else if (localCand?.candidateType) {
            candidateType = localCand.candidateType
          }

          const prevStats = link.info.stats
          if (
            !prevStats ||
            prevStats.rttMs !== rttMs ||
            prevStats.isRelay !== isRelay ||
            prevStats.candidateType !== candidateType
          ) {
            link.info.stats = { rttMs, isRelay, candidateType }
            changed = true
          }
        }
      } catch {
        /* ignore */
      }
    }

    if (changed && !this.destroyed) {
      this.emit()
    }
  }

  private watchConnection(link: PeerLink, call: MediaConnection, kind: MediaKind, _outgoing: boolean): void {
    const pc = call.peerConnection as RTCPeerConnection | undefined
    if (!pc) return

    const onState = () => {
      if (this.destroyed) return
      const state = pc.connectionState
      const ice = pc.iceConnectionState
      if (state === 'connected' || ice === 'connected' || ice === 'completed') {
        if (link.iceDisconnectTimer !== null) {
          window.clearTimeout(link.iceDisconnectTimer)
          link.iceDisconnectTimer = null
        }
        if (link.info.connectionState !== 'connected') {
          link.info.connectionState = 'connected'
          this.emit()
        }
      } else if (ice === 'disconnected') {
        console.warn(`[WebRTC] ICE disconnected (${kind}) com ${link.id}. Aguardando 15s para TURN assumir...`)
        if (link.info.connectionState === 'connected') {
          link.info.connectionState = 'reconnecting'
          this.emit()
        }
        if (link.iceDisconnectTimer === null) {
          link.iceDisconnectTimer = window.setTimeout(() => {
            link.iceDisconnectTimer = null
            if (this.destroyed || !this.links.has(link.id)) return
            const curIce = pc.iceConnectionState
            if (curIce === 'disconnected' || curIce === 'failed') {
              console.warn(`[WebRTC] ICE permaneceu disconnected por 15s (${kind}) com ${link.id}. Reiniciando chamada...`)
              try {
                pc.restartIce?.()
              } catch {
                /* ignore */
              }
              this.schedulePeerRecovery(link.id)
            }
          }, 15_000)
        }
      } else if (state === 'failed' || ice === 'failed') {
        console.warn(`[WebRTC] ICE/Call failed (${kind}) com ${link.id}. Disparando renegociação automática...`)
        if (link.iceDisconnectTimer !== null) {
          window.clearTimeout(link.iceDisconnectTimer)
          link.iceDisconnectTimer = null
        }
        link.info.connectionState = 'reconnecting'
        this.emit()
        try {
          pc.restartIce?.()
        } catch {
          /* ignore */
        }
        this.schedulePeerRecovery(link.id)
      }
    }
    pc.addEventListener('connectionstatechange', onState)
    pc.oniceconnectionstatechange = onState
  }

  // ════════════════════════════════════════════════════════════════════
  //  Helpers
  // ════════════════════════════════════════════════════════════════════

  private clearRpsTimer(): void {
    if (this.rpsRevealTimer !== null) {
      window.clearTimeout(this.rpsRevealTimer)
      this.rpsRevealTimer = null
    }
  }

  private clearTrioTimers(): void {
    if (this.trioResolveTimer !== null) {
      window.clearTimeout(this.trioResolveTimer)
      this.trioResolveTimer = null
    }
    if (this.trioBotTimer !== null) {
      window.clearTimeout(this.trioBotTimer)
      this.trioBotTimer = null
    }
  }

  private handleRpsMessage(fromId: string, fromName: string, msg: PeerMessage): void {
    switch (msg.type) {
      case 'rps-challenge': {
        // Se já estiver em outro duelo ativo, recusa automaticamente
        if (this.rpsDuel && this.rpsDuel.opponentId !== fromId) {
          const challenger = this.links.get(fromId)
          if (challenger?.data?.open) {
            this.send(challenger.data, { type: 'rps-decline', matchId: msg.matchId })
          }
          return
        }
        this.clearRpsTimer()
        this.rpsDuel = {
          matchId: msg.matchId,
          status: 'incoming-invite',
          opponentId: fromId,
          opponentName: fromName,
          round: 1,
          myScore: 0,
          opponentScore: 0,
          myChoice: null,
          opponentChoice: null,
          opponentLockedIn: false,
          roundWinner: null,
          matchWinner: null,
        }
        playUiSfx('message')
        this.cb.onRpsChange({ ...this.rpsDuel })
        return
      }
      case 'rps-accept': {
        if (!this.rpsDuel || this.rpsDuel.matchId !== msg.matchId || this.rpsDuel.opponentId !== fromId) return
        this.rpsDuel.status = 'playing'
        playUiSfx('join')
        this.cb.onRpsChange({ ...this.rpsDuel })
        return
      }
      case 'rps-decline': {
        if (!this.rpsDuel || this.rpsDuel.matchId !== msg.matchId || this.rpsDuel.opponentId !== fromId) return
        this.clearRpsTimer()
        this.rpsDuel = null
        this.cb.onRpsChange(null)
        this.toast('info', `${fromName} recusou o desafio de Pedra, Papel e Tesoura.`)
        return
      }
      case 'rps-move': {
        const duel = this.rpsDuel
        if (!duel || duel.matchId !== msg.matchId || duel.opponentId !== fromId) return
        if (duel.status !== 'playing' || msg.round !== duel.round) return
        duel.opponentChoice = msg.choice
        duel.opponentLockedIn = true
        if (duel.myChoice) {
          this.resolveRpsRound()
        } else {
          // Mantém opponentChoice oculto na UI até o jogador local escolher
          this.cb.onRpsChange({ ...duel, opponentChoice: null })
        }
        return
      }
      case 'rps-rematch': {
        const duel = this.rpsDuel
        if (!duel || duel.matchId !== msg.matchId || duel.opponentId !== fromId) return
        this.clearRpsTimer()
        duel.status = 'playing'
        duel.round = 1
        duel.myScore = 0
        duel.opponentScore = 0
        duel.myChoice = null
        duel.opponentChoice = null
        duel.opponentLockedIn = false
        duel.roundWinner = null
        duel.matchWinner = null
        playUiSfx('join')
        this.cb.onRpsChange({ ...duel })
        return
      }
      case 'rps-close': {
        if (!this.rpsDuel || this.rpsDuel.matchId !== msg.matchId || this.rpsDuel.opponentId !== fromId) return
        this.clearRpsTimer()
        this.rpsDuel = null
        this.cb.onRpsChange(null)
        this.toast('info', `${fromName} fechou o duelo.`)
        return
      }
      default:
        return
    }
  }

  private resolveRpsRound(): void {
    const duel = this.rpsDuel
    if (!duel || !duel.myChoice || !duel.opponentChoice) return
    const a = duel.myChoice
    const b = duel.opponentChoice
    let winner: 'me' | 'opponent' | 'draw' = 'draw'
    if (a !== b) {
      const aWins =
        (a === 'rock' && b === 'scissors') ||
        (a === 'paper' && b === 'rock') ||
        (a === 'scissors' && b === 'paper')
      winner = aWins ? 'me' : 'opponent'
    }

    if (winner === 'me') duel.myScore++
    else if (winner === 'opponent') duel.opponentScore++

    duel.roundWinner = winner
    duel.status = 'round-reveal'
    this.cb.onRpsChange({ ...duel })

    this.clearRpsTimer()
    this.rpsRevealTimer = window.setTimeout(() => {
      this.rpsRevealTimer = null
      const current = this.rpsDuel
      if (!current || current.status !== 'round-reveal') return
      if (current.myScore >= 2 || current.opponentScore >= 2) {
        current.status = 'finished'
        current.matchWinner = current.myScore >= 2 ? 'me' : 'opponent'
      } else {
        current.round++
        current.status = 'playing'
        current.myChoice = null
        current.opponentChoice = null
        current.opponentLockedIn = false
        current.roundWinner = null
      }
      this.cb.onRpsChange({ ...current })
    }, 2100)
  }

  private handleHostTrioAction(actorId: string, action: TrioAction): void {
    if (!this.trioState || this.trioState.hostId !== this.local.peerId) return
    const { next, needsDelayResolution } = applyTrioAction(this.trioState, actorId, action)
    if (next === this.trioState) return

    this.clearTrioTimers()
    this.trioState = next
    this.broadcastTrioState(next)
    this.cb.onTrioChange(next)

    if (needsDelayResolution) {
      this.trioResolveTimer = window.setTimeout(() => {
        this.trioResolveTimer = null
        if (!this.trioState || this.trioState.hostId !== this.local.peerId) return
        const resolved = resolveTrioTurnAfterDelay(this.trioState)
        this.trioState = resolved
        this.broadcastTrioState(resolved)
        this.cb.onTrioChange(resolved)
        this.scheduleTrioBotIfNeeded()
      }, 2000)
    } else {
      this.scheduleTrioBotIfNeeded()
    }
  }

  private scheduleTrioBotIfNeeded(): void {
    const state = this.trioState
    if (!state || state.hostId !== this.local.peerId || state.phase !== 'playing') return
    const current = state.players[state.turnIndex]
    if (!current || current.peerId !== BOT_PEER_ID) return

    this.trioBotTimer = window.setTimeout(() => {
      this.trioBotTimer = null
      if (!this.trioState || this.trioState.phase !== 'playing') return
      const botAction = chooseBotTrioAction(this.trioState)
      if (botAction) this.handleHostTrioAction(BOT_PEER_ID, botAction)
    }, 1100)
  }

  private broadcastTrioState(state: TrioGameState | null): void {
    this.broadcastMsg({ type: 'game-state', state })
  }

  private broadcastMsg(msg: PeerMessage): void {
    for (const link of this.links.values()) {
      if (link.data?.open) this.send(link.data, msg)
    }
  }

  /**
   * Abre o DataConnection dedicado a arquivos em modo RAW (`serialization: 'raw'`),
   * sem BinaryPack do PeerJS, garantindo que ArrayBuffers de 16 KB cheguem intactos.
   */
  private openFileChannel(peerId: string): DataConnection | null {
    const peer = this.peer
    if (this.destroyed || !peer || peer.destroyed || peer.disconnected) return null
    return (
      peer.connect(peerId, {
        reliable: true,
        serialization: 'raw',
        metadata: { channel: FILES_CHANNEL, name: this.local.name },
      }) ?? null
    )
  }

  /** Chrome 141+ suporta remover o áudio do próprio documento da captura de sistema. */
  private supportsOwnAudioRestriction(): boolean {
    const supported =
      typeof navigator !== 'undefined'
        ? (navigator?.mediaDevices?.getSupportedConstraints?.() as Record<string, boolean> | undefined)
        : undefined
    return !!supported?.restrictOwnAudio
  }

  private send(conn: DataConnection, msg: PeerMessage): void {
    try {
      if (conn.open) void conn.send(msg)
    } catch (err) {
      console.warn('[WebRTC] send', err)
    }
  }

  private broadcastState(): void {
    const msg: PeerMessage = {
      type: 'state',
      muted: this.local.muted,
      sharing: !!this.screenStream,
      hasCamera: !!this.cameraStream,
    }
    for (const link of this.links.values()) {
      if (link.data) this.send(link.data, msg)
    }
  }

  private toast(kind: ToastKind, message: string): void {
    this.cb.onToast(kind, message)
  }

  private reportDiagnostic(reason: string): void {
    this.cb.onDiagnosticError?.(reason)
  }

  private readonly handleUnload = () => this.leave()

  private emit(): void {
    if (this.destroyed) return
    const participants = [...this.links.values()]
      .filter((l) => l.visible || l.greeted)
      .map((l) => ({ ...l.info }))
    this.cb.onChange({
      status: this.status,
      room: this.room,
      ownerId: this.ownerId,
      local: {
        ...this.local,
        isMuted: this.local.muted,
        hasMicrophone: this.local.micAvailable,
        listenerMode: !this.local.micAvailable,
        screenStream: this.screenStream,
        cameraStream: this.cameraStream,
        cameraEnabled: !!this.cameraStream,
      },
      participants,
      voiceStreams: { ...this.voiceStreams },
      screenStreams: { ...this.screenStreams },
      localCameraStream: this.cameraStream,
      cameraStreams: { ...this.cameraStreams },
    })
  }
}
