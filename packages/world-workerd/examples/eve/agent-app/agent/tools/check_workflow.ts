import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { getExample } from '../lib/workerd.js';

export default defineTool({
  description: 'Get the status and completed result of a workerd example run.',
  inputSchema: z.object({
    runId: z.string().regex(/^wrun_[0-9A-HJKMNP-TV-Z]{26}$/),
  }),
  async execute({ runId }, ctx) {
    return getExample(runId, ctx.abortSignal);
  },
});
