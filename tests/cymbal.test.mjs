import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLI_MISSING_CACHE_KEY,
  buildSystemPrompt,
  normalizeSettings,
  parseGitIgnoredToExcludes,
  resolveTargetCWD,
  runChanged,
  runImpact,
  runInvestigate,
  runOutline,
  runSlashCommand,
  runTrace,
} from "../plugins/cymbal/src/cymbal.ts";
import {
  detectToolNudge,
  globTargetsCode,
  globsTargetCode,
  looksLikeCodeQuery,
  looksLikeFilePath,
  splitSimpleShellCommand,
} from "../plugins/cymbal/src/nudge.ts";

function createMemoryCache() {
  const map = new Map();
  return {
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      map.set(key, value);
    },
    delete(key) {
      return map.delete(key);
    },
  };
}

function createFakeExec(handler) {
  const calls = [];
  const exec = async (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args, opts });
    return handler(cmd, args, opts);
  };
  return { exec, calls };
}

test("parseGitIgnoredToExcludes derives exact globs and skips cymbal built-in skip dirs & non-code artifacts", () => {
  const sample = [
    ".AGENTS.md.swp",
    ".DS_Store",
    "bin/",
    "dist/",
    "docs/",
    "glamour/",
    "install.sh",
    "philo-a2ui/compiler/scripts/node_modules/",
    "philo-app/dist/",
    "philo-archive/",
    "philo-website/.wrangler/",
    "philo-website/public/demo/",
    "philo-website/tsconfig.tsbuildinfo",
    "pi/",
    "generated/foo[1].go",
    "scripts/run",
  ].join("\0") + "\0";

  const excludes = parseGitIgnoredToExcludes(sample);
  assert.deepEqual(excludes, [
    "bin/**",
    "docs/**",
    "glamour/**",
    "philo-archive/**",
    "philo-website/public/demo/**",
    "pi/**",
    "[i]nstall.sh",
    "generated/foo\\[1\\].go",
    "scripts/[r]un",
  ]);
});

test("parseGitIgnoredToExcludes prioritizes directories over files when capped", () => {
  const sample = ["a.go", "b.go", "archive/", "extra/"].join("\0");
  assert.deepEqual(parseGitIgnoredToExcludes(sample, 3), ["archive/**", "extra/**", "[a].go"]);
});

test("resolveTargetCWD handles multi-repo names, absolute paths, macOS /private aliases, and file hints", () => {
  const roots = [
    "/Users/dev/ws/philo",
    "/Users/dev/ws/plugins",
    "/private/var/tmp/scratch-repo",
  ];

  assert.equal(resolveTargetCWD(undefined, roots[0], roots), "/Users/dev/ws/philo");
  assert.equal(resolveTargetCWD("plugins", roots[0], roots), "/Users/dev/ws/plugins");
  assert.equal(resolveTargetCWD("PLUGINS", roots[0], roots), "/Users/dev/ws/plugins");
  assert.equal(resolveTargetCWD("philo-daemon", roots[0], roots), "/Users/dev/ws/philo/philo-daemon");
  assert.equal(
    resolveTargetCWD("/var/tmp/scratch-repo/sub", roots[0], roots),
    "/var/tmp/scratch-repo/sub",
  );
  assert.equal(
    resolveTargetCWD(undefined, roots[0], roots, ["/Users/dev/ws/plugins/plugins/cymbal/src/index.ts"]),
    "/Users/dev/ws/plugins",
  );

  assert.throws(() => resolveTargetCWD("/etc/passwd", roots[0], roots), /outside the active workspace/);
  assert.throws(() => resolveTargetCWD("../escape", roots[0], roots), /cannot traverse/);
  assert.throws(
    () => resolveTargetCWD("app", "/a/app", ["/a/app", "/b/app"]),
    /matches multiple workspace roots/,
  );
});

