import { Fragment, h, type ComponentChildren } from "preact";
import { memo } from "preact/compat";

// Opening punctuation can be part of a URL, as in Wikipedia titles and IPv6 addresses.
function urlEnd(text: string, from: number): number {
  let parentheses = 0, brackets = 0, pos = from;
  for (; pos < text.length; pos++) {
    const c = text[pos];
    if (/[\s<>"'`\\\x00-\x1f\x7f，。！？；：（）【】「」《》“”‘’]/.test(c)) break;
    if (c === ")") {
      if (!parentheses) break;
      parentheses--;
    } else if (c === "]") {
      if (!brackets) break;
      brackets--;
    } else if (c === "(") parentheses++;
    else if (c === "[") brackets++;
  }
  return pos;
}

/** Link bare web URLs without changing any source text or interpreting markup. */
export const PlainTextLinks = memo(function PlainTextLinks({ text }: { text: string }) {
  const urls = /\bhttps?:\/\//gi;
  const nodes: ComponentChildren[] = [];
  let offset = 0;
  for (let match = urls.exec(text); match; match = urls.exec(text)) {
    urls.lastIndex = urlEnd(text, urls.lastIndex);
    const href = text.slice(match.index, urls.lastIndex).replace(/[.,!?;:]+$/, "");
    try { new URL(href); } catch { continue; }
    nodes.push(text.slice(offset, match.index),
      h("a", { key: match.index, class: "plain-text-link", href, target: "_blank", rel: "noopener noreferrer" }, href));
    offset = match.index + href.length;
  }
  if (!nodes.length) return text;
  nodes.push(text.slice(offset));
  return h(Fragment, null, nodes);
});
