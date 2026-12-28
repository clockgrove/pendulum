// ESLint over plugin/, bench/ and tools/: no style and no formatting. A rule catches code that throws or misbehaves at
// run time while unit tests stay green (they stub what they call), or, where its comment says so, code nobody uses or can
// review. Run it with `npm run lint --prefix tools/deps`; the Quality workflow runs the same.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import globals from "globals";

// A local that hides an import: `import { startedAt }` and, inside a function, `const startedAt = Date.now()`, so a
// later `startedAt()` throws "is not a function". Core no-shadow has no option to limit it to imports, and on its own it
// flags every closure that reuses a module-level name.
const noShadowedImport = {
  meta: { type: "problem", messages: { hidden: "'{{name}}' hides the import on line {{line}}; rename the local." } },
  create(context) {
    return {
      "Program:exit"(node) {
        const scope = context.sourceCode.getScope(node);
        const module = scope.childScopes.find((s) => s.type === "module") ?? scope;
        const imports = new Map(module.variables.filter((v) => v.defs.some((d) => d.type === "ImportBinding")).map((v) => [v.name, v.defs[0].name.loc.start.line]));
        if (!imports.size) return;
        const visit = (s) => {
          for (const v of s.variables) if (imports.has(v.name) && v.defs.length) context.report({ node: v.defs[0].name, messageId: "hidden", data: { name: v.name, line: imports.get(v.name) } });
          s.childScopes.forEach(visit);
        };
        module.childScopes.forEach(visit);
      },
    };
  },
};

// A local that hides an outer collection and is then written to as if it were the collection: `const closed = []` and,
// inside a loop, `const closed = find(...)`, so a later `closed.push(n)` throws "is not a function".
const collection = (d) => d?.node?.type === "VariableDeclarator" && (d.node.init?.type === "ArrayExpression" || (d.node.init?.type === "NewExpression" && ["Map", "Set"].includes(d.node.init.callee.name)));
const noHiddenCollection = {
  meta: { type: "problem", messages: { hidden: "'{{name}}' here is the local on line {{line}}, not the collection it hides; rename the local." } },
  create(context) {
    return {
      "Program:exit"(node) {
        const visit = (s, outer) => {
          const here = new Map(outer);
          for (const v of s.variables) {
            const own = v.defs.some(collection);
            if (!own && outer.get(v.name) && v.defs.some((d) => d.type === "Variable" && d.node.init)) {
              for (const { identifier: id } of v.references) {
                const m = id.parent;
                if (m.type === "MemberExpression" && m.object === id && ["push", "add", "set"].includes(m.property.name) && m.parent.type === "CallExpression" && m.parent.callee === m) context.report({ node: id, messageId: "hidden", data: { name: v.name, line: v.defs[0].name.loc.start.line } });
              }
            }
            here.set(v.name, own);
          }
          s.childScopes.forEach((c) => visit(c, here));
        };
        visit(context.sourceCode.getScope(node), new Map());
      },
    };
  },
};

// A test file whose first import is not plugin/test/temp.mjs: the modules it imports first run before the fake home and
// the test's own temp folder are set, so their top-level code sees the developer's real home, logins and temp folder.
const tempFirst = resolve(import.meta.dirname, "../../plugin/test/temp.mjs");
const tempImportFirst = {
  meta: { type: "problem", messages: { first: "Import plugin/test/temp.mjs first, before any other module." } },
  create(context) {
    return {
      Program(node) {
        const first = node.body.find((s) => s.type === "ImportDeclaration");
        if (first && resolve(dirname(context.filename), first.source.value) === tempFirst) return;
        context.report({ node: first ?? node, messageId: "first" });
      },
    };
  },
};

// The string pieces of an expression (literals, template parts), in source order: what a path built by join() names.
const piecesOf = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (node.type === "Literal" && typeof node.value === "string") out.push(node.value);
  else if (node.type === "TemplateElement") out.push(node.value.cooked ?? "");
  for (const [k, v] of Object.entries(node)) if (k !== "parent" && v && typeof v === "object") (Array.isArray(v) ? v : [v]).forEach((c) => piecesOf(c, out));
  return out;
};

