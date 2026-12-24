import { useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Dices,
  DoorOpen,
  Download,
  Eye,
  EyeOff,
  Headphones,
  Link2,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react'
import { LobbyRooms } from './LobbyRooms'
import { useAppUpdater } from '../hooks/useAppUpdater'
import { useActiveRooms } from '../hooks/usePresence'
import {
  buildRoomLink,
  copyToClipboard,
  detectCapabilities,
  getRoomFromUrl,
  hasRoomInUrl,
  randomRoomName,
  safeLocalGet,
  safeLocalSet,
  slugifyRoom,
} from '../lib/utils'
import {
  MAX_ROOM_NAME_LENGTH,
  MAX_USERNAME_LENGTH,
  sanitizeRoomDisplayName,
  sanitizeUsername,
} from '../utils/sanitize'
import type { ToastKind } from '../types'

const NICK_KEY = 'discordia:nickname'

type LobbyMode = 'create' | 'browse'

interface LobbyProps {
  joining: boolean
  onJoin: (name: string, room: string, displayName?: string, password?: string) => void
  onToast: (kind: ToastKind, message: string) => void
}

export function Lobby({ joining, onJoin, onToast }: LobbyProps) {
  const updater = useAppUpdater()
  const isElectron = updater.isElectron
  const [nickname, setNickname] = useState(() => safeLocalGet(NICK_KEY) ?? '')
  const [roomName, setRoomName] = useState(() => getRoomFromUrl() || randomRoomName())
  const [isInvited] = useState(() => hasRoomInUrl())
  const [mode, setMode] = useState<LobbyMode>('create')
  const [copied, setCopied] = useState(false)
  const [roomPassword, setRoomPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const caps = useMemo(() => detectCapabilities(), [])
  const activeRooms = useActiveRooms(true)
  const slug = slugifyRoom(roomName)
  const link = slug ? buildRoomLink(slug) : ''
  const hasNickname = nickname.trim().length > 0
  const canJoin = hasNickname && slug.length > 0 && !joining

  useEffect(() => {
    const onLocationChange = () => {
      const fromUrl = getRoomFromUrl()
      if (fromUrl) {
        setRoomName(fromUrl)
        setMode('create')
      }
    }
    window.addEventListener('hashchange', onLocationChange)
    window.addEventListener('popstate', onLocationChange)
    return () => {
      window.removeEventListener('hashchange', onLocationChange)
      window.removeEventListener('popstate', onLocationChange)
    }
  }, [])

  const handleCopy = async () => {
    if (!link) return
    const ok = await copyToClipboard(link)
    if (ok) {
      setCopied(true)
      onToast('success', 'Link da sala copiado! Envie para seus amigos.')
      window.setTimeout(() => setCopied(false), 1800)
    } else {
      onToast('error', 'Não foi possível copiar o link automaticamente.')
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!canJoin) return
    const cleanNick = sanitizeUsername(nickname)
    safeLocalSet(NICK_KEY, cleanNick)
    const displayName = sanitizeRoomDisplayName(roomName) || slug
    onJoin(cleanNick, slug, displayName, roomPassword.trim() || undefined)
  }

  const handleSelectActiveRoom = (targetSlug: string, displayName: string) => {
    if (!nickname.trim()) {
      onToast('warning', 'Digite seu apelido antes de entrar na sala.')
      return
    }
    const cleanNick = sanitizeUsername(nickname)
    safeLocalSet(NICK_KEY, cleanNick)
    onJoin(cleanNick, targetSlug, sanitizeRoomDisplayName(displayName) || targetSlug)
  }

  return (
    <div className="relative flex min-h-full items-center justify-center overflow-hidden bg-dc-darkest px-4 py-10">
      {/* Fundo animado */}
      <div className="pointer-events-none absolute inset-0" aria-hidden="true">
        <div className="absolute -left-32 -top-32 h-[28rem] w-[28rem] animate-float rounded-full bg-dc-brand/25 blur-[110px]" />
        <div
          className="absolute -bottom-40 -right-24 h-[32rem] w-[32rem] animate-float rounded-full bg-fuchsia-500/15 blur-[120px]"
          style={{ animationDelay: '-4s' }}
        />
        <div
          className="absolute left-1/2 top-1/3 h-72 w-72 animate-float rounded-full bg-cyan-400/10 blur-[100px]"
          style={{ animationDelay: '-2s' }}
        />
        <div className="absolute inset-0 bg-[radial-gradient(rgba(255,255,255,0.05)_1px,transparent_1px)] [background-size:22px_22px] [mask-image:radial-gradient(ellipse_at_center,black_30%,transparent_75%)]" />
      </div>

      <main className="relative z-10 w-full max-w-md animate-fade-up overflow-hidden rounded-2xl border border-white/5 bg-dc-dark/90 shadow-2xl shadow-black/60 backdrop-blur-xl">
        <section className="p-7 sm:p-8">
          <div className="mb-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-dc-brand-soft to-dc-brand-hover shadow-lg shadow-dc-brand/30">
                <Headphones size={22} className="text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-extrabold tracking-tight text-dc-header">Discordia</h1>
                <span className="font-mono text-[10px] text-dc-faint">v{updater.appVersion}</span>
              </div>
            </div>

            {isElectron ? (
              <button
                type="button"
                disabled={updater.state.status === 'checking' || updater.state.status === 'downloading'}
                onClick={() => void updater.checkForUpdates()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-dc-darkest px-2.5 py-1.5 text-[11px] font-semibold text-dc-muted transition hover:border-dc-brand/50 hover:text-white disabled:opacity-50"
                title="Verificar atualizações do aplicativo"
              >
                <RefreshCw size={12} className={updater.state.status === 'checking' ? 'animate-spin' : ''} />
                <span>
                  {updater.state.status === 'checking'
                    ? 'Verificando...'
                    : updater.state.status === 'up-to-date'
                      ? 'Atualizado'
                      : 'Atualizações'}
                </span>
              </button>
            ) : (
              <a
                href="https://github.com/Pancheski/discordia/releases/latest/download/Discordia-Setup.exe"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-dc-brand/40 bg-dc-brand/15 px-3 py-1.5 text-xs font-bold text-dc-brand-soft shadow-sm transition hover:bg-dc-brand hover:text-white"
                title="Baixar instalador oficial para Windows (.exe)"
              >
                <Download size={14} />
                <span>Baixar App</span>
              </a>
            )}
          </div>

          {isInvited && (
            <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-dc-brand/30 bg-dc-brand/10 p-3 text-xs leading-relaxed text-dc-text animate-fade-up">
              <Sparkles size={16} className="mt-0.5 shrink-0 text-dc-brand-soft" />
              <span>
                Você recebeu um convite para a sala <strong className="font-semibold text-white">#{slug}</strong>. Escolha seu
                apelido abaixo para entrar na chamada!
              </span>
            </div>
          )}

          {/* Campo Apelido (comum às duas opções) */}
          <div className="mb-5">
            <label htmlFor="nickname-input" className="dc-label">
              Apelido <span className="text-dc-red">*</span>
            </label>
            <input
              id="nickname-input"
              className="dc-input"
              placeholder="Como seus amigos te chamam?"
              value={nickname}
              maxLength={MAX_USERNAME_LENGTH}
              autoComplete="nickname"
              autoFocus={!nickname}
              onChange={(e) => setNickname(e.target.value)}
            />
          </div>

          {/* Seletor de modo: Criar Nova Sala vs Entrar em Sala Ativa */}
          {activeRooms.kind !== 'off' && (
            <div className="mb-5 grid grid-cols-2 gap-1.5 rounded-lg bg-dc-darkest p-1">
              <button
                id="tab-create-room"
                type="button"
                onClick={() => setMode('create')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-md py-2 text-xs font-semibold transition ${
                  mode === 'create' ? 'bg-dc-brand text-white shadow' : 'text-dc-muted hover:text-dc-text'
                }`}
              >
                <Plus size={15} /> Criar Nova Sala
              </button>
              <button
                id="tab-active-rooms"
                type="button"
                onClick={() => setMode('browse')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-md py-2 text-xs font-semibold transition ${
                  mode === 'browse' ? 'bg-dc-brand text-white shadow' : 'text-dc-muted hover:text-dc-text'
                }`}
              >
                <DoorOpen size={15} /> Salas Ativas
                {activeRooms.rooms.length > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[10px] font-bold ${
                      mode === 'browse' ? 'bg-white text-dc-brand' : 'bg-dc-green text-white'
                    }`}
                  >
                    {activeRooms.rooms.length}
                  </span>
                )}
              </button>
            </div>
          )}

          {mode === 'create' ? (
            <form onSubmit={handleSubmit} className="space-y-5" noValidate>
              <div>
                <label htmlFor="room-input" className="dc-label">
                  Nome da sala <span className="text-dc-red">*</span>
                </label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-lg font-semibold text-dc-faint">
                      #
                    </span>
                    <input
                      id="room-input"
                      className="dc-input pl-7"
                      placeholder="sala-dos-amigos"
                      value={roomName}
                      maxLength={MAX_ROOM_NAME_LENGTH}
                      onChange={(e) => setRoomName(e.target.value)}
                    />
                  </div>
                  <button
                    id="random-room-button"
                    type="button"
                    onClick={() => setRoomName(randomRoomName())}
                    className="dc-btn-ghost px-3"
                    title="Gerar nome aleatório"
                    aria-label="Gerar nome de sala aleatório"
                  >
                    <Dices size={18} />
                  </button>
                </div>
                {slug && slug !== roomName && (
                  <p className="mt-1.5 text-xs text-dc-muted">
                    ID da sala: <span className="font-mono text-dc-text">{slug}</span>
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="room-password-create" className="dc-label">
                  Senha da Sala <span className="font-normal normal-case text-dc-faint">(opcional)</span>
                </label>
                <div className="relative">
                  <Lock
                    size={15}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dc-faint"
                  />
                  <input
                    id="room-password-create"
                    type={showPassword ? 'text' : 'password'}
                    className="dc-input pl-9 pr-10"
                    placeholder="Deixe em branco para uma sala aberta"
                    value={roomPassword}
                    maxLength={128}
                    autoComplete="new-password"
                    onChange={(e) => setRoomPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-dc-muted transition hover:text-dc-text"
                    aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                    title={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                {roomPassword.trim() && (
                  <p className="mt-1.5 text-xs text-dc-muted">
                    🔒 Sala privada: quem receber o link precisará da senha. Ela não é salva em texto puro.
                  </p>
                )}
              </div>

              <div>
                <span className="dc-label">Convite</span>
                <div className="flex items-center gap-2 rounded-md bg-dc-darkest p-1.5 pl-3">
                  <Link2 size={16} className="shrink-0 text-dc-faint" />
                  <span className="flex-1 truncate font-mono text-xs text-dc-muted" title={link}>
                    {link || 'Digite um nome de sala'}
                  </span>
                  <button
                    id="copy-link-button"
                    type="button"
                    onClick={handleCopy}
                    disabled={!link}
                    className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold transition disabled:opacity-40 ${
                      copied ? 'bg-dc-green text-white' : 'bg-dc-brand text-white hover:bg-dc-brand-hover'
                    }`}
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                    {copied ? 'Copiado' : 'Copiar'}
                  </button>
                </div>
              </div>

              <button id="join-button" type="submit" disabled={!canJoin} className="dc-btn-primary w-full py-3 text-[15px]">
                {joining ? (
                  <>
                    <LoaderCircle size={18} className="animate-spin" /> Conectando…
                  </>
                ) : (
                  <>
                    Entrar na sala <ArrowRight size={18} />
                  </>
                )}
              </button>
            </form>
          ) : (
            <LobbyRooms
              state={activeRooms}
              joining={joining}
              canEnter={hasNickname}
              onSelectRoom={handleSelectActiveRoom}
              onSwitchToCreate={() => setMode('create')}
            />
          )}

          {/* Avisos de compatibilidade */}
          <div className="mt-5 space-y-2">
            {!caps.secureContext && (
              <Warning>
                Página fora de contexto seguro. Microfone e WebRTC exigem <b>HTTPS</b> ou <b>localhost</b>.
              </Warning>
            )}
            {caps.secureContext && !caps.webRTC && (
              <Warning>Este navegador não expôs suporte a WebRTC (RTCPeerConnection).</Warning>
            )}
            {caps.secureContext && !caps.microphone && (
              <Warning>
                <b>Modo Ouvinte / TV:</b> nenhum microfone detectado neste navegador. Você entrará normalmente para
                ouvir os amigos, assistir telas e usar controle no Remote Play.
              </Warning>
            )}
            {caps.secureContext && !caps.screenShare && (
              <Warning>
                Compartilhamento de tela indisponível neste dispositivo (comum em Smart TVs e celulares). Você ainda
                pode assistir às transmissões em tela cheia.
              </Warning>
            )}
          </div>
        </section>
      </main>
    </div>
  )
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-dc-yellow/25 bg-dc-yellow/10 p-2.5 text-xs leading-relaxed text-dc-yellow">
      <AlertTriangle size={14} className="mt-0.5 shrink-0" />
      <span>{children}</span>
    </div>
  )
}
