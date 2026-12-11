import { AutomationsDialog } from "./AutomationsDialog";
import { Handoff } from "./Handoff";
import { useEffect, useRef, useState } from "preact/hooks";
import { APPROVAL_LEVELS, type ApprovalLevel, type ModelInfo } from "@harelay/protocol";
import { getNet, run, store } from "../../app";
import { LEVEL_NAME, pickLevel } from "../../lib/approval";
import { agentReady, sessionKey } from "../../lib/store";

/** The harness's models on this computer; `reload` asks again if the list is still empty (Kiro fills it once a session opened). */
function useModels(agentId: string, harness: string) {
  const [items, setItems] = useState<ModelInfo[]>([]);
  const ready = agentReady(store.agents.value[agentId]);
  const at = useRef("");
  at.current = `${agentId}\u0000${harness}`;
  const load = () => {
    if (!harness || !ready) return;
    const k = at.current;
    void getNet().listModels(agentId, harness).then((m) => { if (at.current === k) setItems(m); }, () => {});
  };
  useEffect(() => { setItems([]); load(); }, [agentId, harness, ready]);
  return { items, reload: () => { if (!items.length) load(); } };
}

/** "默认" (value "") and the harness's models; an unlisted current value stays selectable. */
export function ModelSelect(props: { agentId: string; harness: string; value: string; onChange: (v: string) => void; disabled?: boolean; label?: string }) {
  const { items, reload } = useModels(props.agentId, props.harness);
  return (
    <select aria-label={props.label ?? "模型"} value={props.value} disabled={props.disabled} onFocus={reload} onPointerDown={reload}
      onChange={(e) => props.onChange(e.currentTarget.value)}>
      <option value="">默认</option>
      {props.value && !items.some((m) => m.id === props.value) && <option value={props.value}>{props.value}</option>}
      {items.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
    </select>
  );
}

/** Turning yolo on asks first; red while yolo. */
export function LevelSelect(props: { value: ApprovalLevel; onChange: (v: ApprovalLevel) => void; disabled?: boolean; label?: string }) {
  return (
    <select aria-label={props.label ?? "审批档位"} class={props.value === "yolo" ? "yolo" : ""} value={props.value} disabled={props.disabled}
      onChange={(e) => {
        const v = pickLevel(props.value, e.currentTarget.value as ApprovalLevel, (m) => confirm(m));
        e.currentTarget.value = v; // a declined yolo: nothing re-renders, so put the select back by hand
        if (v !== props.value) props.onChange(v);
      }}>
      {APPROVAL_LEVELS.map((l) => <option key={l} value={l}>{LEVEL_NAME[l]}</option>)}
    </select>
  );
}

/** Model and approval level of a running session; a change applies from the next turn. */
export function SessionControls(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  void store.sessionsListKey.value; // re-render on listed fields only, not every streamed event
  const s = store.sessions.peek()[sessionKey(agentId, sid)];
  // the change in flight is shown until it lands in the store; on failure the stored value comes back
  const [sending, setSending] = useState<{ model?: string; approval?: ApprovalLevel } | null>(null);
  const [handoff,setHandoff] = useState(false);
  const [tasks, showTasks] = useState(false);
  if (!s) return null;
  const off = !!sending || !agentReady(store.agents.value[agentId]);
  const update = async (p: { model?: string; approval?: ApprovalLevel }) => {
    setSending(p);
    try { await run(() => getNet().updateSession(agentId, sid, p)); } finally { setSending(null); }
  };
  return (
    <div class="ctl">
      <ModelSelect agentId={agentId} harness={s.harness} value={sending?.model ?? s.model ?? ""} disabled={off} onChange={(model) => void update({ model })} />
      <LevelSelect value={sending?.approval ?? s.approval ?? "normal"} disabled={off} onChange={(approval) => void update({ approval })} />
      {store.agents.value[agentId]?.handoff && <button class="ghost" disabled={off} onClick={()=>setHandoff(true)}>交接</button>}
      {store.agents.value[agentId]?.automations && <button class="ghost" disabled={off} title="自动化任务" onClick={() => showTasks(true)}>自动化</button>}
      {tasks && <AutomationsDialog agentId={agentId} sid={sid} onClose={() => showTasks(false)} />}
      {handoff && <Handoff session={s} onClose={()=>setHandoff(false)} />}
    </div>
  );
}
