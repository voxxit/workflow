import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildWorkerdWorkflows,
  bundleWorkerdWorker,
} from '../../dist/build.js';

const cwd = dirname(fileURLToPath(import.meta.url));
await buildWorkerdWorkflows({ cwd, dirs: ['workflows'] });
await bundleWorkerdWorker({
  entryPoint: join(cwd, 'worker.ts'),
  outDir: join(cwd, 'dist'),
});
