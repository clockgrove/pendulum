// #421: local mode answers two questions exactly. Can the local token write to any repository but this one (every
// listed repository probed: checkToken's own steps, given GitHub's answers as plain values)? Is a claim's holder a
// process of this boot (the boot as proc.mjs bootId reads it, never a minute worked out from the uptime)?
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LOCAL_BOUNDS } from "../scripts/lib/inputs.mjs";
import { bootId } from "../scripts/lib/proc.mjs";
import { drive } from "../scripts/lib/steps.mjs";
import { deadHereHolder, holderId, machineIdentity, thisBoot, tokenCheckSteps } from "../scripts/local.mjs";

const TOKEN_PROBE_MAX = LOCAL_BOUNDS.PENDULUM_LOCAL_TOKEN_PROBE_MAX.fallback;
const PUSH = { admin: false, maintain: false, push: true, triage: true, pull: true };
/** The token's listing as GitHub gives it: acme/app (this one) and `count - 1` others, each with its person's push. */
const listing = (count) => [{ full_name: "acme/app", permissions: PUSH }, ...Array.from({ length: count - 1 }, (_, i) => ({ full_name: `dev/r${i + 1}`, permissions: PUSH }))];
/** GitHub's refusal of a read, as its client throws it. */
const refusal = (status, more = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

/**
 * checkToken's check (tokenCheckSteps) for acme/app, its reads answered as plain values: `repos`, the listing (or the
 * refusal thrown), and `probe(name)`, each write probe's answer (201, else the refusal's status, or "rate limited").
 * Returns the check's error (null: it passed) and the repositories probed, in order.
 */
async function check(repos, probe = () => 404, repo = "acme/app") {
  const probed = [];
  const error = await drive(tokenCheckSteps(repo, "github_pat_x", TOKEN_PROBE_MAX), (step) => {
    if (step.read === "repos") {
      if (repos instanceof Error) throw repos;
      return repos;
    }
    probed.push(step.name);
    const a = probe(step.name);
    if (a === 201) return {};
    throw a === "rate limited" ? refusal(403, { rateLimited: true }) : refusal(a);
  }).then(
    () => null,
    (e) => e,
  );
  return { error, probed };
}

test("#421: checkToken never passes on a partial check: a listing that fails, more repositories than it probes, or a probe with no clear answer refuses the token", async () => {
  const unlisted = await check(refusal(403));
  assert.match(unlisted.error.message, /could not be listed \(403\), so its reach is not verified/);
  assert.equal(unlisted.error.again, true);
  assert.deepEqual(unlisted.probed, []);
  const many = await check(listing(TOKEN_PROBE_MAX + 2));
  assert.match(many.error.message, new RegExp(`lists ${TOKEN_PROBE_MAX + 1} other repositories it could write to, more than the ${TOKEN_PROBE_MAX} Pendulum probes for write access \\(PENDULUM_LOCAL_TOKEN_PROBE_MAX\\)`));
  assert.deepEqual(many.probed, [], "refused before any probe");
  const unclear = await check(listing(3), (n) => (n === "dev/r2" ? 400 : 404));
  assert.match(unclear.error.message, /write access to 1 other repository could not be probed \(dev\/r2: 400\)/);
  assert.equal(unclear.error.again, true);
  assert.deepEqual(unclear.probed, ["dev/r1", "dev/r2"], "every listed repository probed, one at a time");
  assert.deepEqual(await check(listing(3)), { error: null, probed: ["dev/r1", "dev/r2"] }, "a 404 everywhere: the token passes");
});

test("#421: checkToken refuses a token that lists any other private repository, with no probe: a fine-grained token lists one only when granted it", async () => {
  const read = { admin: false, maintain: false, push: false, triage: false, pull: true };
  const repos = [
    { full_name: "acme/app", private: true, permissions: { ...read, push: true } },
    { full_name: "acme/secret", private: true, permissions: read },
    { full_name: "acme/other", private: false, permissions: read },
  ];
  const { error, probed } = await check(repos);
  assert.ok(error, "a token granted another private repository is refused");
  assert.match(error.message, /can reach 1 other private repository \(acme\/secret\); limit it to acme\/app/);
  assert.equal(error.again, undefined, "refused for good, not checked again");
  assert.deepEqual(probed, [], "no probe");
  // This repository private and listed alone (or with public ones that pass) is the token it should be.
  assert.deepEqual(await check([repos[0], { full_name: "dev/lib", private: false, permissions: read }], () => 404, "ACME/App"), { error: null, probed: [] });
});

test("#421: a write probe GitHub's rate limit turns away is no answer: the token is refused as unverified, at once, and worth checking again", async () => {
  const limited = await check(listing(4), (n) => (n === "dev/r2" ? "rate limited" : 404));
  assert.ok(limited.error, "a rate-limited probe never passes the token");
  assert.match(limited.error.message, /write access to 1 other repository could not be probed \(dev\/r2: rate limited\); try again/);
  assert.equal(limited.error.again, true);
  assert.deepEqual(limited.probed, ["dev/r1", "dev/r2"], "no probe after it");
  // A token that can write elsewhere is refused for good: not checked again.
  for (const can of [422, 201]) {
    const { error } = await check(listing(3), (n) => (n === "dev/r2" ? can : 404));
    assert.match(error.message, /can write to 1 other repository \(dev\/r2\)/);
    assert.equal(error.again, undefined);
  }
  // Thrown at once, never waited out: checkToken makes each probe with rest's noRateWait.
  const src = readFileSync(new URL("../scripts/local.mjs", import.meta.url), "utf8");
  const made = src.slice(src.indexOf("export function checkToken("), src.indexOf("export function* tokenCheckSteps("));
  assert.match(made, /rest\(`repos\/\$\{step\.name\}\/issues`, \{ token, method: "POST", body: \{\}, noRateWait: true \}\)/);
});

test("#421: a claim holder's boot is proc.mjs bootId's (macOS: the boot time's exact second), the same at every call; with none, the pid alone decides", () => {
  const mac = machineIdentity({ boot: () => "1731450000" });
  assert.equal(mac.boot, "1731450000");
  assert.deepEqual(machineIdentity({ boot: () => "1731450000" }), mac, "never recomputed from the clock");
  // A live loop of this boot is alive; one of another boot is gone.
  const live = holderId(mac, process.pid);
  assert.equal(deadHereHolder(live, { id: mac, self: 1 }), false);
  assert.equal(deadHereHolder(live, { id: { ...mac, boot: "1731450001" }, self: 1 }), true);
  // No boot readable: no boot in the holder, and its pid is probed.
  const none = machineIdentity({ boot: () => null });
  assert.equal(none.boot, "");
  assert.equal(deadHereHolder(holderId(none, process.pid), { id: none, self: 1 }), false);
  // This process's boot, read once (a subprocess on macOS), is the one bootId reads.
  assert.equal(thisBoot(), bootId());
  // Linux: the boot_id, as liveStage and the slots read it, in the holder's 12 characters.
  if (process.platform === "linux") assert.equal(machineIdentity().boot, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().replace(/-/g, "").slice(0, 12));
});
