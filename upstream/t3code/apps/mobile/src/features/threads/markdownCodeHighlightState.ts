import { useMemo } from "react";

import { resolveHighlightLanguage } from "../../lib/highlightLanguage";
import { highlightCode, type HighlightedLines, type HighlightScheme } from "../../lib/highlights";

const recent = new Map<string, HighlightedLines | null>();
function cachedHighlight(code: string, language: string, theme: HighlightScheme) {
  if (code.length > 16384)
    return highlightCode(code, resolveHighlightLanguage({ language }), theme);
  const key = JSON.stringify([theme, language, code]);
  const hit = recent.get(key);
  if (hit !== undefined) return hit;
  const value = highlightCode(code, resolveHighlightLanguage({ language }), theme);
  if (recent.size >= 16) recent.delete(recent.keys().next().value!);
  recent.set(key, value);
  return value;
}

export function useMarkdownCodeHighlight(input: {
  readonly code: string;
  readonly enabled: boolean;
  readonly language: string | null | undefined;
  readonly theme: HighlightScheme;
}): HighlightedLines | null {
  const { code, enabled, theme } = input;
  const language = input.language?.trim();
  return useMemo(
    () => (enabled && language ? cachedHighlight(code, language, theme) : null),
    [code, enabled, language, theme],
  );
}
