import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ulid } from 'ulid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildWorkerdWorkflows, bundleWorkerdWorker } from '../src/build.js';

const workerd = createRequire(import.meta.url)('workerd').default as string;
const TEST_ENCRYPTION_SECRET = 'OaNSjmOvjuVrsuo5kdDXjb8lx6lucJKVAMrAGy2G1xs=';

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve)
  );
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    listener.close((err) => (err ? reject(err) : resolve()))
  );
  return port;
}

function wranglerConfig(name: string, extraVars: Record<string, string> = {}) {
  return JSON.stringify({
    name,
    main: 'worker.mjs',
    no_bundle: true,
    compatibility_date: '2026-09-01',
    compatibility_flags: ['nodejs_compat'],
    vars: {
      WORKFLOW_VM: 'quickjs',
      WORKFLOW_COMPRESSION_CODEC: 'gzip',
      WORKFLOW_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
      WORKFLOW_SNAPSHOT_THRESHOLD: '4',
      ...extraVars,
    },
    durable_objects: {
      bindings: [
        { name: 'WORKFLOW_RUNS', class_name: 'RunObject' },
        { name: 'WORKFLOW_TOKENS', class_name: 'TokenObject' },
        { name: 'WORKFLOW_STREAMS', class_name: 'StreamObject' },
      ],
    },
    exports: {
      RunObject: { type: 'durable-object', storage: 'sqlite' },
      TokenObject: { type: 'durable-object', storage: 'sqlite' },
      StreamObject: { type: 'durable-object', storage: 'sqlite' },
    },
  });
}

interface ServerHandle {
  port: number;
  base: string;
  getOutput(): string;
  clearOutput(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

function createServerHandle(configPath: string, port: number): ServerHandle {
  let child: ChildProcess | undefined;
  let output = '';
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    getOutput: () => output,
    clearOutput: () => {
      output = '';
    },
    async start() {
      child = spawn(
        workerd,
        ['serve', configPath, '-s', `http=127.0.0.1:${port}`],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      child.stdout?.on('data', (data: Buffer) => {
        output += data.toString();
      });
      child.stderr?.on('data', (data: Buffer) => {
        output += data.toString();
      });
      const deadline = Date.now() + 30_000;
      while (!output.includes('Listening on')) {
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`workerd did not start: ${output}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    async stop() {
      if (!child || child.exitCode !== null) return;
      const exited = new Promise((resolve) => child?.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
      child = undefined;
    },
  };
}

async function waitForCompletion(
  base: string,
  runId: string,
  getOutput: () => string,
  timeoutMs = 30_000
) {
  const deadline = Date.now() + timeoutMs;
  let result: { status: string; value?: unknown } = { status: '' };
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/${runId}`);
    expect(response.ok, getOutput()).toBe(true);
    result = (await response.json()) as typeof result;
    if (result.status === 'completed' || result.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return result;
}

async function waitForEvent(
  base: string,
  runId: string,
  eventType: string,
  timeoutMs = 15_000
) {
  const deadline = Date.now() + timeoutMs;
  let events: string[] = [];
  while (Date.now() < deadline && !events.includes(eventType)) {
    const response = await fetch(`${base}/${runId}/events`);
    expect(response.ok).toBe(true);
    events = (await response.json()) as string[];
    if (!events.includes(eventType)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  expect(events).toContain(eventType);
  return events;
}

let dir: string;
let namespacedDir: string;
let primary: ServerHandle;
let namespaced: ServerHandle;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'workflow-workerd-'));
  namespacedDir = await mkdtemp(join(tmpdir(), 'workflow-workerd-ns-'));
  await buildWorkerdWorkflows({
    cwd: join(import.meta.dirname, '../../world-cloudflare/e2e'),
    dirs: ['workflows'],
    outDir: join(import.meta.dirname, '.workflow'),
  });
  await bundleWorkerdWorker({
    entryPoint: join(import.meta.dirname, 'worker.ts'),
    outDir: dir,
  });
  await bundleWorkerdWorker({
    entryPoint: join(import.meta.dirname, 'worker.ts'),
    outDir: namespacedDir,
  });

  const primaryConfig = join(dir, 'wrangler.json');
  await writeFile(primaryConfig, wranglerConfig('workflow-workerd-e2e'));
  primary = createServerHandle(primaryConfig, await freePort());

  const namespacedConfig = join(namespacedDir, 'wrangler.json');
  await writeFile(
    namespacedConfig,
    wranglerConfig('workflow-workerd-e2e-ns', {
      WORKFLOW_QUEUE_NAMESPACE: 'custom',
    })
  );
  namespaced = createServerHandle(namespacedConfig, await freePort());

  await Promise.all([primary.start(), namespaced.start()]);
}, 120_000);

afterAll(async () => {
  await Promise.all([primary?.stop(), namespaced?.stop()]);
  if (dir) await rm(dir, { recursive: true, force: true });
  if (namespacedDir) await rm(namespacedDir, { recursive: true, force: true });
});

it('bundles generated ulid imports without an application dependency', async () => {
  const project = await mkdtemp(join(tmpdir(), 'workerd-bundle-'));
  try {
    const entryPoint = join(project, 'entry.mjs');
    const outDir = join(project, 'dist');
    await writeFile(
      entryPoint,
      "import { ulid } from 'ulid'; export default () => ulid();"
    );
    await bundleWorkerdWorker({ entryPoint, outDir });
    const moduleUrl = pathToFileURL(join(outDir, 'worker.mjs')).href;
    const bundled = await import(/* @vite-ignore */ moduleUrl);
    expect(bundled.default()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it('executes fan-out steps through the worker entrypoint', async () => {
  const response = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'fanOut', args: [8] }),
  });
  expect(response.ok).toBe(true);
  const { runId } = (await response.json()) as { runId: string };
  const result = await waitForCompletion(primary.base, runId, primary.getOutput);
  expect(result, primary.getOutput()).toEqual({ status: 'completed', value: 36 });
}, 60_000);

it('persists and reads stream chunks', async () => {
  const response = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'streaming', args: [3] }),
  });
  expect(response.ok).toBe(true);
  const { runId } = (await response.json()) as { runId: string };
  const stream = await fetch(`${primary.base}/${runId}/stream`, {
    signal: AbortSignal.timeout(30_000),
  });
  expect(stream.ok).toBe(true);
  const reader = stream.body?.getReader();
  if (!reader) throw new Error('Missing stream response body');
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('line 2\n')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  expect(text).toBe('line 0\nline 1\nline 2\n');
}, 60_000);

