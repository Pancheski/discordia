import type { CSSProperties } from 'react'
import { Download, Headphones, Minus, RefreshCw, Square, X } from 'lucide-react'
import { useAppUpdater } from '../hooks/useAppUpdater'

const dragStyle: CSSProperties = {
  WebkitAppRegion: 'drag',
} as CSSProperties

const noDragStyle: CSSProperties = {
  WebkitAppRegion: 'no-drag',
} as CSSProperties

export function TitleBar() {
  const { isElectron, appVersion, state, installUpdate } = useAppUpdater()

  if (!isElectron) return null

  const pct = typeof state.percent === 'number' ? state.percent : 0

  return (
    <div
      style={dragStyle}
      className="flex h-7 shrink-0 select-none items-center justify-between border-b border-black/40 bg-[#111214] pl-3 text-xs text-dc-muted"
    >
      <div className="flex items-center gap-2">
        <Headphones size={13} className="text-dc-brand-soft" />
        <span className="text-[11px] font-bold tracking-wide text-dc-header">Discordia</span>
        <span className="font-mono text-[10px] text-dc-faint">v{appVersion}</span>

        {(state.status === 'available' || state.status === 'downloading') && (
          <span className="ml-1.5 inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
            <Download size={10} className="animate-bounce" />
            <span>
              Baixando{state.version ? ` v${state.version}` : ''} ({pct}%)
            </span>
          </span>
        )}

        {state.status === 'downloaded' && (
          <button
            type="button"
            style={noDragStyle}
            onClick={installUpdate}
            className="ml-1.5 inline-flex items-center gap-1.5 rounded bg-emerald-500/25 px-2 py-0.5 text-[10px] font-bold text-emerald-200 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500/35"
            title="Clique para fechar o companion e instalar a nova versão"
          >
            <RefreshCw size={10} />
            <span>Atualizar e Reiniciar{state.version ? ` (v${state.version})` : ''}</span>
          </button>
        )}
      </div>

      <div style={noDragStyle} className="flex h-full items-stretch">
        <button
          type="button"
          onClick={() => window.electron?.minimizeWindow()}
          className="flex w-10 items-center justify-center text-dc-muted transition hover:bg-white/10 hover:text-white"
          aria-label="Minimizar"
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          onClick={() => window.electron?.maximizeWindow()}
          className="flex w-10 items-center justify-center text-dc-muted transition hover:bg-white/10 hover:text-white"
          aria-label="Maximizar"
        >
          <Square size={12} />
        </button>
        <button
          type="button"
          onClick={() => window.electron?.closeWindow()}
          className="flex w-10 items-center justify-center text-dc-muted transition hover:bg-dc-red hover:text-white"
          aria-label="Fechar"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  )
}
