import { h, type ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { Lexer, type Token, type Tokens } from "marked";
import { highlight } from "./highlight";
import { CopyButton } from "../ui/CopyButton";

/** Only these may become real links; anything else (local paths, file:line, javascript:) is shown as text with its target as a tooltip. */
export const isWebUrl = (href: string) => /^https?:\/\//i.test(href);

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
/** marked leaves character references in text (its HTML renderer lets the browser decode them); we render text nodes, so decode the common ones. */
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
  const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

function codeBlock(key: number, text: string, info: string | undefined, copyCode: boolean) {
  const lang = info?.split(/\s/)[0] || undefined;
  // the one HTML string we render: highlight() returns hljs's escaped output (same as the file viewer)
  const html = highlight(text, lang);
  return h("div", { key, class: "md-code" },
    (lang || copyCode) && h("div", { class: "md-code-bar" }, h("span", null, lang ?? ""), copyCode && h(CopyButton, { text, label: "复制代码" })),
    html === null ? h("pre", null, h("code", null, text)) : h("pre", { class: "hljs" }, h("code", { dangerouslySetInnerHTML: { __html: html } })));
}

export type FileLinks = (href: string) => (() => void) | undefined;

function inline(tokens: Token[] | undefined, fileLinks?: FileLinks): ComponentChildren[] {
  return (tokens ?? []).map((t, i) => {
    const k = { key: i };
    switch (t.type) {
      case "strong": return h("strong", k, inline(t.tokens, fileLinks));
      case "em": return h("em", k, inline(t.tokens, fileLinks));
      case "del": return h("del", k, inline(t.tokens, fileLinks));
      case "codespan": return h("code", k, t.text);
      case "br": return h("br", k);
      case "link": {
        const label = inline(t.tokens, fileLinks);
        if (isWebUrl(t.href)) return h("a", { ...k, class: "md-link", href: t.href, title: t.href, target: "_blank", rel: "noopener noreferrer" }, label);
        if (fileLinks && t.href.startsWith("#")) return h("button", { ...k, class: "md-file-link", type: "button", onClick: (e: MouseEvent) => {
          let target: string;
          try { target = decodeURIComponent(t.href.slice(1)).toLowerCase(); } catch { return; }
          const headings = (e.currentTarget as HTMLElement).closest(".md")?.querySelectorAll("h1,h2,h3,h4,h5,h6");
          const seen = new Map<string, number>();
          for (const heading of headings ?? []) {
            const slug = (heading.textContent ?? "").trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
            const count = seen.get(slug) ?? 0;
            if ((count ? slug + "-" + count : slug) === target) { heading.scrollIntoView({ block: "start" }); break; }
            seen.set(slug, count + 1);
          }
        } }, label);
        const open = fileLinks?.(t.href);
        return open ? h("button", { ...k, type: "button", class: "md-file-link", title: t.href, onClick: open }, label)
          : h("span", { ...k, class: "md-link", title: t.href }, label);
      }
      // never an <img>: loading a remote image would leak that the message was read
      case "image": return h("span", { ...k, class: "md-link md-img", title: t.href }, t.text || "图片");
      case "checkbox": return h("input", { ...k, type: "checkbox", checked: t.checked, disabled: true });
      case "text": return t.tokens ? h("span", k, inline(t.tokens, fileLinks)) : decode(t.text);
      case "escape": return t.text;
      case "html": return t.text; // raw HTML stays literal text
      default: return "text" in t && typeof t.text === "string" ? t.text : t.raw;
    }
  });
}

function blocks(tokens: Token[], copyCode: boolean, fileLinks?: FileLinks): ComponentChildren[] {
  return tokens.map((t, i) => {
    const k = { key: i };
    switch (t.type) {
      case "space": case "def": return null;
      case "checkbox": return inline([t], fileLinks);
      case "paragraph": return h("p", k, inline(t.tokens, fileLinks));
      case "text": return h("span", k, t.tokens ? inline(t.tokens, fileLinks) : decode(t.text)); // tight list items
      case "heading": return h(`h${Math.min(t.depth, 6)}`, k, inline(t.tokens, fileLinks));
      case "code": return codeBlock(i, t.text, t.lang, copyCode);
      case "blockquote": return h("blockquote", k, blocks(t.tokens ?? [], copyCode, fileLinks));
      case "hr": return h("hr", k);
      case "html": return h("p", { ...k, class: "md-html" }, t.text);
      case "list": {
        const l = t as Tokens.List;
        const items = l.items.map((it, j) => h("li", { key: j, class: it.task ? "task" : undefined }, blocks(it.tokens, copyCode, fileLinks)));
        return l.ordered ? h("ol", { ...k, start: l.start === "" || l.start === 1 ? undefined : l.start }, items) : h("ul", k, items);
      }
      case "table": {
        const tb = t as Tokens.Table;
        const cell = (c: Tokens.TableCell, j: number) => h(c.header ? "th" : "td", { key: j, style: c.align ? { textAlign: c.align } : undefined }, inline(c.tokens, fileLinks));
        return h("div", { ...k, class: "md-table" }, h("table", null,
          h("thead", null, h("tr", null, tb.header.map(cell))),
          tb.rows.length > 0 && h("tbody", null, tb.rows.map((r, j) => h("tr", { key: j }, r.map(cell))))));
      }
      default: return h("p", k, inline([t], fileLinks));
    }
  });
}

/** Markdown (GFM) to VNodes from marked's tokens; no HTML strings except highlight()'s escaped code. Partial input is fine: an unclosed fence lexes as a code block. */
export function renderMarkdown(src: string, copyCode = true, fileLinks?: FileLinks) {
  let body: ComponentChildren;
  try { body = blocks(Lexer.lex(src, { gfm: true, breaks: true }), copyCode, fileLinks); } catch { body = h("p", null, src); }
  return h("div", { class: "md" }, body);
}

export function Markdown(props: { text: string; copyCode?: boolean; fileLinks?: FileLinks }) {
  return useMemo(() => renderMarkdown(props.text, props.copyCode, props.fileLinks), [props.text, props.copyCode, props.fileLinks]);
}


/** Keep the user's original whitespace and formatting around ordinary clickable URLs. */
export function UserMessageText({ text, fileLinks }: { text: string; fileLinks: FileLinks }) {
  return useMemo(() => {
    try {
      return Lexer.lexInline(text, { gfm: true }).map(t => t.type === "link" ? inline([t], fileLinks) : t.raw);
    } catch { return text; }
  }, [text, fileLinks]);
}
