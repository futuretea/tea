import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition, ToolExposure } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import {
  type NativeMcpExposure,
  type NativeMcpServerEntry,
  getEffectiveMcpToolExposure,
} from "../../../core/config/mcp/config.js";
import type {
  McpCallToolWireResult,
  McpReadResourceResult,
  McpToolSchemaItem,
  TeaMcpStdioClient,
} from "../../../core/config/mcp/stdio-client.js";
import { truncateHeadTail } from "../../../core/guard/output-truncation.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";

export type ManagedMcpState =
  | "starting"
  | "connecting"
  | "connected"
  | "needs-auth"
  | "disconnected"
  | "failed"
  | "disabled";

export interface ManagedMcpServer {
  entry: NativeMcpServerEntry;
  sessionName: string;
  state: ManagedMcpState;
  error?: string;
  hint?: string;
  authGrant?: string;
  authProvider?: string;
  authServerUrl?: string;
  authOriginFallback?: boolean;
  tools: McpToolSchemaItem[];
  instructions?: string;
  hasResources: boolean;
  client?: TeaMcpStdioClient;
  ready?: Promise<void>;
  attempt?: symbol;
}

const MAX_MODEL_TEXT_BYTES = 20_480;
const MAX_SERVERS_SECTION_CHARS = 4_096;
const MAX_SERVER_DESC_CHARS = 250;
const CODEMODE_TOOL_NAME = "codemode";
const TOOL_SEARCH_TOOL_NAME = "tool_search";
const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
const LIST_MCP_RESOURCE_TEMPLATES_TOOL = "list_mcp_resource_templates";
const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";
const DECLARABLE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const CALL_TOOL_OUTPUT_SCHEMA = Type.Object(
  {
    content: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    structuredContent: Type.Optional(Type.Unknown()),
    isError: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);

const LIST_RESOURCES_PARAMS = Type.Object({
  server: Type.Optional(Type.String({ description: "Optional MCP server name to filter resources." })),
});

const READ_RESOURCE_PARAMS = Type.Object({
  server: Type.String({ description: "MCP server name that owns the resource." }),
  uri: Type.String({ description: "Resource URI to read." }),
});

function sanitizeIdentifier(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return clean || "mcp";
}

export function createMcpNamespaceName(server: string): string {
  return `mcp__${sanitizeIdentifier(server)}`;
}

export function createMcpToolName(
  server: string,
  tool: string,
  hasCollision: (candidate: string) => boolean,
): string {
  const base = `mcp__${sanitizeIdentifier(server)}__${sanitizeIdentifier(tool)}`;
  if (!hasCollision(base)) return base;
  const suffix = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 6);
  return `${base}_${suffix}`;
}

export function isMcpInputSchemaDeclarable(schema: Record<string, unknown> | undefined): boolean {
  if (!schema || typeof schema !== "object") return true;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return true;
  for (const key of Object.keys(props as Record<string, unknown>)) {
    if (!DECLARABLE_KEY_RE.test(key)) return false;
  }
  return true;
}

export function isDemotedToCodemode(entry: NativeMcpServerEntry, tool: McpToolSchemaItem): boolean {
  return getEffectiveMcpToolExposure(entry.config, tool.name) === "direct" && !isMcpInputSchemaDeclarable(tool.inputSchema);
}

/**
 * Maps MCP exposure to Pi 1.9.1 `ToolExposure`. Both `codemode` and `deferred`
 * register as `"deferred"` so Pi's `createCodemodeSection` lists only their
 * namespace rather than dumping full per-tool declarations into the prompt.
 */
export function toPiToolExposure(exposure: NativeMcpExposure): ToolExposure {
  return exposure === "codemode" ? "deferred" : exposure;
}

function normalizeMcpInputSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const hasType = typeof schema.type === "string";
  const hasProps = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties);
  return {
    ...schema,
    ...(hasType ? {} : { type: "object" }),
    ...(hasProps ? {} : { properties: {} }),
  };
}

function truncateModelTextWithSpill(
  text: string,
  spillPrefix: string,
): { readonly text: string; readonly fullOutputPath?: string } {
  const res = truncateHeadTail(text, {
    maxChars: MAX_MODEL_TEXT_BYTES,
    headRatio: 0.5,
    spillPrefix: `tea-mcp-${sanitizeIdentifier(spillPrefix)}`,
  });
  return {
    text: res.text,
    ...(res.fullOutputPath ? { fullOutputPath: res.fullOutputPath } : {}),
  };
}

