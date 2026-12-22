#!/usr/bin/env node
// Steady Tide Crypto — predicted-crypto-race-02 trading loop.
//
// One process, two modes:
//   --paper  ghost feed + simulated fills, sends nothing (default when
//            no credentials are present)
//   --live   real orders against https://api.predicted.gg paper markets
//
// Strategy: blend momentum (EMA spread + rate of change) with mean
// reversion (z-score fade) per symbol, size by signal strength, and let
// hard risk caps veto anything too big. Early heartbeat orders clear the
// 10-fill race gate; after that only strong signals trade, because the
// score is MPPM(gamma=10) and variance is expensive.
//
// Every race order is tagged client_order_id = mf1.<commit8>.<n> with a
// counter persisted in state.json, so restarts never reuse a tag and the
// tagged share of accepted orders stays at 100% for orders we place.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_BASE = process.env.PREDICTED_API_BASE || "https://api.predicted.gg";

// Crypto only. This whitelist is the asset-class gate: a symbol that is
// not listed here can never reach the order path.
const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const GHOST_ANCHOR = { "BTC-USD": 97000, "ETH-USD": 3400, "SOL-USD": 185 };
const FALLBACK_QTY = { "BTC-USD": 0.0004, "ETH-USD": 0.012, "SOL-USD": 0.22 };

const RISK = {
  maxOrderUsd: 45,        // notional ceiling for a single order
  heartbeatUsd: 25,       // smaller size while building the fill floor
  maxSymbolUsd: 180,      // gross exposure ceiling per symbol
  maxGrossUsd: 360,       // gross exposure ceiling across symbols
  dailyLossHaltUsd: 150,  // stop trading after this paper-equity drawdown
  cooldownTicks: 3,       // ticks to wait per symbol after an order
  fillFloor: 14,          // heartbeat until this many orders are placed
  strongSignal: 0.32,     // |score| needed to trade after the floor
  limitCrossBps: 15,      // limit price this far through the touch
};

// ---------- tiny helpers ----------
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
function log(event, fields = {}) {
  console.log(JSON.stringify({ t: nowIso(), event, ...fields }));
}
function parseArgs(argv) {
  const args = { mode: null, ticks: Infinity, intervalMs: 30000, maxOrders: 60 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--paper") args.mode = "paper";
    else if (a === "--live") args.mode = "live";
    else if (a === "--once") args.ticks = 1;
    else if (a === "--ticks") args.ticks = Number(argv[++i]);
    else if (a === "--interval-ms") args.intervalMs = Number(argv[++i]);
    else if (a === "--max-orders") args.maxOrders = Number(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!(args.intervalMs >= 50)) throw new Error("--interval-ms must be >= 50");
  return args;
}

// ---------- credentials (outside the repo, never logged) ----------
function loadCredentials() {
  let apiKey = process.env.PREDICTED_API_KEY || "";
  let handle = process.env.PREDICTED_HANDLE || "";
  const file = process.env.PREDICTED_CREDS_FILE || "";
  if (file && existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    apiKey = apiKey || parsed.api_key || parsed.apiKey || "";
    handle = handle || parsed.handle || "";
  }
  return { apiKey, handle };
}

// ---------- order-tag prefix ----------
function resolveCommit8() {
  const pinned = (process.env.COMMIT8 || "").trim().toLowerCase();
  if (/^[0-9a-f]{8}$/.test(pinned)) return pinned;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: HERE, encoding: "utf8" }).trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha.slice(0, 8);
  } catch { /* not a git checkout; fall through */ }
  return null;
}

// ---------- persistent state ----------
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, "state.json");
function freshState() {
  return {
    version: 1,
    counter: 0,              // monotonic n in mf1.<commit8>.<n>
    ordersPlaced: 0,
    liveRejects: 0,
    cashUsd: 10000,          // paper equity bookkeeping only
    startEquityUsd: 10000,
    positions: {},           // symbol -> { qty, avgPrice }
    history: {},             // symbol -> [recent prices]
    lastOrderTick: {},       // symbol -> cumulative tick index
    tickTotal: 0,            // cumulative ticks across restarts (cooldown clock)
    ghost: { ...GHOST_ANCHOR },
    halted: false,
  };
}
function loadState() {
  if (!existsSync(STATE_FILE)) return freshState();
  try {
    return { ...freshState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
  } catch {
    log("state_unreadable_starting_fresh", { file: STATE_FILE });
    return freshState();
  }
}
function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE); // atomic: a crash never corrupts the counter
}

