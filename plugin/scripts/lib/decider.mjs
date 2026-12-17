// The one decision interface (docs/ADAPTERS.md, Decision model). Every typed question Pendulum asks a model (red-check
// triage, the drift advisory, and each judgement built on them) opens its decider here: with Pendulum's key for the
// hosted provider it names (adapters/decider.mjs HOSTED: the Vercel AI Gateway first, then OpenRouter), that provider's
// decision model answers; without one, the stage's own
// harness on the login the stage runs on (adapters/decider-harness.mjs). Both answer `decide(input, question)` the same
// way, so a caller never knows which, and nothing here names a vendor. This runs in Pendulum's own process, never in a
// harness: the key stays here, and scrubbedEnv (harness.mjs) keeps it out of every child.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GATEWAY, HOSTED, openVendor, roundCallUsd } from "./adapters/decider.mjs";
import { bookDecisionSpend } from "./decision-spend.mjs";
import { log, mask, redactSecrets } from "./inputs.mjs";
import { gatewayKeyFile, keyDirExposedBy } from "./local.mjs";

/**
 * Pendulum's key for one hosted provider (`provider`, adapters/decider.mjs HOSTED), or why there is none (a code). On
 * Actions its input only (`provider.keyInput`); off Actions its file in ~/.config/pendulum only (`provider.keyFile`,
 * local.mjs gatewayKeyFile), which Pendulum's own process reads and no sandbox can (the sandboxes deny that literal
 * path), so the key is in no process's environment. The file is held to local mode's rules for key files (lib/local.mjs
 * localApp): ~/.config/pendulum a real directory, the key a regular file (no symlink) with one link and no group or world
 * bits, and no home of the harness (`inputs.harness`, which the outer sandbox leaves readable) equals or holds
 * ~/.config/pendulum. Codes: no-key, key-dir-exposed, key-dir-symlink, key-file-not-regular, key-file-links,
 * key-file-mode, key-file-empty, key-file-<errno> (any other fs error, for example key-file-eacces).
 */
export function providerKeyState(provider, { inputs = {}, env = process.env, home = homedir() } = {}) {
  const none = (code) => ({ key: "", code });
  if (env.GITHUB_ACTIONS) {
    const key = String(inputs[provider.keyInput] || "").trim();
    return key ? { key, code: null } : none("no-key");
  }
  const file = gatewayKeyFile(home, provider);
  const dir = dirname(file);
  const errno = (e) => (e?.code === "ENOENT" ? "no-key" : `key-file-${String(e?.code || "error").toLowerCase()}`);
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    return none(errno(e));
  }
  if (keyDirExposedBy(inputs.harness, env, home)) return none("key-dir-exposed");
  try {
    if (realpathSync(dir) !== dir) return none("key-dir-symlink");
  } catch (e) {
    return none(errno(e));
  }
  if (!st.isFile()) return none("key-file-not-regular");
  if (st.nlink > 1) return none("key-file-links");
  if (st.mode & 0o077) return none("key-file-mode");
  try {
    const key = readFileSync(file, "utf8").trim();
    return key ? { key, code: null } : none("key-file-empty");
  } catch (e) {
    return none(errno(e));
  }
}

/**
 * Pendulum's key for the decision calls, `{key, code, provider}`: the first hosted provider in HOSTED's order with a
 * usable key (providerKeyState), so with keys for both the Vercel AI Gateway answers and OpenRouter only without one.
 * With none, `key` is "" and `code` why: the first provider's code that is not `no-key` (a key file Pendulum refused),
 * else `no-key`; `provider` is then the gateway, whose key is the one named first.
 */
export function deciderKeyState(opts = {}) {
  const states = HOSTED.map((provider) => ({ ...providerKeyState(provider, opts), provider }));
  return states.find((s) => s.key) ?? { key: "", code: states.find((s) => s.code !== "no-key")?.code ?? "no-key", provider: states.find((s) => s.code !== "no-key")?.provider ?? GATEWAY };
}

/** Every key Pendulum holds for a hosted provider (providerKeyState), so a worker secret equal to any of them is withheld. */
export const deciderKeys = (opts = {}) => HOSTED.map((p) => providerKeyState(p, opts).key).filter(Boolean);

/**
 * Which decider a repository's stages use, for doctor and the logs (openDecider's choice): the hosted provider whose key
 * deciderKeyState picks (its kind), else `harness` (the stage's own harness on its login) on the `auto` route, else
 * `off`; `code` is why there is no key (deciderKeyState), `route` the decision route, `provider` the hosted provider.
 */
