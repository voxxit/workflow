import encoding from 'quickjs-wasi/encoding.so';
import headers from 'quickjs-wasi/headers.so';
import quickjs from 'quickjs-wasi/quickjs.wasm';
import structuredClone from 'quickjs-wasi/structured-clone.so';
import url from 'quickjs-wasi/url.so';
import { getRun, start } from 'workflow/api';
import { setWorld } from 'workflow/runtime';
import { setupWorkerdWorld } from '../../src/index.js';
import { deploymentId, workflowIds } from './.workflow/build-info.mjs';
import { createFlowRoute } from './.workflow/combined.mjs';

export {
  RunObject,
  StepRunner,
  StreamObject,
  TokenObject,
} from '../../src/index.js';

const world = setupWorkerdWorld({
  deploymentId,
  createFlowRoute,
  quickjs: { quickjs, encoding, headers, url, structuredClone },
  setWorld,
});

async function startEstimate(amounts: unknown) {
  if (
    !Array.isArray(amounts) ||
    amounts.length < 1 ||
    amounts.length > 20 ||
    !amounts.every(
      (amount) =>
        Number.isSafeInteger(amount) && amount >= 0 && amount <= 100000000
    )
  ) {
    return Response.json({ error: 'Invalid amounts' }, { status: 400 });
  }
  const run = await start({ workflowId: workflowIds.estimateTotal } as never, [
    amounts,
  ]);
  return Response.json({ runId: run.runId }, { status: 202 });
}

async function startDelayedMessage(message: unknown, seconds: unknown) {
  if (
    typeof message !== 'string' ||
    message.trim().length === 0 ||
    message.length > 200 ||
    typeof seconds !== 'number' ||
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > 60
  ) {
    return Response.json(
      { error: 'Invalid message or delay' },
      { status: 400 }
    );
  }
  const run = await start({ workflowId: workflowIds.delayedMessage } as never, [
    message,
    seconds,
  ]);
  return Response.json({ runId: run.runId }, { status: 202 });
}

async function startWorkflow(request: Request, pathname: string) {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    throw error;
  }
  if (!body || typeof body !== 'object') {
    return Response.json({ error: 'Expected an object' }, { status: 400 });
  }
  if (pathname === '/workflows/estimate' && 'amounts' in body) {
    return startEstimate(body.amounts);
  }
  if (
    pathname === '/workflows/delayed-message' &&
    'message' in body &&
    'seconds' in body
  ) {
    return startDelayedMessage(body.message, body.seconds);
  }
  return Response.json(
    { error: 'Unknown workflow or invalid input' },
    { status: 400 }
  );
}

export default {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname.startsWith('/workflows/')) {
      return startWorkflow(request, pathname);
    }
    const match = /^\/runs\/(wrun_[0-9A-HJKMNP-TV-Z]{26})(\/events)?$/.exec(
      pathname
    );
    if (request.method === 'GET' && match) {
      if (match[2]) {
        const events = await world.events.list({
          runId: match[1],
          pagination: { limit: 100 },
        });
        return Response.json(events.data.map((event) => event.eventType));
      }
      const run = getRun(match[1]);
      const status = await run.status;
      return Response.json({
        runId: match[1],
        status,
        ...(status === 'completed' ? { result: await run.returnValue } : {}),
      });
    }
    return Response.json({ error: 'Not found' }, { status: 404 });
  },
};
