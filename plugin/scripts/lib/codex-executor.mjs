// Codex's executor for a local stage (#1524). Codex reads every file through a sandbox process of its own, one per
// operation, once its permission profile denies any read (0.177.3 and 0.179.0), and it discovers the repository's skills
// with about six operations each before the first turn: a stage's Codex waited there on hundreds of sandbox starts.
//
// - Codex runs its commands and its file tools (skills, AGENTS.md, view_image, apply_patch) in an executor when
//   CODEX_EXEC_SERVER_URL names one (`codex exec-server`). The harness process keeps the login and talks to the model.
// - Pendulum starts that executor inside the harness's outer sandbox, in a mount and process namespace that has none of
//   the paths the profile would deny (local.mjs codexExecutorMasks), so the profile denies no read and Codex reads
//   directly. The login is absent there, not refused: a link a stage planted to it leads nowhere.
// - The executor has its own empty CODEX_HOME (the developer's config and MCP servers stay out, as --ignore-user-config
//   keeps them out of the harness) and none of the variables Codex keeps from its commands.
// - Its commands still run in Codex's own sandbox under the profile's write and network rules, in a network namespace of
//   their own, which has no route to the executor's port.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

/**
 * The launch wrapper: `bash -p -c CODEX_EXECUTOR_LAUNCH bash <bwrap> <codex> <home> <hosts> <empty>`, then five lists,
 * each led by its length (`drives`, `keep`, `homes`, `paths`, `names`), then the command. It starts the executor and
 * then the command with CODEX_EXEC_SERVER_URL set to the address the executor printed once it listened: the wait is on
 * that line, and an executor that exits without one ends the launch (exit 70) with its last words.
 *
 * - `home`: the executor's CODEX_HOME, which only it writes. `hosts`: its /etc/hosts (codexExecutorHosts).
 * - `drives`: each Windows drive mounted on this machine (windowsDrives), empty there but for `keep`, the stage's own
 *   directories on one. No profile names a drive, and a Windows login on it (C:\\Users\\<name>\\.codex) is one more.
 * - `homes`: each Codex home shown without its login: a fresh directory there with every entry bound back read-only but
 *   `auth.json*` and `sessions`. Nothing made in the real one later appears, so a login Codex rewrites stays out.
 * - `paths`: each hidden where it is there: a directory empty and closed, a file as `empty` (a closed, empty file); a
 *   link by where it leads.
 * - `names`: variables the executor starts without.
 * - Its own PID namespace and /proc: no process outside it, the harness included, is there to read.
 */
export const CODEX_EXECUTOR_LAUNCH = `b="$1"; c="$2"; h="$3"; t="$4"; e="$5"; shift 5
m=()
n="$1"; shift
for ((; n > 0; n--)); do m+=(--tmpfs "$1"); shift; done
n="$1"; shift
for ((; n > 0; n--)); do [ -e "$1" ] && m+=(--bind "$1" "$1"); shift; done
n="$1"; shift
for ((; n > 0; n--)); do
  o="$1"; shift
  [ -d "$o" ] || continue
  m+=(--tmpfs "$o")
  for f in "$o"/* "$o"/.[!.]* "$o"/..?*; do
    case "\${f##*/}" in auth.json*|sessions) continue ;; esac
    if [ -L "$f" ]; then m+=(--symlink "$(readlink "$f")" "$f"); elif [ -e "$f" ]; then m+=(--ro-bind "$f" "$f"); fi
  done
done
n="$1"; shift
for ((; n > 0; n--)); do
  p="$1"; shift
  if [ -L "$p" ]; then p="$(readlink -f "$p")"; fi
  if [ -d "$p" ]; then m+=(--perms 000 --tmpfs "$p"); elif [ -e "$p" ]; then m+=(--ro-bind "$e" "$p"); fi
done
n="$1"; shift
for ((; n > 0; n--)); do m+=(--unsetenv "$1"); shift; done
[ -L /etc/hosts ] || m+=(--ro-bind "$t" /etc/hosts)
coproc X { exec "$b" --die-with-parent --unshare-pid --dev-bind / / --proc /proc "\${m[@]}" --setenv CODEX_HOME "$h" -- "$c" exec-server --listen ws://127.0.0.1:0 2>>"$h/executor.log"; }
u=""
read -r u <&"\${X[0]}"
case "$u" in
  ws://127.0.0.1:*) ;;
  *) echo "pendulum: Codex's executor did not start: $(tail -n 1 "$h/executor.log" 2>/dev/null)" >&2; exit 70 ;;
esac
export CODEX_EXEC_SERVER_URL="$u"
exec "$@"
`;

/**
 * `cmd args` behind the executor, as [cmd, args]. `executor`: { bwrap, codex, home, hosts, empty, drives, keep }
 * (absolute paths; `codex` the CLI as the stage starts it; of `keep`, what the stage reads or writes, those on a drive
 * stay). `masks`: codexExecutorMasks' answer. `drop`: the variable names Codex keeps from its commands.
 */
export function codexExecutorLaunch({ bwrap, codex, home, hosts, empty, drives = [], keep = [] }, { homes, paths }, drop, cmd, args) {
  const lists = [drives, keep.filter((k) => drives.some((d) => k === d || k.startsWith(`${d}/`))), homes, paths, drop];
  return ["/bin/bash", ["-p", "-c", CODEX_EXECUTOR_LAUNCH, "bash", bwrap, codex, home, hosts, empty, ...lists.flatMap((l) => [String(l.length), ...l]), cmd, ...args]];
}

/**
 * The executor's /etc/hosts: this machine's, and its own name on loopback in lower case. Codex's executor looks its
 * host name up in lower case before the first turn; where the hosts file spells it otherwise the lookup goes to DNS,
 * which the stage's sandbox has no route to, and the first turn waited on its two timeouts (5 s, measured).
 */
export function codexExecutorHosts({ read = () => readFileSync("/etc/hosts", "utf8"), name = hostname() } = {}) {
  let own = "127.0.0.1 localhost\n";
  try {
    own = read();
  } catch {
    // unreadable: loopback's own line
  }
  return `${own.trimEnd()}\n127.0.0.1 ${name.toLowerCase()}\n`;
}

/**
 * Where this machine mounts Windows drives (WSL: /mnt/c and its like), from the mount table: drvfs, or 9p serving it. A
 * path there is written as the table escapes it (octal). None off WSL, or with the table unread.
 */
export function windowsDrives({ read = () => readFileSync("/proc/mounts", "utf8") } = {}) {
  let table = "";
  try {
    table = read();
  } catch {
    return [];
  }
  const out = [];
  for (const line of table.split("\n")) {
    const [, at, type, opts = ""] = line.split(" ");
    if (type === "drvfs" || (type === "9p" && opts.split(/[,;]/).some((o) => o === "aname=drvfs"))) out.push(at.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
  }
  return [...new Set(out)];
}