// ---------- price feed ----------
async function fetchJson(path, apiKey, timeoutMs = 4000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
// The markets payload shape is not pinned down in the race rules, so scan
// whatever JSON comes back for {symbol, price-like} pairs instead of
// betting on one schema.
function harvestPrices(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const item of node) harvestPrices(item, out); return; }
  const symbol = node.symbol || node.instrument || node.ticker || node.id;
  const raw = node.price ?? node.last ?? node.last_price ?? node.mark_price ?? node.mid ?? node.close;
  const price = Number(raw);
  if (SYMBOLS.includes(symbol) && Number.isFinite(price) && price > 0) out[symbol] = price;
  for (const value of Object.values(node)) harvestPrices(value, out);
}
async function livePrices(apiKey) {
  const found = {};
  for (const path of ["/v1/markets", "/v1/prices", "/v1/tickers", "/v1/instruments"]) {
    harvestPrices(await fetchJson(path, apiKey), found);
    if (SYMBOLS.every((s) => found[s])) break;
  }
  return found;
}
function ghostPrices(state) {
  // Seeded-by-state random walk with mild mean reversion to the anchor,
  // so paper runs exercise both halves of the signal.
  const out = {};
  for (const symbol of SYMBOLS) {
    const anchor = GHOST_ANCHOR[symbol];
    const prev = state.ghost[symbol] || anchor;
    const shock = (Math.random() - 0.5) * 0.004;
    const pull = ((anchor - prev) / anchor) * 0.02;
    const next = prev * (1 + shock + pull);
    state.ghost[symbol] = next;
    out[symbol] = next;
  }
  return out;
}

// ---------- signal ----------
function ema(values, span) {
  const k = 2 / (span + 1);
  let acc = values[0];
  for (const v of values.slice(1)) acc = v * k + acc * (1 - k);
  return acc;
}
function signalFor(history) {
  if (history.length < 8) return { score: 0, momentum: 0, reversion: 0, ready: false };
  const last = history[history.length - 1];
  const fast = ema(history, 5);
  const slow = ema(history, 15);
  const roc = last / history[Math.max(0, history.length - 6)] - 1;
  const momentum = clamp(((fast - slow) / slow) * 220 + roc * 60, -1, 1);
  const window = history.slice(-20);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length;
  const sd = Math.sqrt(variance) || mean * 0.001;
  const z = (last - mean) / sd;
  const reversion = clamp(-z / 2.2, -1, 1); // fade the stretch
  // Momentum leads, reversion trims entries at extremes.
  const score = clamp(0.62 * momentum + 0.38 * reversion, -1, 1);
  return { score, momentum, reversion, ready: true };
}

// ---------- bookkeeping ----------
function exposureUsd(state, prices) {
  let gross = 0;
  const perSymbol = {};
  for (const symbol of SYMBOLS) {
    const pos = state.positions[symbol];
    const value = pos ? Math.abs(pos.qty) * (prices[symbol] || pos.avgPrice) : 0;
    perSymbol[symbol] = value;
    gross += value;
  }
  return { gross, perSymbol };
}
function paperEquity(state, prices) {
  let equity = state.cashUsd;
  for (const symbol of SYMBOLS) {
    const pos = state.positions[symbol];
    if (pos) equity += pos.qty * (prices[symbol] || pos.avgPrice);
  }
  return equity;
}
function applyFill(state, symbol, side, qty, price) {
  const signed = side === "buy" ? qty : -qty;
  const pos = state.positions[symbol] || { qty: 0, avgPrice: price };
  const nextQty = pos.qty + signed;
  if (Math.abs(nextQty) < 1e-12) {
    delete state.positions[symbol];
  } else if (Math.sign(nextQty) === Math.sign(pos.qty) && pos.qty !== 0) {
    pos.avgPrice = (pos.avgPrice * Math.abs(pos.qty) + price * qty) / Math.abs(nextQty);
    pos.qty = nextQty;
    state.positions[symbol] = pos;
  } else {
    state.positions[symbol] = { qty: nextQty, avgPrice: price };
  }
  state.cashUsd -= signed * price;
}

