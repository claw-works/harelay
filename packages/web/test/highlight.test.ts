import { expect, test } from "bun:test";
import { langOf } from "../src/lib/desktop";
import { highlight } from "../src/lib/highlight";

// highlight() output is the one thing rendered as HTML: hljs must escape the source
test("highlight escapes markup in the source", () => {
  const x = highlight("<script>alert(1)</script>", "xml")!;
  expect(x).not.toContain("<script>");
  expect(x).toContain("&lt;");
  const t = highlight("const a = '<img onerror=x>'", "typescript")!;
  expect(t).not.toContain("<img");
  expect(t).toContain("hljs-");
});

test("highlight returns null for unknown or missing languages and huge files", () => {
  expect(highlight("x", "nope")).toBeNull();
  expect(highlight("x", undefined)).toBeNull();
  expect(highlight("a".repeat(200_001), "typescript")).toBeNull();
});

test("every language langOf names is registered", () => {
  for (const p of ["a.js", "a.mjs", "a.cjs", "a.jsx", "a.ts", "a.tsx", "a.mts", "a.json", "a.py", "a.sh", "a.bash", "a.zsh", "a.css", "a.html", "a.xml", "a.svg", "a.md",
    "a.yml", "a.yaml", "a.toml", "a.ini", "a.go", "a.rs", "a.java", "a.kt", "a.sql", "a.diff", "a.patch", "a.c", "a.h", "a.cpp", "a.rb", "a.swift", "Dockerfile"]) {
    expect(highlight("x", langOf(p))).not.toBeNull();
  }
});
