import type { ExtensionAPI, ToolDefinition, ToolExposure } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import type { McpReadResourceResult } from "../../../core/config/mcp/stdio-client.js";
import {
  type ManagedMcpServer,
  type McpToolRegistryState,
  deactivateToolsFromActiveSet,
  truncateModelTextWithSpill,
} from "./tool-adapter.js";

const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
const LIST_MCP_RESOURCE_TEMPLATES_TOOL = "list_mcp_resource_templates";
const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

const LIST_RESOURCES_PARAMS = Type.Object({
  server: Type.Optional(Type.String({ description: "Optional MCP server name to filter resources." })),
});

const READ_RESOURCE_PARAMS = Type.Object({
  server: Type.String({ description: "MCP server name that owns the resource." }),
  uri: Type.String({ description: "Resource URI to read." }),
});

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
