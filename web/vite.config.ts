import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  base: '/',
  worker: { format: 'es' },
  // the build is committed so people running Ephoto never need Node
  build: { outDir: '../server/ephoto/static', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 1500 },
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:' + (process.env.EPHOTO_PORT ?? '8720') } } },
  test: { include: ['src/**/*.test.ts'] },
})
