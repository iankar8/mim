import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
const kit = path.resolve(process.env.AGENT_UI_KIT || path.join(import.meta.dirname, '../../agent-ui-kit'))
export default defineConfig({ base: './', plugins: [react()], resolve: { alias: { '@': path.join(kit, 'src') }, dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: [kit, import.meta.dirname] } }, build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input: { main: path.resolve(import.meta.dirname, 'index.html'), landscape: path.resolve(import.meta.dirname, 'landscape.html'), onboarding: path.resolve(import.meta.dirname, 'onboarding.html') } } } })
