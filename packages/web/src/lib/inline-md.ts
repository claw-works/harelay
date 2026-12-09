export type Token = { t: "text" | "code" | "bold" | "pre"; text: string } | { t: "link"; text: string; href: string };

// fenced block (needs a newline after the opening fence) | `code` | **bold** | [text](target "title"); anything unclosed stays text
const RE = /```[^\n`]*\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(([^()\s]+)(?:\s+"[^"\n]*")?\)/g;

/** Only these may become real links; anything else (local paths, file:line) is shown as text with its target as a tooltip. */
export const isWebUrl = (href: string) => /^https?:\/\//i.test(href);

/** Tiny markdown subset for assistant text. Pure; the UI maps tokens to elements (no HTML strings). */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  for (const m of src.matchAll(RE)) {
    if (m.index > last) out.push({ t: "text", text: src.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: "pre", text: m[1].replace(/\n$/, "") });
    else if (m[2] !== undefined) out.push({ t: "code", text: m[2] });
    else if (m[3] !== undefined) out.push({ t: "bold", text: m[3] });
    else out.push({ t: "link", text: m[4], href: m[5] });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ t: "text", text: src.slice(last) });
  return out;
}
