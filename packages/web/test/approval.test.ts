import { expect, test } from "bun:test";
import { autoLabel, levelChangeOk, YOLO_CONFIRM } from "../src/lib/approval";

test("only turning yolo on asks, and the answer decides", () => {
  const asked: string[] = [];
  const ask = (ok: boolean) => (m: string) => (asked.push(m), ok);
  expect(levelChangeOk("normal", "trust", ask(false))).toBe(true);
  expect(levelChangeOk("yolo", "normal", ask(false))).toBe(true);
  expect(levelChangeOk("yolo", "yolo", ask(false))).toBe(true);
  expect(asked).toEqual([]);
  expect(levelChangeOk("read", "yolo", ask(false))).toBe(false);
  expect(levelChangeOk("read", "yolo", ask(true))).toBe(true);
  expect(asked).toEqual([YOLO_CONFIRM, YOLO_CONFIRM]);
});

test("auto-allow labels", () => {
  expect(autoLabel("read")).toBe("自动允许（读取）");
  expect(autoLabel("trust")).toBe("自动允许（会话信任）");
  expect(autoLabel("session")).toBe("自动允许（本会话）");
  expect(autoLabel("yolo")).toBe("自动允许（yolo）");
});