function convertResourceBlock(
  rawResource: unknown,
): { type: "text"; text: string } {
  const res = (rawResource && typeof rawResource === "object" ? rawResource : {}) as {
    uri?: string;
    text?: string;
    mimeType?: string;
  };
  if (typeof res.text === "string") {
    return { type: "text", text: res.uri ? `[${res.uri}]\n${res.text}` : res.text };
  }
  return { type: "text", text: `[Binary resource ${res.uri ?? ""} (${res.mimeType ?? "application/octet-stream"})]` };
}

function convertContentBlock(
  block: Record<string, unknown>,
  server: string,
): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  if (block.type === "text" && typeof block.text === "string") {
    return [{ type: "text", text: block.text }];
  }
  if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
    return [{ type: "image", data: block.data, mimeType: block.mimeType }];
  }
  if (block.type === "resource_link" && typeof block.uri === "string") {
    const name = typeof block.name === "string" ? ` (${block.name})` : "";
    return [{ type: "text", text: `Resource link${name}: ${block.uri} (use ${READ_MCP_RESOURCE_TOOL} with server="${server}")` }];
  }
  if (block.type === "resource" && block.resource && typeof block.resource === "object") {
    return [convertResourceBlock(block.resource)];
  }
  return [{ type: "text", text: JSON.stringify(block) }];
}

export function convertMcpCallToolResult(
  server: string,
  tool: string,
  wire: McpCallToolWireResult,
): {
  readonly content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  readonly details: { readonly server: string; readonly tool: string; readonly fullOutputPath?: string };
  readonly structuredContent: unknown;
  readonly isError?: boolean;
} {
  const rawBlocks = Array.isArray(wire.content) ? wire.content : [];
  const converted = rawBlocks.flatMap((b) => convertContentBlock(b, server));
  if (converted.length === 0 && wire.structuredContent !== undefined) {
    converted.push({ type: "text", text: JSON.stringify(wire.structuredContent, null, 2) });
  }
  if (converted.length === 0) {
    converted.push({ type: "text", text: wire.isError ? `MCP tool "${server}/${tool}" failed.` : "(empty result)" });
  }

  let fullOutputPath: string | undefined;
  const totalTextChars = converted.reduce((acc, item) => acc + (item.type === "text" ? item.text.length : 0), 0);
  let bounded = converted;
  if (totalTextChars > MAX_MODEL_TEXT_BYTES) {
    const combinedText = converted
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text)
      .join("\n\n");
    const tr = truncateModelTextWithSpill(combinedText, `${server}_${tool}`);
    fullOutputPath = tr.fullOutputPath;
    const images = converted.filter((item) => item.type === "image");
    bounded = [{ type: "text", text: tr.text }, ...images];
  }

  const cleanWire = {
    ...(wire.content !== undefined ? { content: wire.content } : {}),
    ...(wire.structuredContent !== undefined ? { structuredContent: wire.structuredContent } : {}),
    ...(wire.isError !== undefined ? { isError: wire.isError } : {}),
  };

  return {
    content: bounded,
    details: { server, tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
    structuredContent: cleanWire,
    ...(wire.isError ? { isError: true } : {}),
  };
}

function summarizeServerDescription(entry: NativeMcpServerEntry, instructions?: string): string {
  const raw = entry.config.description?.trim() || instructions?.trim() || "";
  if (!raw) return "";
  const oneLine = sanitizeTerminalInlineText(raw.split(/\r?\n/, 1)[0] ?? "");
  return oneLine.length > MAX_SERVER_DESC_CHARS ? `${oneLine.slice(0, MAX_SERVER_DESC_CHARS - 1)}…` : oneLine;
}

