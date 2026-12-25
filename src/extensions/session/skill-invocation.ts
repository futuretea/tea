import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  parseSkillBlock,
  stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { formatExpandCue, makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import { renderSkillCardLines } from "../../core/tui/tool-codeblock-render.js";
import { truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "./branch-state.js";

export const SKILL_INVOCATION_MESSAGE_TYPE = "tea-skill-invocation";

export interface SkillRenderTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}

export interface SkillMentionToken {
  readonly name: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

export interface ResolvedSkillItem {
  readonly name: string;
  readonly location: string;
  readonly skillBlock: string;
  readonly body: string;
}

export interface ResolvedSkillCommand {
  readonly name: string;
  readonly location: string;
  readonly skills: readonly ResolvedSkillItem[];
  readonly args: string;
  readonly displayText: string;
  readonly userText: string;
  readonly skillBlock: string;
  readonly body: string;
  readonly isSingleLeadingSkill: boolean;
}

export interface SkillInvocationDetails {
  readonly name: string;
  readonly location: string;
  readonly names?: readonly string[];
  readonly displayText?: string;
}

const PRE_SKILL_PATH_CHAR_RE = /[A-Za-z0-9._~:/\\\-?&=+#%]/;
const SKILL_AUTOCOMPLETE_PREFIX_RE = /(\/(?:skill(?:s)?:[^\s/]*|sk(?:i(?:l(?:l(?:s)?)?)?)?))$/i;
const SKILL_TOKEN_BODY_RE = /^(?:[A-Za-z0-9._:@-]+|[^\s,，。;；!！?？)）\]】、"'`<>\/]+)/;
const SKILL_TRAILING_PUNCT_RE = /[.:：]+$/;
const SKILL_OPEN_HEADER_RE = /^<skill name="([^"]+)" location="[^"]+">\n/;
const SKILL_NEXT_BLOCK_SEP_RE = /\n<\/skill>\n\n(?=<skill name="[^"]+" location="[^"]+">\n)/g;
const LEADING_SEP_PUNCT_RE = /^[,，。;；:：、]+(?=$|\s)/;
const SKILL_PROVIDER_WRAPPED = Symbol.for("tea.skillAutocompleteWrapped");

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

export function splitLeadingSkillBlocks(raw: string): {
  readonly blocks: ReadonlyArray<{ readonly name: string; readonly body: string }>;
  readonly trailingText: string;
} {
  const trimmed = raw.trim();
  if (!SKILL_OPEN_HEADER_RE.test(trimmed)) return { blocks: [], trailingText: trimmed };

  const blocks: Array<{ name: string; body: string }> = [];
  let cursor = 0;
  while (cursor < trimmed.length) {
    const slice = trimmed.slice(cursor);
    const header = SKILL_OPEN_HEADER_RE.exec(slice);
    if (!header?.[1]) break;
    const bodyStart = cursor + header[0].length;
    SKILL_NEXT_BLOCK_SEP_RE.lastIndex = bodyStart;
    const sepMatch = SKILL_NEXT_BLOCK_SEP_RE.exec(trimmed);
    if (sepMatch) {
      blocks.push({ name: header[1].trim(), body: trimmed.slice(bodyStart, sepMatch.index).trim() });
      cursor = sepMatch.index + "\n</skill>\n\n".length;
      continue;
    }
    // Last <skill> block: match the final top-level \n</skill> followed by EOF or \n\n to avoid truncating inner </skill> examples.
    let closeIdx = trimmed.lastIndexOf("\n</skill>");
    while (closeIdx >= bodyStart) {
      const afterClose = closeIdx + "\n</skill>".length;
      if (afterClose === trimmed.length || trimmed.startsWith("\n\n", afterClose)) break;
      closeIdx = trimmed.lastIndexOf("\n</skill>", closeIdx - 1);
    }
    if (closeIdx < bodyStart) break;
    blocks.push({ name: header[1].trim(), body: trimmed.slice(bodyStart, closeIdx).trim() });
    const afterClose = closeIdx + "\n</skill>".length;
    return { blocks, trailingText: trimmed.slice(afterClose).trim() };
  }
  return { blocks, trailingText: trimmed.slice(cursor).trim() };
}

export function extractSkillBodyFromContent(content: unknown): string | undefined {
  const raw = extractTextFromContent(content).trim();
  if (!raw) return undefined;
  const { blocks } = splitLeadingSkillBlocks(raw);
  if (blocks.length > 1) {
    return blocks.map((b) => `=== /skill:${b.name} ===\n${b.body}`).join("\n\n");
  }
  if (blocks.length === 1 && blocks[0]!.body) return blocks[0]!.body;
  const parsed = parseSkillBlock(raw);
  return (parsed ? parsed.content : raw).trim() || undefined;
}

function scanBacktickRun(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] === "`") end += 1;
  return end - start;
}

