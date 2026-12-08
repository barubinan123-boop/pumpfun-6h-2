// Deep-reserve momentum rider for the pump.fun bonding-curve replay.
//
// Idea (derived from the dev-window data, not from any other bot): on pump.fun a coin's
// price can never fall below its create price — every trade moves along one constant-product
// curve, so sells only retrace earlier buys. The price path of a coin is therefore a hump:
// a fast run-up right after creation, then a retracement back toward 1.0x. An early sniper
// loses to that shape: by the time its buy fills two slots after the decision, the price is
// already a median 18% above the decision price, and the median coin then peaks only 2%
// above the fill. The edge is later, at depth: when a coin's real SOL reserve first crosses
// 10 SOL, its price is ~1.85x create, the fill lands only ~6% above the decision, and the
// median coin still peaks 14% above the fill with 37% peaking 30% or more — while the
// losers crash a median 43% from the fill, so exits must be tight. So this bot enters only
// at the first crossing of 10 SOL of real reserve while the price is still rising on fresh
// buy flow, takes one small 0.05 SOL position per coin (no pyramid: adding into strength
// consistently bought the top on the dev window), and exits fast through a take-profit
// ladder (a third at +12%, half the rest at +25%), a trailing stop, a stop loss, a flow
// reversal, a creator sell, or a time limit. It cycles through many coins instead of
// concentrating (the dev window holds ~358 coins that reach 10 SOL of reserve, far above
// the 20-coin guardrail). The guardrail needs round trips of at least 0.01 SOL on at
// least 20 coins.
//
// A batch of orders is decided once per slot the harness delivers; orders fill two slots
// later, so every size respects the 1%-of-real-reserve cap at decision time and every buy
// carries a slippage limit against a 2-slot jump. Small stakes keep one bad coin from
// hurting the run.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry mode: 'rq' = first crossing of entryRqMin; 'base' = high-base breakout; 'pullback' = dip inside an uptrend. */
  entryMode: 'rq' | 'base' | 'pullback';
  /** Real SOL reserve at first entry: enter when it first reaches this (and below entryRqMax). */
  entryRqMin: number;
  /** Do not enter a coin whose reserve already passed this (the run-up is spent). */
  entryRqMax: number;
  /** Base mode: current price ratio (over create) must be at least this. */
  baseMinRatio: number;
  /** Base mode: lowest price ratio over the base window must stay at least this (a high base). */
  baseFloorRatio: number;
  /** Base mode: lookback (slots) for the base floor. */
  baseWindow: number;
  /** Base mode: real SOL reserve window at entry. */
  baseRqMin: number;
  baseRqMax: number;
  /** Pullback mode: lookback (slots) for the recent high. */
  pullbackWindow: number;
  /** Pullback mode: enter only at or below this share of the recent high (buy the dip). */
  pullbackMax: number;
  /** Pullback mode: price must still be at least this multiple of the create price (uptrend). */
  pullbackMinTrend: number;
  /** Distinct non-creator buyers needed to enter. */
  minBuyers: number;
  /** Price now must be at least this multiple of the price `riseWindow` slots ago. */
  minRise: number;
  /** Lookback (slots) for the rise check. */
  riseWindow: number;
  /** Net SOL over the flow window needed to enter. */
  minFlowSol: number;
  /** Flow window (slots) for the entry check. */
  flowWindow: number;
  /** First buy of a position (SOL). */
  firstBuySol: number;
  /** Most SOL one position may hold in total (pyramided). */
  stakeMaxSol: number;
  /** Each pyramid add (SOL). */
  addSol: number;
  /** Add only once the price is this multiple of the last add's decision price. */
  addStep: number;
  /** Minimum slots between adds. */
  addMinGap: number;
  /** Add only while the reserve is below this (SOL). */
  addRqMax: number;
  /** Sell everything once value reaches this multiple of cost. */
  takeProfit: number;
  /** Take-profit ladder: sell this share of the tokens at tp1, then this share of the rest at tp2. */
  tp1: number;
  tp1Share: number;
  tp2: number;
  tp2Share: number;
  /** Sell everything once value falls to this multiple of cost. */
  stopLoss: number;
  /** Trailing stop arms once value reaches this multiple of cost. */
  trailArm: number;
  /** ...then sell once value falls to this multiple of its peak value. */
  trailDrop: number;
  /** Sell everything after holding this many slots. */
  maxHold: number;
  /** Flow-reversal exit: net SOL over this window below minus this. */
  flowExitWindow: number;
  flowExitSol: number;
  /** Exit at once on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Reserve (SOL) above which the position rides: looser trail, higher take-profit. */
  rideRqSol: number;
  /** Take-profit while riding. */
  rideTakeProfit: number;
  /** Trailing drop while riding. */
  rideTrailDrop: number;
  /** Stop loss while riding. */
  rideStopLoss: number;
  /** Guardrail pacing: keep the run on pace for this many coins over this many seconds. */
  targetCoins: number;
  paceSecs: number;
  /** Probe round trips (SOL) used only when the coin pace lags. */
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMode: 'rq',
  entryRqMin: 10,
  entryRqMax: 16,
  baseMinRatio: 1.5,
  baseFloorRatio: 1.35,
  baseWindow: 50,
  baseRqMin: 10,
  baseRqMax: 25,
  pullbackWindow: 40,
  pullbackMax: 0.97,
  pullbackMinTrend: 1.3,
  minBuyers: 5,
  minRise: 1.03,
  riseWindow: 30,
  minFlowSol: 0.5,
  flowWindow: 30,
  firstBuySol: 0.05,
  stakeMaxSol: 0.05,
  addSol: 0.05,
  addStep: 1.05,
  addMinGap: 2,
  addRqMax: 60,
  takeProfit: 1.25,
  tp1: 1.12,
  tp1Share: 0.34,
  tp2: 1.25,
  tp2Share: 0.5,
  stopLoss: 0.93,
  trailArm: 1.05,
  trailDrop: 0.97,
  maxHold: 200,
  flowExitWindow: 15,
  flowExitSol: 0.3,
  bigSellSol: 3,
  exitOnDevSell: true,
  buySlipBps: 1000,
  cooldown: 150,
  maxEntries: 2,
  maxExposureSol: 6,
  maxMain: 5,
  rideRqSol: 1000,
  rideTakeProfit: 2,
  rideTrailDrop: 0.8,
  rideStopLoss: 0.85,
  targetCoins: 30,
  paceSecs: 14400,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1_000_000_000n;
