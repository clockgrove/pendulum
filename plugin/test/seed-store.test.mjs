import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockfilesDigest } from "../scripts/lib/checkout.mjs";
import { ownedTemp } from "../scripts/lib/fsafe.mjs";
import { cleanFetch, keepSeed, laySeed, plainDir, seedCaches, seedable } from "../scripts/lib/seed.mjs";

const withRoot = async (fn) => {
  const root = mkdtempSync(join(tmpdir(), "seed-"));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const objective = (root, n) => seedCaches(join(root, n), join(root, n, "repo"));
const put = (cache, rel, text) => {
  const f = join(plainDir(cache), rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
};

test("#909 local: an Objective's first install makes the seed, the next Objective's layer starts from it, and writing that layer leaves the seed as it was", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "content-v2/abc", "tarball");
    await keepSeed(seed, a, "lock");
    const b = objective(root, "2");
    await laySeed(seed, b);
    writeFileSync(join(plainDir(b.npm), "content-v2", "abc"), "planted");
    const c = objective(root, "3");
    await laySeed(seed, c);
    assert.deepEqual([readFileSync(join(plainDir(c.npm), "content-v2", "abc"), "utf8"), readFileSync(join(plainDir(b.npm), "content-v2", "abc"), "utf8")], ["tarball", "planted"]);
  }));

test("#909 local: the seed is the latest first install's caches, not every install's, and keeps no generation older than the one before", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    for (const [n, entry] of [["1", "old"], ["2", "mid"], ["3", "new"]]) {
      const o = objective(root, n);
      put(o.npm, entry, entry);
      await keepSeed(seed, o, "lock");
    }
    const d = objective(root, "4");
    await laySeed(seed, d);
    assert.deepEqual([readdirSync(plainDir(d.npm)), readdirSync(seed).sort()], [["new"], ["2", "3", "copies"]]);
  }));

test("#909 local: a seed that cannot be laid leaves that cache empty and names it, rather than failing the stage", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "abc", "tarball");
    await keepSeed(seed, a, "lock");
    // The Objective's directory is a file: the copy into it fails, as a full disk's would.
    writeFileSync(join(root, "2"), "");
    assert.deepEqual((await laySeed(seed, objective(root, "2"))).map((f) => f.name), ["npm", "yarn", "pnpm-cache", "pnpm", "bun"]);
  }));

test("#909 local: a repository setup command run before the first install keeps that install out of the seed", () => {
  const npm = { fetchOnly: true };
  const first = { first: true, resumed: false, ok: true, choice: npm };
  assert.deepEqual([seedable(first), seedable({ ...first, setup: true }), seedable({ ...first, choice: { fetchOnly: false } })], [true, false, false]);
});

test("#1744 local: pnpm's store is laid where pnpm reads it, in a clone with no node_modules yet", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const store = (n) => join(root, n, "repo", "node_modules", ".pnpm-store");
    mkdirSync(store("1"), { recursive: true });
    writeFileSync(join(store("1"), "abc"), "tarball");
    await keepSeed(seed, objective(root, "1"), "lock");
    await laySeed(seed, objective(root, "2"));
    assert.deepEqual(readdirSync(store("2")), ["abc"]);
  }));

test("#1744 local: a stage that keeps its seed leaves alone the copy another stage is making", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "abc", "tarball");
    mkdirSync(join(seed, "copies"), { recursive: true });
    const copying = ownedTemp(join(seed, "copies"), "copy-");
    await keepSeed(seed, a, "lock");
    assert.deepEqual([existsSync(copying), readdirSync(join(seed, "1"))], [true, ["lockfiles", "npm"]]);
  }));

test("#1744 local: an install makes a generation only when its lockfiles differ from the seed's or it fetched a file the seed lacks", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "abc", "tarball");
    const made = [];
    const keep = async (digest) => {
      await keepSeed(seed, a, digest);
      made.push(readdirSync(seed).length - 1);
    };
    await keep("lock");
    await keep("lock");
    rmSync(join(seed, "1", "npm", "abc"));
    await keep("lock");
    assert.deepEqual([made, readdirSync(join(seed, "2", "npm"))], [[1, 1, 2], ["abc"]]);
    await keep("other");
    assert.ok(existsSync(join(seed, "3")));
  }));

test("#1744 local: the digest of the lockfiles follows their contents", () =>
  withRoot((root) => {
    const digests = ["a", "b", "a"].map((text) => (writeFileSync(join(root, "pnpm-lock.yaml"), text), lockfilesDigest(root)));
    assert.deepEqual([digests[0] === digests[1], digests[0] === digests[2]], [false, true]);
  }));

