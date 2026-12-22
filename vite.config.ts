import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [preact()],
  worker: { format: 'es' },
  build: { target: 'es2022' },
  server: { port: 5199, strictPort: true, host: 'localhost' },
  preview: { port: 5199, strictPort: true, host: 'localhost' },
});
