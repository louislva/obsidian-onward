import { describe, expect, it, vi } from "vitest";
import { buildCompletionRequest, getCompletionModel, type CompletionRequest } from "./completion";
import {
  completionResponseOutcome,
  runCompletionRequest,
  type CompletionResponse,
} from "./provider-api";

const opus = getCompletionModel("anthropic-direct/claude-opus-4-6");
const snapshot = { title: "Draft", document: "First line\nThe cat\nLast line", cursor: "First line\nThe cat".length };
const options = { maxTokens: 64, temperature: 1, routeByLatency: true, lineContextEnabled: true };
const withContext = () => buildCompletionRequest(opus, snapshot, {
  ...options,
  promptContext: {
    resources: [{ kind: "file", target: "Supporting.md", content: "Synthetic supporting text" }],
    discovered: 1, omitted: 0, timedOut: 0, journalCount: 0,
  },
});
const noteOnly = () => buildCompletionRequest(opus, snapshot, options);
const refusal: CompletionResponse = { stop_reason: "refusal", content: [] };
const success: CompletionResponse = { stop_reason: "end_turn", content: [{ type: "text", text: " sat down." }] };

// These tests exercise the response and retry boundary without touching a vault or a provider.
describe("completion response outcomes", () => {
  it("never offers partially generated text from a refused message", () => {
    const outcome = completionResponseOutcome("anthropic", {
      stop_reason: "refusal", content: [{ type: "text", text: "partial provider output" }],
    });
    expect(outcome).toEqual({ kind: "refused", detail: expect.any(String) });
    expect(outcome).not.toMatchObject({ detail: expect.stringContaining("partial provider output") });
  });

  it.each([
    ["end_turn", /end|turn|complet|continuation|suggestion|no text/i],
    ["max_tokens", /token|limit|budget/i],
    ["stop_sequence", /sequence/i],
    ["pause_turn", /pause/i],
  ] as const)("distinguishes a valid empty %s from a provider failure", (stop_reason, reason) => {
    expect(completionResponseOutcome("anthropic", { stop_reason, content: [] })).toEqual({
      kind: "empty", text: "", detail: expect.stringMatching(reason),
    });
  });

  it("does not insert thinking when the model reaches its output limit before text", () => {
    expect(completionResponseOutcome("anthropic", {
      stop_reason: "max_tokens", content: [{ type: "thinking", text: "not editor text" }],
    })).toMatchObject({ kind: "empty", text: "" });
  });

  it("treats an explicitly empty text block at end_turn as no suggestion", () => {
    expect(completionResponseOutcome("anthropic", {
      stop_reason: "end_turn", content: [{ type: "text", text: "" }],
    })).toMatchObject({ kind: "empty", text: "" });
  });

  it.each([
    {}, { content: [] }, { stop_reason: "unexpected", content: [] },
    { stop_reason: "toString", content: [] }, { stop_reason: "constructor", content: [] },
  ])(
    "does not silently accept a malformed empty response: %j", (payload) => {
      expect(() => completionResponseOutcome("anthropic", payload)).toThrow();
    },
  );
});

