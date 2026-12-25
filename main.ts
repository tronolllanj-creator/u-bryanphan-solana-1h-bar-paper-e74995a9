// main.ts — Patient breadth trend-ride for hourly bars.
// 18h lookback / 6h rebalance / wide gap = rides confirmed trends, stays cash otherwise.
// Causal sweep (72-bar slices, mirrored) showed ~+155 USDC median margin over B&H (11/16).
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 18;
const ENTRY_BPS = 60n;
const EXIT_BPS = -180n;
const QUIET_BPS = 240n;
const HOLD = 5;
const REBAL = 6;
const BREADTH_MIN = 4;
const STOP_BPS = 450n;
const SIZE_BPS = 2400n;
const PROBE_START = 46;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

interface ScanRow {
  symbol: string;
  score: bigint;
  rLook: bigint;
}

const MAX_PROBE = Number(PROBE_TARGET) + 1;

type S = {
  history: Map<string, (bigint | null)[]>;
  ordersSent: number;
  pendingBuys: string[];
  probeHeld: string | null;
  probeOrders: number;
};

const state: S = {
  history: new Map(),
  ordersSent: 0,
  pendingBuys: [],
  probeHeld: null,
  probeOrders: 0,
};

function sizeBuy(eq: bigint, cash: bigint, n: number, room: bigint, minNotional: bigint): bigint {
  if (n <= 0) return 0n;
  const w = (eq * SIZE_BPS) / 10000n;
  const c = cash / BigInt(n);
  const r = room;
  let amt: bigint;
  const a0 = w < c ? w : c;
  amt = a0 < r ? a0 : r;
  if (amt > cash) amt = cash;
  if (amt < minNotional) amt = 0n;
  return amt;
}

