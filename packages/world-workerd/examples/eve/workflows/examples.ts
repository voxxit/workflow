import { sleep } from 'workflow';

async function addAmounts(amounts: number[]): Promise<number> {
  'use step';
  return amounts.reduce((total, amount) => total + amount, 0);
}

export async function estimateTotal(amounts: number[]) {
  'use workflow';
  const totalCents = await addAmounts(amounts);
  return { totalCents, itemCount: amounts.length };
}

export async function delayedMessage(message: string, seconds: number) {
  'use workflow';
  await sleep(`${seconds}s`);
  return { message };
}