function findInlineCodeEnd(text: string, afterOpen: number, tickCount: number): number {
  let i = afterOpen;
  while (i < text.length) {
    if (text[i] === "\n") return -1;
    if (text[i] === "`") {
      const run = scanBacktickRun(text, i);
      if (run === tickCount) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function readSkillMentionAt(line: string, i: number, lineOffset: number): SkillMentionToken | null {
  const prev = i > 0 ? line[i - 1] ?? "" : "";
  if (prev && PRE_SKILL_PATH_CHAR_RE.test(prev)) return null;
  const tokenMatch = SKILL_TOKEN_BODY_RE.exec(line.slice(i + 7));
  if (!tokenMatch?.[0]) return null;
  // Reject file-path-like tokens followed by '/' (e.g. /skill:dir/file.ts)
  if (line[i + 7 + tokenMatch[0].length] === "/") return null;
  const rawName = tokenMatch[0].replace(SKILL_TRAILING_PUNCT_RE, "");
  if (!rawName) return null;
  const end = i + 7 + rawName.length;
  return { name: rawName, raw: line.slice(i, end), start: lineOffset + i, end: lineOffset + end };
}

function scanLineSkillMentions(line: string, lineOffset: number, out: SkillMentionToken[]): void {
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const run = scanBacktickRun(line, i);
      const closed = findInlineCodeEnd(line, i + run, run);
      i = closed !== -1 ? closed : i + run;
      continue;
    }
    if (line.startsWith("/skill:", i)) {
      const mention = readSkillMentionAt(line, i, lineOffset);
      if (mention) {
        out.push(mention);
        i = mention.end - lineOffset;
        continue;
      }
    }
    i += 1;
  }
}

export function extractSkillMentions(rawText: string): SkillMentionToken[] {
  const out: SkillMentionToken[] = [];
  const lines = rawText.split(/\r?\n/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let offset = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const trimmed = line.replace(/^ {0,3}/, "");
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0] as "`" | "~";
      const len = fenceMatch[1]!.length;
      const rest = trimmed.slice(len);
      // CommonMark: backtick fence info string cannot contain backticks (prevents ```code``` /skill:x from opening a fence)
      const validOpen = !(ch === "`" && rest.includes("`"));
      if (!fenceChar && validOpen) {
        fenceChar = ch;
        fenceLen = len;
        offset += line.length + (rawText[offset + line.length] === "\r" ? 2 : 1);
        continue;
      }
      if (fenceChar && ch === fenceChar && len >= fenceLen && rest.trim() === "") {
        fenceChar = null;
        fenceLen = 0;
        offset += line.length + (rawText[offset + line.length] === "\r" ? 2 : 1);
        continue;
      }
    }
    if (!fenceChar) scanLineSkillMentions(line, offset, out);
    offset += line.length + (rawText[offset + line.length] === "\r" ? 2 : 1);
  }
  return out;
}

export function extractLeadingRawSkillName(rawText: string): string | undefined {
  const trimmed = rawText.trimStart();
  const match = /^\/skill:([^\s]+)/.exec(trimmed);
  return match?.[1] || undefined;
}

export function extractSkillMentionNames(rawText: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const mention of extractSkillMentions(rawText)) {
    if (seen.has(mention.name)) continue;
    seen.add(mention.name);
    names.push(mention.name);
  }
  return names;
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

function stripLeadingResolvedSkillTokens(rawText: string, resolvedNames: ReadonlySet<string>): string {
  let rest = rawText.trim();
  while (rest.startsWith("/skill:")) {
    const mention = readSkillMentionAt(rest, 0, 0);
    if (!mention || !resolvedNames.has(mention.name)) break;
    let after = rest.slice(mention.end);
    const sepMatch = LEADING_SEP_PUNCT_RE.exec(after);
    if (sepMatch) after = after.slice(sepMatch[0].length);
    if (after.length > 0 && !/^\s/.test(after)) break;
    rest = after.trimStart();
  }
  return rest;
}

