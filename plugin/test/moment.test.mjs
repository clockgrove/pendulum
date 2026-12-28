// One moment of a pass (moment.mjs): what an equal read is answered, and what ends it.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RETRY, withRetry } from "../scripts/lib/github.mjs";
import { drawn, inTurn, readFacts } from "../scripts/lib/reconcile.mjs";
import { READS_AT_ONCE, askAhead, askOnce, sameMoment, waitOut } from "../scripts/lib/moment.mjs";

/** A read answered when the test says so, each call kept in `asked`. */
function counted() {
  const asked = [];
  const read = () => new Promise((resolve, reject) => asked.push({ resolve, reject }));
  return { asked, read };
}

test("#1810: in a moment an equal read is asked once, through one read cache; outside it every read is asked", async () => {
  let n = 0;
  const read = async () => (n += 1);
  const [cache, own] = [new Map(), new Map()];
  await sameMoment(async () => {
    assert.deepEqual(await Promise.all([askOnce(cache, "pr", read), askOnce(cache, "pr", read)]), [1, 1]);
    assert.equal(await askOnce(cache, "pr", read), 1);
    assert.equal(await askOnce(own, "pr", read), 2, "a read with a cache of its own is answered in full");
  });
  assert.deepEqual([await askOnce(cache, "pr", read), await askOnce(cache, "pr", read)], [3, 4]);
});

test("#1810: a read begun before a write, or while it was under way, answers none after it", async () => {
  const { asked, read } = counted();
  await sameMoment(async () => {
    const before = askOnce(null, "pr", read);
    let during;
    await waitOut(async () => {
      during = askOnce(null, "pr", read);
    });
    asked[0].resolve("before");
    asked[1].resolve("during");
    assert.deepEqual([await before, await during], ["before", "during"]);
    const after = askOnce(null, "pr", read);
    assert.equal(asked.length, 3);
    asked[2].resolve("after");
    assert.equal(await after, "after");
  });
});

test("#1810: a retry's wait ends what a moment was answered before it", async (t) => {
  t.mock.method(RETRY, "sleep", async () => {});
  let n = 0;
  const pr = () => askOnce(null, "pr", async () => (n += 1));
  await sameMoment(async () => {
    await pr();
    let tries = 0;
    await withRetry("a read", async () => ((tries += 1) === 1 ? Promise.reject(Object.assign(new Error("502"), { status: 502 })) : "ok"), async () => true);
    assert.equal(await pr(), 2);
  });
});

test("#1810: reads asked ahead go together, a few at a time, and the code after them takes their answers in its own order", async () => {
  const names = Array.from({ length: READS_AT_ONCE + 2 }, (_, i) => `read ${i}`);
  const asks = new Map(names.map((k) => [k, 0]));
  let [flying, most] = [0, 0];
  const read = (k) =>
    askOnce(null, k, async () => {
      asks.set(k, asks.get(k) + 1);
      most = Math.max(most, (flying += 1));
      await new Promise((r) => setImmediate(r));
      flying -= 1;
      if (k === names[1] && asks.get(k) === 1) throw new Error("for now");
      return k;
    });
  const got = [];
  await sameMoment(async () => {
    askAhead(names.map((k) => () => read(k)));
    for (const k of [names[0], names.at(-1), names[1]]) got.push(await read(k));
  });
  assert.deepEqual(got, [names[0], names.at(-1), names[1]]);
  assert.equal(most >= READS_AT_ONCE, true);
  assert.deepEqual([...asks.values()], names.map((k) => (k === names[1] ? 2 : 1)));
});

test("#1810: one drawing of an issue at a time, a failed one included; the facts wait for the last", async () => {
  const repo = { full: "acme/app" };
  const { asked, read } = counted();
  const done = [];
  const draw = (name, n = 7) => inTurn(repo, n, (waited) => (done.push([name, waited]), read()));
  const first = draw("start");
  const second = draw("end");
  const other = draw("another issue", 8);
  const facts = drawn(repo, 7).then(() => done.push("facts"));
  assert.deepEqual(done, [["start", false], ["another issue", false]]);
  asked[0].reject(new Error("refused"));
  await assert.rejects(first);
  asked[1].resolve();
  await other;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(done.slice(2), [["end", true]]);
  asked[2].resolve();
  await Promise.all([second, facts]);
  assert.equal(done.at(-1), "facts");
  await drawn(repo, 7);
});

test("#1810: an Objective's facts ask GitHub as often with a deadline of the caller's as without one", async () => {
  const real = globalThis.fetch;
  const repo = { owner: "acme", name: "app", full: "acme/app" };
  const sent = async (opts) => {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify(/issues\/7$/.test(String(url)) ? { number: 7, state: "open", labels: [], user: { login: "ann" } } : []), { status: 200 });
    };
    await readFacts(repo, 7, { token: "t", ...opts }, { maxParts: 3 });
    return urls.sort();
  };
  try {
    await sent({}); // reads who can write, once
    const plain = await sent({});
    assert.deepEqual([plain.length, await sent({ deadlineAt: Date.now() + 60_000 })], [new Set(plain).size, plain]);
  } finally {
    globalThis.fetch = real;
  }
});
