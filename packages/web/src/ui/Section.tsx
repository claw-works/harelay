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
