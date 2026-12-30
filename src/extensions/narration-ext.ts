import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import {
  isTeaVirtualRouteModel,
  resolvePhysicalRouteModel,
} from "../core/config/routing/config.js";
import {
  buildNarrationPromptSection,
  isOpenAiResponsesApi,
  resolveNarrationVariant,
} from "../core/guard/context/narration-prompt.js";

const NARRATION_SECTION_KEY = "tea_narration";

function areAllRouteTiersOpenAiResponses(
  ctx: ExtensionContext,
  routeId: string,
  routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"],
): boolean {
  const route = routes.find((r) => r.id === routeId);
  if (!route || !ctx.modelRegistry) return false;
  const modelRefs = [...(route.economy ? [route.economy.model] : []), route.primary.model, ...route.fallback];
  return modelRefs.every((ref) => {
    const resolved = resolvePhysicalRouteModel(ref, ctx.modelRegistry);
    return resolved.ok && isOpenAiResponsesApi(resolved.model.api);
  });
}

function applyNarrationSection(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  sectionText: string | null,
): void {
  if (!systemPromptOptions) return;
  if (!sectionText) {
    if (systemPromptOptions.sections && NARRATION_SECTION_KEY in systemPromptOptions.sections) {
      delete systemPromptOptions.sections[NARRATION_SECTION_KEY];
    }
    return;
  }
  if (!systemPromptOptions.sections) systemPromptOptions.sections = {};
  systemPromptOptions.sections[NARRATION_SECTION_KEY] = sectionText;
}

export function registerNarrationExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): void {
  pi.on("before_agent_start", (event, ctx) => {
    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    const mode = effective.display.narration ?? "auto";
    const model = ctx.model as { api?: unknown; provider?: unknown; id?: unknown } | undefined;
    const allRouteTiersOpenAiResponses =
      model && isTeaVirtualRouteModel(model) && typeof model.id === "string"
        ? areAllRouteTiersOpenAiResponses(ctx, model.id, effective.routing.routes)
        : false;
    const variant = resolveNarrationVariant({
      mode,
      modelApi: model?.api,
      allRouteTiersOpenAiResponses,
    });
    applyNarrationSection(
      event.systemPromptOptions,
      variant ? buildNarrationPromptSection(variant) : null,
    );
    return undefined;
  });
}
