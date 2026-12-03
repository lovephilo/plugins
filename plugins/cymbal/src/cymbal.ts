// Core wrapper around the local `cymbal` CLI:
// - workspace/multi-repo CWD routing
// - .gitignore-aware --exclude derivation (avoiding cymbal's unignored-dir indexing pitfall)
// - lazy first-time auto-indexing with in-memory cache so hot queries add zero extra subprocesses
// - input validation and bounded output formatting for outline, investigate, impact, trace, changed

export type ResolveScope = "family" | "same" | "all";
export type ChangedMode = "unstaged" | "staged" | "base";

export interface CymbalSettings {
  autoIndex: boolean;
  respectGitignore: boolean;
  exclude: string[];
  includeTestsByDefault: boolean;
  resolveScope: ResolveScope;
  nudge: boolean;
}

export interface ExecOptionsLike {
  cwd?: string;
  timeout?: number;
  env?: Record<string, string>;
  stdin?: string;
  signal?: AbortSignal;
}

export interface ExecResultLike {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecFnLike = (cmd: string, args?: string[], opts?: ExecOptionsLike) => Promise<ExecResultLike>;

export interface CacheStoreLike {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown, opts?: { ttlMs?: number }): void;
  delete(key: string): boolean;
}

export interface CymbalRuntimeContext {
  cwd: string;
  workspaceRoots: readonly string[];
  env?: Readonly<Record<string, string>>;
  cache?: CacheStoreLike;
  exec?: ExecFnLike;
  signal?: AbortSignal;
  progress?: (status: string) => void;
}

export interface ToolOutput {
  text: string;
  isError?: boolean;
}

export interface OutlineArgs {
  files: string[];
  signatures?: boolean;
  repo?: string;
}

export interface InvestigateArgs {
  symbols: string[];
  resolveScope?: ResolveScope;
  repo?: string;
}

export interface ImpactArgs {
  symbols: string[];
  depth?: number;
  limit?: number;
  includeTests?: boolean;
  context?: number;
  resolveScope?: ResolveScope;
  repo?: string;
}

export interface TraceArgs {
  symbols: string[];
  depth?: number;
  limit?: number;
  kinds?: string;
  includeUnresolved?: boolean;
  resolveScope?: ResolveScope;
  repo?: string;
}

export interface ChangedArgs {
  mode?: ChangedMode;
  base?: string;
  depth?: number;
  limit?: number;
  maxSymbols?: number;
  includeTests?: boolean;
  resolveScope?: ResolveScope;
  repo?: string;
}

export interface IndexedRepoInfo {
  path: string;
  file_count: number;
  symbol_count: number;
  db_path?: string;
}

const INDEX_CACHE_TTL_MS = 10 * 60_000;
const QUERY_TIMEOUT_MS = 45_000;
const INDEX_TIMEOUT_MS = 180_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_GITIGNORE_EXCLUDES = 200;

const CYMBAL_ENV: Record<string, string> = {
  CYMBAL_NO_UPDATE_NOTIFIER: "1",
  CI: "1",
};

// Directories already skipped unconditionally by cymbal's walker/walker.go.
const CYMBAL_BUILTIN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".mypy_cache",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  ".idea",
  ".vscode",
]);

// Extensions cymbal actually parses (used to avoid bloating --exclude with ignored
// build artifacts like .tsbuildinfo, .db, .log, .pyc, .DS_Store).
const INDEXED_CODE_EXTENSIONS = new Set([
  ".go", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".rs", ".java", ".kt", ".kts", ".scala", ".sc",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx",
  ".cs", ".rb", ".php", ".swift", ".dart", ".lua", ".sh", ".bash", ".zsh",
  ".proto", ".tf", ".tfvars", ".hcl", ".yaml", ".yml", ".zig", ".ex", ".exs",
]);

const VALID_SCOPES = new Set<ResolveScope>(["family", "same", "all"]);
const VALID_TRACE_KINDS = new Set(["call", "use", "implements"]);
const GIT_REF_PATTERN = /^[A-Za-z0-9._/@^~+-]{1,160}$/;

