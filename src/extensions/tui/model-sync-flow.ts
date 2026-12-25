import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type SyncTemplateModel,
  type SyncedModelDefinition,
  diffSyncedModels,
  fetchProviderRemoteModels,
  persistSyncedModelsToFile,
  resolveProviderModelsEndpoint,
  selectSyncTemplateModel,
} from "../../core/config/model-catalog-sync.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { listAuthenticatedPickerModels } from "./model-picker-host.js";

const REFRESH_TIMEOUT_MS = 15_000;

export type ParsedModelSubcommand =
  | { readonly kind: "picker"; readonly query?: string }
  | { readonly kind: "refresh" }
  | { readonly kind: "sync"; readonly provider?: string };

export function parseModelSubcommand(rawQuery: string | undefined): ParsedModelSubcommand {
  const trimmed = rawQuery?.trim() ?? "";
  if (!trimmed) return { kind: "picker" };
  const tokens = trimmed.split(/\s+/);
  const head = (tokens[0] ?? "").toLowerCase();
  if (head === "refresh" && tokens.length === 1) return { kind: "refresh" };
  if (head === "sync" && tokens.length <= 2) {
    const provider = tokens[1]?.trim();
    return provider ? { kind: "sync", provider } : { kind: "sync" };
  }
  return { kind: "picker", query: trimmed };
}

