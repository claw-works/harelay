import {
  PeerCrypto, RelayClient, decodePairFragment, generateIdentity,
  type AgentToPhone, type DeviceId, type PhoneToAgent,
} from "@harelay/protocol";

export type Inbound = { from: DeviceId; msg: AgentToPhone };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Req = DistributiveOmit<Extract<PhoneToAgent, { reqId: string }>, "reqId">;

/** Test double for the phone PWA: same crypto and relay client the real PWA will use. */
export class PhoneSim {
  readonly identity = generateIdentity();
  readonly crypto = new PeerCrypto(this.identity, "phone");
  readonly inbox: Inbound[] = [];
  readonly relay: RelayClient;
  private listeners = new Set<(m: Inbound) => void>();
  private n = 0;

  constructor(relayUrl: string) {
    this.relay = new RelayClient({
      url: relayUrl, identity: this.identity, maxBackoffMs: 200,
      onEnvelope: (from, box) => {
        const msg = this.crypto.open<AgentToPhone>(from, box);
        if (!msg) return;
        const m = { from, msg };
        this.inbox.push(m);
        for (const l of [...this.listeners]) l(m);
      },
    });
  }

  get id(): DeviceId { return this.relay.deviceId; }

  async connect(): Promise<this> {
    this.relay.start();
    await this.relay.online();
    return this;
  }

  stop() { this.relay.stop(); }

  post(agent: DeviceId, msg: PhoneToAgent) {
    if (!this.relay.send(agent, this.crypto.seal(agent, msg))) throw new Error("phone is offline");
  }

  /** First message (already received or future) matching pred. */
  waitFor(pred: (m: Inbound) => boolean, timeoutMs = 2000): Promise<Inbound> {
    const hit = this.inbox.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const l = (m: Inbound) => {
        if (!pred(m)) return;
        clearTimeout(t);
        this.listeners.delete(l);
        resolve(m);
      };
      const t = setTimeout(() => { this.listeners.delete(l); reject(new Error("waitFor timed out")); }, timeoutMs);
      this.listeners.add(l);
    });
  }

  /** Asserts nothing matching pred arrives within ms. */
  async expectSilence(pred: (m: Inbound) => boolean, ms = 300) {
    await Bun.sleep(ms);
    if (this.inbox.some(pred)) throw new Error("unexpected message arrived");
  }

  async request(agent: DeviceId, msg: Req): Promise<AgentToPhone> {
    const reqId = `r${++this.n}`;
    this.post(agent, { ...msg, reqId } as PhoneToAgent);
    const m = await this.waitFor((x) => x.from === agent && "reqId" in x.msg && x.msg.reqId === reqId);
    return m.msg;
  }

  async pair(url: string, name = "test-phone"): Promise<DeviceId> {
    const p = decodePairFragment(new URL(url).hash);
    if (!p) throw new Error("bad pair url");
    this.post(p.agentId, { t: "pair_request", token: p.token, name });
    await this.waitFor((m) => m.from === p.agentId && m.msg.t === "pair_ok");
    return p.agentId;
  }
}