export function normalizeSettings(raw?: Partial<CymbalSettings> | Record<string, unknown>): CymbalSettings {
  const input = (raw ?? {}) as Record<string, unknown>;
  const scopeRaw = typeof input.resolveScope === "string" ? input.resolveScope.trim() : "family";
  const resolveScope: ResolveScope = VALID_SCOPES.has(scopeRaw as ResolveScope)
    ? (scopeRaw as ResolveScope)
    : "family";
  const exclude = Array.isArray(input.exclude)
    ? input.exclude
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    : [];

  return {
    autoIndex: typeof input.autoIndex === "boolean" ? input.autoIndex : true,
    respectGitignore: typeof input.respectGitignore === "boolean" ? input.respectGitignore : true,
    exclude,
    includeTestsByDefault: typeof input.includeTestsByDefault === "boolean" ? input.includeTestsByDefault : false,
    resolveScope,
    nudge: typeof input.nudge === "boolean" ? input.nudge : true,
  };
}

function normalizePath(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  if (slashed === "/") return "/";
  return slashed.replace(/\/+$/, "");
}

function pathBasename(p: string): string {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function stripMacPrivatePrefix(p: string): string {
  return p.startsWith("/private/") ? p.slice("/private".length) : p;
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const c = normalizePath(candidate);
  const r = normalizePath(root);
  if (c === r || c.startsWith(`${r}/`)) return true;
  const sc = stripMacPrivatePrefix(c);
  const sr = stripMacPrivatePrefix(r);
  return sc === sr || sc.startsWith(`${sr}/`);
}

function sameCanonicalPath(a: string, b: string): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (na === nb) return true;
  // Handle macOS /private/var <-> /var and /private/tmp <-> /tmp symlink aliases.
  return stripMacPrivatePrefix(na) === stripMacPrivatePrefix(nb);
}

/**
 * Resolves the execution working directory for a tool or command call.
 * Supports multi-repo Philo workspaces via `repo` (root basename, exact root path,
 * or relative subdir) and automatically routes absolute file paths in `fileHints`
 * to the matching workspace root.
 */
export function resolveTargetCWD(
  repo: string | undefined,
  cwd: string,
  workspaceRoots: readonly string[],
  fileHints?: readonly string[],
): string {
  const primary = normalizePath(cwd || workspaceRoots[0] || "");
  if (!primary) {
    throw new Error("No active working directory or workspace root is available.");
  }

  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const r of [primary, ...workspaceRoots]) {
    const trimmed = typeof r === "string" ? normalizePath(r.trim()) : "";
    if (!trimmed || seenRoots.has(trimmed)) continue;
    seenRoots.add(trimmed);
    roots.push(trimmed);
  }

  const trimmedRepo = typeof repo === "string" ? repo.trim() : "";
  if (trimmedRepo) {
    if (trimmedRepo.includes("\0")) {
      throw new Error("Repository target cannot contain NUL bytes.");
    }
    const normRepo = normalizePath(trimmedRepo);

    // 1. Exact workspace root path match.
    for (const r of roots) {
      if (sameCanonicalPath(r, normRepo)) return r;
    }

    // 2. Absolute path inside one of the workspace roots.
    if (isAbsolutePath(normRepo)) {
      const matching = roots
        .filter((r) => isPathInsideRoot(normRepo, r))
        .sort((a, b) => b.length - a.length);
      if (matching.length > 0) return normRepo;
      throw new Error(`Repository path "${trimmedRepo}" is outside the active workspace roots.`);
    }

    // 3. Workspace root basename match (when repo is a bare name without path separators).
    if (!normRepo.includes("/")) {
      const exactMatches = roots.filter((r) => pathBasename(r) === normRepo);
      if (exactMatches.length === 1) return exactMatches[0];
      if (exactMatches.length > 1) {
        throw new Error(
          `Repository name "${trimmedRepo}" matches multiple workspace roots (${exactMatches.join(", ")}). Pass the full path instead.`,
        );
      }
      const ciMatches = roots.filter((r) => pathBasename(r).toLowerCase() === normRepo.toLowerCase());
      if (ciMatches.length === 1) return ciMatches[0];
      if (ciMatches.length > 1) {
        throw new Error(
          `Repository name "${trimmedRepo}" matches multiple workspace roots (${ciMatches.join(", ")}). Pass the full path instead.`,
        );
      }
    }

    // 4. Relative subdirectory under primary cwd.
    const segments = normRepo.split("/");
    if (segments.includes("..")) {
      throw new Error(`Repository path "${trimmedRepo}" cannot traverse outside the workspace.`);
    }
    return `${primary}/${normRepo.replace(/^\.\//, "")}`;
  }

  // No explicit `repo`: if all provided absolute file hints belong to one workspace root, route there.
  if (fileHints && fileHints.length > 0) {
    const matchedRoots = new Set<string>();
    let allAbsolute = true;
    for (const f of fileHints) {
      const trimmed = f.trim();
      if (!isAbsolutePath(trimmed)) {
        allAbsolute = false;
        break;
      }
      const owner = roots
        .filter((r) => isPathInsideRoot(trimmed, r))
        .sort((a, b) => b.length - a.length)[0];
      if (owner) matchedRoots.add(owner);
    }
    if (allAbsolute && matchedRoots.size === 1) {
      return [...matchedRoots][0];
    }
  }

  return primary;
}

