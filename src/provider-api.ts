import type { CompletionBackend, CompletionRequest } from "./completion";

export interface CompletionResponse {
  choices?: Array<{
    message?: { content?: string | null };
    text?: string;
  }>;
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string;
  error?: { message?: string };
  detail?: string;
  usage?: unknown;
}

export function completionHeaders(
  backend: CompletionBackend,
  apiKey: string,
): Record<string, string> {
  if (backend === "anthropic") {
    return {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      // Desktop fetch stays abortable; Anthropic explicitly permits direct
      // browser access with this header. Mobile uses Obsidian requestUrl.
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(backend === "openrouter-prefill"
      ? { "HTTP-Referer": "https://obsidian.md", "X-Title": "Obsidian Onward" }
      : {}),
  };
}

export function completionResponseText(
  backend: CompletionBackend,
  payload: CompletionResponse,
): string {
  if (backend === "anthropic") {
    return (payload.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }
  return payload.choices?.[0]?.message?.content ??
    payload.choices?.[0]?.text ?? "";
}

export type CompletionOutcome =
  | { kind: "text"; text: string }
  | { kind: "empty"; text: ""; detail: string }
  | { kind: "refused"; detail: string };

export function completionResponseOutcome(
  backend: CompletionBackend,
  payload: CompletionResponse,
): CompletionOutcome {
  if (payload.error) {
    throw new Error(payload.error.message ?? "The provider returned an error");
  }
  // A refusal is an explicit provider decision, not a transport failure.
  // Even if it includes text, that text is not a continuation to insert.
  if (backend === "anthropic" && payload.stop_reason === "refusal") {
    return {
      kind: "refused",
      detail: "Anthropic declined this completion (stop_reason: refusal)",
    };
  }

  const text = completionResponseText(backend, payload);
  if (text) return { kind: "text", text };

  if (backend === "anthropic" && Array.isArray(payload.content)) {
    const emptyReasons: Record<string, string> = {
      end_turn: "Anthropic ended the turn without completion text",
      max_tokens: "Anthropic reached the output token limit without completion text",
      stop_sequence: "Anthropic reached a stop sequence without completion text",
      pause_turn: "Anthropic paused the turn without completion text",
    };
    const stopReason = payload.stop_reason ?? "";
    const reason = Object.hasOwn(emptyReasons, stopReason)
      ? emptyReasons[stopReason]
      : undefined;
    if (reason) {
      return {
        kind: "empty",
        text: "",
        detail: `${reason} (stop_reason: ${payload.stop_reason})`,
      };
    }
  }
  throw new Error("The model returned no completion text");
}

interface CompletionAttemptOptions {
  backend: CompletionBackend;
  request: CompletionRequest;
  send: (request: CompletionRequest) => Promise<CompletionResponse>;
  withoutSupportingContext?: () => CompletionRequest;
  signal?: AbortSignal;
  onRequest?: (request: CompletionRequest, omittedSupportingContext: boolean) => void;
}

export interface CompletionAttempt {
  request: CompletionRequest;
  payload: CompletionResponse;
  outcome: CompletionOutcome;
  omittedSupportingContext: boolean;
}

export async function runCompletionRequest(
  options: CompletionAttemptOptions,
): Promise<CompletionAttempt> {
  const checkAborted = (): void => {
    if (options.signal?.aborted) {
      const error = new Error("Completion request aborted");
      error.name = "AbortError";
      throw error;
    }
  };
  let request = options.request;
  let omittedSupportingContext = false;
  for (;;) {
    checkAborted();
    options.onRequest?.(request, omittedSupportingContext);
    checkAborted();
    const payload = await options.send(request);
    checkAborted();
    const outcome = completionResponseOutcome(options.backend, payload);
    if (
      outcome.kind === "refused" &&
      !omittedSupportingContext &&
      options.withoutSupportingContext
    ) {
      // Try the unchanged active note once without unrelated reference text.
      // Keep the user's context settings; never retry a refused note-only request.
      request = options.withoutSupportingContext();
      omittedSupportingContext = true;
      continue;
    }
    return { request, payload, outcome, omittedSupportingContext };
  }
}