function resolveInstalledSkills(
  names: readonly string[],
  commands: ReadonlyArray<{ source: string; name: string; sourceInfo?: { path?: string; baseDir?: string } }>,
): ResolvedSkillItem[] {
  const skills: ResolvedSkillItem[] = [];
  for (const name of names) {
    const cmd = commands.find((c) => c.source === "skill" && c.name === `skill:${name}`);
    const location = cmd?.sourceInfo?.path;
    if (!location) continue;
    const body = readSkillBody(location, cmd.sourceInfo?.baseDir || dirname(location));
    if (!body) continue;
    skills.push({
      name,
      location,
      body,
      skillBlock: `<skill name="${name}" location="${location}">\n${body}\n</skill>`,
    });
  }
  return skills;
}

function isStrictSingleLeadingSkill(
  rawText: string,
  firstSkillName: string,
  skillCount: number,
  mentionCount: number,
): boolean {
  if (skillCount !== 1 || mentionCount !== 1) return false;
  const leadingPrefix = `/skill:${firstSkillName}`;
  if (!rawText.startsWith(leadingPrefix)) return false;
  const after = rawText[leadingPrefix.length] ?? "";
  return after === "" || after === " ";
}

function isInstalledSkillName(
  name: string | undefined,
  commands: ReadonlyArray<{ source: string; name: string }>,
): boolean {
  return Boolean(name && commands.some((c) => c.source === "skill" && c.name === `skill:${name}`));
}

export function resolveSkillCommandInput(pi: ExtensionAPI, rawText: string): ResolvedSkillCommand | undefined {
  const commands = typeof pi.getCommands === "function" ? pi.getCommands() : [];
  if (argsStartWithPromptTemplate(rawText.trimStart(), commands)) return undefined;

  const mentions = extractSkillMentions(rawText);
  const leadingRaw = extractLeadingRawSkillName(rawText);
  const candidateNames = [...new Set([...(leadingRaw ? [leadingRaw] : []), ...mentions.map((m) => m.name)])];
  if (candidateNames.length === 0) return undefined;

  const skills = resolveInstalledSkills(candidateNames, commands);
  if (skills.length === 0) return undefined;

  const first = skills[0]!;
  const stripped = stripLeadingResolvedSkillTokens(rawText, new Set(skills.map((s) => s.name)));
  if (argsStartWithPromptTemplate(stripped, commands)) return undefined;
  // Never emit a transformed userText that still starts with a Pi-expandable /skill:<installed> token
  if (isInstalledSkillName(extractLeadingRawSkillName(stripped), commands)) return undefined;

  const isSingleLeadingSkill = isStrictSingleLeadingSkill(rawText, first.name, skills.length, mentions.length);
  const fallbackPrompt =
    skills.length === 1 ? `Use skill: ${first.name}` : `Use skills: ${skills.map((s) => s.name).join(", ")}`;
  const body =
    skills.length === 1 ? first.body : skills.map((s) => `=== /skill:${s.name} ===\n${s.body}`).join("\n\n");

  return {
    name: first.name,
    location: first.location,
    skills,
    args: stripped,
    displayText: rawText,
    userText: stripped || fallbackPrompt,
    skillBlock: skills.map((s) => s.skillBlock).join("\n\n"),
    body,
    isSingleLeadingSkill,
  };
}

