import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Dev server target for the Socket.IO proxy. Override with SERVER_URL.
const serverUrl = process.env.SERVER_URL ?? 'http://localhost:3000';

export default defineConfig({
  server: {
    port: 5173,
    // The browser (5173) and the server (3000) are different origins, so a direct
    // Socket.IO connection would need CORS configured on the server. Proxying
    // /socket.io makes it look same-origin without touching server code, and it
    // matches the later setup where Docker / a reverse proxy serves both from one
    // origin. The client therefore calls io() with no URL.
    proxy: {
      '/socket.io': {
        target: serverUrl,
        ws: true,
      },
      // Admin REST API (GET /api/admin/snapshot), same-origin for the same
      // reason. Only /api is proxied: proxying /admin would also send the
      // /admin.html page request to the server.
      '/api': {
        target: serverUrl,
      },
    },
  },
  build: {
    // Two pages in one app: the radio (index.html) and the admin screen
    // (admin.html, code in src/admin/, REST polling, no radio store).
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        admin: resolve(import.meta.dirname, 'admin.html'),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
