// Git LFS files on demand (#1074): a repository's .lfsconfig leaves folders out of a stage's checkout (lfs.fetchexclude),
// and a task that reads one asks for it. The agent's shell has no GitHub credential, so a bare `git lfs pull` fails there
// by design; instead its helper (LFS_HELPER, laid in $PENDULUM_LFS) writes one request file and waits, and Pendulum, on
// its trusted side, reads the request through the agent's sandbox (handoff.mjs lfsTake), downloads the matching objects
// with its own token into the machine's store, hands them to the checkout as every Git LFS hand-over is (outbox.mjs
// lfsOnRequest), and answers in a file the helper reads. The helper then checks the files out. No token, no new host.
import { lstat, opendir } from "node:fs/promises";
import { LEGACY_POINTER_HEAD, LFS_FETCH_WARN_BYTES, POINTER_HEAD } from "./lfs.mjs";
import { lfsPut, lfsTake } from "./handoff.mjs";
import { log } from "./inputs.mjs";

/**
 * The bounds on one request: patterns, a pattern's length, all patterns' length together (they reach git-lfs as one
 * argument, far below the kernel's argument limit), the request file's size.
 */
export const LFS_REQUEST = Object.freeze({ patterns: 32, length: 512, total: 4096, bytes: 16384, stars: 4 });

/** A request file's name: the helper's random id. */
const REQUEST_NAME = /^req-[0-9a-f]{16}$/;

/** The helper's file name in $PENDULUM_LFS. */
export const LFS_HELPER_NAME = "pendulum-lfs";

/**
 * Why `p` is not a pattern a request may carry, or "" when it is: a git-lfs path pattern (as in .lfsconfig) inside the
 * repository, so no comma (git-lfs's list separator), no control character, no leading `-` (an option) or `/`, no `..`
 * segment, at most LFS_REQUEST.length characters, and at most LFS_REQUEST.stars runs of `*`: git-lfs's matcher takes
 * exponential time on repeated wildcards (`*a` ten times then `b` against a long name ran past a minute, #1085).
 */
export function patternFault(p) {
  if (typeof p !== "string" || !p.trim()) return "an empty pattern";
  if (p.length > LFS_REQUEST.length) return `a pattern over ${LFS_REQUEST.length} characters`;
  // The format's own characters: git-lfs's list separator, a control character, a leading option dash or root slash.
  if (/^[-/]|[\x00-\x1f\x7f,]/.test(p)) return "a comma, a control character, or a leading - or /";
  if (p.split(/[\\/]/).includes("..")) return "a .. segment";
  if ((p.match(/\*+/g) || []).length > LFS_REQUEST.stars) return `more than ${LFS_REQUEST.stars} runs of *`;
  return "";
}

/**
 * A request file's text, as the helper writes it: `1 <16 hex id> <large|->`, then one pattern a line. {id, large,
 * patterns} or {id, refused} (`id` null when even that line is not one); never throws.
 */
