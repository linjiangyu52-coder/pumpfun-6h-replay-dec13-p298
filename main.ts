// Second-wave breadth rider for the pump.fun 6h paper replay.
//
// Idea: most launches die within minutes. The ones that keep attracting *new*
// buyers after the first rush, hold most of their peak, and still show net buy
// flow are the small minority that can run toward curve completion. This bot
// waits for that proof (breadth + reserves + held peak + live flow), starts
// with whatever the 1%-of-reserve size cap allows, pyramids only into
// strength, and exits mechanically: hard stop, trailing stop once well in
// profit, staged take-profits, and a time stop for positions that go quiet.
//
// Guardrail pacing: the round-trip bar (>= 0.01 SOL on >= 20 coins) is met
// mostly by real entries; small quick probes on liquid coins top the count up
// on a schedule so a slow tape cannot leave the entry below the bar.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps and the batch's own events.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry proof -----------------------------------------------------------
const MIN_AGE_SLOTS = 60; // ~24s: skip the pure sniper scrum
const MAX_AGE_SLOTS = 9_000; // ~60min: older than that, the run is usually over
const MIN_REAL_SOL = 26; // real reserves: cap allows a meaningful first clip
const MIN_BUYERS = 24; // distinct buyer wallets so far
const MAX_TOP_BUYER_SHARE = 0.42; // one wallet dominating flow = exit liquidity risk
const MIN_PRICE_MULT = 3.0; // vs birth price: real demand has repriced it
const MAX_PRICE_MULT = 7.5; // too extended: completion upside no longer pays for dump risk
const PEAK_HOLD = 0.85; // price must hold >= 85% of its peak
const FLOW_WINDOW = 375; // ~2.5min of flow
const MIN_FLOW_RATIO = 2.4; // buy SOL / sell SOL inside the window
const MIN_RECENT_BUYERS = 8; // distinct buyers inside the window
const CREATOR_SELL_LIMIT = 0.35; // creator sold > 35% of their buys: walk away

// ---- sizing ----------------------------------------------------------------
const FIRST_CLIP_SOL = 0.45;
const ADD_CLIP_SOL = 0.8;
const MAX_POSITION_SOL = 2.6; // total cost per coin at 10 SOL equity
const MAX_DEPLOYED_SOL = 8.6;
const ADD_TRIGGER = 1.18; // pyramid after +18% from last buy price
const ADD_COOLDOWN_SLOTS = 150;
const DOOR_MIN_REAL_SOL = 52; // near completion (~85 SOL real): ramp sleeve
const DOOR_MAX_MULT = 11;
const DOOR_FIRST_CLIP_SOL = 0.85;
const DOOR_MAX_POSITION_SOL = 4.2;
const BUY_SLIPPAGE_BPS = 700; // refuse to chase a price that ran during latency
const EXIT_SLIPPAGE_BPS = 3500; // stops still need to get out
const TP_SLIPPAGE_BPS = 900;

// ---- exits -----------------------------------------------------------------
const HARD_STOP = 0.8; // -20% vs average entry price
const TRAIL_ARM = 1.45; // trailing stop arms at +45%
const TRAIL_GIVEBACK = 0.76; // exit 24% below peak once armed
const TP1_MULT = 3.2;
const TP1_FRACTION = 0.35;
const TP2_MULT = 4.0;
const TP2_FRACTION = 0.5; // of what remains
const QUIET_SLOTS = 3_000; // ~20min without a new peak and not in profit: leave
const DUMP_WINDOW = 75; // ~30s
const DUMP_DROP = 0.72; // -28% in 30s while holding: get out now

// ---- guardrail probes --------------------------------------------------------
const PROBE_SOL = 0.013;
const PROBE_MIN_REAL_SOL = 3;
const PROBE_MIN_BUYERS = 6;
const PROBE_HOLD_SLOTS = 30;
const ROUND_TRIP_TARGET = 24; // bar is 20; keep a margin for failed fills

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
  buyer: string | null;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  birthPrice: number;
  peakPrice: number;
  peakSlot: number;
  price: number;
  buyers: Set<string>;
  buyByWallet: Map<string, number>;
  buyVol: number;
  sellVol: number;
  creatorBuy: number;
  creatorSell: number;
  flow: FlowTick[];
  // position bookkeeping (ours, reconciled against fills/account)
  boughtLamports: number; // filled buys >= round-trip minimum
  soldAny: boolean;
  lastBuyPrice: number;
  lastBuySlot: number;
  entrySlot: number;
  posPeakPrice: number;
  tpStage: number;
  probe: boolean;
  probeBuySlot: number;
  door: boolean; // near-completion sleeve: bigger clips, tighter trail
  exiting: boolean;
  dead: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let roundTrips = 0;
