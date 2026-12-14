import type { WsRoot } from "@harelay/protocol";
import { agentReady, type AgentView } from "../../../lib/store";
import { BotAvatar, Icon } from "../icons";
import { agentSessions } from "../state";
import { Changes } from "./Changes";
import { FileTree } from "./FileTree";
import { gitKey, gitState, rightWidth, rootName, setRightWidth, showHidden, treeEpoch, useGitPolling, wsTab } from "./state";

/** Left-edge handle: drag or ←/→ to resize the pane (240–600 px). */
export function Resizer() {
  const onDown = (e: PointerEvent) => {
    e.preventDefault(); // no text selection while dragging
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = rightWidth.peek();
    const move = (m: PointerEvent) => setRightWidth(w0 + x0 - m.clientX, false);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      setRightWidth(rightWidth.peek());
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return (
    <div class="dk-ws-sep" role="separator" aria-orientation="vertical" aria-label="调整右栏宽度" tabIndex={0}
      aria-valuenow={rightWidth.value} aria-valuemin={240} aria-valuemax={600}
      onPointerDown={onDown}
      onKeyDown={(e) => {
        const d = e.key === "ArrowLeft" ? 16 : e.key === "ArrowRight" ? -16 : 0;
        if (d) { e.preventDefault(); setRightWidth(rightWidth.peek() + d); }
      }} />
  );
}

/** The right pane: files and git changes of `root`. Mounted only while the pane is open, which is what stops polling. */
export function Panel(props: { a: AgentView; root: WsRoot | null }) {
  const { a, root } = props;
  const running = !!root && agentSessions(a).some((s) => (s.state === "running" || s.state === "waiting_approval")
    && ("project" in root ? s.projectId === root.project : s.botId === root.bot && !s.projectId));
  useGitPolling(a.id, root, running, agentReady(a));
  if (!root) return <div class="dk-ws"><Resizer /><div class="dk-ws-note">这个会话不属于项目或 Bot</div></div>;

  const g = gitState.value.get(gitKey(a.id, root));
  const project = "project" in root ? a.projects.find((p) => p.id === root.project) : undefined;
  const bot = "bot" in root ? a.bots.find((b) => b.id === root.bot) : undefined;
  const tab = wsTab.value;
  const n = g?.entries.length ?? 0;
  return (
    <div class="dk-ws">
      <Resizer />
      <div class="dk-ws-head">
        {bot ? <BotAvatar bot={bot} /> : <span class="dk-pdot" style={{ background: project?.color }} />}
        <span class="name">{rootName(a, root)}</span>
        {g?.branch && <span class="mono meta" title="分支">{g.branch}</span>}
      </div>
      <div class="dk-ws-tabs">
        <div role="tablist" aria-label="右栏">
          <button role="tab" aria-selected={tab === "files"} class={tab === "files" ? "on" : ""} onClick={() => { wsTab.value = "files"; }}>文件</button>
          <button role="tab" aria-selected={tab === "changes"} class={tab === "changes" ? "on" : ""} onClick={() => { wsTab.value = "changes"; }}>
            变更{n ? `（${n}${g?.truncated ? "+" : ""}）` : ""}
          </button>
        </div>
        <span class="grow" />
        {tab === "files" && (
          <label class="dk-ws-check">
            <input type="checkbox" checked={showHidden.value} onChange={(e) => { showHidden.value = e.currentTarget.checked; }} />显示隐藏文件
          </label>
        )}
        {tab === "files" && (
          <button class="dk-icon sm" aria-label="刷新" title="刷新" disabled={!agentReady(a)} onClick={() => { treeEpoch.value++; }}><Icon name="refresh" size={13} /></button>
        )}
      </div>
      <div class="dk-ws-body" role="tabpanel" aria-label={tab === "files" ? "文件" : "变更"}>
        {tab === "files" ? <FileTree key={gitKey(a.id, root)} agentId={a.id} root={root} /> : <Changes agentId={a.id} root={root} />}
      </div>
    </div>
  );
}
