import { useCallback, useEffect, useState } from 'react'
import type { AppUpdateState } from '../types'

const BUILD_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.0'

const DEFAULT_STATE: AppUpdateState = {
  status: 'idle',
  currentVersion: BUILD_VERSION,
}

let cachedState: AppUpdateState = DEFAULT_STATE
let cachedVersion: string = BUILD_VERSION
const listeners = new Set<(state: AppUpdateState, version: string) => void>()
let subscribed = false

function notifyAll() {
  for (const fn of listeners) {
    fn(cachedState, cachedVersion)
  }
}

function ensureElectronSubscription() {
  if (subscribed || typeof window === 'undefined' || !window.electron?.isElectron) return
  subscribed = true

  void window.electron
    .getAppVersion?.()
    .then((ver) => {
      if (ver) {
        cachedVersion = ver
        cachedState = { ...cachedState, currentVersion: ver }
        notifyAll()
      }
    })
    .catch(() => undefined)

  void window.electron
    .getUpdateState?.()
    .then((state) => {
      if (state) {
        cachedState = state
        if (state.currentVersion) cachedVersion = state.currentVersion
        notifyAll()
      }
    })
    .catch(() => undefined)

  if (window.electron.onUpdateState) {
    window.electron.onUpdateState((state) => {
      cachedState = state
      if (state.currentVersion) cachedVersion = state.currentVersion
      notifyAll()
    })
  } else {
    window.electron.onUpdateAvailable?.((info) => {
      cachedState = {
        status: 'downloading',
        currentVersion: cachedVersion,
        version: info?.version,
        percent: 0,
      }
      notifyAll()
    })
    window.electron.onUpdateDownloaded?.((info) => {
      cachedState = {
        status: 'downloaded',
        currentVersion: cachedVersion,
        version: info?.version,
        percent: 100,
      }
      notifyAll()
    })
  }
}

export function useAppUpdater() {
  const isElectron = typeof window !== 'undefined' && Boolean(window.electron?.isElectron)
  const [state, setState] = useState<AppUpdateState>(cachedState)
  const [appVersion, setAppVersion] = useState<string>(cachedVersion)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)

  useEffect(() => {
    if (!isElectron) return
    ensureElectronSubscription()
    const onUpdate = (nextState: AppUpdateState, nextVer: string) => {
      setState(nextState)
      setAppVersion(nextVer)
    }
    listeners.add(onUpdate)
    onUpdate(cachedState, cachedVersion)
    return () => {
      listeners.delete(onUpdate)
    }
  }, [isElectron])

  const checkForUpdates = useCallback(async () => {
    if (!isElectron || !window.electron?.checkForUpdates) return null
    setDismissedErrorKey(null)
    const res = await window.electron.checkForUpdates()
    if (res) {
      cachedState = res
      if (res.currentVersion) cachedVersion = res.currentVersion
      notifyAll()
    }
    return res
  }, [isElectron])

  const installUpdate = useCallback(() => {
    if (!isElectron || !window.electron) return
    if (window.electron.installUpdate) {
      window.electron.installUpdate()
    } else {
      window.electron.restartAndInstallUpdate()
    }
  }, [isElectron])

  const openManualDownload = useCallback(async (url?: string) => {
    const target =
      url ||
      cachedState.manualDownloadUrl ||
      'https://github.com/Pancheski/discordia/releases/latest/download/Discordia-Setup.exe'
    if (typeof window !== 'undefined' && window.electron?.openExternalUrl) {
      const opened = await window.electron.openExternalUrl(target)
      if (opened) return
    }
    if (typeof window !== 'undefined') {
      window.open(target, '_blank', 'noopener,noreferrer')
    }
  }, [])

  const errorKey = state.status === 'error' ? `${state.version ?? ''}:${state.message ?? ''}` : null
  const isErrorVisible = state.status === 'error' && errorKey !== dismissedErrorKey

  const dismissError = useCallback(() => {
    if (errorKey) setDismissedErrorKey(errorKey)
  }, [errorKey])

  return {
    isElectron,
    appVersion,
    state,
    isErrorVisible,
    checkForUpdates,
    installUpdate,
    openManualDownload,
    dismissError,
  }
}
