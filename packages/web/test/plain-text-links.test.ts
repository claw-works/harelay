import { expect, test } from "bun:test";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { PlainTextLinks } from "../src/ui/PlainTextLinks";

const render = (text: string) => renderToString(h(PlainTextLinks, { text }));

test("raw previews preserve every character and link only web addresses", () => {
  const input = '\t文档（https://example.org/说明?q=a&lang=zh），下一条。\n' +
    '(http://[::1]:8080/wiki/Foo_(bar)).  <tag>  file:///a  javascript:void(1)  https://';
  const html = render(input);
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain('href="https://example.org/说明?q=a&amp;lang=zh"');
  expect(html).toContain('href="http://[::1]:8080/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer"');
  expect(html.replace(/<a [^>]+>|<\/a>/g, "")).toBe(renderToString(h("pre", null, input)).slice(5, -6));
});

test("a closing delimiter and malformed host leave subsequent links readable", () => {
  const html = render("https://[bad] (https://a.test/doc),https://b.test/");
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain('href="https://a.test/doc"');
  expect(html).toContain('href="https://b.test/"');
});
