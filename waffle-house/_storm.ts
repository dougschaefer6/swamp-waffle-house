/** Text helpers for storm-status posts. Pure. */

/** True when a post's text mentions any of the keywords (case-insensitive). */
export function matchesStormPost(text: string, keywords: string[]): boolean {
  const t = text.toLowerCase();
  return keywords.some((k) => t.includes(k.toLowerCase()));
}

/** The "as of ..." phrase from a caption, up to the end of its sentence. */
export function asOfText(text: string): string | null {
  const m = text.match(/\bas of\s+([^.!\n]+?)(?:[.!\n]|$)/i);
  return m ? m[1].trim() : null;
}
