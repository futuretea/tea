import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { SubagentCapability, SubagentEffort } from "../../src/core/config-schema.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelDescriptor,
  type RoutingModelRegistryLike,
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
  resolveRouteConsumerTierForSubagent,
  unwrapVirtualRouteTarget,
} from "../../src/core/config/routing/config.js";
import { resolvePromptSuggestionModel } from "../../src/core/suggestion/prompt-suggestion.js";
import type { PickerModelItem } from "../../src/core/tui/model-picker-state.js";
import {
  createEmptySessionOverrides,
  listAuthenticatedModelRefs,
  resolveEffectiveSubagentModel,
} from "../../src/extensions/subagent/subagent-overrides.js";
import {
  type ModelPickerRefresher,
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
} from "../../src/extensions/tui/model-picker-host.js";

interface TestModel extends RoutingModelDescriptor {
  readonly name: string;
  readonly authed: boolean;
}

const ECONOMY_MODEL: TestModel = {
  provider: "openai",
  id: "gpt-4.1-mini",
  name: "GPT-4.1 Mini",
  api: "openai-responses",
  reasoning: true,
  authed: true,
};

const PRIMARY_MODEL: TestModel = {
  provider: "anthropic",
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  reasoning: true,
  authed: true,
};

const EXPLICIT_PHYSICAL_MODEL: TestModel = {
  provider: "anthropic",
  id: "claude-haiku-4-5",
  name: "Claude Haiku 4.5",
  api: "anthropic-messages",
  reasoning: false,
  authed: true,
};

const UNAUTHED_MODEL: TestModel = {
  provider: "google",
  id: "gemini-2.5-pro",
  name: "Gemini 2.5 Pro",
  api: "google-generative-ai",
  reasoning: true,
  authed: false,
};

const VIRTUAL_AUTO_MODEL: TestModel = {
  provider: VIRTUAL_ROUTE_PROVIDER,
  id: "auto",
  name: "Auto Router",
  api: VIRTUAL_MODEL_API,
  reasoning: false,
  authed: true,
};

const VIRTUAL_DUAL_EFFORT_MODEL: TestModel = {
  provider: VIRTUAL_ROUTE_PROVIDER,
  id: "dual-effort",
  name: "Dual Effort Router",
  api: VIRTUAL_MODEL_API,
  reasoning: false,
  authed: true,
};

const VIRTUAL_NESTED_MODEL: TestModel = {
  provider: VIRTUAL_ROUTE_PROVIDER,
  id: "nested",
  name: "Nested Router",
  api: VIRTUAL_MODEL_API,
  reasoning: false,
  authed: true,
};

const AUTO_ROUTE: RouteDefinitionConfig = {
  id: "auto",
  name: "Auto Router",
  economy: { model: "openai/gpt-4.1-mini", effort: "low" },
  primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
  fallback: [],
  primarySkills: [],
  primaryPatterns: [],
};

const DUAL_EFFORT_ROUTE: RouteDefinitionConfig = {
  id: "dual-effort",
  name: "Dual Effort Router",
  economy: { model: "anthropic/claude-sonnet-4-6", effort: "low" },
  primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
  fallback: [],
  primarySkills: [],
  primaryPatterns: [],
};

function makeRegistry(models: readonly TestModel[]): RoutingModelRegistryLike<TestModel> {
  return {
    getAll: () => models,
    hasConfiguredAuth: (model) =>
      models.some((candidate) => candidate.provider === model.provider && candidate.id === model.id && candidate.authed),
  };
}

function makeSubagentCtx(
  sessionModel: TestModel | undefined,
  registry: RoutingModelRegistryLike<TestModel>,
): ExtensionContext {
  return {
    model: sessionModel,
    modelRegistry: registry,
  } as unknown as ExtensionContext;
}

type PromptSuggestionResolveArgs = Parameters<typeof resolvePromptSuggestionModel<TestModel>>[0] & {
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
};

type PickerModelsFn = (
  registry: unknown,
  options?: { readonly excludeVirtual?: boolean },
) => PickerModelItem[];

type PickerRefresherFn = (
  registry: unknown,
  env?: NodeJS.ProcessEnv,
  options?: { readonly excludeVirtual?: boolean },
) => ModelPickerRefresher | undefined;

type EffectiveSubagentModelArgs = Parameters<typeof resolveEffectiveSubagentModel>[0] & {
  readonly capability?: SubagentCapability;
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
};

type EffectiveSubagentModelResult =
  | { ok: true; model: unknown; thinkingLevel?: SubagentEffort }
  | { ok: false; error: string };

const resolvePromptSuggestionModelWithRoutes = (args: PromptSuggestionResolveArgs) =>
  resolvePromptSuggestionModel<TestModel>(args);