// A test that reads one of Pendulum's own scripts as text, to match its source: it passes on a comment and breaks on a
// rename, and proves nothing the code does. A test calls the code instead. `baseline`: the reads each file held when the
// rule came in, by path; a file over its count fails, so the count only goes down.
const noSourceText = {
  meta: { type: "problem", schema: [{ type: "object", properties: { baseline: { type: "object" } } }], messages: { source: "This test reads Pendulum's source as text ({{path}}); call the code instead.{{over}}" } },
  create(context) {
    const baseline = context.options[0]?.baseline ?? {};
    const file = context.filename.split(/[\\/]/).slice(-3).join("/");
    const allowed = Object.entries(baseline).find(([k]) => file.endsWith(k))?.[1] ?? 0;
    const hits = [];
    return {
      CallExpression(node) {
        const name = node.callee.type === "MemberExpression" ? node.callee.property.name : node.callee.name;
        if (name !== "readFileSync" && name !== "readFile") return;
        const pieces = piecesOf(node.arguments[0]);
        const path = pieces.join("/");
        // A directory named by a constant (join(SCRIPTS, "local.mjs")) counts as its name says.
        const named = JSON.stringify(node.arguments[0] ?? null, (k, v) => (k === "parent" ? undefined : v)).match(/"name":"(\w*(?:SCRIPTS|ROOT|PLUGIN|BENCH|LIB)\w*)"/i);
        if (/\.(mjs|js)$/.test(pieces.at(-1) ?? "") && (/(^|\/)(scripts|bench|lib|bin)(\/|$)/.test(path) || named)) hits.push({ node, path: named ? `${named[1]}/${path}` : path });
      },
      "Program:exit"() {
        if (hits.length <= allowed) return;
        for (const { node, path } of hits) context.report({ node, messageId: "source", data: { path, over: allowed ? ` This file may hold ${allowed} such read${allowed === 1 ? "" : "s"} (its baseline), and holds ${hits.length}.` : "" } });
      },
    };
  },
};

// A real wait in a test's own process (`await new Promise((r) => setTimeout(r, 20))`): its outcome rides on the box's
// speed, and it is slow by design. Mock the clock (t.mock.timers) or wait on the event itself. `baseline`: the waits each
// file held when the rule came in, by path; a file over its count fails, so the count only goes down.
const noRealWait = {
  meta: { type: "problem", schema: [{ type: "object", properties: { baseline: { type: "object" } } }], messages: { wait: "A real wait in a test; mock the clock (t.mock.timers) or wait on the event.{{over}}" } },
  create(context) {
    const baseline = context.options[0]?.baseline ?? {};
    const file = context.filename.split(/[\\/]/).slice(-3).join("/");
    const allowed = Object.entries(baseline).find(([k]) => file.endsWith(k))?.[1] ?? 0;
    const hits = [];
    return {
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "setTimeout") return;
        const [cb] = node.arguments;
        if (cb?.type !== "Identifier") return;
        // The callback is the resolve of the Promise this call sits in: a sleep, not a deadline guard.
        for (let p = node.parent; p; p = p.parent) {
          if ((p.type === "ArrowFunctionExpression" || p.type === "FunctionExpression") && p.params[0]?.type === "Identifier" && p.params[0].name === cb.name && p.parent?.type === "NewExpression" && p.parent.callee.name === "Promise") {
            hits.push(node);
            return;
          }
        }
      },
      "Program:exit"() {
        if (hits.length <= allowed) return;
        for (const node of hits) context.report({ node, messageId: "wait", data: { over: allowed ? ` This file may hold ${allowed} (its baseline), and holds ${hits.length}.` : "" } });
      },
    };
  },
};

// A child process a test starts with an env of its own and no HOME: the child's tools fall back to the account's real
// home (getpwuid), past the fake one temp.mjs set, and read the developer's real logins and settings.
const CHILD_CALLS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
const childEnvHome = {
  meta: { type: "problem", messages: { home: "This child gets an env of its own with no HOME; add HOME: process.env.HOME (the test's fake home)." } },
  create(context) {
    return {
      CallExpression(node) {
        const name = node.callee.type === "MemberExpression" ? node.callee.property.name : node.callee.name;
        if (!CHILD_CALLS.has(name)) return;
        const opts = node.arguments.find((a) => a.type === "ObjectExpression" && a.properties.some((p) => p.type === "Property" && p.key.name === "env"));
        const env = opts?.properties.find((p) => p.type === "Property" && p.key.name === "env")?.value;
        if (env?.type !== "ObjectExpression") return;
        if (env.properties.some((p) => p.type === "SpreadElement" || (p.type === "Property" && (p.key.name === "HOME" || p.key.value === "HOME")))) return;
        context.report({ node: env, messageId: "home" });
      },
    };
  },
};

// The real waits each test file held when no-real-wait came in: the count only goes down.
const REAL_WAIT_BASELINE = {
  "plugin/test/cancel.test.mjs": 1,
  "plugin/test/claude-sandbox.test.mjs": 1,
  "plugin/test/draft.test.mjs": 1,
  "plugin/test/exit.test.mjs": 1,
  "plugin/test/finding-check.test.mjs": 1,
  "plugin/test/gateway-relay.test.mjs": 2,
  "plugin/test/hold-probe.test.mjs": 1,
  "plugin/test/launch.test.mjs": 1,
  "plugin/test/lifecycle.test.mjs": 1,
  "plugin/test/progress-card.test.mjs": 3,
  "plugin/test/stage-spend.test.mjs": 4,
  "plugin/test/stop.test.mjs": 1,
};

