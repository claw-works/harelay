import { Database } from "bun:sqlite";
import { chmodSync, closeSync, fchmodSync, openSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { generateIdentity, identityFromJson, identityToJson, type Identity, type IdentityJson } from "@harelay/protocol";

export interface Config {
  relay: string; name: string; projects: string[];
  privateRelay?: boolean;
  libraryMaxBytes?: number;
  pi?: { executable?: string };
  claude?: { executable?: string };
  acp?: Record<string, { command: string; args?: string[] }>;
}
export interface Peer { id: string; name: string; pairedAt: number; lastActiveAt?: number }

export const DEFAULT_RELAY = "ws://127.0.0.1:15478/ws";
export const homeDir = (): string => process.env.HARELAY_HOME ?? join(homedir(), ".harelay");
export const defaultConfig = (relay = DEFAULT_RELAY, name = hostname()): Config => ({ relay, name, projects: [] });

function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
}

/** SQLite inherits the file mode for its WAL and shared-memory files. */
export function openPrivateDatabase(home: string, file: string) {
  const path = join(home, file);
  const fd = openSync(path, "a", 0o600);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  return new Database(path);
}

export function writePrivate(home: string, file: string, data: unknown) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const p = join(home, file);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600); // mode only applies when creating
  renameSync(tmp, p);
}

export function loadIdentity(home: string): Identity | null {
  const j = readJson<IdentityJson>(join(home, "identity.json"));
  return j && identityFromJson(j);
}
export const saveIdentity = (home: string, id: Identity) => writePrivate(home, "identity.json", identityToJson(id));

/** Publish a complete identity only if another init has not already installed one. */
export function ensureIdentity(home: string): Identity {
  const existing = loadIdentity(home);
  if (existing) return existing;
  const key = generateIdentity();
  const tmp = `identity-${crypto.randomUUID()}.tmp`;
  writePrivate(home, tmp, identityToJson(key));
  try {
    linkSync(join(home, tmp), join(home, "identity.json"));
    return key;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return loadIdentity(home)!;
  } finally { unlinkSync(join(home, tmp)); }
}

export function loadConfig(home: string): Config {
  const c = readJson<Config>(join(home, "config.json"));
  if (!c) throw new Error(`no config in ${home}; run \`harelay init\` first`);
  return c;
}
export const saveConfig = (home: string, c: Config) => writePrivate(home, "config.json", c);

export const loadPeers = (home: string): Peer[] => readJson<Peer[]>(join(home, "peers.json")) ?? [];
export const savePeers = (home: string, peers: Peer[]) => writePrivate(home, "peers.json", peers);

/** Serialize peers.json updates across the agent and CLI. Returning undefined skips the write. */
export function updatePeers(home: string, change: (peers: Peer[]) => Peer[] | undefined) {
  const lock = new Database(join(home, "peers-lock.sqlite"), { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.transaction(() => {
      const peers = change(loadPeers(home));
      if (peers) savePeers(home, peers);
    }).immediate();
  } finally { lock.close(); }
}

export function recordPeerActivity(home: string, peer: Peer, now = Date.now()) {
  const second = now - (now % 1000);
  if ((peer.lastActiveAt ?? -1) >= second) return;
  updatePeers(home, peers => {
    // The CLI may have revoked or replaced this pairing since the message arrived.
    const saved = peers.find(p => p.id === peer.id && p.pairedAt === peer.pairedAt);
    if (!saved || (saved.lastActiveAt ?? -1) >= second) return;
    saved.lastActiveAt = now;
    return peers;
  });
}

/** Changes whenever peers.json is replaced or edited; "" when it does not exist. */
export function peersStamp(home: string): string {
  try {
    const st = statSync(join(home, "peers.json"));
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch { return ""; }
}
