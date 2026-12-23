/** Utilitários de arquivos compartilhados entre a camada WebRTC e a UI. */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1)
  const value = bytes / Math.pow(1024, exp)
  return `${value.toFixed(exp === 0 ? 0 : digits)} ${UNITS[exp]}`
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`
}

/** Remove separadores de caminho e caracteres de controle de nomes recebidos da rede. */
export function sanitizeFileName(value: unknown): string {
  if (typeof value !== 'string') return 'arquivo'
  const clean = value
    .replace(/\p{Cc}/gu, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 200)
  return clean || 'arquivo'
}

export function isImageMime(mime: string): boolean {
  return /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(mime)
}

/** Dispara o download de um Object URL usando um <a download> temporário. */
export function downloadUrl(url: string, fileName: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  window.setTimeout(() => a.remove(), 0)
}

/** Lê um intervalo do arquivo como ArrayBuffer via FileReader (sem carregar o arquivo inteiro). */
export function readSlice(file: Blob, start: number, end: number): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error ?? new Error('Falha ao ler o arquivo'))
    reader.onabort = () => reject(new Error('Leitura abortada'))
    reader.readAsArrayBuffer(file.slice(start, end))
  })
}

/**
 * Gera um identificador único seguro compatível com navegadores antigos e Smart TVs (Tizen),
 * usando `crypto.getRandomValues` (UUID v4) com fallback para `Math.random()` sem depender de `crypto.randomUUID()`.
 */
export function safeRandomId(): string {
  try {
    const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      cryptoObj.getRandomValues(bytes)
      // Ajusta bits de versão (v4) e variante (RFC 4122)
      bytes[6] = (bytes[6] & 0x0f) | 0x40
      bytes[8] = (bytes[8] & 0x3f) | 0x80
      let hex = ''
      for (let i = 0; i < 16; i++) {
        hex += bytes[i].toString(16).padStart(2, '0')
      }
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
    }
  } catch {
    /* fallback abaixo */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`
}

export function randomId(): string {
  return safeRandomId()
}