export function deciderKind({ inputs = {}, env = process.env, home = homedir() } = {}) {
  const route = DECISION_ROUTES.includes(inputs?.decisionRoute) ? inputs.decisionRoute : "auto";
  if (route === "off") return { name: "off", code: "route-off", route };
  const { key, code, provider } = deciderKeyState({ inputs, env, home });
  return { name: key ? provider.kind : route === "auto" ? "harness" : "off", code: key ? null : code, route, provider };
}

/** The decision routes (the `decision_route` setting): `auto` (a hosted provider with a key, else the stage's harness), `gateway` (the hosted provider only) and `off`. */
export const DECISION_ROUTES = Object.freeze(["auto", "gateway", "off"]);

/** The gateway's answers that end the gateway for the rest of the stage on the `auto` route: its key or its credits refused. */
const GATEWAY_REFUSED = new Set(["auth", "billing"]);

/** Whether this process has said which decider its stage uses without a key: once per stage (one stage is one process). */
let harnessSaid = false;

/**
 * Each stage's shared decision state, by its `stage` object: the one harness adapter every decider of the stage asks
 * (adapters/decider-harness.mjs, so its cap on calls at once and its stop after a usage limit hold for the stage, not
 * per caller), and whether the gateway refused its key or credits (then the harness answers for the rest of the stage).
 */
const STAGES = new WeakMap();
const shared = (stage) => {
  if (!STAGES.has(stage)) STAGES.set(stage, { harness: null, opened: null, gatewayRefused: null, gatewayRecord: null, capSaid: false });
  return STAGES.get(stage);
};
const harnessOf = (stage) => {
  const s = shared(stage);
  s.harness ??= openVendor({ vendor: "harness", harness: stage.harness, model: stage.model ?? null, env: stage.env, record: stage.record ?? null }).then((a) => (s.opened = a));
  return s.harness;
};

/**
 * The stage's one record of its gateway decision calls, as the stage's usage keeps it, as a harness decision call's is
 * (harness.mjs keepDecision): labelled `decision`, `decider` the gateway's kind, billed `api` (to the gateway key), no tokens (the gateway's model is no
 * harness's), `calls` the tries that reached the gateway, `usd` the known dollars and `usdUnknown` the calls of unknown
 * cost (usage.mjs UNKNOWN_WHY, each call's reason). Its counts live beside it (GATEWAY_COUNTS), so nothing but usage fields is on
 * it.
 */
const GATEWAY_COUNTS = new WeakMap();
const gatewayRecord = (vendor) => {
  const rec = { harness: null, decider: vendor.name, billing: "api", model: vendor.model ?? null, label: "decision", usd: null, tokens: { input: null, output: null, cached: null, written: null }, turns: null, basis: vendor.basis ?? null, started: new Date().toISOString(), ended: null, ok: true, decision: true, calls: 0 };
  GATEWAY_COUNTS.set(rec, { known: null, unknown: 0, settling: 0, why: new Set() });
  return rec;
};
// A call whose price is still settling is in neither figure: its meter is still open (harness.mjs openPasses counts it
// as running, of unknown cost, for a stopped stage), so it is counted once. `usd` is null when no call was priced and
// some is of unknown cost; $0 only while every call is still settling (a record with no figure would read as one more
// run of unknown cost, usage.mjs unknownRuns, beside the open meters).
const refresh = (rec) => {
  const c = GATEWAY_COUNTS.get(rec);
  rec.usd = c.known ?? (c.unknown ? null : 0);
  const n = c.unknown;
  if (n) Object.assign(rec, { usdUnknown: n, usdUnknownWhy: [...c.why] });
  else {
    delete rec.usdUnknown;
    delete rec.usdUnknownWhy;
  }
  rec.ended = new Date().toISOString();
};

/** The stage gateway calls whose price is still settling in this process: each `{done, book}` until it comes. */
const SETTLING = new Set();

/**
 * Wait, `timeoutMs` at most, for the prices of the stage's gateway decision calls still settling (each lookup ends
 * within the relay's LOOKUP_MAX_MS of its call), as a pass's end waits for its relayed calls' lookups: a stage calls it
 * before it writes its usage. A price not come by then is booked unknown, and a later one is never read, so the stage's
 * totals are final when written.
 */