test("#1744 local: the process that lays a seed goes on meanwhile", { skip: process.platform !== "linux" && "the system's cp has a fixed path there" }, () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const a = objective(root, "1");
    put(a.npm, "abc", "tarball");
    await keepSeed(seed, a, "lock");
    // A cp that says it started, and copies only once this process, laying the seed, has heard it and answered.
    // It holds the answer's pipe open from before: a pipe nobody has open loses what was written to it.
    const [started, go] = [join(root, "started"), join(root, "go")];
    execFileSync("mkfifo", [started, go]);
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "cp"), `#!/bin/bash\nexec 3<> ${go}\necho > ${started}\nread -t 10 -u 3 && /bin/cp "$@" && echo > "\${!#}/heard"\n`, { mode: 0o755 });
    const answer = readFile(started).then(() => writeFile(go, "\n", { flag: "r+" }));
    const path = process.env.PATH;
    process.env.PATH = `${join(root, "bin")}:${path}`;
    try {
      const b = objective(root, "2");
      await laySeed(seed, b);
      assert.deepEqual(readdirSync(plainDir(b.npm)).sort(), ["abc", "heard"]);
    } finally {
      process.env.PATH = path;
      writeFileSync(started, "", { flag: "r+" });
      await answer;
    }
  }));

test("#1744 local: no link gets into a seed or out of one, with the system's cp and without", async () => {
  const path = process.env.PATH;
  for (const PATH of [path, ""]) {
    await withRoot(async (root) => {
      const seed = join(root, "seed");
      const a = objective(root, "1");
      put(a.npm, "dir/abc", "tarball");
      symlinkSync(root, join(plainDir(a.npm), "dir", "out"));
      process.env.PATH = PATH;
      try {
        await keepSeed(seed, a, "lock");
        // As if it had got into the generation itself.
        symlinkSync(root, join(seed, "1", "npm", "dir", "in"));
        const b = objective(root, "2");
        assert.deepEqual(await laySeed(seed, b), []);
        assert.deepEqual([readdirSync(join(seed, "1", "npm", "dir")), readdirSync(join(plainDir(b.npm), "dir"))], [["abc", "in"], ["abc"]]);
      } finally {
        process.env.PATH = path;
      }
    });
  }
});

test("#1744: a given install is clean only where every command of its || chain is, word for word, an install that only fetches", async () => {
  const { installChoice } = await import("../scripts/lib/checkout.mjs");
  const clean = (setting) => cleanFetch({ ok: true, choice: installChoice("/nowhere", setting) });
  const pnpm = "pnpm install --frozen-lockfile --ignore-scripts";
  assert.deepEqual([pnpm, `${pnpm} --offline`, `npm ci --ignore-scripts || ${pnpm}`].map(clean), [true, false, true]);
  assert.deepEqual([`${pnpm} && ./x.sh`, `${pnpm} || ./x.sh`, `${pnpm}; ./x.sh`, `${pnpm} | ./x.sh`, `${pnpm} > x`, `${pnpm} $X`, `X=1 ${pnpm}`, "pnpm install --frozen-lockfile", "npm ci"].map(clean), Array(9).fill(false));
});

test("#1744 local: a stage's package managers use the very directories the seed lays, pnpm's metadata among them, and its sandbox may write them", async () => {
  const { Local } = await import("../scripts/local.mjs");
  const { gitPinFile, pinGitDir } = await import("../scripts/lib/local.mjs");
  await withRoot((root) => {
    const local = Object.assign(Object.create(Local.prototype), { dev: root, harness: "claude", repoFull: "acme/app", wf: {}, stopping: false, firstSetup: new Map(), children: new Set() });
    const [ws, tmp] = [local.ws(8), join(root, "tmp")];
    const clone = join(ws, "repo");
    for (const d of [join(clone, ".git"), join(ws, "usage"), tmp]) mkdirSync(d, { recursive: true });
    pinGitDir(clone, gitPinFile(ws));
    const env = local.stageEnv(8, join(ws, "usage"), clone, tmp, "worker.mjs", "claude");
    const laid = Object.fromEntries(Object.entries(seedCaches(ws, clone)).map(([name, cache]) => [name, plainDir(cache)]));
    assert.deepEqual({ npm: join(env.npm_config_cache, "_cacache"), yarn: env.YARN_CACHE_FOLDER, "pnpm-cache": env.pnpm_config_cache_dir, pnpm: env.pnpm_config_store_dir, bun: env.BUN_INSTALL_CACHE_DIR }, laid);
    assert.ok(JSON.parse(readFileSync(env.PENDULUM_LOCAL_SRT, "utf8")).filesystem.allowWrite.includes(laid["pnpm-cache"]));
  });
});

