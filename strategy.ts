// Selective early-meta momentum for the pump.fun 6h paper replay.
//
// Thesis (from dev-window event studies on this template): indiscriminate
// early momentum bleeds fees and rug losses. The subset that paid was very
// young coins riding a *live meta* — the same symbol had already launched
// earlier in the window — with broad, non-whale buying, a creator who put
// real SOL in and had not sold, and no single dominant buyer. Everything
// else is skipped; idle cash loses nothing, and only net PnL > 0 pays.
//
// Guardrail: the house requires a >= 0.01 SOL round trip on >= 20 coins.
// Main entries count when they close; if pacing falls behind, tiny probe
// round trips (0.012 SOL, sold on fill) top the count up at ~0.0005 SOL of
// fees each. Probes never chase price and never block more than a slot or
// two of position capacity.
//
// Deterministic: no clock, no randomness, no I/O. All state derives from
// the batches the harness delivers.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

export interface Params {
  stakeSol: number;        // target spend per main coin
  chunkSol: number;       // max spend per batch while building
  maxAgeSlots: number;    // entry only this young
  minReserveSol: number;
  maxReserveSol: number;
  minPriceMult: number;   // vs create price
  maxPriceMult: number;
  flowWindow: number;     // slots for recent-flow stats
  minNetFlowSol: number;
  minRecentBuyers: number;
  minTotalBuyers: number;
  maxSellShare: number;
  maxSingleBuySol: number;
  maxTopBuyerShare: number;
  minCreatorBuySol: number;
  maxCreatorBuySol: number;
  requireMeta: boolean;   // symbol launched earlier in window
  addMaxPriceDrift: number; // adds only within this of first-entry price
  stopLoss: number;        // liquidation ratio floor (0.8 = -20%)
  trailArm: number;        // peak ratio that arms the trailing exit
  trailDrop: number;       // exit when ratio < peak * (1 - this)
  takeProfit: number;      // liquidation ratio that banks the win
  flatAfterSlots: number;  // exit if not working by then
  hardCapSlots: number;
  probeSol: number;
  probePacingSlots: number; // one round trip per this many slots
}

export const DEFAULT_PARAMS: Params = {
  // Stake is deliberately large: qualifying coins are rare (a handful per
  // day on dev), the prize needs net PnL > 0 and rank, and the 1%-of-reserve
  // per-batch cap plus the -20% stop bound how fast it can actually deploy
  // or bleed. Dev max drawdown stayed under 2.5% at this size.
  stakeSol: 4.0,
  chunkSol: 0.8,
  maxAgeSlots: 60,
  minReserveSol: 2,
  maxReserveSol: 45,
  minPriceMult: 1.2,
  maxPriceMult: 8,
  flowWindow: 30,
  minNetFlowSol: 0.3,
  minRecentBuyers: 3,
  minTotalBuyers: 3,
  maxSellShare: 0.45,
  maxSingleBuySol: 2,
  maxTopBuyerShare: 0.5,
  minCreatorBuySol: 0.3,
  maxCreatorBuySol: 2,
  requireMeta: true,
  // Adds may chase up to +40% from first entry: on dev, a tight drift cap
  // starved the one meta winner that paid for everything, while +40% still
  // refused to pyramid into a coin that had already run away. The trailing
  // exit is tight (15% off peak) because meta coins round-trip fast.
  addMaxPriceDrift: 0.4,
  stopLoss: 0.8,
  trailArm: 1.3,
  trailDrop: 0.15,
  takeProfit: 3.5,
  flatAfterSlots: 450,
  hardCapSlots: 2400,
  probeSol: 0.012,
  probePacingSlots: 3800,
};

interface TradeRec {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  symbol: string;
  creator: string;
  createdSlot: number;
  createPrice: number; // virtual quote / virtual token at create
  meta: boolean;       // symbol already launched earlier this window
  creatorFirst: boolean;
  trades: TradeRec[];
  buyerSol: Map<string, number>;
  totalBuySol: number;
  totalSellSol: number;
  maxBuySol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  creatorSoldSlot: number;
  bigSellSlot: number; // last single sell >= 1 SOL
  lastTradeSlot: number;
}

