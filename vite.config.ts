import fs from 'node:fs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

const pkgJson = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as {
  version?: string
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkgJson.version || '1.0.0'),
  },
  build: {
    target: ['es2020', 'chrome87'],
    cssTarget: 'chrome87',
  },
  server: {
    port: 5173,
  },
})
