// Pump.fun 6H Paper Bot Sprint — entrypoint.
//
// The strategy lives in strategy.ts (written from scratch for this bounty): a deep-reserve
// momentum rider that buys when a coin's real SOL reserve first crosses 10 SOL while the
// price is still rising on fresh buy flow, takes one small position per coin, and exits fast
// through a take-profit ladder, a trailing stop, a stop loss, a flow reversal, a creator sell,
// or a time limit. No clock, no randomness, no network: every decision is a pure function
// of the hello handshake and the batch orders stream the harness feeds it, so the two
// grading executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
