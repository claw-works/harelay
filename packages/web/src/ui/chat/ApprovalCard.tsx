import type { Decision } from "@harelay/protocol";
import { formatInput, isTruncatedInput, type Item } from "../../lib/transcript";

/** `live`: still pending in the store. The transcript can say pending while the store no longer has it (stale after a sync): not actionable. */
export function ApprovalCard(props: { item: Extract<Item, { kind: "approval" }>; live: boolean; busy: boolean; onDecide: (approvalId: string, d: Decision, scope?: "session") => void }) {
  const it = props.item;
  const done = !props.live;
  return (
    <div data-approval-id={it.approvalId} tabIndex={-1} class={`approval ${done ? "done" : ""}`}>
      <div><b>需要审批：</b><span class="mono">{it.tool}</span></div>
      {it.reason && <div class="sub" style={{ whiteSpace: "normal" }}>{it.reason}</div>}
      {isTruncatedInput(it.input) && <div class="truncated">内容过长，下面只显示了开头部分，完整内容请在工作机上查看后再决定。</div>}
      <pre class="mono">{formatInput(it.input)}</pre>
      {done ? (
        <div class="sub">{it.status === "allow" ? "已允许" : it.status === "deny" ? "已拒绝" : "已失效"}</div>
      ) : (
        <div class="actions">
          <button class="danger" disabled={props.busy} onClick={() => props.onDecide(it.approvalId, "deny")}>拒绝</button>
          <button disabled={props.busy} onClick={() => props.onDecide(it.approvalId, "allow")}>允许</button>
          {it.scope && <button class="ghost" disabled={props.busy} aria-label={`允许，并且本会话以后的「${it.scope}」都自动允许`}
            onClick={() => props.onDecide(it.approvalId, "allow", "session")}>本会话都允许 {it.scope}</button>}
        </div>
      )}
    </div>
  );
}