const listAuthenticatedPickerModelsWithOptions = listAuthenticatedPickerModels as PickerModelsFn;

const createModelRegistryRefresherWithOptions = createModelRegistryRefresher as PickerRefresherFn;

const resolveEffectiveSubagentModelWithRouting = (
  args: EffectiveSubagentModelArgs,
): EffectiveSubagentModelResult => resolveEffectiveSubagentModel(args) as EffectiveSubagentModelResult;

describe("subagent capability to route consumer tier mapping", () => {
  it("maps readonly capabilities to economy and mutating capabilities to primary", () => {
    expect(resolveRouteConsumerTierForSubagent("readonly")).toBe("economy");
    expect(resolveRouteConsumerTierForSubagent("readonly-shell")).toBe("economy");
    expect(resolveRouteConsumerTierForSubagent("shell")).toBe("primary");
    expect(resolveRouteConsumerTierForSubagent("write")).toBe("primary");
  });
});

describe("virtual route target unwrapping", () => {
  const registry = makeRegistry([
    ECONOMY_MODEL,
    PRIMARY_MODEL,
    EXPLICIT_PHYSICAL_MODEL,
    UNAUTHED_MODEL,
    VIRTUAL_AUTO_MODEL,
    VIRTUAL_DUAL_EFFORT_MODEL,
    VIRTUAL_NESTED_MODEL,
  ]);

  it("unwraps economy and primary tiers of a virtual session model to authenticated physical models with tier effort", () => {
    const economy = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_AUTO_MODEL,
      routes: [AUTO_ROUTE],
      consumerTier: "economy",
      registry,
    });
    expect(economy).toEqual({
      ok: true,
      model: ECONOMY_MODEL,
      thinkingLevel: "low",
      routeId: "auto",
      tier: "economy",
    });

    const primary = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_AUTO_MODEL,
      routes: [AUTO_ROUTE],
      consumerTier: "primary",
      registry,
    });
    expect(primary).toEqual({
      ok: true,
      model: PRIMARY_MODEL,
      thinkingLevel: "high",
      routeId: "auto",
      tier: "primary",
    });
  });

  it("supports same-model dual-effort routes with distinct thinking levels per consumer tier", () => {
    const economy = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_DUAL_EFFORT_MODEL,
      routes: [DUAL_EFFORT_ROUTE],
      consumerTier: "economy",
      registry,
    });
    expect(economy).toEqual({
      ok: true,
      model: PRIMARY_MODEL,
      thinkingLevel: "low",
      routeId: "dual-effort",
      tier: "economy",
    });

    const primary = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_DUAL_EFFORT_MODEL,
      routes: [DUAL_EFFORT_ROUTE],
      consumerTier: "primary",
      registry,
    });
    expect(primary).toEqual({
      ok: true,
      model: PRIMARY_MODEL,
      thinkingLevel: "high",
      routeId: "dual-effort",
      tier: "primary",
    });
  });

  it("fails closed when the referenced route id is missing", () => {
    const missingRouteModel: TestModel = {
      provider: VIRTUAL_ROUTE_PROVIDER,
      id: "missing-route",
      name: "Missing Route",
      api: VIRTUAL_MODEL_API,
      authed: true,
    };
    const result = unwrapVirtualRouteTarget({
      sessionModel: missingRouteModel,
      routes: [AUTO_ROUTE],
      consumerTier: "economy",
      registry,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toMatch(/not implemented/i);
      expect(result.error).toMatch(/missing-route|route/i);
    }
  });

  it("fails closed when the unwrapped physical model is missing or unauthenticated", () => {
    const missingTargetRoute: RouteDefinitionConfig = {
      ...AUTO_ROUTE,
      economy: { model: "openai/nonexistent-model", effort: "low" },
    };
    const missingRes = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_AUTO_MODEL,
      routes: [missingTargetRoute],
      consumerTier: "economy",
      registry,
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error).not.toMatch(/not implemented/i);
      expect(missingRes.error).toMatch(/nonexistent-model|not found/i);
    }

    const unauthedTargetRoute: RouteDefinitionConfig = {
      ...AUTO_ROUTE,
      primary: { model: "google/gemini-2.5-pro", effort: "high" },
    };
    const unauthedRes = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_AUTO_MODEL,
      routes: [unauthedTargetRoute],
      consumerTier: "primary",
      registry,
    });
    expect(unauthedRes.ok).toBe(false);
    if (!unauthedRes.ok) {
      expect(unauthedRes.error).not.toMatch(/not implemented/i);
      expect(unauthedRes.error).toMatch(/auth|google/i);
    }
  });

  it("fails closed when the route target itself is a virtual model", () => {
    const nestedVirtualRoute: RouteDefinitionConfig = {
      ...AUTO_ROUTE,
      economy: { model: "tea/nested", effort: "low" },
    };
    const result = unwrapVirtualRouteTarget({
      sessionModel: VIRTUAL_AUTO_MODEL,
      routes: [nestedVirtualRoute],
      consumerTier: "economy",
      registry,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toMatch(/not implemented/i);
      expect(result.error).toMatch(/virtual|physical/i);
    }
  });
});

