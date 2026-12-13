// Volume-spike scalper for the Pump.fun paper sprint.
//
// Attention arrives in bursts: a coin that was quiet and suddenly prints
// many times its normal buy volume, from many wallets at once, usually
// has a few minutes of follow-through before the burst fades. This bot
// measures each coin against its own recent baseline, joins only genuine
// spikes (not one whale), and scalps out fast -- small target, tight
// stop, short clock. It trades often and small.
//
// Protocol: agent-fun/replay/v2. hello first, then one batch per slot;
// each batch is answered with exactly one reply line of orders.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000;
const SCALP_SOL = 0.045;
const MIN_TICKET_SOL = 0.012;
const SPIKE_WINDOW = 45; // slots (~18s): the burst itself
const BASELINE_WINDOW = 900; // slots before the burst: normal activity
const MIN_SPIKE_BUY_SOL = 0.5; // absolute floor for the burst
const SPIKE_MULTIPLE = 8; // burst buy rate vs baseline buy rate
const MIN_SPIKE_BUYERS = 7; // a crowd, not a single wallet
const MAX_WHALE_SHARE = 0.35; // biggest single buy vs burst volume
const MAX_SELL_SHARE = 0.25;
const RESERVE_MIN_SOL = 1.5;
const RESERVE_MAX_SOL = 50;
const MAX_AGE_SLOTS = 7200;
const TARGET = 0.8; // bursts that keep going pay for the fades: bank +80%
const TRAIL_ARM = 0.15;
const TRAIL_KEEP = 0.8; // exit at 80% of peak value once armed
const STOP = -0.14;
const CLOCK = 1800; // ~12 minutes and out, burst or no burst
const QUIET = 300;
const SLIPPAGE_BPS = 700;

type Print = { slot: number; sol: number; buy: boolean; user: string };
type Token = {
  mint: string;
  firstSlot: number;
  vQuote: number;
  vToken: number;
  realQuote: number;
  price: number;
  complete: boolean;
  lastPrintSlot: number;
  prints: Print[];
};
type Scalp = { tokens: number; cost: number; openedSlot: number; best: number };

const tokens = new Map<string, Token>();
const scalps = new Map<string, Scalp>();
const sent = new Map<string, { side: string; slot: number }>();
const used = new Set<string>();
let positionCap = 5;
let batchOrderCap = 16;
let sizeCapBps = 100;
let cashLamports = 10 * LAMPORTS_PER_SOL;
let seq = 0;
let startSlot = -1;
let entriesMade = 0;

// Guardrail pace: at least 20 round-trip coins in ~54k slots. If
// spikes are pacing below ~40 entries per window, ease the spike
// filters progressively instead of missing the guardrail.
function relaxation(slot: number): number {
  if (startSlot < 0) startSlot = slot;
  const elapsed = slot - startSlot;
  if (elapsed < 12_000) return 1;
  const expected = (Math.min(elapsed, 54_000) / 54_000) * 26;
  return Math.min(2, Math.max(1, expected / Math.max(1, entriesMade)));
}

function token(mint: string, slot: number): Token {
  let t = tokens.get(mint);
  if (!t) {
    t = {
      mint, firstSlot: slot, vQuote: 0, vToken: 0, realQuote: 0,
      price: 0, complete: false, lastPrintSlot: slot, prints: [],
    };
    tokens.set(mint, t);
  }
  return t;
}

function updateReserves(t: Token, vq: string, vt: string, rq: string): void {
  t.vQuote = Number(vq);
  t.vToken = Number(vt);
  t.realQuote = Number(rq);
  if (t.vToken > 0) t.price = t.vQuote / t.vToken;
}

function cashOutValue(t: Token, amount: number): number {
  if (amount <= 0 || t.vToken <= 0) return 0;
  return ((t.vQuote * amount) / (t.vToken + amount)) * 0.9875;
}

type Spike = { buySol: number; multiple: number; buyers: number; whaleShare: number; sellShare: number };

function measureSpike(t: Token, slot: number): Spike {
  let spikeBuy = 0;
  let spikeSell = 0;
  let biggest = 0;
  let baselineBuy = 0;
  const buyers = new Set<string>();
  for (const p of t.prints) {
    const age = slot - p.slot;
    if (age <= SPIKE_WINDOW) {
      if (p.buy) {
        spikeBuy += p.sol;
        buyers.add(p.user);
        if (p.sol > biggest) biggest = p.sol;
      } else {
        spikeSell += p.sol;
      }
    } else if (age <= SPIKE_WINDOW + BASELINE_WINDOW && p.buy) {
      baselineBuy += p.sol;
    }
  }
  const spikeRate = spikeBuy / SPIKE_WINDOW;
  const baselineRate = baselineBuy / BASELINE_WINDOW;
  // A coin with no baseline at all is brand new, not spiking: require the
  // baseline to exist, then compare rates with a small floor so a nearly
  // dead coin cannot pass on a trivial burst.
  const multiple = baselineBuy > 0 ? spikeRate / Math.max(baselineRate, 200_000) : 0;
  const total = spikeBuy + spikeSell;
  return {
    buySol: spikeBuy / LAMPORTS_PER_SOL,
    multiple,
    buyers: buyers.size,
    whaleShare: spikeBuy > 0 ? biggest / spikeBuy : 1,
    sellShare: total > 0 ? spikeSell / total : 1,
  };
}