// The reads of Pendulum's source as text each test file held when no-source-text came in: the count only goes down.
const SOURCE_TEXT_BASELINE = {
  "plugin/test/choice.test.mjs": 1,
  "plugin/test/cross-os.test.mjs": 1,
  "plugin/test/delivered-pr.test.mjs": 1,
  "plugin/test/edit-check.test.mjs": 4,
  "plugin/test/finding-check.test.mjs": 1,
  "plugin/test/foundation.test.mjs": 2,
  "plugin/test/handoff.test.mjs": 1,
  "plugin/test/handover-dir.test.mjs": 3,
  "plugin/test/handover.test.mjs": 1,
  "plugin/test/local-exact.test.mjs": 1,
  "plugin/test/lock.test.mjs": 1,
  "plugin/test/member-trust.test.mjs": 1,
  "plugin/test/merge-conflict.test.mjs": 1,
  "plugin/test/objective-trust.test.mjs": 1,
  "plugin/test/progress-card.test.mjs": 1,
  "plugin/test/question-answer.test.mjs": 1,
  "plugin/test/relaunch.test.mjs": 2,
  "plugin/test/report.test.mjs": 3,
  "plugin/test/review-new-commits.test.mjs": 2,
  "plugin/test/route-accounts.test.mjs": 2,
  "plugin/test/route-holds.test.mjs": 1,
  "plugin/test/serve-hold.test.mjs": 1,
  "plugin/test/serve-pickup.test.mjs": 1,
  "plugin/test/sibling-files.test.mjs": 2,
  "plugin/test/stuck-checks.test.mjs": 1,
  "plugin/test/third-party-review.test.mjs": 2,
  "plugin/test/token-refresh.test.mjs": 1,
  "plugin/test/triage.test.mjs": 1,
  "plugin/test/wake.test.mjs": 1,
};

// A decision on an error's prose (`e.message.includes("rate limit")`, `/timeout/.test(err.message)`): the wording is a
// library's or a server's, and changes under us. Decide on the code, the status or the structure the error carries.
const MATCHERS = new Set(["includes", "match", "matchAll", "startsWith", "endsWith", "search", "test"]);
const isMessage = (n) => {
  while (n && (n.type === "ChainExpression" || (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "String"))) n = n.type === "ChainExpression" ? n.expression : n.arguments[0];
  return n?.type === "MemberExpression" && !n.computed && n.property.name === "message" && n.object.type !== "ThisExpression";
};
const noMessageDecision = {
  meta: { type: "problem", messages: { prose: "A decision on an error's message text; decide on its code, status or structure." } },
  create(context) {
    return {
      CallExpression(node) {
        const c = node.callee.type === "ChainExpression" ? node.callee.expression : node.callee;
        if (c.type !== "MemberExpression" || !MATCHERS.has(c.property.name)) return;
        if (isMessage(c.object) || (c.property.name === "test" && node.arguments.some(isMessage))) context.report({ node, messageId: "prose" });
      },
      BinaryExpression(node) {
        if (!["===", "!==", "==", "!="].includes(node.operator)) return;
        const lit = (n) => n.type === "Literal" && typeof n.value === "string";
        if ((isMessage(node.left) && lit(node.right)) || (isMessage(node.right) && lit(node.left))) context.report({ node, messageId: "prose" });
      },
    };
  },
};

