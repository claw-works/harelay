import { createPortal } from "preact/compat";
import { Review } from "./Review";
import { Icon } from "../desktop/icons";
import { SessionOutputsDialog, sessionOutputs } from "../FileLibrary";
import { openProjectFiles } from "../../router";
import { preparedTransfer, transferHistorySession } from "../../lib/transfers";
import { PreparedTransfer, TransferDialog } from "./Transfer";
import { Handoff } from "./Handoff";
import { useEffect, useRef, useState } from "preact/hooks";
import { selectedModel, APPROVAL_LEVELS, type ApprovalLevel, type ModelInfo } from "@harelay/protocol";
import { getNet, run, store } from "../../app";
import { LEVEL_NAME, pickLevel } from "../../lib/approval";
import { agentReady, sessionKey } from "../../lib/store";

/** Reload an empty catalog when the picker opens again. */
function useModels(agentId: string, harness: string, sid?: string, activeModel?: string) {
  const [items, setItems] = useState<ModelInfo[]>([]);
  const ready = agentReady(store.agents.value[agentId]);
  const at = useRef("");
  const route = harness === "dsh" && sid ? activeModel ?? "" : "";
  at.current = `${agentId}\u0000${harness}\u0000${sid ?? ""}\u0000${route}`;
  const load = () => {
    if (!harness || !ready) return;
    const k = at.current;
    void getNet().listModels(agentId, harness, sid, route).then((m) => { if (at.current === k) setItems(m); }, () => {});
  };
  useEffect(() => { setItems([]); load(); }, [agentId, harness, ready, sid, route]);
  return { items, reload: () => { if (!items.length) load(); } };
}

/** "默认" (value "") and the harness's models; an unlisted current value stays selectable. */
export function ModelSelect(props: { agentId: string; harness: string; sid?: string; value: string; onChange: (v: string) => void; disabled?: boolean; label?: string }) {
  const { items, reload } = useModels(props.agentId, props.harness, props.sid);
  return (
    <select aria-label={props.label ?? "模型"} value={props.value} disabled={props.disabled} onFocus={reload} onPointerDown={reload}
      onChange={(e) => props.onChange(e.currentTarget.value)}>
      <option value="">默认</option>
      {props.value && !items.some((m) => m.id === props.value) && <option value={props.value}>{props.value}</option>}
      {items.filter((m) => m.id !== "default").map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
    </select>
  );
}

export function EffortSelect(props: {
  agentId: string; harness: string; sid?: string; model: string; value: string;
  onChange: (v: string) => void; disabled?: boolean; fieldClass?: string;
}) {
  const { items } = useModels(props.agentId, props.harness, props.sid, props.model);
  const levels = selectedModel(items, props.model)?.efforts;
  if (!levels?.length && !props.value) return null;
  return <label class={props.fieldClass}><span>思考强度</span>
    <select aria-label="思考强度" value={props.value} disabled={props.disabled}
      onChange={(e) => props.onChange(e.currentTarget.value)}>
      <option value="">默认</option>
      {props.value && !levels?.includes(props.value) && <option disabled value={props.value}>{props.value}</option>}
      {levels?.map((level) => <option key={level} value={level}>{level}</option>)}
    </select>
  </label>;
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
export function SessionControls(props: { agentId: string; sid: string; mobile?: boolean }) {
  const { agentId, sid } = props;
  void store.sessionsListKey.value; // re-render on listed fields only, not every streamed event
  const s = store.sessions.peek()[sessionKey(agentId, sid)];
  // the change in flight is shown until it lands in the store; on failure the stored value comes back
  const [sending, setSending] = useState<{ model?: string; effort?: string; approval?: ApprovalLevel } | null>(null);
  const prepared = preparedTransfer.value;
  const preset = prepared?.agentId === agentId && prepared.sid === sid ? prepared.id : undefined;
  const [transfer,setTransfer] = useState(false);
  const [handoff,setHandoff] = useState(false);
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState(false);
  const key = sessionKey(agentId, sid);
  const showOutputs = sessionOutputs.value === key;
  useEffect(() => () => {
    if (sessionOutputs.peek() === key) sessionOutputs.value = null;
  }, [key]);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { if (!anchor.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (!s) return null;
  const a = store.agents.value[agentId];
  const project = s.projectId ?? a?.projects.find(p => p.path === s.cwd)?.id;
  const root = project ? { project } : s.botId ? { bot: s.botId } : undefined;
  const modelSession = ["kiro", "copilot", "opencode", "qwen", "dsh"].includes(s.harness) ? sid : undefined;
  const off = !!sending || !agentReady(store.agents.value[agentId]);
  const update = async (p: { model?: string; effort?: string; approval?: ApprovalLevel }) => {
    setSending(p);
    try { await run(() => getNet().updateSession(agentId, sid, p)); } finally { setSending(null); }
  };
  return (
    <div class="session-actions" ref={anchor}>
      <button class="dk-icon" ref={trigger} aria-label="会话操作" title="会话操作" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="sliders" size={19} /></button>
      {open && <div class="session-actions-panel" role="group" aria-label="会话操作">
        {s.readOnly ? <span class="sub">模型、思考强度和审批模式由原终端管理。</span> : <>
        <label>模型
          <ModelSelect agentId={agentId} harness={s.harness} sid={modelSession} value={sending?.model ?? s.model ?? ""} disabled={off} onChange={(model) => void update({ model })} />
        </label>
        <EffortSelect agentId={agentId} harness={s.harness} sid={modelSession} model={s.model ?? ""}
          value={sending?.effort ?? s.effort ?? ""} disabled={off} onChange={(effort) => void update({ effort })} />
        <label>审批模式
          <LevelSelect value={sending?.approval ?? s.approval ?? "normal"} disabled={off} onChange={(approval) => void update({ approval })} />
        </label>
        </>}
        {props.mobile && project && <button class="ghost" onClick={() => { setOpen(false); openProjectFiles(agentId, { project }); }}>项目文件</button>}
        {s.botId && <button class="ghost" onClick={() => { setOpen(false); openProjectFiles(agentId, { bot: s.botId! }); }}>Bot 文件</button>}
        {!!a?.libraryLimit && <button class="ghost" disabled={off} onClick={() => { setOpen(false); sessionOutputs.value = key; }}>会话产出</button>}
        {root && <button class="ghost" disabled={off} onClick={() => { setOpen(false); setReview(true); }}>改动</button>}
        {a?.handoff && <button class="ghost" disabled={off} onClick={() => { setOpen(false); setTransfer(true); }}>跨工作机转交</button>}
        {a?.transfers && <button class="ghost" disabled={off} onClick={() => { setOpen(false); transferHistorySession.value = sessionKey(agentId, sid); }}>转交记录</button>}
        {a?.handoff && <button class="ghost" disabled={off} onClick={() => { setOpen(false); setHandoff(true); }}>交接</button>}
      </div>}
      {review && root && createPortal(<Review session={s} root={root} onClose={() => setReview(false)} />, document.body)}
      {showOutputs && createPortal(<SessionOutputsDialog key={key} agentId={agentId} sid={sid} onClose={() => { sessionOutputs.value = null; }} />, document.body)}
      {preset && createPortal(<PreparedTransfer session={s} id={preset} onClose={() => { preparedTransfer.value = null; }} />, document.body)}
      {transfer && !preset && createPortal(<TransferDialog session={s} onClose={() => setTransfer(false)} />, document.body)}
      {handoff && createPortal(<Handoff session={s} onClose={() => setHandoff(false)} />, document.body)}
    </div>
  );
}
