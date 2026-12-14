import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Icon } from "./desktop/icons";

export function Section(props: { title: string; count?: number; tone?: string; onAdd?: () => void; addLabel?: string; collapsed?: boolean; onToggle?: () => void }) {
  return (
    <div class={`dk-sec ${props.tone ?? ""}`}>
      {props.onToggle ? (
        <button class="dk-sec-t" aria-expanded={!props.collapsed} onClick={props.onToggle}>
          {props.title}{props.count !== undefined && <span class="n">{props.count}</span>}
          <span class={`dk-caret ${props.collapsed ? "shut" : ""}`}><Icon name="chevron" size={12} /></span>
        </button>
      ) : (
        <span class="dk-sec-t">{props.title}{props.count !== undefined && <span class="n">{props.count}</span>}</span>
      )}
      {props.onAdd && <button class="dk-icon sm" aria-label={props.addLabel} title={props.addLabel} onClick={props.onAdd}><Icon name="plus" size={13} /></button>}
    </div>
  );
}

const titles = { sessions: "会话", bots: "Bots", automations: "自动化", groups:"群", library:"文件库" };

export function WorkspaceSection(props: {
  name: keyof typeof titles;
  query: string;
  count: number;
  addLabel?: string;
  onAdd?: () => void;
  children: ComponentChildren;
}) {
  const key = `harelay.section.${props.name}.collapsed`;
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  const [searchCollapsed, setSearchCollapsed] = useState(false);
  useEffect(() => { setSearchCollapsed(false); }, [props.query]);
  const toggle = () => {
    if (props.query) { setSearchCollapsed(!searchCollapsed); return; }
    setCollapsed(!collapsed);
    try { localStorage.setItem(key, collapsed ? "0" : "1"); } catch { /* Storage can be unavailable. */ }
  };
  const closed = props.query ? searchCollapsed : collapsed;
  const title = titles[props.name];
  return (
    <section class="workspace-section" aria-label={title}>
      <Section title={title} count={props.count} onToggle={toggle} collapsed={closed} addLabel={props.addLabel} onAdd={props.onAdd} />
      {!closed && props.children}
    </section>
  );
}
