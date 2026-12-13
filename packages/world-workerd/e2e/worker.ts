import encoding from 'quickjs-wasi/encoding.so';
import headers from 'quickjs-wasi/headers.so';
import quickjs from 'quickjs-wasi/quickjs.wasm';
import structuredClone from 'quickjs-wasi/structured-clone.so';
import url from 'quickjs-wasi/url.so';
import { getRun, resumeHook, start } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';
import { setWorld } from 'workflow/runtime';
import { setupWorkerdWorld } from '../src/index.js';
import { deploymentId, workflowIds } from './.workflow/build-info.mjs';
import { createFlowRoute } from './.workflow/combined.mjs';

export {
  RunObject,
  StepRunner,
  StreamObject,
  TokenObject,
} from '../src/index.js';

const flowOptions = () =>
  process.env.WORKFLOW_QUEUE_NAMESPACE
    ? { namespace: process.env.WORKFLOW_QUEUE_NAMESPACE }
    : undefined;

const world = setupWorkerdWorld({
  deploymentId,
  createFlowRoute: () => createFlowRoute(flowOptions()),
  quickjs: { quickjs, encoding, headers, url, structuredClone },
  setWorld,
});

const publicFlowRoute = createFlowRoute(flowOptions());

interface Env {
  WORKFLOW_RUNS: { getByName(name: string): { inspect(): Promise<any> } };
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    if (
      request.method === 'POST' &&
      url.pathname === '/.well-known/workflow/v1/flow'
    ) {
      return publicFlowRoute(request);
    }

    if (request.method === 'GET' && url.pathname === '/capabilities') {
      return Response.json({
        capabilities: world.capabilities,
        queueAuthMode: world.queueAuthMode,
      });
    }

    if (request.method === 'POST' && url.pathname === '/start') {
      const { name, args, hookToken, namespace } = (await request.json()) as {
        name: string;
        args: unknown[];
        hookToken?: string;
        namespace?: string;
      };
      const workflowId = workflowIds[name];
      if (!workflowId) return new Response('Unknown workflow', { status: 404 });
      try {
        const opts: Record<string, unknown> = {};
        if (hookToken) opts.hook = { token: hookToken };
        if (namespace) opts.namespace = namespace;
        const run = await start(
          { workflowId } as never,
          args,
          Object.keys(opts).length > 0 ? (opts as never) : undefined
        );
        return Response.json({ runId: run.runId });
      } catch (error) {
        if (HookConflictError.is(error)) {
          return Response.json(
            {
              conflict: true,
              token: error.token,
              conflictingRunId: error.conflictingRunId,
            },
            { status: 409 }
          );
        }
        const e = error as {
          status?: number;
          code?: string;
          reason?: string;
          message?: string;
          name?: string;
        };
        return Response.json(
          {
            error: e.message ?? String(error),
            name: e.name,
            code: e.code,
            reason: e.reason,
          },
          { status: e.status ?? 500 }
        );
      }
    }

    if (request.method === 'POST' && url.pathname === '/events') {
      const { runId, data } = (await request.json()) as {
        runId: string;
        data: Record<string, unknown>;
      };
      try {
        const result = await world.events.create(runId, data as never);
        return Response.json({
          runId: result.run?.runId,
          status: result.run?.status,
          startHook: result.run?.startHook,
          eventType: result.event?.eventType,
        });
      } catch (error) {
        if (HookConflictError.is(error)) {
          return Response.json(
            {
              conflict: true,
              token: error.token,
              conflictingRunId: error.conflictingRunId,
            },
            { status: 409 }
          );
        }
        const e = error as {
          status?: number;
          code?: string;
          reason?: string;
          message?: string;
          name?: string;
        };
        return Response.json(
          {
            error: e.message ?? String(error),
            name: e.name,
            code: e.code,
            reason: e.reason,
          },
          { status: e.status ?? 500 }
        );
      }
    }

    if (request.method === 'POST' && url.pathname === '/invoke') {
      const { runId, payload, idempotencyKey } = (await request.json()) as {
        runId: string;
        payload: Record<string, unknown>;
        idempotencyKey?: string;
      };
      if (!world.invoke) {
        return Response.json({ error: 'invoke unsupported' }, { status: 501 });
      }
      try {
        const normalized = {
          ...payload,
          ...(Array.isArray(payload.payload)
            ? { payload: new Uint8Array(payload.payload) }
            : {}),
        };
        const result = await world.invoke(
          runId,
          normalized,
          idempotencyKey ? { idempotencyKey } : undefined
        );
        return Response.json({ ok: true, result });
      } catch (error) {
        const e = error as {
          status?: number;
          code?: string;
          message?: string;
          name?: string;
        };
        return Response.json(
          {
            ok: false,
            error: e.message ?? String(error),
            name: e.name,
            code: e.code,
          },
          { status: e.status ?? 500 }
        );
      }
    }

    if (request.method === 'POST' && url.pathname.startsWith('/hooks/')) {
      const hook = await resumeHook(
        decodeURIComponent(url.pathname.slice('/hooks/'.length)),
        await request.json()
      );
      return Response.json({ runId: hook.runId });
    }

    const [runId, resource] = url.pathname.slice(1).split('/');
    if (resource === 'debug') {
      const res = await env.WORKFLOW_RUNS.getByName(runId).inspect();
      return Response.json(res?.ok ? res.value : res);
    }
    if (resource === 'events') {
      const events = await world.events.list({
        runId,
        pagination: { limit: 100 },
      });
      return Response.json(events.data.map((event) => event.eventType));
    }
    const run = getRun(runId);
    if (resource === 'stream') {
      return new Response(run.getReadable<Uint8Array>());
    }
    const status = await run.status;
    return Response.json({
      status,
      ...(status === 'completed' ? { value: await run.returnValue } : {}),
    });
  },
};
