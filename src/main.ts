import {
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import {
  App,
  FileSystemAdapter,
  FuzzySuggestModal,
  MarkdownView,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  requestUrl,
  type FuzzyMatch,
} from "obsidian";
import {
  DEFAULT_PROMPT_CONTEXT_OPTIONS,
  PromptContextLoader,
} from "./prompt-context";
import type { PromptContext } from "./prompt-format";
import {
  ANTHROPIC_MODEL_PREFIX,
  buildCompletionRequest,
  COMPLETION_MODELS,
  DEFAULT_MODEL_PRIORITY,
  formatCompletionPrompt,
  getCompletionModel,
  isOpenRouterFundingError,
  nextModelFailureCooldown,
  normalizeModelPriority,
  parsePromptCacheUsage,
  reconcileCompletionBoundary,
  reorderModelPriority,
  requestStartDelay,
  sanitizeCompletion,
  shouldClearGhostText,
  type CompletionBackend,
  type CompletionModel,
  type CompletionRequest,
  type CompletionSnapshot,
  type FormattedCompletionPrompt,
  type ModelFailureCooldown,
  type ModelDropPlacement,
  type PromptCacheUsage,
} from "./completion";
import {
  completionHeaders,
  runCompletionRequest,
  type CompletionResponse,
} from "./provider-api";
import {
  createPendingTrainingExample,
  resolveTrainingDataFolder,
  writeTrainingDataRecord,
  type PendingTrainingExample,
  type TrainingOutcome,
} from "./training-data";
import {
  completionSwipeAction,
  completionTouchIntent,
  pointNearRectangle,
} from "./touch-gesture";

interface InlineCompleteSettings {
  apiKey: string;
  anthropicApiKey: string;
  tinkerApiKey: string;
  modelPriority: string[];
  pauseDelayMs: number;
  requestHeadStartMs: number;
  maxTokens: number;
  temperature: number;
  enabled: boolean;
  routeByLatency: boolean;
  lineContextEnabled: boolean;
  linkedContextEnabled: boolean;
  linkedContextMaxCharacters: number;
  recentJournalContextEnabled: boolean;
  dailyJournalFolder: string;
  saveTrainingData: boolean;
  trainingDataPath: string;
}

const DEFAULT_SETTINGS: InlineCompleteSettings = {
  apiKey: "",
  anthropicApiKey: "",
  tinkerApiKey: "",
  modelPriority: DEFAULT_MODEL_PRIORITY,
  pauseDelayMs: 2000,
  requestHeadStartMs: 1500,
  maxTokens: 64,
  temperature: 1,
  enabled: true,
  routeByLatency: true,
  lineContextEnabled: true,
  linkedContextEnabled: true,
  linkedContextMaxCharacters:
    DEFAULT_PROMPT_CONTEXT_OPTIONS.maxTotalCharacters,
  recentJournalContextEnabled: true,
  dailyJournalFolder:
    DEFAULT_PROMPT_CONTEXT_OPTIONS.journalFolder,
  saveTrainingData: false,
  trainingDataPath: "",
};

interface GhostText {
  pos: number;
  replaceFrom: number;
  text: string;
  modelId: string;
}

interface OpenRouterCatalogModel {
  id: string;
  name: string;
}

interface OpenRouterModelsResponse {
  data?: Array<{
    id?: unknown;
    name?: unknown;
    architecture?: {
      output_modalities?: unknown;
    };
  }>;
}

interface ModelCircuitState extends ModelFailureCooldown {
  lastError: string;
  fundingError: boolean;
}

interface FailedModelAttempt {
  model: CompletionModel;
  message: string;
  cooldownMs: number;
  fundingError: boolean;
}

interface PromptPreview extends FormattedCompletionPrompt {
  model: CompletionModel;
  builtAt: number;
}

interface PromptCacheObservation {
  model: CompletionModel;
  usage: PromptCacheUsage | null;
}

interface ActiveCompletionSwipe {
  touchId: number;
  startX: number;
  startY: number;
  horizontalLocked: boolean;
}

type CompletionStatus =
  | "idle"
  | "waiting"
  | "generating"
  | "hidden"
  | "shown"
  | "missing-key"
  | "out-of-funds"
  | "refused"
  | "error";

const STATUS_LABELS: Record<CompletionStatus, string> = {
  idle: "idle",
  waiting: "waiting",
  generating: "generating",
  hidden: "generated · not shown",
  shown: "generated · shown",
  "missing-key": "missing key",
  "out-of-funds": "out of funds",
  refused: "refused",
  error: "error",
};

class ProviderRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

const setGhostText = StateEffect.define<GhostText | null>();

class GhostTextWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  eq(other: GhostTextWidget): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const element = document.createElement("span");
    element.className = "onward-ghost";
    element.textContent = this.text;
    element.setAttribute("aria-label", `Suggestion: ${this.text}`);
    return element;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const ghostTextField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    value = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setGhostText)) continue;
      if (!effect.value) return Decoration.none;

      return Decoration.set([
        Decoration.widget({
          widget: new GhostTextWidget(effect.value.text),
          side: 1,
        }).range(effect.value.pos),
      ]);
    }

    if (
      shouldClearGhostText(
        transaction.docChanged,
        transaction.selection !== undefined,
        transaction.newSelection.main.empty,
      )
    ) {
      return Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

class CompletionController {
  private requestTimer: number | null = null;
  private revealTimer: number | null = null;
  private abortController: AbortController | null = null;
  private deferredGhostClearTimer: number | null = null;
  private generation = 0;
  private revealAt = 0;
  private suggestion: GhostText | null = null;
  private trainingExample: PendingTrainingExample | null = null;
  private dismissedUntilChange = false;
  private activeSwipe: ActiveCompletionSwipe | null = null;

  constructor(
    readonly view: EditorView,
    readonly plugin: InlineCompletePlugin,
  ) {
    if (Platform.isMobile) {
      window.addEventListener(
        "touchstart",
        this.handleTouchStart,
        { capture: true, passive: false },
      );
      window.addEventListener(
        "touchmove",
        this.handleTouchMove,
        { capture: true, passive: false },
      );
      window.addEventListener(
        "touchend",
        this.handleTouchEnd,
        { capture: true, passive: false },
      );
      window.addEventListener(
        "touchcancel",
        this.handleTouchCancel,
        { capture: true, passive: false },
      );
    }
    this.schedule();
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) {
      this.dismissedUntilChange = false;
      // The state field clears the ghost text as part of this transaction.
      // Dispatching another transaction from ViewPlugin.update is forbidden.
      this.cancel(false);
      this.schedule();
      return;
    }

    if (update.selectionSet) {
      // The selection transaction clears the ghost text in ghostTextField.
      this.cancel(false);
      this.schedule();
      return;
    }

    if (update.focusChanged) {
      if (this.view.hasFocus) this.schedule();
      else {
        this.cancel(false);
        this.clearGhostAfterUpdate();
        this.plugin.setStatus("idle", "Editor is not focused");
      }
    }
  }

  destroy(): void {
    if (Platform.isMobile) {
      window.removeEventListener(
        "touchstart",
        this.handleTouchStart,
        true,
      );
      window.removeEventListener(
        "touchmove",
        this.handleTouchMove,
        true,
      );
      window.removeEventListener(
        "touchend",
        this.handleTouchEnd,
        true,
      );
      window.removeEventListener(
        "touchcancel",
        this.handleTouchCancel,
        true,
      );
    }
    this.activeSwipe = null;
    this.cancel(false);
    if (this.deferredGhostClearTimer !== null) {
      window.clearTimeout(this.deferredGhostClearTimer);
      this.deferredGhostClearTimer = null;
    }
    this.plugin.unregisterController(this);
  }

  accept(): boolean {
    if (!this.suggestion) return false;

    const { pos, replaceFrom, text } = this.suggestion;
    this.resolveTrainingExample("accepted");
    this.cancel(true);
    this.view.dispatch({
      changes: { from: replaceFrom, to: pos, insert: text },
      selection: { anchor: replaceFrom + text.length },
      scrollIntoView: true,
    });
    return true;
  }

  dismiss(): boolean {
    if (
      !this.suggestion &&
      !this.trainingExample &&
      this.requestTimer === null &&
      this.revealTimer === null &&
      !this.abortController
    ) {
      return false;
    }

    const hadSuggestion = this.suggestion !== null;
    const hadGeneratedCompletion = this.trainingExample !== null;
    const suggestionModel = this.suggestion
      ? getCompletionModel(this.suggestion.modelId)
      : this.trainingExample
        ? getCompletionModel(this.trainingExample.model.id)
        : undefined;
    this.dismissedUntilChange = true;
    this.resolveTrainingExample("hard_rejected");
    this.cancel(true);
    this.plugin.setStatus(
      hadSuggestion || hadGeneratedCompletion ? "hidden" : "idle",
      hadSuggestion
        ? "Suggestion dismissed"
        : hadGeneratedCompletion
          ? "Generated completion dismissed before display"
          : "Completion cancelled",
      suggestionModel,
    );
    return true;
  }

  triggerNow(): void {
    this.dismissedUntilChange = false;
    this.cancel(true);
    this.revealAt = Date.now();
    void this.request();
  }

  refresh(): void {
    this.dismissedUntilChange = false;
    this.cancel(true);
    this.schedule();
  }

  private readonly handleTouchStart = (event: TouchEvent): void => {
    const touch = event.changedTouches.item(0);
    if (
      event.touches.length !== 1 ||
      !touch ||
      !this.suggestion ||
      !this.eventBelongsToEditor(event) ||
      !this.pointNearSuggestion(touch.clientX, touch.clientY)
    ) {
      return;
    }

    this.activeSwipe = {
      touchId: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      horizontalLocked: false,
    };
    // Keep native default handling alive so a vertical gesture can scroll.
    // Stop Obsidian's outer gesture listeners from claiming this candidate.
    event.stopImmediatePropagation();
  };

  private readonly handleTouchMove = (event: TouchEvent): void => {
    const swipe = this.activeSwipe;
    if (!swipe) return;
    const touch = this.findTouch(event.touches, swipe.touchId);
    if (!touch) return;

    const intent = completionTouchIntent(
      touch.clientX - swipe.startX,
      touch.clientY - swipe.startY,
    );
    if (!swipe.horizontalLocked && intent === "vertical") {
      this.activeSwipe = null;
      return;
    }
    if (intent === "horizontal") swipe.horizontalLocked = true;

    event.stopImmediatePropagation();
    if (swipe.horizontalLocked && event.cancelable) {
      event.preventDefault();
    }
  };

  private readonly handleTouchEnd = (event: TouchEvent): void => {
    const swipe = this.activeSwipe;
    if (!swipe) return;
    const touch = this.findTouch(
      event.changedTouches,
      swipe.touchId,
    );
    if (!touch) return;
    this.activeSwipe = null;

    const action = completionSwipeAction(
      touch.clientX - swipe.startX,
      touch.clientY - swipe.startY,
    );
    if (!swipe.horizontalLocked || !action) return;

    event.stopImmediatePropagation();
    if (event.cancelable) event.preventDefault();
    if (action === "accept") {
      this.accept();
    } else {
      this.dismiss();
    }
    this.view.focus();
  };

  private readonly handleTouchCancel = (event: TouchEvent): void => {
    const swipe = this.activeSwipe;
    if (
      !swipe ||
      !this.findTouch(event.changedTouches, swipe.touchId)
    ) {
      return;
    }
    this.activeSwipe = null;
  };

  private eventBelongsToEditor(event: Event): boolean {
    return (
      event.target instanceof Node &&
      this.view.dom.contains(event.target)
    );
  }

  private findTouch(
    touches: TouchList,
    identifier: number,
  ): Touch | null {
    for (let index = 0; index < touches.length; index += 1) {
      const touch = touches.item(index);
      if (touch?.identifier === identifier) return touch;
    }
    return null;
  }

  private pointNearSuggestion(x: number, y: number): boolean {
    const suggestionElements =
      this.view.dom.querySelectorAll<HTMLElement>(".onward-ghost");
    for (const element of Array.from(suggestionElements)) {
      for (const rectangle of Array.from(element.getClientRects())) {
        if (pointNearRectangle(x, y, rectangle)) return true;
      }
    }
    return false;
  }

  private eligible(): boolean {
    return (
      this.plugin.settings.enabled &&
      !this.dismissedUntilChange &&
      this.view.hasFocus &&
      this.view.state.selection.main.empty
    );
  }

  private schedule(): void {
    if (!this.eligible()) {
      if (this.view.hasFocus) {
        this.plugin.setStatus("idle", "Completions are not currently scheduled");
      }
      return;
    }

    this.plugin.setStatus("waiting", "Waiting for the writing pause");
    this.revealAt = Date.now() + this.plugin.settings.pauseDelayMs;
    const contextHeadStartMs = this.plugin.settings.linkedContextEnabled
      ? DEFAULT_PROMPT_CONTEXT_OPTIONS.webWaitMs
      : 0;
    const delay = requestStartDelay(
      this.plugin.settings.pauseDelayMs,
      this.plugin.settings.requestHeadStartMs + contextHeadStartMs,
    );
    this.requestTimer = window.setTimeout(() => {
      this.requestTimer = null;
      void this.request();
    }, delay);
  }

  private async request(): Promise<void> {
    if (!this.eligible()) return;

    const candidates = this.plugin.getEligibleModels();
    if (candidates.length === 0) {
      this.plugin.notifyNoEligibleModels();
      return;
    }

    const document = this.view.state.doc.toString();
    const cursor = this.view.state.selection.main.head;
    const activeView = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile =
      activeView?.file ?? this.plugin.app.workspace.getActiveFile();
    const title =
      activeFile?.basename ??
      "Untitled";
    const snapshot: CompletionSnapshot = {
      title,
      path: activeFile?.path,
      document,
      cursor,
    };
    const generation = ++this.generation;
    const controller = new AbortController();
    this.abortController = controller;

    try {
      let promptContext: PromptContext | undefined;
      if (
        this.plugin.settings.linkedContextEnabled &&
        activeFile
      ) {
        this.plugin.setStatus(
          "generating",
          "Reading linked notes and webpages for prompt context",
        );
        promptContext = await this.plugin.promptContextLoader.load(
          document,
          activeFile,
          controller.signal,
          {
            ...DEFAULT_PROMPT_CONTEXT_OPTIONS,
            maxTotalCharacters:
              this.plugin.settings.linkedContextMaxCharacters,
            includeRecentJournals:
              this.plugin.settings.recentJournalContextEnabled,
            journalFolder:
              this.plugin.settings.dailyJournalFolder,
          },
        );
        if (
          controller.signal.aborted ||
          generation !== this.generation
        ) {
          return;
        }
      }

      await this.waitForModelRequestWindow(controller.signal);
      if (
        controller.signal.aborted ||
        generation !== this.generation
      ) {
        return;
      }

      const linkedResourceCount = promptContext
        ? promptContext.resources.length - promptContext.journalCount
        : 0;
      const contextDetail = promptContext
        ? [
            promptContext.journalCount > 0
              ? `${promptContext.journalCount} recent journal${promptContext.journalCount === 1 ? "" : "s"} loaded`
              : "",
            linkedResourceCount > 0
              ? `${linkedResourceCount} linked resource${linkedResourceCount === 1 ? "" : "s"} loaded`
              : "",
            promptContext.resources.length === 0
              ? "No supporting resources loaded"
              : "",
            promptContext.omitted > 0
              ? `${promptContext.omitted} omitted`
              : "",
            promptContext.timedOut > 0
              ? `${promptContext.timedOut} still loading for a later request`
              : "",
          ]
            .filter(Boolean)
            .join("; ")
        : "Linked context disabled or unavailable";
      const failures: FailedModelAttempt[] = [];
      let result:
        | {
            model: CompletionModel;
            raw: string;
            request: CompletionRequest;
            completionContextDetail: string;
            emptyDetail?: string;
          }
        | undefined;

      for (const model of candidates) {
        if (controller.signal.aborted || generation !== this.generation) {
          return;
        }
        if (this.plugin.isModelCoolingDown(model.id)) continue;

        const apiKey = this.plugin.getApiKey(model.backend);
        if (!apiKey) continue;

        this.plugin.setStatus(
          "generating",
          failures.length > 0
            ? `Trying ${model.label} after ${failures.length} failed fallback attempt${failures.length === 1 ? "" : "s"}. ${contextDetail}`
            : `Requesting ${model.label}. ${contextDetail}`,
          model,
        );
        const attemptStartedAt = Date.now();

        try {
          const isTinker = model.backend === "tinker";
          const service = isTinker ? "Tinker" : model.backend === "anthropic" ? "Anthropic" : "OpenRouter";
          const headers = completionHeaders(model.backend, apiKey);
          const requestOptions = {
            maxTokens: this.plugin.settings.maxTokens,
            temperature: this.plugin.settings.temperature,
            routeByLatency: this.plugin.settings.routeByLatency,
            promptContext,
            lineContextEnabled: this.plugin.settings.lineContextEnabled,
          };
          const attempt = await runCompletionRequest({
            backend: model.backend,
            request: buildCompletionRequest(model, snapshot, requestOptions),
            signal: controller.signal,
            withoutSupportingContext: promptContext?.resources.length
              ? () => buildCompletionRequest(model, snapshot, {
                  ...requestOptions,
                  promptContext: undefined,
                })
              : undefined,
            onRequest: (request, omittedSupportingContext) => {
              this.plugin.rememberPrompt(model, request);
              if (omittedSupportingContext) {
                this.plugin.setStatus(
                  "generating",
                  "Anthropic declined the request with supporting context; retrying once with only the current note",
                  model,
                );
              }
            },
            send: async (request) => {
              let payload: CompletionResponse;
              let responseOk: boolean;
              let responseStatus: number;
              if (isTinker || !Platform.isDesktopApp) {
                const response = await requestUrl({
                  url: request.url,
                  method: "POST",
                  headers,
                  body: JSON.stringify(request.body),
                  throw: false,
                });
                responseStatus = response.status;
                responseOk = response.status >= 200 && response.status < 300;
                try {
                  payload = response.json as CompletionResponse;
                } catch {
                  throw new Error(`${service} returned an invalid response`);
                }
              } else {
                const response = await fetch(request.url, {
                  method: "POST",
                  signal: controller.signal,
                  headers,
                  body: JSON.stringify(request.body),
                });
                responseStatus = response.status;
                responseOk = response.ok;
                try {
                  payload = (await response.json()) as CompletionResponse;
                } catch {
                  throw new Error(`${service} returned an invalid response`);
                }
              }
              if (!responseOk) {
                throw new ProviderRequestError(
                  payload.error?.message ??
                    payload.detail ??
                    `${service} returned ${responseStatus}`,
                  responseStatus,
                );
              }
              return payload;
            },
          });
          if (generation !== this.generation) return;
          if (!isTinker) {
            this.plugin.recordPromptCacheUsage(model, attempt.payload.usage);
          }
          this.plugin.recordModelSuccess(model.id);
          const completionContextDetail = attempt.omittedSupportingContext
            ? "Supporting context omitted after Anthropic declined the context-enriched request; used only the current note"
            : contextDetail;
          if (attempt.outcome.kind === "refused") {
            this.plugin.setStatus(
              "refused",
              `${attempt.outcome.detail}. ${completionContextDetail}. No text was inserted; the model remains available for the next edit.`,
              model,
            );
            return;
          }
          result = {
            model,
            raw: attempt.outcome.text,
            request: attempt.request,
            completionContextDetail,
            emptyDetail: attempt.outcome.kind === "empty"
              ? attempt.outcome.detail
              : undefined,
          };
          break;
        } catch (error) {
          if (controller.signal.aborted) return;

          failures.push(
            this.plugin.recordModelFailure(
              model,
              attemptStartedAt,
              error,
            ),
          );
        }
      }

      if (!result) {
        this.plugin.notifyFallbacksExhausted(failures);
        return;
      }
      const { model, raw, request, completionContextDetail, emptyDetail } = result;
      const text = sanitizeCompletion(raw, snapshot);
      const insertion = text
        ? reconcileCompletionBoundary(text, snapshot)
        : { text: "", replaceFrom: snapshot.cursor };
      const trainingExample = this.plugin.createTrainingExample({
        model,
        snapshot,
        request,
        raw,
        sanitized: text,
        displayed: insertion.text,
        replaceFrom: insertion.replaceFrom,
      });
      if (controller.signal.aborted || generation !== this.generation) {
        if (trainingExample) {
          this.plugin.finishTrainingExample(
            trainingExample,
            "soft_rejected",
          );
        }
        return;
      }
      if (!this.snapshotStillCurrent(snapshot)) {
        if (trainingExample) {
          this.plugin.finishTrainingExample(
            trainingExample,
            "soft_rejected",
          );
        }
        this.plugin.setStatus(
          "hidden",
          `A completion arrived after the document changed. ${completionContextDetail}`,
          model,
        );
        return;
      }
      this.resolveTrainingExample("soft_rejected");
      this.trainingExample = trainingExample;

      if (!text) {
        this.resolveTrainingExample("soft_rejected");
        this.plugin.setStatus(
          "hidden",
          `${raw
            ? "The generated text was filtered as empty, duplicated, or meta commentary"
            : emptyDetail ?? "The model returned no completion text"}. ${completionContextDetail}`,
          model,
        );
        return;
      }
      if (!insertion.text) {
        this.resolveTrainingExample("soft_rejected");
        this.plugin.setStatus(
          "hidden",
          `The completion contained only redundant boundary whitespace. ${completionContextDetail}`,
          model,
        );
        return;
      }

      const show = (): void => {
        if (generation !== this.generation || controller.signal.aborted) {
          this.resolveTrainingExample("soft_rejected");
          return;
        }
        if (!this.eligible() || !this.snapshotStillCurrent(snapshot)) {
          this.resolveTrainingExample("soft_rejected");
          this.plugin.setStatus(
            "hidden",
            `A valid completion was generated but was no longer eligible to display. ${completionContextDetail}`,
            model,
          );
          return;
        }
        this.suggestion = {
          pos: snapshot.cursor,
          replaceFrom: insertion.replaceFrom,
          text: insertion.text,
          modelId: model.id,
        };
        this.view.dispatch({
          effects: setGhostText.of(this.suggestion),
        });
        this.plugin.setStatus(
          "shown",
          [
            `Showing ${insertion.text.length} generated characters`,
            failures.length > 0
              ? `Fallback succeeded after ${failures.map((failure) => failure.model.shortName).join(", ")} failed`
              : "",
            completionContextDetail,
          ]
            .filter(Boolean)
            .join(". "),
          model,
        );
      };

      const remaining = this.revealAt - Date.now();
      if (remaining > 0) {
        this.plugin.setStatus(
          "waiting",
          `${failures.length > 0
            ? `Fallback completion generated by ${model.label}; waiting for the reveal time`
            : "Completion generated; waiting for the reveal time"}. ${completionContextDetail}`,
          model,
        );
        this.revealTimer = window.setTimeout(() => {
          this.revealTimer = null;
          show();
        }, remaining);
      } else {
        show();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.plugin.notifyRequestError(error);
      }
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  private snapshotStillCurrent(snapshot: CompletionSnapshot): boolean {
    return (
      this.view.state.selection.main.head === snapshot.cursor &&
      this.view.state.selection.main.empty &&
      this.view.state.doc.toString() === snapshot.document
    );
  }

  private async waitForModelRequestWindow(
    signal: AbortSignal,
  ): Promise<void> {
    const modelRequestAt =
      this.revealAt - this.plugin.settings.requestHeadStartMs;
    const remaining = modelRequestAt - Date.now();
    if (remaining <= 0 || signal.aborted) return;

    await new Promise<void>((resolve) => {
      const finish = (): void => {
        window.clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = window.setTimeout(finish, remaining);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private clearGhostAfterUpdate(): void {
    if (this.deferredGhostClearTimer !== null) return;

    this.deferredGhostClearTimer = window.setTimeout(() => {
      this.deferredGhostClearTimer = null;
      this.view.dispatch({ effects: setGhostText.of(null) });
    }, 0);
  }

  private resolveTrainingExample(outcome: TrainingOutcome): void {
    if (!this.trainingExample) return;
    const example = this.trainingExample;
    this.trainingExample = null;
    this.plugin.finishTrainingExample(example, outcome);
  }

  private cancel(clearGhost: boolean): void {
    this.resolveTrainingExample("soft_rejected");
    this.activeSwipe = null;
    this.generation += 1;
    if (this.requestTimer !== null) {
      window.clearTimeout(this.requestTimer);
      this.requestTimer = null;
    }
    if (this.revealTimer !== null) {
      window.clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
    this.suggestion = null;
    if (clearGhost) {
      this.view.dispatch({ effects: setGhostText.of(null) });
    }
  }
}

class PromptPreviewModal extends Modal {
  constructor(
    app: App,
    private readonly model: CompletionModel,
    private readonly preview: PromptPreview | null,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("onward-prompt-modal");
    this.titleEl.setText("Onward prompt");
    this.contentEl.empty();

    if (!this.preview) {
      this.contentEl.createEl("p", {
        text: `No prompt has been built for ${this.model.label} yet. Wait for a completion request, then click the status item again.`,
      });
      return;
    }

    this.contentEl.createEl("p", {
      cls: "onward-prompt-meta",
      text: [
        this.preview.model.label,
        this.preview.format,
        `${this.preview.text.length.toLocaleString()} characters`,
        new Date(this.preview.builtAt).toLocaleTimeString(),
      ].join(" · "),
    });
    const prompt = this.contentEl.createEl("textarea", {
      cls: "onward-prompt-text",
      attr: {
        "aria-label": `Full prompt sent to ${this.preview.model.label}`,
        readonly: "true",
        spellcheck: "false",
        wrap: "off",
      },
    });
    prompt.value = this.preview.text;
    prompt.setSelectionRange(0, 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ModelSuggestModal extends FuzzySuggestModal<OpenRouterCatalogModel> {
  constructor(
    app: App,
    private readonly models: OpenRouterCatalogModel[],
    private readonly chooseModel: (
      model: OpenRouterCatalogModel,
    ) => Promise<void>,
    provider = "OpenRouter",
  ) {
    super(app);
    this.setPlaceholder(`Search ${provider} model IDs…`);
    this.emptyStateText = `No matching ${provider} models`;
  }

  getItems(): OpenRouterCatalogModel[] {
    return this.models;
  }

  getItemText(model: OpenRouterCatalogModel): string {
    return `${model.id} ${model.name}`;
  }

  renderSuggestion(
    match: FuzzyMatch<OpenRouterCatalogModel>,
    el: HTMLElement,
  ): void {
    el.createDiv({
      cls: "onward-model-picker-id",
      text: match.item.id,
    });
    if (match.item.name && match.item.name !== match.item.id) {
      el.createDiv({
        cls: "onward-model-picker-name",
        text: match.item.name,
      });
    }
  }

  onChooseItem(model: OpenRouterCatalogModel): void {
    void this.chooseModel(model);
  }
}

export default class InlineCompletePlugin extends Plugin {
  settings: InlineCompleteSettings = DEFAULT_SETTINGS;
  private controllers = new WeakMap<EditorView, CompletionController>();
  private liveControllers = new Set<CompletionController>();
  private missingKeyNotified = false;
  private lastError = "";
  private lastErrorAt = 0;
  private modelCircuits = new Map<string, ModelCircuitState>();
  private statusBarItem: HTMLElement | null = null;
  private statusLabelEl: HTMLElement | null = null;
  private cacheIndicatorEl: HTMLElement | null = null;
  private statusModel: CompletionModel | null = null;
  private latestPromptCache: PromptCacheObservation | null = null;
  private promptPreviews = new Map<string, PromptPreview>();
  private openRouterCatalog:
    | { loadedAt: number; models: OpenRouterCatalogModel[] }
    | null = null;
  private trainingDataWriteQueue: Promise<void> = Promise.resolve();
  private trainingDataErrorNotified = false;
  private trainingDataPathNoticeShown = false;
  promptContextLoader!: PromptContextLoader;

  async onload(): Promise<void> {
    await this.loadSettings();
    const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.promptContextLoader = new PromptContextLoader(this.app, `${pluginDir}/web-cache.json`);
    await this.promptContextLoader.initialize();
    this.statusBarItem = this.addStatusBarItem();
    this.statusBarItem.addClass("onward-status");
    this.statusBarItem.setAttribute("role", "button");
    this.statusBarItem.setAttribute("tabindex", "0");
    this.statusLabelEl = this.statusBarItem.createSpan({
      cls: "onward-status-label",
    });
    this.cacheIndicatorEl = this.statusBarItem.createSpan({
      cls: "onward-cache-ring",
    });
    this.cacheIndicatorEl.setAttribute("aria-hidden", "true");
    this.registerDomEvent(this.statusBarItem, "click", () => {
      this.openPromptPreview();
    });
    this.registerDomEvent(
      this.statusBarItem,
      "keydown",
      (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        this.openPromptPreview();
      },
    );
    this.setStatus("idle", "Ready");

    const controllerExtension = ViewPlugin.define((view) => {
      const controller = new CompletionController(view, this);
      this.controllers.set(view, controller);
      this.liveControllers.add(controller);
      return controller;
    });

    const keyboardExtension = Prec.highest(
      keymap.of([
        {
          key: "Tab",
          run: (view) => this.controllers.get(view)?.accept() ?? false,
        },
        {
          key: "Escape",
          run: (view) => this.controllers.get(view)?.dismiss() ?? false,
        },
      ]),
    );

    const extensions: Extension[] = [
      ghostTextField,
      controllerExtension,
      keyboardExtension,
    ];
    this.registerEditorExtension(extensions);

    this.addCommand({
      id: "trigger-inline-completion",
      name: "Trigger inline completion now",
      editorCallback: (_editor, view) => {
        const cm = (view.editor as unknown as { cm?: EditorView }).cm;
        if (cm) this.controllers.get(cm)?.triggerNow();
      },
    });

    this.addCommand({
      id: "toggle-inline-completions",
      name: "Toggle inline completions",
      callback: async () => {
        await this.setEnabled(!this.settings.enabled);
        new Notice(
          `Onward ${this.settings.enabled ? "enabled" : "disabled"}`,
        );
      },
    });

    this.addSettingTab(new InlineCompleteSettingTab(this.app, this));
  }

  getRankedModels(): CompletionModel[] {
    return this.settings.modelPriority.map(getCompletionModel);
  }

  getEligibleModels(now = Date.now()): CompletionModel[] {
    return this.getRankedModels().filter(
      (model) =>
        Boolean(this.getApiKey(model.backend)) &&
        !this.isModelCoolingDown(model.id, now),
    );
  }

  getPreferredModel(): CompletionModel | null {
    return this.getEligibleModels()[0] ?? this.getRankedModels()[0];
  }

  rememberPrompt(
    model: CompletionModel,
    request: CompletionRequest,
  ): void {
    this.promptPreviews.set(model.id, {
      model,
      builtAt: Date.now(),
      ...formatCompletionPrompt(request),
    });
  }

  createTrainingExample(options: {
    model: CompletionModel;
    snapshot: CompletionSnapshot;
    request: CompletionRequest;
    raw: string;
    sanitized: string;
    displayed: string;
    replaceFrom: number;
  }): PendingTrainingExample | null {
    if (
      !this.settings.saveTrainingData ||
      !Platform.isDesktopApp
    ) {
      return null;
    }

    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      if (!this.trainingDataPathNoticeShown) {
        this.trainingDataPathNoticeShown = true;
        new Notice(
          "Onward training data requires a local filesystem vault.",
          8000,
        );
      }
      return null;
    }
    const folderPath = resolveTrainingDataFolder(
      this.settings.trainingDataPath,
      adapter.getBasePath(),
    );
    if (!folderPath) {
      if (!this.trainingDataPathNoticeShown) {
        this.trainingDataPathNoticeShown = true;
        new Notice(
          "Onward training data is enabled, but no folder path is configured.",
          8000,
        );
      }
      return null;
    }

    return createPendingTrainingExample({
      folderPath,
      ...options,
    });
  }

  finishTrainingExample(
    example: PendingTrainingExample,
    outcome: TrainingOutcome,
  ): void {
    this.trainingDataWriteQueue = this.trainingDataWriteQueue
      .then(async () => {
        await writeTrainingDataRecord(example, outcome);
        this.trainingDataErrorNotified = false;
      })
      .catch((error: unknown) => {
        if (this.trainingDataErrorNotified) return;
        this.trainingDataErrorNotified = true;
        const message =
          error instanceof Error ? error.message : String(error);
        new Notice(
          `Onward could not save training data: ${message}`,
          8000,
        );
      });
  }

  openPromptPreview(): void {
    const model = this.statusModel ?? this.getPreferredModel();
    if (!model) {
      new Notice("Onward has no models configured.");
      return;
    }
    new PromptPreviewModal(
      this.app,
      model,
      this.promptPreviews.get(model.id) ?? null,
    ).open();
  }

  recordPromptCacheUsage(
    model: CompletionModel,
    usage: unknown,
  ): void {
    this.latestPromptCache = {
      model,
      usage: parsePromptCacheUsage(usage, model.backend),
    };
    this.renderPromptCacheIndicator();
  }

  private promptCacheDetail(): string {
    if (!this.latestPromptCache) {
      return "Prompt cache: no completed chat request yet";
    }
    const { model, usage } = this.latestPromptCache;
    if (!usage) {
      return `Prompt cache · ${model.shortName}: usage unavailable`;
    }

    const percentage = usage.percentage.toLocaleString(undefined, {
      maximumFractionDigits: 1,
    });
    const read = `${usage.cachedTokens.toLocaleString()} of ${usage.promptTokens.toLocaleString()} input tokens recalled`;
    const written =
      usage.cacheWriteTokens > 0
        ? `; ${usage.cacheWriteTokens.toLocaleString()} written to cache`
        : "";
    return `Prompt cache · ${model.shortName}: ${percentage}% (${read}${written})`;
  }

  private renderPromptCacheIndicator(): void {
    if (!this.cacheIndicatorEl) return;
    const usage = this.latestPromptCache?.usage;
    const percentage = usage?.percentage ?? 0;
    this.cacheIndicatorEl.style.setProperty(
      "--onward-cache-percent",
      `${percentage}%`,
    );
    this.cacheIndicatorEl.classList.toggle("is-unavailable", !usage);
    this.cacheIndicatorEl.setAttribute(
      "title",
      this.promptCacheDetail(),
    );
  }

  setStatus(
    status: CompletionStatus,
    detail?: string,
    statusModel?: CompletionModel,
  ): void {
    if (!this.statusBarItem || !this.statusLabelEl) return;

    const model = statusModel ?? this.getPreferredModel();
    this.statusModel = model;
    const shortName = model?.shortName ?? "No model";
    this.statusLabelEl.textContent =
      `${shortName} · ${STATUS_LABELS[status]}`;
    this.statusBarItem.dataset.state = status;
    this.statusBarItem.setAttribute(
      "aria-label",
      `Onward: ${shortName}, ${STATUS_LABELS[status]}. ${this.promptCacheDetail()}`,
    );
    this.statusBarItem.setAttribute(
      "title",
      [
        model?.label,
        detail,
        this.promptCacheDetail(),
        model ? "Click to inspect the last full prompt" : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    this.renderPromptCacheIndicator();
  }

  async loadOpenRouterModels(): Promise<OpenRouterCatalogModel[]> {
    const maxCacheAgeMs = 15 * 60_000;
    if (
      this.openRouterCatalog &&
      Date.now() - this.openRouterCatalog.loadedAt < maxCacheAgeMs
    ) {
      return this.openRouterCatalog.models;
    }

    const response = await requestUrl({
      url: "https://openrouter.ai/api/v1/models",
      method: "GET",
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `OpenRouter model list failed (HTTP ${response.status})`,
      );
    }
    const payload = response.json as OpenRouterModelsResponse;
    if (!Array.isArray(payload.data)) {
      throw new Error("OpenRouter returned an invalid model list");
    }

    const seen = new Set<string>();
    const models = payload.data
      .flatMap((candidate): OpenRouterCatalogModel[] => {
        if (
          typeof candidate.id !== "string" ||
          seen.has(candidate.id)
        ) {
          return [];
        }
        const outputModalities =
          candidate.architecture?.output_modalities;
        if (
          Array.isArray(outputModalities) &&
          !outputModalities.includes("text")
        ) {
          return [];
        }
        seen.add(candidate.id);
        return [{
          id: candidate.id,
          name:
            typeof candidate.name === "string"
              ? candidate.name
              : candidate.id,
        }];
      })
      .sort((left, right) => left.id.localeCompare(right.id));
    this.openRouterCatalog = { loadedAt: Date.now(), models };
    return models;
  }

  async loadAnthropicModels(): Promise<OpenRouterCatalogModel[]> {
    const apiKey = this.getApiKey("anthropic");
    if (!apiKey) throw new Error("Add an Anthropic API key first.");
    const models: OpenRouterCatalogModel[] = [];
    let afterId: string | undefined;
    do {
      const response = await requestUrl({
        url: `https://api.anthropic.com/v1/models?limit=100${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ""}`,
        headers: completionHeaders("anthropic", apiKey),
        throw: false,
      });
      const payload = response.json;
      if (response.status < 200 || response.status >= 300) {
        throw new Error(payload?.error?.message ?? `Anthropic model list failed (HTTP ${response.status})`);
      }
      if (!Array.isArray(payload?.data)) throw new Error("Anthropic returned an invalid model list");
      for (const model of payload.data) {
        if (typeof model.id === "string") models.push({
          id: `${ANTHROPIC_MODEL_PREFIX}${model.id}`,
          name: typeof model.display_name === "string" ? model.display_name : model.id,
        });
      }
      const next = payload.has_more && typeof payload.last_id === "string" ? payload.last_id : undefined;
      if (next === afterId) break;
      afterId = next;
    } while (afterId);
    return models;
  }

  getApiKey(backend: CompletionBackend): string {
    if (backend === "anthropic") {
      const environmentKey = typeof process !== "undefined"
        ? process.env.ANTHROPIC_API_KEY?.trim() : "";
      return environmentKey || this.settings.anthropicApiKey.trim();
    }
    if (backend === "tinker") {
      const environmentKey =
        typeof process !== "undefined"
          ? process.env.TINKER_API_KEY?.trim()
          : "";
      return environmentKey || this.settings.tinkerApiKey.trim();
    }

    const environmentKey =
      typeof process !== "undefined"
        ? process.env.OPENROUTER_API_KEY?.trim()
        : "";
    return environmentKey || this.settings.apiKey.trim();
  }

  unregisterController(controller: CompletionController): void {
    this.liveControllers.delete(controller);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.settings.enabled = enabled;
    await this.saveSettings();
    this.setStatus("idle", enabled ? "Ready" : "Disabled");
    for (const controller of this.liveControllers) controller.refresh();
  }

  async setLinkedContextEnabled(enabled: boolean): Promise<void> {
    this.settings.linkedContextEnabled = enabled;
    await this.saveSettings();
    this.setStatus(
      "idle",
      enabled ? "Linked prompt context enabled" : "Linked prompt context disabled",
    );
    for (const controller of this.liveControllers) controller.refresh();
  }

  async setRecentJournalContextEnabled(
    enabled: boolean,
  ): Promise<void> {
    this.settings.recentJournalContextEnabled = enabled;
    await this.saveSettings();
    this.setStatus(
      "idle",
      enabled
        ? "Recent journal context enabled"
        : "Recent journal context disabled",
    );
    for (const controller of this.liveControllers) controller.refresh();
  }

  async moveModel(modelId: string, direction: -1 | 1): Promise<void> {
    const index = this.settings.modelPriority.indexOf(modelId);
    const nextIndex = index + direction;
    if (
      index < 0 ||
      nextIndex < 0 ||
      nextIndex >= this.settings.modelPriority.length
    ) {
      return;
    }

    const priority = [...this.settings.modelPriority];
    [priority[index], priority[nextIndex]] = [
      priority[nextIndex],
      priority[index],
    ];
    this.settings.modelPriority = priority;
    await this.saveSettings();
    this.setStatus("idle", "Model fallback order changed");
    for (const controller of this.liveControllers) controller.refresh();
  }

  async addModel(modelId: string): Promise<boolean> {
    if (this.settings.modelPriority.includes(modelId)) return false;
    this.settings.modelPriority = [
      ...this.settings.modelPriority,
      modelId,
    ];
    await this.saveSettings();
    this.setStatus("idle", `${modelId} added to fallback order`);
    for (const controller of this.liveControllers) controller.refresh();
    return true;
  }

  async removeModel(modelId: string): Promise<boolean> {
    if (!this.settings.modelPriority.includes(modelId)) return false;
    this.settings.modelPriority = this.settings.modelPriority.filter(
      (candidate) => candidate !== modelId,
    );
    this.modelCircuits.delete(modelId);
    if (this.statusModel?.id === modelId) {
      this.statusModel = null;
    }
    await this.saveSettings();
    this.setStatus(
      "idle",
      this.settings.modelPriority.length > 0
        ? `${modelId} removed from fallback order`
        : "No models configured. Add a model in settings.",
    );
    for (const controller of this.liveControllers) controller.refresh();
    return true;
  }

  async moveModelTo(
    movedModelId: string,
    targetModelId: string,
    placement: ModelDropPlacement,
  ): Promise<void> {
    const priority = reorderModelPriority(
      this.settings.modelPriority,
      movedModelId,
      targetModelId,
      placement,
    );
    if (priority === this.settings.modelPriority) return;

    this.settings.modelPriority = priority;
    await this.saveSettings();
    this.setStatus("idle", "Model fallback order changed");
    for (const controller of this.liveControllers) controller.refresh();
  }

  isModelCoolingDown(modelId: string, now = Date.now()): boolean {
    const state = this.modelCircuits.get(modelId);
    return state !== undefined && state.cooldownUntil > now;
  }

  recordModelSuccess(modelId: string): void {
    this.modelCircuits.delete(modelId);
    this.missingKeyNotified = false;
  }

  recordModelFailure(
    model: CompletionModel,
    attemptStartedAt: number,
    error: unknown,
  ): FailedModelAttempt {
    const message = error instanceof Error ? error.message : String(error);
    const fundingError =
      model.backend !== "tinker" &&
      ((error instanceof ProviderRequestError && error.status === 402) ||
        isOpenRouterFundingError(message) ||
        (model.backend === "anthropic" && /credit balance is too low/i.test(message)));
    const cooldown = nextModelFailureCooldown(
      this.modelCircuits.get(model.id),
      attemptStartedAt,
      Date.now(),
    );
    this.modelCircuits.set(model.id, {
      ...cooldown,
      lastError: message,
      fundingError,
    });
    return {
      model,
      message,
      cooldownMs: cooldown.cooldownMs,
      fundingError,
    };
  }

  notifyNoEligibleModels(): void {
    const rankedModels = this.getRankedModels();
    if (rankedModels.length === 0) {
      this.setStatus(
        "error",
        "No models configured. Add a model in settings.",
      );
      if (!this.missingKeyNotified) {
        this.missingKeyNotified = true;
        new Notice(
          "Onward has no models configured. Add one in plugin settings.",
          8000,
        );
      }
      return;
    }
    const keyedModels = rankedModels.filter((model) =>
      Boolean(this.getApiKey(model.backend)),
    );
    if (keyedModels.length === 0) {
      this.setStatus(
        "missing-key",
        "No ranked model has an available API key. Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY, or save the matching key in plugin settings.",
      );
    } else {
      const now = Date.now();
      const fundingOnly = keyedModels.every((model) => {
        const state = this.modelCircuits.get(model.id);
        return (
          state !== undefined &&
          state.cooldownUntil > now &&
          state.fundingError
        );
      });
      const cooling = keyedModels
        .map((model) => {
          const state = this.modelCircuits.get(model.id);
          if (!state || state.cooldownUntil <= now) return "";
          const seconds = Math.max(
            1,
            Math.ceil((state.cooldownUntil - now) / 1000),
          );
          return `${model.shortName} ${seconds}s (${state.lastError})`;
        })
        .filter(Boolean);
      this.setStatus(
        fundingOnly ? "out-of-funds" : "error",
        `All keyed models are cooling down: ${cooling.join("; ")}`,
        keyedModels[0],
      );
      if (fundingOnly) return;
    }

    if (this.missingKeyNotified) return;
    this.missingKeyNotified = true;
    new Notice(
      keyedModels.length === 0
        ? "Onward needs an API key for one of its ranked models."
        : "Onward: all configured models are temporarily cooling down.",
      8000,
    );
  }

  notifyFallbacksExhausted(failures: FailedModelAttempt[]): void {
    if (failures.length === 0) {
      this.notifyNoEligibleModels();
      return;
    }

    const summary = failures
      .map((failure) => {
        const seconds = Math.ceil(failure.cooldownMs / 1000);
        return `${failure.model.shortName}: ${failure.message} (retry in ${seconds}s)`;
      })
      .join("; ");
    this.notifyRequestError(
      new Error(`All model fallbacks failed. ${summary}`),
      failures.at(-1)?.model,
      failures.every((failure) => failure.fundingError),
    );
  }

  notifyRequestError(
    error: unknown,
    model?: CompletionModel,
    fundingOnly = false,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    this.setStatus(
      fundingOnly ? "out-of-funds" : "error",
      message,
      model,
    );
    if (fundingOnly) return;
    const now = Date.now();
    if (message === this.lastError && now - this.lastErrorAt < 30_000) return;

    this.lastError = message;
    this.lastErrorAt = now;
    new Notice(`Onward: ${message}`, 6000);
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as
      | (Partial<InlineCompleteSettings> & { model?: unknown })
      | null;
    const normalizedPriority = normalizeModelPriority(
      saved?.modelPriority,
      saved?.model,
    );
    const shouldPersistMigration =
      JSON.stringify(saved?.modelPriority ?? null) !==
        JSON.stringify(normalizedPriority) ||
      saved?.model !== undefined;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? {});
    this.settings.modelPriority = normalizedPriority;
    delete (this.settings as InlineCompleteSettings & { model?: unknown }).model;
    if (shouldPersistMigration) {
      await this.saveData(this.settings);
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.missingKeyNotified = false;
    this.trainingDataPathNoticeShown = false;
  }
}

class InlineCompleteSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: InlineCompletePlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Onward" });
    containerEl.createEl("p", {
      cls: "onward-settings-version",
      text: `Version ${this.plugin.manifest.version}`,
    });

    const hasOpenRouterKey = Boolean(
      this.plugin.getApiKey("openrouter-prefill"),
    );
    containerEl.createEl("p", {
      cls: "onward-settings-note",
      text: [
        `OpenRouter key: ${hasOpenRouterKey ? "available" : "missing"}.`,
        `Anthropic key: ${this.plugin.getApiKey("anthropic") ? "available" : "missing"}.`,
        `Tinker key: ${this.plugin.getApiKey("tinker") ? "available" : "missing"}.`,
        "Environment variables take precedence over saved keys. Fallback services may receive the active note sequentially when an earlier model fails.",
      ].join(" "),
    });

    new Setting(containerEl)
      .setName("Enable completions")
      .setDesc("Generate suggestions automatically while writing.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enabled)
          .onChange(async (value) => {
            await this.plugin.setEnabled(value);
          }),
      );

    const apiSetting = new Setting(containerEl)
      .setName("OpenRouter API key")
      .setDesc("Fallback when OPENROUTER_API_KEY is not available to Obsidian.")
      .addText((text) => {
        text
          .setPlaceholder("sk-or-v1-…")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "text";
      });
    apiSetting.settingEl.addClass("onward-secret");

    const anthropicSetting = new Setting(containerEl)
      .setName("Anthropic API key")
      .setDesc("Connect directly to Claude. Fallback when ANTHROPIC_API_KEY is not available to Obsidian.")
      .addText((text) => {
        text.setPlaceholder("sk-ant-…")
          .setValue(this.plugin.settings.anthropicApiKey)
          .onChange(async (value) => {
            this.plugin.settings.anthropicApiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "text";
      });
    anthropicSetting.settingEl.addClass("onward-secret");

    const tinkerApiSetting = new Setting(containerEl)
      .setName("Tinker API key")
      .setDesc("Fallback when TINKER_API_KEY is not available to Obsidian.")
      .addText((text) => {
        text
          .setPlaceholder("Tinker API key")
          .setValue(this.plugin.settings.tinkerApiKey)
          .onChange(async (value) => {
            this.plugin.settings.tinkerApiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "text";
      });
    tinkerApiSetting.settingEl.addClass("onward-secret");

    containerEl.createEl("h3", { text: "Model fallback order" });
    containerEl.createEl("p", {
      cls: "onward-settings-note",
      text: "Drag rows with the grip handle to rank them, or remove any row. The first eligible model is tried first; failures fall through immediately. Failed models cool down for 30 seconds, with repeated failures extending the cooldown up to 30 minutes.",
    });

    let draggedModelId: string | null = null;
    let dragTarget: { modelId: string; placement: ModelDropPlacement } | null = null;
    const clearDragState = (): void => {
      containerEl
        .querySelectorAll(".onward-model-rank")
        .forEach((row) =>
          row.classList.remove(
            "is-dragging",
            "is-drop-before",
            "is-drop-after",
          ),
        );
    };
    const updateDragTarget = (clientX: number, clientY: number): void => {
      containerEl
        .querySelectorAll(".onward-model-rank")
        .forEach((row) =>
          row.classList.remove("is-drop-before", "is-drop-after"),
        );

      const targetRow = document
        .elementFromPoint(clientX, clientY)
        ?.closest<HTMLElement>(".onward-model-rank");
      const targetModelId = targetRow?.dataset.modelId;
      if (
        !targetRow ||
        !targetModelId ||
        targetModelId === draggedModelId
      ) {
        dragTarget = null;
        return;
      }

      const bounds = targetRow.getBoundingClientRect();
      const placement: ModelDropPlacement =
        clientY < bounds.top + bounds.height / 2
          ? "before"
          : "after";
      dragTarget = { modelId: targetModelId, placement };
      targetRow.addClass(
        placement === "before" ? "is-drop-before" : "is-drop-after",
      );
    };
    const finishDrag = async (): Promise<void> => {
      const movedModelId = draggedModelId;
      const target = dragTarget;
      draggedModelId = null;
      dragTarget = null;
      clearDragState();
      if (!movedModelId || !target) return;
      await this.plugin.moveModelTo(
        movedModelId,
        target.modelId,
        target.placement,
      );
      this.display();
    };
    const rankedModels = this.plugin.getRankedModels();
    rankedModels.forEach((model, index) => {
      const backend =
        model.backend === "tinker"
          ? "Tinker raw completion"
          : `${model.backend === "anthropic" ? "Anthropic direct" : "OpenRouter"} ${model.prefillMode === "assistant-history" ? "emulated prefill" : "prefill"}`;
      const modelSetting = new Setting(containerEl)
        .setName(`${index + 1}. ${model.shortName}`)
        .setDesc(`${backend} · ${model.apiModel}`);
      modelSetting.settingEl.addClass("onward-model-rank");
      modelSetting.settingEl.dataset.modelId = model.id;

      modelSetting.addExtraButton((button) => {
        button
          .setIcon("grip-vertical")
          .setTooltip(`Drag ${model.shortName} to reorder`);
        const handleEl = button.extraSettingsEl;
        handleEl.addClass("onward-model-drag-handle");
        handleEl.setAttribute(
          "aria-label",
          `Drag ${model.shortName} to reorder`,
        );
        handleEl.addEventListener("mousedown", (event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          draggedModelId = model.id;
          dragTarget = null;
          modelSetting.settingEl.addClass("is-dragging");
          const onMouseMove = (moveEvent: MouseEvent): void => {
            if (draggedModelId !== model.id) return;
            moveEvent.preventDefault();
            updateDragTarget(moveEvent.clientX, moveEvent.clientY);
          };
          const stopListening = (): void => {
            window.removeEventListener("mousemove", onMouseMove);
            window.removeEventListener("mouseup", onMouseUp);
            window.removeEventListener("blur", onBlur);
          };
          const onMouseUp = (upEvent: MouseEvent): void => {
            upEvent.preventDefault();
            stopListening();
            void finishDrag();
          };
          const onBlur = (): void => {
            stopListening();
            draggedModelId = null;
            dragTarget = null;
            clearDragState();
          };
          window.addEventListener("mousemove", onMouseMove);
          window.addEventListener("mouseup", onMouseUp, { once: true });
          window.addEventListener("blur", onBlur, { once: true });
        });
      });

      modelSetting.addExtraButton((button) =>
        button
          .setIcon("chevron-up")
          .setTooltip(`Move ${model.shortName} up`)
          .setDisabled(index === 0)
          .onClick(async () => {
            await this.plugin.moveModel(model.id, -1);
            this.display();
          }),
      );
      modelSetting.addExtraButton((button) =>
        button
          .setIcon("chevron-down")
          .setTooltip(`Move ${model.shortName} down`)
          .setDisabled(index === rankedModels.length - 1)
          .onClick(async () => {
            await this.plugin.moveModel(model.id, 1);
            this.display();
          }),
      );
      modelSetting.addExtraButton((button) =>
        button
          .setIcon("trash-2")
          .setTooltip(`Remove ${model.shortName}`)
          .onClick(async () => {
            await this.plugin.removeModel(model.id);
            this.display();
          }),
      );
    });

    if (rankedModels.length === 0) {
      containerEl.createEl("p", {
        cls: "onward-settings-note",
        text: "No models configured. Add a model to resume completions.",
      });
    }

    new Setting(containerEl)
      .setName("Add OpenRouter model")
      .setDesc(
        "Fetch OpenRouter's text-model catalogue, search by model ID or name, and add the selected model to the end of the fallback order.",
      )
      .addExtraButton((button) =>
        button
          .setIcon("plus")
          .setTooltip("Add an OpenRouter model")
          .onClick(async () => {
            button.setDisabled(true);
            try {
              const selectedIds = new Set(
                this.plugin.settings.modelPriority,
              );
              const models = (await this.plugin.loadOpenRouterModels())
                .filter((model) => !selectedIds.has(model.id));
              if (models.length === 0) {
                new Notice("All available OpenRouter models are already added.");
                return;
              }
              new ModelSuggestModal(
                this.app,
                models,
                async (model) => {
                  await this.plugin.addModel(model.id);
                  this.display();
                },
              ).open();
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              new Notice(`Onward: ${message}`, 6000);
            } finally {
              button.setDisabled(false);
            }
          }),
      );

    new Setting(containerEl)
      .setName("Add Tinker model")
      .setDesc("Add a raw text-completion model, including Inkling 2 Mini Base, to the fallback order.")
      .addExtraButton((button) => button
        .setIcon("plus")
        .setTooltip("Add a Tinker model")
        .onClick(() => {
          const models = COMPLETION_MODELS.filter((model) =>
            model.backend === "tinker" &&
            !this.plugin.settings.modelPriority.includes(model.id))
            .map((model) => ({ id: model.id, name: model.label }));
          if (models.length === 0) {
            new Notice("All available Tinker models are already added.");
            return;
          }
          new ModelSuggestModal(this.app, models, async (model) => {
            await this.plugin.addModel(model.id);
            this.display();
          }, "Tinker").open();
        }));

    new Setting(containerEl)
      .setName("Add Anthropic model")
      .setDesc("Fetch the Claude models available to your Anthropic API key and add one to the fallback order. Direct and OpenRouter models can be mixed.")
      .addExtraButton((button) => button
        .setIcon("plus")
        .setTooltip("Add a direct Anthropic model")
        .onClick(async () => {
          button.setDisabled(true);
          try {
            const models = (await this.plugin.loadAnthropicModels())
              .filter((model) => !this.plugin.settings.modelPriority.includes(model.id));
            if (models.length === 0) {
              new Notice("All available Anthropic models are already added.");
              return;
            }
            new ModelSuggestModal(this.app, models, async (model) => {
              await this.plugin.addModel(model.id);
              this.display();
            }, "Anthropic").open();
          } catch (error) {
            new Notice(`Onward: ${error instanceof Error ? error.message : String(error)}`, 6000);
          } finally {
            button.setDisabled(false);
          }
        }));

    if (Platform.isDesktopApp) {
      containerEl.createEl("h3", { text: "Training data" });
      const trainingDataNote = containerEl.createEl("p", {
        cls: "onward-settings-note",
      });
      trainingDataNote.appendText(
        "This saves your accepted/rejected completions locally on your disk. This never leaves your machine — it’s for ",
      );
      trainingDataNote.createEl("em", { text: "you" });
      trainingDataNote.appendText(
        " if you want to train a better model.",
      );

      new Setting(containerEl)
        .setName("Save training data")
        .setDesc(
          "Write one local JSON file for every generated completion, labeled accepted, soft rejected, or hard rejected. Default: off.",
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.saveTrainingData)
            .onChange(async (value) => {
              this.plugin.settings.saveTrainingData = value;
              await this.plugin.saveSettings();
            }),
        );

      const trainingDataPathSetting = new Setting(containerEl)
        .setName("Training data folder")
        .setDesc(
          "Absolute paths and ~/ are supported. Relative paths are resolved from the vault folder.",
        )
        .addText((text) =>
          text
            .setPlaceholder("~/Documents/onward-training-data")
            .setValue(this.plugin.settings.trainingDataPath)
            .onChange(async (value) => {
              this.plugin.settings.trainingDataPath = value.trim();
              await this.plugin.saveSettings();
            }),
        );
      trainingDataPathSetting.settingEl.addClass(
        "onward-training-path",
      );
    }

    new Setting(containerEl)
      .setName("Pause before showing")
      .setDesc(
        "Milliseconds from the last edit until ghost text may appear. Default: 2000.",
      )
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.pauseDelayMs))
          .onChange(async (value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 250) {
              this.plugin.settings.pauseDelayMs = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Request head start")
      .setDesc(
        "Start fetching this many milliseconds before reveal time. Typing cancels the request. Default: 1500.",
      )
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.requestHeadStartMs))
          .onChange(async (value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 0) {
              this.plugin.settings.requestHeadStartMs = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Maximum output tokens")
      .setDesc("Limits suggestion length. Default: 64.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxTokens))
          .onChange(async (value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 512) {
              this.plugin.settings.maxTokens = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("Lower is more literal and predictable. Default: 1. Direct Anthropic models use their default sampling settings.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.temperature))
          .onChange(async (value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) {
              this.plugin.settings.temperature = parsed;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Prefer lowest latency")
      .setDesc("Ask OpenRouter to prefer its lowest-latency provider.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.routeByLatency)
          .onChange(async (value) => {
            this.plugin.settings.routeByLatency = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Line-aware prompt layout")
      .setDesc(
        "Read the lines before and after the cursor line as context, then prefill only the cursor line. Turn this off to send the active file through the cursor as one continuous prefill.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.lineContextEnabled)
          .onChange(async (value) => {
            this.plugin.settings.lineContextEnabled = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Read supporting context")
      .setDesc(
        "Include recent journals, referenced vault files, and readable versions of linked webpages in completion prompts. Web content is cached on disk for 3 days, including across restarts.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.linkedContextEnabled)
          .onChange(async (value) => {
            await this.plugin.setLinkedContextEnabled(value);
          }),
      );

    new Setting(containerEl)
      .setName("Include recent journals")
      .setDesc(
        "Read the last seven days' daily notes, including today, when they exist, oldest first. The active file is always excluded.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(
            this.plugin.settings.recentJournalContextEnabled,
          )
          .onChange(async (value) => {
            await this.plugin.setRecentJournalContextEnabled(value);
          }),
      );

    new Setting(containerEl)
      .setName("Daily journal folder")
      .setDesc(
        "Vault-relative folder containing YYYY-MM-DD.md daily notes. Default: Journal.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Journal")
          .setValue(this.plugin.settings.dailyJournalFolder)
          .onChange(async (value) => {
            this.plugin.settings.dailyJournalFolder =
              value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Maximum linked-context characters")
      .setDesc(
        "Total character budget shared by linked resources. Individual resources are capped at 12,000 characters. Default: 48000.",
      )
      .addText((text) =>
        text
          .setValue(
            String(this.plugin.settings.linkedContextMaxCharacters),
          )
          .onChange(async (value) => {
            const parsed = Number(value);
            if (
              Number.isFinite(parsed) &&
              parsed >= 1_000 &&
              parsed <=
                DEFAULT_PROMPT_CONTEXT_OPTIONS.maxResources *
                  DEFAULT_PROMPT_CONTEXT_OPTIONS.maxCharactersPerResource
            ) {
              this.plugin.settings.linkedContextMaxCharacters =
                Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );
  }
}