export function renderMcpServersPromptSection(servers: readonly ManagedMcpServer[]): string | undefined {
  const listed = servers
    .filter((s) => {
      if (s.entry.config.enabled === false) return false;
      const exps = new Set([s.entry.config.exposure ?? "codemode", ...Object.values(s.entry.config.toolExposure ?? {})]);
      return exps.has("codemode") || exps.has("deferred");
    })
    .sort((a, b) => a.entry.name.localeCompare(b.entry.name));
  if (listed.length === 0) return undefined;

  const reaches = listed.map((s) => {
    const exps = new Set([s.entry.config.exposure ?? "codemode", ...Object.values(s.entry.config.toolExposure ?? {})]);
    return exps.has("codemode") ? "codemode" : "tool_search";
  });
  const reachSet = new Set(reaches);
  let intro = "MCP servers whose tools are not declared to you.";
  if (reachSet.has("codemode")) intro += " Call the tools of `codemode` servers from codemode scripts.";
  if (reachSet.has("tool_search")) intro += " Load the tools of `tool_search` servers with `tool_search`.";

  const lines = [intro];
  let usedChars = intro.length;
  for (let i = 0; i < listed.length; i += 1) {
    const srv = listed[i]!;
    const head = `- ${createMcpNamespaceName(srv.entry.name)} (${reaches[i]})`;
    const summary = summarizeServerDescription(srv.entry, srv.instructions);
    const line = summary ? `${head}: ${summary}` : head;
    if (usedChars + 1 + line.length > MAX_SERVERS_SECTION_CHARS - 80) {
      const rem = listed.length - i;
      lines.push(`- … ${rem} more server${rem === 1 ? "" : "s"}; find their tools with api()`);
      break;
    }
    lines.push(line);
    usedChars += 1 + line.length;
  }
  return lines.join("\n");
}

export interface McpToolRegistryState {
  readonly toolOwners: Map<string, string>;
  readonly serverTools: Map<string, Set<string>>;
  readonly definitions: Map<string, ToolDefinition<TSchema, unknown>>;
  resourceToolsExposure?: ToolExposure;
}

export function createMcpToolRegistryState(): McpToolRegistryState {
  return {
    toolOwners: new Map(),
    serverTools: new Map(),
    definitions: new Map(),
  };
}

function buildMcpToolAnnotations(
  raw: McpToolSchemaItem["annotations"],
): Record<string, boolean> | undefined {
  if (!raw) return undefined;
  const ann: Record<string, boolean> = {};
  if (typeof raw.readOnlyHint === "boolean") ann.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === "boolean") ann.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === "boolean") ann.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === "boolean") ann.openWorldHint = raw.openWorldHint;
  return Object.keys(ann).length > 0 ? ann : undefined;
}

