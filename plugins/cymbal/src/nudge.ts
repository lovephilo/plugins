// Pure-JS detection for symbol-shaped code searches in Philo's rg and bash tools.
// Noise-filtering heuristics are ported from cymbal's cmd/hook.go (looksLikeCodeQuery)
// and adapted to Philo's native tool surface so false positives stay near zero.

export interface NudgeDetection {
  tool: string;
  query: string;
  hint: string;
}

export interface AfterToolEventLike {
  toolName: string;
  arguments: Record<string, unknown>;
  text: string;
  isError: boolean;
  result?: {
    details?: Record<string, unknown>;
  };
}

const NON_CODE_EXTENSIONS = new Set([
  ".md", ".markdown", ".rst", ".adoc",
  ".json", ".jsonl", ".jsonc", ".json5",
  ".yaml", ".yml", ".toml",
  ".log", ".ndjson",
  ".txt", ".csv", ".tsv", ".xml", ".html",
  ".ini", ".conf", ".env", ".lock", ".properties",
]);

const NON_CODE_RG_TYPES = new Set([
  "md", "markdown", "json", "jsonl", "yaml", "yml", "toml",
  "log", "txt", "csv", "tsv", "xml", "ini", "env", "lock",
]);

// Common comment markers, keywords, and ultra-generic names where AST lookup is noisy
// or plain text grep is strictly better.
const IGNORED_QUERIES = new Set([
  "todo", "fixme", "hack", "xxx", "note", "bug", "deprecated", "nolint", "eslint",
  "nil", "null", "true", "false", "void", "any", "var", "let", "const", "func",
  "type", "struct", "interface", "class", "enum", "trait", "impl", "return",
  "import", "export", "package", "module", "async", "await", "yield", "throw",
  "err", "ctx", "req", "res", "val", "key", "msg", "str", "len", "cap", "int",
  "string", "error", "close", "init", "main", "new", "get", "set", "run",
]);

const SHELL_SEARCH_TOOLS = new Set(["rg", "grep", "egrep", "fgrep", "ack", "ag"]);

// Flags that consume the following token as a value (not the search pattern or target path).
const VALUE_TAKING_FLAGS = new Set([
  "-g", "--glob", "--iglob",
  "-t", "--type", "-T", "--type-not",
  "-A", "--after-context", "-B", "--before-context", "-C", "--context",
  "-m", "--max-count", "--max-depth", "--max-filesize",
  "-f", "--file", "--color", "--encoding", "-j", "--threads",
  "--include", "--exclude", "--exclude-dir",
]);

const PATTERN_FLAGS = new Set(["-e", "--regexp", "--pattern"]);
const FORBIDDEN_QUERY_CHARS = /[\/\\:;=<>!@&#,~`]/;
const REGEX_METACHARS = /[()[\]{}|^$+?*\-\\]/;

/**
 * Port of cymbal's looksLikeCodeQuery: returns true only when q plausibly names
 * a code symbol rather than literal prose, a file glob, or a complex regex.
 */
export function looksLikeCodeQuery(raw: string): boolean {
  if (typeof raw !== "string") return false;
  // Embedded quotes signal literal-text intent (e.g. `"jsx"` or `'foo'`).
  if (raw.includes('"') || raw.includes("'")) return false;

  const q = raw.trim();
  if (q.length < 3) return false;
  if (q.startsWith("*.")) return false;
  if (/[\s]/.test(q)) return false;
  if (FORBIDDEN_QUERY_CHARS.test(q)) return false;

  // Unambiguous single-char regex signals.
  if (q.includes("|") || q.startsWith("^") || q.endsWith("$")) return false;

  // Require at least one identifier letter or underscore.
  if (!/[A-Za-z_]/.test(q)) return false;

  // Skip heavy regex metacharacter blobs (>50% metachars).
  let meta = 0;
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    if ("()[]{}|^$+?\\*".includes(ch)) meta++;
  }
  if (meta * 2 > q.length) return false;

  // Avoid nudging on comment markers, language keywords, or ubiquitous method names.
  if (IGNORED_QUERIES.has(q.toLowerCase())) return false;

  // Strip surrounding simple grouping or word boundaries if someone wrote e.g. \bFoo\b?
  // Those contain '\' so they are already rejected above.
  // Reject queries that are mostly punctuation even without regex metachars (e.g. "...a").
  if (REGEX_METACHARS.test(q) && !/[A-Za-z]{2,}/.test(q)) return false;

  return true;
}