function decideOrders(slot: number, active: Set<string>): object[] {
  const orders: object[] = [];

  for (const [mint, s] of scalps) {
    if (orders.length >= batchOrderCap) break;
    if (sent.has(mint)) continue;
    const t = tokens.get(mint);
    if (!t || t.complete || s.tokens <= 0) continue;
    const pnl = s.cost > 0 ? cashOutValue(t, s.tokens) / s.cost - 1 : 0;
    if (pnl > s.best) s.best = pnl;
    const age = slot - s.openedSlot;
    if (
      pnl >= TARGET ||
      pnl <= STOP ||
      (s.best >= TRAIL_ARM && 1 + pnl <= (1 + s.best) * TRAIL_KEEP) ||
      age >= CLOCK ||
      (slot - t.lastPrintSlot > QUIET && age > 200)
    ) {
      orders.push({
        side: "sell", client_id: `v${++seq}`, mint,
        token_amount: String(Math.floor(s.tokens)), max_slippage_bps: SLIPPAGE_BPS,
      });
      sent.set(mint, { side: "sell", slot });
    }
  }

  const committed = new Set<string>(scalps.keys());
  for (const [mint, p] of sent) if (p.side === "buy") committed.add(mint);
  let free = positionCap - committed.size;
  if (free <= 0) return orders;

  const relax = relaxation(slot);
  const spikes: { t: Token; s: Spike }[] = [];
  for (const mint of active) {
    if (scalps.has(mint) || sent.has(mint) || used.has(mint)) continue;
    const t = tokens.get(mint);
    if (!t || t.complete || t.price <= 0) continue;
    if (slot - t.firstSlot > MAX_AGE_SLOTS) continue;
    const reserveSol = t.realQuote / LAMPORTS_PER_SOL;
    if (reserveSol < RESERVE_MIN_SOL / relax || reserveSol > RESERVE_MAX_SOL) continue;
    const s = measureSpike(t, slot);
    if (s.buySol < MIN_SPIKE_BUY_SOL / relax || s.multiple < SPIKE_MULTIPLE / relax) continue;
    if (s.buyers < Math.max(3, Math.ceil(MIN_SPIKE_BUYERS / relax))) continue;
    if (s.whaleShare > MAX_WHALE_SHARE) continue;
    if (s.sellShare > MAX_SELL_SHARE) continue;
    spikes.push({ t, s });
  }
  spikes.sort((a, b) => b.s.multiple * b.s.buySol - a.s.multiple * a.s.buySol);

  for (const { t } of spikes) {
    if (free <= 0 || orders.length >= batchOrderCap) break;
    const cap = Math.floor((t.realQuote * sizeCapBps) / 10_000);
    const amount = Math.min(SCALP_SOL * LAMPORTS_PER_SOL, Math.floor(cap * 0.95), Math.floor(cashLamports * 0.15));
    if (amount < MIN_TICKET_SOL * LAMPORTS_PER_SOL) continue;
    orders.push({
      side: "buy", client_id: `w${++seq}`, mint: t.mint,
      quote_lamports: String(Math.floor(amount)), max_slippage_bps: SLIPPAGE_BPS,
    });
    sent.set(t.mint, { side: "buy", slot });
    used.add(t.mint);
    entriesMade += 1;
    cashLamports -= amount + 105_000;
    free -= 1;
  }
  return orders;
}

function onBatch(batch: any): object[] {
  const slot: number = batch.slot;
  cashLamports = Number(batch.account.cash_lamports);
  for (const f of batch.fills ?? []) sent.delete(f.mint);
  for (const [mint, p] of sent) if (slot - p.slot > 60) sent.delete(mint);

  const present = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    present.add(p.mint);
    const amount = Number(p.token_amount);
    const cost = Number(p.cost_lamports);
    const old = scalps.get(p.mint);
    if (old) {
      old.tokens = amount;
      if (cost > 0) old.cost = cost;
    } else if (amount > 0) {
      scalps.set(p.mint, { tokens: amount, cost, openedSlot: slot, best: 0 });
    }
  }
  for (const mint of [...scalps.keys()]) if (!present.has(mint)) scalps.delete(mint);

  const active = new Set<string>();
  for (const mark of batch.marks ?? []) {
    updateReserves(token(mark.mint, slot), mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }
  for (const e of batch.events ?? []) {
    const t = token(e.mint, e.slot ?? slot);
    if (e.event === "CreateEvent") {
      t.firstSlot = e.slot ?? slot;
      updateReserves(t, e.virtual_quote_reserves, e.virtual_token_reserves, "0");
    } else if (e.event === "TradeEvent") {
      updateReserves(t, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      t.lastPrintSlot = e.slot ?? slot;
      t.prints.push({ slot: e.slot ?? slot, sol: Number(e.sol_amount), buy: !!e.is_buy, user: e.user });
      while (t.prints.length > 0 && slot - t.prints[0].slot > SPIKE_WINDOW + BASELINE_WINDOW + 100) t.prints.shift();
      if (t.prints.length > 800) t.prints.splice(0, t.prints.length - 800);
      active.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      t.complete = true;
    }
  }
  return decideOrders(slot, active);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    positionCap = msg.caps.max_open_positions;
    batchOrderCap = msg.caps.max_orders_per_batch;
    sizeCapBps = msg.caps.max_order_bps_of_real_reserve;
    cashLamports = Number(msg.capital.lamports);
  } else if (msg.type === "batch") {
    let orders: object[] = [];
    try {
      orders = onBatch(msg);
    } catch (err) {
      process.stderr.write(`slot ${msg.slot} error: ${String(err)}\n`);
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
