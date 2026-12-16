// Solana hourly bars sprint bot: cross-sectional trend/momentum rotation with risk control.
//
// The final window is 72 hourly bars collected after entries close, so this bot is built for
// regime robustness rather than fit to the dev window:
//   - Per-asset trend state from a fast/slow EMA pair (seeded from the first close so a short
//     window still gets signals early) plus price vs the slow EMA.
//   - A one-shot starter core: a few bars in, if most assets already show positive short
//     momentum, deploy into the early leaders so a rally that starts at bar 0 is not missed;
//     starter positions get a grace window where only the trailing stop can exit them.
//   - Every few bars, rank assets by volatility-adjusted momentum, hold the top few trending
//     names, size by a mix of score and inverse volatility, and scale total deployment by
//     market breadth (share of assets in an uptrend).
//   - Exits run every bar: trend break or a trailing stop from the position's peak close.
//   - A no-trade band keeps turnover (and the 15 bps round-trip cost) down, and a trade-count
//     guard makes sure the 8-trade minimum bar is met even in a flat window.
//
// Everything is a pure function of the bars seen so far: no clock, no randomness, no network,
// so the two grading executions produce byte-identical action logs.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (chosen on dev data plus drift/mirror robustness scenarios, not dev PnL alone) ---
const FAST = 3;          // fast EMA span (bars)
const SLOW = 10;         // slow EMA span (bars)
const MOM = 10;          // momentum lookback (bars)
const VOLWIN = 16;       // volatility lookback (bars)
const TOPK = 3;          // names held in normal breadth
const TOPK_HI = 4;       // names held when breadth is strong
const REB = 6;           // rebalance every REB tradable bars
const START = 4;         // first tradable bar index that may trade
const TRAIL = 0.07;      // trailing stop from peak close
const BAND = 0.07;       // no-trade band on weight drift
const MINMOM = 0.0015;   // momentum must clear this to enter (filters noise rotations)
const EXIT_BARS = 2;     // trend must stay broken this many bars before a trend exit
const PXBUF = 0.005;     // price-vs-slow-EMA buffer for trend state
const ENTRYBUF = 0.998;  // fast EMA may sit this far under slow EMA and still enter
const DEPLOY = 0.98;     // max fraction of equity deployed
const FLOOR = 0.5;       // breadth scaling floor
const SMOM = 4;          // starter momentum lookback
const SBREADTH = 4;      // starter needs at least this many assets with positive SMOM return
const STOPK = 4;         // starter holds up to this many leaders
const SDEPLOY = 0.95;    // starter deployment fraction
const GRACE = 12;        // bars where starter positions exit only on the trailing stop
const SLIP_BPS = 500;    // max_slippage_bps on every order (impact here is tiny; avoid rejects)

interface AssetState {
  closes: number[];      // close prices, oldest first, in USDC per unit
  emaFast: number;
  emaSlow: number;
  broken: number;        // consecutive bars the trend state has been broken
  peak: number;          // highest close since the position opened (0 when flat)
}

const assets = new Map<string, AssetState>();
let started = false;
let graceUntil = -1;
const graceSyms = new Set<string>();
let filledTrades = 0;

function emaStep(prev: number, x: number, span: number): number {
  return prev + (2 / (span + 1)) * (x - prev);
}

function momentum(a: AssetState, lookback: number): number | null {
  const n = a.closes.length;
  if (n <= lookback) return null;
  return a.closes[n - 1] / a.closes[n - 1 - lookback] - 1;
}