describe("prompt suggestion virtual route resolution", () => {
  const registry = makeRegistry([
    ECONOMY_MODEL,
    PRIMARY_MODEL,
    EXPLICIT_PHYSICAL_MODEL,
    UNAUTHED_MODEL,
    VIRTUAL_AUTO_MODEL,
  ]);

  it("fails closed when configuredModelRef explicitly points to a virtual model", () => {
    const result = resolvePromptSuggestionModelWithRoutes({
      configuredModelRef: "tea/auto",
      sessionModel: PRIMARY_MODEL,
      registry,
      routingRoutes: [AUTO_ROUTE],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.configured).toBe(true);
      expect(result.error).toMatch(/virtual|physical/i);
    }
  });

  it("unwraps virtual sessionModel to the route economy model while letting explicit physical configuredModelRef take precedence", () => {
    const unwrapped = resolvePromptSuggestionModelWithRoutes({
      sessionModel: VIRTUAL_AUTO_MODEL,
      registry,
      routingRoutes: [AUTO_ROUTE],
    });
    expect(unwrapped).toEqual({
      ok: true,
      model: ECONOMY_MODEL,
      source: "session",
    });

    const explicit = resolvePromptSuggestionModelWithRoutes({
      configuredModelRef: "anthropic/claude-haiku-4-5",
      sessionModel: VIRTUAL_AUTO_MODEL,
      registry,
      routingRoutes: [AUTO_ROUTE],
    });
    expect(explicit).toEqual({
      ok: true,
      model: EXPLICIT_PHYSICAL_MODEL,
      source: "configured",
    });
  });

  it("fails closed when virtual sessionModel cannot be unwrapped to an authenticated physical model", () => {
    const missingRouteModel: TestModel = {
      provider: VIRTUAL_ROUTE_PROVIDER,
      id: "unknown-route",
      name: "Unknown Route",
      api: VIRTUAL_MODEL_API,
      authed: true,
    };
    const result = resolvePromptSuggestionModelWithRoutes({
      sessionModel: missingRouteModel,
      registry,
      routingRoutes: [AUTO_ROUTE],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.configured).toBe(false);
      expect(result.error).toMatch(/unknown-route|route|virtual/i);
    }
  });
});

describe("model picker and completion filtering for virtual routes", () => {
  const models: readonly TestModel[] = [
    PRIMARY_MODEL,
    ECONOMY_MODEL,
    UNAUTHED_MODEL,
    VIRTUAL_AUTO_MODEL,
  ];

  it("preserves virtual routes by default in listAuthenticatedPickerModels and excludes them when excludeVirtual is true", () => {
    const registry = makeRegistry(models);

    const mainPickerRefs = listAuthenticatedPickerModels(registry).map((item) => item.ref);
    expect(mainPickerRefs).toContain("tea/auto");
    expect(mainPickerRefs).toContain("openai/gpt-4.1-mini");
    expect(mainPickerRefs).toContain("anthropic/claude-sonnet-4-6");
    expect(mainPickerRefs).not.toContain("google/gemini-2.5-pro");

    const subagentPickerRefs = listAuthenticatedPickerModelsWithOptions(registry, {
      excludeVirtual: true,
    }).map((item) => item.ref);
    expect(subagentPickerRefs).not.toContain("tea/auto");
    expect(subagentPickerRefs).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-4.1-mini"]);
  });

  it("keeps virtual routes excluded after refreshing picker models when excludeVirtual is true", async () => {
    const registry = {
      ...makeRegistry(models),
      refresh: async () => ({ aborted: false }),
    };

    const refresher = createModelRegistryRefresherWithOptions(registry, {}, { excludeVirtual: true });
    expect(refresher).toBeDefined();
    const refreshed = await refresher!({ force: true, signal: new AbortController().signal });
    const refreshedRefs = (refreshed.models ?? []).map((item) => item.ref);
    expect(refreshedRefs).not.toContain("tea/auto");
    expect(refreshedRefs).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-4.1-mini"]);
  });

  it("excludes virtual routes from listAuthenticatedModelRefs for subagent command completions", () => {
    const registry = makeRegistry(models);

    const completionRefs = listAuthenticatedModelRefs(registry);
    expect(completionRefs).not.toContain("tea/auto");
    expect(completionRefs).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-4.1-mini"]);
  });
});

