import { definePlugin } from "@philo/plugin";
import {
  CLI_MISSING_CACHE_KEY,
  buildSystemPrompt,
  normalizeSettings,
  runChanged,
  runImpact,
  runInvestigate,
  runOutline,
  runSlashCommand,
  runTrace,
  type ChangedArgs,
  type CymbalSettings,
  type ImpactArgs,
  type InvestigateArgs,
  type OutlineArgs,
  type TraceArgs,
} from "./cymbal.ts";
import { detectToolNudge } from "./nudge.ts";

const ACTIVE_COOLDOWN_MS = 120_000;
const NUDGE_COOLDOWN_MS = 60_000;
const QUERY_DEDUP_MS = 10 * 60_000;

const REPO_PARAM = {
  type: "string",
  description: "Optional workspace repository name (root basename) or subdirectory path. Defaults to the current working directory.",
};

const RESOLVE_SCOPE_PARAM = {
  type: "string",
  enum: ["family", "same", "all"],
  description: "Cross-language symbol resolution scope: family (default), same, or all.",
};

export default definePlugin<CymbalSettings>({
  prompts: {
    load(ctx) {
      return buildSystemPrompt(ctx.workspaceRoots);
    },
  },

  tools: {
    outline: {
      description: "List AST symbols and exact line ranges defined in one or more source files.",
      snippet: "Inspect file symbol skeletons and exact line ranges with {tool} before reading large files.",
      guidance: [
        "Use {tool} on large unfamiliar code files to get symbol names and line ranges before targeted reads.",
      ],
      recovery: "idempotent_replay",
      parallel: true,
      timeoutMs: 180_000,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["files"],
        properties: {
          files: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string" },
            description: "Source file paths (repo-relative or absolute) to outline.",
          },
          signatures: {
            type: "boolean",
            description: "Include full parameter and return signatures.",
          },
          repo: REPO_PARAM,
        },
      },
      async execute(args: OutlineArgs, call) {
        return runOutline(call, normalizeSettings(call.settings), args);
      },
    },

    investigate: {
      description: "Kind-adaptive symbol lookup returning source code, callers or members, and 2-hop impact in one call.",
      snippet: "Inspect a symbol's definition, callers/members, and shallow impact in one call with {tool}.",
      guidance: [
        "Use {tool} for domain-specific symbols (supports file.go:Symbol disambiguation); keep rg for ubiquitous names like Close or String and Go implicit interfaces.",
      ],
      recovery: "idempotent_replay",
      parallel: true,
      timeoutMs: 180_000,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["symbols"],
        properties: {
          symbols: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string" },
            description: "Symbol names to investigate (supports file.go:Symbol or pkg.Symbol disambiguation).",
          },
          resolveScope: RESOLVE_SCOPE_PARAM,
          repo: REPO_PARAM,
        },
      },
      async execute(args: InvestigateArgs, call) {
        return runInvestigate(call, normalizeSettings(call.settings), args);
      },
    },

    impact: {
      description: "Upward transitive caller analysis showing what is impacted if one or more symbols change.",
      snippet: "Trace upward transitive callers before refactoring shared symbols with {tool}.",
      guidance: [
        "Use {tool} before modifying shared functions or types to inspect production callers; set includeTests=true to also include test callers.",
      ],
      recovery: "idempotent_replay",
      parallel: true,
      timeoutMs: 180_000,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["symbols"],
        properties: {
          symbols: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string" },
            description: "Symbol names to trace upward.",
          },
          depth: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "Maximum call-chain depth (1-5, default 2).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum callers per symbol (1-200, default 50).",
          },
          includeTests: {
            type: "boolean",
            description: "Include callers in test files (defaults to plugin setting includeTestsByDefault, normally false).",
          },
          context: {
            type: "integer",
            minimum: 0,
            maximum: 5,
            description: "Lines of surrounding code context per call site (0-5, default 1).",
          },
          resolveScope: RESOLVE_SCOPE_PARAM,
          repo: REPO_PARAM,
        },
      },
      async execute(args: ImpactArgs, call) {
        return runImpact(call, normalizeSettings(call.settings), args);
      },
    },

    trace: {
      description: "Downward call graph traversal showing what one or more symbols call transitively.",
      snippet: "Trace downward call chains from a symbol with {tool} to map execution flow.",
      guidance: [
        "Use {tool} to follow downward call chains across files; set includeUnresolved=true only when you also need stdlib or third-party callees.",
      ],
      recovery: "idempotent_replay",
      parallel: true,
      timeoutMs: 180_000,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["symbols"],
        properties: {
          symbols: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string" },
            description: "Root symbol names to trace downward.",
          },
          depth: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "Maximum traversal depth (1-5, default 3).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum callee edges per symbol (1-200, default 50).",
          },
          kinds: {
            type: "string",
            description: "Comma-separated ref kinds to follow: call, use, implements (default call).",
          },
          includeUnresolved: {
            type: "boolean",
            description: "Include external, stdlib, or unresolved callees.",
          },
          resolveScope: RESOLVE_SCOPE_PARAM,
          repo: REPO_PARAM,
        },
      },
      async execute(args: TraceArgs, call) {
        return runTrace(call, normalizeSettings(call.settings), args);
      },
    },

    changed: {
      description: "Map the current git diff (unstaged, staged, or against a base ref) to touched AST symbols and their caller impact.",
      snippet: "Check symbols touched by the current git diff and their blast radius with {tool}.",
      guidance: [
        "Use {tool} before wrapping up edits or during review to inspect changed symbols and downstream production impact.",
      ],
      recovery: "idempotent_replay",
      parallel: true,
      timeoutMs: 180_000,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: {
            type: "string",
            enum: ["unstaged", "staged", "base"],
            description: "Diff mode: unstaged (default), staged (index vs HEAD), or base (working tree vs base ref).",
          },
          base: {
            type: "string",
            description: "Git ref (branch, tag, or SHA) to diff against when mode is base.",
          },
          depth: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "Maximum impact depth per changed symbol (1-5, default 2).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum callers per changed symbol (1-200, default 50).",
          },
          maxSymbols: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum changed symbols to analyze (1-200, default 40).",
          },
          includeTests: {
            type: "boolean",
            description: "Include callers in test files (defaults to plugin setting includeTestsByDefault, normally false).",
          },
          resolveScope: RESOLVE_SCOPE_PARAM,
          repo: REPO_PARAM,
        },
      },
      async execute(args: ChangedArgs, call) {
        return runChanged(call, normalizeSettings(call.settings), args);
      },
    },
  },

  commands: {
    cymbal: {
      description: "Inspect cymbal index status or rebuild the index with .gitignore exclusions",
      argumentHint: "[status|index|reindex] [repo|all]",
      timeoutMs: 180_000,
      async run(args, ctx) {
        return runSlashCommand(args, ctx, normalizeSettings(ctx.settings));
      },
    },
  },

  toolHooks: {
    afterResult(event, ctx) {
      const sessionKey = event.sessionId || ctx.sessionId || "default";
      if (event.toolName.startsWith("cymbal_")) {
        ctx.cache.set(`cymbal_active:${sessionKey}`, true, { ttlMs: ACTIVE_COOLDOWN_MS });
        return;
      }

      const settings = normalizeSettings(ctx.settings);
      if (!settings.nudge) return;
      if (ctx.cache.get<boolean>(CLI_MISSING_CACHE_KEY)) return;
      if (ctx.cache.get<boolean>(`cymbal_active:${sessionKey}`)) return;
      if (ctx.cache.get<boolean>(`cymbal_nudge_cd:${sessionKey}`)) return;

      const detection = detectToolNudge(event);
      if (!detection) return;

      const queryKey = `cymbal_nudge_q:${sessionKey}:${detection.query.toLowerCase()}`;
      if (ctx.cache.get<boolean>(queryKey)) return;

      ctx.cache.set(`cymbal_nudge_cd:${sessionKey}`, true, { ttlMs: NUDGE_COOLDOWN_MS });
      ctx.cache.set(queryKey, true, { ttlMs: QUERY_DEDUP_MS });

      return {
        text: `${event.text}\n\n${detection.hint}`,
      };
    },
  },
});
