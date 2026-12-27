import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Build to webui/dist (served statically by the engine's ControlServer).
// During `npm run dev`, proxy /api to the engine on :8777.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { outDir: 'dist' },
  server: {
    proxy: {
      '/api': 'http://localhost:8777',
    },
  },
})