test("lazy auto-index runs once with .gitignore + configured excludes, then hits cache", async () => {
  const cache = createMemoryCache();
  const { exec, calls } = createFakeExec((cmd, args) => {
    if (cmd === "git" && args[0] === "rev-parse") {
      return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("ls-files")) {
      return { code: 0, stdout: "philo-archive/\0pi/\0.DS_Store\0", stderr: "" };
    }
    if (cmd === "cymbal" && args[0] === "ls") {
      return { code: 0, stdout: "", stderr: "No indexed repositories." };
    }
    if (cmd === "cymbal" && args[0] === "index") {
      return { code: 0, stdout: "", stderr: "Done in 1.2s — 799 indexed, 14624 symbols" };
    }
    if (cmd === "cymbal" && args[0] === "outline") {
      return { code: 0, stdout: "function NewServer (L10-20)\n", stderr: "" };
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(" ")}`);
  });

  const ctx = { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec };
  const settings = normalizeSettings({ exclude: ["docs/**"] });

  const first = await runOutline(ctx, settings, { files: ["server.go"], signatures: true });
  assert.equal(first.isError, undefined);
  assert.match(first.text, /function NewServer/);

  const indexCall = calls.find((c) => c.cmd === "cymbal" && c.args[0] === "index");
  assert.ok(indexCall);
  assert.deepEqual(indexCall.args, [
    "index",
    ".",
    "--exclude", "philo-archive/**",
    "--exclude", "pi/**",
    "--exclude", "docs/**",
  ]);
  assert.equal(indexCall.opts.env.CYMBAL_NO_UPDATE_NOTIFIER, "1");

  const outlineCall = calls.find((c) => c.cmd === "cymbal" && c.args[0] === "outline");
  assert.deepEqual(outlineCall.args, ["outline", "--signatures", "--", "server.go"]);

  // Second query hits cache: only git rev-parse + cymbal outline, no ls/index!
  const beforeSecond = calls.length;
  await runOutline(ctx, settings, { files: ["server.go"] });
  const secondBatch = calls.slice(beforeSecond);
  assert.equal(secondBatch.some((c) => c.cmd === "cymbal" && (c.args[0] === "ls" || c.args[0] === "index")), false);
  assert.equal(secondBatch.some((c) => c.cmd === "cymbal" && c.args[0] === "outline"), true);
});

test("already-indexed repository skips auto-indexing on first query", async () => {
  const cache = createMemoryCache();
  const { exec, calls } = createFakeExec((cmd, args) => {
    if (cmd === "git" && args[0] === "rev-parse") {
      return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    }
    if (cmd === "cymbal" && args[0] === "ls") {
      return {
        code: 0,
        stdout: JSON.stringify({
          version: "0.1",
          results: [{ path: "/ws/philo", file_count: 799, symbol_count: 14624 }],
        }),
        stderr: "",
      };
    }
    if (cmd === "cymbal" && args[0] === "investigate") {
      return { code: 0, stdout: "# Source\nfunc RegisterTools() {}\n", stderr: "" };
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(" ")}`);
  });

  const ctx = { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec };
  const out = await runInvestigate(ctx, normalizeSettings(), { symbols: ["RegisterTools"] });
  assert.match(out.text, /func RegisterTools/);
  assert.equal(calls.some((c) => c.cmd === "cymbal" && c.args[0] === "index"), false);
});