// Hard-coded text matching: a regex or a string literal that decides on text (`/rate limit/.test(body)`,
// `line.startsWith("Error:")`, `assert.match(out, /merged/)`). Text is prose someone can reword; decide on structure, and
// in a test assert on the value the decision returns. Parsing a format (git's porcelain, a URL) is sometimes the only way
// in, so the rules are ratchets: text-match-baseline.json holds each file's count when they came in, a file over its
// count fails, and a new match lands only with its baseline raised in the same diff, where review sees it. A rule's
// `baseline` option stands in for the file's: `{ baseline: {} }` reports every match, which is how the counts are taken.
const REPO = resolve(dirname(new URL(import.meta.url).pathname), "../..");
const TEXT_MATCH_BASELINE = JSON.parse(readFileSync(new URL("./text-match-baseline.json", import.meta.url), "utf8"));
const ratchet = (context, key, messageId) => {
  const allowed = (context.options[0]?.baseline ?? TEXT_MATCH_BASELINE[key])[relative(REPO, context.filename)] ?? 0;
  const hits = [];
  return {
    hits,
    "Program:exit"() {
      if (hits.length <= allowed) return;
      const over = allowed ? ` This file may hold ${allowed} (tools/deps/text-match-baseline.json) and holds ${hits.length}.` : "";
      for (const node of hits) context.report({ node, messageId, data: { over } });
    },
  };
};
// A read of GitHub for each item of a list, one waited for after another (`for (const i of issues) { await getIssue(...) }`):
// a hundred items cost a hundred round trips while nothing else moves (#1776, #1794). Leave out the items that did not
// change, ask for the rest in one listing or query, and make what is left through pooled(). A loop whose next read
// depends on the last one's answer, or that stops at the first hit, says so in the baseline's diff: the counts are what
// each file held when the rule came in, and only go down.
// Everything github.mjs exports is a read, but for its writes and what only computes: a read added there is covered.
const NOT_READS = new Set(
  `addLabels removeLabel ensureLabel fileIssue openRecordIssue upsertComment createPr updatePr postReply setDraft markReady
  requestReviewers postReview resolveThread resolvePendulumThreads updatePrBranch prComment dequeuePr moveCard setCardStatus
  createProject ensureRuleset repoOf withRetry onQuiet onCommentPosted commentEditRoute landedComment againFor githubLimit
  rateLimitOf spentMark askedWaitMs transientError restSpent tokenLacks permissionRefused lacksPermission noteIssueRead
  noteCommentWrite headInRepo ownHeadPrs projectTitle`.split(/\s+/),
);
const READ_PER_ITEM_BASELINE = {
  "plugin/scripts/dispatch.mjs": 23,
  "plugin/scripts/doctor.mjs": 3,
  "plugin/scripts/lib/app-manifest.mjs": 1,
  "plugin/scripts/lib/base-wait.mjs": 1,
  "plugin/scripts/lib/decision-spend.mjs": 1,
  "plugin/scripts/lib/handoff.mjs": 3,
  "plugin/scripts/lib/red-fix.mjs": 3,
  "plugin/scripts/lib/red-hold.mjs": 2,
  "plugin/scripts/lib/reds.mjs": 2,
  "plugin/scripts/lib/session.mjs": 5,
  "plugin/scripts/local.mjs": 3,
  "plugin/scripts/review.mjs": 1,
  "plugin/scripts/setup.mjs": 3,
};
const noReadPerItem = {
  meta: { type: "problem", schema: [{ type: "object", properties: { baseline: { type: "object" } } }], messages: { each: "One read of GitHub after another, for each item: leave out what did not change, batch the rest, or read it through pooled().{{over}}" } },
  create(context) {
    const allowed = (context.options[0]?.baseline ?? {})[relative(REPO, context.filename)] ?? 0;
    const github = new Set();
    const hits = [];
    const text = (a) => (a.type === "TemplateLiteral" ? a.quasis[0].value.cooked : a.type === "Literal" ? String(a.value) : "");
    const writes = (call) => call.arguments.some((a) => (a.type === "ObjectExpression" && a.properties.some((p) => p.type === "Property" && p.key.name === "method")) || /^\s*mutation\b/.test(text(a)));
    const reads = (c) => (c.type === "Identifier" ? github.has(c.name) : c.type === "MemberExpression" && c.object.type === "ThisExpression" && c.property.name === "readLease");
    // A reader handed to drive() runs as part of the loop's own step.
    const driven = (f) => f.parent.type === "CallExpression" && f.parent.callee.name === "drive" && f.parent.arguments.includes(f);
    return {
      ImportDeclaration(node) {
        if (basename(node.source.value) === "github.mjs") for (const s of node.specifiers) if (s.imported && !NOT_READS.has(s.imported.name)) github.add(s.local.name);
      },
      CallExpression(node) {
        if (!reads(node.callee) || writes(node)) return;
        let awaited = false;
        for (let n = node, p = node.parent; p; n = p, p = p.parent) {
          if (p.type === "AwaitExpression") awaited = true;
          if (/Function/.test(p.type) && !driven(p)) return;
          if (p.type === "ForOfStatement" && p.body === n) return void (awaited && hits.push(node));
        }
      },
      "Program:exit"() {
        if (hits.length <= allowed) return;
        for (const node of hits) context.report({ node, messageId: "each", data: { over: allowed ? ` This file may hold ${allowed} (its baseline), and holds ${hits.length}.` : "" } });
      },
    };
  },
};

