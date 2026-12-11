import { describe, expect, it } from "vitest";
import { parseOmpModels } from "../omp-models.js";
import { parseOpenCodeModels } from "../opencode-models.js";

describe("parseOmpModels", () => {
  it("maps chat selectors, per-model thinking levels, and context windows", () => {
    const models = parseOmpModels(JSON.stringify({
      models: [
        {
          provider: "local",
          kind: "chat",
          id: "big-pickle",
          selector: "local/big-pickle",
          contextWindow: 200000,
          thinking: ["minimal", "low", "high"],
        },
        { provider: "openai", kind: "embedding", id: "embed", selector: "openai/embed" },
        { provider: "local", kind: "chat", id: "plain", selector: "local/plain", thinking: [] },
      ],
    }));
    expect(models).toEqual([
      {
        id: "local/big-pickle",
        label: "local/big-pickle",
        supportsEffort: true,
        effortLevels: ["minimal", "low", "high"],
        contextWindow: 200000,
      },
      { id: "local/plain", label: "local/plain", supportsEffort: false, effortLevels: [] },
    ]);
  });

  it("returns nothing for malformed output", () => {
    expect(parseOmpModels("not json")).toEqual([]);
    expect(parseOmpModels("{}")).toEqual([]);
  });
});

describe("parseOpenCodeModels", () => {
  it("keeps provider/model selectors and strips ANSI noise", () => {
    expect(parseOpenCodeModels("\x1b[32mopencode/big-pickle\x1b[0m\nopenai/gpt-5.2\n\nno-selector\n")).toEqual([
      { id: "opencode/big-pickle", label: "opencode/big-pickle", supportsEffort: false, effortLevels: [] },
      { id: "openai/gpt-5.2", label: "openai/gpt-5.2", supportsEffort: false, effortLevels: [] },
    ]);
  });
});
