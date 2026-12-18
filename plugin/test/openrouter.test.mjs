import "./temp.mjs";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openrouterDecider } from "../scripts/lib/adapters/decider-openrouter.mjs";
import { OPENROUTER, readKeyLimits } from "../scripts/lib/adapters/openrouter.mjs";
import { deciderKeyState, deciderKind } from "../scripts/lib/decider.mjs";
import { openRelay, stageBlockCause, stageBlockReason } from "../scripts/lib/gateway-relay.mjs";
import { closeWorkerRelay, openWorkerRelay } from "../scripts/lib/worker-relay.mjs";
import { deciderCheck, openrouterLimitChecks, openrouterLimitRow } from "../scripts/doctor.mjs";

const KEY = "sk-or-v1-pendulum-test-0123456789abcdef";
const Q = { type: "choice", name: "verdict", instructions: "Is it on task?", choices: [{ value: "yes", description: "on task" }, { value: "no", description: "off task" }] };

/**
 * A stand-in for OpenRouter on this machine's loopback: each path answers as `routes` says (a function gets the parsed
 * request and the count of calls to that path so far); every request is recorded with its parsed JSON body.
 */
async function standIn(routes) {
  const seen = [];
  // Requests in flight on each path, and the most at once.
  const live = new Map();
  const most = new Map();
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const text = Buffer.concat(parts).toString("utf8");
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const path = req.url.split("?")[0];
    live.set(path, (live.get(path) ?? 0) + 1);
    most.set(path, Math.max(most.get(path) ?? 0, live.get(path)));
    const n = seen.filter((s) => s.path === path).length;
    const r = { method: req.method, path, url: req.url, auth: req.headers.authorization, headers: req.headers, body };
    seen.push(r);
    const route = Object.hasOwn(routes, path) ? routes[path] : null;
    const a = typeof route === "function" ? route(r, n) : (route ?? { status: 404, body: { error: { code: 404, message: "no route" } } });
    if (a.hold) await a.hold;
    live.set(path, live.get(path) - 1);
    res.writeHead(a.status ?? 200, { "content-type": a.sse ? "text/event-stream" : "application/json", ...(a.headers ?? {}) });
    res.end(a.sse ? a.sse.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("") : JSON.stringify(a.body ?? {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, seen, most: (path) => most.get(path) ?? 0, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

const answered = (choice, cost, extra = {}) => ({ body: { model: "perplexity/pplx-decider-v1.2-20261016", answers: { verdict: { type: "choice", choice, confidence: 0.93 } }, ...(cost === undefined ? {} : { usage: { input_tokens: 90, output_tokens: 1, cost } }), id: "gen-dec-1797483639-AbCdEf0123", provider: "Perplexity", ...extra } });

test("OpenRouter decider: its Decisions API's shape with provider.data_collection deny on the request; the verdict, and the call priced at usage.cost", async () => {
  const or = await standIn({ "/api/v1/decisions": answered("no", 0.00000192) });
  try {
    const d = openrouterDecider({ key: KEY, model: "perplexity/pplx-decider-v1.2", origin: or.origin });
    const a = await d.decide("the agent's last steps", Q);
    assert.deepEqual([a.verdict, a.confidence, a.spend.calls], ["no", 0.93, 1]);
    assert.deepEqual(await a.spend.settled, { usd: 0.00000192 });
    const [sent] = or.seen;
    assert.equal(sent.auth, `Bearer ${KEY}`);
    assert.deepEqual(sent.body, { model: "perplexity/pplx-decider-v1.2", state: ["the agent's last steps"], questions: { verdict: { type: "choice", instructions: "Is it on task?", criteria: { yes: "on task", no: "off task" } } }, provider: { data_collection: "deny" } });
    assert.equal(d.name, OPENROUTER.kind);
  } finally {
    await or.close();
  }
});

test("OpenRouter decider: a 402 for the in-flight budget waits its Retry-After and is sent again, one call at $0; only a spent limit it names answers auth or billing; any other 402 or 403 is that call's alone", async () => {
  const inFlight = { status: 402, headers: { "retry-after": "0.01" }, body: { error: { code: 402, message: "in flight", metadata: { reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" } } } };
  const answers = {
    busy: (n) => (n === 0 ? inFlight : answered("yes", 0.000002)),
    jammed: () => inFlight,
    spent: () => ({ status: 403, body: { error: { code: 403, message: "Key limit exceeded", metadata: { limit_source: "openrouter_key_limit", scope: "key_limit" } } } }),
    broke: () => ({ status: 402, body: { error: { code: 402, message: "Insufficient credits", metadata: { limit_source: "openrouter_credits" } } } }),
    unnamed: () => ({ status: 402, body: { error: { code: 402, message: "Payment required" } } }),
    flagged: () => ({ status: 403, body: { error: { code: 403, message: "flagged by moderation", metadata: { reasons: ["x"] } } } }),
  };
  const or = await standIn({ "/api/v1/decisions": (r) => answers[r.body.model](or.seen.filter((s) => s.body?.model === r.body.model).length - 1) });
  const ask = (model) => openrouterDecider({ key: KEY, model, origin: or.origin }).decide("x", Q);
  try {
    let counted = 0;
    const busy = await openrouterDecider({ key: KEY, model: "busy", origin: or.origin }).decide("x", Q, { call: () => ++counted > 0 });
    assert.deepEqual([busy.verdict, busy.spend.calls, counted], ["yes", 1, 1], "the send again after the wait is the same call");
    assert.deepEqual(await busy.spend.settled, { usd: 0.000002 }, "the refused send cost $0");
    const jammed = await ask("jammed");
    assert.deepEqual([jammed.error, jammed.refused, jammed.spend.calls], ["rate_limited", undefined, 1]);
    assert.equal(or.seen.filter((s) => s.body?.model === "jammed").length, 4);
    const spent = await ask("spent");
    assert.deepEqual([spent.verdict, spent.error, spent.refused], [null, "auth", { type: "openrouter_key_limit", message: "Key limit exceeded", provider: "OpenRouter" }]);
    const broke = await ask("broke");
    assert.deepEqual([broke.error, broke.refused.type], ["billing", "openrouter_credits"]);
    assert.deepEqual(await broke.spend.settled, { usd: 0 });
    const [unnamed, flagged] = [await ask("unnamed"), await ask("flagged")];
    assert.deepEqual([unnamed.error, unnamed.refused, flagged.error, flagged.refused], ["vendor", undefined, "refused", undefined]);
    assert.equal(or.seen.filter((s) => s.body?.model === "spent").length, 1, "a spent limit is not retried");
  } finally {
    await or.close();
  }
});

test("OpenRouter decider: an answer with no usage.cost is priced from its generation's total_cost", async () => {
  const or = await standIn({ "/api/v1/decisions": answered("yes"), "/api/v1/generation": (r) => ({ body: { data: { id: r.url.split("id=")[1], total_cost: 0.0000031 } } }) });
  try {
    const a = await openrouterDecider({ key: KEY, model: "m/x", origin: or.origin, lookupDelaysMs: [1] }).decide("x", Q);
    assert.deepEqual(await a.spend.settled, { usd: 0.0000031 });
    assert.equal(or.seen.find((s) => s.path === "/api/v1/generation").url, "/api/v1/generation?id=gen-dec-1797483639-AbCdEf0123");
  } finally {
    await or.close();
  }
});

test("OpenRouter decider: a BYOK generation record is priced at its fee plus the provider's charge, and is of unknown cost without that charge", async () => {
  const record = (upstream) => (r) => ({ body: { data: { id: r.url.split("id=")[1], is_byok: true, total_cost: 0.0001, upstream_inference_prompt_cost: 0.001, upstream_inference_completions_cost: 0.002, ...(upstream === undefined ? {} : { upstream_inference_cost: upstream }) } } });
  for (const [upstream, settled] of [
    [0.003, { usd: 0.0031 }],
    [undefined, { usd: null, usdUnknown: 1, usdUnknownWhy: ["decision-lookup"] }],
  ]) {
    const or = await standIn({ "/api/v1/decisions": answered("yes"), "/api/v1/generation": record(upstream) });
    try {
      const a = await openrouterDecider({ key: KEY, model: "m/x", origin: or.origin, lookupDelaysMs: [1, 1], lookupMaxMs: 50 }).decide("x", Q);
      assert.deepEqual(await a.spend.settled, settled);
    } finally {
      await or.close();
    }
  }
});

test("decision provider: the Vercel AI Gateway's key wins when both are set; OpenRouter's answers alone; locally from ~/.config/pendulum/openrouter-api-key", () => {
  const env = { GITHUB_ACTIONS: "true" };
  const both = deciderKeyState({ inputs: { vercelAiGatewayKey: "vck_a", openrouterApiKey: KEY }, env });
  assert.deepEqual([both.key, both.provider.kind], ["vck_a", "vercel-ai-gateway"]);
  const or = deciderKind({ inputs: { openrouterApiKey: KEY }, env });
  assert.deepEqual([or.name, or.code], ["openrouter", null]);
  assert.deepEqual(deciderKind({ inputs: {}, env }).name, "harness");
  const home = mkdtempSync(join(tmpdir(), "or-home-"));
  try {
    mkdirSync(join(home, ".config", "pendulum"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".config", "pendulum", "openrouter-api-key"), `${KEY}\n`, { mode: 0o600 });
    const local = deciderKeyState({ inputs: {}, env: {}, home });
    assert.deepEqual([local.key, local.provider.kind], [KEY, "openrouter"]);
    writeFileSync(join(home, ".config", "pendulum", "vercel-ai-gateway-key"), "vck_b", { mode: 0o644 });
    // A gateway key file Pendulum refuses is no key: OpenRouter's still answers.
    assert.equal(deciderKeyState({ inputs: {}, env: {}, home }).provider.kind, "openrouter");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** One call to the relay over its socket. */
function call(relay, { method = "POST", path = "/api/v1/chat/completions", body = "{}", type = "application/json", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: relay.socketPath, method, path, headers: { authorization: `Bearer ${relay.token}`, "content-type": type, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? body : undefined);
  });
}

test("relay: an OpenRouter key is relayed under /api/v1 with deny merged into each body; usage.cost books it (a stream's last chunk too); the in-flight budget is waited out; a spent key limit is the stage's refusal", async () => {
  let busy = 0;
  const chat = (r, n) => {
    if (r.body.model === "busy/m" && busy++ === 0) return { status: 402, headers: { "retry-after": "0.01" }, body: { error: { code: 402, message: "in flight", metadata: { limit_source: "openrouter_in_flight_budget" } } } };
    if (r.body.model === "spent/m") return { status: 403, body: { error: { code: 403, message: `Key limit exceeded for ${KEY}`, metadata: { limit_source: "openrouter_key_limit" } } } };
    if (r.body.stream) return { sse: [{ id: "gen-2-abcdef01", choices: [{ delta: { content: "hi" } }] }, { id: "gen-2-abcdef01", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.003 } }, "[DONE]"] };
    return { body: { id: `gen-${n + 1}-abcdef02`, choices: [{ message: { content: `echo ${KEY}` } }], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.002 } } };
  };
  const or = await standIn({ "/api/v1/chat/completions": chat, "/api/v1/models": { body: { data: [{ id: "a/m", pricing: { prompt: "0.000001", completion: "0.000002" }, top_provider: { max_completion_tokens: 100 } }] } } });
  const dir = mkdtempSync(join(tmpdir(), "or-relay-"));
  const relay = await openRelay({ openrouterKey: KEY, openrouterOrigin: or.origin, dir: join(dir, "r"), maxUsd: 10, lookupDelaysMs: [5] });
  try {
    relay.beginPass(5);
    const plain = await call(relay, { body: JSON.stringify({ model: "a/m", messages: [{ role: "user", content: "hi" }], max_tokens: 10, provider: { data_collection: "allow", order: ["x"] } }) });
    assert.equal(plain.status, 200);
    assert.ok(!plain.text.includes(KEY), "the key is cut out of the answer");
    const sent = or.seen.find((s) => s.path === "/api/v1/chat/completions");
    assert.equal(sent.auth, `Bearer ${KEY}`);
    assert.deepEqual(sent.body.provider, { data_collection: "deny", order: ["x"] }, "deny is merged over what the caller sent");
    assert.equal((await call(relay, { body: JSON.stringify({ model: "a/m", stream: true, messages: [] }) })).status, 200);
    assert.equal((await call(relay, { body: JSON.stringify({ model: "busy/m", messages: [] }) })).status, 200, "the in-flight 402 was waited out");
    assert.equal((await call(relay, { path: "/v1/chat/completions" })).status, 403, "no Vercel AI Gateway key: its routes are not relayed");
    assert.equal((await call(relay, { body: "not json", type: "text/plain" })).status, 400, "a body deny cannot be merged into is refused");
    const pass = await relay.endPass();
    assert.deepEqual([pass.usd, pass.calls, pass.unknown], [0.007, 3, 0], "0.002 + 0.003 + 0.002 (the in-flight 402 at $0), and the refused body is no call");
    relay.beginPass(5);
    const spent = await call(relay, { body: JSON.stringify({ model: "spent/m", messages: [] }) });
    assert.equal(spent.status, 403);
    const after = await call(relay, { body: JSON.stringify({ model: "a/m", messages: [] }) });
    assert.equal(after.status, 402);
    assert.deepEqual([JSON.parse(after.text).error.source, JSON.parse(after.text).error.type], ["openrouter", "openrouter_key_limit"]);
    const ended = await relay.endPass();
    assert.deepEqual([ended.usd, ended.gatewayRefused.type], [0, "openrouter_key_limit"]);
    assert.equal(stageBlockCause("worker", relay.totals()), "gateway-budget");
    assert.deepEqual([ended.gatewayRefused.provider, stageBlockReason("stopped", relay.totals()).includes(KEY)], ["OpenRouter", false]);
    assert.equal(or.seen.filter((s) => s.body?.model === "busy/m").length, 2);
  } finally {
    await relay.close();
    await or.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay: an OpenRouter call is never bounded by a listed price, so under a dollar cap its calls run one at a time and a fallback model cannot carry a burst past the cap", async () => {
  // The first call's answer is held until every other call is either queued at the relay or here: then any call sent
  // beside it has arrived, and none has if they run one at a time.
  const until = async (f) => {
    while (!f()) await new Promise((r) => setImmediate(r));
  };
  let relay = null;
  const chats = () => or.seen.filter((x) => x.path === "/api/v1/chat/completions").length;
  const or = await standIn({ "/api/v1/chat/completions": (r, n) => ({ hold: n === 0 ? until(() => relay.totals().waiting + chats() >= 20) : null, body: { id: `gen-${n + 1}-abcdef09`, choices: [], usage: { cost: 1 } } }), "/api/v1/models": { body: { data: [{ id: "cheap/m", pricing: { prompt: "0.000000001", completion: "0.000000001" }, top_provider: { max_completion_tokens: 10 } }] } } });
  const dir = mkdtempSync(join(tmpdir(), "or-cap-"));
  relay = await openRelay({ openrouterKey: KEY, openrouterOrigin: or.origin, dir: join(dir, "r"), maxUsd: 10, lookupDelaysMs: [5] });
  try {
    relay.beginPass(2);
    const body = JSON.stringify({ model: "cheap/m", models: ["dear/m"], messages: [], max_tokens: 1 });
    const answers = await Promise.all(Array.from({ length: 20 }, () => call(relay, { body })));
    const pass = await relay.endPass();
    assert.equal(or.most("/api/v1/chat/completions"), 1, "one call at a time");
    assert.ok(pass.usd <= 3, `booked ${pass.usd}: the cap is passed by one call's cost at most`);
    assert.equal(answers.filter((a) => a.status === 200).length, pass.calls);
    assert.equal(or.seen.filter((x) => x.path === "/api/v1/models").length, 0, "no price list is read for OpenRouter");
  } finally {
    await relay.close();
    await or.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay: a 402 that names no spent limit is that call's alone, its body passed on whole however long; the route stays open", async () => {
  const pad = "x".repeat(70 * 1024);
  const or = await standIn({ "/api/v1/chat/completions": (r) => (r.body.model === "odd/m" ? { status: 402, body: { error: { code: 402, message: "Payment required", pad } } } : { body: { id: "gen-9-abcdef09", choices: [], usage: { cost: 0.001 } } }) });
  const dir = mkdtempSync(join(tmpdir(), "or-402-"));
  const relay = await openRelay({ openrouterKey: KEY, openrouterOrigin: or.origin, dir: join(dir, "r"), maxUsd: 10, lookupDelaysMs: [5] });
  try {
    relay.beginPass(5);
    const odd = await call(relay, { body: JSON.stringify({ model: "odd/m", messages: [] }) });
    assert.deepEqual([odd.status, JSON.parse(odd.text).error.pad.length], [402, pad.length]);
    assert.equal((await call(relay, { body: JSON.stringify({ model: "ok/m", messages: [] }) })).status, 200);
    const pass = await relay.endPass();
    assert.deepEqual([pass.usd, pass.gatewayRefused], [0.001, null]);
    assert.equal(or.seen.filter((x) => x.body?.model === "odd/m").length, 1);
  } finally {
    await relay.close();
    await or.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay: on the user's own provider key (usage.is_byok) a call costs OpenRouter's fee plus the provider's charge, and is of unknown cost when the charge is missing; never a reported $0", async () => {
  const byok = (upstream) => ({ cost: 0.0001, is_byok: true, ...(upstream === undefined ? {} : { cost_details: { upstream_inference_cost: upstream } }) });
  const or = await standIn({
    "/api/v1/chat/completions": (r) => {
      if (r.body.stream) return { sse: [{ id: "gen-7-abcdef07", choices: [] }, { id: "gen-7-abcdef07", choices: [], usage: byok(0.002) }, "[DONE]"] };
      // An answer with no usage: priced from its generation's record.
      if (r.body.model === "record/m") return { body: { id: "gen-10-abcdef10", choices: [] } };
      if (r.body.model === "partial/m") return { body: { id: "gen-11-abcdef11", choices: [] } };
      return { body: { id: "gen-8-abcdef08", choices: [], usage: byok(r.body.model === "known/m" ? 0.003 : undefined) } };
    },
    // A BYOK record: total_cost is OpenRouter's fee, upstream_inference_cost the provider's charge (missing on gen-11).
    "/api/v1/generation": (r) => ({ body: { data: { id: r.url.split("id=")[1], is_byok: true, total_cost: 0.0001, ...(r.url.endsWith("gen-10-abcdef10") ? { upstream_inference_cost: 0.002 } : {}) } } }),
  });
  const dir = mkdtempSync(join(tmpdir(), "or-byok-"));
  // Short lookup bounds: the record that never gives a cost ends its lookups, and the pass, at once.
  const relay = await openRelay({ openrouterKey: KEY, openrouterOrigin: or.origin, dir: join(dir, "r"), maxUsd: 10, lookupDelaysMs: [5], lookupMaxMs: 50, holdMaxMs: 50, endPassLookupMs: 200 });
  try {
    relay.beginPass(5);
    for (const b of [{ model: "known/m" }, { model: "known/m", stream: true }, { model: "bare/m" }, { model: "record/m" }, { model: "partial/m" }]) assert.equal((await call(relay, { body: JSON.stringify({ ...b, messages: [] }) })).status, 200);
    const pass = await relay.endPass();
    assert.deepEqual([pass.usd, pass.calls, pass.unknown], [0.0073, 5, 2]);
    const looked = or.seen.filter((x) => x.path === "/api/v1/generation").map((x) => x.url.split("id=")[1]);
    // An answer with no usage is priced from its record; a BYOK answer is never looked up (its record says the fee alone).
    assert.deepEqual(["gen-10-abcdef10", "gen-7-abcdef07", "gen-8-abcdef08"].map((id) => looked.includes(id)), [true, false, false]);
  } finally {
    await relay.close();
    await or.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor: OpenRouter's key limits read from GET /api/v1/key; spent Fails, a worker key with no limit Warns, a refused key Fails; the key is never shown", async () => {
  const key = (limit, remaining) => ({ body: { data: { label: "x", limit, limit_reset: limit === null ? null : "monthly", limit_remaining: remaining, usage: 12.5, usage_daily: 1, usage_weekly: 2, usage_monthly: 3, effective_budget: null } } });
  const or = await standIn({ "/api/v1/key": (r) => (r.auth === `Bearer ${KEY}` ? key(100, 87.5) : r.auth === "Bearer sk-or-spent" ? key(20, 0) : r.auth === "Bearer sk-or-open" ? key(null, null) : { status: 401, body: { error: { code: 401 } } }) });
  try {
    const read = (k) => readKeyLimits(k, { origin: or.origin });
    const ok = openrouterLimitRow("openrouter key", "Pendulum's OpenRouter key", await read(KEY));
    assert.deepEqual([ok.status, ok.detail], ["PASS", "Pendulum's OpenRouter key: a monthly limit of $100.00, $12.50 used all-time, $87.50 left"]);
    assert.equal(openrouterLimitRow("k", "k", await read("sk-or-spent")).status, "FAIL");
    assert.equal(openrouterLimitRow("k", "k", await read("sk-or-open"), { worker: true }).status, "WARN");
    assert.equal(openrouterLimitRow("k", "k", await read("sk-or-other")).status, "FAIL");
    const rows = await openrouterLimitChecks({ inputs: { openrouterApiKey: KEY, workerSecrets: "OPENROUTER_API_KEY=W", workerSecretValues: "W=sk-or-open" }, env: { GITHUB_ACTIONS: "true" }, read });
    assert.deepEqual(rows.map((r) => [r.name, r.status]), [["openrouter key", "PASS"], ["openrouter worker key", "WARN"]]);
    assert.ok(!JSON.stringify(rows).includes("sk-or-"));
  } finally {
    await or.close();
  }
});

test("worker relay: a Vercel AI Gateway key and an OpenRouter key share one relay and one token; each route reaches its own provider with its own key", { skip: process.platform === "win32" && "unix" }, async () => {
  const VCK = "vck_worker_relay_0123456789abcdef";
  const gw = await standIn({ "/v1/chat/completions": { body: { id: "gen_abcdef12", choices: [] } }, "/v1/generation": { body: { data: { total_cost: 0.01 } } } });
  const or = await standIn({ "/api/v1/chat/completions": { body: { id: "gen-1-abcdef03", choices: [], usage: { cost: 0.004 } } } });
  // The socket's root as gateway-relay.test.mjs picks it: short, so the socket path stays under the Unix limit.
  const root = mkdtempSync(join(realpathSync("/tmp"), "fxr-"));
  const dir = mkdtempSync(join(tmpdir(), "or-relay-"));
  chmodSync(root, 0o1700);
  let opened = null;
  try {
    opened = await openWorkerRelay({ inputs: { harness: "claude", maxUsd: 5 }, shell: { VERCEL_AI_GATEWAY_API_KEY: VCK, OPENROUTER_API_KEY: KEY, FAL_KEY: "f" }, usageDir: join(dir, "u"), env: { PATH: "/nope" }, open: (o) => openRelay({ ...o, origin: gw.origin, openrouterOrigin: or.origin, lookupDelaysMs: [1] }), socketRoot: root, socketRootUid: process.getuid() });
    assert.equal(opened.blocked, null, opened.blocked);
    const { relay } = opened;
    assert.deepEqual(opened.shell, { FAL_KEY: "f", VERCEL_AI_GATEWAY_API_KEY: relay.token, OPENROUTER_API_KEY: relay.token });
    assert.deepEqual([...opened.masked].sort(), [KEY, VCK].sort());
    relay.beginPass(5);
    const attribution = { "http-referer": "https://example.test", "x-title": "t" };
    assert.equal((await call(relay, { path: "/v1/chat/completions", body: '{"model":"openai/gpt-5"}', headers: attribution })).status, 200);
    assert.equal((await call(relay, { body: '{"model":"openai/gpt-5"}', type: "text/plain", headers: attribution })).status, 200);
    const [toGateway, toOpenRouter] = [gw.seen.find((r) => r.path === "/v1/chat/completions").headers, or.seen[0].headers];
    assert.deepEqual([toGateway["http-referer"], toGateway["x-title"], toOpenRouter["http-referer"], toOpenRouter["x-title"], toOpenRouter["content-type"]], [undefined, undefined, "https://example.test", "t", "application/json"], "attribution to OpenRouter alone; its rewritten body says it is JSON");
    assert.deepEqual([gw.seen.find((r) => r.path === "/v1/chat/completions").auth, or.seen[0].auth], [`Bearer ${VCK}`, `Bearer ${KEY}`]);
    assert.equal(gw.seen.find((r) => r.path === "/v1/chat/completions").body.provider, undefined, "the gateway's body goes as sent");
    const pass = await relay.endPass();
    assert.deepEqual([pass.usd, pass.calls], [0.014, 2]);
  } finally {
    if (opened?.relay) await closeWorkerRelay(opened.relay);
    await gw.close();
    await or.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key under the other provider's name is never sent: the worker relay withholds it and Blocks naming where it goes; doctor FAILs it unread", async () => {
  const VCK = "vck_crossed_0123456789abcdef";
  const crossed = await openWorkerRelay({ inputs: { harness: "claude", maxUsd: 5 }, shell: { OPENROUTER_API_KEY: VCK, FAL_KEY: "f" }, usageDir: "/nope", env: { PATH: "/nope" }, open: () => assert.fail("no relay opens") });
  assert.deepEqual([crossed.relay, crossed.shell, crossed.masked.includes(VCK), /OPENROUTER_API_KEY holds a Vercel AI Gateway key/.test(crossed.blocked ?? "")], [null, { FAL_KEY: "f" }, true, true]);
  const reverse = await openWorkerRelay({ inputs: { harness: "claude", maxUsd: 5 }, shell: { VERCEL_AI_GATEWAY_API_KEY: KEY }, usageDir: "/nope", env: { PATH: "/nope" }, open: () => assert.fail("no relay opens") });
  assert.deepEqual([reverse.relay, reverse.shell, reverse.blocked === null], [null, {}, false]);
  const read = () => assert.fail("never read");
  const rows = await openrouterLimitChecks({ inputs: { openrouterApiKey: VCK, workerSecrets: "OPENROUTER_API_KEY=W", workerSecretValues: `W=${VCK}` }, env: { GITHUB_ACTIONS: "true" }, read });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["openrouter key", "FAIL"], ["openrouter worker key", "FAIL"]]);
});

test("doctor: a local key file Pendulum refuses is a WARN even while the other provider's key answers", () => {
  const home = mkdtempSync(join(tmpdir(), "or-doc-"));
  try {
    mkdirSync(join(home, ".config", "pendulum"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".config", "pendulum", "openrouter-api-key"), KEY, { mode: 0o600 });
    assert.equal(deciderCheck({ inputs: {}, env: {}, home }).status, "PASS");
    writeFileSync(join(home, ".config", "pendulum", "vercel-ai-gateway-key"), "vck_b", { mode: 0o644 });
    const row = deciderCheck({ inputs: {}, env: {}, home });
    assert.deepEqual([row.status, deciderKind({ inputs: {}, env: {}, home }).name], ["WARN", "openrouter"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("#1386: in local mode doctor reads a worker's relayed key only from a SOURCE machine.json's `secrets` lists, as serve hands it", async () => {
  const read = async () => ({ limits: { limit: 10, reset: "monthly", usage: 1, remaining: 9 } });
  const inputs = { workerSecrets: "OPENROUTER_API_KEY=W" };
  const env = { W: "sk-or-local-worker-key" };
  const rows = async (allowed) => (await openrouterLimitChecks({ inputs, env, home: mkdtempSync(join(tmpdir(), "or-gate-")), read, allowed })).map((r) => r.name);
  assert.deepEqual(await rows(["W"]), ["openrouter worker key"]);
  assert.deepEqual(await rows([]), [], "not listed: serve never hands it over, so doctor reads nothing");
});