function escapeGlobLiteral(segment: string): string {
  // Go's path.Match (used by cymbal/internal/pathmatch) uses backslash escaping on all platforms.
  return segment.replace(/([\\*?[\]])/g, "\\$1");
}

/**
 * Converts a single repo-relative file path into a glob with metacharacters so
 * cymbal's pathmatch.MatchAny uses exact segment matching instead of its
 * plain-string substring fallback (`strings.Contains`).
 */
function exactFileGlob(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  const dir = slash >= 0 ? relPath.slice(0, slash + 1) : "";
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const escapedDir = dir ? dir.split("/").map((seg) => (seg ? escapeGlobLiteral(seg) : "")).join("/") : "";
  const escapedBase = escapeGlobLiteral(base);
  // Already contains a glob metacharacter after escaping.
  if (/[*?[]/.test(escapedDir + escapedBase)) {
    return escapedDir + escapedBase;
  }
  const idx = escapedBase.search(/[A-Za-z0-9]/);
  if (idx >= 0) {
    return `${escapedDir}${escapedBase.slice(0, idx)}[${escapedBase[idx]}]${escapedBase.slice(idx + 1)}`;
  }
  return escapedDir + escapedBase;
}

function hasHiddenOrBuiltinSkippedSegment(relPath: string): boolean {
  const segments = relPath.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg.startsWith(".")) return true;
    if (CYMBAL_BUILTIN_SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

function mightBeIndexedByCymbal(relFilePath: string): boolean {
  const base = pathBasename(relFilePath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    // Extensionless files can be shebang scripts (sniffer in cymbal/walker.go).
    return true;
  }
  const ext = base.slice(dot).toLowerCase();
  return INDEXED_CODE_EXTENSIONS.has(ext);
}

/**
 * Parses `git ls-files --others --ignored --exclude-standard --directory -z` output
 * into concise cymbal `--exclude` glob patterns.
 */
export function parseGitIgnoredToExcludes(nulDelimitedOutput: string, maxEntries = MAX_GITIGNORE_EXCLUDES): string[] {
  if (!nulDelimitedOutput) return [];
  const rawEntries = nulDelimitedOutput.split("\0").map((e) => e.trim()).filter(Boolean);
  const dirs: string[] = [];
  const files: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawEntries) {
    const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized) continue;
    const isDir = normalized.endsWith("/");
    const clean = isDir ? normalized.replace(/\/+$/, "") : normalized;
    if (!clean || hasHiddenOrBuiltinSkippedSegment(clean)) continue;

    if (isDir) {
      const escaped = clean.split("/").map(escapeGlobLiteral).join("/");
      const pattern = `${escaped}/**`;
      if (!seen.has(pattern)) {
        seen.add(pattern);
        dirs.push(pattern);
      }
    } else if (mightBeIndexedByCymbal(clean)) {
      const pattern = exactFileGlob(clean);
      if (!seen.has(pattern)) {
        seen.add(pattern);
        files.push(pattern);
      }
    }
  }

  // Prioritize directories over individual files so a noisy root never crowds out ignored trees.
  return [...dirs, ...files].slice(0, maxEntries);
}