export async function settleDecisionCosts({ timeoutMs = 120_000 } = {}) {
  if (!SETTLING.size) return;
  const pending = [...SETTLING];
  await Promise.race([Promise.all(pending.map((e) => e.done)), sleep(timeoutMs, null, { ref: false })]);
  for (const e of pending) e.book(null, "decision-unsettled");
}

/**
 * One gateway decision call, its answer returned as soon as the gateway gives it and its cost booked where its spend is
 * counted once its price settles (the adapter's `spend.settled`). In a stage (`stage`): counted as
 * running (harness.mjs meterPass, so the spend line shows it as of unknown cost) from the call until its price comes,
 * then in the stage's spend so far (max_usd, decisionSpend, the drift reserve for `reserve`) and in the stage's one
 * gateway decision record, given to `stage.record` at its first call and kept with the stage's passes. Outside one: booked for the Objective and repository `opts.issue` and `opts.repo`
 * name (decision-spend.mjs bookDecisionSpend), written with the record its check writes, or by the process's flush.
 */
async function gatewayCall(vendor, input, question, opts, stage, reserve = false) {
  if (!stage) {
    const a = await vendor.decide(input, question, opts);
    bookDecisionSpend({ issue: opts?.issue ?? null, repo: opts?.repo ?? null }, a?.spend);
    return answerOf(a);
  }
  const h = await import("./harness.mjs");
  const metered = h.meterPass({ label: "decision", model: vendor.model ?? null, decision: true, reserve });
  let a = null;
  try {
    a = await vendor.decide(input, question, opts);
  } finally {
    const spend = a?.spend;
    if (!spend || !(spend.calls > 0)) metered.end({ usd: 0, noRun: true });
    else {
      const s = shared(stage);
      if (!s.gatewayRecord) {
        s.gatewayRecord = gatewayRecord(vendor);
        h.keepDecisionPass(s.gatewayRecord);
        stage.record?.(s.gatewayRecord);
      }
      const rec = s.gatewayRecord;
      const c = GATEWAY_COUNTS.get(rec);
      rec.calls += spend.calls;
      c.settling += spend.calls;
      refresh(rec);
      let booked = false;
      // `price` null: none came (settleDecisionCosts' bound passed): every try of the call is of unknown cost, as
      // `decision-unsettled`; a price whose figure is unknown says why (the adapter's usage.mjs UNKNOWN_WHY code).
      const book = (price, why = "decision") => {
        if (booked) return;
        booked = true;
        SETTLING.delete(entry);
        const usd = typeof price?.usd === "number" && Number.isFinite(price.usd) ? Math.max(0, price.usd) : null;
        const unknown = price ? (Number.isInteger(price.usdUnknown) ? price.usdUnknown : usd === null ? spend.calls : 0) : spend.calls;
        const whys = unknown ? (price && Array.isArray(price.usdUnknownWhy) && price.usdUnknownWhy.length ? price.usdUnknownWhy : [why]) : [];
        c.settling -= spend.calls;
        c.unknown += unknown;
        for (const w of whys) c.why.add(w);
        if (usd !== null) c.known = roundCallUsd((c.known ?? 0) + usd);
        refresh(rec);
        // Billed to the gateway key: `api` (usage.mjs BILLING), whatever the stage's own credential is.
        metered.end({ usd, billing: "api", ...(unknown ? { usdUnknown: unknown, usdUnknownWhy: whys } : {}) });
      };
      const entry = { book, done: null };
      entry.done = Promise.resolve(spend.settled).then(book, () => book(null));
      SETTLING.add(entry);
    }
  }
  return answerOf(a);
}

/** The answer a caller gets: the vendor's, less its `spend`, which is booked here and nowhere else. */
const answerOf = (a) => {
  if (!a || typeof a !== "object" || !("spend" in a)) return a;
  const { spend: _booked, ...answer } = a;
  return answer;
};

