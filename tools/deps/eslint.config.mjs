// ESLint over plugin/, bench/ and tools/: correctness rules only, no style and no formatting. Each rule catches code
// that throws or misbehaves at run time while unit tests stay green (they stub what they call). Run it with
// `npm run lint --prefix tools/deps`; the Quality workflow runs the same.
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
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
  "plugin/test/outbox-rebase.test.mjs": 1,
  "plugin/test/progress-card.test.mjs": 1,
  "plugin/test/question-answer.test.mjs": 1,
  "plugin/test/reds.test.mjs": 1,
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
// count fails, and a new match lands only with its baseline raised in the same diff, where review sees it.
const REPO = resolve(dirname(new URL(import.meta.url).pathname), "../..");
const TEXT_MATCH_BASELINE = JSON.parse(readFileSync(new URL("./text-match-baseline.json", import.meta.url), "utf8"));
const ratchet = (context, key, messageId) => {
  const allowed = TEXT_MATCH_BASELINE[key][relative(REPO, context.filename)] ?? 0;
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
const noTextMatch = {
  meta: { type: "problem", messages: { text: "A decision on hard-coded text; decide on structure (a field, a code, an exit status).{{over}}" } },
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
    plugins: { pendulum: { rules: { "no-shadowed-import": noShadowedImport, "no-message-decision": noMessageDecision, "no-text-match": noTextMatch } } },
    rules: {
      "pendulum/no-shadowed-import": "error",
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
    },
  },
  // The product decides on structure; the bench may read a server's words where it proves what GitHub did.
  { files: ["plugin/scripts/**/*.mjs", "plugin/bin/pendulum"], rules: { "pendulum/no-message-decision": "error", "pendulum/no-text-match": "error" } },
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
