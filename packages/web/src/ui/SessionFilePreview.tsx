import { useLayoutEffect, useRef } from "preact/hooks";
import type { SessionFileView } from "../router";
import { store } from "../app";
import { agentReady } from "../lib/store";
import { LibraryPreview } from "./library/Preview";
import { Icon } from "./desktop/icons";

export function SessionFilePreview({ agentId, sid, attachment }: SessionFileView) {
  const dialog = useRef<HTMLDialogElement>(null);
  const agent = store.agents.value[agentId];
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} class="workspace-files" aria-label={attachment.name}
    onCancel={e => { e.preventDefault(); history.back(); }}>
    <header class="project-files-heading">
      <button type="button" class="dk-icon" aria-label="返回" onClick={() => history.back()}><Icon name="chevron" size={20} /></button>
      <div><h1 dir="auto">{attachment.name}</h1><small>{agent?.name}</small></div>
    </header>
    {agentReady(agent) ? <LibraryPreview key={attachment.id} agentId={agentId} sid={sid} file={attachment} />
      : <p class="empty" role="status">等待工作机连接…</p>}
  </dialog>;
}