interface NotifySelectUi {
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

interface RefreshableRegistry {
  getAll?: () => ReadonlyArray<unknown>;
  getError?: () => string | undefined;
  hasConfiguredAuth?: (model: unknown) => boolean;
  refresh?: (opts?: {
    force?: boolean;
    providers?: string[];
    allowNetwork?: boolean;
    signal?: AbortSignal;
  }) => Promise<{ aborted?: boolean; errors?: ReadonlyMap<string, unknown> } | undefined>;
  getApiKeyAndHeaders?: (model: unknown) => Promise<{
    ok: boolean;
    apiKey?: string;
    headers?: Record<string, string>;
    baseUrl?: string;
    error?: string;
  }>;
}

interface SyncableProviderGroup {
  readonly provider: string;
  readonly baseUrl: string;
  readonly existingIds: Set<string>;
  readonly template: SyncTemplateModel;
  readonly templateRaw: unknown;
}

function sanitizeSyncText(text: string): string {
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(text).text);
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): boolean {
  try {
    (ctx.ui as NotifySelectUi | undefined)?.notify?.(sanitizeSyncText(message), level);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

function readTrimmedString(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readInputModalities(raw: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const filtered = raw.filter((v): v is "text" | "image" => v === "text" || v === "image");
  return filtered.length > 0 ? filtered : undefined;
}

function toTemplateModel(rec: Record<string, unknown>): SyncTemplateModel {
  const baseUrl = readTrimmedString(rec, "baseUrl");
  const api = readTrimmedString(rec, "api");
  const name = readTrimmedString(rec, "name");
  const thinkingLevelMap = readPlainObject(rec.thinkingLevelMap) as SyncTemplateModel["thinkingLevelMap"] | undefined;
  const input = readInputModalities(rec.input);
  const compat = readPlainObject(rec.compat);
  return {
    id: String(rec.id).trim(),
    provider: String(rec.provider).trim(),
    ...(baseUrl ? { baseUrl } : {}),
    ...(api ? { api } : {}),
    ...(name ? { name } : {}),
    ...(typeof rec.reasoning === "boolean" ? { reasoning: rec.reasoning } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(input ? { input } : {}),
    ...(typeof rec.contextWindow === "number" ? { contextWindow: rec.contextWindow } : {}),
    ...(typeof rec.maxTokens === "number" ? { maxTokens: rec.maxTokens } : {}),
    ...(compat ? { compat } : {}),
  };
}

function groupAuthenticatedModels(
  registry: RefreshableRegistry,
): Map<string, Array<{ template: SyncTemplateModel; raw: unknown }>> {
  const grouped = new Map<string, Array<{ template: SyncTemplateModel; raw: unknown }>>();
  for (const item of registry.getAll?.() ?? []) {
    const rec = readPlainObject(item);
    if (!rec || typeof rec.provider !== "string" || typeof rec.id !== "string") continue;
    if (typeof registry.hasConfiguredAuth === "function" && !registry.hasConfiguredAuth(item)) continue;
    const template = toTemplateModel(rec);
    if (!template.provider || !template.id) continue;
    const list = grouped.get(template.provider) ?? [];
    list.push({ template, raw: item });
    grouped.set(template.provider, list);
  }
  return grouped;
}

function collectSyncableProviders(registry: RefreshableRegistry | undefined): SyncableProviderGroup[] {
  if (!registry || typeof registry.getAll !== "function") return [];
  const out: SyncableProviderGroup[] = [];
  for (const [provider, entries] of groupAuthenticatedModels(registry).entries()) {
    const withUrl = entries.filter((e) => e.template.baseUrl && resolveProviderModelsEndpoint(e.template.baseUrl).ok);
    if (withUrl.length === 0) continue;
    const chosen = selectSyncTemplateModel(withUrl.map((e) => e.template)) ?? withUrl[0]!.template;
    const chosenEntry = withUrl.find((e) => e.template.id === chosen.id) ?? withUrl[0]!;
    out.push({
      provider,
      baseUrl: chosen.baseUrl!,
      existingIds: new Set(entries.map((e) => e.template.id)),
      template: chosen,
      templateRaw: chosenEntry.raw,
    });
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

function formatContextShort(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function formatHostHint(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "[invalid url]";
  }
}

function formatCandidateOption(model: SyncedModelDefinition): string {
  const safeId = sanitizeTerminalInlineText(model.id);
  const safeName = sanitizeTerminalInlineText(model.name);
  const details = [
    safeName !== safeId ? safeName : undefined,
    formatContextShort(model.contextWindow),
    model.reasoning ? "reasoning" : undefined,
  ].filter(Boolean);
  return details.length > 0 ? `${safeId} (${details.join(" · ")})` : safeId;
}

async function resolveTargetSyncProvider(
  ctx: ExtensionContext,
  providers: readonly SyncableProviderGroup[],
  providerArg: string | undefined,
  signal: AbortSignal,
): Promise<SyncableProviderGroup | undefined> {
  if (providerArg) {
    const needle = providerArg.toLowerCase();
    const hit = providers.find((p) => p.provider.toLowerCase() === needle);
    if (!hit) {
      const available = providers.map((p) => p.provider).join(", ");
      notify(ctx, `Provider "${providerArg}" not found or has no HTTP baseUrl. Available: ${available}.`, "warning");
    }
    return hit;
  }
  const ui = ctx.ui as NotifySelectUi | undefined;
  if (typeof ui?.select !== "function") {
    notify(ctx, `Specify a provider: /model sync <provider> (available: ${providers.map((p) => p.provider).join(", ")})`, "info");
    return undefined;
  }
  const options = providers.map((p) => `${p.provider} (${p.existingIds.size} models · ${formatHostHint(p.baseUrl)})`);
  const picked = await ui.select("Sync new models from provider /v1/models", options, { signal });
  if (!picked || signal.aborted) return undefined;
  const idx = options.indexOf(picked);
  return idx >= 0 ? providers[idx] : undefined;
}

async function promptModelsToPersist(
  ctx: ExtensionContext,
  provider: string,
  added: readonly SyncedModelDefinition[],
  signal: AbortSignal,
): Promise<SyncedModelDefinition[] | undefined> {
  const ui = ctx.ui as NotifySelectUi | undefined;
  if (typeof ui?.select !== "function") return undefined;

  const cancelLabel = "Cancel";
  if (added.length === 1) {
    const only = added[0]!;
    const addLabel = `Add ${formatCandidateOption(only)} to models.json`;
    const chosen = await ui.select(`Found 1 new model on ${provider}`, [addLabel, cancelLabel], { signal });
    if (signal.aborted || chosen !== addLabel) return undefined;
    return [only];
  }

  const allLabel = `Add all ${added.length} new models to models.json`;
  const itemLabels = added.map((m) => `Add ${formatCandidateOption(m)}`);
  const chosen = await ui.select(
    `Found ${added.length} new models on ${provider}`,
    [allLabel, ...itemLabels, cancelLabel],
    { signal },
  );
  if (!chosen || signal.aborted || chosen === cancelLabel) return undefined;
  if (chosen === allLabel) return [...added];
  const idx = itemLabels.indexOf(chosen);
  return idx >= 0 && added[idx] ? [added[idx]!] : undefined;
}

export async function runModelRefreshFlow(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, env, signal } = params;
  if (env.PI_OFFLINE) {
    notify(ctx, "Offline mode (PI_OFFLINE is set); skipped remote model catalog refresh.", "warning");
    return;
  }
  const reg = ctx.modelRegistry as unknown as RefreshableRegistry | undefined;
  if (typeof reg?.refresh !== "function") {
    notify(ctx, "Model registry does not support remote catalog refresh.", "warning");
    return;
  }

  const before = listAuthenticatedPickerModels(ctx.modelRegistry).length;
  notify(ctx, "Refreshing model catalogs (bypassing 4h cache)…", "info");
  const combined = AbortSignal.any([signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
  try {
    const res = await reg.refresh({ force: true, signal: combined });
    if (signal.aborted) return;
    const after = listAuthenticatedPickerModels(ctx.modelRegistry).length;
    if (res?.aborted) {
      notify(ctx, `Model refresh timed out; ${after} cached models available.`, "warning");
      return;
    }
    const delta = after - before;
    const deltaText = delta > 0 ? ` (+${delta} new)` : "";
    const errProviders = res?.errors instanceof Map ? [...res.errors.keys()] : [];
    if (errProviders.length > 0) {
      notify(
        ctx,
        `Refreshed catalogs (${after} models${deltaText}), with errors for: ${errProviders.join(", ")}.`,
        "warning",
      );
      return;
    }
    notify(ctx, `Refreshed model catalogs: ${after} authenticated models available${deltaText}.`, "info");
  } catch (err) {
    if (!signal.aborted) {
      notify(ctx, `Model catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
    }
  }
}

async function resolveSyncRequestAuth(
  reg: RefreshableRegistry | undefined,
  target: SyncableProviderGroup,
): Promise<
  | { readonly ok: true; readonly apiKey?: string; readonly headers?: Record<string, string>; readonly baseUrl: string }
  | { readonly ok: false; readonly error: string }
> {
  if (typeof reg?.getApiKeyAndHeaders !== "function") {
    return { ok: true, baseUrl: target.baseUrl };
  }
  const auth = await reg.getApiKeyAndHeaders(target.templateRaw);
  if (!auth.ok) {
    return { ok: false, error: auth.error ?? "unauthenticated" };
  }
  return {
    ok: true,
    apiKey: auth.apiKey,
    headers: auth.headers,
    baseUrl: auth.baseUrl ?? target.baseUrl,
  };
}

async function reloadSyncedProvider(
  reg: RefreshableRegistry | undefined,
  provider: string,
  signal: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error?: string }> {
  if (typeof reg?.refresh !== "function") return { ok: false };
  try {
    const res = await reg.refresh({ providers: [provider], allowNetwork: false, signal });
    if (res?.aborted) return { ok: false, error: "reload aborted" };
    if (res?.errors instanceof Map && res.errors.size > 0) {
      const errDetail = [...res.errors.keys()].join(", ");
      return { ok: false, error: `provider error (${errDetail})` };
    }
    const regErr = typeof reg.getError === "function" ? reg.getError() : undefined;
    if (regErr) return { ok: false, error: regErr };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function persistAndReloadSyncedModels(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  reg: RefreshableRegistry | undefined;
  target: ReturnType<typeof collectSyncableProviders>[number];
  selected: readonly ReturnType<typeof diffSyncedModels>[number][];
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, env, reg, target, selected, signal } = params;
  const saved = await persistSyncedModelsToFile(resolveTeaHome(env), {
    provider: target.provider,
    baseUrl: target.baseUrl,
    api: target.template.api,
    models: selected,
  });
  if (signal.aborted) return;
  if (!saved.ok) {
    notify(ctx, `Failed to update models.json: ${saved.error}`, "warning");
    return;
  }

  const reloaded = await reloadSyncedProvider(reg, target.provider, signal);
  if (signal.aborted) return;
  if (!reloaded.ok) {
    const detail = reloaded.error ? `: ${reloaded.error}` : "";
    notify(
      ctx,
      `Synced ${saved.addedIds.join(", ")} for ${target.provider} -> ${saved.modelsPath}, but reload did not complete${detail} (run /reload).`,
      "warning",
    );
    return;
  }
  notify(ctx, `Synced ${saved.addedIds.join(", ")} for ${target.provider} -> ${saved.modelsPath} (ready in /model).`, "info");
}

export async function runModelSyncFlow(params: {
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  providerArg?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const { ctx, env, providerArg, signal, fetchImpl } = params;
  if (env.PI_OFFLINE) {
    notify(ctx, "Offline mode (PI_OFFLINE is set); cannot sync remote provider models.", "warning");
    return;
  }
  const reg = ctx.modelRegistry as unknown as RefreshableRegistry | undefined;
  const providers = collectSyncableProviders(reg);
  if (providers.length === 0) {
    notify(ctx, "No authenticated providers with an HTTP(S) baseUrl found to sync.", "warning");
    return;
  }

  const target = await resolveTargetSyncProvider(ctx, providers, providerArg, signal);
  if (!target || signal.aborted) return;

  const auth = await resolveSyncRequestAuth(reg, target);
  if (signal.aborted) return;
  if (!auth.ok) {
    notify(ctx, `Cannot resolve credentials for ${target.provider}: ${auth.error}`, "warning");
    return;
  }

  notify(ctx, `Fetching models from ${target.provider} (${formatHostHint(auth.baseUrl)})…`, "info");
  const fetched = await fetchProviderRemoteModels({
    provider: target.provider,
    baseUrl: auth.baseUrl,
    apiKey: auth.apiKey,
    headers: auth.headers,
    signal,
    fetchImpl,
  });
  if (signal.aborted) return;
  if (!fetched.ok) {
    notify(ctx, `Failed to fetch models from ${target.provider}: ${fetched.error}`, "warning");
    return;
  }

  const added = diffSyncedModels(fetched.models, target.existingIds, target.template);
  if (added.length === 0) {
    notify(ctx, `${target.provider} is already up to date (${fetched.models.length} remote models checked).`, "info");
    return;
  }

  const selected = await promptModelsToPersist(ctx, target.provider, added, signal);
  if (!selected || selected.length === 0 || signal.aborted) return;
  await persistAndReloadSyncedModels({ ctx, env, reg, target, selected, signal });
}
