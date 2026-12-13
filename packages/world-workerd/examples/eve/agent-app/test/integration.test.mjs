import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import check from '../agent/tools/check_workflow.ts';
import delayed from '../agent/tools/delay_message.ts';
import estimate from '../agent/tools/estimate_total.ts';

const require = createRequire(
  new URL('../../../../package.json', import.meta.url)
);
const workerd = require('workerd').default;
const config = fileURLToPath(new URL('../../wrangler.json', import.meta.url));

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  return address.port;
}

async function serve(port, dataDir) {
  const child = spawn(workerd, [
    'serve',
    config,
    '-s',
    `http=127.0.0.1:${port}`,
    '--data-dir',
    dataDir,
  ]);
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  let failure;
  child.on('error', (error) => {
    failure = error;
  });
  const deadline = Date.now() + 30_000;
  while (!output.includes('Listening on')) {
    if (failure) throw failure;
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill();
      throw new Error(`workerd did not start: ${output}`);
    }
    await delay(100);
  }
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
}

async function waitForResult(runId, ctx) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await check.execute({ runId }, ctx);
    if (result.status === 'completed') return result.result;
    if (result.status === 'failed' || result.status === 'cancelled') {
      throw new Error(`Workflow ${runId} ended with ${result.status}`);
    }
    await delay(100);
  }
  throw new Error(`Workflow ${runId} did not complete`);
}

test(
  'Eve tools start, inspect, and recover workerd workflows',
  { timeout: 60_000 },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'eve-workerd-'));
    const port = await unusedPort();
    const previousUrl = process.env.WORKERD_EXAMPLE_URL;
    process.env.WORKERD_EXAMPLE_URL = `http://127.0.0.1:${port}`;
    const ctx = { abortSignal: new AbortController().signal };
    let child;
    try {
      child = await serve(port, dataDir);
      const estimateRun = await estimate.execute(
        { amounts: [1250, 499, 250] },
        ctx
      );
      assert.deepEqual(await waitForResult(estimateRun.runId, ctx), {
        totalCents: 1999,
        itemCount: 3,
      });

      const badInput = await fetch(
        `${process.env.WORKERD_EXAMPLE_URL}/workflows/estimate`,
        {
          method: 'POST',
          body: JSON.stringify({ amounts: [-1] }),
        }
      );
      assert.equal(badInput.status, 400);

      const delayedRun = await delayed.execute(
        { message: 'Hello later', seconds: 6 },
        ctx
      );
      const deadline = Date.now() + 15_000;
      let events = [];
      while (Date.now() < deadline && !events.includes('wait_created')) {
        const response = await fetch(
          `${process.env.WORKERD_EXAMPLE_URL}/runs/${delayedRun.runId}/events`
        );
        assert.equal(response.status, 200);
        events = await response.json();
        if (!events.includes('wait_created')) await delay(100);
      }
      assert.ok(events.includes('wait_created'));
      await stop(child);
      child = await serve(port, dataDir);
      assert.deepEqual(await waitForResult(delayedRun.runId, ctx), {
        message: 'Hello later',
      });
    } finally {
      await stop(child);
      if (previousUrl === undefined) delete process.env.WORKERD_EXAMPLE_URL;
      else process.env.WORKERD_EXAMPLE_URL = previousUrl;
      await rm(dataDir, { recursive: true, force: true });
    }
  }
);