function mergeExcludes(derived: readonly string[], configured: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...derived, ...configured]) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function requireExec(ctx: CymbalRuntimeContext): ExecFnLike {
  if (!ctx.exec) {
    throw new Error("Subprocess execution is disabled by host policy (enable js-host.allowExec to use the cymbal plugin).");
  }
  return ctx.exec;
}

function isMissingBinaryError(err: unknown, binName: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes(`lookpath "${binName}"`) ||
    msg.includes("executable file not found") ||
    msg.includes("ENOENT")
  );
}

function formatCymbalExecError(err: unknown): Error {
  if (isMissingBinaryError(err, "cymbal")) {
    return new Error(
      "cymbal CLI was not found on PATH. Install it (e.g. `brew install 1broseidon/tap/cymbal` or `go install github.com/1broseidon/cymbal@latest`), then verify with `/cymbal status`.",
    );
  }
  if (err instanceof Error) return err;
  return new Error(String(err));
}

function cleanTerminalOutput(text: string): string {
  if (!text) return "";
  const lines = text.split("\n");
  const cleaned: string[] = [];
  for (const rawLine of lines) {
    // Strip carriage-return progress redraws (e.g. `\r  [7300/11498] ...`).
    const parts = rawLine.split("\r");
    const last = parts[parts.length - 1];
    if (last.trim() === "" && parts.length > 1) continue;
    cleaned.push(last);
  }
  return cleaned.join("\n").trim();
}

function capOutput(text: string, hint: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const cut = text.lastIndexOf("\n", MAX_OUTPUT_CHARS);
  const prefix = text.slice(0, cut > MAX_OUTPUT_CHARS * 0.7 ? cut : MAX_OUTPUT_CHARS);
  return `${prefix}\n\n[output truncated at ${MAX_OUTPUT_CHARS} chars — ${hint}]`;
}

export const CLI_MISSING_CACHE_KEY = "cymbal_cli_missing";
const CLI_MISSING_TTL_MS = 5 * 60_000;

async function execCymbal(
  ctx: CymbalRuntimeContext,
  args: string[],
  cwd: string,
  timeout = QUERY_TIMEOUT_MS,
): Promise<ExecResultLike> {
  const exec = requireExec(ctx);
  try {
    const res = await exec("cymbal", args, {
      cwd,
      timeout,
      env: CYMBAL_ENV,
      signal: ctx.signal,
    });
    ctx.cache?.delete(CLI_MISSING_CACHE_KEY);
    return res;
  } catch (err) {
    if (isMissingBinaryError(err, "cymbal")) {
      ctx.cache?.set(CLI_MISSING_CACHE_KEY, true, { ttlMs: CLI_MISSING_TTL_MS });
    }
    throw formatCymbalExecError(err);
  }
}

async function detectGitRoot(ctx: CymbalRuntimeContext, cwd: string): Promise<string | null> {
  const exec = ctx.exec;
  if (!exec) return null;
  try {
    const res = await exec("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      signal: ctx.signal,
    });
    if (res.code !== 0) return null;
    const root = res.stdout.trim();
    return root ? normalizePath(root) : null;
  } catch {
    return null;
  }
}

export async function deriveGitignoreExcludes(ctx: CymbalRuntimeContext, repoRoot: string): Promise<string[]> {
  const exec = ctx.exec;
  if (!exec) return [];
  try {
    const res = await exec(
      "git",
      ["-c", "core.quotepath=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      {
        cwd: repoRoot,
        timeout: GIT_TIMEOUT_MS,
        signal: ctx.signal,
      },
    );
    if (res.code !== 0) return [];
    return parseGitIgnoredToExcludes(res.stdout);
  } catch {
    return [];
  }
}

async function listIndexedRepos(ctx: CymbalRuntimeContext, cwd: string): Promise<IndexedRepoInfo[]> {
  const res = await execCymbal(ctx, ["ls", "--repos", "--json"], cwd, 15_000);
  if (res.code !== 0) return [];
  const raw = res.stdout.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as IndexedRepoInfo[];
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { results?: unknown }).results)) {
      return (parsed as { results: IndexedRepoInfo[] }).results;
    }
    return [];
  } catch {
    return [];
  }
}

export interface IndexRepoResult {
  repoRoot: string;
  summary: string;
  gitignoreExcludes: number;
  configuredExcludes: number;
  excludes: string[];
}