export function parseLfsRequest(text, name = "") {
  const lines = String(text ?? "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const head = /^1 ([0-9a-f]{16}) (large|-)$/.exec(lines.shift() ?? "");
  const id = head && (!name || name === `req-${head[1]}`) ? head[1] : null;
  if (!id) return { id: null, refused: "not a request" };
  if (!lines.length) return { id, refused: "no pattern" };
  if (lines.length > LFS_REQUEST.patterns) return { id, refused: `more than ${LFS_REQUEST.patterns} patterns` };
  if (lines.join(",").length > LFS_REQUEST.total) return { id, refused: `patterns over ${LFS_REQUEST.total} characters together` };
  const bad = lines.map(patternFault).find(Boolean);
  if (bad) return { id, refused: `not a pattern inside the repository (${bad})` };
  return { id, large: head[2] === "large", patterns: [...new Set(lines)] };
}

/**
 * The helper, run by the agent as `sh "$PENDULUM_LFS/pendulum-lfs" [--large] <pattern>...`: one request file (a random
 * id, written whole then renamed: concurrent sub-agents each have their own), then one blocking wait for the answer,
 * with a progress line at most every 30 s; then `git lfs checkout` of the patterns, from the work tree's top, and the
 * files it wrote added to git's index again (git lfs checkout does not fail when its own index update does). Its wait is bounded: 90 s for the
 * first word, an hour in all. Exit 0 done, 2 not a request, 3 refused, 4 no answer. Where no stage listens
 * ($PENDULUM_LFS unset: an in-session run), it names the plain command; inside a stage ($PENDULUM_ISSUE set) whose
 * hand-off directory is gone, it says so.
 */
export const LFS_HELPER = `#!/bin/sh
# Pendulum: bring in Git LFS files this checkout's .lfsconfig leaves out (pointer files). No credential is needed here.
#   sh "$PENDULUM_LFS/pendulum-lfs" [--large] <pattern>...   patterns as in .lfsconfig, such as 'bench/images/**'
large=-
[ "$1" = "--large" ] && { large=large; shift; }
[ $# -gt 0 ] || { echo "usage: pendulum-lfs [--large] <pattern>..." >&2; exit 2; }
if [ -z "$PENDULUM_LFS" ] || [ ! -d "$PENDULUM_LFS" ]; then
  [ -n "$PENDULUM_ISSUE" ] && { echo "pendulum-lfs: this stage's hand-off directory (\$PENDULUM_LFS) is gone, so no request reaches Pendulum; the files stay pointers" >&2; exit 4; }
  echo "pendulum-lfs: no Pendulum stage listens here; run: git lfs pull -I '<pattern>' -X ''" >&2; exit 2
fi
for p in "$@"; do
  case "$p" in *,*|-*|/*|..|../*|*/..|*/../*) echo "pendulum-lfs: not a pattern inside the repository: $p" >&2; exit 2 ;; esac
done
id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \\n')
case "$id" in ????????????????) ;; *) echo "pendulum-lfs: could not make a request id" >&2; exit 2 ;; esac
tmp="$PENDULUM_LFS/.req-$id.tmp"
{ echo "1 $id $large"; for p in "$@"; do printf '%s\\n' "$p"; done; } > "$tmp" && mv "$tmp" "$PENDULUM_LFS/req-$id" || exit 2
answer="$PENDULUM_LFS/ans-$id"
waited=0; said=-30
while :; do
  line=$(head -n 1 "$answer" 2>/dev/null)
  case "$line" in
    done\\ *)
      set -- $line "$@"; files=$2; bytes=$3; shift 3
      rm -f "$answer"
      # One checkout at a time: two at once contend for git's index, and one's files would show as changed.
      lock="$PENDULUM_LFS/.checkout"; n=0
      while ! mkdir "$lock" 2>/dev/null; do [ $n -ge 120 ] && { lock=""; break; }; sleep 1; n=$((n + 1)); done
      [ -n "$lock" ] && trap 'rmdir "$lock" 2>/dev/null' EXIT
      # From the top of the work tree: the patterns are the repository's paths, as Pendulum matched them.
      cd "$(git rev-parse --show-toplevel)" || exit 1
      # The files the checkout writes: those the patterns match, by git-lfs's own matcher, that are still pointer files.
      todo=$(git lfs ls-files -n -I "$(IFS=,; printf '%s' "$*")" 2>/dev/null | while IFS= read -r f; do
        case "$(head -c 64 -- "$f" 2>/dev/null)" in "${POINTER_HEAD}"*|"${LEGACY_POINTER_HEAD}"*) printf '%s\\n' "$f" ;; esac
      done)
      said=$(git lfs checkout -- "$@" 2>&1) || { echo "pendulum-lfs: the files arrived but git lfs checkout failed: $(printf '%s' "$said" | tail -n 2)" >&2; exit 1; }
      # git lfs checkout exits 0 when its own index update fails, as it does while any other git in the checkout holds
      # .git/index.lock: the files' index entries keep the pointers' size and git status shows them modified (#1095).
      # They are added again here, where a failure shows: their bytes clean to the pointer the index holds, so only their
      # stat changes. Another git that holds the index is waited for: tried again each second, a minute at most.
      if [ -n "$todo" ]; then
        n=0
        until said=$(printf '%s\\n' "$todo" | git update-index --stdin 2>&1); do
          [ $n -lt 60 ] || { echo "pendulum-lfs: the files arrived but git's index could not be updated: $(printf '%s' "$said" | tail -n 1)" >&2; exit 1; }
          sleep 1; n=$((n + 1))
        done
      fi
      echo "pendulum-lfs: $files file(s), $((bytes / 1048576)) MB, checked out"; exit 0 ;;
    refused\\ *) rm -f "$answer"; echo "pendulum-lfs: \${line#refused }" >&2; exit 3 ;;
    progress\\ *)
      if [ $((waited - said)) -ge 30 ]; then
        got=$(echo "$line" | cut -d ' ' -f 2); all=$(echo "$line" | cut -d ' ' -f 3)
        echo "pendulum-lfs: downloading, $((got / 1048576)) of $((all / 1048576)) MB"; said=$waited
      fi ;;
    received) ;;
    *) [ "$waited" -ge 90 ] && { rm -f "$PENDULUM_LFS/req-$id"; echo "pendulum-lfs: Pendulum did not answer in 90 s; the files stay pointers" >&2; exit 4; } ;;
  esac
  [ "$waited" -ge 3600 ] && { echo "pendulum-lfs: no answer within an hour; the files stay pointers" >&2; exit 4; }
  sleep 1; waited=$((waited + 1))
done
`;

/** How often a request is looked for: by name from Pendulum's side where it can list the directory, else through the sandbox. */
export const LFS_LISTEN_MS = Object.freeze({ host: 1_000, sandbox: 10_000 });

/**
 * The stage's listener for the agent's Git LFS requests ($PENDULUM_LFS, `dir`): lays the helper, then looks for
 * requests until `stop()`. Where Pendulum's own process can list the directory (local mode: the agent's temp folder is
 * readable), it looks by name every second and reads through the sandbox only when a request is there; else (a runner,
 * where the agent's folder is closed to Pendulum's user) it reads through the sandbox every ten seconds. Requests are
 * answered one at a time, each by `fetch(patterns, {large, onProgress})` (outbox.mjs lfsOnRequest), its progress written
 * at most every five seconds. `onDone(record)` is told each request's record ({at, patterns, large, outcome, reason,
 * files, bytes, downloadBytes, ms}); `records()` gives them all (result.json lfsRequests).
 */
export async function lfsListener({ dir, env, fetch, onDone = null, io = { take: lfsTake, put: lfsPut }, listMs = LFS_LISTEN_MS }) {
  const records = [];
  // stop() ends a request in flight: its git-lfs runs and its download (outbox.mjs lfsOnRequest `signal`).
  const ending = new AbortController();
  const answer = (id, line) => io.put(dir, { [`ans-${id}`]: { text: `${line}\n` } }, env).catch((e) => log(`Git LFS request ${id}: answer not written (${String(e?.message || e).slice(0, 120)})`));
  await io.put(dir, { [LFS_HELPER_NAME]: { text: LFS_HELPER, mode: 0o755 } }, env);
  // Whether a request file is there, from Pendulum's side: the directory itself, never a link the agent put in its
  // place (that would answer for a directory of Pendulum's choosing), listed without blocking and only up to the first
  // request; null when Pendulum's user cannot list it (a runner: read through the sandbox instead).
  const hostSees = async () => {
    try {
      const at = await lstat(dir);
      if (!at.isDirectory()) return false;
      let seen = false;
      for await (const e of await opendir(dir)) {
        if (!e.isFile() || !REQUEST_NAME.test(e.name)) continue;
        seen = true;
        break;
      }
      const now = await lstat(dir);
      return seen && now.isDirectory() && now.ino === at.ino && now.dev === at.dev;
    } catch (e) {
      return e.code === "ENOENT" ? false : null;
    }
  };
  let host = (await hostSees()) !== null;
  let stopped = false;
  let timer = null;
  let busy = false;
  const serve = async (name, text) => {
    const req = parseLfsRequest(text, name);
    if (!req.id) return;
    if (req.refused) return void (await answer(req.id, `refused ${req.refused}`));
    // The answer file is written one line at a time, in order: a progress line never lands after the last answer.
    let said = answer(req.id, "received");
    const say = (line) => (said = said.then(() => answer(req.id, line)));
    const t0 = Date.now();
    let told = 0;
    let settled = false;
    const onProgress = ({ doneBytes, totalBytes }) => {
      if (settled || Date.now() - told < 5_000 || !(totalBytes > 0)) return;
      told = Date.now();
      say(`progress ${doneBytes} ${totalBytes}`);
    };
    // The error's own words (machine paths) stay in Pendulum's log; the agent and result.json get the plain fact.
    const got = await fetch(req.patterns, { large: req.large, onProgress, signal: ending.signal }).catch((e) => {
      log(`Git LFS request ${req.id}: ${String(e?.message || e).slice(0, 200)}`);
      return { outcome: "refused", reason: "the download failed", files: 0, bytes: 0, downloadBytes: 0 };
    });
    const record = { at: new Date(t0).toISOString(), patterns: req.patterns, large: req.large, outcome: got.outcome, reason: got.reason || "", files: got.files, bytes: got.bytes, downloadBytes: got.downloadBytes, ms: Date.now() - t0 };
    records.push(record);
    log(`Git LFS request ${req.patterns.join(" ")}: ${got.outcome}${got.reason ? ` (${got.reason})` : ""}; ${got.files} file(s), ${got.downloadBytes} bytes downloaded`);
    settled = true;
    await say(got.outcome === "done" ? `done ${got.files} ${got.bytes}` : `refused ${got.reason}`);
    try {
      onDone?.(record);
    } catch {
      // a card line never fails a request
    }
  };
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const seen = host ? await hostSees() : true;
      if (seen === null) host = false;
      if (seen) for (const [name, text] of Object.entries(await io.take(dir, env))) if (!stopped) await serve(name, text);
    } catch (e) {
      log(`Git LFS requests: ${String(e?.message || e).slice(0, 160)}`);
    } finally {
      busy = false;
      if (!stopped) schedule();
    }
  };
  const schedule = () => {
    timer = setTimeout(tick, host ? listMs.host : listMs.sandbox);
    timer.unref?.();
  };
  schedule();
  return {
    records: () => records.slice(),
    stop: () => {
      stopped = true;
      ending.abort();
      if (timer) clearTimeout(timer);
    },
    /** Look now (tests). */
    tick,
  };
}

