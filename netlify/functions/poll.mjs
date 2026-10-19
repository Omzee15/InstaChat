import { createBot } from '../../lib/core.js';
import { blobStore } from '../../lib/stores.js';

// Runs every minute: picks up new comments and checks pending "I'm following" taps.
export default async () => {
  const bot = createBot({ store: blobStore(), env: process.env });
  await bot.refreshTokenIfDue().catch(e => console.error('token refresh:', e.message));
  console.log('poll', JSON.stringify(await bot.pollOnce()));
};

export const config = { schedule: '* * * * *' };
