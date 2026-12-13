import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { startExample } from '../lib/workerd.js';

export default defineTool({
  description:
    'Start a durable estimate for a list of amounts in integer cents.',
  inputSchema: z.object({
    amounts: z.array(z.number().int().min(0).max(100000000)).min(1).max(20),
  }),
  async execute(input, ctx) {
    return startExample('estimate', input, ctx.abortSignal);
  },
});
