import { expect, test } from "bun:test";
import { reviewComment, reviewLines } from "../src/lib/review";
test("review anchors deleted and added lines to their respective files across multiple hunks", () => {
  const lines = reviewLines(
    "--- a/file\n+++ b/file\n@@ -3,2 +8,2 @@\n-old\n+new\n shared\n@@ -51 +61 @@\n-last\n+end\n",
  );
  expect(lines.map((l) => l.number)).toEqual([undefined, undefined, undefined, 3, 8, 9, undefined, 51, 61]);
  expect(reviewComment("src/a.ts", lines, 7, "why?")).toContain("src/a.ts（修改前第 51 行）");
});