it('resumes a hook through its token object', async () => {
  const token = `workerd-hook-${Date.now()}`;
  const response = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'waitForHook', args: [token] }),
  });
  expect(response.ok).toBe(true);
  const { runId } = (await response.json()) as { runId: string };
  await waitForEvent(primary.base, runId, 'hook_created');
  const resumed = await fetch(`${primary.base}/hooks/${token}`, {
    method: 'POST',
    body: JSON.stringify({ value: 41 }),
  });
  expect(resumed.ok).toBe(true);
  expect(await resumed.json()).toEqual({ runId });
  const result = await waitForCompletion(primary.base, runId, primary.getOutput);
  expect(result, primary.getOutput()).toEqual({ status: 'completed', value: 42 });
}, 60_000);

it('resumes a sleeping workflow after workerd restarts', async () => {
  const response = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'sleeper', args: [6] }),
  });
  expect(response.ok).toBe(true);
  const { runId } = (await response.json()) as { runId: string };
  await waitForEvent(primary.base, runId, 'wait_created');
  await primary.stop();
  primary.clearOutput();
  await primary.start();
  const result = await waitForCompletion(primary.base, runId, primary.getOutput);
  expect(result, primary.getOutput()).toEqual({ status: 'completed', value: 2 });
}, 60_000);

it('snapshots the encrypted QuickJS VM mid-sleep and restores across restart', async () => {
  const response = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'snapshotted', args: [6, 5] }),
  });
  expect(response.ok).toBe(true);
  const { runId } = (await response.json()) as { runId: string };
  await waitForEvent(primary.base, runId, 'wait_created');

  // Wait briefly for the suspension snapshot to be persisted.
  const snapDeadline = Date.now() + 10_000;
  let debug: { events: number; snapshot: { eventCount: number; bytes: number } | null } = {
    events: 0,
    snapshot: null,
  };
  while (Date.now() < snapDeadline && !debug.snapshot) {
    debug = (await (await fetch(`${primary.base}/${runId}/debug`)).json()) as typeof debug;
    if (!debug.snapshot) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(debug.snapshot, primary.getOutput()).not.toBeNull();
  expect(debug.snapshot?.eventCount).toBe(debug.events);
  expect(debug.snapshot?.bytes).toBeGreaterThan(0);

  await primary.stop();
  primary.clearOutput();
  await primary.start();

  const result = await waitForCompletion(primary.base, runId, primary.getOutput);
  expect(result, primary.getOutput()).toEqual({
    status: 'completed',
    value: 1015,
  });
  const after = (await (await fetch(`${primary.base}/${runId}/debug`)).json()) as typeof debug;
  expect(after.snapshot).toBeNull();
}, 60_000);