describe("effective subagent model resolution with virtual session models", () => {
  const registry = makeRegistry([
    ECONOMY_MODEL,
    PRIMARY_MODEL,
    EXPLICIT_PHYSICAL_MODEL,
    UNAUTHED_MODEL,
    VIRTUAL_AUTO_MODEL,
  ]);

  it("unwraps virtual ctx.model to economy for readonly capabilities and primary for mutating capabilities", () => {
    const ctx = makeSubagentCtx(VIRTUAL_AUTO_MODEL, registry);
    const overrides = createEmptySessionOverrides();

    for (const capability of ["readonly", "readonly-shell"] as const) {
      const resolved = resolveEffectiveSubagentModelWithRouting({
        overrides,
        ctx,
        capability,
        routingRoutes: [AUTO_ROUTE],
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.model).toEqual(ECONOMY_MODEL);
        expect(resolved.thinkingLevel).toBe("low");
      }
    }

    for (const capability of ["shell", "write"] as const) {
      const resolved = resolveEffectiveSubagentModelWithRouting({
        overrides,
        ctx,
        capability,
        routingRoutes: [AUTO_ROUTE],
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.model).toEqual(PRIMARY_MODEL);
        expect(resolved.thinkingLevel).toBe("high");
      }
    }
  });

  it("fails closed when inheriting a virtual ctx.model whose route target cannot be unwrapped", () => {
    const ctx = makeSubagentCtx(VIRTUAL_AUTO_MODEL, registry);
    const brokenRoute: RouteDefinitionConfig = {
      ...AUTO_ROUTE,
      primary: { model: "google/gemini-2.5-pro", effort: "high" },
    };

    const resolved = resolveEffectiveSubagentModelWithRouting({
      overrides: createEmptySessionOverrides(),
      ctx,
      capability: "write",
      routingRoutes: [brokenRoute],
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error).not.toMatch(/not implemented/i);
      expect(resolved.error).toMatch(/auth|google/i);
    }
  });

  it("prefers explicit physical overrides over virtual ctx.model and fails closed on explicit virtual model refs", () => {
    const ctx = makeSubagentCtx(VIRTUAL_AUTO_MODEL, registry);

    const fromDefaultOverride = resolveEffectiveSubagentModelWithRouting({
      overrides: { defaultModel: "anthropic/claude-haiku-4-5", profiles: {} },
      ctx,
      capability: "readonly",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(fromDefaultOverride).toMatchObject({ ok: true, model: EXPLICIT_PHYSICAL_MODEL });

    const fromRoleCard = resolveEffectiveSubagentModelWithRouting({
      card: { name: "reviewer", model: "anthropic/claude-haiku-4-5" },
      overrides: createEmptySessionOverrides(),
      ctx,
      capability: "readonly",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(fromRoleCard).toMatchObject({ ok: true, model: EXPLICIT_PHYSICAL_MODEL });

    const fromConfigDefault = resolveEffectiveSubagentModelWithRouting({
      configDefaultModel: "anthropic/claude-haiku-4-5",
      overrides: createEmptySessionOverrides(),
      ctx,
      capability: "write",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(fromConfigDefault).toMatchObject({ ok: true, model: EXPLICIT_PHYSICAL_MODEL });

    const virtualDefaultOverride = resolveEffectiveSubagentModelWithRouting({
      overrides: { defaultModel: "tea/auto", profiles: {} },
      ctx,
      capability: "readonly",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(virtualDefaultOverride.ok).toBe(false);
    if (!virtualDefaultOverride.ok) {
      expect(virtualDefaultOverride.error).toMatch(/virtual|physical/i);
    }

    const virtualRoleCard = resolveEffectiveSubagentModelWithRouting({
      card: { name: "reviewer", model: "tea/auto" },
      overrides: createEmptySessionOverrides(),
      ctx,
      capability: "readonly",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(virtualRoleCard.ok).toBe(false);
    if (!virtualRoleCard.ok) {
      expect(virtualRoleCard.error).toMatch(/virtual|physical/i);
    }

    const virtualRoleOverride = resolveEffectiveSubagentModelWithRouting({
      card: { name: "reviewer" },
      overrides: { profiles: { reviewer: { model: "tea/auto" } } },
      ctx,
      capability: "readonly",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(virtualRoleOverride.ok).toBe(false);
    if (!virtualRoleOverride.ok) {
      expect(virtualRoleOverride.error).toMatch(/virtual|physical/i);
    }

    const virtualConfigDefault = resolveEffectiveSubagentModelWithRouting({
      configDefaultModel: "tea/auto",
      overrides: createEmptySessionOverrides(),
      ctx,
      capability: "write",
      routingRoutes: [AUTO_ROUTE],
    });
    expect(virtualConfigDefault.ok).toBe(false);
    if (!virtualConfigDefault.ok) {
      expect(virtualConfigDefault.error).toMatch(/virtual|physical/i);
    }
  });
});
