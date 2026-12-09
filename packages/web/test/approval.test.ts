import { expect, test } from "bun:test";
import { autoLabel, pickLevel, scopeLabel, YOLO_CONFIRM } from "../src/lib/approval";

test("only turning yolo on asks; a declined yolo stays on the previous level", () => {
  const asked: string[] = [];
  const ask = (ok: boolean) => (m: string) => (asked.push(m), ok);
  expect(pickLevel("normal", "trust", ask(false))).toBe("trust");
  expect(pickLevel("yolo", "normal", ask(false))).toBe("normal");
  expect(pickLevel("yolo", "yolo", ask(false))).toBe("yolo");
  expect(asked).toEqual([]);
  expect(pickLevel("read", "yolo", ask(false))).toBe("read");
  expect(pickLevel("read", "yolo", ask(true))).toBe("yolo");
  expect(asked).toEqual([YOLO_CONFIRM, YOLO_CONFIRM]);
});

test("the allow-for-session button names the tool (Claude) or the kind of action (Codex, ACP)", () => {
  expect(scopeLabel("Bash", "exec", "Bash")).toBe("Bash");
  expect(scopeLabel("Edit", "edit", "file_change")).toBe("编辑");
  expect(scopeLabel("Bash", "exec", "command")).toBe("命令");
  expect(scopeLabel("Reading a.ts", "read", "read")).toBe("读取");
  expect(scopeLabel("Do thing", "other", "think")).toBe("其它");
  expect(scopeLabel("X", undefined, "k")).toBe("k");
  expect(scopeLabel("Bash", "exec", undefined)).toBeUndefined();
});

test("auto-allow labels", () => {
  expect(autoLabel("read")).toBe("自动允许（读取）");
  expect(autoLabel("trust")).toBe("自动允许（会话信任）");
  expect(autoLabel("session")).toBe("自动允许（本会话）");
  expect(autoLabel("yolo")).toBe("自动允许（yolo）");
});
