import { formatInput, toolPreview, type Item } from "../../lib/transcript";

export function ToolItem(props: { item: Extract<Item, { kind: "tool" }> }) {
  const it = props.item;
  return (
    <details class="tool">
      <summary>
        <span class="mono">{it.tool}</span>
        <span class="preview mono">{toolPreview(it.input)}</span>
        <span class={`badge ${it.result ? (it.result.ok ? "on" : "bad") : ""}`}>
          {it.result ? (it.result.ok ? "完成" : "失败") : it.stopped ? "已停止" : "执行中"}
        </span>
      </summary>
      {it.input !== undefined && <pre class="mono">{formatInput(it.input)}</pre>}
      {it.result && <pre class="mono">{it.result.output}</pre>}
    </details>
  );
}
