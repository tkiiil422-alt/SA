import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: '../src/admin/web-next',
    emptyOutDir: true,
    chunkSizeWarningLimit: 360,
    target: 'es2022',
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/@novnc')) {
            return 'vendor-vnc'
          }
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'vendor-react'
          }
          if (id.includes('/components/pet/') || id.includes('/components/GhosynPet')) {
            return 'pet-engine'
          }
          return undefined
        },
      },
    },
  },
})
