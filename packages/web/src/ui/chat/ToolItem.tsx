import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { formatInput, toolPreview, type Item, type ToolGroup } from "../../lib/transcript";

export function ToolGroupView({ group, renderItem }: { group: ToolGroup; renderItem: (item: Item) => ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const calls = group.entries.filter((item) => item.kind === "tool");
  const failures = calls.filter((call) => call.result?.ok === false).length;
  const running = calls.some((call) => !call.result && !call.stopped);
  return (
    <details class="tool-group" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {calls.length ? `工具调用 · ${calls.length} 次` : `工具审批 · ${group.entries.length} 条`}
        {running && <span class="badge">执行中</span>}
        {failures > 0 && <span class="badge bad">{failures} 项失败</span>}
      </summary>
      {open && <div class="tool-group-items">{group.entries.map(renderItem)}</div>}
    </details>
  );
}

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
