import type { ComponentChildren } from "preact";
import { useEffect } from "preact/hooks";
import { banner } from "../app";
import { navigate } from "../router";
import type { AgentView } from "../lib/store";

export function Bar(props: { title: string; back?: string; children?: ComponentChildren }) {
  return (
    <header class="bar">
      {props.back !== undefined && (
        <a class="back" href={props.back} onClick={(e) => { e.preventDefault(); navigate(props.back!); }} aria-label="返回">‹</a>
      )}
      <h1>{props.title}</h1>
      {props.children}
    </header>
  );
}

export function Banner() {
  const b = banner.value;
  useEffect(() => {
    if (b?.tone !== "info") return;
    const t = setTimeout(() => { if (banner.value === b) banner.value = null; }, 6000);
    return () => clearTimeout(t);
  }, [b]);
  if (!b) return null;
  return (
    <div class={`banner ${b.tone}`} role="alert">
      <span>{b.text}</span>
      <a href="#" onClick={(e) => { e.preventDefault(); banner.value = null; }} aria-label="关闭">✕</a>
    </div>
  );
}

export function Link(props: { href: string; label?: string; class?: string; children: ComponentChildren }) {
  return (
    <a aria-label={props.label} title={props.label} class={props.class} href={props.href} onClick={(e) => { e.preventDefault(); navigate(props.href); }}>
      {props.children}
    </a>
  );
}

export function agentStatus(a: AgentView): { cls: string; text: string } {
  if (a.relayStatus !== "online") return { cls: "", text: a.relayStatus === "connecting" ? "连接 relay 中" : "relay 未连接" };
  return a.reachable ? { cls: "on", text: "在线" } : { cls: "bad", text: "工作机离线" };
}

export { baseName } from "../lib/store";
