import { useState } from "preact/hooks";
import type { ApprovalLevel } from "@harelay/protocol";
import { getNet, store } from "../../../app";
import { path } from "../../../router";
import type { AgentView } from "../../../lib/store";
import { dialog, openSession } from "../state";
import { EffortSelect, LevelSelect, ModelSelect } from "../../chat/SessionControls";
import { Dialog, useAction } from "./Dialog";

/** Target is a project ("p:<id>") or a bot's home directory ("b:<id>"). */
export function NewSession(props: { a: AgentView; target?: string; onClose: () => void }) {
  const { a, onClose } = props;
  const filter = store.projectFilter.value;
  const known = (t?: string) => !!t && (t.startsWith("p:") ? a.projects.some((p) => `p:${p.id}` === t) : a.bots.some((b) => `b:${b.id}` === t));
  const first = known(props.target) ? props.target!
    : filter && a.projects.some((p) => p.id === filter) ? `p:${filter}`
    : a.projects[0] ? `p:${a.projects[0].id}` : a.bots[0] ? `b:${a.bots[0].id}` : "";
  const [target, setTarget] = useState(first);
  const [harnessPick, setHarness] = useState("");
  const [asBot, setAsBot] = useState("");
  const [modelPick, setModel] = useState<string | null>(null); // null: the bot's default
  const [effortPick, setEffort] = useState<string | null>(null);
  const [levelPick, setLevel] = useState<ApprovalLevel | null>(null);
  const { go, busy, err } = useAction();

  const [kind, id] = [target.slice(0, 1), target.slice(2)];
  const targetBot = kind === "b" ? a.bots.find((b) => b.id === id) : undefined;
  const harness = harnessPick || (targetBot && a.harnesses.includes(targetBot.harness) ? targetBot.harness : a.harnesses[0] ?? "");
  const none = !a.projects.length && !a.bots.length;
  const defBot = targetBot ?? a.bots.find((b) => b.id === asBot);
  // the bot's model belongs to its harness
  const model = modelPick ?? (defBot?.harness === harness ? defBot.model ?? "" : "");
  const effort = effortPick ?? (defBot?.harness === harness && model === (defBot.model ?? "") ? defBot.effort ?? "" : "");
  const approval = levelPick ?? defBot?.approval ?? "normal";

  const start = async () => {
    if (!target || !harness) return;
    const o = { ...(kind === "p" ? { projectId: id, botId: asBot || undefined } : { botId: id }), model, effort, approval };
    await go(async () => {
      const sid = await getNet().startSession(a.id, harness, undefined, o);
      openSession(a.id, sid, true);
      onClose();
    });
  };

  return (
    <Dialog title={path.value === "/all" ? `新建会话 · ${a.name}` : "新建会话"} onClose={onClose} onSubmit={start} footer={<>
      <button type="button" class="dk-btn ghost" onClick={onClose}>取消</button>
      <button class="dk-btn" disabled={busy || !target || !harness || !a.reachable}>{busy ? "启动中…" : "开始"}</button>
    </>}>
      {none ? (
        <div class="dk-field">
          <span>先添加一个项目或 Bot，会话会在它的目录里运行。</span>
          <div class="dk-inline">
            <button type="button" class="dk-btn ghost" onClick={() => { dialog.value = { kind: "project", agentId: a.id }; }}>添加项目</button>
            <button type="button" class="dk-btn ghost" onClick={() => { dialog.value = { kind: "bot", agentId: a.id }; }}>新建 Bot</button>
          </div>
        </div>
      ) : (
        <>
          <label class="dk-field"><span>在哪里</span>
            <select value={target} onChange={(e) => { setTarget(e.currentTarget.value); setHarness(""); setAsBot(""); setModel(null); setEffort(null); setLevel(null); }}>
              {a.projects.length > 0 && <optgroup label="项目">{a.projects.map((p) => <option key={p.id} value={`p:${p.id}`}>项目 · {p.name}</option>)}</optgroup>}
              {a.bots.length > 0 && <optgroup label="Bot 家目录">{a.bots.map((b) => <option key={b.id} value={`b:${b.id}`}>Bot · {b.name}</option>)}</optgroup>}
            </select>
          </label>
          <label class="dk-field"><span>harness</span>
            <select value={harness} onChange={(e) => { setHarness(e.currentTarget.value); setModel(null); setEffort(null); }} disabled={!a.harnesses.length}>
              {a.harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
            </select>
          </label>
          {!a.harnesses.length && <div class="dk-err">工作机上没有可用的 harness。</div>}
          {kind === "p" && a.bots.length > 0 && (
            <label class="dk-field"><span>以 Bot 身份参与</span>
              <select value={asBot} onChange={(e) => { setAsBot(e.currentTarget.value); setModel(null); setEffort(null); setLevel(null); }}>
                <option value="">无</option>
                {a.bots.map((b) => <option key={b.id} value={b.id}>{b.avatar} {b.name}</option>)}
              </select>
            </label>
          )}
          <label class="dk-field"><span>模型</span>
            <ModelSelect agentId={a.id} harness={harness} value={model} onChange={(m) => { setModel(m); setEffort(""); }} />
          </label>
          <div class="dk-inline">
            <EffortSelect agentId={a.id} harness={harness} model={model} value={effort} onChange={setEffort} fieldClass="dk-field grow" />
            <label class="dk-field grow"><span>审批</span>
              <LevelSelect value={approval} onChange={setLevel} />
            </label>
          </div>
        </>
      )}
      {!a.reachable && <div class="dk-err">工作机现在不在线。</div>}
      {err && <div class="dk-err" role="alert">{err}</div>}
    </Dialog>
  );
}
