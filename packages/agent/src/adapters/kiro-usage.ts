import { RpcError, type StdioRpc } from "../util/jsonrpc";

type Json = any;

function credits(rows: Json[], field: "value" | "usage") {
  return rows.filter(r => Number.isFinite(r?.[field]) && typeof r.unit === "string")
    .map(r => `${r[field]} ${r[field] === 1 ? r.unit : r.unitPlural || r.unit}`).join("、") || undefined;
}

export class KiroUsage {
  private sessionCredits?: string;
  private lastTurnCredits?: string;

  constructor(private rpc: StdioRpc, private sessionId: string, private v3: boolean) {}

  update(u: Json) {
    const meta = u?._meta?.kiro;
    if (u?.sessionUpdate !== "session_info_update" || meta?.kind !== "session_usage" || !Array.isArray(meta.credits)) return;
    // V3 sends the total, including when it replays a conversation.
    this.sessionCredits = credits(meta.credits, "usage");
  }

  updateTurn(usage: Json) {
    // V2's metadata is for one turn and can omit metering entirely.
    if (Array.isArray(usage)) this.lastTurnCredits = credits(usage, "value");
  }

  async read(): Promise<string> {
    const sessionId = this.sessionId;
    let r: Json;
    try {
      r = this.v3
        ? await this.rpc.request("_kiro/account/getUsage", { sessionId }, 15_000)
        : await this.rpc.request("_kiro.dev/commands/execute", { sessionId, command: { command: "usage", args: {} } }, 15_000);
    } catch (e) {
      if (e instanceof RpcError && e.code === -32601) throw Error("这台工作机的 Kiro CLI 未提供用量查询接口");
      throw e;
    }
    if (r?.success !== true) throw Error(r?.message || "Kiro 未返回用量");
    const data = r.data;
    const lines: string[] = [];
    if (!this.v3 && typeof r.message === "string" && r.message.trim()) {
      // V2 returns the CLI's full report. V3's message only counts the rows in data.
      lines.push(r.message.trim());
    } else if (Array.isArray(data?.usageBreakdowns)) {
      if (data.planName) lines.push(`套餐：${data.planName}`);
      if (data.billingCycleReset) lines.push(`账期重置：${data.billingCycleReset}`);
      for (const b of data.usageBreakdowns) {
        if (!Number.isFinite(b?.used)) continue;
        const limit = b.hasLimit && Number.isFinite(b.limit) ? ` / ${b.limit}` : "";
        lines.push(`${b.displayName || b.resourceType || "用量"}：${b.used}${limit}`);
        if (b.currentOverages > 0) lines.push(`超额用量：${b.currentOverages}`);
      }
    }
    if (!lines.length) throw Error("Kiro 未返回账号用量明细");
    const session = this.sessionCredits ?? "Kiro 暂未提供";
    const last = this.lastTurnCredits ? `\n\n**最近收到的单轮用量**　${this.lastTurnCredits}` : "";
    return `**Kiro 账号用量**\n\n${lines.join("\n\n")}\n\n**本会话用量**　${session}${last}`;
  }
}
