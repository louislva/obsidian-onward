import { describe, expect, it } from "vitest";
import {
  buildActiveLinePrompt,
  buildCompletionRequest,
  buildPrefillMessages,
  buildRawCompletionPrompt,
  canonicalizeCompletionPrefix,
  DEFAULT_MODEL_PRIORITY,
  FAILURE_COOLDOWN_BASE_MS,
  FAILURE_COOLDOWN_MAX_MS,
  formatCompletionPrompt,
  getCompletionModel,
  isOpenRouterFundingError,
  nextModelFailureCooldown,
  normalizeModelPriority,
  parsePromptCacheUsage,
  reconcileCompletionBoundary,
  requestStartDelay,
  reorderModelPriority,
  RAW_COMPLETION_STOP_SEQUENCES,
  sanitizeCompletion,
  shouldClearGhostText,
} from "./completion";

describe("completion request context", () => {
  const snapshot = {
    title: "Ideas",
    document: "The cat sat down.",
    cursor: 7,
  };

  it("builds a literal base-model prompt ending exactly at the cursor", () => {
    expect(buildRawCompletionPrompt(snapshot)).toBe(
      'user: vault.read "Ideas.md"\n\nassistant: The cat',
    );
  });

  it("removes trailing horizontal whitespace from model-facing prefixes", () => {
    expect(canonicalizeCompletionPrefix("The cat  ")).toBe("The cat");
    expect(canonicalizeCompletionPrefix("The cat  \n")).toBe("The cat  \n");

    const messages = buildPrefillMessages({
      title: "Ideas",
      document: "The cat  ",
      cursor: 9,
    });
    expect(messages.at(-1)?.content).toBe("The cat");
  });

  it("prefills the assistant with the document prefix and supplies full context", () => {
    const messages = buildPrefillMessages(snapshot);

    expect(messages.at(-1)).toEqual({
      role: "assistant",
      content: "The cat",
    });
    expect(messages.at(-2)).toEqual({
      role: "user",
      content: 'vault.read "Ideas.md"',
    });
  });

  it("reorders surrounding lines before a current-line prefill", () => {
    const lineSnapshot = {
      title: "Ideas",
      path: "Drafts/Ideas.md",
      document:
        "# Heading\nThe cat sat down.\n\nA later paragraph.",
      cursor: "# Heading\nThe cat".length,
    };

    expect(buildActiveLinePrompt(lineSnapshot)).toEqual({
      precedingCommand:
        "sed -n '1,1p' \"Drafts/Ideas.md\"",
      precedingLines: "# Heading\n",
      followingCommand:
        "sed -n '3,$p' \"Drafts/Ideas.md\"",
      followingLines: "\nA later paragraph.",
      currentLineCommand:
        "sed -n '2p' \"Drafts/Ideas.md\"",
      currentLinePrefix: "The cat",
    });

    expect(
      buildRawCompletionPrompt(lineSnapshot, undefined, true),
    ).toBe(
      [
        'user: sed -n \'1,1p\' "Drafts/Ideas.md"',
        "assistant: # Heading\n",
        'user: sed -n \'3,$p\' "Drafts/Ideas.md"',
        "assistant: \nA later paragraph.",
        'user: sed -n \'2p\' "Drafts/Ideas.md"',
        "assistant: The cat",
      ].join("\n\n"),
    );

    const messages = buildPrefillMessages(
      lineSnapshot,
      "native",
      undefined,
      true,
    );
    expect(messages.slice(-6)).toEqual([
      {
        role: "user",
        content: 'sed -n \'1,1p\' "Drafts/Ideas.md"',
      },
      { role: "assistant", content: "# Heading\n" },
      {
        role: "user",
        content: 'sed -n \'3,$p\' "Drafts/Ideas.md"',
      },
      { role: "assistant", content: "\nA later paragraph." },
      {
        role: "user",
        content: 'sed -n \'2p\' "Drafts/Ideas.md"',
      },
      { role: "assistant", content: "The cat" },
    ]);
  });

  it("omits empty surrounding ranges at the file boundaries", () => {
    expect(
      buildActiveLinePrompt({
        title: "One line",
        document: "The cat",
        cursor: 7,
      }),
    ).toEqual({
      currentLineCommand: "sed -n '1p' \"One line.md\"",
      currentLinePrefix: "The cat",
    });
  });

  it("serializes linked sources as command responses before the active file", () => {
    const promptContext = {
      resources: [
        {
          kind: "web" as const,
          target: "https://example.com/article",
          content: "# Example\n\nUseful web context.",
        },
        {
          kind: "file" as const,
          target: "Research/Related.md",
          content: "Useful vault context.",
        },
      ],
      discovered: 2,
      omitted: 0,
      timedOut: 0,
      journalCount: 0,
    };
    const withPath = {
      ...snapshot,
      path: "Drafts/Ideas.md",
    };

    expect(buildRawCompletionPrompt(withPath, promptContext)).toBe(
      [
        'user: web.read --format=markdown "https://example.com/article"',
        "assistant: # Example\n\nUseful web context.",
        'user: vault.read "Research/Related.md"',
        "assistant: Useful vault context.",
        'user: vault.read "Drafts/Ideas.md"',
        "assistant: The cat",
      ].join("\n\n"),
    );

    const messages = buildPrefillMessages(
      withPath,
      "native",
      promptContext,
    );
    expect(messages.slice(1)).toEqual([
      {
        role: "user",
        content:
          'web.read --format=markdown "https://example.com/article"',
      },
      {
        role: "assistant",
        content: "# Example\n\nUseful web context.",
      },
      {
        role: "user",
        content: 'vault.read "Research/Related.md"',
      },
      {
        role: "assistant",
        content: "Useful vault context.",
      },
      {
        role: "user",
        content: 'vault.read "Drafts/Ideas.md"',
      },
      {
        role: "assistant",
        content: "The cat",
      },
    ]);
  });

  it("treats an unknown saved ID as a generic OpenRouter model", () => {
    const model = getCompletionModel("google/gemini-2.5-flash-lite");
    expect(model.apiModel).toBe("google/gemini-2.5-flash-lite");
    expect(model.backend).toBe("openrouter-prefill");
    expect(model.prefillMode).toBe("assistant-history");
    expect(model.shortName).toBe("gemini-2.5-flash-li…");
  });

  it.each([
    "thinkingmachines/Inkling-2-Mini-Base",
    "Qwen/Qwen3.5-35B-A3B-Base",
    "Qwen/Qwen3.5-9B-Base",
  ])("builds a raw Tinker completions request for %s", (modelId) => {
    const model = getCompletionModel(modelId);
    expect(model.backend).toBe("tinker");
    const request = buildCompletionRequest(
      model,
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );

    expect(request.url).toContain("/oai/api/v1/completions");
    expect(request.body.model).toBe(modelId);
    expect(request.body.prompt).toBe(
      'user: vault.read "Ideas.md"\n\nassistant: The cat',
    );
    expect(request.body.stop).toEqual(
      RAW_COMPLETION_STOP_SEQUENCES,
    );
    expect(request.body.messages).toBeUndefined();
  });

  it("keeps Inkling opt-in and preserves explicitly saved Tinker rankings", () => {
    const inkling = "thinkingmachines/Inkling-2-Mini-Base";
    const ranking = [inkling, "anthropic/claude-opus-4.5"];
    expect(DEFAULT_MODEL_PRIORITY).not.toContain(inkling);
    expect(normalizeModelPriority(ranking)).toEqual(ranking);
    expect(normalizeModelPriority([])).toEqual([]);
    expect(getCompletionModel(inkling).prefillMode).toBeUndefined();
  });

  it("gives Inkling raw line-aware context and a raw prompt preview", () => {
    const request = buildCompletionRequest(
      getCompletionModel("thinkingmachines/Inkling-2-Mini-Base"),
      {
        title: "Ideas",
        document: "Before\nThe cat\nAfter",
        cursor: "Before\nThe cat".length,
      },
      {
        maxTokens: 64, temperature: 0.2, routeByLatency: true,
        lineContextEnabled: true,
      },
    );

    expect(request.body.prompt).toBe(
      'user: sed -n \'1,1p\' "Ideas.md"\n\nassistant: Before\n\n\n' +
      'user: sed -n \'3,$p\' "Ideas.md"\n\nassistant: After\n\n' +
      'user: sed -n \'2p\' "Ideas.md"\n\nassistant: The cat',
    );
    expect(formatCompletionPrompt(request).text).toBe(request.body.prompt);
    expect(request.body).toMatchObject({
      max_tokens: 64, temperature: 0.2, top_p: 0.9, stream: false,
    });
    for (const field of ["messages", "system", "provider", "session_id"]) {
      expect(request.body).not.toHaveProperty(field);
    }
  });

  it("builds a literal K2 assistant-prefill request", () => {
    const request = buildCompletionRequest(
      getCompletionModel("moonshotai/kimi-k2"),
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );

    expect(request.url).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
    expect(request.body.model).toBe("moonshotai/kimi-k2");
    expect(request.body.session_id).toMatch(/^onward-[0-9a-f]{8}$/u);
    expect(request.body.messages?.at(-1)).toEqual({
      role: "assistant",
      content: "The cat",
    });
    expect(request.body.provider).toEqual({ sort: "latency" });
    expect(request.body.stop).toBeUndefined();
  });

  it("passes line-aware layout through request construction", () => {
    const lineSnapshot = {
      title: "Ideas",
      document: "Before\nThe cat\nAfter",
      cursor: "Before\nThe cat".length,
    };
    const request = buildCompletionRequest(
      getCompletionModel("anthropic/claude-opus-4.5"),
      lineSnapshot,
      {
        maxTokens: 48,
        temperature: 0.1,
        routeByLatency: true,
        lineContextEnabled: true,
      },
    );

    expect(request.body.messages?.slice(-2)).toEqual([
      {
        role: "user",
        content: 'sed -n \'2p\' "Ideas.md"',
      },
      { role: "assistant", content: "The cat" },
    ]);
    expect(request.body.messages?.at(0)?.content).toContain(
      "lines surrounding one target line",
    );
    expect(request.body.messages?.at(-3)?.content).toEqual([
      {
        type: "text",
        text: "After",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("keeps the changing cursor line outside the prompt cache breakpoint", () => {
    const multilineSnapshot = {
      title: "Ideas",
      path: "Drafts/Ideas.md",
      document: "Stable first line\nChanging words",
      cursor: "Stable first line\nChanging words".length,
    };
    const request = buildCompletionRequest(
      getCompletionModel("anthropic/claude-opus-4.5"),
      multilineSnapshot,
      {
        maxTokens: 48,
        temperature: 0.1,
        routeByLatency: true,
      },
    );

    expect(request.body.messages?.at(-1)?.content).toEqual([
      {
        type: "text",
        text: "Stable first line\n",
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: "Changing words",
      },
    ]);
  });

  it("formats the exact model-facing prompt for inspection", () => {
    const rawRequest = buildCompletionRequest(
      getCompletionModel("Qwen/Qwen3.5-35B-A3B-Base"),
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );
    const chatRequest = buildCompletionRequest(
      getCompletionModel("moonshotai/kimi-k2"),
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );

    expect(formatCompletionPrompt(rawRequest)).toEqual({
      format: "Raw causal prompt",
      text: rawRequest.body.prompt,
    });
    expect(formatCompletionPrompt(chatRequest)).toEqual({
      format: "Chat messages (JSON)",
      text: JSON.stringify(chatRequest.body.messages, null, 2),
    });
  });

  it("applies latency routing to unpinned OpenRouter models", () => {
    const request = buildCompletionRequest(
      getCompletionModel("anthropic/claude-opus-4.6"),
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );

    expect(request.body.provider).toEqual({ sort: "latency" });
  });

  it("emulates prefill for Opus 4.6 with assistant-authored history", () => {
    const request = buildCompletionRequest(
      getCompletionModel("anthropic/claude-opus-4.6"),
      snapshot,
      { maxTokens: 48, temperature: 0.1, routeByLatency: true },
    );

    expect(request.body.messages?.at(-2)).toEqual({
      role: "assistant",
      content: "The cat",
    });
    expect(request.body.messages?.at(-1)?.role).toBe("user");
  });
});

describe("prompt-builder completion message behavior", () => {
  it("gives prefill models only the active document prefix", () => {
    const result = buildPrefillMessages({
      title: "Ideas",
      document: "The cat sat down.",
      cursor: 7,
    });

    expect(result.at(-1)?.content).toBe("The cat");
    expect(
      result.some(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes(" sat down."),
      ),
    ).toBe(false);
  });
});

describe("OpenRouter prompt cache accounting", () => {
  it("reports the recalled share of input tokens", () => {
    expect(
      parsePromptCacheUsage({
        prompt_tokens: 10_000,
        prompt_tokens_details: {
          cached_tokens: 7_500,
          cache_write_tokens: 2_000,
        },
      }),
    ).toEqual({
      promptTokens: 10_000,
      cachedTokens: 7_500,
      cacheWriteTokens: 2_000,
      percentage: 75,
    });
  });

  it("distinguishes missing cache telemetry from a measured zero", () => {
    expect(
      parsePromptCacheUsage({
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
    ).toEqual({
      promptTokens: 100,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      percentage: 0,
    });
    expect(
      parsePromptCacheUsage({ prompt_tokens: 100 }),
    ).toBeNull();
  });
});

describe("OpenRouter funding errors", () => {
  it("recognizes the credit messages OpenRouter returns", () => {
    expect(
      isOpenRouterFundingError(
        "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
      ),
    ).toBe(true);
    expect(isOpenRouterFundingError("Provider is out of funds")).toBe(
      true,
    );
    expect(
      isOpenRouterFundingError(
        "This request requires more credits than are available",
      ),
    ).toBe(true);
    expect(
      isOpenRouterFundingError(
        "You can only afford 120 tokens with the available balance",
      ),
    ).toBe(true);
  });

  it("does not hide unrelated provider failures", () => {
    expect(isOpenRouterFundingError("Rate limit exceeded")).toBe(false);
    expect(isOpenRouterFundingError("Provider unavailable")).toBe(false);
    expect(isOpenRouterFundingError("Invalid API key")).toBe(false);
  });
});

describe("requestStartDelay", () => {
  it("starts early enough for a result to land at the reveal time", () => {
    expect(requestStartDelay(2000, 1500)).toBe(500);
    expect(requestStartDelay(500, 1000)).toBe(0);
  });
});

describe("model fallback configuration", () => {
  it("defaults to Opus 4.6, Opus 4.5, then K2", () => {
    expect(DEFAULT_MODEL_PRIORITY).toEqual([
      "anthropic/claude-opus-4.6",
      "anthropic/claude-opus-4.5",
      "moonshotai/kimi-k2",
    ]);
  });

  it("migrates the legacy selected model to the top of the ranking", () => {
    const priority = normalizeModelPriority(
      undefined,
      "anthropic/claude-opus-4.5",
    );

    expect(priority[0]).toBe("anthropic/claude-opus-4.5");
    expect(priority).toHaveLength(DEFAULT_MODEL_PRIORITY.length);
    expect(new Set(priority).size).toBe(DEFAULT_MODEL_PRIORITY.length);
  });

  it("keeps K2's rank when normalizing a provider-qualified model ID", () => {
    const priority = normalizeModelPriority([
      "moonshotai/kimi-k2::provider-route",
      "Qwen/Qwen3.5-9B-Base",
    ]);

    expect(priority.slice(0, 2)).toEqual([
      "moonshotai/kimi-k2",
      "Qwen/Qwen3.5-9B-Base",
    ]);
    expect(priority).toHaveLength(2);
  });

  it("keeps an explicit saved order, including arbitrary model IDs", () => {
    const priority = normalizeModelPriority([
      "anthropic/claude-opus-4.6",
      "not-a-model",
      "anthropic/claude-opus-4.6",
      "mistralai/mistral-small-3.2-24b-instruct",
      "Qwen/Qwen3.5-9B-Base",
    ]);

    expect(priority).toEqual([
      "anthropic/claude-opus-4.6",
      "mistralai/mistral-small-3.2-24b-instruct",
      "Qwen/Qwen3.5-9B-Base",
    ]);
  });

  it("preserves an explicitly empty model list", () => {
    expect(normalizeModelPriority([])).toEqual([]);
  });

  it("turns an arbitrary OpenRouter ID into a compatible prefill model", () => {
    const model = getCompletionModel(
      "mistralai/mistral-small-3.2-24b-instruct",
    );

    expect(model).toMatchObject({
      backend: "openrouter-prefill",
      apiModel: "mistralai/mistral-small-3.2-24b-instruct",
      prefillMode: "assistant-history",
    });
    expect(model.shortName.length).toBeLessThanOrEqual(20);
  });

  it("moves a model before a later row", () => {
    expect(
      reorderModelPriority(
        ["a", "b", "c", "d"],
        "a",
        "c",
        "before",
      ),
    ).toEqual(["b", "a", "c", "d"]);
  });

  it("moves a model after an earlier row", () => {
    expect(
      reorderModelPriority(
        ["a", "b", "c", "d"],
        "d",
        "b",
        "after",
      ),
    ).toEqual(["a", "b", "d", "c"]);
  });

  it("leaves invalid or self-drops unchanged", () => {
    const priority = ["a", "b", "c"];

    expect(
      reorderModelPriority(priority, "b", "b", "before"),
    ).toBe(priority);
    expect(
      reorderModelPriority(priority, "missing", "b", "after"),
    ).toBe(priority);
  });
});

describe("model failure cooldown", () => {
  it("starts with a 30-second cooldown", () => {
    const state = nextModelFailureCooldown(undefined, 1_000, 2_000);

    expect(state.level).toBe(0);
    expect(state.cooldownMs).toBe(FAILURE_COOLDOWN_BASE_MS);
    expect(state.cooldownUntil).toBe(
      2_000 + FAILURE_COOLDOWN_BASE_MS,
    );
  });

  it("doubles when the model fails immediately after its cooldown", () => {
    const first = nextModelFailureCooldown(undefined, 1_000, 2_000);
    const second = nextModelFailureCooldown(
      first,
      first.cooldownUntil + 1,
      first.cooldownUntil + 2_000,
    );
    const third = nextModelFailureCooldown(
      second,
      second.cooldownUntil + 1,
      second.cooldownUntil + 2_000,
    );

    expect(second.cooldownMs).toBe(FAILURE_COOLDOWN_BASE_MS * 2);
    expect(third.cooldownMs).toBe(FAILURE_COOLDOWN_BASE_MS * 4);
  });

  it("returns to the base cooldown after a stable recovery window", () => {
    const first = nextModelFailureCooldown(undefined, 1_000, 2_000);
    const recoveredFailure = nextModelFailureCooldown(
      first,
      first.cooldownUntil + 30_001,
      first.cooldownUntil + 31_000,
    );

    expect(recoveredFailure.level).toBe(0);
    expect(recoveredFailure.cooldownMs).toBe(FAILURE_COOLDOWN_BASE_MS);
  });

  it("caps exponential cooldown at 30 minutes", () => {
    let state = nextModelFailureCooldown(undefined, 1_000, 2_000);
    for (let index = 0; index < 12; index += 1) {
      state = nextModelFailureCooldown(
        state,
        state.cooldownUntil + 1,
        state.cooldownUntil + 2,
      );
    }

    expect(state.cooldownMs).toBe(FAILURE_COOLDOWN_MAX_MS);
  });
});

describe("shouldClearGhostText", () => {
  it("clears inside the original document or cursor transaction", () => {
    expect(shouldClearGhostText(true, false, true)).toBe(true);
    expect(shouldClearGhostText(false, true, true)).toBe(true);
  });

  it("keeps ghost text for unrelated transactions only", () => {
    expect(shouldClearGhostText(false, false, true)).toBe(false);
    expect(shouldClearGhostText(false, false, false)).toBe(true);
  });
});

describe("reconcileCompletionBoundary", () => {
  function apply(
    document: string,
    completion: string,
  ): { result: string; insertion: ReturnType<typeof reconcileCompletionBoundary> } {
    const snapshot = {
      title: "Note",
      document,
      cursor: document.length,
    };
    const insertion = reconcileCompletionBoundary(completion, snapshot);
    return {
      result:
        document.slice(0, insertion.replaceFrom) +
        insertion.text +
        document.slice(snapshot.cursor),
      insertion,
    };
  }

  it("gives the following token ownership of the inter-word space", () => {
    expect(apply("Hello", "world").result).toBe("Hello world");
    expect(apply("Hello,", "world").result).toBe("Hello, world");
    expect(apply("(", "world").result).toBe("(world");
  });

  it("deduplicates an already typed boundary space", () => {
    expect(apply("Hello ", " world").result).toBe("Hello world");
    expect(apply("Hello ", "world").result).toBe("Hello world");
    expect(apply("Hello", "   world").result).toBe("Hello world");
  });

  it("attaches punctuation and replaces accidental spaces before it", () => {
    expect(apply("Hello", " , world").result).toBe("Hello, world");
    const corrected = apply("Hello  ", " , world");
    expect(corrected.result).toBe("Hello, world");
    expect(corrected.insertion.replaceFrom).toBe(5);
  });

  it("preserves newlines and Markdown hard-break spaces", () => {
    expect(apply("Hello  ", "\nworld").result).toBe("Hello  \nworld");
  });
});

describe("sanitizeCompletion", () => {
  const snapshot = {
    title: "Note",
    document: "This is a sen",
    cursor: 13,
  };

  it("preserves the leading space needed at the insertion point", () => {
    expect(sanitizeCompletion(" tence.", snapshot)).toBe(" tence.");
    expect(sanitizeCompletion("§ tence.", snapshot)).toBe(" tence.");
  });

  it("removes fences and meta answers", () => {
    expect(sanitizeCompletion("```text\n tence.\n```", snapshot)).toBe(
      " tence.",
    );
    expect(sanitizeCompletion("Sure, here is a continuation", snapshot)).toBe(
      "",
    );
  });

  it("preserves intentional spaces before generated Markdown line breaks", () => {
    expect(sanitizeCompletion(" line  \nnext", snapshot)).toBe(
      " line  \nnext",
    );
  });

  it("does not duplicate text after the cursor", () => {
    expect(
      sanitizeCompletion(" brown fox jumps", {
        title: "Note",
        document: "The quick fox jumps.",
        cursor: 9,
      }),
    ).toBe(" brown");
  });

  it("removes a generated synthetic transcript tail", () => {
    expect(
      sanitizeCompletion(
        "tence.\n\nuser: journal.read \"Journal/2026-07-24.md\"\n\nassistant: tasks",
        snapshot,
      ),
    ).toBe("tence.");
  });

  it("rejects a completion that is only synthetic transcript scaffolding", () => {
    expect(
      sanitizeCompletion(
        'user: journal.read "Journal/2026-07-24.md"',
        snapshot,
      ),
    ).toBe("");
  });
});
