import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { Ledger } from "../dist/ledger.js";
import {
  BASE_NETWORK,
  BASE_PAY_TO,
  BASE_USDC_ASSET,
  ROUTES,
  atomicToUsdNumber,
  billHostedCall,
  chargeHostedCall,
  effectiveCapUsd,
  isPinnedBaseRequirement,
  parseGlobalCapUsd,
  paymentRequiredText,
  routeAnnotations,
  routeArgsError,
} from "../dist/routes.js";
import {
  IDLE_TTL_MS,
  MAX_SESSIONS_PER_TOKEN,
  claimSessionSlot,
  httpFailure,
  idleSessionIds,
  startHttpServer,
} from "../dist/httpServer.js";
import { resolveMarkupPct } from "../dist/index.js";

function tempLedger() {
  const dir = mkdtempSync(join(tmpdir(), "vd-mcp-"));
  const ledger = new Ledger(join(dir, "ledger.json"));
  return {
    ledger,
    path: join(dir, "ledger.json"),
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const paidBody = "{\"asset\":\"BTC\",\"secret\":\"PAID_BODY\"}";

test("global cap cannot raise a route cap", () => {
  assert.equal(effectiveCapUsd(0.05, undefined), 0.05);
  assert.equal(effectiveCapUsd(0.01, 0.1), 0.01);
  assert.equal(effectiveCapUsd(0.05, 0.01), 0.01);
  assert.equal(effectiveCapUsd(0.05, 0), 0);
  assert.equal(parseGlobalCapUsd(undefined), undefined);
  assert.equal(parseGlobalCapUsd("  "), undefined);
  assert.equal(parseGlobalCapUsd("nope"), undefined);
  assert.equal(parseGlobalCapUsd("-1"), undefined);
  assert.equal(parseGlobalCapUsd("0.10"), 0.1);
});

test("payment policy pins Base network, official USDC, and payTo", () => {
  const ok = {
    network: BASE_NETWORK,
    asset: BASE_USDC_ASSET.toLowerCase(),
    payTo: BASE_PAY_TO.toLowerCase(),
    amount: "50000",
  };
  assert.equal(isPinnedBaseRequirement(ok, 0.05), true);
  assert.equal(isPinnedBaseRequirement({ ...ok, amount: "50001" }, 0.05), false);
  assert.equal(isPinnedBaseRequirement({ ...ok, network: "eip155:1" }, 0.05), false);
  assert.equal(isPinnedBaseRequirement({ ...ok, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, 0.05), false);
  assert.equal(isPinnedBaseRequirement({ ...ok, asset: "0x0000000000000000000000000000000000000000" }, 0.05), false);
  assert.equal(isPinnedBaseRequirement({ ...ok, payTo: "0x0000000000000000000000000000000000000001" }, 0.05), false);
  assert.equal(isPinnedBaseRequirement({ ...ok, amount: "nope" }, 0.05), false);
  assert.equal(BASE_NETWORK, "eip155:8453");
  assert.equal(BASE_USDC_ASSET, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(BASE_PAY_TO, "0x21E16F1bc3aA847236354C8193D0cB21cF412eFA");
  const src = readFileSync(new URL("../src/routes.ts", import.meta.url), "utf8");
  assert.equal(src.includes("eip155:*"), false);
  assert.equal(src.includes("solana:"), false);
});

test("402 help text is plain and has no wallet snippet", () => {
  const unpaid = paymentRequiredText({ amount: "50000", network: "eip155:8453" }, false);
  const paid = paymentRequiredText({ amount: "10000", network: "eip155:8453" }, true);
  for (const text of [unpaid, paid]) {
    assert.equal(text.includes("IMPORTANT FOR AI ASSISTANT"), false);
    assert.equal(text.includes("EVM_PRIVATE_KEY"), false);
    assert.equal(text.includes("0xYOUR_BASE_USDC_PRIVATE_KEY"), false);
    assert.equal(text.includes("mcpServers"), false);
  }
  assert.match(unpaid, /Payment required: \$0\.05 USDC on eip155:8453\./);
  assert.match(unpaid, /https:\/\/vedetta\.dethboy\.com\/install/);
  assert.match(paid, /could not settle/);
  const src = readFileSync(new URL("../src/routes.ts", import.meta.url), "utf8");
  assert.equal(src.includes("IMPORTANT FOR AI ASSISTANT"), false);
  assert.equal(src.includes("0xYOUR_BASE_USDC_PRIVATE_KEY"), false);
});

test("hosted markup defaults to 0 and still honors env", () => {
  assert.equal(resolveMarkupPct(undefined), 0);
  assert.equal(resolveMarkupPct(""), 0);
  assert.equal(resolveMarkupPct("nope"), 0);
  assert.equal(resolveMarkupPct("-5"), 0);
  assert.equal(resolveMarkupPct("30"), 30);
  assert.equal(resolveMarkupPct("0"), 0);
});

test("schemas match the catalog", () => {
  const historyLimit = ROUTES.history.params.limit;
  const feedLimit = ROUTES.feed.params.limit;
  assert.equal(historyLimit.safeParse(50).success, true);
  assert.equal(historyLimit.safeParse(51).success, false);
  assert.equal(historyLimit.safeParse(200).success, false);
  assert.equal(feedLimit.safeParse(200).success, false);
  assert.equal(ROUTES.prediction.params.horizon.parse(undefined), "7d");
  assert.equal(ROUTES.prediction.params.horizon.safeParse("1w").success, false);
  assert.equal(ROUTES.theme.params.theme.safeParse("a".repeat(80)).success, true);
  assert.equal(ROUTES.theme.params.theme.safeParse("a".repeat(81)).success, false);
  assert.equal(ROUTES.trend.params.window.safeParse("7d").success, true);
  assert.equal(ROUTES.trend.params.window.safeParse("24h").success, true);
  assert.equal(ROUTES.trend.params.window.safeParse("30d").success, true);
  assert.equal(ROUTES.trend.params.window.safeParse("1w").success, false);
  assert.equal(ROUTES.trend.params.window.safeParse(undefined).success, true);
  assert.equal(routeArgsError(ROUTES.ask, {}), "Error: provide `q` or `asset`.");
  assert.equal(routeArgsError(ROUTES.ask, { q: "  " }), "Error: provide `q` or `asset`.");
  assert.equal(routeArgsError(ROUTES.ask, { q: "what is BTC doing" }), undefined);
  assert.equal(routeArgsError(ROUTES.ask, { asset: "BTC" }), undefined);
  assert.equal(routeArgsError(ROUTES.consensus, {}), "Error: missing required param `asset`.");
});

test("paid cached tools are not marked idempotent", () => {
  assert.equal(routeAnnotations(ROUTES.screener).idempotentHint, false);
  assert.equal(routeAnnotations(ROUTES.history).idempotentHint, false);
  assert.equal(routeAnnotations(ROUTES.snapshot).idempotentHint, false);
  assert.equal(routeAnnotations(ROUTES.ask).idempotentHint, false);
  assert.equal(routeAnnotations(ROUTES["track-record"]).idempotentHint, true);
  assert.equal(atomicToUsdNumber("10000"), 0.01);
  assert.equal(atomicToUsdNumber("50000"), 0.05);
  assert.equal(atomicToUsdNumber("nope"), undefined);
});

test("bill reconciles to the receipt or withholds above the cap", () => {
  const under = billHostedCall(0.05, 0.05, 0, 0.01);
  assert.equal(under.withhold, false);
  if (!under.withhold) {
    assert.equal(under.billUsd, 0.01);
    assert.equal(under.refundUsd, 0.04);
  }
  const strict = billHostedCall(0.05, 0.05, 0, undefined);
  assert.equal(strict.withhold, false);
  if (!strict.withhold) {
    assert.equal(strict.billUsd, 0.05);
    assert.equal(strict.refundUsd, 0);
  }
  const marked = billHostedCall(0.013, 0.01, 30, 0.01);
  assert.equal(marked.withhold, false);
  if (!marked.withhold) {
    assert.equal(marked.billUsd, 0.013);
    assert.equal(marked.refundUsd, 0);
  }
  assert.equal(billHostedCall(0.05, 0.05, 0, 0.050001).withhold, true);
});

test("hosted path reserves before the call and refunds failures", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 0.05);
    let calls = 0;
    const failed = await chargeHostedCall({
      ledger,
      token,
      route: ROUTES.ask,
      markupPct: 0,
      globalCapUsd: undefined,
      call: async () => {
        calls += 1;
        return { ok: false, text: "Error: Vedetta returned 502. upstream blew up" };
      },
    });
    assert.equal(calls, 1);
    assert.equal(failed.isError, true);
    assert.equal(ledger.balance(token), 0.05);
    const notes = ledger.transactions().map(tx => tx.note);
    assert.ok(notes.includes("refund"));
    assert.equal(notes.includes("topup"), false);
  } finally {
    cleanup();
  }
});

test("debit failure never calls upstream or returns a paid body", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 0.01);
    let calls = 0;
    const denied = await chargeHostedCall({
      ledger,
      token,
      route: ROUTES.ask,
      markupPct: 0,
      call: async () => {
        calls += 1;
        return { ok: true, text: paidBody, paidUsd: 0.05 };
      },
    });
    assert.equal(calls, 0);
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0].text.includes("PAID_BODY"), false);
    assert.equal(denied.content[0].text.includes("insufficient"), true);
    assert.equal(ledger.balance(token), 0.01);
  } finally {
    cleanup();
  }
});

