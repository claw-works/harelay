export interface ReviewLine {
  text: string;
  number?: number;
  side?: "修改前" | "修改后";
}

export function reviewLines(diff: string): ReviewLine[] {
  let before = 0,
    after = 0,
    inHunk = false;
  return diff
    .replace(/\n$/, "")
    .split("\n")
    .map((text) => {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (header) {
        before = Number(header[1]);
        after = Number(header[2]);
        inHunk = true;
      } else if (inHunk) {
        if (text.startsWith("-")) return { text, number: before++, side: "修改前" };
        if (text.startsWith("+")) return { text, number: after++, side: "修改后" };
        if (text.startsWith(" ")) {
          before++;
          return { text, number: after++, side: "修改后" };
        }
        if (!text.startsWith("\\")) inHunk = false;
      }
      return { text };
    });
}

export function reviewComment(path: string, lines: ReviewLine[], at: number, note: string) {
  const line = lines[at];
  const context = lines
    .slice(Math.max(0, at - 2), at + 3)
    .map((l) => l.text.slice(0, 1000))
    .join("\n");
  return `请审查 ${path}（${line.side}第 ${line.number} 行）\n选中行：${line.text.slice(0, 1200)}\n\n${context}\n\n我的意见：${note.trim()}`;
}