it('admits atomic start hooks, handles concurrent races, and reuses tokens after completion', async () => {
  const token = `workerd-start-hook-race-${Date.now()}`;
  const attempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${primary.base}/start`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'waitForHook',
          args: [token],
          hookToken: token,
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json() }))
    )
  );
  const winners = attempts.filter((a) => a.status === 200);
  const conflicts = attempts.filter((a) => a.status === 409);
  expect(winners, primary.getOutput()).toHaveLength(1);
  expect(conflicts, primary.getOutput()).toHaveLength(4);
  const runId = (winners[0]!.body as { runId: string }).runId;
  for (const conflict of conflicts) {
    expect(conflict.body).toEqual({
      conflict: true,
      token,
      conflictingRunId: runId,
    });
  }

  // Resume the winner and wait for it to reach a terminal state.
  const resumed = await fetch(`${primary.base}/hooks/${token}`, {
    method: 'POST',
    body: JSON.stringify({ value: 41 }),
  });
  expect(resumed.ok, primary.getOutput()).toBe(true);
  expect(await resumed.json()).toEqual({ runId });
  expect(
    await waitForCompletion(primary.base, runId, primary.getOutput)
  ).toEqual({ status: 'completed', value: 42 });

  // After the winning run finishes, the token is no longer live and can be reused.
  const reused = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'waitForHook',
      args: [token],
      hookToken: token,
    }),
  });
  expect(reused.status, primary.getOutput()).toBe(200);
  const { runId: runId2 } = (await reused.json()) as { runId: string };
  expect(runId2).not.toBe(runId);
  const resumed2 = await fetch(`${primary.base}/hooks/${token}`, {
    method: 'POST',
    body: JSON.stringify({ value: 9 }),
  });
  expect(resumed2.ok, primary.getOutput()).toBe(true);
  expect(
    await waitForCompletion(primary.base, runId2, primary.getOutput)
  ).toEqual({ status: 'completed', value: 10 });
}, 60_000);

it('enforces atomicStartHook admission edge cases (expired, retry, mismatch, retention, startHookId)', async () => {
  const createEvent = async (runId: string, data: Record<string, unknown>) => {
    const res = await fetch(`${primary.base}/events`, {
      method: 'POST',
      body: JSON.stringify({ runId, data }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // 1. Expired candidate (> START_HOOK_CANDIDATE_MAX_AGE_MS old) is rejected.
  const expiredRunId = `wrun_${ulid(Date.now() - 48 * 60 * 60 * 1000)}`;
  const expired = await createEvent(expiredRunId, {
    eventType: 'run_created',
    specVersion: 8,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'testFlow',
      input: [],
      startHook: { token: `expired-${Date.now()}` },
    },
  });
  expect(expired.status).toBe(400);
  expect(expired.body).toMatchObject({
    code: 'START_HOOK_ADMISSION_REJECTED',
    reason: 'expired',
  });

  // 2. tokenRetentionUntil is rejected cleanly as invalid.
  const retentionRunId = `wrun_${ulid()}`;
  const retention = await createEvent(retentionRunId, {
    eventType: 'run_created',
    specVersion: 8,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'testFlow',
      input: [],
      startHook: {
        token: `ret-${Date.now()}`,
        tokenRetentionUntil: new Date(Date.now() + 60_000).toISOString(),
      },
    },
  });
  expect(retention.status).toBe(400);
  expect(retention.body).toMatchObject({
    code: 'START_HOOK_ADMISSION_REJECTED',
    reason: 'invalid',
  });

  // 3. Idempotent retry of run_created with the same runId + same token returns
  //    the existing run; a retry with a different token is rejected with token_mismatch.
  const retryRunId = `wrun_${ulid()}`;
  const retryToken = `retry-${Date.now()}`;
  const first = await createEvent(retryRunId, {
    eventType: 'run_created',
    specVersion: 8,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'testFlow',
      input: [],
      startHook: { token: retryToken },
    },
  });
  expect(first.status).toBe(200);
  expect(first.body.runId).toBe(retryRunId);

  const replay = await createEvent(retryRunId, {
    eventType: 'run_created',
    specVersion: 8,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'testFlow',
      input: [],
      startHook: { token: retryToken },
    },
  });
  expect(replay.status).toBe(200);
  expect(replay.body.runId).toBe(retryRunId);

  const mismatch = await createEvent(retryRunId, {
    eventType: 'run_created',
    specVersion: 8,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'testFlow',
      input: [],
      startHook: { token: `${retryToken}-other` },
    },
  });
  expect(mismatch.status).toBe(400);
  expect(mismatch.body).toMatchObject({
    code: 'START_HOOK_ADMISSION_REJECTED',
    reason: 'token_mismatch',
  });

  // 4. hook_created colliding with startHookId(runId) is rejected.
  const startHookId = `hook_${retryRunId.slice('wrun_'.length)}`;
  const collision = await createEvent(retryRunId, {
    eventType: 'hook_created',
    specVersion: 8,
    correlationId: startHookId,
    eventData: { token: `other-${Date.now()}` },
  });
  expect(collision.status).toBe(400);
}, 60_000);

it('exposes capabilities.invoke and handles direct world.invoke idempotency and errors', async () => {
  const caps = (await (await fetch(`${primary.base}/capabilities`)).json()) as {
    capabilities: Record<string, unknown>;
    queueAuthMode: string;
  };
  expect(caps.capabilities.invoke).toBe(true);
  expect(caps.queueAuthMode).toBe('skip');

  // Invoke against a non-existent run fails with WorkflowRunNotFoundError.
  const missing = await fetch(`${primary.base}/invoke`, {
    method: 'POST',
    body: JSON.stringify({
      runId: `wrun_${ulid()}`,
      payload: {
        type: 'hook_resume',
        version: 1,
        hookId: 'hook_missing',
        token: 'missing',
        payload: [],
      },
    }),
  });
  expect(missing.ok).toBe(false);
  expect(await missing.json()).toMatchObject({
    ok: false,
    name: 'WorkflowRunNotFoundError',
  });

  // Start a parked run, invoke with a missing hookId + idempotencyKey twice,
  // and verify the stored outcome is replayed idempotently.
  const token = `workerd-invoke-${Date.now()}`;
  const started = await fetch(`${primary.base}/start`, {
    method: 'POST',
    body: JSON.stringify({ name: 'waitForHook', args: [token] }),
  });
  const { runId } = (await started.json()) as { runId: string };
  await waitForEvent(primary.base, runId, 'hook_created');

  const key = `idem-${Date.now()}`;
  const invokePayload = {
    runId,
    idempotencyKey: key,
    payload: {
      type: 'hook_resume',
      version: 1,
      hookId: 'hook_does_not_exist',
      token: 'nope',
      payload: [],
    },
  };
  const first = await (
    await fetch(`${primary.base}/invoke`, {
      method: 'POST',
      body: JSON.stringify(invokePayload),
    })
  ).json();
  const second = await (
    await fetch(`${primary.base}/invoke`, {
      method: 'POST',
      body: JSON.stringify(invokePayload),
    })
  ).json();
  expect(first).toMatchObject({
    ok: false,
    name: 'HookNotFoundError',
  });
  expect(second).toEqual(first);

  // Complete the run cleanly via resumeHook (which routes through world.invoke).
  const resumed = await fetch(`${primary.base}/hooks/${token}`, {
    method: 'POST',
    body: JSON.stringify({ value: 99 }),
  });
  expect(resumed.ok).toBe(true);
  expect(
    await waitForCompletion(primary.base, runId, primary.getOutput)
  ).toEqual({ status: 'completed', value: 100 });
}, 60_000);

it('rejects external HTTP requests to /.well-known/workflow/v1/flow', async () => {
  const noHeader = await fetch(
    `${primary.base}/.well-known/workflow/v1/flow`,
    {
      method: 'POST',
      body: JSON.stringify({ runId: 'wrun_forged' }),
    }
  );
  expect(noHeader.status).toBe(400);

  const forgedHeader = await fetch(
    `${primary.base}/.well-known/workflow/v1/flow`,
    {
      method: 'POST',
      headers: { 'x-workflow-cloudflare-delivery': 'forged-token' },
      body: JSON.stringify({ runId: 'wrun_forged' }),
    }
  );
  expect(forgedHeader.status).toBe(400);
}, 30_000);

it('wakes namespaced workflows from hooks (invoke) and durable timers (alarms)', async () => {
  // 1. Hook resume (exercises RunObject.#queueName inside #runInvocation)
  const token = `workerd-ns-hook-${Date.now()}`;
  const hookStart = await fetch(`${namespaced.base}/start`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'waitForHook',
      args: [token],
      namespace: 'custom',
    }),
  });
  expect(hookStart.ok, namespaced.getOutput()).toBe(true);
  const { runId: hookRunId } = (await hookStart.json()) as { runId: string };
  await waitForEvent(namespaced.base, hookRunId, 'hook_created');

  const resumed = await fetch(`${namespaced.base}/hooks/${token}`, {
    method: 'POST',
    body: JSON.stringify({ value: 7 }),
  });
  expect(resumed.ok, namespaced.getOutput()).toBe(true);
  expect(
    await waitForCompletion(namespaced.base, hookRunId, namespaced.getOutput)
  ).toEqual({ status: 'completed', value: 8 });

  // 2. Durable sleep (exercises RunObject.#queueName inside alarm wait_completed wake)
  const sleepStart = await fetch(`${namespaced.base}/start`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'sleeper',
      args: [2],
      namespace: 'custom',
    }),
  });
  expect(sleepStart.ok, namespaced.getOutput()).toBe(true);
  const { runId: sleepRunId } = (await sleepStart.json()) as { runId: string };
  expect(
    await waitForCompletion(namespaced.base, sleepRunId, namespaced.getOutput)
  ).toEqual({ status: 'completed', value: 2 });
}, 60_000);
