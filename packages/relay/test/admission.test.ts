import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission, CODE_TTL } from "../src/admission";

test("single-use registration survives restarts, lost replies, expiry and revocation", () => {
  const home = mkdtempSync(join(tmpdir(), "harelay-admission-"));
  const first = new Admission(home);
  const second = new Admission(home);
  try {
    const { code, expires } = first.createCode(100);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{20}$/);
    expect(expires).toBe(100 + CODE_TTL);
    expect(second.redeem(code, "one", expires - 1)).toBe(true);
    second.setWorkerName("one", "  开发\n机\u001b\u202e  ");
    expect(first.redeem(code, "two", expires - 1)).toBe(false);
    expect(first.redeem(code, "one", expires + 1)).toBe(true);
    const expired = first.createCode(100);
    expect(second.redeem(expired.code, "two", expired.expires)).toBe(false);
    second.replacePeers("one", ["browser"]);
    const reopened = new Admission(home);
    try {
      expect(reopened.workers()).toEqual([{ id: "one", name: "开发 机" }]);
      expect(reopened.isMember("browser")).toBe(true);
      expect(reopened.linked("browser", "one")).toBe(true);
      expect(reopened.revoke("one")).toBe(true);
      expect(reopened.workers()).toEqual([]);
      expect(reopened.isMember("browser")).toBe(false);
      expect(first.redeem(code, "one", expires - 1)).toBe(false);
      expect(first.redeem(first.createCode().code, "one")).toBe(true);
      expect(first.workers()).toEqual([{ id: "one", name: null }]);
    } finally { reopened.close(); }
  } finally { first.close(); second.close(); rmSync(home, { recursive: true }); }
});

test("group routes require both workers and never grant browser access", () => {
  const home = mkdtempSync(join(tmpdir(), "harelay-group-route-"));
  const db = new Admission(home);
  try {
    for (const worker of ["host", "member"]) db.redeem(db.createCode().code, worker);
    db.replaceGroupRoutes("host", ["member"]);
    expect(db.groupLinked("host", "member")).toBe(false);
    db.replaceGroupRoutes("member", ["host"]);
    expect(db.groupLinked("host", "member")).toBe(true);
    expect(db.linked("host", "member")).toBe(false);
    db.revoke("host");
    expect(db.groupLinked("host", "member")).toBe(false);
  } finally { db.close(); rmSync(home, { recursive: true }); }
});
