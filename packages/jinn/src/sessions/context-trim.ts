/**
 * The context budget's trim policy: the tier vocabulary the prompt builder
 * assigns to each section, and the progressive trimming that cuts an oversized
 * assembled context down to context.maxChars. Split from context.ts so prompt
 * construction and budget policy have separate homes.
 */
import type { Section } from "./context.js";

// ── Tier enum for progressive trimming ────────────────────────
export const enum Tier {
  ESSENTIAL = 0,
  STANDARD = 1,
  OPTIONAL = 2,
}

/**
 * Progressive trimming by tier. Summaries preserve orientation first, then
 * oversized essentials are compacted before lower tiers are omitted. An exact
 * final bound handles pathological configurations.
 */
export function trimContext(sections: Section[], maxChars: number): string {
  if (maxChars === 0) return "";

  const parts: Array<string | null> = sections.map(s => s.content);
  const assemble = (): string => parts.filter((part): part is string => Boolean(part)).join("\n\n");
  let result = assemble();
  if (result.length <= maxChars) return result;

  // Preserve orientation with compact summaries before omitting whole tiers.
  // Oversized personas and voice instructions can dominate the budget. Compact
  // them before dropping summarized orientation such as the scoped roster.
  for (let i = sections.length - 1; i >= 0; i--) {
    if (result.length <= maxChars) break;
    if (sections[i].tier === Tier.ESSENTIAL && sections[i].summary) {
      parts[i] = sections[i].summary;
      result = assemble();
    }
  }

  for (const tier of [Tier.OPTIONAL, Tier.STANDARD]) {
    for (let i = sections.length - 1; i >= 0; i--) {
      if (result.length <= maxChars) break;
      if (sections[i].tier === tier && sections[i].summary) {
        parts[i] = sections[i].summary;
        result = assemble();
      }
    }
  }

  for (const tier of [Tier.OPTIONAL, Tier.STANDARD]) {
    for (let i = sections.length - 1; i >= 0; i--) {
      if (result.length <= maxChars) break;
      if (sections[i].tier === tier) {
        parts[i] = null;
        result = assemble();
      }
    }
  }

  if (result.length <= maxChars) return result;

  const marker = "\n\n[Context truncated to context.maxChars]";
  if (maxChars <= marker.length) return result.slice(0, maxChars);
  return `${result.slice(0, maxChars - marker.length).trimEnd()}${marker}`.slice(0, maxChars);
}
