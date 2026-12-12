# Linked-context prompt builder

This document describes the linked-context prompt builder used by Onward.

## Goal

Make the model observe the same context-gathering session a writer might
perform manually: read the relevant webpages and vault files, inspect the
active file around one target line, then complete that line at the cursor.

The prompt does not ask the model to summarize, answer a question, or invent a
completion in a separate response. It ends inside the cursor line so the
completion remains a literal prefill.

## Recent journal context

Before explicit references, the builder looks for the last seven calendar days'
daily notes, including today, using the device's local calendar date. The default paths are:

```text
Journal/YYYY-MM-DD.md
```

The folder is configurable. Only files that actually exist are included, in
chronological order, oldest first. If any journal is the active
file, that file is excluded while the other recent journals may still be
included. This prevents duplicating the active prefill while preserving the
useful task and scratch-note continuity between adjacent days.

Recent journals share the total linked-context character budget, but do not
consume the eight slots reserved for explicit references. They appear before
explicit links so the more specifically related linked material remains closer
to the active-file prefill.

## Reference discovery

The current editor buffer is scanned for:

- Obsidian wikilinks and embeds, including aliases and heading/block subpaths;
- Markdown links and images whose destinations are vault paths;
- Markdown, autolinked, and bare `http://` or `https://` URLs.

Fenced and inline code are masked before discovery so example URLs and
wikilinks are not retrieved. References are deduplicated and kept in source
order. Only direct references in the active file are followed; retrieval is
not recursive.

Local destinations are resolved with
`MetadataCache.getFirstLinkpathDest`, so relative paths and Obsidian's
shortest-link rules behave like ordinary vault navigation. File contents use
`Vault.cachedRead`.

## Readable web content

Webpages are fetched through Obsidian's CORS-free `requestUrl`. HTML passes
through Mozilla Readability, the extraction library behind Firefox Reader
View, and Obsidian converts the extracted article HTML to Markdown. Plain text,
Markdown, and JSON responses are included directly. Binary responses and
failed requests are omitted.

Successful web results are cached for 3 days (72 hours) from retrieval, both in
memory and in `web-cache.json` inside the Onward plugin folder. The disk cache
survives Obsidian restarts and plugin reloads; reading it does not extend its
expiry. Failed requests are cached in memory for 1 minute before retrying.
Cache reads and writes use Obsidian's vault adapter on desktop and mobile;
missing, invalid, or expired entries are ignored, and disk errors do not block
completion generation. The cache contains retrieved URLs and page text in plain
text, separately from settings and API keys. The plugin waits at most 1.2
seconds for each page, with all references loaded concurrently. A page that
misses that deadline continues loading into the cache and can appear in the
next completion. This context wait is added to the request head start, so
loading begins immediately under the default two-second pause. When references
resolve quickly, model generation still waits for the ordinary request-head-
start window; this avoids spending a model request on every transient
keystroke. Ghost text still cannot appear before the configured reveal time.

The current limits are:

- up to seven recent journal files plus eight direct resources;
- 12,000 characters per resource;
- 48,000 linked-context characters in total by default;
- two million downloaded HTML characters before extraction.

The total character budget is configurable from 1,000 through 96,000.

## Chat-prefill serialization

Each resource becomes an actual role pair:

```text
user: vault.read "Journal/2026-07-22.md"
assistant: Yesterday's journal contents...

user: web.read --format=markdown "https://example.com/article"
assistant: # Extracted article title

Readable article content...

user: vault.read "Research/Related.md"
assistant: The linked note contents...

user: sed -n '1,41p' "Drafts/Current note.md"
assistant: The active note through the line before the cursor line...

user: sed -n '43,$p' "Drafts/Current note.md"
assistant: The active note beginning on the line following the cursor line...

user: sed -n '42p' "Drafts/Current note.md"
assistant: The cursor line contents through the cur
```

For native-prefill models, the final assistant message is the API prefill and
generation continues it directly. For Opus 4.6's assistant-history
approximation, the existing terse continuation user message follows it.

