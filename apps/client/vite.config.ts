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
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    // No spec files yet; remove once store tests exist.
    passWithNoTests: true,
  },
});