/**
 * The decider for one kind of decision call: `{name, model, off, asked(), limited(), decide(input, question, {signal})}`,
 * decide as in adapters/decider.mjs (never throws; no answer is `error` with no verdict). `asked()`: who answers now,
 * {name, model} (the gateway's kind, or `harness` once the gateway refused); `limited()`: the stage harness's refusal that
 * stopped its decision calls (a usage limit or quota), else null.
 * The route is `inputs.decisionRoute` (DECISION_ROUTES, `auto` by default):
 * - With Pendulum's gateway key (deciderKeyState), on `auto` or `gateway`: the gateway, asked `model` (the caller's own
 *   model setting). On `auto` with a stage, a gateway that refuses the key or its credits (GATEWAY_REFUSED) hands this
 *   question and every later one of the stage to the stage's harness, said once in the log.
 * - Without one, on `auto` with `stage` ({harness, model, env, record}: the stage's harness and model, its harness env or
 *   a function returning it, and where the stage's decision record goes): that harness, on that env's login, through
 *   the stage's one shared adapter.
 * - Otherwise: `off` is why (the key's code, or `route-off`), and decide answers nothing.
 * Each gateway call's cost is booked (gatewayCall): with `stage`, in the stage's spend; without, for the Objective that
 * `decide`'s `issue` and `repo` options name. `essential` false marks a call nothing waits on (the drift advisory: advice
 * only): the drift reserve pays it (harness.mjs carveDriftReserve), and once what is left of the reserve is under one
 * decision call's own cap (harness.mjs DECISION_RUN `maxUsd`) it is not asked on either route: it answers `budget` at
 * once, said once per stage. Every other call runs. An essential call's unreadable answer (`no_answer`) is asked once
 * more, on any route (askedAgain), the second call counted as the first; the drift advisory's never is. Every input
 * has each held secret (inputs.mjs holdSecrets: a worker secret's value, a token) taken out before any route sees it.
 * `decide`'s `call()` option (the conflict check's count, outbox.mjs judgeCalls) is asked before every model call it
 * leads to (each gateway try, the ask again, the stage's harness taking over a refused key, a given `decider`'s): refused,
 * that call is not made and the answer is `budget`.
 * `decider` stands in for the vendor (tests). The vendor module opens at the first question.
 */
export function openDecider(options = {}) {
  const d = routedDecider(options);
  if (d.off) return d;
  // The drift advisory never Blocks: a second call would only spend its reserve faster.
  const ask = options.essential === false ? d.decide : askedAgain(d);
  // The one way to a decision model, so no input reaches one with a held secret in it, whoever built it (#1123).
  return { ...d, decide: (input, question, opts) => ask(redactSecrets(input), question, opts) };
}

/**
 * The answer codes asked once more (#866): `no_answer` only, an answer the vendor gave that names none of the question's
 * choices or is not one readable object (each adapter's parse: the gateway's parseDecision, decider-harness.mjs parseAnswer,
 * an empty reply included). Never asked again: `budget` (the reserve said no), `rate_limited` (a usage limit or a 429,
 * which the gateway already tried twice), `auth` and `billing` (a refused key or credits: on `auto` the stage's harness
 * already took the question, GATEWAY_REFUSED), `unavailable` and `vendor` (an outage, a failed run or a body that did
 * not parse, each with its own handling), `invalid` and `refused` (the request or the model said no).
 */
const ASK_AGAIN = new Set(["no_answer"]);

/**
 * `d.decide` that asks a question once more when its answer is unreadable (ASK_AGAIN), so one bad answer is not a Block.
 * The second call goes through the same route as the first, its spend booked as the first's is (gatewayCall, the stage
 * harness's one record), and a second `no_answer` is the answer. Not asked again once the caller's signal ended the
 * call, the stage was stopped (stop.mjs stageStopped) or its harness met a usage limit (`d.limited()`).
 */
const askedAgain = (d) => async (input, question, opts) => {
  const a = await d.decide(input, question, opts);
  if (!ASK_AGAIN.has(a?.error) || opts?.signal?.aborted || d.limited()) return a;
  if ((await import("./stop.mjs")).stageStopped()) return a;
  log(`decision call (${d.asked().model ?? d.name}): no readable answer; asking once more`);
  // Asked as it was, the same material drew the same unreadable answer twice (#878): the second ask says the first was.
  return d.decide(input, question, { ...opts, again: true });
};

/**
 * A second opinion for a question the gateway answered under its floor: the stage's own harness alone (the model the
 * stage runs on, a stronger one than the gateway's decision model), opened as openDecider opens it, with no gateway. Off
 * (`off` "no-harness") with no stage harness or off the `auto` route: `gateway` means the gateway only, `off` none.
 */
export const openSecondOpinion = (options = {}) => openDecider({ ...options, harnessOnly: true });

