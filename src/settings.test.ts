import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");

describe("API-key settings", () => {
  it.each(["OpenRouter", "Anthropic", "Tinker"])(
    "renders the %s key as plain text",
    (provider) => {
      const start = source.indexOf(`.setName("${provider} API key")`);
      expect(start).toBeGreaterThan(-1);
      const field = source.slice(start, source.indexOf('.settingEl.addClass("onward-secret")', start));
      expect(field).toContain('text.inputEl.type = "text"');
      expect(field).not.toContain('text.inputEl.type = "password"');
    },
  );
});