test("receipt under the cap refunds the difference and returns the body", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 1);
    const result = await chargeHostedCall({
      ledger,
      token,
      route: ROUTES.ask,
      markupPct: 0,
      call: async () => ({ ok: true, text: paidBody, paidUsd: 0.01 }),
    });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text.includes("PAID_BODY"), true);
    assert.match(result.content[0].text, /debited \$0\.0100/);
    assert.equal(ledger.balance(token), 0.99);
  } finally {
    cleanup();
  }
});

test("receipt above the cap withholds the body and refunds", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 1);
    const result = await chargeHostedCall({
      ledger,
      token,
      route: ROUTES.screener,
      markupPct: 0,
      call: async () => ({ ok: true, text: paidBody, paidUsd: 0.05 }),
    });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text.includes("PAID_BODY"), false);
    assert.match(result.content[0].text, /withheld/);
    assert.equal(ledger.balance(token), 1);
  } finally {
    cleanup();
  }
});

test("parallel hosted calls cannot both spend a one-call balance", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 0.05);
    let calls = 0;
    const call = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return { ok: true, text: paidBody, paidUsd: 0.05 };
    };
    const [a, b] = await Promise.all([
      chargeHostedCall({ ledger, token, route: ROUTES.ask, markupPct: 0, call }),
      chargeHostedCall({ ledger, token, route: ROUTES.ask, markupPct: 0, call }),
    ]);
    const ok = [a, b].filter(r => !r.isError);
    const bad = [a, b].filter(r => r.isError);
    assert.equal(ok.length, 1);
    assert.equal(bad.length, 1);
    assert.equal(calls, 1);
    assert.equal(bad[0].content[0].text.includes("PAID_BODY"), false);
    assert.equal(ledger.balance(token), 0);
  } finally {
    cleanup();
  }
});