// A function longer than a reviewer can hold: its branches and what it sets far above are read apart, so a wrong one passes
// review, and a test can only drive the whole. Counted are a function's own lines: no blank line, no comment-only line and
// no line only of a function nested in it, so a comment costs nothing, a table of small functions or a describe() is not
// long, and what is split out is measured apart. 60 is where the code's own tail begins: when the rule came in, half of
// the functions had one own line, 95% at most 18, 99% under 50, and one in 140 of the product's was over 60. Tests count
// as any code does: a test() is measured apart from its describe().
// function-size-baseline.json holds, by file and by name, the size of each function over the limit when the rule came in
// (a list, longest first, where several share a name): it may shrink and never grows. A record larger than its function,
// or of one now gone or within the limit, fails as well, so what was gained is kept; no other change touches the file.
const FUNCTION_LINES = 60;
const FUNCTION_SIZE_BASELINE = JSON.parse(readFileSync(new URL("./function-size-baseline.json", import.meta.url), "utf8"));
// What a function is called where it is made: its own name, or the variable, key or call it is handed to.
const calledAs = (f, source) => {
  const p = f.parent;
  if (f.id) return f.id.name;
  if (p.type === "VariableDeclarator") return source.getText(p.id);
  if (["Property", "MethodDefinition", "PropertyDefinition"].includes(p.type)) return source.getText(p.key);
  if (p.type === "AssignmentExpression") return source.getText(p.left);
  const called = (p.type === "CallExpression" || p.type === "NewExpression") && p.callee !== f && (p.callee.property ?? p.callee);
  if (called?.type === "Identifier") return `${called.name}()`;
  return "(anonymous)";
};
// Its name in the baseline: every class and function it sits in, outermost first (`Local > serve`), never its place.
const pathOf = (f, source) => {
  const names = [];
  for (let n = f; n; n = n.parent) if (/Function/.test(n.type)) names.unshift(calledAs(n, source));
    else if (n.type === "ClassDeclaration" && n.id) names.unshift(n.id.name);
  return names.join(" > ");
};
const maxOwnLines = {
  meta: {
    type: "suggestion",
    schema: [{ type: "object", properties: { limit: { type: "integer" }, baseline: { type: "object" } } }],
    messages: {
      long: "{{name}} has {{size}} lines of its own, over the {{limit}} a function may have: too long to review or test one decision at a time. Move a part that decides or does one thing into a function of its own; comments, blank lines and nested functions do not count.",
      grew: "{{name}} has {{size}} lines of its own and may hold {{held}} (tools/deps/function-size-baseline.json): it was over the limit of {{limit}} already, so it may only shrink. Put what you add in a function of its own.",
      shrank: "{{name}} is down to {{size}} lines of its own from {{held}}: lower its record in tools/deps/function-size-baseline.json, so it cannot grow back.",
      gone: "tools/deps/function-size-baseline.json records {{name}} at {{held}} lines, and {{file}} has no such function over {{limit}} lines: delete the record (or, when the function was renamed, rename it).",
      goneFile: "tools/deps/function-size-baseline.json records functions of {{file}}, which does not exist: delete its records (or, when the file was renamed, rename it).",
    },
  },
  create(context) {
    const limit = context.options[0]?.limit ?? FUNCTION_LINES;
    const baseline = context.options[0]?.baseline ?? FUNCTION_SIZE_BASELINE;
    const file = relative(REPO, context.filename);
    const source = context.sourceCode;
    const functions = [];
    return {
      ":function"(node) {
        functions.push(node);
      },
      "Program:exit"(program) {
        // Each token is of the innermost function around it; a function's own lines are the ones its tokens are on.
        const own = new Map(functions.map((f) => [f, new Set()]));
        const ahead = functions.toSorted((a, b) => b.range[0] - a.range[0] || a.range[1] - b.range[1]);
        const around = [];
        for (const t of source.ast.tokens) {
          while (around.length && around.at(-1).range[1] <= t.range[0]) around.pop();
          while (ahead.length && ahead.at(-1).range[0] <= t.range[0]) around.push(ahead.pop());
          if (around.length) for (let l = t.loc.start.line; l <= t.loc.end.line; l += 1) if (source.lines[l - 1].trim()) own.get(around.at(-1)).add(l);
        }
        const over = new Map();
        for (const [node, lines] of own) {
          if (lines.size <= limit) continue;
          const name = pathOf(node, source);
          over.set(name, [...(over.get(name) ?? []), { node, size: lines.size }]);
        }
        const records = baseline[file] ?? {};
        for (const name of new Set([...over.keys(), ...Object.keys(records)])) {
          const now = (over.get(name) ?? []).sort((a, b) => b.size - a.size);
          const held = [records[name] ?? []].flat();
          now.forEach(({ node, size }, i) => {
            if (size === held[i]) return;
            const messageId = held[i] === undefined ? "long" : size > held[i] ? "grew" : "shrank";
            context.report({ loc: source.getFirstToken(node).loc, messageId, data: { name, size, limit, held: held[i] } });
          });
          for (const h of held.slice(now.length)) context.report({ node: program, messageId: "gone", data: { name, held: h, file, limit } });
        }
        // A file no longer there is never linted: this one answers for it.
        if (context.filename === import.meta.filename) for (const f of Object.keys(baseline)) if (!existsSync(resolve(REPO, f))) context.report({ node: program, messageId: "goneFile", data: { file: f } });
      },
    };
  },
};

