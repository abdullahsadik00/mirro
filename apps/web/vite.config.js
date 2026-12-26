import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const api = process.env.MIRRO_API || 'http://127.0.0.1:4000'
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': api,
      '/sync': { target: api.replace(/^http/, 'ws'), ws: true }
    }
  },
  build: { chunkSizeWarningLimit: 1500 }
})