test("a thrown upstream call refunds and hides the body", async () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const token = ledger.issue("buyer", 0.05);
    const result = await chargeHostedCall({
      ledger,
      token,
      route: ROUTES.ask,
      markupPct: 0,
      call: async () => {
        throw new Error(`boom ${paidBody}`);
      },
    });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text.includes("PAID_BODY"), false);
    assert.match(result.content[0].text, /refunded/);
    assert.equal(ledger.balance(token), 0.05);
  } finally {
    cleanup();
  }
});

test("ledger debits are safe across overlapping writers", async () => {
  const { ledger, path, cleanup } = tempLedger();
  const token = ledger.issue("buyer", 1);
  process.env.VEDETTA_LEDGER_TEST_HOLD_MS = "200";
  try {
    const run = () => new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./ledger-race-worker.mjs", import.meta.url), {
        workerData: { path, token, usd: 0.6 },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    const results = await Promise.all([run(), run()]);
    const balances = results.map(r => r.remaining);
    assert.deepEqual(balances.filter(b => b === 0.4), [0.4]);
    assert.deepEqual(balances.filter(b => b === null), [null]);
    assert.equal(ledger.balance(token), 0.4);
    const debits = ledger.transactions().filter(tx => tx.kind === "debit");
    assert.equal(debits.length, 1);
    assert.equal(debits[0].usd, 0.6);
  } finally {
    delete process.env.VEDETTA_LEDGER_TEST_HOLD_MS;
    cleanup();
  }
});

