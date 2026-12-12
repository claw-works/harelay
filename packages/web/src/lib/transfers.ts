import { signal } from "@preact/signals-core";
import type { Transfer, TransferReceipt } from "@harelay/protocol";
import { RequestError, type Net } from "./net";

export const transferChanged = signal(0);
export const transferHistorySession = signal<string | null>(null);
export const transferLabels: Record<TransferReceipt["state"], string> = {
  pending: "待接收",
  queued: "已接收 · 排队中",
  running: "执行中",
  completed: "已完成",
  interrupted: "已中断",
  failed: "失败",
};
export const finished = (r: TransferReceipt) => ["completed", "failed", "interrupted"].includes(r.state);

async function noteReceipt(net: Net, t: Transfer, receipt: TransferReceipt) {
  try {
    await net.request(t.sourceAgent, { t: "transfer_note", id: t.id, receipt });
  } catch (e) {
    throw Error("目标工作机已接收任务。来源工作机同步回执失败。" + (e instanceof Error ? e.message : String(e)));
  }
  transferChanged.value++;
  return receipt;
}

async function targetReceipt(net: Net, t: Transfer) {
  try {
    const r = await net.request(t.targetAgent, { t: "transfer_status", id: t.id });
    if (r.t !== "transfer_receipt" || !r.receipt.sid) throw Error("回执中缺少接手会话");
    return r.receipt;
  } catch (e) {
    if (e instanceof RequestError && e.code === "not_found") return;
    throw e;
  }
}

export async function deliverTransfer(net: Net, t: Transfer) {
  let receipt: TransferReceipt;
  try {
    const response = await net.request(t.targetAgent, { t: "transfer_receive", transfer: t }, 100_000);
    if (response.t !== "transfer_receipt" || !response.receipt.sid) throw Error("回执中缺少接手会话");
    receipt = response.receipt;
  } catch (e) {
    if (e instanceof RequestError && e.code === "conflict") {
      // Another browser may already have delivered to the original session under this ID.
      const accepted = await targetReceipt(net, t).catch(() => undefined);
      if (accepted) return noteReceipt(net, t, accepted);
    }
    const result = ("未取得目标工作机的接收回执。" + (e instanceof Error ? e.message : String(e))).slice(0, 1000);
    await net
      .request(t.sourceAgent, { t: "transfer_note", id: t.id, receipt: { state: "pending", result } }, 3000)
      .catch(() => {});
    transferChanged.value++;
    throw Error(result);
  }
  return noteReceipt(net, t, receipt);
}

type SavedTransfer = { transfer: Transfer; receipt?: TransferReceipt };

export async function retryTransfer(net: Net, source: string, id: string, newSession: boolean, onSaved?: (r: SavedTransfer) => void) {
  let r = await net.request(source, { t: "transfer_draft", id });
  if (r.t !== "transfer_details") throw Error("无法读取原转交卡");
  onSaved?.(r);
  if (r.receipt && r.receipt.state !== "pending") return;
  if (newSession && r.transfer.existingSid) {
    const accepted = await targetReceipt(net, r.transfer);
    if (accepted) {
      await noteReceipt(net, r.transfer, accepted);
      return;
    }
    r = await net.request(source, { t: "transfer_new_session", id });
    if (r.t !== "transfer_details") throw Error("无法更改接手会话");
    onSaved?.(r);
    transferChanged.value++;
    if (r.receipt && r.receipt.state !== "pending") return;
  }
  await deliverTransfer(net, r.transfer);
}

export function projectChoiceKey(sourceAgent: string, project: string, target: string) {
  return "harelay.transfer.project." + [sourceAgent, project, target].map(encodeURIComponent).join("/");
}

/** A shared draft opens the confirmation form; reading a link cannot dispatch a task. */
export const preparedTransfer = signal<{ agentId: string; sid: string; id: string } | null>(null);
