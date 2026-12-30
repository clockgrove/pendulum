import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { machineChecks } from "../scripts/doctor.mjs";
import { machineFile, ownGroup } from "../scripts/lib/machine.mjs";
import { LOOK_MS, MEMORY_NOTE, scopeCommand, scopeProblem, stageMonitor } from "../scripts/lib/stage-memory.mjs";
import { commandScore } from "../scripts/lib/proc.mjs";
import { STAGE_EXIT, STAGE_RECORD, launchStage } from "../scripts/stage-host.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "limit-"));
const GB = 2 ** 30;
// Large enough that a command's higher score (a tenth of it) outweighs the host and the stage, as at a real limit.
const limit = GB;
const text = (file) => readFileSync(file, "utf8");
const lib = (file) => JSON.stringify(new URL(`../scripts/lib/${file}.mjs`, import.meta.url).href);

test("the scope sets all three properties and doctor warns when the probe fails", () => {
  const host = [process.execPath, "host.mjs"];
  const args = scopeCommand(limit, host);
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "-p"), [`MemoryMax=${limit}`, "MemorySwapMax=0", "OOMPolicy=continue"]);
  assert.deepEqual(scopeCommand(0, host), host);
  const status = (problem) => machineChecks({ env: {}, local: true, home: temp(), proc: temp(), probe: () => problem }).find((r) => r.name === "stage memory").status;
  assert.equal(status("EPERM"), "WARN");
  assert.equal(status(null), "PASS");
});

// A stage's group as the host reads it: `at` a stop count and the processes alive then.
function group(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const root = temp();
  for (const dir of ["stage", "self"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "self/cgroup"), "0::/stage\n");
  writeFileSync(join(root, "self/oom_score_adj"), "200");
  const read = stageMonitor(6 * GB, { root, cgroups: root });
  return (oom, killed, processes) => {
    t.mock.timers.tick(LOOK_MS);
    for (const [pid, { gb = 0, args, parent = 1, score = 300, init = false }] of Object.entries(processes)) {
      const dir = join(root, pid);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "status"), `PPid:\t${parent}\nNSpid:\t${pid}\t${init ? 1 : pid}\nRssAnon:\t${gb * 1024 ** 2} kB\n`);
      writeFileSync(join(dir, "cmdline"), args.join("\0") + "\0");
      writeFileSync(join(dir, "oom_score_adj"), String(score));
    }
    writeFileSync(join(root, "stage/memory.events"), `max 100\noom ${oom}\noom_kill ${killed}\n`);
    writeFileSync(join(root, "stage/cgroup.procs"), Object.keys(processes).join("\n"));
    return read();
  };
}
const sizes = (reason) => reason.match(/\d+\.\d+ GB/g).map(parseFloat);
const host = { 12: { gb: 4, args: ["node", "stage"], score: 200 }, 13: { args: ["agent"] } };

test("a stop names the command that held the most with all its workers, and only the same command run and stopped again ends the stage", (t) => {
  const look = group(t);
  // The shell's text, the command it started, and the workers that hold the memory.
  const run = (pid, name) => ({ ...host, [pid]: { args: ["sh", "-c", `cd /repo && ${name} | tail`], parent: 13 }, [pid + 1]: { args: ["/opt/bin/node", name], parent: pid }, [pid + 2]: { gb: 2, args: ["node", "--worker", "a"], parent: pid + 1 }, [pid + 3]: { gb: 1, args: ["node", "--worker", "b"], parent: pid + 1 } });
  look(0, 0, run(20, "check"));
  const first = look(1, 1, run(20, "check"));
  assert.deepEqual([first.exit, sizes(first.reason)], [null, [6, 3]]);
  assert.ok(first.reason.includes(new Date().toISOString()));
  const at = new Date().toISOString();
  // Its next workers overflow too: still the one run.
  assert.equal(look(2, 2, run(20, "check")).reason, undefined);
  // Another command is told of its own first stop.
  look(2, 2, run(30, "build"));
  const other = look(3, 3, host);
  assert.deepEqual([other.exit, other.reason.includes("node build")], [null, true]);
  // A machine OOM raises oom_kill alone.
  look(3, 3, run(40, "check"));
  assert.equal(look(3, 4, run(40, "check")).reason, undefined);
  const again = look(4, 5, host);
  assert.equal(again.exit, "memory limit");
  assert.ok([at, new Date().toISOString(), "node check"].every((x) => again.reason.includes(x)));
  assert.deepEqual(sizes(again.reason), [6, 3]);
});

test("a quick command, and a browser whose arguments change with each run, count as the command the agent ran", (t) => {
  const look = group(t);
  // Started and stopped between two looks, in a sandbox: only the second look sees its last process.
  const quick = (pid) => ({ ...host, [pid]: { args: ["bwrap", "--unshare-pid"], parent: 13, init: true }, [pid + 1]: { args: ["node", "/tmp/a/check.mjs"], parent: pid }, [pid + 2]: { gb: 5, args: ["chrome", `--user-data-dir=${pid}`], parent: pid + 1 } });
  look(0, 0, host);
  const first = look(1, 1, quick(20));
  assert.deepEqual([first.exit, first.reason.includes("`node check.mjs`"), sizes(first.reason)], [null, true, [6, 5]]);
  look(1, 1, host);
  assert.equal(look(2, 2, quick(30)).exit, "memory limit");
});

