import { signal } from "@preact/signals-core";
import type { Transfer, TransferReceipt } from "@harelay/protocol";
import type { Net } from "./net";

export const transferChanged = signal(0);
export const transferLabels: Record<TransferReceipt["state"], string> = {
  pending: "待接收",
  queued: "已接收 · 排队中",
  running: "执行中",
  completed: "已完成",
  interrupted: "已中断",
  failed: "失败",
};
export const finished = (r: TransferReceipt) => ["completed", "failed", "interrupted"].includes(r.state);

export async function deliverTransfer(net: Net, t: Transfer) {
  const response = await net.request(t.targetAgent, { t: "transfer_receive", transfer: t }, 100_000);
  if (response.t !== "transfer_receipt" || !response.receipt.sid) throw Error("未收到目标工作机的接收确认");
  await net.request(t.sourceAgent, { t: "transfer_note", id: t.id, receipt: response.receipt });
  transferChanged.value++;
  return response.receipt;
}

export function projectChoiceKey(sourceAgent: string, project: string, target: string) {
  return "harelay.transfer.project." + [sourceAgent, project, target].map(encodeURIComponent).join("/");
}

/** A shared draft opens the confirmation form; reading a link cannot dispatch a task. */
export interface TransferPreset {
  id: string;
  target: string;
  project: string;
  title: string;
  text: string;
  commit?: string;
}
export const preparedTransfer = signal<{ agentId: string; sid: string; preset: TransferPreset } | null>(null);
export function readTransferPreset(params: URLSearchParams): TransferPreset | undefined {
  const id = params.get("transfer"),
    target = params.get("target"),
    project = params.get("project");
  const title = params.get("title"),
    text = params.get("text"),
    commit = params.get("commit") || undefined;
  if (
    !id ||
    !/^[a-f0-9-]{32,40}$/.test(id) ||
    !target ||
    !/^[A-Za-z0-9_-]{43}$/.test(target) ||
    !project ||
    project.length > 128 ||
    !title?.trim() ||
    title.length > 80 ||
    !text?.trim() ||
    text.length > 48000 ||
    (commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
  )
    return;
  return { id, target, project, title, text, commit };
}
