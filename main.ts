// Solana hourly paper bot, variant B: volatility-adjusted momentum.
// Deterministic paper trading only; reads bars on stdin, replies orders on
// stdout (agent-fun/bars-replay/v1). No network, no clock, no randomness,
// and no lookahead: a decision on bar k uses closes up to k and fills at
// bar k+1's open under the harness latency rule.
//
// Design notes:
//  - A light 14% equal-weight starter basket (2% a name) keeps some market
//    exposure from bar one without committing the book before any signal.
//  - Twice a day (every 12 bars) names are scored by 12-bar return divided
//    by the standard deviation of their hourly log returns over the same
//    window, so a calm grind outranks a jumpy spike of the same size.
//  - Only names up more than 1% over 12 bars qualify; up to 4 are held at
//    equal weight inside a 92% gross budget, 24% maximum in one name.
//  - A 3%-of-equity no-trade band limits churn against the 15 bps a side
//    fee-plus-slippage model; exits settle a bar before entries spend them.

import { createInterface } from 'node:readline';

const WINDOW = 12;
const STEP = 12;
const MAX_NAMES = 4;
const MIN_RETURN = 0.01;
const STARTER = 0.14;
const GROSS = 0.92;
const PER_NAME_CAP = 0.24;
const BAND = 0.03;
// Slippage bound versus the latest close: room for a normal hourly gap,
// refusal for a dislocated open.
const SLIPPAGE_BPS = 300;

interface Sym { symbol: string; price_scale: number; qty_scale: number }
interface Acct {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: { symbol: string; qty: string }[];
}

let universe: Sym[] = [];
let warmup = 0;
let scale = 6;
const series = new Map<string, number[]>();
const lastPx = new Map<string, number>();
let seen = -1;
let opened = false;
let queuedTargets: Map<string, number> | null = null;
let seqNo = 0;

const toUsd = (raw: string): number => Number(raw) / 10 ** scale;

function holdings(acct: Acct): Map<string, { qty: bigint; usd: number }> {
  const map = new Map<string, { qty: bigint; usd: number }>();
  for (const p of acct.positions) {
    const meta = universe.find((s) => s.symbol === p.symbol);
    if (!meta) continue;
    const qty = BigInt(p.qty);
    map.set(p.symbol, { qty, usd: (Number(qty) / 10 ** meta.qty_scale) * (lastPx.get(p.symbol) ?? 0) });
  }
  return map;
}

type Wire =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function makeBuy(symbol: string, usd: number, cash: number): Wire | null {
  const units = BigInt(Math.floor(Math.min(usd, cash * 0.995) * 10 ** scale));
  if (units < 1_000_000n) return null;
  seqNo += 1;
  return { side: 'buy', client_id: `b${seqNo}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_BPS };
}

function makeSell(symbol: string, qty: bigint): Wire | null {
  if (qty <= 0n) return null;
  seqNo += 1;
  return { side: 'sell', client_id: `b${seqNo}`, symbol, qty: qty.toString(), max_slippage_bps: SLIPPAGE_BPS };
}

/** Risk-adjusted score: window return per unit of hourly volatility. */
function scoreWindow(hist: number[]): { ret: number; score: number } | null {
  if (hist.length <= WINDOW) return null;
  const tail = hist.slice(hist.length - WINDOW - 1);
  const ret = tail[tail.length - 1]! / tail[0]! - 1;
  const logs: number[] = [];
  for (let i = 1; i < tail.length; i++) logs.push(Math.log(tail[i]! / tail[i - 1]!));
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length);
  return { ret, score: ret / Math.max(sd, 0.001) };
}

function desiredWeights(): Map<string, number> {
  const scored = universe
    .map((s) => ({ symbol: s.symbol, ...(scoreWindow(series.get(s.symbol) ?? []) ?? { ret: -1, score: -Infinity }) }))
    .filter((x) => x.ret > MIN_RETURN)
    .sort((x, y) => y.score - x.score || (x.symbol < y.symbol ? -1 : 1))
    .slice(0, MAX_NAMES);
  const weights = new Map<string, number>(universe.map((s) => [s.symbol, 0]));
  if (scored.length > 0) {
    const w = Math.min(PER_NAME_CAP, GROSS / scored.length);
    for (const x of scored) weights.set(x.symbol, w);
  }
  return weights;
}

function buysToward(weights: Map<string, number>, acct: Acct): Wire[] {
  const equity = toUsd(acct.equity_quote_units);
  const held = holdings(acct);
  let cash = toUsd(acct.cash_quote_units);
  const out: Wire[] = [];
  for (const s of universe) {
    const gap = (weights.get(s.symbol) ?? 0) * equity - (held.get(s.symbol)?.usd ?? 0);
    if (gap > BAND * equity) {
      const order = makeBuy(s.symbol, gap, cash);
      if (order && order.side === 'buy') {
        out.push(order);
        cash -= toUsd(order.notional_quote_units);
      }
    }
  }
  return out;
}

function onBatch(acct: Acct): Wire[] {
  const equity = toUsd(acct.equity_quote_units);
  if (queuedTargets !== null) {
    const weights = queuedTargets;
    queuedTargets = null;
    return buysToward(weights, acct);
  }
  if (!opened) {
    opened = true;
    const starter = new Map<string, number>(
      universe.filter((s) => lastPx.has(s.symbol)).map((s) => [s.symbol, STARTER / universe.length]),
    );
    // Starter slices are below the rebalance band, so buy them directly.
    let cash = toUsd(acct.cash_quote_units);
    const out: Wire[] = [];
    for (const [symbol, w] of starter) {
      const order = makeBuy(symbol, w * equity, cash);
      if (order && order.side === 'buy') {
        out.push(order);
        cash -= toUsd(order.notional_quote_units);
      }
    }
    return out;
  }
  if (seen < WINDOW || (seen - WINDOW) % STEP !== 0) return [];
  const weights = desiredWeights();
  const held = holdings(acct);
  const sells: Wire[] = [];
  for (const s of universe) {
    const pos = held.get(s.symbol);
    if (!pos || pos.usd <= 0) continue;
    const excess = pos.usd - (weights.get(s.symbol) ?? 0) * equity;
    if (excess > BAND * equity) {
      const frac = Math.min(1, excess / pos.usd);
      const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      const order = makeSell(s.symbol, qty);
      if (order) sells.push(order);
    }
  }
  if (sells.length > 0) {
    queuedTargets = weights;
    return sells;
  }
  return buysToward(weights, acct);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    universe = msg.symbols as Sym[];
    warmup = (msg.warmup_bars as number | undefined) ?? 0;
    scale = (msg.capital as { quote_scale: number }).quote_scale;
    for (const s of universe) series.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    seen += 1;
    for (const bar of msg.bars as { symbol: string; c: string }[]) {
      const meta = universe.find((s) => s.symbol === bar.symbol);
      if (!meta) continue;
      const px = Number(bar.c) / 10 ** meta.price_scale;
      lastPx.set(bar.symbol, px);
      series.get(bar.symbol)?.push(px);
    }
    const seq = msg.seq as number;
    const orders = seq < warmup ? [] : onBatch(msg.account as Acct);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