// Wait on the process that owns the next step. A failed stage wakes the test too.
function written(dir, name) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (existsSync(join(dir, name))) resolve();
      else if (existsSync(join(dir, STAGE_EXIT))) reject(new Error(text(join(dir, STAGE_EXIT))));
      else return;
      watcher.close();
    };
    const watcher = watch(dir, check);
    check();
  });
}

function overflowStage(dir) {
  mkdirSync(dirname(machineFile(dir)), { recursive: true });
  writeFileSync(machineFile(dir), JSON.stringify({ pressure: { stage_gb: limit / GB } }));
  // Advance only the host's sampler, after the shell reports each kill.
  const clock = join(dir, "clock.mjs");
  writeFileSync(clock, `
    if (process.argv[2] === "host") {
      const { mock } = await import("node:test");
      const { writeFileSync } = await import("node:fs");
      mock.timers.enable({ apis: ["setInterval"] });
      let tick = 0;
      process.on("SIGWINCH", () => {
        mock.timers.tick(${LOOK_MS});
        writeFileSync(process.argv[3] + "/tick" + ++tick, "");
      });
    }`);
  const script = join(dir, "stage.mjs");
  // The shell is the agent, each Node process a command. Keep it alive after both kills until the stage stops it.
  writeFileSync(join(dir, "allocate.mjs"), `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    writeFileSync(existsSync("ready1") ? "ready2" : "ready1", readFileSync("/proc/self/cmdline"));
    readFileSync("next");
    Buffer.alloc(${limit}, 1);`);
  const agent = `
    echo $$ > agent
    cat /proc/$$/oom_score_adj > score
    node allocate.mjs
    echo $? > status && mv status first
    node allocate.mjs
    echo $? > status && mv status second
    read go < next`;
  writeFileSync(script, `
    import { writeFileSync } from "node:fs";
    import { exec } from ${lib("proc")};
    import { onPause } from ${lib("stop")};
    import { stoppedEnd, writeUsage } from ${lib("session")};
    const dir = ${JSON.stringify(dir)};
    writeFileSync(dir + "/stage", JSON.stringify([process.pid, process.env.XDG_RUNTIME_DIR, process.env.DBUS_SESSION_BUS_ADDRESS]));
    onPause(dir + "/${STAGE_RECORD}", async (cause) => {
      const finish = (exit, reason) => writeUsage(dir, { harness: "claude", model: null, records: [], passes: 0, exit, reason, credentialBasis: "login" });
      await stoppedEnd({ cause, finish, tidy: () => process.exit(1) });
      process.exit(0);
    });
    await exec("/bin/sh", ["-c", ${JSON.stringify(agent)}], { cwd: dir, group: true, record: dir });`);
  // An agent's own pipe under the note's name must not hold the host up.
  execFileSync("mkfifo", [join(dir, "next"), join(dir, MEMORY_NOTE)]);
  const env = { PATH: process.env.PATH, XDG_RUNTIME_DIR: dir, NODE_OPTIONS: `--import=${clock}` };
  return launchStage({ script, home: dir, env, usageDir: dir, prefix: "[memory]", payload: { card: { stageTmp: dir } } });
}

test("two real command OOMs in a scope leave the agent alive through the first and end the stage on the second", { skip: scopeProblem(limit) ?? false }, async (t) => {
  const dir = temp();
  const host = await overflowStage(dir);
  const read = (file) => text(join(dir, file));
  t.after(async () => {
    if (!existsSync(join(dir, STAGE_EXIT))) process.kill(host.pid, "SIGTERM");
    await host.gone;
  });
  // Each sample sees a live command. The next sample observes that command's OOM.
  const release = async (n) => {
    await written(dir, "ready" + n);
    process.kill(host.pid, "SIGWINCH");
    await written(dir, "tick" + n);
    writeFileSync(join(dir, "next"), "go\n");
  };
  await release(1);
  await written(dir, "first");
  const [stage, runtime, bus] = JSON.parse(read("stage"));
  const agentPid = Number(read("agent"));
  const group = ownGroup("/proc", host.pid);
  assert.notEqual(group, ownGroup("/proc"));
  assert.equal(JSON.parse(read(STAGE_RECORD)).pid, host.pid);
  assert.deepEqual([runtime, bus], [dir, null]);
  assert.deepEqual([ownGroup("/proc", stage), ownGroup("/proc", agentPid)], [group, group]);
  const score = (pid) => Number(text(`/proc/${pid}/oom_score_adj`));
  assert.deepEqual([score(host.pid), score(stage), Number(read("score"))], [score("self"), score("self"), commandScore()]);
  assert.equal(Number(read("first")), 137);
  await release(2);
  assert.equal(ownGroup("/proc", agentPid), group);
  await written(dir, "second");
  assert.equal(Number(read("second")), 137);
  process.kill(host.pid, "SIGWINCH");
  await host.gone;
  const result = JSON.parse(read("result.json"));
  assert.equal(result.exit, "memory limit");
  assert.equal(result.reason, JSON.parse(read(STAGE_RECORD)).memoryLimit);
  const argv = read("ready2").split("\0").filter(Boolean);
  assert.ok(argv.length && result.reason.includes(argv.join(" ")));
  // The agent reads what the log says.
  assert.equal(read(MEMORY_NOTE), read("stage.log"));
  assert.equal(read(MEMORY_NOTE).trim().split("\n").length, 2);
});