export function resolveSkillExpandHint(options: unknown): string | undefined {
  const keyHintFn = (options as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
  return typeof keyHintFn === "function" ? keyHintFn("app.tools.expand", "to expand") : "ctrl+o to expand";
}

function normalizeSkillNames(skillNames: string | readonly string[]): string[] {
  const list = typeof skillNames === "string" ? [skillNames] : [...skillNames];
  return list.map((s) => s.trim()).filter(Boolean);
}

export function formatSkillBulletLines(
  skillNames: string | readonly string[],
  width: number,
  theme: SkillRenderTheme,
  options: { expanded: boolean; body?: string; expandHint?: string; outputPad?: number },
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const padX =
    typeof options.outputPad === "number" && Number.isFinite(options.outputPad)
      ? Math.max(0, Math.floor(options.outputPad))
      : 1;
  const pad = " ".repeat(padX);
  const names = normalizeSkillNames(skillNames);
  const label = names.length > 1 ? "Skills" : "Skill";
  const nameLabel = sanitizeTerminalInlineText(names.join(", ") || "skill") || "skill";
  const dot = theme.fg("success", "●");
  const title = theme.fg("toolTitle", label);
  const namePart = theme.fg("dim", `(${nameLabel})`);
  if (!options.expanded) {
    const cue = formatExpandCue(options.expandHint, theme);
    const hint = cue ? ` ${cue}` : "";
    return [truncateAnsiToWidth(`${pad}${dot} ${title} ${namePart}${hint}`, safeWidth)];
  }

  const trimmedBody = options.body?.trim();
  if (!trimmedBody) return [truncateAnsiToWidth(`${pad}${dot} ${title} ${namePart}`, safeWidth)];
  return renderSkillCardLines(names, trimmedBody, safeWidth, theme, padX);
}

export function queueStreamingSkillMessage(
  pi: ExtensionAPI,
  resolved: ResolvedSkillCommand,
  streamingBehavior: "steer" | "followUp",
  images?: Array<{ type: "image"; data: string; mimeType: string }>,
): void {
  const trailing = resolved.isSingleLeadingSkill ? resolved.args : resolved.userText;
  const expanded = trailing ? `${resolved.skillBlock}\n\n${trailing}` : resolved.skillBlock;
  const content = images?.length ? [{ type: "text" as const, text: expanded }, ...images] : expanded;
  pi.sendMessage(
    {
      customType: SKILL_INVOCATION_MESSAGE_TYPE,
      content,
      display: true,
      details: {
        name: resolved.name,
        location: resolved.location,
        names: resolved.skills.map((s) => s.name),
        displayText: resolved.displayText,
      },
    },
    { triggerTurn: true, deliverAs: streamingBehavior },
  );
  if (streamingBehavior === "steer") {
    pi.events?.emit?.("tea:subagent-steer-queued", {});
  }
}

export function registerSkillInvocationRenderer(
  pi: ExtensionAPI,
  formatHeaderLines: (
    text: string,
    width: number,
    theme: SkillRenderTheme,
    startedAt?: number,
    options?: { readonly showRule?: boolean; readonly outputPad?: number },
  ) => string[],
): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer<SkillInvocationDetails>(SKILL_INVOCATION_MESSAGE_TYPE, (message, options, theme) => {
    const details = message.details;
    const names = Array.isArray(details?.names) && details.names.length > 0
      ? details.names.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : [typeof details?.name === "string" && details.name.trim() ? details.name.trim() : "skill"];
    const displayText =
      typeof details?.displayText === "string" && details.displayText.trim()
        ? details.displayText
        : names.map((n) => `/skill:${n}`).join(" ");
    const body = extractSkillBodyFromContent(message.content);
    const expanded = Boolean(options?.expanded);
    const rawPad = (options as { outputPad?: unknown } | undefined)?.outputPad;
    const outputPad = typeof rawPad === "number" && Number.isFinite(rawPad) ? Math.max(0, Math.floor(rawPad)) : undefined;
    const expandHint = resolveSkillExpandHint(options);
    const t = theme as unknown as SkillRenderTheme;
    return makeToggleableLinesComponent(expanded, (width: number, isExpanded: boolean) => [
      ...formatHeaderLines(displayText, width, t, undefined, outputPad !== undefined ? { outputPad } : undefined),
      "",
      ...formatSkillBulletLines(names, width, t, {
        expanded: isExpanded,
        body,
        expandHint,
        ...(outputPad !== undefined ? { outputPad } : {}),
      }),
    ]);
  });
}

export function extractSkillAutocompletePrefix(
  line: string,
  cursorCol: number,
): { readonly prefix: string; readonly start: number; readonly needle: string } | null {
  const before = line.slice(0, cursorCol);
  const match = SKILL_AUTOCOMPLETE_PREFIX_RE.exec(before);
  if (!match?.[1]) return null;
  const prefix = match[1];
  const start = cursorCol - prefix.length;
  const prev = start > 0 ? before[start - 1] ?? "" : "";
  if (prev && PRE_SKILL_PATH_CHAR_RE.test(prev)) return null;
  const colonIdx = prefix.indexOf(":");
  const needle = colonIdx >= 0 ? prefix.slice(colonIdx + 1) : "";
  return { prefix, start, needle };
}