test("impact, trace, and changed pass validated flags and protect against flag injection", async () => {
  const cache = createMemoryCache();
  cache.set("indexed:/ws/philo:", true);
  const { exec, calls } = createFakeExec((cmd, args) => {
    if (cmd === "git" && args[0] === "rev-parse") {
      return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    }
    if (cmd === "cymbal" && args[0] === "changed") {
      return { code: 0, stdout: "", stderr: "No changed symbols found in the diff.\n" };
    }
    return { code: 0, stdout: "ok\n", stderr: "" };
  });

  const ctx = { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec };
  const settings = normalizeSettings();

  await runImpact(ctx, settings, { symbols: ["RegisterTools"], depth: 99, limit: 10, context: 2 });
  assert.deepEqual(calls.at(-1).args, [
    "impact", "--depth", "5", "--limit", "10", "--context", "2", "--resolve-scope", "family", "--no-tests", "--", "RegisterTools",
  ]);

  await runImpact(ctx, settings, { symbols: ["RegisterTools"], includeTests: true, resolveScope: "same" });
  assert.deepEqual(calls.at(-1).args, [
    "impact", "--depth", "2", "--limit", "50", "--context", "1", "--resolve-scope", "same", "--", "RegisterTools",
  ]);

  await runTrace(ctx, settings, { symbols: ["applyBridges"], kinds: "call,use", includeUnresolved: true });
  assert.deepEqual(calls.at(-1).args, [
    "trace", "--depth", "3", "--limit", "50", "--kinds", "call,use", "--resolve-scope", "family", "--include-unresolved", "--", "applyBridges",
  ]);

  const changedEmpty = await runChanged(ctx, settings, { base: "main" });
  assert.equal(changedEmpty.isError, undefined);
  assert.match(changedEmpty.text, /No changed symbols found/);
  assert.deepEqual(calls.at(-1).args, [
    "changed", "--depth", "2", "--limit", "50", "--max-symbols", "40", "--resolve-scope", "family", "--base", "main", "--no-tests",
  ]);

  await assert.rejects(runChanged(ctx, settings, { mode: "staged", base: "main" }), /Cannot combine/);
  await assert.rejects(runChanged(ctx, settings, { mode: "unstaged", base: "main" }), /Cannot combine/);
  await assert.rejects(runChanged(ctx, settings, { mode: "base", base: "--evil" }), /Invalid git ref/);
  await assert.rejects(runTrace(ctx, settings, { symbols: ["Foo"], kinds: "bogus" }), /Unsupported trace kind/);
});

test("missing cymbal binary yields install guidance and caches CLI_MISSING_CACHE_KEY", async () => {
  const cache = createMemoryCache();
  const { exec } = createFakeExec((cmd) => {
    if (cmd === "git") return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    throw new Error(`ctx.exec lookpath "cymbal": exec: "cymbal": executable file not found in $PATH`);
  });

  const ctx = { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec };
  await assert.rejects(
    runInvestigate(ctx, normalizeSettings({ autoIndex: false }), { symbols: ["RegisterTools"] }),
    /cymbal CLI was not found on PATH/,
  );
  assert.equal(cache.get(CLI_MISSING_CACHE_KEY), true);
});

test("symbol not found returns helpful non-error guidance, while operational failures set isError", async () => {
  const cache = createMemoryCache();
  cache.set("indexed:/ws/philo:", true);

  const notFoundExec = createFakeExec((cmd) => {
    if (cmd === "git") return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "Error: symbol not found: GhostFn\n" };
  });
  const nf = await runInvestigate(
    { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec: notFoundExec.exec },
    normalizeSettings(),
    { symbols: ["GhostFn"] },
  );
  assert.equal(nf.isError, undefined);
  assert.match(nf.text, /symbol not found: GhostFn/);
  assert.match(nf.text, /Hint:/);

  const brokenExec = createFakeExec((cmd) => {
    if (cmd === "git") return { code: 0, stdout: "/ws/philo\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "Error: corrupt sqlite database\n" };
  });
  const errOut = await runInvestigate(
    { cwd: "/ws/philo", workspaceRoots: ["/ws/philo"], cache, exec: brokenExec.exec },
    normalizeSettings(),
    { symbols: ["GhostFn"] },
  );
  assert.equal(errOut.isError, true);
  assert.match(errOut.text, /corrupt sqlite database/);
});