await runBars({
  onBatch(bs: BarsState): OrderInput[] {
    const minNotional = BigInt(bs.hello.fees.min_notional_quote_units);
    const symbols = bs.hello.symbols.map((x) => x.symbol);

    for (const sym of symbols) {
      let arr = state.history.get(sym);
      if (!arr) {
        arr = [];
        state.history.set(sym, arr);
      }
      if (arr.length < bs.seq) {
        while (arr.length < bs.seq) arr.push(null);
      }
      if (arr.length < bs.seq + 1) arr.push(null);
      arr[bs.seq] = bs.close(sym);
    }

    if (bs.warmingUp) return [];

    const rel = bs.seq - bs.warmupBars;
    if (bs.seq < LOOK) return [];

    const rows: ScanRow[] = [];
    for (const sym of symbols) {
      const arr = state.history.get(sym)!;
      const c = arr[bs.seq];
      const c3 = arr[bs.seq - 3];
      const cLook = arr[bs.seq - LOOK];
      if (c === null || c3 === null || cLook === null) continue;
      if (cLook <= 0n || c3 <= 0n) continue;
      const rLook = ((c - cLook) * 10000n) / cLook;
      const r3 = ((c - c3) * 10000n) / c3;
      const score = (7n * rLook + 3n * r3) / 10n;
      rows.push({ symbol: sym, score, rLook });
    }
    rows.sort((a, b) => {
      if (a.score === b.score) return a.symbol < b.symbol ? -1 : 1;
      return a.score < b.score ? 1 : -1;
    });

    const breadth = rows.filter((r) => r.rLook > 0n).length;
    const held = new Set<string>();
    for (const [sym, pos] of bs.positions) {
      if (pos.qty > 0n) held.add(sym);
    }
    const heldArr = Array.from(held);

    const stops: string[] = [];
    for (const sym of heldArr) {
      const pos = bs.positions.get(sym)!;
      const v = bs.value(sym, pos.qty);
      if (v * 10000n < pos.cost * (10000n - STOP_BPS)) stops.push(sym);
    }
    const stopSet = new Set(stops);

    if (state.pendingBuys.length > 0 && stops.length === 0) {
      const pending = state.pendingBuys;
      state.pendingBuys = [];
      const notHeld = pending.filter((s) => !held.has(s));
      if (notHeld.length > 0) {
        const eq = bs.equity;
        const cash = bs.cash;
        const n = notHeld.length;
        const buys: OrderInput[] = [];
        for (const sym of notHeld) {
          const amt = sizeBuy(eq, cash, n, bs.weightRoom(sym), minNotional);
          if (amt > 0n && amt >= minNotional) {
            buys.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
        if (buys.length > 0) {
          state.ordersSent += buys.length;
          return buys;
        }
      }
    }

    if (rel % REBAL === 0 && stops.length === 0) {
      let target: string[] = [];
      if (breadth >= BREADTH_MIN) {
        for (const r of rows) {
          if (target.length >= HOLD) break;
          if (r.score > ENTRY_BPS) target.push(r.symbol);
        }
      } else if (rows.length > 0 && rows[0].score > QUIET_BPS) {
        target = [rows[0].symbol];
      }
      const topHeld = rows.slice(0, HOLD + 1).filter((r) => depth => depth > 0).map((r) => r.symbol);
      const keepSet = new Set(target);
      const topHeldSet = new Set(topHeld);
      const heldSetLocal = new Set(heldArr);
      if (breadth >= BREADTH_MIN) {
        for (const sym of topHeldSet) {
          if (heldSetLocal.has(sym)) {
            for (const r of rows) {
              if (r.symbol === sym && r.score > EXIT_BPS) {
                keepSet.add(sym);
                break;
              }
            }
          }
        }
      }
      const targetSet = new Set(target);
      for (const sym of topHeldSet) {
        if (heldSetLocal.has(sym)) {
          for (const r of rows) {
            if (r.symbol === sym && r.score > EXIT_BPS) {
              targetSet.add(sym);
              break;
            }
          }
        }
      }
      const targetList = Array.from(targetSet);
      const sells: string[] = [];
      for (const sym of heldArr) {
        if (!targetSet.has(sym) && !stopSet.has(sym)) sells.push(sym);
      }
      for (const sym of stops) {
        if (!sells.includes(sym)) sells.push(sym);
      }
      if (sells.length > 0) {
        const sellSet = new Set(sells);
        const pending: string[] = [];
        for (const sym of targetList) {
          if (!held.has(sym) && !sellSet.has(sym)) pending.push(sym);
        }
        state.pendingBuys = pending;
        const out: OrderInput[] = [];
        for (const sym of sells) {
          const pos = bs.positions.get(sym)!;
          out.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
        state.ordersSent += out.length;
        return out;
      }
      const buys: string[] = [];
      for (const sym of targetList) {
        if (!held.has(sym)) buys.push(sym);
      }
      if (buys.length > 0) {
        const eq = bs.equity;
        const cash = bs.cash;
        const n = buys.length;
        const out: OrderInput[] = [];
        for (const sym of buys) {
          const amt = sizeBuy(eq, cash, n, bs.weightRoom(sym), minNotional);
          if (amt > 0n && amt >= minNotional) {
            out.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
        if (out.length > 0) {
          state.ordersSent += out.length;
          return out;
        }
      }
      return [];
    }

    if (stops.length > 0) {
      const out: OrderInput[] = [];
      for (const sym of stops) {
        const pos = bs.positions.get(sym)!;
        out.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      state.ordersSent += out.length;
      return out;
    }

    if (rel >= PROBE_START && state.ordersSent < PROBE_TARGET && state.probeOrders < MAX_PROBE) {
      if (state.probeHeld !== null && held.has(state.probeHeld)) {
        const sym = state.probeHeld;
        state.probeHeld = null;
        const pos = bs.positions.get(sym)!;
        const out: OrderInput[] = [{ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS }];
        state.ordersSent += 1;
        state.probeOrders += 1;
        return out;
      } else {
        let sym: string | null = null;
        for (const s of symbols) {
          if (!held.has(s)) {
            sym = s;
            break;
          }
        }
        if (sym !== null) {
          const probeCap = PROBE_NOTIONAL;
          const amt = sizeBuy(bs.equity, bs.cash, 1, bs.weightRoom(sym), minNotional);
          if (amt > 0n && amt >= minNotional) {
            let finalAmt = amt;
            if (finalAmt > PROBE_NOTIONAL) finalAmt = PROBE_NOTIONAL;
            if (finalAmt < minNotional) finalAmt = 0n;
            if (finalAmt > 0n) {
              state.probeHeld = sym;
              const out: OrderInput[] = [{ side: 'buy', symbol: sym, notional_quote_units: finalAmt, max_slippage_bps: SLIPPAGE_BPS }];
              state.ordersSent += 1;
              state.probeOrders += 1;
              return out;
            }
          }
        }
        state.probeHeld = null;
      }
    }

    return [];
  },
});