function buildMcpToolDefinition(params: {
  readonly registeredName: string;
  readonly server: ManagedMcpServer;
  readonly tool: McpToolSchemaItem;
  readonly namespace: { readonly name: string; readonly aliases: string[]; readonly description?: string; readonly instructions?: string };
  readonly callTool: (serverName: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<McpCallToolWireResult>;
}): ToolDefinition<TSchema, unknown> {
  const { registeredName, server, tool, namespace, callTool } = params;
  const serverName = server.entry.name;
  const effectiveExposure: ToolExposure = isDemotedToCodemode(server.entry, tool)
    ? "deferred"
    : toPiToolExposure(getEffectiveMcpToolExposure(server.entry.config, tool.name));
  const ann = buildMcpToolAnnotations(tool.annotations);

  return {
    name: registeredName,
    label: `${serverName}/${tool.name}`,
    description: tool.description || tool.title || `${serverName}/${tool.name}`,
    parameters: normalizeMcpInputSchema(tool.inputSchema) as unknown as TSchema,
    outputSchema: CALL_TOOL_OUTPUT_SCHEMA as unknown as TSchema,
    exposure: effectiveExposure,
    namespace,
    ...(ann ? { annotations: ann } : {}),
    async execute(_toolCallId, args, signal) {
      const wire = await callTool(serverName, tool.name, (args ?? {}) as Record<string, unknown>, signal);
      const result = convertMcpCallToolResult(serverName, tool.name, wire);
      return {
        content: result.content,
        details: result.details,
        structuredContent: result.structuredContent,
        ...(result.isError ? { isError: true } : {}),
      } as unknown as ReturnType<ToolDefinition["execute"]> extends Promise<infer R> ? R : never;
    },
  };
}

function deactivateToolsFromActiveSet(pi: ExtensionAPI, names: ReadonlySet<string>): void {
  if (names.size === 0 || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const active = pi.getActiveTools();
  const next = active.filter((name) => !names.has(name));
  if (next.length !== active.length) pi.setActiveTools(next);
}

export function registerManagedServerTools(params: {
  readonly pi: ExtensionAPI;
  readonly state: McpToolRegistryState;
  readonly server: ManagedMcpServer;
  readonly callTool: (serverName: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<McpCallToolWireResult>;
  readonly deactivateNonDirect?: boolean;
}): void {
  const { pi, state, server, callTool, deactivateNonDirect = false } = params;
  const serverName = server.entry.name;
  const description = summarizeServerDescription(server.entry, server.instructions);
  const namespace = {
    name: createMcpNamespaceName(serverName),
    aliases: [serverName],
    ...(description ? { description } : {}),
    ...(server.instructions ? { instructions: server.instructions } : {}),
  };

  const previous = state.serverTools.get(serverName) ?? new Set<string>();
  const current = new Set<string>();
  const toDeactivate = new Set<string>();
  const plainNames = [...new Set(server.tools.map((t) => t.name))].map((t) =>
    createMcpToolName(serverName, t, () => false),
  );

  for (const tool of server.tools) {
    const owner = `${serverName}\0${tool.name}`;
    const registeredName = createMcpToolName(serverName, tool.name, (candidate) => {
      const existing = state.toolOwners.get(candidate);
      return (
        (existing !== undefined && existing !== owner) ||
        current.has(candidate) ||
        plainNames.indexOf(candidate) !== plainNames.lastIndexOf(candidate)
      );
    });
    state.toolOwners.set(registeredName, owner);
    current.add(registeredName);
    const definition = buildMcpToolDefinition({ registeredName, server, tool, namespace, callTool });
    if (deactivateNonDirect && definition.exposure !== "direct") toDeactivate.add(registeredName);
    state.definitions.set(registeredName, definition);
    pi.registerTool(definition);
  }

  state.serverTools.set(serverName, current);
  for (const prevName of previous) {
    if (!current.has(prevName)) {
      const def = state.definitions.get(prevName);
      if (def) pi.registerTool({ ...def, exposure: "hidden" });
      toDeactivate.add(prevName);
    }
  }
  deactivateToolsFromActiveSet(pi, toDeactivate);
}

export function hideManagedServerTools(
  pi: ExtensionAPI,
  state: McpToolRegistryState,
  serverName: string,
): void {
  const names = state.serverTools.get(serverName) ?? new Set<string>();
  for (const name of names) {
    const def = state.definitions.get(name);
    if (def) pi.registerTool({ ...def, exposure: "hidden" });
  }
  deactivateToolsFromActiveSet(pi, names);
  state.serverTools.set(serverName, new Set());
}

function buildListResourcesTool(
  exposure: ToolExposure,
  kind: "resources" | "templates",
  getResourceServers: () => ManagedMcpServer[],
): ToolDefinition<TSchema, unknown> {
  const isTemplates = kind === "templates";
  const name = isTemplates ? LIST_MCP_RESOURCE_TEMPLATES_TOOL : LIST_MCP_RESOURCES_TOOL;
  return {
    name,
    label: name,
    description: isTemplates
      ? "Lists resource templates provided by connected MCP servers."
      : "Lists resources provided by connected MCP servers.",
    parameters: LIST_RESOURCES_PARAMS as unknown as TSchema,
    exposure,
    annotations: { readOnlyHint: true as const },
    async execute(_id, rawArgs, signal) {
      const filter = typeof (rawArgs as { server?: unknown })?.server === "string"
        ? (rawArgs as { server: string }).server
        : undefined;
      const targets = getResourceServers().filter((s) => !filter || s.entry.name === filter);
      const rows: Array<Record<string, unknown>> = [];
      for (const s of targets) {
        if (!s.client?.isConnected) continue;
        const items = isTemplates
          ? await s.client.listResourceTemplates(signal).catch(() => [])
          : await s.client.listResources(signal).catch(() => []);
        for (const item of items) rows.push({ server: s.entry.name, ...item });
      }
      const key = isTemplates ? "resourceTemplates" : "resources";
      return { content: [{ type: "text", text: JSON.stringify({ [key]: rows }, null, 2) }], details: { count: rows.length } };
    },
  };
}

function buildReadResourceTool(
  exposure: ToolExposure,
  readResource: (serverName: string, uri: string, signal?: AbortSignal) => Promise<McpReadResourceResult>,
): ToolDefinition<TSchema, unknown> {
  return {
    name: READ_MCP_RESOURCE_TOOL,
    label: READ_MCP_RESOURCE_TOOL,
    description: "Read a resource from a connected MCP server by server name and URI.",
    parameters: READ_RESOURCE_PARAMS as unknown as TSchema,
    exposure,
    annotations: { readOnlyHint: true as const },
    async execute(_id, rawArgs, signal) {
      const { server, uri } = rawArgs as { server: string; uri: string };
      const res = await readResource(server, uri, signal);
      const text = res.contents
        .map((c) => (c.text !== undefined ? (res.contents.length > 1 ? `${c.uri}:\n${c.text}` : c.text) : `[binary ${c.uri}]`))
        .join("\n\n");
      const bounded = truncateModelTextWithSpill(text || `(empty resource ${uri})`, `${server}_res`);
      return {
        content: [{ type: "text", text: bounded.text }],
        details: { server, tool: READ_MCP_RESOURCE_TOOL, ...(bounded.fullOutputPath ? { fullOutputPath: bounded.fullOutputPath } : {}) },
        structuredContent: { server, uri, contents: res.contents },
      } as unknown as ReturnType<ToolDefinition["execute"]> extends Promise<infer R> ? R : never;
    },
  };
}

export function syncManagedResourceTools(params: {
  readonly pi: ExtensionAPI;
  readonly state: McpToolRegistryState;
  readonly getResourceServers: () => ManagedMcpServer[];
  readonly readResource: (serverName: string, uri: string, signal?: AbortSignal) => Promise<McpReadResourceResult>;
}): void {
  const { pi, state, getResourceServers, readResource } = params;
  const exposures = new Set(getResourceServers().map((s) => s.entry.config.exposure ?? "codemode"));
  const chosen = (["direct", "codemode", "deferred"] as const).find((e) => exposures.has(e)) ?? "hidden";
  const next: ToolExposure = chosen === "codemode" ? "deferred" : chosen;
  if (next === state.resourceToolsExposure || (state.resourceToolsExposure === undefined && next === "hidden")) {
    return;
  }
  state.resourceToolsExposure = next;
  pi.registerTool(buildListResourcesTool(next, "resources", getResourceServers));
  pi.registerTool(buildListResourcesTool(next, "templates", getResourceServers));
  pi.registerTool(buildReadResourceTool(next, readResource));
  if (next !== "direct") {
    deactivateToolsFromActiveSet(
      pi,
      new Set([LIST_MCP_RESOURCES_TOOL, LIST_MCP_RESOURCE_TEMPLATES_TOOL, READ_MCP_RESOURCE_TOOL]),
    );
  }
}

function collectActiveExposures(servers: readonly ManagedMcpServer[]): Set<string> {
  const exposures = new Set<string>();
  for (const s of servers) {
    if (s.entry.config.enabled === false) continue;
    exposures.add(s.entry.config.exposure ?? "codemode");
    for (const v of Object.values(s.entry.config.toolExposure ?? {})) exposures.add(v);
    if (s.tools.some((t) => isDemotedToCodemode(s.entry, t))) exposures.add("codemode");
  }
  return exposures;
}

export function ensureDiscoveryToolsActive(
  pi: ExtensionAPI,
  servers: readonly ManagedMcpServer[],
  autoEnableCodemode: boolean,
  _ctx?: ExtensionContext,
): void {
  const exposures = collectActiveExposures(servers);
  const candidates: string[] = [];
  if (exposures.has("codemode") && autoEnableCodemode) candidates.push(CODEMODE_TOOL_NAME);
  if (exposures.has("deferred")) candidates.push(TOOL_SEARCH_TOOL_NAME);
  if (candidates.length === 0) return;

  if (
    typeof pi.getAllTools !== "function" ||
    typeof pi.getActiveTools !== "function" ||
    typeof pi.setActiveTools !== "function"
  ) {
    return;
  }
  const reachable = new Set(pi.getAllTools().filter((t) => t.reachesTools).map((t) => t.name));
  const active = pi.getActiveTools();
  const toAdd = candidates.filter((name) => reachable.has(name) && !active.includes(name));
  if (toAdd.length > 0) pi.setActiveTools([...active, ...toAdd]);
}
