import { expect, test } from "bun:test";
import { isWebUrl, tokenize } from "../src/lib/inline-md";

test("plain text and empty input", () => {
  expect(tokenize("hello <b>x</b> * 2 ** 3")).toEqual([{ t: "text", text: "hello <b>x</b> * 2 ** 3" }]);
  expect(tokenize("")).toEqual([]);
});

test("inline code and bold", () => {
  expect(tokenize("a `x` b **y** c")).toEqual([
    { t: "text", text: "a " }, { t: "code", text: "x" }, { t: "text", text: " b " }, { t: "bold", text: "y" }, { t: "text", text: " c" },
  ]);
});

test("fenced blocks, with an info string, keep inner markup literal", () => {
  expect(tokenize("see:\n```ts\nconst a = `b` + **c**;\n```\ndone")).toEqual([
    { t: "text", text: "see:\n" }, { t: "pre", text: "const a = `b` + **c**;" }, { t: "text", text: "\ndone" },
  ]);
});

test("unclosed markers stay text (streaming)", () => {
  expect(tokenize("a `b")).toEqual([{ t: "text", text: "a `b" }]);
  expect(tokenize("**b")).toEqual([{ t: "text", text: "**b" }]);
  expect(tokenize("```\nabc")).toEqual([{ t: "text", text: "```\nabc" }]);
});

test("links: [text](target \"title\") keeps the text and the target", () => {
  expect(tokenize('见[相加求总和](/private/tmp/x/calc.py:1 "add")。')).toEqual([
    { t: "text", text: "见" }, { t: "link", text: "相加求总和", href: "/private/tmp/x/calc.py:1" }, { t: "text", text: "。" },
  ]);
  expect(tokenize("[docs](https://example.com/a?b=1)")).toEqual([{ t: "link", text: "docs", href: "https://example.com/a?b=1" }]);
  expect(tokenize("[a](b c) [x](y")).toEqual([{ t: "text", text: "[a](b c) [x](y" }]); // spaces without a title, unclosed: text
  expect(tokenize("`[a](b)`")).toEqual([{ t: "code", text: "[a](b)" }]);
});

test("isWebUrl: only http(s) may become a real link", () => {
  expect(["https://x.io", "HTTP://x.io", "javascript:alert(1)", "/etc/passwd", "file:///x", "//x.io"].map(isWebUrl)).toEqual([true, true, false, false, false, false]);
});
