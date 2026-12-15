import { useEffect, useState } from "preact/hooks";
import type { FsEntry, WsRoot } from "@harelay/protocol";
import { getNet, store } from "../../../app";
import { isHidden, treeChurn } from "../../../lib/desktop";
import { agentReady } from "../../../lib/store";
import { Icon } from "../icons";
import { expanded, gitKey, gitState, openHere, showHidden, treeEpoch } from "./state";

type Node = { entries: FsEntry[]; truncated: boolean } | "loading" | Error;
export const gitTone = (status: string) => (status === "D" ? "del" : status === "A" || status === "??" ? "add" : "mod");
const pad = (depth: number) => ({ paddingLeft: `${8 + depth * 14}px` });

/** Lazily loaded tree of `root`; mount it keyed by root, so a new root starts empty. */
export function FileTree(props: { agentId: string; root: WsRoot; onOpenFile?: (path: string) => void }) {
  const { agentId, root } = props;
  const openFile = props.onOpenFile ?? ((path: string) => openHere({ kind: "file", agentId, root, path }, true));
  const [nodes, setNodes] = useState(() => new Map<string, Node>());
  const prefix = `${gitKey(agentId, root)}:`;

  const load = async (dir: string) => {
    setNodes((m) => (m.get(dir) && !(m.get(dir) instanceof Error) ? m : new Map(m).set(dir, "loading"))); // stale rows stay while refetching
    let n: Node;
    try { const r = await getNet().fsList(agentId, root, dir); n = { entries: r.entries, truncated: r.truncated }; }
    catch (e) { n = e instanceof Error ? e : new Error(String(e)); }
    setNodes((m) => new Map(m).set(dir, n));
  };
  const ready = agentReady(store.agents.value[agentId]);
  const git = gitState.value.get(gitKey(agentId, root))?.entries ?? [];
  // what is shown reloads once the computer is reachable, on the refresh button, and when files appear or vanish
  const churn = treeChurn(git), epoch = treeEpoch.value;
  useEffect(() => {
    if (!ready) return;
    void load("");
    for (const k of expanded.peek()) if (k.startsWith(prefix)) void load(k.slice(prefix.length));
  }, [ready, epoch, churn]);

  const toggle = (dir: string) => {
    const s = new Set(expanded.peek());
    if (s.delete(prefix + dir)) { expanded.value = s; return; }
    expanded.value = s.add(prefix + dir);
    void load(dir); // reopening refreshes
  };

  const status = new Map(git.map((e) => [e.path, e.status]));
  const changedDirs = new Set<string>();
  for (const e of git) for (let i = e.path.indexOf("/"); i > 0; i = e.path.indexOf("/", i + 1)) changedDirs.add(e.path.slice(0, i));
  const open = expanded.value, all = showHidden.value;

  const rows = (dir: string, depth: number): preact.JSX.Element[] => {
    const n = nodes.get(dir);
    if (!n || n === "loading") return [<div key={`${dir}/…`} class="dk-ws-note" style={pad(depth)}>{ready ? "加载中…" : "等待连接工作机…"}</div>];
    if (n instanceof Error) return [<div key={`${dir}/!`} class="dk-ws-note dk-err" role="alert" style={pad(depth)}>{n.message}</div>];
    const out: preact.JSX.Element[] = [];
    for (const e of n.entries) {
      if (!all && isHidden(e.name)) continue;
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.kind === "dir") {
        const isOpen = open.has(prefix + path);
        out.push(
          <button key={path} class="dk-row dk-ws-row" style={pad(depth)} aria-expanded={isOpen} title={path} onClick={() => toggle(path)}>
            <span class={`dk-caret ${isOpen ? "" : "shut"}`}><Icon name="chevron" size={12} /></span>
            <span class={`name ${changedDirs.has(path) ? "dk-ws-mod" : ""}`}>{e.name}</span>
          </button>,
        );
        if (isOpen) out.push(...rows(path, depth + 1));
      } else {
        // links open as files: the agent resolves them and refuses ones leaving the root
        const st = status.get(path);
        out.push(
          <button key={path} class="dk-row dk-ws-row" style={pad(depth)} title={path} onClick={() => openFile(path)}>
            <span class="dk-ws-ico"><Icon name="file" size={12} /></span>
            <span class={`name ${st ? `dk-ws-${gitTone(st)}` : ""}`}>{e.name}{e.kind === "link" && <span class="meta"> ↗</span>}</span>
            {st && <span class={`dk-ws-git dk-ws-${gitTone(st)}`}>{st}</span>}
          </button>,
        );
      }
    }
    if (!out.length) out.push(<div key={`${dir}/`} class="dk-ws-note" style={pad(depth)}>{n.entries.length ? "没有可见文件" : "空文件夹"}</div>);
    if (n.truncated) out.push(<div key={`${dir}/+`} class="dk-ws-note" style={pad(depth)}>只显示前 2000 项</div>);
    return out;
  };
  return <div class="dk-ws-tree">{rows("", 0)}</div>;
}
