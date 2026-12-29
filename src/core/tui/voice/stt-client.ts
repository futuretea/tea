import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_ERROR_SNIPPET_CHARS = 240;

export type VoiceFetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface VoiceSttRequest {
  readonly wavBuffer: Buffer;
  readonly endpointUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly language?: string;
  readonly prompt?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: VoiceFetchImpl;
}

export type VoiceSttOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string; readonly aborted?: boolean; readonly statusCode?: number };

function redactAndSanitizeError(raw: string, apiKey?: string): string {
  let cleaned = raw;
  const trimmedKey = apiKey?.trim() ?? "";
  if (trimmedKey.length >= 6) {
    cleaned = cleaned.split(trimmedKey).join("[REDACTED]");
  }
  // Always redact high-confidence secrets BEFORE truncating/slicing (REVIEW.md #10).
  cleaned = redactHighConfidenceSecrets(cleaned).text;
  cleaned = sanitizeTerminalInlineText(cleaned);
  return cleaned.length > MAX_ERROR_SNIPPET_CHARS
    ? `${cleaned.slice(0, MAX_ERROR_SNIPPET_CHARS - 3)}...`
    : cleaned;
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  failOnExceed: boolean,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (failOnExceed && Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, error: "STT response body exceeded 2 MiB limit." };
    }
    return { ok: true, text: failOnExceed ? text : text.slice(0, maxBytes) };
  }

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (failOnExceed) {
          await reader.cancel().catch(() => {});
          return { ok: false, error: "STT response body exceeded 2 MiB limit." };
        }
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(decoder.decode(value.subarray(0, remaining), { stream: false }));
        await reader.cancel().catch(() => {});
        return { ok: true, text: chunks.join("") };
      }
      total += value.byteLength;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { ok: true, text: chunks.join("") };
  } finally {
    reader.releaseLock();
  }
}

function parseTranscriptionBody(rawText: string, contentType: string): { ok: true; text: string } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, text: "" };
  const looksJson = contentType.includes("json") || trimmed.startsWith("{");
  if (!looksJson) {
    return { ok: true, text: sanitizeTerminalMultilineText(trimmed).trim() };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && typeof (parsed as { text?: unknown }).text === "string") {
      return { ok: true, text: sanitizeTerminalMultilineText((parsed as { text: string }).text).trim() };
    }
    return { ok: false, error: "STT server JSON response did not include a string `text` field." };
  } catch {
    return { ok: false, error: "STT server returned invalid JSON." };
  }
}

function buildSttFormData(req: VoiceSttRequest): FormData {
  const form = new FormData();
  const audioCopy = new Uint8Array(req.wavBuffer.byteLength);
  audioCopy.set(req.wavBuffer);
  form.append("file", new Blob([audioCopy], { type: "audio/wav" }), "voice.wav");
  form.append("model", req.model);
  form.append("response_format", "json");
  if (req.language) form.append("language", req.language);
  if (req.prompt) form.append("prompt", req.prompt);
  return form;
}

async function formatHttpErrorOutcome(res: Response, apiKey?: string): Promise<VoiceSttOutcome> {
  const errBody = await readBoundedText(res, MAX_ERROR_BODY_BYTES, false).catch(() => ({
    ok: true as const,
    text: "",
  }));
  const snippet = errBody.ok && errBody.text ? `: ${redactAndSanitizeError(errBody.text, apiKey)}` : "";
  return {
    ok: false,
    statusCode: res.status,
    error: `STT request failed (HTTP ${res.status})${snippet}`,
  };
}

export async function transcribeWavAudio(req: VoiceSttRequest): Promise<VoiceSttOutcome> {
  if (req.signal?.aborted) return { ok: false, error: "Transcription cancelled.", aborted: true };
  const fetchImpl = req.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, error: "Global fetch API is unavailable." };

  const headers: Record<string, string> = {};
  if (req.apiKey?.trim()) headers.Authorization = `Bearer ${req.apiKey.trim()}`;
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const combinedSignal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

  let res: Response;
  let body: { ok: true; text: string } | { ok: false; error: string };
  try {
    res = await fetchImpl(req.endpointUrl, {
      method: "POST",
      headers,
      body: buildSttFormData(req),
      redirect: "error",
      signal: combinedSignal,
    });
    if (!res.ok) return await formatHttpErrorOutcome(res, req.apiKey);
    body = await readBoundedText(res, MAX_RESPONSE_BYTES, true);
  } catch (err) {
    if (req.signal?.aborted) return { ok: false, error: "Transcription cancelled.", aborted: true };
    if (timeoutSignal.aborted) {
      return { ok: false, error: `STT request timed out after ${Math.round(req.timeoutMs / 1000)}s.` };
    }
    const raw = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `STT network error: ${redactAndSanitizeError(raw, req.apiKey)}` };
  }

  if (!body.ok) return { ok: false, error: body.error };
  return parseTranscriptionBody(body.text, res.headers.get("content-type")?.toLowerCase() ?? "");
}
