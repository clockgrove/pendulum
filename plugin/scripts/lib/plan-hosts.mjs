// The hosts a plan says its work needs (#1500). The plan stage names each host beyond this machine that the work reaches
// (the install, a download, a test) on a `Needs-Host: <host>` line (the pendulum-objective-plan skill), as it names a
// repository on Needs-Repository (one-repo.mjs). One the stage's sandboxes do not allow (the workflow's
// `allowed_domains`, local mode's PENDULUM_LOCAL_DOMAINS, the Objective's `pendulum:host:` labels: backend.mjs hosts)
// is a Question at plan time, before any build: the harness is stopped at its plan (worker.mjs). Its answer is the label
// or the setting it names, never a comment: the resumed stage's sandboxes allow the host, so it asks nothing. Only the
// plan's lines are read, never the issue's words.
import { HOST_PREFIX, LABEL_MAX } from "./choice.mjs";
import { allowedBy, hostSetting } from "./logic.mjs";
import { isSandboxHost } from "./local.mjs";
import { keyedLines, unwrapWord } from "./one-repo.mjs";

/** The plan line that names a host the work needs (the pendulum-objective-plan skill), then why. */
export const HOST_KEY = "Needs-Host";

/**
 * One word as a host a sandbox can allow, or "" when it is none (a placeholder such as `none`): a URL's host name, else
 * the word before any path or port (`huggingface.co/models`, `example.com:8443`).
 */
function hostWord(word) {
  const value = unwrapWord(word).toLowerCase();
  let host = "";
  try {
    host = new URL(value).hostname;
  } catch {
    // Not a URL: the word is the host, with any path or port after it.
  }
  host ||= value.split(/[/:]/)[0];
  return isSandboxHost(host) ? host : "";
}

/** The hosts the plan's Needs-Host lines name, outside fenced code: {hosts, ignored}, `ignored` counting the lines that name none. */
export function plannedHosts(plan) {
  const hosts = [];
  let ignored = 0;
  for (const value of keyedLines(plan, HOST_KEY, { loose: true })) {
    const host = hostWord(String(value).trim().split(/\s+/)[0]);
    if (!host) ignored += 1;
    else if (!hosts.includes(host)) hosts.push(host);
  }
  return { hosts, ignored };
}

/**
 * The plan-time Question for the hosts the plan needs (plannedHosts) that `hosts`, the stage's sandbox allow list
 * (backend.mjs hosts), does not allow: {hosts, reason}, those hosts and Pendulum's own line, or {} (none, or the list
 * unknown). The line names each host, the `pendulum:host:` label that opens it to this Objective alone (one that fits
 * GitHub's label limit) and the setting that opens it to every Objective on `route` ("local" or "runner": logic.mjs
 * hostSetting).
 */
export function hostQuestion(plan, { hosts, route }) {
  if (!Array.isArray(hosts)) return {};
  const missing = plannedHosts(plan).hosts.filter((h) => !allowedBy(h, hosts));
  if (!missing.length) return {};
  const tick = (v) => `\`${v}\``;
  const them = missing.length === 1 ? "it" : "them";
  const labels = missing.map((h) => `${HOST_PREFIX}${h}`).filter((l) => l.length <= LABEL_MAX);
  const alone = labels.length ? `have a person who can push apply ${labels.map(tick).join(", ")} to this issue${labels.length < missing.length ? " (the rest are too long for a label)" : ""}, which opens ${labels.length === 1 ? "it" : "them"} to this Objective alone, or ` : "";
  return { hosts: missing, reason: `the plan needs ${missing.map(tick).join(", ")}, which this stage's sandboxes do not allow; ${alone}add ${them} to ${hostSetting(route)} to open ${them} to every Objective, then resume` };
}