function volatility(a: AssetState, lookback: number): number {
  const n = a.closes.length;
  const w = Math.min(lookback, n - 1);
  if (w < 2) return 1e-9;
  const rets: number[] = [];
  for (let i = n - w; i < n; i++) rets.push(Math.log(a.closes[i] / a.closes[i - 1]));
  const mu = rets.reduce((s, r) => s + r, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mu) * (r - mu), 0) / rets.length);
  return sd + 1e-9;
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) {
      assets.set(s.symbol, { closes: [], emaFast: 0, emaSlow: 0, broken: 0, peak: 0 });
    }
  },

  onBatch(state, batch) {
    // Fold this batch's bars into per-asset history and indicators.
    for (const bar of batch.bars) {
      const a = assets.get(bar.symbol);
      if (!a) continue;
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 6;
      const px = Number(BigInt(bar.c)) / 10 ** scale;
      if (a.closes.length === 0) {
        a.emaFast = px;
        a.emaSlow = px;
      } else {
        a.emaFast = emaStep(a.emaFast, px, FAST);
        a.emaSlow = emaStep(a.emaSlow, px, SLOW);
      }
      a.closes.push(px);
      const trendOk = a.emaFast > a.emaSlow && px > a.emaSlow * (1 - PXBUF);
      a.broken = trendOk ? 0 : a.broken + 1;
      const held = state.positions.get(bar.symbol);
      if (held && held.qty > 0n) a.peak = Math.max(a.peak, px);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars; // tradable bar index, 0-based
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const capW = state.hello.caps.max_weight_bps / 10_000;

    const curWeight = (symbol: string): number => {
      const p = state.positions.get(symbol);
      if (!p || p.qty === 0n) return 0;
      return Number(state.value(symbol, p.qty)) / equity;
    };

    // Desired target weights for this bar (only symbols we want to change appear).
    const targets = new Map<string, number>();

    // Exits first: trend break (outside the starter grace window) or trailing stop.
    for (const [symbol, a] of assets) {
      const p = state.positions.get(symbol);
      if (!p || p.qty === 0n) continue;
      const px = a.closes[a.closes.length - 1];
      const inGrace = rel <= graceUntil && graceSyms.has(symbol);
      const trailHit = a.peak > 0 && px < a.peak * (1 - TRAIL);
      if (trailHit || (!inGrace && a.broken >= EXIT_BARS)) targets.set(symbol, 0);
    }

    // Starter core: deploy once into early momentum leaders when breadth confirms.
    if (!started && rel >= Math.max(START, SMOM)) {
      started = true;
      const rets = new Map<string, number>();
      let up = 0;
      for (const [symbol, a] of assets) {
        const m = momentum(a, SMOM);
        if (m === null) continue;
        rets.set(symbol, m);
        if (m > 0) up++;
      }
      if (up >= SBREADTH) {
        const ranked = [...rets.entries()]
          .filter(([, m]) => m > 0)
          .sort((x, y) => y[1] - x[1])
          .slice(0, STOPK)
          .map(([s]) => s);
        if (ranked.length > 0) {
          const w = Math.min(capW, SDEPLOY / ranked.length);
          for (const s of ranked) targets.set(s, w);
          graceUntil = rel + GRACE;
          graceSyms.clear();
          for (const s of ranked) graceSyms.add(s);
        }
      }
    }

    // Rotation: rank by volatility-adjusted momentum on rebalance bars.
    if (rel >= START && rel % REB === 0) {
      const scores = new Map<string, { score: number; sd: number }>();
      for (const [symbol, a] of assets) {
        if (a.closes.length === 0) continue;
        const px = a.closes[a.closes.length - 1];
        const nearTrend = a.emaFast > a.emaSlow * ENTRYBUF && px > a.emaSlow * (1 - PXBUF * 2);
        if (!nearTrend) continue;
        const m = momentum(a, MOM);
        if (m === null || m <= MINMOM) continue;
        const sd = volatility(a, VOLWIN);
        scores.set(symbol, { score: m / (sd * Math.sqrt(MOM) + 1e-9), sd });
      }
      let up = 0;
      for (const a of assets.values()) if (a.broken === 0 && a.closes.length > 0) up++;
      const topk = up >= 5 ? TOPK_HI : TOPK;
      const ranked = [...scores.entries()]
        .sort((x, y) => y[1].score - x[1].score)
        .slice(0, topk)
        .map(([s]) => s);
      const deploy = up >= 5 ? DEPLOY : DEPLOY * Math.max(FLOOR, up / assets.size);
      const target = new Map<string, number>();
      if (ranked.length > 0) {
        const wts = new Map<string, number>();
        let tot = 0;
        for (const s of ranked) {
          const sc = scores.get(s)!;
          const w = Math.pow(Math.max(sc.score, 0.05), 0.6) / Math.pow(sc.sd, 0.5);
          wts.set(s, w);
          tot += w;
        }
        for (const s of ranked) target.set(s, Math.min(capW, (wts.get(s)! / tot) * deploy));
        // Redistribute weight clipped by the per-asset cap to names with room.
        let placed = 0;
        for (const v of target.values()) placed += v;
        const over = deploy - placed;
        if (over > 0.001) {
          let roomTot = 0;
          const room = new Map<string, number>();
          for (const s of ranked) {
            const r = capW - target.get(s)!;
            if (r > 1e-9) {
              room.set(s, r);
              roomTot += r;
            }
          }
          if (roomTot > 0) {
            for (const [s, r] of room) target.set(s, target.get(s)! + (over * r) / roomTot);
          }
        }
      }
      for (const symbol of assets.keys()) {
        if (targets.has(symbol)) continue;
        const cur = curWeight(symbol);
        const tgt = target.get(symbol) ?? 0;
        if (tgt === 0 && cur > 0) targets.set(symbol, 0);
        else if (Math.abs(tgt - cur) >= BAND) targets.set(symbol, tgt);
      }
    }

    // Trade-count guard: the minimum bar needs 8 trades; nudge the strongest name if behind.
    if ((rel === 30 || rel === 44 || rel === 58) && filledTrades < 8) {
      let best: string | null = null;
      let bestM = -Infinity;
      for (const [symbol, a] of assets) {
        const m = momentum(a, 6);
        if (m !== null && m > bestM) {
          bestM = m;
          best = symbol;
        }
      }
      if (best !== null) targets.set(best, curWeight(best) > 0.06 ? 0 : 0.12);
    }

    if (targets.size === 0) return [];

    // Translate target weights into orders: sells first, then buys bounded by cash and caps.
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const [symbol, tgt] of targets) {
      const p = state.positions.get(symbol);
      if (!p || p.qty === 0n) continue;
      const curVal = Number(state.value(symbol, p.qty));
      const tgtVal = tgt * equity;
      if (curVal <= tgtVal + 1) continue;
      const sellVal = curVal - tgtVal;
      const qty = tgt === 0 ? p.qty : (p.qty * BigInt(Math.round(sellVal))) / BigInt(Math.max(1, Math.round(curVal)));
      if (qty <= 0n) continue;
      if (tgt !== 0 && sellVal < minNotional) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
      if (tgt === 0) assets.get(symbol)!.peak = 0;
    }
    for (const [symbol, tgt] of targets) {
      if (tgt <= 0) continue;
      const p = state.positions.get(symbol);
      const curVal = p ? Number(state.value(symbol, p.qty)) : 0;
      const want = tgt * equity - curVal;
      if (want < minNotional) continue;
      let spend = BigInt(Math.round(want));
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < BigInt(minNotional)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_BPS });
      cashLeft -= spend;
      const a = assets.get(symbol)!;
      if (a.peak === 0 && a.closes.length > 0) a.peak = a.closes[a.closes.length - 1];
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