export async function indexRepository(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  opts: { targetCWD: string; force?: boolean },
): Promise<IndexRepoResult> {
  const gitRoot = await detectGitRoot(ctx, opts.targetCWD);
  const repoRoot = gitRoot ?? normalizePath(opts.targetCWD);
  const gitignoreDerived = settings.respectGitignore && gitRoot
    ? await deriveGitignoreExcludes(ctx, repoRoot)
    : [];
  const excludes = mergeExcludes(gitignoreDerived, settings.exclude);

  const args = ["index", "."];
  if (opts.force) args.push("--force");
  for (const pat of excludes) {
    args.push("--exclude", pat);
  }

  ctx.progress?.(`Indexing ${pathBasename(repoRoot)} with cymbal...`);
  const res = await execCymbal(ctx, args, repoRoot, INDEX_TIMEOUT_MS);
  const combined = cleanTerminalOutput([res.stderr, res.stdout].filter(Boolean).join("\n"));
  if (res.code !== 0) {
    throw new Error(combined || `cymbal index failed with exit code ${res.code}`);
  }

  const dbOverride = ctx.env?.CYMBAL_DB ?? "";
  ctx.cache?.set(`indexed:${repoRoot}:${dbOverride}`, true, { ttlMs: INDEX_CACHE_TTL_MS });

  return {
    repoRoot,
    summary: combined || `Indexed ${repoRoot}.`,
    gitignoreExcludes: gitignoreDerived.length,
    configuredExcludes: settings.exclude.length,
    excludes,
  };
}

/**
 * Ensures the target repository has an initialized cymbal index before a query runs.
 * If unindexed and autoIndex is enabled, builds the index with .gitignore + configured
 * excludes first so cymbal persists those exclusions for all future auto-refreshes.
 */
async function ensureRepoIndexed(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  targetCWD: string,
): Promise<void> {
  if (!settings.autoIndex) return;

  const gitRoot = await detectGitRoot(ctx, targetCWD);
  const repoRoot = gitRoot ?? normalizePath(targetCWD);
  const dbOverride = ctx.env?.CYMBAL_DB ?? "";
  const cacheKey = `indexed:${repoRoot}:${dbOverride}`;

  if (ctx.cache?.get<boolean>(cacheKey)) return;

  if (!dbOverride) {
    const repos = await listIndexedRepos(ctx, repoRoot);
    if (repos.some((r) => sameCanonicalPath(r.path, repoRoot))) {
      ctx.cache?.set(cacheKey, true, { ttlMs: INDEX_CACHE_TTL_MS });
      return;
    }
  }

  try {
    await indexRepository(ctx, settings, { targetCWD: repoRoot, force: false });
  } catch (err) {
    // If a parallel call raced on SQLite write lock during cold init, let the query proceed
    // if the DB was just populated; otherwise surface the original error.
    const msg = err instanceof Error ? err.message : String(err);
    if (/database is locked|SQLITE_BUSY/i.test(msg)) {
      return;
    }
    throw err;
  }
}

