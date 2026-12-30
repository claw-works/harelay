import { publicKeyOf, type RelayAdmission } from "@harelay/protocol";
import type { Admission } from "./admission";

interface Window {
  worker: string;
  route: string;
  exp: number;
  client?: string;
  closed?: boolean;
}
export type Scope = { role: "pair" | "candidate"; window: Window };
const routeValid = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);

/** Only the two pairing sockets may exchange boxes until the worker confirms its local peer list. */
export class PrivateRouting {
  // A challenged socket can still have an older peers.json snapshot in flight.
  private revision = 0;
  private workerRevisions = new Map<string, number>();
  snapshot() { return this.revision; }

  private windows = new Map<string, Window>();
  constructor(private db: Admission) {}

  authorize(id: string, args: RelayAdmission = {}, challengedAt: number): Scope | boolean | "retry" {
    if (!args || typeof args !== "object") return false;
    if (args.pairWith !== undefined) {
      const request = args.pairWith;
      if (!request || !routeValid(request.route)) return false;
      const w = this.windows.get(request.route);
      if (!w || !this.live(w) || w.worker !== request.worker || (w.client && w.client !== id)) return false;
      w.client = id;
      return { role: "candidate", window: w };
    }
    if (args.peers !== undefined && (!Array.isArray(args.peers) || args.peers.some(p => typeof p !== "string" || !publicKeyOf(p)))) return false;
    if (args.groupPeers !== undefined && (!Array.isArray(args.groupPeers) || args.groupPeers.length > 1024 ||
        args.groupPeers.some(p => typeof p !== "string" || p === id || !publicKeyOf(p)))) return false;
    const w = args.pairWindow;
    if (w !== undefined && (!w || !routeValid(w.route) || !Number.isSafeInteger(w.exp) || w.exp <= Date.now() || this.windows.has(w.route))) return false;
    if ((args.peers !== undefined || args.groupPeers !== undefined) && (this.workerRevisions.get(id) ?? 0) > challengedAt) return "retry";
    if (args.code !== undefined && !this.db.redeem(args.code, id)) return false;
    if (w || args.peers !== undefined || args.groupPeers !== undefined || args.workerName !== undefined) {
      if (!this.db.isWorker(id)) return false;
      if (typeof args.workerName === "string") this.db.setWorkerName(id, args.workerName);
      if (args.peers !== undefined) {
        this.db.replacePeers(id, args.peers);
        this.workerRevisions.set(id, ++this.revision);
      }
      if (args.groupPeers !== undefined) {
        this.db.replaceGroupRoutes(id, args.groupPeers);
        this.workerRevisions.set(id, ++this.revision);
      }
      if (w) {
        const window = { worker: id, route: w.route, exp: Math.min(w.exp, Date.now() + 5 * 60_000) };
        this.windows.set(window.route, window);
        return { role: "pair", window };
      }
      return true;
    }
    return this.db.isMember(id);
  }

  private live(w: Window) { return !w.closed && w.exp > Date.now() && this.db.isWorker(w.worker); }
  active(id: string, scope?: Scope) { return scope ? this.live(scope.window) : this.db.isMember(id); }
  canRoute(from: string, to: string, a?: Scope, b?: Scope) {
    if (a || b) return !!a && !!b && a.window === b.window && a.role !== b.role && this.live(a.window);
    return this.db.linked(from, to);
  }
  close(scope?: Scope) {
    if (scope?.role === "pair") {
      scope.window.closed = true;
      this.windows.delete(scope.window.route);
    }
  }
}
