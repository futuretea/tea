import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ExtensionAPILike, type ExtensionContextLike, registerTeaMemoryExtension } from "@futuretea/tea-memory";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { resolveEffectiveHomeDir } from "../core/config/user-agents.js";
import { sanitizeTerminalMultilineText } from "../core/guard/terminal-sanitize.js";

const LIFECYCLE_RESET_EVENTS = new Set(["session_start", "session_tree", "session_shutdown"]);

function isTeaMemoryEnabled(cwd: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd || process.cwd(), env);
  return effective.bundledExtensions.teaMemory !== false;
}

function wrapSanitizedContext(ctx: ExtensionContext | undefined): ExtensionContextLike {
  const ui = ctx?.ui;
  return {
    cwd: ctx?.cwd,
    ...(ui
      ? {
          ui: {
            notify: (message: string, level?: "info" | "warning" | "error") => {
              ui.notify?.(sanitizeTerminalMultilineText(message), level);
            },
          },
        }
      : {}),
  };
}

export function resolveTeaMemoryDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.TEA_MEMORY_HOME?.trim() || env.TEA_MEMORY_DATA_DIR?.trim();
  if (explicit) return explicit;
  return join(resolveEffectiveHomeDir(env), ".tea-memory");
}

export function registerMemoryExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const gatedPi: ExtensionAPILike = {
    on(event, handler) {
      pi.on(event as never, ((ev: unknown, ctx: ExtensionContext) => {
        if (!LIFECYCLE_RESET_EVENTS.has(event) && !isTeaMemoryEnabled(ctx?.cwd, env)) {
          return undefined;
        }
        return handler(ev as Record<string, unknown>, wrapSanitizedContext(ctx));
      }) as never);
    },
    registerCommand(name, opts) {
      pi.registerCommand(name, {
        description: opts.description,
        ...(opts.getArgumentCompletions
          ? {
              getArgumentCompletions: (prefix: string) => {
                if (!isTeaMemoryEnabled(undefined, env)) return null;
                return (
                  opts.getArgumentCompletions?.(prefix)?.map((c) => ({
                    value: c.value,
                    label: c.label ?? c.value,
                  })) ?? null
                );
              },
            }
          : {}),
        handler: async (args, ctx) => {
          if (!isTeaMemoryEnabled(ctx?.cwd, env)) {
            ctx?.ui?.notify?.("Bundled tea-memory is disabled (bundledExtensions.teaMemory = false).", "warning");
            return;
          }
          await Promise.resolve(opts.handler(args, wrapSanitizedContext(ctx)));
        },
      });
    },
  };

  registerTeaMemoryExtension(gatedPi, {
    env,
    dataDir: resolveTeaMemoryDataDir(env),
    standbyWhenUninitialized: true,
  });
}
