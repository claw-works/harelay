import { InboxLink } from "../Inbox";
import { SessionControls } from "../chat/SessionControls";
import { useEffect, useRef } from "preact/hooks";
import { store } from "../../app";
import { libraryNames, tabKey } from "../../lib/desktop";
import { baseName, sessionKey, sessionTitle } from "../../lib/store";
import { Icon, StatusIcon } from "./icons";
import { dialog, kbd, listedSession } from "./state";
import { closeTabSafely, isDirty } from "./workspace/state";

export function TabBar(props: { side: boolean; onToggleSide: () => void; right: boolean; onToggleRight: () => void }) {
  const tabs = store.openTabs.value, active = store.activeTab.value;
  const current = tabs[active];
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector(".dk-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [active, tabs.length]);

  return (
    <div class="dk-tabs">
      <button class={`dk-icon ${props.side ? "on" : ""}`} aria-label={props.side ? "收起侧栏" : "展开侧栏"} aria-pressed={props.side} title={props.side ? "收起侧栏" : "展开侧栏"} onClick={props.onToggleSide}>
        <Icon name="sidebar" size={15} />
      </button>
      <div class="dk-tabstrip" role="tablist" aria-label="打开的标签" ref={strip}>
        {tabs.map((t, i) => {
          const s = t.kind === "session" ? listedSession(t.agentId, t.sid) : undefined;
          const title = t.kind === "session" ? (s ? sessionTitle(s) : "会话")
            : t.kind === "library" ? libraryNames[t.category]
            : t.kind === "file" ? baseName(t.path)
            : t.path ? `改动：${baseName(t.path)}` : "全部改动";
          const dirty = t.kind === "file" && isDirty(tabKey(t));
          return (
            <div key={tabKey(t)} role="tab" tabIndex={0} aria-selected={i === active} title={"root" in t ? t.path ?? title : title}
              class={`dk-tab ${i === active ? "on" : ""}`}
              onClick={() => store.activateTab(i)}
              onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeTabSafely(i); } }}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); store.activateTab(i); } }}>
              {s && <StatusIcon state={s.state} waking={!!store.waking.value[sessionKey(s.agentId, s.sid)]} />}
              {t.kind !== "session" && <span class="dk-tab-i"><Icon name={t.kind === "library" ? "folder" : t.kind} size={13} /></span>}
              <span class="dk-tab-t">{dirty && <span role="img" aria-label="未保存" title="未保存">● </span>}{title}</span>
              <button class="dk-x" aria-label={`关闭 ${title}`} onClick={(e) => { e.stopPropagation(); closeTabSafely(i); }}><Icon name="close" size={12} /></button>
            </div>
          );
        })}
      </div>
      <button class="dk-icon" aria-label="新建会话" title={`新建会话 ${kbd("N", true)}`} onClick={() => { dialog.value = { kind: "new" }; }}><Icon name="plus" /></button>
      <span class="grow" />
      <InboxLink compact />
      {current?.kind === "session" && <SessionControls key={tabKey(current)} agentId={current.agentId} sid={current.sid} />}
      <button class={`dk-icon ${props.right ? "on" : ""}`} aria-label={props.right ? "收起右栏" : "展开右栏"} aria-pressed={props.right} title="右栏" onClick={props.onToggleRight}>
        <Icon name="panel" size={15} />
      </button>
    </div>
  );
}
