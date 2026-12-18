import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ExtensionAPI,
  parseSkillBlock,
  stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatExpandCue } from "../../core/tui/action-hint.js";
import { truncateAnsiToWidth } from "../../core/tui-footer.js";

export const SKILL_INVOCATION_MESSAGE_TYPE = "tea-skill-invocation";

export interface SkillRenderTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface ResolvedSkillCommand {
  readonly name: string;
  readonly location: string;
  readonly args: string;
  readonly displayText: string;
  readonly userText: string;
  readonly skillBlock: string;
  readonly body: string;
}

export interface SkillInvocationDetails {
  readonly name: string;
  readonly location: string;
  readonly displayText?: string;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: string; text?: unknown } =>
        Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text"),
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

export function extractSkillBodyFromContent(content: unknown): string | undefined {
  const raw = extractTextFromContent(content).trim();
  if (!raw) return undefined;
  const parsed = parseSkillBlock(raw);
  return (parsed ? parsed.content : raw).trim() || undefined;
}

function parseSkillInputParts(rawText: string): { name: string; args: string } | undefined {
  if (!rawText.startsWith("/skill:")) return undefined;
  const spaceIndex = rawText.indexOf(" ");
  const name = spaceIndex === -1 ? rawText.slice(7) : rawText.slice(7, spaceIndex);
  const args = spaceIndex === -1 ? "" : rawText.slice(spaceIndex + 1).trim();
  if (!name || args.startsWith("/skill:")) return undefined;
  return { name, args };
}

function argsStartWithPromptTemplate(
  args: string,
  commands: ReadonlyArray<{ source: string; name: string }>,
): boolean {
  if (!args.startsWith("/")) return false;
  const firstToken = args.slice(1).split(/\s/, 1)[0];
  return Boolean(firstToken && commands.some((c) => c.source === "prompt" && c.name === firstToken));
}

function readSkillBody(location: string, baseDir: string): string | undefined {
  try {
    const stripped = stripFrontmatter(readFileSync(location, "utf8")).trim();
    return `References are relative to ${baseDir}.\n\n${stripped}`;
  } catch {
    return undefined;
  }
}

export function resolveSkillCommandInput(pi: ExtensionAPI, rawText: string): ResolvedSkillCommand | undefined {
  const parsed = parseSkillInputParts(rawText);
  if (!parsed) return undefined;

  const commands = typeof pi.getCommands === "function" ? pi.getCommands() : [];
  if (argsStartWithPromptTemplate(parsed.args, commands)) return undefined;

  const cmd = commands.find((c) => c.source === "skill" && c.name === `skill:${parsed.name}`);
  const location = cmd?.sourceInfo?.path;
  if (!location) return undefined;

  const body = readSkillBody(location, cmd.sourceInfo?.baseDir || dirname(location));
  if (!body) return undefined;

  const skillBlock = `<skill name="${parsed.name}" location="${location}">\n${body}\n</skill>`;
  const userText = parsed.args || `Use skill: ${parsed.name}`;
  return { name: parsed.name, location, args: parsed.args, displayText: rawText, userText, skillBlock, body };
}

export function resolveSkillExpandHint(options: unknown): string | undefined {
  const keyHintFn = (options as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
  return typeof keyHintFn === "function" ? keyHintFn("app.tools.expand", "to expand") : "ctrl+o to expand";
}

export function formatSkillBulletLines(
  skillName: string,
  width: number,
  theme: SkillRenderTheme,
  options: { expanded: boolean; body?: string; expandHint?: string },
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const dot = theme.fg("success", "●");
  const title = theme.fg("toolTitle", "Skill");
  const namePart = theme.fg("dim", `(${skillName})`);
  if (!options.expanded) {
    const cue = formatExpandCue(options.expandHint, theme);
    const hint = cue ? ` ${cue}` : "";
    return [truncateAnsiToWidth(` ${dot} ${title} ${namePart}${hint}`, safeWidth)];
  }

  const header = truncateAnsiToWidth(` ${dot} ${title} ${namePart}`, safeWidth);
  const trimmedBody = options.body?.trim();
  if (!trimmedBody) return [header];

  const bodyWidth = Math.max(8, safeWidth - 3);
  const bodyLines = trimmedBody
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((line) => {
      if (!line) return [""];
      return wrapTextWithAnsi(theme.fg("muted", line), bodyWidth).map((wrapped) => `   ${wrapped}`);
    });
  return [header, ...bodyLines];
}

export function queueStreamingSkillMessage(
  pi: ExtensionAPI,
  resolved: ResolvedSkillCommand,
  streamingBehavior: "steer" | "followUp",
  images?: Array<{ type: "image"; data: string; mimeType: string }>,
): void {
  const expanded = resolved.args ? `${resolved.skillBlock}\n\n${resolved.args}` : resolved.skillBlock;
  const content = images?.length ? [{ type: "text" as const, text: expanded }, ...images] : expanded;
  pi.sendMessage(
    {
      customType: SKILL_INVOCATION_MESSAGE_TYPE,
      content,
      display: true,
      details: { name: resolved.name, location: resolved.location, displayText: resolved.displayText },
    },
    { triggerTurn: true, deliverAs: streamingBehavior },
  );
}

export function registerSkillInvocationRenderer(
  pi: ExtensionAPI,
  formatHeaderLines: (text: string, width: number, theme: SkillRenderTheme) => string[],
): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer<SkillInvocationDetails>(SKILL_INVOCATION_MESSAGE_TYPE, (message, options, theme) => {
    const details = message.details;
    const name = typeof details?.name === "string" && details.name.trim() ? details.name.trim() : "skill";
    const displayText =
      typeof details?.displayText === "string" && details.displayText.trim() ? details.displayText : `/skill:${name}`;
    const body = extractSkillBodyFromContent(message.content);
    const expanded = Boolean(options?.expanded);
    const expandHint = resolveSkillExpandHint(options);
    const t = theme as unknown as SkillRenderTheme;
    return {
      render: (width: number) => [
        ...formatHeaderLines(displayText, width, t),
        ...formatSkillBulletLines(name, width, t, { expanded, body, expandHint }),
      ],
      invalidate() {},
    };
  });
}
