import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Download, RefreshCw, ShieldAlert, X } from 'lucide-react'
import { Lobby } from './components/Lobby'
import { Modal } from './components/Modal'
import { RoomPasswordModal } from './components/RoomPasswordModal'
import { RoomView } from './components/RoomView'
import { TitleBar } from './components/TitleBar'
import { Toasts } from './components/Toasts'
import { useAppUpdater } from './hooks/useAppUpdater'
import { useRoom } from './hooks/useRoom'
import { useRoomSignaling } from './hooks/useRoomSignaling'
import { getPresence } from './lib/presence'
import { detectCapabilities, slugifyRoom } from './lib/utils'
import { clearStoredRoomHash, getStoredRoomHash, hashRoomPassword, safeEqualHash, storeRoomHash } from './utils/crypto'

interface JoinRequest {
  name: string
  room: string
  displayName: string
}

interface PendingPasswordJoin extends JoinRequest {
  passwordHash: string | null
}

export default function App() {
  const [kickedNoticeOpen, setKickedNoticeOpen] = useState(false)
  const handleKicked = useCallback(() => {
    setKickedNoticeOpen(true)
    if (window.location.search) {
      history.replaceState(null, '', window.location.pathname)
    }
  }, [])
  const controller = useRoom(handleKicked)
  const {
    snapshot,
    toasts,
    dismissToast,
    pushToast,
    join,
    diagnosticError,
    reportDiagnosticError,
    dismissDiagnosticError,
  } = controller
  const [joining, setJoining] = useState(false)
  const [roomDisplayName, setRoomDisplayName] = useState<string | undefined>(undefined)
  const [pendingJoin, setPendingJoin] = useState<PendingPasswordJoin | null>(null)
  const caps = useMemo(() => detectCapabilities(), [])

  // Captura erros globais inesperados em navegadores sem DevTools (ex.: Tizen / Smart TV)
  useEffect(() => {
    const onGlobalError = (event: ErrorEvent) => {
      const msg = event.message || (event.error instanceof Error ? event.error.message : '')
      if (!msg || /ResizeObserver loop/i.test(msg)) return
      reportDiagnosticError(`Erro no navegador: ${msg}`)
    }
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason
      const msg =
        reason instanceof Error
          ? `${reason.name}: ${reason.message}`
          : typeof reason === 'string'
            ? reason
            : ''
      if (!msg || /AbortError/i.test(msg)) return
      reportDiagnosticError(`Falha assíncrona: ${msg}`)
    }
    window.addEventListener('error', onGlobalError)
    window.addEventListener('unhandledrejection', onUnhandledRejection)
    return () => {
      window.removeEventListener('error', onGlobalError)
      window.removeEventListener('unhandledrejection', onUnhandledRejection)
    }
  }, [reportDiagnosticError])

  useRoomSignaling(snapshot, roomDisplayName)

  /** Entrada efetiva: só aqui PeerJS, microfone e presença são inicializados. */
  const enterRoom = useCallback(
    async ({ name, room, displayName }: JoinRequest) => {
      setJoining(true)
      setRoomDisplayName(displayName)
      try {
        const ok = await join(name, room)
        if (ok) {
          const targetUrl = `?room=${encodeURIComponent(room)}`
          if (window.location.search !== targetUrl) {
            history.replaceState(null, '', targetUrl)
          }
        }
      } catch (err) {
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        const msg = `Erro ao iniciar sala: ${detail}`
        reportDiagnosticError(msg)
        pushToast('error', msg)
      } finally {
        setJoining(false)
      }
    },
    [join, pushToast, reportDiagnosticError],
  )

  /**
   * Portão de segurança: valida a senha da sala ANTES de chamar `join()`.
   * Cobre o Lobby (criar / salas ativas) e links diretos (`/?room=...`), pois todos passam por aqui.
   */
  const handleJoin = useCallback(
    async (name: string, rawRoom: string, displayName?: string, password?: string) => {
      const room = slugifyRoom(rawRoom)
      if (!room) {
        pushToast('error', 'Nome de sala inválido. Use letras e números.')
        return
      }
      const request: JoinRequest = { name, room, displayName: displayName ?? room }
      const newPassword = password?.trim() ?? ''

      setJoining(true)
      try {
        const presence = getPresence()
        const meta = await presence.getRoomSecurity(room)

        // 1) Sala ativa e protegida → exige hash válido (sessão ou senha digitada)
        if (meta.active && meta.hasPassword) {
          const expected = meta.passwordHash
          if (newPassword && expected) {
            const typedHash = await hashRoomPassword(room, newPassword)
            if (safeEqualHash(typedHash, expected)) {
              storeRoomHash(room, typedHash)
              setJoining(false)
              await enterRoom(request)
              return
            }
          }
          const stored = getStoredRoomHash(room)
          if (stored && expected && safeEqualHash(stored, expected)) {
            setJoining(false)
            await enterRoom(request)
            return
          }
          if (stored) clearStoredRoomHash(room) // senha da sala mudou
          setJoining(false)
          setPendingJoin({ ...request, passwordHash: expected })
          return
        }

        // 2) Sala ativa e aberta → não permite "sequestrar" a sala colocando senha
        if (meta.active) {
          if (newPassword) {
            setJoining(false)
            pushToast('error', `Já existe uma sala aberta chamada #${room}. Escolha outro nome para criar uma sala privada.`)
            return
          }
          setJoining(false)
          await enterRoom(request)
          return
        }

        // 3) Sala nova (ou registro abandonado) → registra o hash (ou limpa senha antiga)
        if (newPassword) {
          const hash = await hashRoomPassword(room, newPassword)
          await presence.setRoomPassword(room, request.displayName, hash)
          storeRoomHash(room, hash) // o criador entra direto, inclusive após F5
        } else {
          if (meta.hasPassword) await presence.setRoomPassword(room, request.displayName, null)
          clearStoredRoomHash(room)
        }
        setJoining(false)
        await enterRoom(request)
      } catch (err) {
        console.warn('[discordia] falha ao validar segurança da sala', err)
        setJoining(false)
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        const msg = `Não foi possível verificar a sala (${detail}).`
        reportDiagnosticError(msg)
        pushToast('error', msg)
      }
    },
    [enterRoom, pushToast, reportDiagnosticError],
  )

  const handlePasswordSubmit = useCallback(
    async (password: string): Promise<boolean> => {
      if (!pendingJoin) return false
      const { passwordHash, ...request } = pendingJoin
      if (!passwordHash) return false
      const typedHash = await hashRoomPassword(request.room, password)
      if (!safeEqualHash(typedHash, passwordHash)) return false
      storeRoomHash(request.room, typedHash)
      setPendingJoin(null)
      void enterRoom(request)
      return true
    },
    [pendingJoin, enterRoom],
  )

  const inRoom = snapshot?.status === 'connected'
  const updater = useAppUpdater()
  const showUpdateBanner =
    updater.isElectron &&
    (updater.state.status === 'available' ||
      updater.state.status === 'downloading' ||
      updater.state.status === 'downloaded' ||
      updater.isErrorVisible)

  return (
    <div className="flex h-full flex-col overflow-hidden bg-dc-darkest">
      <TitleBar />
      {showUpdateBanner && (
        <div className="z-40 flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#18191c] px-4 py-2 text-xs text-dc-text shadow-md">
          {(updater.state.status === 'available' || updater.state.status === 'downloading') && (
            <>
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <Download size={15} className="shrink-0 animate-bounce text-dc-brand-soft" />
                <span className="truncate font-medium text-white">
                  Baixando atualização{updater.state.version ? ` v${updater.state.version}` : ''}…{' '}
                  <strong className="font-mono text-dc-brand-soft">{updater.state.percent ?? 0}%</strong>
                </span>
                <div className="hidden h-1.5 w-36 overflow-hidden rounded-full bg-white/10 sm:block">
                  <div
                    className="h-full bg-dc-brand transition-all duration-200"
                    style={{ width: `${Math.max(2, updater.state.percent ?? 0)}%` }}
                  />
                </div>
              </div>
            </>
          )}

          {updater.state.status === 'downloaded' && (
            <>
              <div className="flex min-w-0 items-center gap-2">
                <RefreshCw size={15} className="shrink-0 text-emerald-400" />
                <span className="font-semibold text-white">
                  Nova versão{updater.state.version ? ` v${updater.state.version}` : ''} baixada e pronta para aplicar.
                </span>
              </div>
              <button
                type="button"
                onClick={updater.installUpdate}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-dc-green px-3 py-1.5 text-xs font-extrabold text-white shadow transition hover:brightness-110"
              >
                <RefreshCw size={13} />
                <span>Atualizar e Reiniciar</span>
              </button>
            </>
          )}

          {updater.isErrorVisible && (
            <>
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <AlertTriangle size={15} className="shrink-0 text-amber-400" />
                <span className="truncate text-amber-100" title={updater.state.message}>
                  {updater.state.message || 'Não foi possível concluir a atualização automática.'}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {updater.state.manualDownloadUrl && (
                  <button
                    type="button"
                    onClick={() => void updater.openManualDownload(updater.state.manualDownloadUrl)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-dc-brand px-3 py-1 text-[11px] font-bold text-white transition hover:bg-dc-brand-hover"
                  >
                    <Download size={12} />
                    <span>
                      Baixar Manualmente{updater.state.version ? ` (v${updater.state.version})` : ''}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={updater.dismissError}
                  className="rounded p-1 text-dc-muted transition hover:bg-white/10 hover:text-white"
                  aria-label="Fechar aviso de atualização"
                >
                  <X size={14} />
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {diagnosticError && (
        <div
          role="alert"
          className="z-50 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-dc-red/50 bg-rose-950/90 px-4 py-2 text-xs text-rose-100 shadow-md"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-300" />
            <div className="min-w-0 leading-snug">
              <span className="font-bold text-white">Diagnóstico na Tela: </span>
              <span className="break-words font-mono text-[11px] text-rose-100">{diagnosticError}</span>
              <span className="ml-2 inline-block rounded bg-black/40 px-1.5 py-0.5 font-mono text-[10px] text-rose-200/80">
                {caps.secureContext ? 'HTTPS' : 'HTTP'} · WebRTC:{caps.webRTC ? 'OK' : 'AUSENTE'} · Mic:
                {caps.microphone ? 'API' : 'Ouvinte'}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={dismissDiagnosticError}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-white/10 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-white/20"
            aria-label="Fechar diagnóstico"
          >
            <X size={13} />
            <span>Fechar</span>
          </button>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {inRoom && snapshot ? (
          <RoomView snapshot={snapshot} controller={controller} />
        ) : (
          <Lobby joining={joining} onJoin={handleJoin} onToast={pushToast} />
        )}
      </div>
      {pendingJoin && (
        <RoomPasswordModal
          key={pendingJoin.room}
          open
          roomName={pendingJoin.displayName}
          onSubmit={handlePasswordSubmit}
          onCancel={() => setPendingJoin(null)}
        />
      )}
      <Modal
        open={kickedNoticeOpen}
        onClose={() => setKickedNoticeOpen(false)}
        labelledBy="kicked-notice-title"
        widthClass="max-w-sm"
        icon={<ShieldAlert size={20} className="text-dc-red" />}
        title="Você foi removido da sala"
        footer={
          <button
            type="button"
            onClick={() => setKickedNoticeOpen(false)}
            className="dc-btn-primary px-4 py-2 text-sm"
          >
            Voltar ao Lobby
          </button>
        }
      >
        <p className="text-sm leading-relaxed text-dc-muted">
          O criador da sala removeu você da chamada e suas conexões de voz e vídeo foram encerradas.
        </p>
      </Modal>
      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  )
}