test("#909 local: a node_modules that is a link is neither emptied nor seeded through", () =>
  withRoot(async (root) => {
    const seed = join(root, "seed");
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".pnpm-store"), { recursive: true });
    writeFileSync(join(outside, ".pnpm-store", "keep"), "theirs");
    const a = objective(root, "1");
    mkdirSync(a.pnpm.root, { recursive: true });
    symlinkSync(outside, join(a.pnpm.root, "node_modules"));
    await keepSeed(seed, a, "lock");
    await laySeed(seed, a);
    assert.deepEqual([readFileSync(join(outside, ".pnpm-store", "keep"), "utf8"), readdirSync(join(seed, "1"))], ["theirs", ["lockfiles"]]);
  }));

test("#909 Actions: the work job keeps its store only from a fetch-only install of the default branch's lockfiles on a fresh branch (cleanFetch)", async () => {
  const { installChoice } = await import("../scripts/lib/checkout.mjs");
  const choiceWith = (lockfile, setting = "auto") =>
    withRoot((root) => {
      writeFileSync(join(root, lockfile), "");
      return installChoice(root, setting);
    });
  const fresh = (choice) => ({ resumed: false, continued: false, restored: false, ok: true, choice });
  const [npm, pnpm, uv, poetry] = await Promise.all(["package-lock.json", "pnpm-lock.yaml", "uv.lock", "poetry.lock"].map((f) => choiceWith(f)));
  assert.deepEqual([npm, pnpm].map((c) => cleanFetch(fresh(c))), [true, true], "a fresh npm or pnpm install");
  assert.deepEqual([uv, poetry].map((c) => cleanFetch(fresh(c))), [false, false], "uv and poetry build source packages");
  assert.deepEqual(
    [{ resumed: true }, { continued: true }, { restored: true }, { ok: false }].map((x) => cleanFetch({ ...fresh(npm), ...x })),
    [false, false, false, false],
    "an existing branch, a paused pass's kept checkout, an interrupted pass's restored source, a failed install",
  );
  assert.deepEqual([seedable({ ...fresh(npm), first: true }), seedable({ ...fresh(npm), first: true, continued: true })], [true, false], "local mode's seed follows the same rule");
});

test("#909 Actions: a store is copied without links or other special files, and a store that is itself a link is not copied", async () => {
  const { storeCopy } = await import("../scripts/lib/agent.mjs");
  const owner = `${process.getuid()}:${process.getgid()}`;
  const copy = (from, to) => {
    const [sh, ...args] = storeCopy(from, to, owner);
    try {
      execFileSync(sh, args, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  await withRoot((root) => {
    const store = join(root, "store");
    mkdirSync(join(store, "npm", "_cacache"), { recursive: true });
    writeFileSync(join(store, "npm", "_cacache", "entry"), "x");
    symlinkSync("/etc/passwd", join(store, "npm", "out"));
    symlinkSync(root, join(store, "dir-link"));
    execFileSync("mkfifo", [join(store, "fifo")]);
    assert.equal(copy(store, join(root, "saved")), true);
    assert.deepEqual(readdirSync(join(root, "saved")).sort(), ["npm"]);
    assert.deepEqual(readdirSync(join(root, "saved", "npm")), ["_cacache"]);
    assert.equal(readFileSync(join(root, "saved", "npm", "_cacache", "entry"), "utf8"), "x");
    symlinkSync(store, join(root, "linked"));
    assert.equal(copy(join(root, "linked"), join(root, "saved-2")), false);
    assert.equal(existsSync(join(root, "saved-2")), false);
  });
});

test("#909 Actions: the work job saves only a store it kept, never one restore-keys fell back to under a new lockfile's key", async () => {
  const { renderWorkflow } = await import("../scripts/setup.mjs");
  const { parseYaml } = await import("../scripts/lib/yaml.mjs");
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const wf = parseYaml(renderWorkflow(read("../workflow-template.yml"), { action: "clockgrove/pendulum@v0.0.0" }));
  const save = wf.jobs.work.steps.find((st) => String(st.uses).split("@")[0] === "actions/cache/save");
  assert.deepEqual(save.if.split("&&").map((c) => c.trim()), ["always()", "steps.store.outputs.cache-hit != 'true'", "steps.f.outputs.store_kept == 'true'"]);
  assert.equal(wf.jobs.work.steps.find((st) => st.id === "f")?.with?.mode, "work", "store_kept is the stage step's output");
  assert.equal(parseYaml(read("../../action.yml")).outputs.store_kept.value, "${{ steps.run.outputs.store_kept }}");
});