const BPS = 10_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Net SOL (lamports) a full sale of `tokens` against (vq, vt) would return, tx fee deducted. */
function sellNetLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const proceeds = q - ceilDiv(q * 95n, BPS) - ceilDiv(q * 30n, BPS);
  return proceeds - 105_000n; // base + priority tx fee
}

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
  price: number;
}

interface Tape {
  created: number;
  creator: Pubkey;
  /** Create-time price as (vq, vt) so ratios stay exact-ish without floats. */
  vq0: bigint;
  vt0: bigint;
  trades: Tick[];
  buyers: Set<Pubkey>;
  devSold: boolean;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: bigint;
  invested: bigint;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastAddSlot: number;
  lastValue: bigint;
  /** Take-profit ladder stage: 0 = none taken, 1 = first third sold, 2 = second third sold. */
  tpStage: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape | undefined => tapes.get(mint);

  /** Net recorded SOL (buys minus sells) over the last `w` slots, in lamports. */
  const flow = (t: Tape, now: number, w: number): bigint => {
    let net = 0n;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price at the latest trade at or before `slot` (0 when the tape has none). */
  const priceAt = (t: Tape, slot: number): number => {
    let price = 0;
    for (const tr of t.trades) {
      if (tr.slot > slot) break;
      price = tr.price;
    }
    return price;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapes.set(e.mint, {
            created: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            trades: [],
            buyers: new Set(),
            devSold: false,
            entries: 0,
            lastExit: -1e12,
          });
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t === undefined) continue;
          const sol = BigInt(e.sol_amount);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (e.is_buy) {
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else {
            if (e.user === t.creator) t.devSold = true;
            if (Number(sol) / 1e9 >= p.bigSellSol) bigSell.add(e.mint);
          }
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          traded.add(e.mint);
        }
      }
      // Prune old ticks (keep a 600-slot tail) and drop tapes of long-dead, never-entered coins.
      for (const [mint, t] of tapes) {
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 600) cut++;
        if (cut > 0) t.trades.splice(0, cut);
        if (!held.has(mint) && t.entries === 0 && now - t.created > 5000) tapes.delete(mint);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves), rq: BigInt(mk.real_quote_reserves) };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: curve.real_quote_reserves };
      };

      // Exits first: take profit, trailing stop, stop loss, time, flow reversal, big sell, dev sell.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (t !== undefined) {
              if (h.filled) t.lastExit = now;
              else t.entries--;
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const tokens = BigInt(pos.token_amount);
        const cost = BigInt(pos.cost_lamports);
        const value = sellNetLamports(tokens, r.vq, r.vt);
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const rqSol = Number(r.rq) / 1e9;
        const riding = rqSol >= p.rideRqSol;
        const tp = riding ? p.rideTakeProfit : p.takeProfit;
        const sl = riding ? p.rideStopLoss : p.stopLoss;
        const td = riding ? p.rideTrailDrop : p.trailDrop;
        // Take-profit ladder first: bank a third at tp1, half the rest at tp2, let the
        // remainder run under the trailing stop. A partial sell resets the peak so the
        // trail re-arms from the smaller remaining position instead of firing at once.
        if (!h.exiting && !pendingByMint.has(mint)) {
          if (h.tpStage === 0 && value * 100n >= cost * BigInt(Math.round(p.tp1 * 100))) {
            const sellTokens = (tokens * BigInt(Math.round(p.tp1Share * 100))) / 100n;
            if (sellTokens > 0n && orders.length < cap) {
              orders.push({ side: 'sell', mint, token_amount: sellTokens.toString(), max_slippage_bps: 10_000 });
              h.tpStage = 1;
              h.peakValue = (value * (100n - BigInt(Math.round(p.tp1Share * 100)))) / 100n;
              continue;
            }
          } else if (h.tpStage === 1 && value * 100n >= cost * BigInt(Math.round(p.tp2 * 100))) {
            const sellTokens = (tokens * BigInt(Math.round(p.tp2Share * 100))) / 100n;
            if (sellTokens > 0n && orders.length < cap) {
              orders.push({ side: 'sell', mint, token_amount: sellTokens.toString(), max_slippage_bps: 10_000 });
              h.tpStage = 2;
              h.peakValue = (value * (100n - BigInt(Math.round(p.tp2Share * 100)))) / 100n;
              continue;
            }
          }
        }
        let exit = h.exiting;
        if (!exit && value * 100n >= cost * BigInt(Math.round(tp * 100))) exit = true;
        if (!exit && value * 100n <= cost * BigInt(Math.round(sl * 100))) exit = true;
        if (!exit && h.peakValue * 100n >= cost * BigInt(Math.round(p.trailArm * 100)) && value * 100n < h.peakValue * BigInt(Math.round(td * 100))) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold) exit = true;
        if (!exit && !riding && t !== undefined && flow(t, now, p.flowExitWindow) < -BigInt(Math.round(p.flowExitSol * 1e9))) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && p.exitOnDevSell && t !== undefined && t.devSold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0n;
      for (const [mint, h] of held) exposure += h.invested;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapeOf(mint);
        if (t === undefined) continue;
        const r = reservesOf(mint);
        if (r === null || r.vt === 0n) continue;
        const price = Number(r.vq) / Number(r.vt);
        const rqSol = Number(r.rq) / 1e9;
        const h = held.get(mint);
        let wantLamports: bigint;
        if (h === undefined) {
          // First buy.
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.buyers.size < p.minBuyers) continue;
          if (t.devSold) continue;
          if (p.entryMode === 'rq') {
            // The reserve just crossed entryRqMin, price still rising on fresh flow.
            if (rqSol < p.entryRqMin || rqSol > p.entryRqMax) continue;
            const oldPrice = priceAt(t, now - p.riseWindow);
            if (oldPrice <= 0 || price < oldPrice * p.minRise) continue;
            if (flow(t, now, p.flowWindow) < BigInt(Math.round(p.minFlowSol * 1e9))) continue;
          } else if (p.entryMode === 'base') {
            // High base: the coin ran up, then held a high floor for baseWindow slots, and
            // is still rising — a base that survives is being accumulated, not dumped.
            if (rqSol < p.baseRqMin || rqSol > p.baseRqMax) continue;
            const createPrice = Number(t.vq0) / Number(t.vt0);
            const ratio = price / createPrice;
            if (ratio < p.baseMinRatio) continue;
            let floor = Infinity;
            for (let i = t.trades.length - 1; i >= 0; i--) {
              const tr = t.trades[i]!;
              if (tr.slot <= now - p.baseWindow) break;
              const r = tr.price / createPrice;
              if (r < floor) floor = r;
            }
            if (floor < p.baseFloorRatio) continue;
            if (flow(t, now, p.flowWindow) < BigInt(Math.round(p.minFlowSol * 1e9))) continue;
          } else if (p.entryMode === 'pullback') {
            // Pullback: the coin ran up (reserve deep, price well above create), then
            // dipped a little off its recent high. Buy the dip inside the uptrend and
            // ride the second leg, instead of chasing the first leg's top.
            if (rqSol < p.baseRqMin || rqSol > p.baseRqMax) continue;
            const createPrice = Number(t.vq0) / Number(t.vt0);
            if (price < createPrice * p.pullbackMinTrend) continue;
            let high = 0;
            for (let i = t.trades.length - 1; i >= 0; i--) {
              const tr = t.trades[i]!;
              if (tr.slot <= now - p.pullbackWindow) break;
              if (tr.price > high) high = tr.price;
            }
            if (high <= 0 || price > high * p.pullbackMax) continue;
            if (flow(t, now, p.flowWindow) < BigInt(Math.round(p.minFlowSol * 1e9))) continue;
          }
          wantLamports = BigInt(Math.round(p.firstBuySol * 1e9));
        } else {
          // Pyramid into strength only: price stepped up from the last add, reserve deepening.
          if (h.exiting || !h.filled) continue;
          if (h.invested >= BigInt(Math.round(p.stakeMaxSol * 1e9))) continue;
          if (rqSol > p.addRqMax) continue;
          if (now - h.lastAddSlot < p.addMinGap) continue;
          if (price < h.lastAddPrice * p.addStep) continue;
          if (h.lastValue < BigInt(h.invested) - BigInt(Math.round(0.02 * 1e9))) continue;
          if (flow(t, now, p.flowWindow) < 0n) continue;
          wantLamports = BigInt(Math.round(p.addSol * 1e9));
          const remaining = BigInt(Math.round(p.stakeMaxSol * 1e9)) - h.invested;
          if (wantLamports > remaining) wantLamports = remaining;
        }
        const capLamports = state.maxBuyLamports(mint);
        let amount = wantLamports;
        if (amount > capLamports) amount = capLamports;
        const exposureLeft = BigInt(Math.round(p.maxExposureSol * 1e9)) - exposure;
        if (amount > exposureLeft) amount = exposureLeft;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < 10_000_000n) continue; // a round trip needs a buy of at least 0.01 SOL
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + txFee;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0n, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastAddSlot: now, lastValue: 0n, tpStage: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      // Guardrail pacing: open a probe when the coin count lags the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRqLamports = (BigInt(Math.round(p.probeSol * 1e9)) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRqLamports * 3n) / 2n) continue;
            if (free < BigInt(Math.round(p.probeSol * 1e9)) + 2n * txFee) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.round(p.probeSol * 1e9)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= BigInt(Math.round(p.probeSol * 1e9)) + txFee;
          }
        }
      }
      return orders;
    },
  };
}
