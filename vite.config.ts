import { defineConfig } from 'vite';

// The port is fixed because recordings are stored per origin: a different port
// would look like a different site and show an empty recordings list.
export default defineConfig({
  // Found late (these are used in a worker), they would make the dev page reload mid-export.
  optimizeDeps: { include: ['mediabunny', '@mediapipe/tasks-vision'] },
  // MediaPipe can only load inside module workers, which the dev server always uses.
  worker: { format: 'es' },
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
});
