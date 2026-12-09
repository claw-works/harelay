import { expect, test } from "bun:test";
import { AsyncQueue } from "../src/util/async-queue";

test("delivers pushed items in order, including ones pushed before iteration", async () => {
  const q = new AsyncQueue<number>();
  q.push(1);
  setTimeout(() => { q.push(2); q.end(); }, 5);
  const got: number[] = [];
  for await (const v of q) got.push(v);
  expect(got).toEqual([1, 2]);
});

test("fail() drains queued items then throws", async () => {
  const q = new AsyncQueue<number>();
  q.push(1);
  q.fail(new Error("boom"));
  const got: number[] = [];
  await expect((async () => { for await (const v of q) got.push(v); })()).rejects.toThrow("boom");
  expect(got).toEqual([1]);
});

test("push after end is ignored", async () => {
  const q = new AsyncQueue<number>();
  q.end();
  q.push(1);
  const got: number[] = [];
  for await (const v of q) got.push(v);
  expect(got).toEqual([]);
});