/** The task card's note when the stage's checkout leaves Git LFS files out (`left`: {files, bytes}), else "". */
export function lfsCardNote(left) {
  if (!left?.files) return "";
  const mb = Math.max(1, Math.round(left.bytes / 1048576));
  return `\n\nThis repository's \`.lfsconfig\` leaves ${left.files} Git LFS file(s) (${mb} MB) out of your checkout: they are pointer files. When the task reads one, bring it in with Pendulum's helper, the supported way here, and let it finish: \`sh "$PENDULUM_LFS/pendulum-lfs" '<pattern>'\`, patterns as in \`.lfsconfig\` (such as \`bench/images/**\`); past ${Math.round(LFS_FETCH_WARN_BYTES / 1e6)} MB it asks for \`--large\`.`;
}

/**
 * A stage's Git LFS requests, opened once its hand-off is (`io`, handoff.mjs openHandoff) and its checkout's Git LFS is
 * set up: the listener on $PENDULUM_LFS, each request served by outbox.lfsOnRequest within the stage's end
 * (`deadlineAt`), and a line beside the stage's running step (`step`) on its progress card for each one done. Null when
 * the helper could not be laid (logged): the stage goes on, its card names no command.
 */
export async function openLfsRequests({ io, env, outbox, progress = null, deadlineAt = Infinity, step = "work" }) {
  try {
    return await lfsListener({
      dir: io.dirs.lfs,
      env,
      fetch: (patterns, opts) => outbox.lfsOnRequest(patterns, { ...opts, timeoutMs: Number.isFinite(deadlineAt) ? Math.max(1, deadlineAt - Date.now()) : undefined }),
      onDone: (r) => {
        if (r.outcome !== "done" || !progress) return;
        // Counts only: the agent's patterns never reach the GitHub comment this line is part of.
        progress(`Git LFS files fetched on request: ${r.files} file(s), ${r.downloadBytes} bytes downloaded`, { step, aside: true, pass: false, lfsAsked: r.files, lfsDone: r.downloadBytes, lfsTotal: r.downloadBytes })?.catch?.(() => {});
      },
    });
  } catch (e) {
    log(`Git LFS requests: the helper could not be laid (${String(e?.message || e).slice(0, 160)}); left-out files stay pointers`);
    return null;
  }
}
