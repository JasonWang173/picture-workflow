import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react(), {
    // The toolbar lives outside the lazy editor. Use its two existing rules
    // from the same stylesheet so the button never changes when Studio opens.
    name: 'studio-entry-css',
    resolveId(id) {
      if (id === 'virtual:studio-entry.css') return '\0' + id
    },
    load(id) {
      if (id !== '\0virtual:studio-entry.css') return
      const path = fileURLToPath(new URL('./src/templateStudio.css', import.meta.url))
      this.addWatchFile(path)
      const rules = readFileSync(path, 'utf8').match(/^\.toolbar-button\.studio-entry(?::hover)?\s*\{[^}]*\}/gm)
      return rules?.join('\n') ?? ''
    },
  }],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8000', changeOrigin: false, xfwd: true },
    },
  },
})
