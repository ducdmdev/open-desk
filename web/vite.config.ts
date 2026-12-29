import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type ProxyOptions } from 'vite';

const webRoot = fileURLToPath(new URL('.', import.meta.url));
const deskRoot = fileURLToPath(new URL('..', import.meta.url));
const PROXIED_PATHS = ['/api', '/mcp', '/health', '/oauth', '/otlp', '/.well-known'];

function requireEnv(env: Record<string, string>, key: string): string {
  const value = env[key];
  if (value === undefined || value === '') {
    throw new Error(`${key} is not set; copy .env.example to .env`);
  }
  return value;
}

function devServer(env: Record<string, string>) {
  const publicUrl = new URL(requireEnv(env, 'DESK_PUBLIC_URL'));
  const serverPort = requireEnv(env, 'DESK_PORT');
  if (publicUrl.port === serverPort) {
    throw new Error(
      `DESK_PUBLIC_URL (${publicUrl.origin}) points at the desk server; for the Vite dev UI it must be the Vite origin, e.g. http://localhost:5185`,
    );
  }
  const target = `http://localhost:${serverPort}`;
  const proxy: Record<string, ProxyOptions> = {};
  for (const path of PROXIED_PATHS) proxy[path] = { target, changeOrigin: false };
  return { host: publicUrl.hostname, port: Number(publicUrl.port), strictPort: true, proxy };
}

export default defineConfig(({ command, mode }) => ({
  root: webRoot,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@web': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  ...(command === 'serve' ? { server: devServer(loadEnv(mode, deskRoot, '')) } : {}),
  build: { outDir: '../dist/web', emptyOutDir: true },
}));
