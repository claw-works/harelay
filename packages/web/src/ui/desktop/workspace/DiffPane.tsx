import { useEffect, useState } from "preact/hooks";
import type { WsRoot } from "@harelay/protocol";
import { getNet, store } from "../../../app";
import { parseDiff, type DiffLine } from "../../../lib/desktop";
import { RequestError } from "../../../lib/net";
import { agentReady } from "../../../lib/store";
import { Icon } from "../icons";
import { rootName } from "./state";

type Diff = { lines: DiffLine[]; truncated: boolean } | "loading" | { error: string };

/** Unified diff of one file, or of the whole root without `path`; lines are text nodes only. */
export function DiffPane(props: { agentId: string; root: WsRoot; path?: string }) {
  const { agentId, root, path } = props;
  const [d, setD] = useState<Diff>("loading");
  const load = async () => {
    setD("loading");
    try {
      const r = await getNet().gitDiff(agentId, root, path);
      const lines = r.diff ? parseDiff(r.diff.replace(/\n$/, "")) : [];
      setD({ lines, truncated: r.truncated });
    } catch (e) {
      setD({ error: e instanceof RequestError && e.code === "not_git" ? "不是 git 仓库" : e instanceof Error ? e.message : String(e) });
    }
  };
  const a = store.agents.value[agentId], ready = agentReady(a);
  useEffect(() => { if (ready) void load(); }, [ready]); // a request before the computer answers fails at once

  return (
    <div class="dk-pane">
      <div class="dk-crumb">
        <span class="dk-crumb-h">{path ? "改动" : "全部改动"}</span>
        <span>{rootName(a, root)}</span>
        {path && <><span>/</span><span class="dk-path mono" title={path}><bdi>{path}</bdi></span></>}
        <span class="grow" />
        <button class="dk-icon" aria-label="刷新" title="刷新" disabled={!ready} onClick={() => void load()}><Icon name="refresh" /></button>
      </div>
      {d === "loading" ? <div class="empty">{ready ? "加载中…" : "等待连接工作机…"}</div>
        : "error" in d ? <div class="empty">{d.error}<div><button class="dk-btn ghost sm" disabled={!ready} onClick={() => void load()}>重试</button></div></div>
        : d.lines.length === 0 ? <div class="empty">没有改动</div>
        : (
          <div class="dk-scroll dk-code-scroll">
            <div class="dk-diff">
              {d.lines.map((l, i) => <div key={i} class={`dk-diff-${l.kind}`}>{l.text || " "}</div>)}
              {d.truncated && <div class="dk-diff-meta">diff 太长，只显示前 256 KB</div>}
            </div>
          </div>
        )}
    </div>
  );
}
