import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  resolveEffectiveTranslateShortcuts,
  resolveGlobalTranslateConfigSync,
} from "../../../core/tui/translate/config.js";
import { registerTranslateCommands } from "./commands.js";
import {
  TRANSLATE_WIDGET_KEY,
  TranslateController,
  type TranslateControllerDeps,
} from "./controller.js";

export { TRANSLATE_WIDGET_KEY, TranslateController, type TranslateControllerDeps };
export { TeaTranslatePanel, openTranslatePanel } from "./panel-host.js";

export interface TranslateExtensionHandle {
  readonly controller: TranslateController;
  readonly isEnabled: (ctx?: ExtensionContext | null) => boolean;
  readonly translateReplyText: (
    ctx: ExtensionContext,
    args: { readonly text: string; readonly messageId?: string },
  ) => Promise<void>;
}

function registerShortcutList(
  pi: ExtensionAPI,
  keys: readonly string[],
  description: string,
  handler: Parameters<ExtensionAPI["registerShortcut"]>[1]["handler"],
): void {
  if (typeof pi.registerShortcut !== "function") return;
  for (const key of keys) {
    try {
      pi.registerShortcut(key as Parameters<ExtensionAPI["registerShortcut"]>[0], {
        description,
        handler,
      });
    } catch (err) {
      void err;
    }
  }
}

export function registerTranslateExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  deps: TranslateControllerDeps = {},
): TranslateExtensionHandle {
  const controller = new TranslateController(pi, env, deps);
  const initialConfig = resolveGlobalTranslateConfigSync(resolveTeaHome(env), env);

  if (initialConfig.enabled) {
    const shortcuts = resolveEffectiveTranslateShortcuts(initialConfig);
    registerShortcutList(pi, shortcuts.translate, "Translate current draft or open /tr panel", (ctx) => {
      void controller.translateDraft(ctx, { openPanelIfEmpty: true });
    });
    registerShortcutList(pi, shortcuts.toggleRaw, "Toggle translated vs original draft (/tr raw)", (ctx) => {
      controller.toggleRawDraft(ctx);
    });
  }

  registerTranslateCommands(pi, controller, env);

  pi.on("session_start", (_event, ctx) => controller.onSessionStart(ctx));
  pi.on("session_tree", (_event, ctx) => controller.onSessionTree(ctx));
  pi.on("ui_prompt_start", () => controller.onUiPromptStart());
  pi.on("ui_prompt_end", () => controller.onUiPromptEnd());
  pi.on("before_agent_start", () => controller.onUserSubmitted());
  pi.on("input", (event) => {
    const text = typeof (event as { text?: unknown } | undefined)?.text === "string"
      ? ((event as { text: string }).text).trimStart().toLowerCase()
      : "";
    if (!/^\/(?:tr|translate)(?:\s|$)/.test(text)) {
      controller.onUserSubmitted();
    }
    return { action: "continue" as const };
  });
  pi.on("session_shutdown", (_event, ctx) => controller.onSessionShutdown(ctx));

  return {
    controller,
    isEnabled: (ctx) => controller.isEnabled(ctx),
    translateReplyText: (ctx, args) => controller.translateReplyText(ctx, args),
  };
}