test("/cymbal slash command handles status, index, reindex, index all, and help", async () => {
  const cache = createMemoryCache();
  const { exec, calls } = createFakeExec((cmd, args, opts) => {
    if (cmd === "git" && args[0] === "rev-parse") {
      return { code: 0, stdout: `${opts.cwd}\n`, stderr: "" };
    }
    if (cmd === "git" && args.includes("ls-files")) {
      return { code: 0, stdout: "archive/\0", stderr: "" };
    }
    if (cmd === "cymbal" && args[0] === "version") {
      return { code: 0, stdout: "cymbal v0.18.0\n  go: go1.27.0\n", stderr: "" };
    }
    if (cmd === "cymbal" && args[0] === "ls") {
      return {
        code: 0,
        stdout: JSON.stringify({
          version: "0.1",
          results: [{ path: "/ws/philo", file_count: 799, symbol_count: 14624 }],
        }),
        stderr: "",
      };
    }
    if (cmd === "cymbal" && args[0] === "index") {
      return { code: 0, stdout: "", stderr: `Indexing ${opts.cwd} ...\nDone in 200ms — 10 indexed, 50 symbols\n` };
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(" ")}`);
  });

  const ctx = { cwd: "/ws/philo", workspaceRoots: ["/ws/philo", "/ws/plugins"], cache, exec };
  const settings = normalizeSettings({ exclude: ["tmp/**"] });

  const status = await runSlashCommand("status", ctx, settings);
  assert.match(status, /CLI: cymbal v0\.18\.0/);
  assert.match(status, /philo \(\/ws\/philo\): indexed — 799 files, 14624 symbols/);
  assert.match(status, /plugins \(\/ws\/plugins\): not indexed/);

  const reindex = await runSlashCommand("reindex plugins", ctx, settings);
  assert.match(reindex, /Done in 200ms/);
  assert.match(reindex, /Excludes applied: 2 \(1 from \.gitignore, 1 configured\)/);
  const reindexCall = calls.at(-1);
  assert.equal(reindexCall.opts.cwd, "/ws/plugins");
  assert.deepEqual(reindexCall.args, ["index", ".", "--force", "--exclude", "archive/**", "--exclude", "tmp/**"]);

  const help = await runSlashCommand("help", ctx, settings);
  assert.match(help, /Usage: \/cymbal/);

  await assert.rejects(runSlashCommand("wat", ctx, settings), /Unknown \/cymbal subcommand/);
});

test("looksLikeCodeQuery matches cymbal/cmd/hook.go noise-filtering rules", () => {
  // Valid symbol queries
  for (const good of ["RegisterTools", "applyStandardJSBridges", "pkg.Func", "handle_request", "PluginStageRequest"]) {
    assert.equal(looksLikeCodeQuery(good), true, `expected ${good} to pass looksLikeCodeQuery`);
  }

  // Filtered noise: short, quoted, phrases, non-identifier chars, globs, regexes, markers/ubiquitous names
  for (const bad of [
    "", "a", "ab",
    '"jsx"', "'foo'", 'a"b',
    "*.log", "*.md",
    "hello world", "foo\tbar",
    "key=value", "http://example.com", "foo:bar", "x<y", "a&&b", "a/b", "foo\\b",
    "worktree|git", "^Server", "Handler$",
    "123", "---", "()", ".*+?", "(a|b)+", "[a-z]+",
    "TODO", "FIXME", "Close", "String", "err", "ctx", "return",
  ]) {
    assert.equal(looksLikeCodeQuery(bad), false, `expected ${bad} to be rejected by looksLikeCodeQuery`);
  }
});

test("looksLikeFilePath, globsTargetCode, and splitSimpleShellCommand guard edge cases", () => {
  assert.equal(looksLikeFilePath("parser.go"), true);
  assert.equal(looksLikeFilePath("internal/api/server.ts"), true);
  assert.equal(looksLikeFilePath("App.tsx"), true);
  assert.equal(looksLikeFilePath("."), false);
  assert.equal(looksLikeFilePath("src/"), false);
  assert.equal(looksLikeFilePath("**/*.go"), false);
  assert.equal(looksLikeFilePath(".env"), false);

  assert.equal(globTargetsCode("*.go"), true);
  assert.equal(globTargetsCode("**/*.ts"), true);
  assert.equal(globTargetsCode("*.md"), false);
  assert.equal(globTargetsCode("*.json"), false);
  assert.equal(globTargetsCode("*.yaml"), false);
  assert.equal(globsTargetCode(["!vendor/**", "*.md"]), false);
  assert.equal(globsTargetCode(["*.md", "*.ts"]), true);
  assert.equal(globsTargetCode(["!*.md"]), true);

  assert.deepEqual(splitSimpleShellCommand(`rg -n "RegisterTools" src/`), ["rg", "-n", "RegisterTools", "src/"]);
  assert.deepEqual(splitSimpleShellCommand(`grep -n '"jsx"' parser.go`), ["grep", "-n", '"jsx"', "parser.go"]);
  assert.equal(splitSimpleShellCommand("rg RegisterTools | wc -l"), null);
  assert.equal(splitSimpleShellCommand("rg RegisterTools && echo done"), null);
  assert.equal(splitSimpleShellCommand("rg RegisterTools > out.txt"), null);
  assert.equal(splitSimpleShellCommand("rg $(echo Foo)"), null);
  assert.equal(splitSimpleShellCommand("rg Foo\necho hi"), null);
});

test("detectToolNudge fires on symbol-shaped rg/bash queries and stays silent on noise", () => {
  const rgHit = detectToolNudge({
    toolName: "rg",
    arguments: { pattern: "RegisterTools", path: "philo-daemon/" },
    text: "philo-daemon/daemon/points.go\n 536: func (s *Server) RegisterTools(...)",
    isError: false,
    result: { details: { matches: 5, files: 3 } },
  });
  assert.ok(rgHit);
  assert.equal(rgHit.tool, "rg");
  assert.equal(rgHit.query, "RegisterTools");
  assert.match(rgHit.hint, /cymbal_investigate/);

  // Suppressed rg cases: cursor pagination, literal=true, explicit file target, non-code glob, 0 matches, regex, error
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools", cursor: "rg_c1" }, text: "hit", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools", literal: true }, text: "hit", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools", path: "daemon/points.go" }, text: "hit", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools", glob: "*.md" }, text: "hit", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools" }, text: "No matches found", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "Foo|Bar" }, text: "hit", isError: false }), null);
  assert.equal(detectToolNudge({ toolName: "rg", arguments: { pattern: "RegisterTools" }, text: "err", isError: true }), null);

  // Bash grep-family queries
  const bashHit = detectToolNudge({
    toolName: "bash",
    arguments: { command: "rg -n -C 2 RegisterTools src/" },
    text: "src/points.go:536: func RegisterTools()",
    isError: false,
  });
  assert.ok(bashHit);
  assert.equal(bashHit.query, "RegisterTools");

  // Multi -e with valid code queries still nudges; mixing regex suppresses
  assert.ok(detectToolNudge({
    toolName: "bash",
    arguments: { command: "rg -n -e FooBar -e Baz.Qux src/" },
    text: "src/a.go:1: FooBar",
    isError: false,
  }));
  assert.equal(detectToolNudge({
    toolName: "bash",
    arguments: { command: "rg -n -e FooBar -e 'a|b' src/" },
    text: "src/a.go:1: FooBar",
    isError: false,
  }), null);

  // Bash suppressed cases: pipelines, quoted literals, explicit file, -F, -t md, -g '*.yaml', non-grep commands, read tool
  for (const command of [
    "rg RegisterTools | head -n 5",
    `grep -n '"jsx"' src/`,
    "rg RegisterTools points.go",
    "rg -F RegisterTools",
    "rg -t md RegisterTools",
    "rg -g '*.yaml' RegisterTools",
    "git status",
    "cat points.go",
  ]) {
    assert.equal(
      detectToolNudge({ toolName: "bash", arguments: { command }, text: "some output", isError: false }),
      null,
      `expected bash command "${command}" to stay silent`,
    );
  }

  // Never touch read tool output
  assert.equal(detectToolNudge({
    toolName: "read",
    arguments: { path: "philo-daemon/daemon/points.go" },
    text: "package daemon\n...",
    isError: false,
  }), null);
});

test("buildSystemPrompt includes multi-repo note only when multiple workspaceRoots exist", () => {
  assert.doesNotMatch(buildSystemPrompt(["/ws/philo"]), /Multi-repo workspace/);
  assert.match(buildSystemPrompt(["/ws/philo", "/ws/plugins"]), /Multi-repo workspace detected \(philo, plugins\)/);
});