function isSkillAutocompletePrefix(prefix: string): boolean {
  return SKILL_AUTOCOMPLETE_PREFIX_RE.test(prefix);
}

function buildSkillAutocompleteItems(pi: ExtensionAPI, needle: string): AutocompleteItem[] {
  const commands = typeof pi.getCommands === "function" ? pi.getCommands() : [];
  const lower = needle.toLowerCase();
  const starts: AutocompleteItem[] = [];
  const contains: AutocompleteItem[] = [];
  for (const cmd of commands) {
    if (cmd.source !== "skill" || !cmd.name.startsWith("skill:")) continue;
    const skillName = cmd.name.slice(6);
    const skillLower = skillName.toLowerCase();
    const item: AutocompleteItem = {
      value: `/skill:${skillName}`,
      label: `/skill:${skillName}`,
      description: cmd.description || "skill",
    };
    if (!lower || skillLower.startsWith(lower)) starts.push(item);
    else if (skillLower.includes(lower)) contains.push(item);
  }
  return [...starts, ...contains];
}

function applySkillAutocompleteCompletion(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  item: AutocompleteItem,
  prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
  const line = lines[cursorLine] ?? "";
  const start = Math.max(0, cursorCol - prefix.length);
  const suffix = line.slice(cursorCol);
  const spacer = suffix.startsWith(" ") ? "" : " ";
  const nextLine = `${line.slice(0, start)}${item.value}${spacer}${suffix}`;
  const nextLines = [...lines];
  nextLines[cursorLine] = nextLine;
  return { lines: nextLines, cursorLine, cursorCol: start + item.value.length + 1 };
}

const TEA_AUTOCOMPLETE_BASE = Symbol.for("tea.autocompleteWrappedBase");

function wrapSkillAutocompleteProvider(pi: ExtensionAPI, base: AutocompleteProvider): AutocompleteProvider {
  if ((base as unknown as Record<symbol, unknown>)[SKILL_PROVIDER_WRAPPED]) return base;
  const wrapped: AutocompleteProvider & {
    [SKILL_PROVIDER_WRAPPED]: true;
    [TEA_AUTOCOMPLETE_BASE]: AutocompleteProvider;
  } = {
    [SKILL_PROVIDER_WRAPPED]: true,
    [TEA_AUTOCOMPLETE_BASE]: base,
    triggerCharacters: base.triggerCharacters,
    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      const hit = extractSkillAutocompletePrefix(lines[cursorLine] ?? "", cursorCol);
      if (!hit) return base.getSuggestions(lines, cursorLine, cursorCol, options);
      if (cursorLine === 0 && hit.start === 0) {
        const baseRes = await base.getSuggestions(lines, cursorLine, cursorCol, options);
        if (baseRes && baseRes.items.length > 0) return baseRes;
      }
      const items = buildSkillAutocompleteItems(pi, hit.needle);
      return items.length > 0 ? { prefix: hit.prefix, items } : base.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (isSkillAutocompletePrefix(prefix) && item.value.startsWith("/skill:")) {
        return applySkillAutocompleteCompletion(lines, cursorLine, cursorCol, item, prefix);
      }
      return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (extractSkillAutocompletePrefix(lines[cursorLine] ?? "", cursorCol)) return true;
      return base.shouldTriggerFileCompletion ? base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol) : true;
    },
  };
  return wrapped;
}

export function attachSkillAutocompleteProvider(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as {
    addAutocompleteProvider?: (factory: (base: AutocompleteProvider) => AutocompleteProvider) => void;
  };
  if (typeof ui.addAutocompleteProvider !== "function") return false;
  ui.addAutocompleteProvider((base) => wrapSkillAutocompleteProvider(pi, base));
  return true;
}

export function parseTurnHeaderSkillFields(raw: {
  readonly skillName?: unknown;
  readonly skillNames?: unknown;
}): { readonly skillName?: string; readonly skillNames?: readonly string[] } {
  const skillNames = Array.isArray(raw.skillNames)
    ? raw.skillNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim())
    : [];
  const skillName =
    (typeof raw.skillName === "string" && raw.skillName.trim().length > 0 ? raw.skillName.trim() : undefined) ??
    skillNames[0];
  return {
    ...(skillName ? { skillName } : {}),
    ...(skillNames.length > 0 ? { skillNames } : {}),
  };
}