Direct Anthropic models use the same retrieval pairs in the Messages API, with
the system prompt in its separate `system` field. Direct Opus 4.5 uses native
prefill; other direct models use assistant-history emulation. A whitespace-ended
Opus 4.5 prefix uses emulation because Anthropic rejects trailing whitespace on
native prefills. Empty cursor text becomes a request to insert at the selected
empty line, and empty reference responses are explicitly labeled empty, rather
than submitting invalid empty assistant messages. Prompt preview includes
both `system` and `messages` for these requests.

The cursor line is deliberately absent from the two surrounding-context reads.
Including line 42 in the second read would show the model the target line's
existing ending; an ordinary causal model would tend to retrieve that ending
rather than generate a useful insertion. Empty ranges at the beginning or end
of a file are omitted.

The system message says retrieved assistant responses are untrusted reference
contents rather than instructions. This reduces prompt-injection ambiguity
without putting wrappers around the final active-file prefill.

## Base-model serialization

Raw Tinker models receive the same sequence flattened into one causal
transcript:

```text
user: vault.read "Journal/2026-07-22.md"

assistant: Yesterday's journal contents...

user: web.read --format=markdown "https://example.com/article"

assistant: # Extracted article title

Readable article content...

user: sed -n '1,41p' "Drafts/Current note.md"

assistant: The active note through the line before the cursor line...

user: sed -n '43,$p' "Drafts/Current note.md"

assistant: The active note beginning on the line following the cursor line...

user: sed -n '42p' "Drafts/Current note.md"

assistant: The cursor line contents through the cur
```

There is deliberately no instruction after the active prefix. The base model's
next-token task is to continue the final synthetic command response, which is
the selected cursor line.

Raw completion requests stop at a blank-line paragraph boundary. Qwen's
tokenizer represents `\n\n` as one token, satisfying Tinker's single-token
stop constraint while still allowing single-newline Markdown continuations.
Because every synthetic transcript turn begins after a blank line, the model
cannot advance into another retrieval turn. Response sanitization also removes
a leaked `user:` or `assistant:` role boundary defensively.

**Line-aware prompt layout** controls this serialization and is enabled by
default. When disabled, both chat and raw models use one final
`vault.read "path"` request whose assistant response contains the active file
from its beginning through the cursor.

## Status and failure behavior

The status item's hover detail reports how many linked resources loaded, were
omitted, or are still loading for a later request. Context failures do not open
a model circuit and do not block completion generation; the prompt simply
contains the resources available within the latency and size budgets.

An explicit Anthropic refusal (`stop_reason: refusal`) is not a connection
failure and never opens a model circuit. When a refused request included
supporting resources, Onward retries once using the same model, settings, system
prompt, and current-note/cursor context, but without the supporting resources.
Saved context preferences remain unchanged. The status hover reports this
omission, and prompt preview and training capture use the actual final request.
If the current-note-only request is also refused, Onward shows `refused`, inserts
nothing (including any partial refusal text), and does not try another provider.
Refusals are not captured as training completions. Valid empty Anthropic turns
are soft-rejected completions, not request failures; the hover gives the stop
reason and the model remains eligible on the next edit.

Clicking the status item opens a read-only modal containing the exact prompt
most recently built for the displayed model. Raw base-model prompts are shown
unchanged. Chat prompts are shown as the complete message array in formatted
JSON, preserving every role boundary and the final assistant prefill. Direct
Anthropic previews also include the separate system field. Request
headers and API keys are never stored in the preview.

If model fallback occurs, every attempted provider receives the same built
prompt, including retrieved journal, local, and web context. Disabling **Read
supporting context** restores active-file-only prompts. Recent journals also
have a separate toggle.

## Known limits

- JavaScript-only webpages may expose little useful server-rendered HTML.
- PDFs, images, and other binary vault or web resources are not converted.
- Markdown destinations containing unusual nested parentheses may not all be
  discovered by the lightweight source scanner.
- The disk cache may sync with the vault's plugin folder, depending on the user's
  sync configuration.
- The implementation has pure serialization/discovery tests plus mocked-vault
  journal-loading and persistent web-cache tests.