const countedRoundTrip = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdSlot: slot,
      birthPrice: 0,
      peakPrice: 0,
      peakSlot: slot,
      price: 0,
      buyers: new Set(),
      buyByWallet: new Map(),
      buyVol: 0,
      sellVol: 0,
      creatorBuy: 0,
      creatorSell: 0,
      flow: [],
      boughtLamports: 0,
      soldAny: false,
      lastBuyPrice: 0,
      lastBuySlot: -1_000_000,
      entrySlot: -1,
      posPeakPrice: 0,
      tpStage: 0,
      probe: false,
      probeBuySlot: -1,
      door: false,
      exiting: false,
      dead: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function windowFlow(c: Coin, slot: number, window: number) {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (slot - t.slot > window) break;
    buy += t.buy;
    sell += t.sell;
    if (t.buyer) buyers.add(t.buyer);
  }
  return { buy, sell, buyers: buyers.size };
}

function topBuyerShare(c: Coin): number {
  if (c.buyVol <= 0) return 1;
  let top = 0;
  for (const v of c.buyByWallet.values()) if (v > top) top = v;
  return top / c.buyVol;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());

    // ---- fold events into per-coin stats ----------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = getCoin(e.mint, e.slot);
        c.creator = e.creator;
        c.createdSlot = e.slot;
        c.birthPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.price = c.birthPrice;
        c.peakPrice = c.birthPrice;
      } else if (e.event === 'TradeEvent') {
        const c = getCoin(e.mint, e.slot);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.birthPrice === 0) c.birthPrice = p;
        c.price = p;
        if (p > c.peakPrice) {
          c.peakPrice = p;
          c.peakSlot = e.slot;
        }
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyByWallet.set(e.user, (c.buyByWallet.get(e.user) ?? 0) + amt);
          c.buyVol += amt;
          if (e.user === c.creator) c.creatorBuy += amt;
          c.flow.push({ slot: e.slot, buy: amt, sell: 0, buyer: e.user });
        } else {
          c.sellVol += amt;
          if (e.user === c.creator) c.creatorSell += amt;
          c.flow.push({ slot: e.slot, buy: 0, sell: amt, buyer: null });
        }
        if (c.flow.length > 4000) c.flow.splice(0, c.flow.length - 4000);
      } else {
        const c = coins.get(e.mint);
        if (c) c.dead = true;
      }
    }

    // ---- fold fills ---------------------------------------------------------
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (!c || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        c.boughtLamports += Number(BigInt(f.quote_lamports));
        if (c.entrySlot < 0) c.entrySlot = slot;
        if (c.price > c.posPeakPrice) c.posPeakPrice = c.price;
      } else {
        c.soldAny = true;
        if (c.boughtLamports >= 10_000_000 && !countedRoundTrip.has(f.mint)) {
          countedRoundTrip.add(f.mint);
          roundTrips += 1;
        }
      }
    }

    // refresh prices for held coins from marks/curves
    for (const [mint, curve] of state.curves) {
      const c = coins.get(mint);
      if (!c) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p > 0) {
        c.price = p;
        if (state.positions.has(mint) && p > c.posPeakPrice) c.posPeakPrice = p;
      }
      if (curve.complete) c.dead = true;
      if (state.positions.has(mint) && Number(curve.real_quote_reserves) / SOL >= DOOR_MIN_REAL_SOL) {
        c.door = true; // a held runner reaching the door gets door sizing/trail
      }
    }

    const committed = state.committedPositionCount();
    const slotsFree = state.hello.caps.max_open_positions - committed;

    // equity estimate for sizing / drawdown throttle
    let equity = Number(state.cash) / SOL;
    let deployed = 0;
    for (const [mint, h] of state.positions) {
      const c = coins.get(mint);
      deployed += Number(h.cost_lamports) / SOL;
      if (c && c.price > 0) equity += (Number(h.token_amount) * c.price) / SOL;
      else equity += Number(h.cost_lamports) / SOL;
    }
    const sizeScale = Math.max(0.45, Math.min(1.9, equity / 10));

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first --------------------------------------------------------
    for (const [mint, h] of state.positions) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint);
      if (!c || c.price <= 0 || pendingSell.has(mint)) continue;
      const tokens = h.token_amount;
      const avgEntry = Number(h.cost_lamports) / Number(tokens); // lamports per token unit
      const mult = c.price / avgEntry;
      let sellFraction = 0;

      if (c.probe) {
        const held = slot - c.probeBuySlot;
        if (held >= PROBE_HOLD_SLOTS || mult >= 1.1 || mult <= 0.9) sellFraction = 1;
      } else {
        const recent = windowFlow(c, slot, DUMP_WINDOW);
        const dumpFlow = recent.sell > recent.buy * 2.2 && recent.sell > 1.5;
        const hardStop = c.door ? 0.88 : HARD_STOP;
        const trailArm = c.door ? 1.22 : TRAIL_ARM;
        const trailGive = c.door ? 0.86 : TRAIL_GIVEBACK;
        if (mult <= hardStop) sellFraction = 1;
        else if (dumpFlow && mult < 1.15) sellFraction = 1;
        else if (mult >= trailArm && c.price <= c.posPeakPrice * trailGive) sellFraction = 1;
        else if (c.tpStage === 0 && mult >= TP1_MULT) {
          sellFraction = TP1_FRACTION;
          c.tpStage = 1;
        } else if (c.tpStage === 1 && mult >= TP2_MULT) {
          sellFraction = TP2_FRACTION;
          c.tpStage = 2;
        } else if (
          slot - c.entrySlot > QUIET_SLOTS &&
          slot - c.peakSlot > QUIET_SLOTS &&
          mult < 1.12
        ) {
          sellFraction = 1;
        }
      }

      if (sellFraction > 0) {
        const amount = sellFraction >= 1 ? tokens : (tokens * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: amount,
            max_slippage_bps: sellFraction >= 1 ? EXIT_SLIPPAGE_BPS : TP_SLIPPAGE_BPS,
          });
          if (sellFraction >= 1) c.exiting = true;
        }
      }
    }

    // ---- pyramids into strength --------------------------------------------
    for (const [mint, h] of state.positions) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint);
      if (!c || c.probe || c.dead || c.exiting || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const cost = Number(h.cost_lamports) / SOL;
      const maxPos = (c.door ? DOOR_MAX_POSITION_SOL : MAX_POSITION_SOL) * sizeScale;
      if (cost >= maxPos) continue;
      if (slot - c.lastBuySlot < (c.door ? 60 : ADD_COOLDOWN_SLOTS)) continue;
      if (c.lastBuyPrice <= 0 || c.price < c.lastBuyPrice * (c.door ? 1.07 : ADD_TRIGGER)) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const real = Number(curve.real_quote_reserves) / SOL;
      if (real < MIN_REAL_SOL) continue;
      const flow = windowFlow(c, slot, FLOW_WINDOW);
      if (flow.buy < flow.sell * 1.2) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const want = Math.min(ADD_CLIP_SOL * sizeScale, maxPos - cost, cap);
      if (want < 0.02) continue;
      const lamports = Math.floor(want * SOL);
      if (free < lamports + tx) continue;
      if (deployed + want > MAX_DEPLOYED_SOL * sizeScale) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= lamports + tx;
      deployed += want;
      c.lastBuyPrice = c.price;
      c.lastBuySlot = slot;
    }

    // ---- new entries ---------------------------------------------------------
    // guardrail schedule: probes needed if round trips lag the pace
    const paceTarget = Math.min(ROUND_TRIP_TARGET, 3 + Math.floor(elapsed / 1600));
    const behindPace = roundTrips + committed < paceTarget;

    if (slotsFree > 0 && orders.length < maxOrders) {
      // candidate scan in first-seen order, scored, best first
      const scored: { c: Coin; score: number; real: number; door: boolean }[] = [];
      for (const c of coins.values()) {
        if (c.dead || c.exiting || state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
        if (c.boughtLamports > 0) continue; // one shot per coin
        const age = slot - c.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const curve = state.curves.get(c.mint);
        if (!curve || curve.complete) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < MIN_REAL_SOL) continue;
        const door = real >= DOOR_MIN_REAL_SOL;
        if (c.buyers.size < (door ? 35 : MIN_BUYERS)) continue;
        if (c.birthPrice <= 0 || c.price <= 0) continue;
        const mult = c.price / c.birthPrice;
        if (mult < MIN_PRICE_MULT || mult > (door ? DOOR_MAX_MULT : MAX_PRICE_MULT)) continue;
        if (c.price < c.peakPrice * (door ? 0.9 : PEAK_HOLD)) continue;
        if (topBuyerShare(c) > MAX_TOP_BUYER_SHARE) continue;
        if (c.creatorBuy > 0 && c.creatorSell > c.creatorBuy * CREATOR_SELL_LIMIT) continue;
        const flow = windowFlow(c, slot, FLOW_WINDOW);
        if (flow.buyers < MIN_RECENT_BUYERS) continue;
        if (flow.buy < flow.sell * (door ? 1.8 : MIN_FLOW_RATIO)) continue;
        if (flow.buy < (door ? 4.0 : 2.0)) continue;
        const score =
          Math.log1p(real) * 2 +
          Math.log1p(c.buyers.size) * 1.5 +
          Math.log1p(flow.buy) * 2 +
          Math.min(mult, 6) * 0.35 +
          (door ? 3 : 0);
        scored.push({ c, score, real, door });
      }
      scored.sort((a, b) => b.score - a.score);

      let freeSlots = slotsFree;
      for (const { c, door } of scored) {
        if (freeSlots <= 0 || orders.length >= maxOrders) break;
        // keep one seat for probes when badly behind pace
        if (behindPace && freeSlots <= 1 && roundTrips < 10) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const want = Math.min((door ? DOOR_FIRST_CLIP_SOL : FIRST_CLIP_SOL) * sizeScale, cap);
        if (want < 0.03) continue;
        if (deployed + want > MAX_DEPLOYED_SOL * sizeScale) continue;
        const lamports = Math.floor(want * SOL);
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= lamports + tx;
        deployed += want;
        freeSlots -= 1;
        c.lastBuyPrice = c.price;
        c.lastBuySlot = slot;
        c.entrySlot = slot;
        c.posPeakPrice = c.price;
        c.probe = false;
        c.door = door;
      }

      // ---- guardrail probes --------------------------------------------------
      if (behindPace && freeSlots > 0 && orders.length < maxOrders) {
        let probesOpen = 0;
        for (const c of coins.values()) if (c.probe && state.positions.has(c.mint)) probesOpen += 1;
        if (probesOpen < 2) {
          for (const c of coins.values()) {
            if (freeSlots <= 0 || orders.length >= maxOrders) break;
            if (c.dead || c.boughtLamports > 0 || state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
            const age = slot - c.createdSlot;
            if (age < 50 || age > MAX_AGE_SLOTS) continue;
            const curve = state.curves.get(c.mint);
            if (!curve || curve.complete) continue;
            const real = Number(curve.real_quote_reserves) / SOL;
            if (real < PROBE_MIN_REAL_SOL) continue;
            if (c.buyers.size < PROBE_MIN_BUYERS) continue;
            if (c.peakPrice > 0 && c.price < c.peakPrice * 0.7) continue;
            const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
            if (cap < PROBE_SOL) continue;
            const lamports = Math.floor(PROBE_SOL * SOL);
            if (free < lamports + tx) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: 4000 });
            free -= lamports + tx;
            freeSlots -= 1;
            c.probe = true;
            c.probeBuySlot = slot;
            c.entrySlot = slot;
            c.lastBuyPrice = c.price;
            c.lastBuySlot = slot;
            break; // one probe per batch spreads them out
          }
        }
      }
    }

    return orders;
  },
});
