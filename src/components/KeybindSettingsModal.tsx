import { useEffect, useState } from 'react'
import { Check, Download, Keyboard, Mic, RefreshCw, RotateCcw, Settings, Video, VolumeX } from 'lucide-react'
import { Modal } from './Modal'
import { useAppUpdater } from '../hooks/useAppUpdater'
import {
  DEFAULT_KEYBINDS,
  eventToAccelerator,
  formatAcceleratorDisplay,
  loadSavedKeybinds,
  saveKeybinds,
  type KeybindShortcuts,
} from '../lib/keybinds'
import { safeLocalGet, safeLocalSet } from '../lib/utils'

interface MediaDeviceInfoItem {
  deviceId: string
  label: string
}

interface KeybindSettingsModalProps {
  open: boolean
  onClose: () => void
  onSave?: (shortcuts: KeybindShortcuts) => void
  onSwitchMicrophone?: (deviceId: string) => void
  onSwitchCamera?: (deviceId: string) => void
}

export function KeybindSettingsModal({
  open,
  onClose,
  onSave,
  onSwitchMicrophone,
  onSwitchCamera,
}: KeybindSettingsModalProps) {
  const [keybinds, setKeybinds] = useState<KeybindShortcuts>(loadSavedKeybinds)
  const [listeningAction, setListeningAction] = useState<'toggleMute' | 'toggleDeafen' | null>(null)
  const [prevOpen, setPrevOpen] = useState(open)
  const isElectron = typeof window !== 'undefined' && Boolean(window.electron?.isElectron)
  const updater = useAppUpdater()

  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfoItem[]>([])
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfoItem[]>([])
  const [selectedAudioId, setSelectedAudioId] = useState<string>(() =>
    safeLocalGet('discordia:selected-microphone') || '',
  )
  const [selectedVideoId, setSelectedVideoId] = useState<string>(() =>
    safeLocalGet('discordia:selected-camera') || '',
  )

  useEffect(() => {
    if (!open) return
    const enumerate = async () => {
      try {
        const md = typeof navigator !== 'undefined' ? navigator?.mediaDevices : undefined
        if (!md?.enumerateDevices) return
        const devs = await md.enumerateDevices()
        const mics = devs
          .filter((d) => d.kind === 'audioinput')
          .map((d, i) => ({
            deviceId: d.deviceId,
            label: d.label || `Microfone ${i + 1}`,
          }))
        const cams = devs
          .filter((d) => d.kind === 'videoinput')
          .map((d, i) => ({
            deviceId: d.deviceId,
            label: d.label || `Câmera ${i + 1}`,
          }))
        setAudioDevices(mics)
        setVideoDevices(cams)
      } catch (err) {
        console.warn('[Dispositivos] Falha ao enumerar dispositivos:', err)
      }
    }
    void enumerate()
  }, [open])

  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setKeybinds(loadSavedKeybinds())
      setListeningAction(null)
      setSelectedAudioId(safeLocalGet('discordia:selected-microphone') || '')
      setSelectedVideoId(safeLocalGet('discordia:selected-camera') || '')
    }
  }

  const handleSelectAudio = (id: string) => {
    setSelectedAudioId(id)
    safeLocalSet('discordia:selected-microphone', id)
    onSwitchMicrophone?.(id)
  }

  const handleSelectVideo = (id: string) => {
    setSelectedVideoId(id)
    safeLocalSet('discordia:selected-camera', id)
    onSwitchCamera?.(id)
  }

  useEffect(() => {
    if (!listeningAction) return

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape') {
        setListeningAction(null)
        return
      }

      const accel = eventToAccelerator(e)
      if (accel) {
        const next = { ...keybinds, [listeningAction]: accel }
        setKeybinds(next)
        saveKeybinds(next)
        setListeningAction(null)
        if (isElectron && window.electron?.registerGlobalShortcuts) {
          window.electron.registerGlobalShortcuts(next)
        }
        onSave?.(next)
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [listeningAction, keybinds, isElectron, onSave])

  const handleReset = () => {
    setKeybinds(DEFAULT_KEYBINDS)
    saveKeybinds(DEFAULT_KEYBINDS)
    setListeningAction(null)
    if (isElectron && window.electron?.registerGlobalShortcuts) {
      window.electron.registerGlobalShortcuts(DEFAULT_KEYBINDS)
    }
    onSave?.(DEFAULT_KEYBINDS)
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        setListeningAction(null)
        onClose()
      }}
      labelledBy="keybind-settings-title"
      widthClass="max-w-md"
      icon={
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-dc-brand/20 text-dc-brand-soft">
          <Keyboard size={18} />
        </span>
      }
      title="Configurações e Atalhos"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-dc-muted transition hover:bg-white/5 hover:text-white"
          >
            <RotateCcw size={13} />
            <span>Restaurar Padrão</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setListeningAction(null)
              onClose()
            }}
            className="dc-btn-primary px-4 py-1.5 text-xs"
          >
            <Check size={14} />
            <span>Concluído</span>
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Seletor de Câmera e Microfone */}
        <div className="space-y-3 rounded-xl border border-white/10 bg-dc-darkest p-3">
          <div className="flex items-center gap-2 border-b border-white/5 pb-2">
            <Settings size={15} className="text-dc-brand-soft" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">Dispositivos de Entrada</span>
          </div>

          <div className="space-y-2.5">
            <div>
              <label htmlFor="select-camera-device" className="flex items-center gap-1.5 text-xs font-semibold text-white/90 mb-1">
                <Video size={14} className="text-emerald-400" />
                <span>Webcam / Câmera:</span>
              </label>
              <select
                id="select-camera-device"
                value={selectedVideoId}
                onChange={(e) => handleSelectVideo(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-dc-darker px-3 py-2 text-xs font-medium text-white transition focus:border-dc-brand focus:outline-none"
              >
                <option value="">Câmera padrão do sistema</option>
                {videoDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="select-mic-device" className="flex items-center gap-1.5 text-xs font-semibold text-white/90 mb-1">
                <Mic size={14} className="text-dc-brand-soft" />
                <span>Microfone:</span>
              </label>
              <select
                id="select-mic-device"
                value={selectedAudioId}
                onChange={(e) => handleSelectAudio(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-dc-darker px-3 py-2 text-xs font-medium text-white transition focus:border-dc-brand focus:outline-none"
              >
                <option value="">Microfone padrão do sistema</option>
                {audioDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {isElectron && (
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-950/20 px-3 py-2 text-[11px] text-emerald-200">
            <span className="font-semibold">Atalhos Globais Ativos:</span> funcionam em segundo plano mesmo com jogos em tela cheia.
          </div>
        )}

        <div className="space-y-3">
          {/* Toggle Mute */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/5 bg-dc-darkest p-3">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5 text-dc-text">
                <Mic size={16} />
              </span>
              <div>
                <p className="text-xs font-bold text-white">Mutar Microfone</p>
                <p className="text-[11px] text-dc-muted">Alterna o microfone local</p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setListeningAction('toggleMute')}
              className={`min-w-28 rounded-lg px-3 py-2 text-center font-mono text-xs font-bold transition ${
                listeningAction === 'toggleMute'
                  ? 'border border-dc-brand bg-dc-brand text-white shadow animate-pulse'
                  : 'border border-white/10 bg-dc-darker text-dc-header hover:border-white/20'
              }`}
            >
              {listeningAction === 'toggleMute' ? 'Pressione a tecla...' : formatAcceleratorDisplay(keybinds.toggleMute)}
            </button>
          </div>

          {/* Toggle Deafen */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/5 bg-dc-darkest p-3">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5 text-dc-text">
                <VolumeX size={16} />
              </span>
              <div>
                <p className="text-xs font-bold text-white">Ensurdecer</p>
                <p className="text-[11px] text-dc-muted">Muta a call e seu microfone</p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setListeningAction('toggleDeafen')}
              className={`min-w-28 rounded-lg px-3 py-2 text-center font-mono text-xs font-bold transition ${
                listeningAction === 'toggleDeafen'
                  ? 'border border-dc-brand bg-dc-brand text-white shadow animate-pulse'
                  : 'border border-white/10 bg-dc-darker text-dc-header hover:border-white/20'
              }`}
            >
              {listeningAction === 'toggleDeafen' ? 'Pressione a tecla...' : formatAcceleratorDisplay(keybinds.toggleDeafen)}
            </button>
          </div>
        </div>

        <p className="text-[11px] text-dc-muted">
          Clique no campo e pressione a combinação desejada (ex: <kbd className="rounded bg-white/10 px-1 py-0.5 text-white">Ctrl + Shift + M</kbd> ou <kbd className="rounded bg-white/10 px-1 py-0.5 text-white">F8</kbd>). Pressione <kbd className="rounded bg-white/10 px-1 py-0.5 text-white">Esc</kbd> para cancelar.
        </p>

        {/* Versão do Aplicativo e Atualizações */}
        <div className="flex flex-col gap-2 rounded-xl border border-white/10 bg-dc-darkest p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-bold text-white">
                Discordia <span className="font-mono font-normal text-dc-muted">v{updater.appVersion}</span>
              </p>
              <p className="text-[11px] text-dc-muted">
                {!isElectron
                  ? 'Versão Web'
                  : updater.state.status === 'checking'
                    ? 'Verificando atualizações no GitHub...'
                    : updater.state.status === 'available' || updater.state.status === 'downloading'
                      ? `Baixando v${updater.state.version ?? ''} (${updater.state.percent ?? 0}%)...`
                      : updater.state.status === 'downloaded'
                        ? `Versão v${updater.state.version ?? ''} pronta para instalar!`
                        : updater.state.status === 'up-to-date'
                          ? 'Aplicativo atualizado na versão mais recente.'
                          : updater.state.status === 'error'
                            ? updater.state.message || 'Falha ao verificar atualizações.'
                            : 'Atualizações automáticas ativadas.'}
              </p>
            </div>

            {isElectron && (
              <div className="flex items-center gap-2">
                {updater.state.status === 'downloaded' ? (
                  <button
                    type="button"
                    onClick={updater.installUpdate}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-dc-green px-3 py-1.5 text-xs font-extrabold text-white transition hover:brightness-110"
                  >
                    <RefreshCw size={13} />
                    <span>Atualizar e Reiniciar</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={updater.state.status === 'checking' || updater.state.status === 'downloading'}
                    onClick={() => void updater.checkForUpdates()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-dc-darker px-3 py-1.5 text-xs font-semibold text-white transition hover:border-dc-brand hover:bg-dc-brand/20 disabled:opacity-50"
                  >
                    <RefreshCw
                      size={13}
                      className={updater.state.status === 'checking' ? 'animate-spin' : ''}
                    />
                    <span>Verificar Atualizações</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {isElectron && updater.state.status === 'error' && updater.state.manualDownloadUrl && (
            <button
              type="button"
              onClick={() => void updater.openManualDownload(updater.state.manualDownloadUrl)}
              className="inline-flex w-fit items-center gap-1.5 rounded-lg bg-dc-brand px-3 py-1.5 text-[11px] font-bold text-white transition hover:bg-dc-brand-hover"
            >
              <Download size={12} />
              <span>Baixar Instalador v{updater.state.version ?? 'mais recente'} (.exe)</span>
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}

