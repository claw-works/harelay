import { expect, test } from "bun:test";
import { ready } from "../src/sodium";
import {
  deviceIdOf, generateIdentity, identityFromJson, identityToJson,
  publicKeyOf, signChallenge, verifyChallenge,
} from "../src/identity";

await ready;

test("deviceId is the base64url public key and round-trips", () => {
  const id = generateIdentity();
  const did = deviceIdOf(id);
  expect(did).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(publicKeyOf(did)).toEqual(id.publicKey);
});

test("publicKeyOf rejects malformed ids", () => {
  expect(publicKeyOf("not base64 !!")).toBeNull();
  expect(publicKeyOf("AAAA")).toBeNull();
});

test("identity json round-trip", () => {
  const id = generateIdentity();
  const back = identityFromJson(identityToJson(id));
  expect(back.publicKey).toEqual(id.publicKey);
  expect(back.privateKey).toEqual(id.privateKey);
});

test("challenge signature verifies only for the right key and nonce", () => {
  const a = generateIdentity(), b = generateIdentity();
  const sig = signChallenge(a, "nonce-1");
  expect(verifyChallenge(deviceIdOf(a), "nonce-1", sig)).toBe(true);
  expect(verifyChallenge(deviceIdOf(a), "nonce-2", sig)).toBe(false);
  expect(verifyChallenge(deviceIdOf(b), "nonce-1", sig)).toBe(false);
  expect(verifyChallenge(deviceIdOf(a), "nonce-1", "garbage")).toBe(false);
  expect(verifyChallenge("bad id", "nonce-1", sig)).toBe(false);
});