/**
 * Shape heuristic from cymbal's looksLikeFilePath: true when an argument names a
 * specific file (e.g. parser.go, path/to/App.tsx) rather than a directory or glob.
 */
export function looksLikeFilePath(arg: string): boolean {
  if (!arg || arg === "." || arg === "..") return false;
  if (arg.endsWith("/") || arg.endsWith("\\")) return false;
  if (/[*?[]/.test(arg)) return false;

  const dot = arg.lastIndexOf(".");
  if (dot <= 0 || dot === arg.length - 1) return false;
  const tail = arg.slice(dot + 1);
  if (tail.includes("/") || tail.includes("\\")) return false;
  if (tail.length > 5) return false;
  return /^[A-Za-z0-9]+$/.test(tail);
}

/**
 * Returns false only when a glob unambiguously targets a non-code extension.
 */
export function globTargetsCode(glob: string): boolean {
  if (!glob) return true;
  if (glob.includes("{") || glob.includes("}")) return true;
  const slash = glob.lastIndexOf("/");
  let tail = slash >= 0 ? glob.slice(slash + 1) : glob;
  tail = tail.replace(/^[*?]+/, "");
  if (!tail.startsWith(".")) return true;
  return !NON_CODE_EXTENSIONS.has(tail.toLowerCase());
}

/**
 * Evaluates Philo rg's `glob` argument (string or string[], supporting `!` exclusions).
 * Returns false when at least one include glob is given and every include glob targets non-code files.
 */
export function globsTargetCode(globArg: unknown): boolean {
  if (typeof globArg === "string") {
    const trimmed = globArg.trim();
    if (!trimmed || trimmed.startsWith("!")) return true;
    return globTargetsCode(trimmed);
  }
  if (Array.isArray(globArg)) {
    const includes = globArg
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !item.startsWith("!"));
    if (includes.length === 0) return true;
    return includes.some((item) => globTargetsCode(item));
  }
  return true;
}

export function rgTypeIsCode(typeName: string): boolean {
  return !NON_CODE_RG_TYPES.has(typeName.trim().toLowerCase());
}

/**
 * Tokenizes a simple single shell command (no unquoted pipes, chains, redirections,
 * or subshells). Returns null if the command is compound or multi-line so bash
 * scripts and pipelines are never modified.
 */