interface Holding {
  kind: 'main' | 'probe';
  firstSlot: number;      // decision slot of first buy
  firstPrice: number;     // curve price at first buy decision
  spentSol: number;       // filled buy spend so far
  peakRatio: number;
  sellSent: boolean;
}

const priceOf = (vq: bigint, vt: bigint): number =>
  vt === 0n ? 0 : Number(vq) / Number(vt);

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const symbolLaunches = new Map<string, number>();
  const creatorLaunches = new Map<string, number>();
  const holdings = new Map<string, Holding>();
  const exited = new Set<string>();     // main coins we are done with
  const probed = new Set<string>();     // mints already used for a probe
  const roundTrips = new Set<string>(); // mints with a closed >=0.01 trip
  let firstSlot = -1;

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const symbol = e.symbol.trim().toUpperCase();
        const priorSymbol = symbolLaunches.get(symbol) ?? 0;
        symbolLaunches.set(symbol, priorSymbol + 1);
        const priorCreator = creatorLaunches.get(e.creator) ?? 0;
        creatorLaunches.set(e.creator, priorCreator + 1);
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            symbol,
            creator: e.creator,
            createdSlot: e.slot,
            createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            meta: priorSymbol >= 1,
            creatorFirst: priorCreator === 0,
            trades: [],
            buyerSol: new Map(),
            totalBuySol: 0,
            totalSellSol: 0,
            maxBuySol: 0,
            creatorBuySol: 0,
            creatorSold: false,
            creatorSoldSlot: -1,
            bigSellSlot: -1,
            lastTradeSlot: e.slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (c === undefined) {
          // First seen via a trade (create predates our window or was not
          // delivered): no symbol/creator history, so it can never pass the
          // meta + creator filters. Track it only as a probe candidate.
          c = {
            mint: e.mint, symbol: '', creator: e.creator, createdSlot: e.slot,
            createPrice: 0, meta: false, creatorFirst: false, trades: [],
            buyerSol: new Map(), totalBuySol: 0, totalSellSol: 0, maxBuySol: 0,
            creatorBuySol: 0, creatorSold: false, creatorSoldSlot: -1,
            bigSellSlot: -1, lastTradeSlot: e.slot,
          };
          coins.set(e.mint, c);
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        c.trades.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol });
        if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.totalBuySol += sol;
          c.buyerSol.set(e.user, (c.buyerSol.get(e.user) ?? 0) + sol);
          if (sol > c.maxBuySol) c.maxBuySol = sol;
          if (e.user === c.creator) c.creatorBuySol += sol;
        } else {
          c.totalSellSol += sol;
          if (sol >= 1) c.bigSellSlot = e.slot;
          if (e.user === c.creator && !c.creatorSold) {
            c.creatorSold = true;
            c.creatorSoldSlot = e.slot;
          }
        }
      }
    }
    // Fills: track spend and closed round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const h = holdings.get(f.mint);
      if (f.side === 'buy' && h !== undefined) {
        h.spentSol += Number(BigInt(f.quote_lamports)) / SOL;
      }
      if (f.side === 'sell') {
        // Position gone from the account => the trip closed.
        // (Account state is applied before onBatch, so this is current.)
        // Checked by caller via state.positions; here just note the mint.
        closedCandidates.add(f.mint);
      }
    }
  }
  const closedCandidates = new Set<string>();

  function recentStats(c: Coin, slot: number) {
    let net = 0;
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (const t of c.trades) {
      if (t.slot < slot - p.flowWindow) continue;
      if (t.buy) { net += t.sol; buy += t.sol; buyers.add(t.user); }
      else { net -= t.sol; sell += t.sol; }
    }
    return { net, buy, sell, buyers: buyers.size };
  }

  function qualifies(c: Coin, state: BotState, slot: number): boolean {
    if (c.createPrice <= 0) return false;
    if (slot - c.createdSlot > p.maxAgeSlots) return false;
    if (p.requireMeta && !c.meta) return false;
    if (!c.creatorFirst) return false;
    if (c.creatorSold) return false;
    if (c.creatorBuySol < p.minCreatorBuySol || c.creatorBuySol > p.maxCreatorBuySol) return false;
    if (c.maxBuySol > p.maxSingleBuySol) return false;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    if (reserve < p.minReserveSol || reserve > p.maxReserveSol) return false;
    const mult = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / c.createPrice;
    if (mult < p.minPriceMult || mult > p.maxPriceMult) return false;
    const total = c.totalBuySol + c.totalSellSol;
    if (total <= 0 || c.totalSellSol / total > p.maxSellShare) return false;
    if (c.buyerSol.size < p.minTotalBuyers) return false;
    let top = 0;
    for (const v of c.buyerSol.values()) if (v > top) top = v;
    if (c.totalBuySol <= 0 || top / c.totalBuySol > p.maxTopBuyerShare) return false;
    const r = recentStats(c, slot);
    if (r.net < p.minNetFlowSol) return false;
    if (r.buyers < p.minRecentBuyers) return false;
    return true;
  }

  // Estimated SOL back if we sold the whole position now, fees included.
  function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens === 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves) / SOL;
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    const gross = (t * vq) / (vt + t);
    const capped = Math.min(gross, Number(curve.real_quote_reserves) / SOL);
    return capped * (1 - 0.0125) - 0.000105;
  }

  return {
    onBatch(state, batch) {
      if (firstSlot < 0) firstSlot = batch.slot;
      ingest(batch);
      // Settle closed trips against the live account.
      for (const mint of closedCandidates) {
        if (!state.positions.has(mint)) {
          const h = holdings.get(mint);
          if (h !== undefined && h.spentSol >= 0.01) roundTrips.add(mint);
          if (h !== undefined && h.kind === 'main') exited.add(mint);
          holdings.delete(mint);
        }
      }
      closedCandidates.clear();
      // Drop holdings the harness closed for us (complete / flatten).
      for (const mint of [...holdings.keys()]) {
        const pendingBuy = [...state.pending.values()].some(
          (o) => o.order.side === 'buy' && o.order.mint === mint,
        );
        if (!state.positions.has(mint) && !pendingBuy && batch.slot - (holdings.get(mint)?.firstSlot ?? batch.slot) > 10) {
          holdings.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const pendingMints = new Set([...state.pending.values()].map((o) => o.order.mint));
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const txSol = Number(state.txFeeLamports()) / SOL;

      const pushSell = (mint: string, tokens: bigint) => {
        if (orders.length >= maxOrders || pendingMints.has(mint)) return false;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 3000 });
        pendingMints.add(mint);
        freeCash -= txSol;
        return true;
      };
      const pushBuy = (mint: string, sol: number) => {
        if (orders.length >= maxOrders) return false;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(sol, cap, freeCash - txSol);
        if (amount < 0.005) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 1500,
        });
        freeCash -= amount + txSol;
        return true;
      };

      // ---- exits first: they free position slots and bank/stop PnL ----
      for (const [mint, pos] of state.positions) {
        const h = holdings.get(mint);
        if (h === undefined) continue;
        const c = coins.get(mint);
        const age = batch.slot - h.firstSlot;
        if (h.kind === 'probe') {
          if (age >= 3) pushSell(mint, pos.token_amount);
          continue;
        }
        const liq = liquidationSol(state, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / SOL;
        const ratio = cost > 0 ? liq / cost : 1;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const creatorDumped = c !== undefined && c.creatorSold && c.creatorSoldSlot >= h.firstSlot;
        const bigSell = c !== undefined && c.bigSellSlot >= h.firstSlot;
        const r = c !== undefined ? recentStats(c, batch.slot) : { net: 0, buy: 0, sell: 0, buyers: 0 };
        const flowFaded = age > 120 && r.net < -0.5;
        const stale = age > p.flatAfterSlots && ratio < 1.15;
        if (
          creatorDumped || bigSell || ratio <= p.stopLoss ||
          ratio >= p.takeProfit ||
          (h.peakRatio >= p.trailArm && ratio < h.peakRatio * (1 - p.trailDrop)) ||
          flowFaded || stale || age > p.hardCapSlots
        ) {
          if (pushSell(mint, pos.token_amount)) h.sellSent = true;
        }
      }

      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

      // ---- adds to main positions still building toward the stake ----
      for (const [mint, h] of holdings) {
        if (h.kind !== 'main' || h.sellSent || pendingMints.has(mint)) continue;
        if (h.spentSol >= p.stakeSol) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.creatorSold) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (h.firstPrice > 0 && Math.abs(price / h.firstPrice - 1) > p.addMaxPriceDrift) continue;
        if (recentStats(c, batch.slot).net < -0.5) continue;
        pushBuy(mint, Math.min(p.chunkSol, p.stakeSol - h.spentSol));
      }

      // ---- new main entries, strongest recent flow first ----
      // Only coins touched by this batch can newly qualify (reserves, price
      // and flow all change on trades), so scan those, not every coin seen.
      if (openSlots > 0) {
        const candidates: { c: Coin; net: number }[] = [];
        const touched = new Set<string>();
        for (const e of batch.events) touched.add(e.mint);
        for (const mint of touched) {
          const c = coins.get(mint);
          if (c === undefined) continue;
          if (holdings.has(c.mint) || exited.has(c.mint) || pendingMints.has(c.mint)) continue;
          if (batch.slot - c.createdSlot > p.maxAgeSlots) continue;
          if (!qualifies(c, state, batch.slot)) continue;
          candidates.push({ c, net: recentStats(c, batch.slot).net });
        }
        candidates.sort((a, b) => b.net - a.net || (a.c.mint < b.c.mint ? -1 : 1));
        for (const { c } of candidates) {
          if (openSlots <= 0) break;
          const curve = state.curves.get(c.mint);
          if (curve === undefined) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (pushBuy(c.mint, Math.min(p.chunkSol, p.stakeSol))) {
            holdings.set(c.mint, {
              kind: 'main', firstSlot: batch.slot, firstPrice: price,
              spentSol: 0, peakRatio: 1, sellSent: false,
            });
            openSlots -= 1;
          }
        }
      }

      // ---- guardrail probes when pacing behind 20 round trips ----
      const elapsed = batch.slot - firstSlot;
      const inFlight = [...holdings.values()].filter((h) => h.kind === 'probe').length;
      const done = roundTrips.size + inFlight;
      const urgent = elapsed > 70_000;
      const maxParallel = urgent ? 3 : 1;
      // One trip per probePacingSlots keeps us ahead of 20 by ~76k slots,
      // well inside a ~100k-slot 6h window, without probing needlessly
      // while main entries are closing trips for free.
      const behind = elapsed > (done + 1) * p.probePacingSlots;
      // The probe scan walks every coin seen; throttle it to every 25 slots
      // (probes are pacing filler, a few slots of delay costs nothing).
      if (behind && inFlight < maxParallel && openSlots > 0 && batch.slot % 25 === 0) {
        // Most liquid untouched coin: deepest real reserve, traded lately,
        // cap comfortably above the probe size. Never a held/exited coin.
        let best: Coin | null = null;
        let bestReserve = 0;
        for (const c of coins.values()) {
          if (holdings.has(c.mint) || exited.has(c.mint) || probed.has(c.mint)) continue;
          if (pendingMints.has(c.mint)) continue;
          if (batch.slot - c.lastTradeSlot > 200) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve < 1.5) continue;
          if (reserve > bestReserve) { bestReserve = reserve; best = c; }
        }
        if (best !== null && pushBuy(best.mint, p.probeSol)) {
          probed.add(best.mint);
          holdings.set(best.mint, {
            kind: 'probe', firstSlot: batch.slot, firstPrice: 0,
            spentSol: 0, peakRatio: 1, sellSent: false,
          });
          openSlots -= 1;
        }
      }

      return orders;
    },
  };
}