describe("completion requests", () => {
  it("retries a contextual Anthropic refusal once and returns the exact request and payload used for the suggestion", async () => {
    const initial = withContext();
    const reduced = noteOnly();
    const original = structuredClone(initial);
    const withoutSupportingContext = vi.fn(() => reduced);
    const onRequest = vi.fn();
    const send = vi.fn<(request: CompletionRequest) => Promise<CompletionResponse>>()
      .mockResolvedValueOnce(refusal).mockResolvedValueOnce(success);

    const result = await runCompletionRequest({
      backend: "anthropic", request: initial, send, withoutSupportingContext, onRequest,
    });
    expect(send.mock.calls).toEqual([[initial], [reduced]]);
    expect(onRequest.mock.calls).toEqual([[initial, false], [reduced, true]]);
    expect(withoutSupportingContext).toHaveBeenCalledTimes(1);
    expect(initial).toEqual(original);
    expect(result.request).toBe(reduced);
    expect(result.payload).toBe(success);
    expect(result.outcome).toEqual({ kind: "text", text: " sat down." });
    expect(result.omittedSupportingContext).toBe(true);
  });

  it("ends with a refusal if the note-only retry is also refused", async () => {
    const initial = withContext();
    const reduced = noteOnly();
    const withoutSupportingContext = vi.fn(() => reduced);
    const send = vi.fn(async () => refusal);
    const result = await runCompletionRequest({
      backend: "anthropic", request: initial, send, withoutSupportingContext,
    });
    expect(send.mock.calls).toEqual([[initial], [reduced]]);
    expect(withoutSupportingContext).toHaveBeenCalledTimes(1);
    expect(result.request).toBe(reduced);
    expect(result.outcome.kind).toBe("refused");
    expect(result.omittedSupportingContext).toBe(true);
  });

  it("does not retry when there was no supporting context to remove", async () => {
    const request = noteOnly();
    const send = vi.fn(async () => refusal);
    const result = await runCompletionRequest({ backend: "anthropic", request, send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ request, outcome: { kind: "refused" }, omittedSupportingContext: false });
  });

  it.each([
    [success, "text"],
    [{ stop_reason: "end_turn", content: [] }, "empty"],
    [{ stop_reason: "max_tokens", content: [] }, "empty"],
  ] as const)("does not retry successful or naturally empty output (%s)", async (payload, kind) => {
    const request = withContext();
    const send = vi.fn(async () => payload as CompletionResponse);
    const withoutSupportingContext = vi.fn(noteOnly);
    const result = await runCompletionRequest({ backend: "anthropic", request, send, withoutSupportingContext });
    expect(result).toMatchObject({ request, outcome: { kind }, omittedSupportingContext: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(withoutSupportingContext).not.toHaveBeenCalled();
  });

  it.each([
    ["anthropic/claude-opus-4.6", { choices: [{ message: { content: " onward" } }] }],
    ["Qwen/Qwen3.5-9B-Base", { choices: [{ text: " onward" }] }],
  ] as const)("does not apply the direct Anthropic retry to %s", async (id, payload) => {
    const model = getCompletionModel(id);
    const request = buildCompletionRequest(model, snapshot, options);
    const send = vi.fn(async () => ({ ...payload, choices: [...payload.choices], stop_reason: "refusal" }));
    const withoutSupportingContext = vi.fn(() => request);
    const result = await runCompletionRequest({ backend: model.backend, request, send, withoutSupportingContext });
    expect(result.omittedSupportingContext).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(withoutSupportingContext).not.toHaveBeenCalled();
  });

  it("propagates API and transport errors without a note-only retry", async () => {
    for (const send of [
      vi.fn(async (): Promise<CompletionResponse> => ({ error: { message: "provider unavailable" } })),
      vi.fn(async (): Promise<CompletionResponse> => { throw new Error("transport failed"); }),
    ]) {
      const withoutSupportingContext = vi.fn(noteOnly);
      await expect(runCompletionRequest({
        backend: "anthropic", request: withContext(), send, withoutSupportingContext,
      })).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      expect(withoutSupportingContext).not.toHaveBeenCalled();
    }
  });

  it("makes no request after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const send = vi.fn(async () => success);
    const onRequest = vi.fn();
    await expect(runCompletionRequest({
      backend: "anthropic", request: withContext(), send, signal: controller.signal, onRequest,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(send).not.toHaveBeenCalled();
    expect(onRequest).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not send when onRequest cancels (note-only retry: %s)", async (cancelOnRetry) => {
    const controller = new AbortController();
    const send = vi.fn(async () => refusal);
    const onRequest = vi.fn((_request: CompletionRequest, omitted: boolean) => {
      if (omitted === cancelOnRetry) controller.abort();
    });
    await expect(runCompletionRequest({
      backend: "anthropic", request: withContext(), send, withoutSupportingContext: noteOnly,
      signal: controller.signal, onRequest,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(send).toHaveBeenCalledTimes(cancelOnRetry ? 1 : 0);
  });

  it.each([1, 2])("discards a stale response received during attempt %i", async (cancelOn) => {
    const controller = new AbortController();
    let attempts = 0;
    const send = vi.fn(async () => {
      if (++attempts === cancelOn) controller.abort();
      return attempts === 1 ? refusal : success;
    });
    const withoutSupportingContext = vi.fn(noteOnly);
    const onRequest = vi.fn();
    await expect(runCompletionRequest({
      backend: "anthropic", request: withContext(), send, withoutSupportingContext,
      signal: controller.signal, onRequest,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(send).toHaveBeenCalledTimes(cancelOn);
    expect(onRequest).toHaveBeenCalledTimes(cancelOn);
  });
});
