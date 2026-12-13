import { z } from 'zod';

const runId = z.string().regex(/^wrun_[0-9A-HJKMNP-TV-Z]{26}$/);
const started = z.object({ runId });
const status = z.object({
  runId,
  status: z.string(),
  result: z.unknown().optional(),
});

async function request(path: string, init: RequestInit) {
  const base = process.env.WORKERD_EXAMPLE_URL ?? 'http://127.0.0.1:8787';
  const response = await fetch(new URL(path, base), init);
  if (!response.ok) {
    throw new Error(`workerd example request failed: HTTP ${response.status}`);
  }
  return response.json();
}

export async function startExample(
  name: 'estimate' | 'delayed-message',
  input: unknown,
  signal: AbortSignal
) {
  return started.parse(
    await request(`/workflows/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal,
    })
  );
}

export async function getExample(runIdValue: string, signal: AbortSignal) {
  return status.parse(
    await request(`/runs/${runId.parse(runIdValue)}`, { signal })
  );
}
