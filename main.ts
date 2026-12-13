// Entrypoint for the pump.fun 6h paper-replay bot.
// All logic lives in strategy.ts; the vendored shim owns the wire protocol.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
