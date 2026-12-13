# @workflow/world-workerd

Experimental World for standalone [workerd](https://workerd.dev/). It reuses
the Durable Object implementation in `@workflow/world-cloudflare`: each run
owns its event log, deliveries and alarms. Tokens and streams have their own
objects. No Queues, KV, D1 or Cloudflare account is required.

This package and its Cloudflare dependency are private and are not published
to npm. The Cloudflare World's limitations also apply, including no global
`runs.list`, QuickJS-only execution and deployment pinning. See
[`@workflow/world-cloudflare`](../world-cloudflare/README.md).

## Build

Install the same `quickjs-wasi` version used by `@workflow/core`, plus
`workerd` and the Workflow packages. Use Node to compile the workflows and
bundle the Worker:

```js
// build.mjs
import { buildWorkerdWorkflows, bundleWorkerdWorker } from '@workflow/world-workerd/build';

await buildWorkerdWorkflows({ cwd: process.cwd(), dirs: ['workflows'] });
await bundleWorkerdWorker({ entryPoint: 'worker.ts', outDir: 'dist' });
```

`buildWorkerdWorkflows` writes `.workflow/combined.mjs` and
`.workflow/build-info.mjs`. `bundleWorkerdWorker` writes `dist/worker.mjs`
and its WebAssembly modules. Use a dedicated output directory: workerd loads
all recognized modules in the directory in `no_bundle` mode. Rebuild whenever
the Worker or its workflows change.

## Worker

```ts
import encoding from 'quickjs-wasi/encoding.so';
import headers from 'quickjs-wasi/headers.so';
import quickjs from 'quickjs-wasi/quickjs.wasm';
import structuredClone from 'quickjs-wasi/structured-clone.so';
import url from 'quickjs-wasi/url.so';
import { start } from 'workflow/api';
import { setWorld } from 'workflow/runtime';
import { setupWorkerdWorld } from '@workflow/world-workerd';
import { deploymentId, workflowIds } from './.workflow/build-info.mjs';
import { createFlowRoute } from './.workflow/combined.mjs';

export { RunObject, StepRunner, StreamObject, TokenObject } from '@workflow/world-workerd';

setupWorkerdWorld({
  deploymentId,
  createFlowRoute,
  quickjs: { quickjs, encoding, headers, url, structuredClone },
  setWorld,
});

export default {
  async fetch() {
    const run = await start({ workflowId: workflowIds.myWorkflow }, []);
    return Response.json({ runId: run.runId });
  },
};
```

Configure workerd with a `wrangler.json` next to `dist`:

```json
{
  "name": "my-workflows",
  "main": "dist/worker.mjs",
  "no_bundle": true,
  "compatibility_date": "2026-09-01",
  "compatibility_flags": ["nodejs_compat"],
  "vars": {
    "WORKFLOW_VM": "quickjs",
    "WORKFLOW_COMPRESSION_CODEC": "gzip"
  },
  "durable_objects": {
    "bindings": [
      { "name": "WORKFLOW_RUNS", "class_name": "RunObject" },
      { "name": "WORKFLOW_TOKENS", "class_name": "TokenObject" },
      { "name": "WORKFLOW_STREAMS", "class_name": "StreamObject" }
    ]
  },
  "exports": {
    "RunObject": { "type": "durable-object", "storage": "sqlite" },
    "TokenObject": { "type": "durable-object", "storage": "sqlite" },
    "StreamObject": { "type": "durable-object", "storage": "sqlite" }
  }
}
```

Run `workerd serve ./wrangler.json`. Keep its state directory persistent:
workerd stores Durable Object databases there. Use a stable Worker name because
changing it changes the object namespaces. The encryption secret and snapshot
configuration are described in the Cloudflare World README; without a secret,
run data is not encrypted and VM snapshots are disabled. Configure secrets
securely for your deployment rather than placing them in a checked-in file.

Standalone workerd clusters are experimental; this package's integration test
exercises a single instance, not cluster failover.

See [the Eve example](./examples/eve/README.md) for two workflows called by an
Eve agent through a separate local workerd service.

## Development

Build workspace dependencies and this package, then run
`pnpm --filter @workflow/world-workerd test:e2e`. The test bundles a Worker
and checks fan-out, streams, hooks and durable timer recovery across a
workerd restart.