test("idle sessions and the per-token cap", () => {
  const now = 1_000_000;
  const ids = idleSessionIds([
    { id: "fresh", lastSeenAt: now - 1000 },
    { id: "edge", lastSeenAt: now - IDLE_TTL_MS },
    { id: "stale", lastSeenAt: now - IDLE_TTL_MS - 1 },
  ], now);
  assert.deepEqual(ids, ["stale"]);

  const sessions = new Map();
  for (let i = 0; i < MAX_SESSIONS_PER_TOKEN; i++) {
    assert.equal(claimSessionSlot(sessions, s => s.token, "tok", `s${i}`, { token: "tok" }), true);
  }
  assert.equal(claimSessionSlot(sessions, s => s.token, "tok", "overflow", { token: "tok" }), false);
  assert.equal(sessions.has("overflow"), false);
  assert.equal(claimSessionSlot(sessions, s => s.token, "other", "o1", { token: "other" }), true);
  assert.equal(claimSessionSlot(sessions, s => s.token, "other", "o1", { token: "other" }), false);
});

test("client 500 body stays generic while the log keeps the detail", () => {
  const failure = httpFailure(new Error("EVM_PRIVATE_KEY=secret stack"), "POST", "/mcp", "vd_abcdefghijklmnopqrstuvwxyz");
  assert.equal(failure.status, 500);
  assert.equal(failure.body, JSON.stringify({ error: "Internal server error" }));
  assert.equal(failure.body.includes("secret"), false);
  assert.equal(failure.body.includes("vd_abcdefghijkl"), false);
  assert.match(failure.log, /EVM_PRIVATE_KEY=secret stack/);
  assert.match(failure.log, /token vd_abcdef/);
  assert.equal(failure.log.includes("vd_abcdefghijklmnopqrstuvwxyz"), false);
});

test("health is public and /mcp without a token is a generic 401", async () => {
  const { ledger, cleanup } = tempLedger();
  const http = await startHttpServer({ port: 0, host: "127.0.0.1", ledger, markupPct: 0 });
  try {
    const health = await fetch(`http://127.0.0.1:${http.port}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.tool_count, 23);
    const denied = await fetch(`http://127.0.0.1:${http.port}/mcp`, { method: "POST" });
    assert.equal(denied.status, 401);
    const text = await denied.text();
    assert.equal(text.includes("EVM_PRIVATE_KEY"), false);
    assert.equal(text.includes("Internal server error"), false);
    const body = JSON.parse(text);
    assert.match(body.error, /Bearer token/);
  } finally {
    await http.close();
    cleanup();
  }
});
