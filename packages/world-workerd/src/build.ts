import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import { basename, join } from 'node:path';
import {
  buildCloudflareWorkflows,
  type CloudflareBuildOptions,
  type CloudflareBuildResult,
} from '@workflow/world-cloudflare/build';
import { build, type Plugin } from 'esbuild';

export type WorkerdBuildOptions = CloudflareBuildOptions;
export type WorkerdBuildResult = CloudflareBuildResult;
export const buildWorkerdWorkflows = buildCloudflareWorkflows;

/**
 * Produce a self-contained Worker directory for workerd's no_bundle mode.
 * The native QuickJS extensions are WebAssembly modules with a `.so` suffix;
 * workerd only recognizes `.wasm` in a prebuilt Worker.
 */
export async function bundleWorkerdWorker(options: {
  entryPoint: string;
  outDir: string;
  /** Extra esbuild plugins, run before the built-in workerd ones. */
  plugins?: Plugin[];
}): Promise<void> {
  await mkdir(options.outDir, { recursive: true });
  const wasm: Plugin = {
    name: 'workerd-wasm',
    setup(plugin) {
      plugin.onResolve({ filter: /\.(wasm|so)$/ }, async (args) => {
        if (args.pluginData?.workerdResolved) return;
        const resolved = await plugin.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { workerdResolved: true },
        });
        if (resolved.errors.length) return { errors: resolved.errors };
        const bytes = await readFile(resolved.path);
        const hash = createHash('sha256')
          .update(bytes)
          .digest('hex')
          .slice(0, 16);
        const name = `${basename(resolved.path).replace(/\.(wasm|so)$/, '')}-${hash}.wasm`;
        await copyFile(resolved.path, join(options.outDir, name));
        return { path: `./${name}`, external: true };
      });
    },
  };
  const builtins = new Set(builtinModules);
  const require = createRequire(import.meta.url);
  const nodeBuiltins: Plugin = {
    name: 'workerd-node-builtins',
    setup(plugin) {
      plugin.onResolve({ filter: /^[^./]/, namespace: 'file' }, (args) => {
        if (!builtins.has(args.path.replace(/^node:/, ''))) return;
        const path = args.path.startsWith('node:')
          ? args.path
          : `node:${args.path}`;
        if (args.kind === 'require-call') {
          return { path, namespace: 'workerd-node-require' };
        }
        return { path, external: true };
      });
      plugin.onLoad(
        { filter: /.*/, namespace: 'workerd-node-require' },
        (args) => {
          return {
            contents: `import * as builtin from ${JSON.stringify(args.path)}; module.exports = builtin.default ?? builtin;`,
            loader: 'js',
          };
        }
      );
    },
  };
  const generatedDependencies: Plugin = {
    name: 'workerd-generated-dependencies',
    setup(plugin) {
      plugin.onResolve({ filter: /^ulid$/ }, async (args) => {
        if (args.pluginData?.workerdResolved) return;
        const resolved = await plugin.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { workerdResolved: true },
        });
        if (!resolved.errors.length) return resolved;
        if (
          !resolved.errors.every((error) =>
            error.text.startsWith('Could not resolve "ulid"')
          )
        ) {
          return { errors: resolved.errors };
        }
        return { path: require.resolve('ulid') };
      });
    },
  };
  await build({
    entryPoints: [options.entryPoint],
    outfile: join(options.outDir, 'worker.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    target: 'es2023',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    plugins: [
      ...(options.plugins ?? []),
      nodeBuiltins,
      wasm,
      generatedDependencies,
    ],
  });
}