function routedDecider({ inputs = {}, env = process.env, home = homedir(), model, stage = null, decider = null, essential = true, harnessOnly = false } = {}) {
  const fixed = (name, label) => () => ({ name, model: label });
  if (decider) return { name: decider.name ?? "given", model, off: null, asked: fixed(decider.name ?? "given", model), limited: () => null, decide: async (input, question, opts) => (opts?.call && !opts.call() ? { verdict: null, confidence: null, error: "budget" } : decider.decide(input, question, opts)) };
  const route = DECISION_ROUTES.includes(inputs?.decisionRoute) ? inputs.decisionRoute : "auto";
  const none = (code) => ({ name: null, model, off: code, asked: fixed(null, model), limited: () => null, decide: async () => ({ verdict: null, confidence: null, error: "no_answer" }) });
  if (route === "off") return none("route-off");
  const { key, code, provider } = deciderKeyState({ inputs, env, home });
  const withHarness = route === "auto" && !!stage?.harness;
  const harnessLabel = withHarness ? `${stage.harness}${stage.model ? ` ${stage.model}` : ""}` : null;
  // A non-essential call (the drift advisory) is asked only while one call's own cap fits in what is left of the stage's
  // drift reserve (harness.mjs carveDriftReserve), on either route; said once per stage when it no longer does.
  const overReserve = async () => {
    if (essential || !stage) return false;
    const h = await import("./harness.mjs");
    const left = h.reserveLeft();
    if (left === null || left >= h.DECISION_RUN.maxUsd) return false;
    const s = shared(stage);
    if (!s.capSaid) {
      s.capSaid = true;
      log(`decision calls: the drift reserve has $${left.toFixed(2)} left, under one decision call's own cap ($${h.DECISION_RUN.maxUsd.toFixed(2)}); the drift advisory is not asked again in this stage`);
    }
    return true;
  };
  const budget = { verdict: null, confidence: null, error: "budget" };
  const harnessDecide = async (input, question, opts) => {
    if (await overReserve()) return budget;
    if (opts?.call && !opts.call()) return budget;
    return (await harnessOf(stage)).decide(input, question, { ...opts, reserve: !essential });
  };
  // The stage's harness refusal that stopped its decision calls (a usage limit), once its adapter is open.
  const limited = () => (withHarness && shared(stage).opened ? shared(stage).opened.limited() : null);
  if (harnessOnly) return withHarness ? { name: "harness", model: harnessLabel, off: null, asked: fixed("harness", harnessLabel), limited, decide: harnessDecide } : none("no-harness");
  if (key) {
    mask(key);
    // One vendor per decider, opened at the first question: concurrent first questions share it.
    let opened = null;
    const gateway = async (input, question, opts) => ((await overReserve()) ? budget : gatewayCall(await (opened ??= openVendor({ vendor: provider.kind, key, model })), input, question, opts, stage, !essential));
    if (!withHarness) return { name: provider.kind, model, off: null, asked: fixed(provider.kind, model), limited: () => null, decide: gateway };
    const state = shared(stage);
    return {
      name: provider.kind,
      model,
      off: null,
      // Who answers now: the hosted provider, or after it refused Pendulum's key or credits, the stage's harness.
      asked: () => (state.gatewayRefused ? { name: "harness", model: harnessLabel } : { name: provider.kind, model }),
      limited,
      decide: async (input, question, opts) => {
        if (state.gatewayRefused) return harnessDecide(input, question, opts);
        const a = await gateway(input, question, opts);
        if (!GATEWAY_REFUSED.has(a.error)) return a;
        if (!state.gatewayRefused) log(`decision calls: ${provider === GATEWAY ? "the " : ""}${provider.label} refused Pendulum's key (${a.error}${a.refused ? `: ${a.refused.type}${a.refused.message ? `, ${a.refused.message}` : ""}` : ""}); the stage's own harness (${stage.harness}) answers them for the rest of this stage`);
        state.gatewayRefused = a.error;
        return harnessDecide(input, question, opts);
      },
    };
  }
  if (!withHarness) return none(code);
  if (!harnessSaid) {
    harnessSaid = true;
    log(`decision calls: no ${HOSTED.map((h) => h.label).join(" or ")} key (${code}); the stage's own harness (${stage.harness}) answers them on its login`);
  }
  return { name: "harness", model: harnessLabel, off: null, keyCode: code, asked: fixed("harness", harnessLabel), limited, decide: harnessDecide };
}