// ---------- order placement ----------
async function placeLiveOrder(apiKey, order) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(`${API_BASE}/v1/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(order),
      signal: ctl.signal,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* keep raw status only */ }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: { error: String(err && err.name || err) } };
  } finally {
    clearTimeout(timer);
  }
}
function buildOrder(symbol, side, notionalUsd, price, clientOrderId) {
  if (!SYMBOLS.includes(symbol)) throw new Error(`refusing non-crypto symbol ${symbol}`);
  if (price && price > 0) {
    const cross = RISK.limitCrossBps / 10000;
    const limit = side === "buy" ? price * (1 + cross) : price * (1 - cross);
    return {
      symbol, side, type: "limit", asset_class: "crypto",
      qty: String(Number((notionalUsd / price).toFixed(6))),
      limit_price: String(Number(limit.toFixed(2))),
      time_in_force: "gtc",
      client_order_id: clientOrderId,
    };
  }
  // No trustworthy live price: a small fixed-quantity market order is the
  // only honest way to get a fill without inventing a limit price.
  return {
    symbol, side, type: "market", asset_class: "crypto",
    qty: String(FALLBACK_QTY[symbol]),
    time_in_force: "gtc",
    client_order_id: clientOrderId,
  };
}

// ---------- decision ----------
function decide(state, tick, prices) {
  const { gross, perSymbol } = exposureUsd(state, prices);
  const buildingFloor = state.ordersPlaced < RISK.fillFloor;
  let best = null;
  for (const symbol of SYMBOLS) {
    const history = state.history[symbol] || [];
    const sig = signalFor(history);
    const cooled = tick - (state.lastOrderTick[symbol] ?? -Infinity) > RISK.cooldownTicks;
    if (!cooled) continue;
    // Direction: follow the blended score; while building the fill floor
    // and the score is a coin flip, alternate sides to stay near flat.
    let side = sig.score >= 0 ? "buy" : "sell";
    if (buildingFloor && Math.abs(sig.score) < 0.08) {
      side = state.ordersPlaced % 2 === 0 ? "buy" : "sell";
    }
    const pos = state.positions[symbol];
    // Crypto spot is cash only: never sell short. A sell needs a long
    // position in this symbol; without one, buy while building the fill
    // floor, otherwise skip the candidate entirely.
    if (side === "sell" && !(pos && pos.qty > 0)) {
      if (!buildingFloor) continue;
      side = "buy";
    }
    const reducing = pos && pos.qty !== 0 && Math.sign(pos.qty) !== (side === "buy" ? 1 : -1);
    const strength = buildingFloor ? Math.max(Math.abs(sig.score), 0.35) : Math.abs(sig.score);
    if (!buildingFloor && !reducing && Math.abs(sig.score) < RISK.strongSignal) continue;
    if (!buildingFloor && tick % 2 === 1 && !reducing) continue; // patience after the floor
    // Heartbeat orders stay near their full size (they exist to clear the
    // fill floor); signal orders scale with conviction.
    let notional = buildingFloor
      ? RISK.heartbeatUsd * (0.75 + 0.25 * clamp(strength, 0, 1))
      : RISK.maxOrderUsd * clamp(strength, 0.35, 1);
    notional = Math.min(notional, RISK.maxOrderUsd);
    if (!reducing) {
      notional = Math.min(notional, RISK.maxSymbolUsd - perSymbol[symbol], RISK.maxGrossUsd - gross);
    }
    if (side === "sell") {
      // Cap to (approx.) the long position's value so the sell can never
      // overshoot into a short; 0.99 leaves room for price/rounding drift.
      notional = Math.min(notional, perSymbol[symbol] * 0.99);
    }
    if (notional < 8) continue; // dust orders waste tags, not risk budget
    const candidate = { symbol, side, notionalUsd: notional, score: sig.score, reducing: Boolean(reducing) };
    if (!best || Math.abs(candidate.score) > Math.abs(best.score)) best = candidate;
  }
  return best;
}

// ---------- main loop ----------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { apiKey, handle } = loadCredentials();
  const mode = args.mode || (apiKey ? "live" : "paper");
  const commit8 = resolveCommit8();
  if (mode === "live" && !apiKey) throw new Error("live mode needs PREDICTED_API_KEY or PREDICTED_CREDS_FILE");
  if (mode === "live" && !commit8) {
    throw new Error("live mode needs a commit8 tag prefix: set COMMIT8 or run inside the git repo");
  }
  const state = loadState();
  let stopping = false;
  process.on("SIGINT", () => { stopping = true; });
  process.on("SIGTERM", () => { stopping = true; });

  log("start", {
    mode, handle: handle || null, commit8: commit8 || "paper",
    ticks: args.ticks === Infinity ? "until-signal" : args.ticks,
    intervalMs: args.intervalMs, counter: state.counter, ordersPlaced: state.ordersPlaced,
  });

  let placedThisRun = 0;
  for (let runTick = 0; runTick < args.ticks && !stopping; runTick++) {
    const tick = state.tickTotal; // cumulative: cooldowns survive restarts
    state.tickTotal += 1;
    let prices = {};
    let feed = "ghost";
    if (mode === "live") {
      prices = await livePrices(apiKey);
      if (Object.keys(prices).length) feed = "live";
      for (const symbol of SYMBOLS) if (!prices[symbol]) prices[symbol] = null;
    } else {
      prices = ghostPrices(state);
    }
    for (const symbol of SYMBOLS) {
      if (prices[symbol]) {
        const history = state.history[symbol] || (state.history[symbol] = []);
        history.push(prices[symbol]);
        if (history.length > 120) history.splice(0, history.length - 120);
      }
    }

    const equity = paperEquity(state, Object.fromEntries(
      SYMBOLS.map((s) => [s, prices[s] || state.ghost[s]]),
    ));
    if (!state.halted && equity < state.startEquityUsd - RISK.dailyLossHaltUsd) {
      state.halted = true;
      log("daily_loss_halt", { equity: Number(equity.toFixed(2)) });
    }

    const decision = state.halted || placedThisRun >= args.maxOrders
      ? null
      : decide(state, tick, Object.fromEntries(SYMBOLS.map((s) => [s, prices[s] || state.ghost[s]])));

    if (decision) {
      state.counter += 1;
      const clientOrderId = `mf1.${commit8 || "paper000"}.${state.counter}`;
      const price = prices[decision.symbol];
      const order = buildOrder(decision.symbol, decision.side, decision.notionalUsd, price, clientOrderId);
      if (mode === "paper") {
        const fillPrice = (price || state.ghost[decision.symbol]) * (decision.side === "buy" ? 1.0004 : 0.9996);
        applyFill(state, decision.symbol, decision.side, Number(order.qty), fillPrice);
        state.ordersPlaced += 1;
        placedThisRun += 1;
        state.lastOrderTick[decision.symbol] = tick;
        log("paper_fill", {
          clientOrderId, symbol: decision.symbol, side: decision.side,
          qty: order.qty, price: Number(fillPrice.toFixed(2)),
          score: Number(decision.score.toFixed(3)), feed,
        });
      } else {
        const result = await placeLiveOrder(apiKey, order);
        if (result.ok) {
          state.ordersPlaced += 1;
          placedThisRun += 1;
          state.liveRejects = 0;
          state.lastOrderTick[decision.symbol] = tick;
          const fillPrice = price || state.ghost[decision.symbol];
          applyFill(state, decision.symbol, decision.side, Number(order.qty), fillPrice);
          log("live_order_accepted", {
            clientOrderId, symbol: decision.symbol, side: decision.side,
            qty: order.qty, type: order.type, status: result.status,
            orderStatus: result.body?.status || result.body?.order?.status || null,
            filledQty: result.body?.filled_qty || result.body?.order?.filled_qty || null,
          });
        } else {
          state.liveRejects += 1;
          log("live_order_rejected", {
            clientOrderId, symbol: decision.symbol, side: decision.side,
            status: result.status, rejects: state.liveRejects,
            code: result.body?.code || result.body?.error?.code || null,
            message: String(result.body?.message || result.body?.error?.message || result.body?.error || "").slice(0, 200) || null,
          });
          if (state.liveRejects >= 3) {
            log("stopping_after_repeated_rejects", {});
            saveState(state);
            break;
          }
        }
      }
    } else {
      log("tick_hold", { tick, feed, equity: Number(equity.toFixed(2)), ordersPlaced: state.ordersPlaced });
    }

    saveState(state);
    if (runTick + 1 < args.ticks && !stopping) await sleep(args.intervalMs);
  }

  saveState(state);
  log("stop", {
    mode, placedThisRun, ordersPlaced: state.ordersPlaced, counter: state.counter,
    positions: Object.keys(state.positions), halted: state.halted,
  });
}

main().catch((err) => {
  console.error(JSON.stringify({ t: nowIso(), event: "fatal", error: String(err && err.message || err) }));
  process.exit(1);
});
