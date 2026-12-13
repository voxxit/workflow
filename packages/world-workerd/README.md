# @workflow/world-workerd

Workflow SDK World for standalone [workerd](https://workerd.dev/). It reuses
the Durable Object implementation from [`@workflow/world-cloudflare`](../world-cloudflare/README.md)
and adds a bundler for prebuilt `no_bundle` Workers. Each run owns its SQLite
event log, deliveries, alarms, and VM snapshots. No Queues, KV, D1, or
Cloudflare account is required.

This package and `@workflow/world-cloudflare` are currently `private` and not
published to npm.

## Architecture

Every workflow primitive maps to a SQLite-backed Durable Object inside a single
`workerd` Worker:

```mermaid
flowchart LR
  Client[HTTP / App Code] --> Worker[Worker Entrypoint]
  Worker --> World[createWorkerdWorld / createWorld]
  World -->|event log, signals, alarms, invoke, snapshots| Run[RunObject DO<br/>1 per runId]
  World -->|hook token ownership| Token[TokenObject DO<br/>1 per token]
  World -->|append-only byte chunks| Stream[StreamObject DO<br/>1 per stream]
  Run -->|QuickJS WASM replay| QJS[QuickJS Isolate]
  Run -->|liveness check / claim| Token
  Run -->|overflow steps| Step[StepRunner Entrypoint]
  Run --- RunDB[(SQLite)]
  Token --- TokenDB[(SQLite)]
  Stream --- StreamDB[(SQLite)]
```

### Delivery and Admission Flow

Deliveries never cross HTTP. `RunObject` invokes the workflow route in-isolate
with a single-use token stored in memory (`createQueueHandler` rejects any
external `POST /.well-known/workflow/v1/flow` with `400`).

```mermaid
sequenceDiagram
  participant Caller as App / Framework
  participant Run as RunObject (runId)
  participant Token as TokenObject (token)
  participant QJS as QuickJS Flow Route

  Caller->>Run: events.create(run_created, startHook?)
  alt startHook provided
    Run->>Token: claim(token, runId, startHookId)
    alt token held by live run
      Token-->>Run: conflictingRunId
      Run-->>Caller: 409 HookConflictError(conflictingRunId)
    else token free or prior owner terminal
      Token-->>Run: claimed
      Run->>Run: persist run_created + startHook in SQLite
    end
  end
  Caller->>Run: queue(queueName, { runId })
  Run->>QJS: in-isolate delivery (single-use token)
  QJS-->>Run: step_started / wait_created / hook_created
  Run->>Run: schedule DO alarm (or save VM snapshot) and park

  Note over Caller,Run: Later: hook resume or DO alarm fires
  Caller->>Token: resolve(token)
  Token-->>Caller: { runId, hookId }
  Caller->>Run: invoke(runId, hook_resume, idempotencyKey)
  Run->>QJS: resume from VM snapshot or event log
  QJS-->>Run: run_completed
  Run->>Run: delete VM snapshot and alarm
```

### Run State Flow

```mermaid
stateDiagram-v2
  [*] --> Admitting: start() / start({ hook })
  Admitting --> Refused: token conflict / expired / invalid
  Refused --> [*]
  Admitting --> Pending: run_created persisted

  Pending --> Running: first delivery starts
  Running --> Parked: awaiting hook or durable timer
  Parked --> Running: invoke(hook_resume) or DO alarm fires
  Parked --> Running: workerd restart (reloads SQLite log or VM snapshot)

  Running --> Completed: run_completed
  Running --> Failed: unhandled error or max attempts
  Running --> Cancelled: run_cancelled

  Completed --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

## Capabilities and Limitations

| Capability | Status | Notes |
| --- | --- | --- |
| `capabilities.invoke` | `true` | Single runner per `RunObject`; hook resumes run via `world.invoke` with stored `idempotencyKey` outcomes. |
| `capabilities.atomicStartHook` | `{ active: true }` | `RunObject` admits each candidate once; `TokenObject` arbitrates token ownership. |
| `atomicStartHook.retention` | Not supported | Passing `tokenRetentionUntil` is rejected with `START_HOOK_ADMISSION_REJECTED` (`invalid`). |
| `queueAuthMode` | `'skip'` | Deliveries are in-isolate only; external HTTP hits to `/.well-known/workflow/v1/flow` return `400`. |
| Queue namespaces | Supported | `RunObject` re-enqueues and invokes using `getRunQueueNamespace(run.executionContext)`. |
| Encryption + VM snapshots | Opt-in | Set `WORKFLOW_ENCRYPTION_SECRET` to enable per-run HKDF-SHA256 encryption and QuickJS VM snapshots. |
| `runs.list` | Not supported | No global index across Durable Objects. |
| Execution engine | QuickJS only | `workerd` has no `node:vm`; set `WORKFLOW_VM=quickjs`. |
| Deployment pinning | Enforced | Runs stay pinned to the `deploymentId` that created them. |

## Build

Install the same `quickjs-wasi` version used by `@workflow/core`, plus
`workerd` and the Workflow packages. Compile the workflows and bundle the
Worker in Node:

```js
// build.mjs
import { buildWorkerdWorkflows, bundleWorkerdWorker } from '@workflow/world-workerd/build';

await buildWorkerdWorkflows({ cwd: process.cwd(), dirs: ['workflows'] });
await bundleWorkerdWorker({
  entryPoint: 'worker.ts',
  outDir: 'dist',
  // Optional extra esbuild plugins, run before the built-in workerd plugins:
  plugins: [],
});
```

- `buildWorkerdWorkflows` writes `.workflow/combined.mjs` (exporting
  `createFlowRoute(options?)`) and `.workflow/build-info.mjs` (exporting
  `deploymentId` and `workflowIds`).
- `bundleWorkerdWorker` writes `dist/worker.mjs` and renames `.so` / `.wasm`
  QuickJS modules to hashed `.wasm` files so `workerd` loads them in
  `no_bundle` mode.

Use a dedicated `outDir` and rebuild whenever the Worker or its workflows
change.

## Worker Setup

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
  createFlowRoute: () =>
    createFlowRoute(
      process.env.WORKFLOW_QUEUE_NAMESPACE
        ? { namespace: process.env.WORKFLOW_QUEUE_NAMESPACE }
        : undefined
    ),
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

Frameworks that resolve a World by package name (such as Eve's
`experimental.workflow.world`) use the `createWorld` export, which aliases
`createWorkerdWorld`.

## Configuration

Place a `wrangler.json` next to `dist`:

```json
{
  "name": "my-workflows",
  "main": "dist/worker.mjs",
  "no_bundle": true,
  "compatibility_date": "2026-09-01",
  "compatibility_flags": ["nodejs_compat"],
  "vars": {
    "WORKFLOW_VM": "quickjs",
    "WORKFLOW_COMPRESSION_CODEC": "gzip",
    "PORT": "8787"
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

Run `workerd serve ./wrangler.json`. Keep the state directory persistent:
`workerd` stores Durable Object SQLite databases there. Keep the Worker `name`
stable, because changing it changes the Durable Object namespace keys.

### Environment Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `WORKFLOW_VM` | Yes | Must be `"quickjs"`. |
| `WORKFLOW_COMPRESSION_CODEC` | Yes | Use `"gzip"` (`workerd`'s `node:zlib` zstd fails on large payloads). |
| `PORT` | Recommended | Listen port; prevents fallback to port `3000` for generated URLs. |
| `WORKFLOW_ENCRYPTION_SECRET` | Optional | Base64 key used to derive per-run encryption keys and enable VM snapshots. Pass from your secret store or environment rather than checking into config. |
| `WORKFLOW_SNAPSHOT_THRESHOLD` | Optional | Event count interval for QuickJS VM snapshots (core default is `1000`). |
| `WORKFLOW_QUEUE_NAMESPACE` | Optional | Custom queue namespace when passing `{ namespace }` to `createFlowRoute`. |
| `WORKFLOW_CLOUDFLARE_DEBUG` | Optional | Set to `"1"` to log `RunObject` events, enqueues, deliveries, alarms, and snapshots. |

### Debugging and Tracing

- **Durable Object trace logs**: set `WORKFLOW_CLOUDFLARE_DEBUG=1`.
- **Runtime logs**: pass `--verbose` to `workerd serve`.
- **V8 / Chrome DevTools inspector**: pass `-i 127.0.0.1:9230` to `workerd serve`
  and open `chrome://inspect`.
- **SQLite state**: each Durable Object instance writes a `.sqlite` file under
  `.wrangler/state/workerd/` (or your `--data-dir` / Cap'n Proto `disk` path)
  that can be queried directly with `sqlite3`.

Standalone `workerd` clusters are experimental; this package's integration
suite exercises a single instance, not cluster failover.

See [the Eve example](./examples/eve/README.md) for an Eve agent calling two
workflows on a separate local `workerd` service.

## Development

Build workspace dependencies and this package, then run the e2e suite:

```sh
pnpm --filter @workflow/world-workerd typecheck
pnpm --filter @workflow/world-workerd test:e2e
```

The e2e suite runs against real `workerd` processes and verifies:

- `ulid` bundling without an app dependency
- Parallel fan-out steps and persistent byte streams
- Hook token ownership and `world.invoke` idempotency
- Durable timer recovery across a `workerd` restart
- Encrypted QuickJS VM snapshotting and restore across restart
- `atomicStartHook` concurrent races, token reuse, and admission edge cases
  (`expired`, `invalid` retention, idempotent retry, `token_mismatch`, and
  `startHookId` collision)
- Namespaced queue wakes from hooks (`invoke`) and alarms (`sleep`)
- External HTTP rejection (`400`) on `/.well-known/workflow/v1/flow`
