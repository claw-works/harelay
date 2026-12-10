import type { WsRoot } from "@harelay/protocol";
import { store } from "../../../app";
import { agentReady } from "../../../lib/store";
import { Icon } from "../icons";
import { gitTone } from "./FileTree";
import { gitKey, gitState, openHere, refreshGit } from "./state";

/** git status of `root`; a row opens its diff tab. */
export function Changes(props: { agentId: string; root: WsRoot }) {
  const { agentId, root } = props;
  const g = gitState.value.get(gitKey(agentId, root));
  const ready = agentReady(store.agents.value[agentId]);
  const body = !g ? <div class="dk-ws-note">{ready ? "加载中…" : "等待连接工作机…"}</div>
    : g.notGit ? <div class="dk-ws-note">不是 git 仓库</div>
    : g.entries.length === 0 ? <div class="dk-ws-note">{g.error ?? "没有改动"}</div>
    : g.entries.map((e) => (
      <button key={e.path} class="dk-row dk-ws-row" title={e.path} onClick={() => openHere({ kind: "diff", agentId, root, path: e.path }, true)}>
        <span class={`dk-ws-git dk-ws-${gitTone(e.status)}`}>{e.status}</span>
        <span class="name dk-ws-path"><bdi>{e.path}</bdi></span>
      </button>
    ));
  return (
    <div class="dk-ws-tree">
      <div class="dk-ws-bar">
        <button class="dk-row dk-ws-row" disabled={!g?.entries.length} onClick={() => openHere({ kind: "diff", agentId, root }, true)}>
          <span class="dk-ws-ico"><Icon name="diff" size={12} /></span><span class="name">全部改动</span>
        </button>
        <button class="dk-icon sm" aria-label="刷新" title="刷新" disabled={!ready} onClick={() => void refreshGit(agentId, root)}><Icon name="refresh" size={13} /></button>
      </div>
      {g?.error && g.entries.length > 0 && <div class="dk-ws-note dk-err" role="alert">{g.error}</div>}
      {body}
      {g?.truncated && <div class="dk-ws-note">只显示前 2000 项</div>}
    </div>
  );
}