function validateStringList(values: unknown, label: string, maxItems: number): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${label} must be a non-empty array of strings.`);
  }
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") {
      throw new Error(`Every entry in ${label} must be a string.`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.includes("\0")) {
      throw new Error(`${label} entries cannot contain NUL bytes.`);
    }
    out.push(trimmed);
  }
  if (out.length === 0) {
    throw new Error(`${label} must contain at least one non-empty string.`);
  }
  if (out.length > maxItems) {
    throw new Error(`${label} accepts at most ${maxItems} items per call.`);
  }
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function resolveScopeArg(raw: unknown, fallback: ResolveScope): ResolveScope {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "string" && VALID_SCOPES.has(raw as ResolveScope)) {
    return raw as ResolveScope;
  }
  throw new Error(`resolveScope must be one of "family", "same", or "all".`);
}

function validateTraceKinds(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "call";
  if (typeof raw !== "string") {
    throw new Error(`kinds must be a comma-separated string of call, use, implements.`);
  }
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return "call";
  for (const p of parts) {
    if (!VALID_TRACE_KINDS.has(p)) {
      throw new Error(`Unsupported trace kind "${p}". Allowed kinds: call, use, implements.`);
    }
  }
  return [...new Set(parts)].join(",");
}

function validateGitRef(raw: string): string {
  const ref = raw.trim();
  if (!ref || ref.startsWith("-") || !GIT_REF_PATTERN.test(ref)) {
    throw new Error(`Invalid git ref "${raw}". Pass a branch, tag, or commit SHA (cannot start with "-").`);
  }
  return ref;
}

function isNotFoundStderr(stderr: string): boolean {
  return /\b(symbol not found|no results found|no symbols found)\b/i.test(stderr);
}

function isProgressNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return (
    /^Indexing\s+/.test(trimmed) ||
    /^Building index for\s+/.test(trimmed) ||
    /^Rebuilding index for\s+/.test(trimmed) ||
    /^Done in\s+/.test(trimmed)
  );
}

function extractStderrWarnings(stderr: string): string {
  if (!stderr) return "";
  const kept = stderr
    .split("\n")
    .filter((line) => !isProgressNoiseLine(line));
  return kept.join("\n").trim();
}

function formatQueryResult(res: ExecResultLike, truncationHint: string): ToolOutput {
  const stdout = cleanTerminalOutput(res.stdout);
  const stderr = cleanTerminalOutput(res.stderr);

  if (res.code === 0) {
    const warnings = stdout ? extractStderrWarnings(stderr) : "";
    const body = stdout
      ? (warnings ? `${stdout}\n\n${warnings}` : stdout)
      : (stderr || "(no output)");
    return { text: capOutput(body, truncationHint) };
  }

  const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
  if (isNotFoundStderr(stderr) && !stdout) {
    return {
      text: `${stderr}\nHint: Verify the symbol spelling, try file.go:Symbol disambiguation, fall back to rg, or run /cymbal index if the file was excluded or newly added.`,
    };
  }
  return {
    text: combined || `cymbal exited with code ${res.code}.`,
    isError: true,
  };
}

export async function runOutline(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  args: OutlineArgs,
): Promise<ToolOutput> {
  const files = validateStringList(args.files, "files", 20);
  const targetCWD = resolveTargetCWD(args.repo, ctx.cwd, ctx.workspaceRoots, files);
  await ensureRepoIndexed(ctx, settings, targetCWD);

  const cliArgs = ["outline"];
  if (args.signatures === true) cliArgs.push("--signatures");
  cliArgs.push("--", ...files);

  const res = await execCymbal(ctx, cliArgs, targetCWD);
  return formatQueryResult(res, "request fewer files per outline call");
}

export async function runInvestigate(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  args: InvestigateArgs,
): Promise<ToolOutput> {
  const symbols = validateStringList(args.symbols, "symbols", 10);
  const scope = resolveScopeArg(args.resolveScope, settings.resolveScope);
  const targetCWD = resolveTargetCWD(args.repo, ctx.cwd, ctx.workspaceRoots);
  await ensureRepoIndexed(ctx, settings, targetCWD);

  const cliArgs = ["investigate", "--resolve-scope", scope, "--", ...symbols];
  const res = await execCymbal(ctx, cliArgs, targetCWD);
  return formatQueryResult(res, "investigate fewer symbols or disambiguate with file.go:Symbol");
}

export async function runImpact(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  args: ImpactArgs,
): Promise<ToolOutput> {
  const symbols = validateStringList(args.symbols, "symbols", 10);
  const depth = clampInt(args.depth, 2, 1, 5);
  const limit = clampInt(args.limit, 50, 1, 200);
  const contextLines = clampInt(args.context, 1, 0, 5);
  const includeTests = typeof args.includeTests === "boolean" ? args.includeTests : settings.includeTestsByDefault;
  const scope = resolveScopeArg(args.resolveScope, settings.resolveScope);
  const targetCWD = resolveTargetCWD(args.repo, ctx.cwd, ctx.workspaceRoots);
  await ensureRepoIndexed(ctx, settings, targetCWD);

  const cliArgs = [
    "impact",
    "--depth", String(depth),
    "--limit", String(limit),
    "--context", String(contextLines),
    "--resolve-scope", scope,
  ];
  if (!includeTests) cliArgs.push("--no-tests");
  cliArgs.push("--", ...symbols);

  const res = await execCymbal(ctx, cliArgs, targetCWD);
  return formatQueryResult(res, "reduce depth or limit");
}

export async function runTrace(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  args: TraceArgs,
): Promise<ToolOutput> {
  const symbols = validateStringList(args.symbols, "symbols", 10);
  const depth = clampInt(args.depth, 3, 1, 5);
  const limit = clampInt(args.limit, 50, 1, 200);
  const kinds = validateTraceKinds(args.kinds);
  const scope = resolveScopeArg(args.resolveScope, settings.resolveScope);
  const targetCWD = resolveTargetCWD(args.repo, ctx.cwd, ctx.workspaceRoots);
  await ensureRepoIndexed(ctx, settings, targetCWD);

  const cliArgs = [
    "trace",
    "--depth", String(depth),
    "--limit", String(limit),
    "--kinds", kinds,
    "--resolve-scope", scope,
  ];
  if (args.includeUnresolved === true) cliArgs.push("--include-unresolved");
  cliArgs.push("--", ...symbols);

  const res = await execCymbal(ctx, cliArgs, targetCWD);
  return formatQueryResult(res, "reduce depth or limit");
}

export async function runChanged(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  args: ChangedArgs,
): Promise<ToolOutput> {
  const depth = clampInt(args.depth, 2, 1, 5);
  const limit = clampInt(args.limit, 50, 1, 200);
  const maxSymbols = clampInt(args.maxSymbols, 40, 1, 200);
  const includeTests = typeof args.includeTests === "boolean" ? args.includeTests : settings.includeTestsByDefault;
  const scope = resolveScopeArg(args.resolveScope, settings.resolveScope);
  const baseRaw = typeof args.base === "string" ? args.base.trim() : "";
  const mode: ChangedMode = args.mode ?? (baseRaw ? "base" : "unstaged");

  if (mode !== "unstaged" && mode !== "staged" && mode !== "base") {
    throw new Error(`mode must be "unstaged", "staged", or "base".`);
  }
  if (mode !== "base" && baseRaw) {
    throw new Error(`Cannot combine mode="${mode}" with base="${baseRaw}". Omit mode or set mode="base".`);
  }
  if (mode === "base" && !baseRaw) {
    throw new Error(`base git ref is required when mode is "base".`);
  }

  const targetCWD = resolveTargetCWD(args.repo, ctx.cwd, ctx.workspaceRoots);
  await ensureRepoIndexed(ctx, settings, targetCWD);

  const cliArgs = [
    "changed",
    "--depth", String(depth),
    "--limit", String(limit),
    "--max-symbols", String(maxSymbols),
    "--resolve-scope", scope,
  ];
  if (mode === "staged") {
    cliArgs.push("--staged");
  } else if (mode === "base") {
    cliArgs.push("--base", validateGitRef(baseRaw));
  }
  if (!includeTests) cliArgs.push("--no-tests");

  const res = await execCymbal(ctx, cliArgs, targetCWD);
  return formatQueryResult(res, "reduce depth, limit, or maxSymbols");
}

export async function getStatusReport(
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
  repoArg?: string,
): Promise<string> {
  const targetCWD = resolveTargetCWD(repoArg, ctx.cwd, ctx.workspaceRoots);

  let versionLine = "";
  try {
    const verRes = await execCymbal(ctx, ["version"], targetCWD, 5_000);
    if (verRes.code === 0) {
      versionLine = cleanTerminalOutput(verRes.stdout).split("\n")[0] || "cymbal (installed)";
    } else {
      versionLine = `cymbal returned exit ${verRes.code}: ${cleanTerminalOutput(verRes.stderr || verRes.stdout)}`;
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  const indexedRepos = await listIndexedRepos(ctx, targetCWD);
  const targets = repoArg
    ? [targetCWD]
    : (ctx.workspaceRoots.length > 0 ? [...new Set(ctx.workspaceRoots.map(normalizePath))] : [targetCWD]);

  const lines: string[] = [
    `CLI: ${versionLine}`,
    `Settings: autoIndex=${settings.autoIndex}, respectGitignore=${settings.respectGitignore}, includeTestsByDefault=${settings.includeTestsByDefault}, resolveScope=${settings.resolveScope}, nudge=${settings.nudge}`,
  ];
  if (settings.exclude.length > 0) {
    lines.push(`Configured excludes: ${settings.exclude.join(", ")}`);
  }
  lines.push("Workspaces:");

  let anyUnindexed = false;
  for (const ws of targets) {
    const gitRoot = await detectGitRoot(ctx, ws);
    const root = gitRoot ?? ws;
    const match = indexedRepos.find((r) => sameCanonicalPath(r.path, root));
    if (match) {
      lines.push(`- ${pathBasename(root)} (${root}): indexed — ${match.file_count} files, ${match.symbol_count} symbols`);
    } else {
      anyUnindexed = true;
      lines.push(`- ${pathBasename(root)} (${root}): not indexed`);
    }
  }

  if (anyUnindexed) {
    lines.push("Run `/cymbal index` (or `/cymbal index all`) to build the index with .gitignore exclusions.");
  }
  return lines.join("\n");
}

export async function runSlashCommand(
  rawArgs: string,
  ctx: CymbalRuntimeContext,
  settings: CymbalSettings,
): Promise<string> {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] || "status").toLowerCase();
  const rest = tokens.slice(1);

  if (sub === "help" || sub === "-h" || sub === "--help") {
    return [
      "Usage: /cymbal <status|index|reindex> [repo|all]",
      "  /cymbal status [repo]          Check cymbal CLI version, settings, and workspace index status",
      "  /cymbal index [repo|all]       Incrementally index with .gitignore and configured excludes",
      "  /cymbal reindex [repo|all]     Force a clean full rebuild of the cymbal index",
    ].join("\n");
  }

  if (sub === "status") {
    return getStatusReport(ctx, settings, rest[0]);
  }

  if (sub === "index" || sub === "reindex") {
    let force = sub === "reindex";
    const positional: string[] = [];
    for (const t of rest) {
      if (t === "--force" || t === "-f") {
        force = true;
      } else {
        positional.push(t);
      }
    }

    const repoArg = positional[0];
    const targetDirs: string[] = [];
    if (repoArg && repoArg.toLowerCase() === "all") {
      const uniqueRoots = [...new Set((ctx.workspaceRoots.length > 0 ? ctx.workspaceRoots : [ctx.cwd]).map(normalizePath))];
      targetDirs.push(...uniqueRoots);
    } else {
      targetDirs.push(resolveTargetCWD(repoArg, ctx.cwd, ctx.workspaceRoots));
    }

    const outputs: string[] = [];
    for (const dir of targetDirs) {
      const result = await indexRepository(ctx, settings, { targetCWD: dir, force });
      const excludeSummary = result.excludes.length > 0
        ? `Excludes applied: ${result.excludes.length} (${result.gitignoreExcludes} from .gitignore, ${result.configuredExcludes} configured)`
        : "Excludes applied: 0";
      outputs.push(`${result.summary}\n${excludeSummary}`);
    }
    return outputs.join("\n\n");
  }

  throw new Error(`Unknown /cymbal subcommand "${tokens[0]}". Try: /cymbal status, /cymbal index, /cymbal reindex, or /cymbal help.`);
}

export function buildSystemPrompt(workspaceRoots: readonly string[]): string {
  const lines = [
    "## Cymbal AST Navigation",
    "Local `cymbal` AST tools are active for structural code navigation across 22 languages:",
    "- `cymbal_outline`: inspect a large code file's symbols and exact line ranges before reading.",
    "- `cymbal_investigate`: fetch a symbol's source, callers/members, and 2-hop impact in one call (supports `file.go:Symbol` or `pkg.Symbol` disambiguation).",
    "- `cymbal_impact`: trace upward transitive callers before modifying shared code (defaults to production callers; pass `includeTests: true` to include tests).",
    "- `cymbal_trace`: trace downward callees to understand execution flow.",
    "- `cymbal_changed`: map current `git diff` hunks (`unstaged`, `staged`, or `base`) to affected symbols and blast radius.",
    "Boundaries: Cymbal uses AST name matching without a type checker. Keep `rg` for literal strings, regexes, config/docs files, Go implicit interface implementations, and ubiquitous names like `Close` or `String`.",
  ];
  if (workspaceRoots.length > 1) {
    const names = workspaceRoots.map(pathBasename).join(", ");
    lines.push(`Multi-repo workspace detected (${names}): pass \`repo\` to target a specific repository.`);
  }
  return lines.join("\n");
}