export function splitSimpleShellCommand(command: string): string[] | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return null;

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | "" = "";

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote !== "") {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[++i];
        continue;
      }
      if (ch === quote) {
        quote = "";
        continue;
      }
      if (quote === '"' && (ch === "`" || (ch === "$" && trimmed[i + 1] === "("))) {
        return null;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&" || ch === ">" || ch === "<" || ch === "`") {
      return null;
    }
    if (ch === "$" && trimmed[i + 1] === "(") {
      return null;
    }
    if (ch === " " || ch === "\t") {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (quote !== "") return null;
  if (current.length > 0) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

interface ParsedSearchArgs {
  patterns: string[];
  hasExplicitFile: boolean;
  globs: string[];
  types: string[];
  literal: boolean;
}

function parseShellSearchArgs(args: string[]): ParsedSearchArgs {
  const patterns: string[] = [];
  let literal = false;
  const globs: string[] = [];
  const types: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      if (a === "-F" || a === "--fixed-strings") {
        literal = true;
        continue;
      }
      if (PATTERN_FLAGS.has(a)) {
        if (i + 1 < args.length) patterns.push(args[++i]);
        continue;
      }
      if (a.startsWith("--regexp=")) {
        patterns.push(a.slice("--regexp=".length));
        continue;
      }
      if (a.startsWith("--pattern=")) {
        patterns.push(a.slice("--pattern=".length));
        continue;
      }
      if (a === "-g" || a === "--glob" || a === "--iglob" || a === "--include") {
        if (i + 1 < args.length) globs.push(args[++i]);
        continue;
      }
      if (a.startsWith("--glob=")) {
        globs.push(a.slice("--glob=".length));
        continue;
      }
      if (a === "-t" || a === "--type") {
        if (i + 1 < args.length) types.push(args[++i]);
        continue;
      }
      if (a.startsWith("--type=")) {
        types.push(a.slice("--type=".length));
        continue;
      }
      if (VALUE_TAKING_FLAGS.has(a)) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(a);
  }

  let fileCandidates = positionals;
  if (patterns.length === 0 && positionals.length > 0) {
    patterns.push(positionals[0]);
    fileCandidates = positionals.slice(1);
  }

  return {
    patterns,
    hasExplicitFile: fileCandidates.some((item) => looksLikeFilePath(item)),
    globs,
    types,
    literal,
  };
}

function buildHint(query: string): string {
  return `[cymbal] Looking up symbol "${query}"? Try cymbal_investigate for its definition, callers, and 2-hop impact in one call (or cymbal_impact for transitive callers). Keep rg for literal text, regex, or Go implicit interface lookups.`;
}

function hasUsableSearchOutput(event: AfterToolEventLike): boolean {
  const details = event.result?.details;
  if (details && typeof details.matches === "number" && details.matches <= 0) {
    return false;
  }
  const text = event.text.trim();
  if (!text || text === "(no output)") return false;
  if (/^no matches found\b/i.test(text)) return false;
  return true;
}

/**
 * Inspects a completed tool event and returns a gentle advisory nudge when Philo's
 * rg or bash tool ran a symbol-shaped code query. Returns null in all other cases.
 */
export function detectToolNudge(event: AfterToolEventLike): NudgeDetection | null {
  if (event.isError) return null;

  if (event.toolName === "rg") {
    const args = event.arguments ?? {};
    if (typeof args.cursor === "string" && args.cursor.length > 0) return null;
    if (args.literal === true) return null;

    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!looksLikeCodeQuery(pattern)) return null;
    if (typeof args.path === "string" && looksLikeFilePath(args.path.trim())) return null;
    if (!globsTargetCode(args.glob)) return null;
    if (!hasUsableSearchOutput(event)) return null;

    const query = pattern.trim();
    return { tool: "rg", query, hint: buildHint(query) };
  }

  if (event.toolName === "bash") {
    const command = typeof event.arguments?.command === "string" ? event.arguments.command : "";
    const tokens = splitSimpleShellCommand(command);
    if (!tokens) return null;

    // Skip leading VAR=val env assignments.
    let start = 0;
    while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start])) {
      start++;
    }
    if (start >= tokens.length) return null;

    const rawCmd = tokens[start];
    const baseCmd = rawCmd.slice(Math.max(rawCmd.lastIndexOf("/"), rawCmd.lastIndexOf("\\")) + 1);
    if (!SHELL_SEARCH_TOOLS.has(baseCmd)) return null;

    const parsed = parseShellSearchArgs(tokens.slice(start + 1));
    if (parsed.literal) return null;
    if (parsed.patterns.length === 0 || !parsed.patterns.every((p) => looksLikeCodeQuery(p))) return null;
    if (parsed.hasExplicitFile) return null;
    if (parsed.globs.length > 0 && !globsTargetCode(parsed.globs)) return null;
    if (parsed.types.length > 0 && parsed.types.every((t) => !rgTypeIsCode(t))) return null;
    if (!hasUsableSearchOutput(event)) return null;

    const query = parsed.patterns[0].trim();
    return { tool: baseCmd, query, hint: buildHint(query) };
  }

  return null;
}
