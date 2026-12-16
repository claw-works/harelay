import { expect, mock, test } from "bun:test";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";

// preact-render-to-string can't run hooks under Preact 11; the real CopyButton uses them, so render a stand-in.
mock.module("../src/ui/CopyButton", () => ({ CopyButton: (p: { label: string }) => h("button", { class: "copy-button" }, p.label) }));
const { isWebUrl, renderMarkdown } = await import("../src/lib/markdown");

const md = (s: string) => renderToString(renderMarkdown(s));

test("raw HTML stays literal text", () => {
  const out = md('hi <b onclick="x()">x</b> <script>alert(1)</script>\n\n<div onmouseover=x>block</div>\n\n<img src=x onerror=alert(1)>');
  expect(out).not.toMatch(/<(b|script|div onmouseover|img)\b/);
  expect(out).toContain("&lt;b onclick=&quot;x()&quot;>");
  expect(out).toContain("&lt;script>");
  expect(out).toContain("&lt;img src=x onerror=alert(1)>");
});

test("images never become <img>; the alt text shows, the target is only a tooltip", () => {
  const out = md("![logo](https://evil.example/t.png) [![x](https://e.io/a.png)](https://e.io)");
  expect(out).not.toContain("<img");
  expect(out).toContain('<span class="md-link md-img" title="https://evil.example/t.png">logo</span>');
  expect(out).toContain('<a class="md-link" href="https://e.io"');
});

test("links: only http(s) become <a>; javascript:, data: and paths are not clickable", () => {
  const out = md('[a](javascript:alert(1)) [b](data:text/html,x) [c](/private/tmp/x.py:1 "t") [d](https://example.com/a?b=1) <https://x.io>');
  expect(out).not.toMatch(/href="(?!https?:)/);
  expect(out.match(/<a /g)?.length).toBe(2);
  expect(out).toContain('<span class="md-link" title="javascript:alert(1)">a</span>');
  expect(out).toContain('<span class="md-link" title="data:text/html,x">b</span>');
  expect(out).toContain('<span class="md-link" title="/private/tmp/x.py:1">c</span>');
  expect(out).toContain('<a class="md-link" href="https://example.com/a?b=1" title="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">d</a>');
  expect(["https://x.io", "HTTP://x.io", "javascript:alert(1)", "/etc/passwd", "file:///x", "//x.io"].map(isWebUrl)).toEqual([true, true, false, false, false, false]);
});

test("an unclosed fence renders as a code block in progress; inner markup stays literal", () => {
  const out = md("see:\n```ts\nconst a = `b` + **c** < 1;");
  expect(out).toContain('<div class="md-code">');
  expect(out).toContain("hljs-keyword");
  expect(out).not.toContain("<strong>");
  expect(out).toContain("&lt; <span class=\"hljs-number\">1</span>");
  // unknown language: plain escaped text
  expect(md("```nope\n<b>x</b>\n```")).toContain("<pre><code>&lt;b>x&lt;/b></code></pre>");
});

test("an inbox excerpt renders nested code without offering to copy a partial block", () => {
  const excerpt = "> ```ts\n> const value = 1";
  const out = renderToString(renderMarkdown(excerpt, false));
  expect(out).toContain("<blockquote>");
  expect(out).toContain("hljs-keyword");
  expect(out).not.toContain("复制代码");
  expect(md(excerpt)).toContain("复制代码");
});

test("partial markers while streaming do not crash", () => {
  for (const s of ["**b", "a `b", "[x](y", "| a | b |\n|--", "- [", "> ", "1. ", "```", "~~x", "![a](", "&#99999999;"]) expect(() => md(s)).not.toThrow();
});

test("nested and ordered lists", () => {
  const out = md("- a\n  - b\n    1. c\n- d\n\n3. x\n4. y");
  expect(out).toContain("<ul><li><span>a</span><ul><li><span>b</span><ol><li><span>c</span></li></ol></li></ul></li><li><span>d</span></li></ul>");
  expect(out).toContain('<ol start="3">');
});

test("task lists render disabled checkboxes", () => {
  const out = md("- [ ] todo\n- [x] done");
  expect(out).toContain('<li class="task"><input type="checkbox" disabled/><span>todo</span></li>');
  expect(out).toContain('<input type="checkbox" checked disabled/>');
});

test("tables are wrapped for horizontal scroll and keep alignment", () => {
  const out = md("| a | b |\n|:-|-:|\n| 1 | `2` |");
  expect(out).toContain('<div class="md-table"><table><thead><tr><th style="text-align:left;">a</th><th style="text-align:right;">b</th></tr></thead>');
  expect(out).toContain('<td style="text-align:right;"><code>2</code></td>');
});

test("inline styles, headings, quotes, rules, breaks and entities", () => {
  const out = md("# T\n\n**b** *i* ~~s~~ `c`\nnext\n\n> q\n\n---\n\nAT&amp;T &lt;x&gt; \\*lit\\*");
  expect(out).toContain("<h1>T</h1>");
  expect(out).toContain("<p><strong>b</strong> <em>i</em> <del>s</del> <code>c</code><br/>next</p>");
  expect(out).toContain("<blockquote><p>q</p></blockquote><hr/>");
  expect(out).toContain("<p>AT&amp;T &lt;x> *lit*</p>");
});