const isRegex = (context, n) => {
  if (!n) return false;
  if (n.type === "Literal" && n.regex) return true;
  if (n.type === "NewExpression" && n.callee.name === "RegExp") return true;
  if (n.type !== "Identifier") return false;
  let scope = context.sourceCode.getScope(n);
  for (; scope; scope = scope.upper) {
    const v = scope.set.get(n.name);
    if (!v) continue;
    const init = v.defs[0]?.node?.init;
    return v.defs[0]?.node?.parent?.kind === "const" && !!init && ((init.type === "Literal" && !!init.regex) || (init.type === "NewExpression" && init.callee.name === "RegExp"));
  }
  return false;
};
const isText = (n) => n?.type === "Literal" && typeof n.value === "string";
// A literal with no letter in it (`"\n"`, `"/"`, `"--"`, `""`) is a separator or an emptiness check, not wording; the
// membership, equality and switch checks below pass it.
const isWording = (n) => isText(n) && /\p{L}/u.test(n.value);
const unwrap = (n) => {
  while (n?.type === "ChainExpression" || n?.type === "AwaitExpression") n = n.expression;
  return n;
};
const methodOf = (n) => {
  n = unwrap(n);
  const c = n?.type === "CallExpression" && unwrap(n.callee);
  return c?.type === "MemberExpression" && !c.computed ? { name: c.property.name, object: c.object } : null;
};
// What a name holds, read one step: a const's (or for...of's) initialiser, or, for a callback's first parameter, the
// list the callback walks (`lines.some((l) => ...)`): kind "init" or "each", else null. `seen` holds the steps already
// taken, so names that hold each other end the walk.
const bindingOf = (context, n, seen) => {
  let scope = context.sourceCode.getScope(n);
  for (; scope; scope = scope.upper) {
    const def = scope.set.get(n.name)?.defs[0];
    if (!def) continue;
    if (seen.has(def.name)) return null;
    seen.add(def.name);
    const d = def.node;
    if (def.type === "Variable" && d.id === def.name) {
      if (d.parent.parent?.type === "ForOfStatement" && d.parent.parent.left === d.parent) return { kind: "each", of: d.parent.parent.right };
      if (d.parent.kind === "const" && d.init) return { kind: "init", of: d.init };
    }
    if (def.type === "Parameter" && d.params[0] === def.name && d.parent?.type === "CallExpression" && d.parent.arguments[0] === d) {
      const m = methodOf(d.parent);
      if (m && LIST_WALKS.has(m.name)) return { kind: "each", of: m.object };
    }
    return null;
  }
  return null;
};
// A receiver that is an array by its construction: a literal, `new Array/Set/Map`, process.argv, what split, map,
// Object.keys, Array.from and the like return, a slice or concat of one, or a const holding one. Anything else may be a
// string.
const ARRAY_MAKERS = new Set(["split", "map", "filter", "flatMap", "flat", "keys", "values", "entries", "sort", "toSorted", "toReversed", "reverse", "splice"]);
const isArray = (context, n, seen = new Set()) => {
  n = unwrap(n);
  if (!n) return false;
  if (n.type === "ArrayExpression") return true;
  if (n.type === "NewExpression") return ["Array", "Set", "Map"].includes(n.callee.name);
  if (n.type === "MemberExpression" && !n.computed && n.property.name === "argv" && n.object.name === "process") return true;
  if (n.type === "Identifier") {
    const b = bindingOf(context, n, seen);
    return b?.kind === "init" && isArray(context, b.of, seen);
  }
  const m = methodOf(n);
  if (!m) return false;
  if (ARRAY_MAKERS.has(m.name) || ((m.name === "from" || m.name === "of") && m.object.name === "Array")) return true;
  return (m.name === "slice" || m.name === "concat") && isArray(context, m.object, seen);
};
// Text read from outside: a process's output, a body, a model's or a person's words (OUTSIDE_TEXT), the same trimmed
// or cased, or one line of it (`out.stdout.split("\n")[0]`, `for (const line of res.body.split("\n"))`).
const OUTSIDE_TEXT = new Set(["stdout", "stderr", "body", "text", "message", "finalText"]);
const TEXT_KEEPS = new Set(["trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "slice", "substring", "replace", "replaceAll", "normalize", "toString"]);
const LINE_PICKS = new Set(["at", "pop", "shift", "find", "findLast"]);
const LIST_WALKS = new Set(["some", "every", "find", "findLast", "findIndex", "findLastIndex", "filter", "map", "forEach", "flatMap"]);
const isOutsideText = (context, n, seen = new Set()) => {
  n = unwrap(n);
  if (!n) return false;
  if (n.type === "MemberExpression") return n.computed ? isOutsideLines(context, n.object, seen) : OUTSIDE_TEXT.has(n.property.name);
  if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "String") return isOutsideText(context, n.arguments[0], seen);
  if (n.type === "Identifier") {
    const b = bindingOf(context, n, seen);
    return b?.kind === "init" ? isOutsideText(context, b.of, seen) : b?.kind === "each" && isOutsideLines(context, b.of, seen);
  }
  const m = methodOf(n);
  if (!m) return false;
  if (TEXT_KEEPS.has(m.name)) return isOutsideText(context, m.object, seen);
  return LINE_PICKS.has(m.name) && isOutsideLines(context, m.object, seen);
};
const isOutsideLines = (context, n, seen) => {
  n = unwrap(n);
  if (n?.type === "Identifier") {
    const b = bindingOf(context, n, seen);
    return b?.kind === "init" && isOutsideLines(context, b.of, seen);
  }
  const m = methodOf(n);
  if (!m) return false;
  if (m.name === "split") return isOutsideText(context, m.object, seen);
  return ["filter", "map", "slice", "reverse", "toReversed"].includes(m.name) && isOutsideLines(context, m.object, seen);
};
const noTextMatch = {
  meta: { type: "problem", schema: [{ type: "object", properties: { baseline: { type: "object" } } }], messages: { text: "A decision on hard-coded text; decide on structure (a field, a code, an exit status).{{over}}" } },
  create(context) {
    const r = ratchet(context, "no-text-match", "text");
    return {
      CallExpression(node) {
        const c = node.callee.type === "ChainExpression" ? node.callee.expression : node.callee;
        if (c.type !== "MemberExpression" || c.computed) return;
        const name = c.property.name;
        const [arg] = node.arguments;
        if ((name === "test" || name === "exec") && isRegex(context, c.object)) r.hits.push(node);
        else if (["match", "matchAll", "search"].includes(name) && (isRegex(context, arg) || isText(arg))) r.hits.push(node);
        else if ((name === "startsWith" || name === "endsWith") && isText(arg)) r.hits.push(node);
        // `out.includes("denied")`: on a string, a substring search for wording; on an array, membership, which passes.
        else if (["includes", "indexOf", "lastIndexOf"].includes(name) && isWording(arg) && !isArray(context, c.object)) r.hits.push(node);
      },
      // `res.stdout.trim() === "ok"`, `line !== "Merged"`: outside text held to wording.
      BinaryExpression(node) {
        if (!["===", "!==", "==", "!="].includes(node.operator)) return;
        if ((isWording(node.right) && isOutsideText(context, node.left)) || (isWording(node.left) && isOutsideText(context, node.right))) r.hits.push(node);
      },
      // `switch (line) { case "done": ... }` over outside text: one match a switch.
      SwitchStatement(node) {
        if (node.cases.some((k) => isWording(k.test)) && isOutsideText(context, node.discriminant)) r.hits.push(node);
      },
      "Program:exit": r["Program:exit"],
    };
  },
};
const noWordingAssert = {
  meta: { type: "problem", messages: { wording: "An assertion on wording; assert on the value the decision returns.{{over}}" } },
  create(context) {
    const r = ratchet(context, "no-wording-assert", "wording");
    const textCheck = (n) => {
      const c = n?.type === "CallExpression" && (n.callee.type === "ChainExpression" ? n.callee.expression : n.callee);
      return c?.type === "MemberExpression" && ["includes", "startsWith", "endsWith"].includes(c.property.name) && isText(n.arguments[0]) && !(c.object.type === "ArrayExpression");
    };
    return {
      CallExpression(node) {
        const c = node.callee;
        const name = c.type === "MemberExpression" ? c.property.name : c.name;
        const onAssert = c.type === "Identifier" ? c.name === "assert" : c.type === "MemberExpression" && (c.object.name === "assert" || c.object.property?.name === "assert");
        if (!onAssert) return;
        if (name === "match" || name === "doesNotMatch") r.hits.push(node);
        else if ((name === "assert" || name === "ok" || name === "equal" || name === "strictEqual") && textCheck(node.arguments[0])) r.hits.push(node);
      },
      "Program:exit": r["Program:exit"],
    };
  },
};

export default [
  { ignores: ["plugin/vendor/**", "**/node_modules/**"] },
  {
    files: ["**/*.mjs", "plugin/bin/pendulum"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node },
    // Directives name rules this config leaves off on purpose; an unused one is no fault.
    linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: { pendulum: { rules: { "no-shadowed-import": noShadowedImport, "no-hidden-collection": noHiddenCollection, "no-message-decision": noMessageDecision, "no-text-match": noTextMatch, "no-read-per-item": noReadPerItem, "max-own-lines": maxOwnLines } } },
    rules: {
      "pendulum/no-shadowed-import": "error",
      "pendulum/no-hidden-collection": "error",
      "pendulum/max-own-lines": "error",
      "no-undef": "error",
      // variables: false still reports a read in the binding's own scope before it is set, a parameter default that
      // names itself among them; it skips closures that read a module constant declared further down, which run later.
      "no-use-before-define": ["error", { functions: false, classes: false, variables: false }],
      "no-dupe-keys": "error",
      "no-unreachable": "error",
      "no-self-assign": "error",
      // The rest of eslint:recommended that flags a crash or a certain bug; its style and hygiene rules stay off.
      "constructor-super": "error",
      "for-direction": "error",
      "getter-return": "error",
      "no-async-promise-executor": "error",
      "no-case-declarations": "error",
      "no-class-assign": "error",
      "no-compare-neg-zero": "error",
      "no-const-assign": "error",
      "no-constant-binary-expression": "error",
      "no-constant-condition": "error",
      "no-delete-var": "error",
      "no-dupe-args": "error",
      "no-dupe-class-members": "error",
      "no-dupe-else-if": "error",
      "no-duplicate-case": "error",
      "no-empty-character-class": "error",
      "no-empty-pattern": "error",
      "no-ex-assign": "error",
      "no-fallthrough": "error",
      "no-func-assign": "error",
      "no-global-assign": "error",
      "no-import-assign": "error",
      "no-invalid-regexp": "error",
      "no-loss-of-precision": "error",
      "no-misleading-character-class": "error",
      "no-new-native-nonconstructor": "error",
      "no-obj-calls": "error",
      "no-redeclare": "error",
      "no-setter-return": "error",
      "no-shadow-restricted-names": "error",
      "no-sparse-arrays": "error",
      "no-this-before-super": "error",
      "no-unassigned-vars": "error",
      "no-unexpected-multiline": "error",
      "no-unsafe-finally": "error",
      "no-unsafe-negation": "error",
      "no-unsafe-optional-chaining": "error",
      "no-useless-backreference": "error",
      "require-yield": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
      // Code that says one thing and does another, or hides why something failed: a value set and never read, an error
      // thrown on without the one it stands for, a loop that runs once, a callback that forgets its return, a `==` that
      // converts, a `let` that never changes.
      "array-callback-return": "error",
      "default-case-last": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-duplicate-imports": "error",
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-self-compare": "error",
      "no-throw-literal": "error",
      "no-unreachable-loop": "error",
      "no-useless-assignment": "error",
      "no-useless-catch": "error",
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      "preserve-caught-error": "error",
      // Unused code: an import, a variable or a function nothing reads misleads the next reader and is searched, reviewed
      // and kept working for nothing. Three uses pass: a field named to leave it out of a copy (`{ id, ...rest }`), `_`,
      // and a parameter before one that is read. An export nothing uses is knip's to find (knip.jsonc).
      "no-unused-vars": ["error", { args: "after-used", caughtErrors: "none", ignoreRestSiblings: true, varsIgnorePattern: "^_$" }],
    },
  },
  // The product decides on structure; the bench may read a server's words where it proves what GitHub did.
  { files: ["plugin/scripts/**/*.mjs", "plugin/bin/pendulum"], rules: { "pendulum/no-message-decision": "error", "pendulum/no-text-match": "error", "pendulum/no-read-per-item": ["error", { baseline: READ_PER_ITEM_BASELINE }] } },
  {
    files: ["plugin/test/*.test.mjs", "bench/test/*.test.mjs"],
    plugins: { tests: { rules: { "temp-import-first": tempImportFirst, "no-source-text": noSourceText, "no-real-wait": noRealWait, "child-env-home": childEnvHome, "no-wording-assert": noWordingAssert } } },
    rules: {
      "tests/temp-import-first": "error",
      "tests/no-source-text": ["error", { baseline: SOURCE_TEXT_BASELINE }],
      "tests/no-real-wait": ["error", { baseline: REAL_WAIT_BASELINE }],
      "tests/child-env-home": "error",
      "tests/no-wording-assert": "error",
    },
  },
];
