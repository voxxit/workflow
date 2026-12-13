import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { startExample } from '../lib/workerd.js';

export default defineTool({
  description:
    'Start a durable delay that makes a message available as a result. It does not send notifications.',
  inputSchema: z.object({
    message: z.string().trim().min(1).max(200),
    seconds: z.number().int().min(1).max(60),
  }),
  async execute(input, ctx) {
    return startExample('delayed-message', input, ctx.abortSignal);
  },
});
