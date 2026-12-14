import type { ApprovalLevel, Bot } from "@harelay/protocol";
import { useState } from "preact/hooks";
import { getNet } from "../../../app";
import { path } from "../../../router";
import type { AgentView } from "../../../lib/store";
import { EffortSelect, LevelSelect, ModelSelect } from "../../chat/SessionControls";
import { PALETTE } from "../state";
import { BOT_DELETE } from "../SideList";
import { Dialog, Swatches, useAction } from "./Dialog";

const EMOJI = ["🤖", "🦊", "🐱", "🐼", "🐸", "🦉", "🐙", "🦄", "🐳", "🐝", "🦁", "🐧", "👾", "🧠", "🛠️", "📚", "🎨", "🎧", "🧪", "🚀", "🌱", "🔥", "⚡", "🍀"];
const MAX_INSTRUCTIONS = 8000;
const len = (s: string) => [...s].length; // the agent counts code points

/** Creates a bot, or edits (and deletes) `bot`. */
export function BotEditor(props: { a: AgentView; bot?: Bot; onClose: () => void }) {
  const { a, bot, onClose } = props;
  const net = getNet();
  const [name, setName] = useState(bot?.name ?? "");
  const [avatar, setAvatar] = useState(bot?.avatar ?? EMOJI[0]);
  const [color, setColor] = useState(bot?.color ?? PALETTE[0]);
  const [harness, setHarness] = useState(bot?.harness ?? a.harnesses[0] ?? "");
  const [effort, setEffort] = useState(bot?.effort ?? "");
  const [model, setModel] = useState(bot?.model ?? "");
  const [approval, setApproval] = useState<ApprovalLevel>(bot?.approval ?? "normal");
  const [instructions, setInstructions] = useState(bot?.instructions ?? "");
  const [confirming, setConfirming] = useState(false);
  const { go, busy, err } = useAction();
  const harnesses = bot && !a.harnesses.includes(bot.harness) ? [...a.harnesses, bot.harness] : a.harnesses;
  const ok = name.trim().length > 0 && len(name.trim()) <= 40 && !!harness && len(instructions) <= MAX_INSTRUCTIONS;

  const save = async () => {
    if (!ok) return;
    const f = { name: name.trim(), avatar, color, harness, instructions, model, effort, approval };
    if (await go(() => (bot ? net.updateBot(a.id, bot.id, f) : net.addBot(a.id, f)))) onClose();
  };
  const remove = async () => { if (bot && (await go(() => net.removeBot(a.id, bot.id)))) onClose(); };

  const title = bot ? "编辑 Bot" : "新建 Bot";
  return (
    <Dialog title={path.value === "/all" ? `${title} · ${a.name}` : title} wide dismissOnBackdrop={false} onClose={onClose} onSubmit={save} footer={confirming ? <>
      <span class="dk-err grow">{BOT_DELETE(bot!.name)}</span>
      <button type="button" class="dk-btn ghost" onClick={() => setConfirming(false)}>取消</button>
      <button type="button" class="dk-btn danger solid" disabled={busy} onClick={remove}>{busy ? "删除中…" : "确认删除"}</button>
    </> : <>
      {bot && <button type="button" class="dk-btn danger" onClick={() => setConfirming(true)}>删除 Bot</button>}
      <span class="grow" />
      <button type="button" class="dk-btn ghost" onClick={onClose}>取消</button>
      <button class="dk-btn" disabled={!ok || busy}>{busy ? "保存中…" : bot ? "保存" : "创建"}</button>
    </>}>
      <div class="dk-inline">
        <span class="dk-av lg" style={{ background: color }} aria-hidden="true">{avatar}</span>
        <label class="dk-field grow"><span>名称</span>
          <input value={name} maxLength={40} placeholder="例如：文档助手" onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        <label class="dk-field"><span>默认 harness</span>
          <select value={harness} onChange={(e) => { setHarness(e.currentTarget.value); setModel(""); setEffort(""); }}>
            {harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
        </label>
      </div>
      <label class="dk-field"><span>默认模型</span>
        <ModelSelect agentId={a.id} harness={harness} value={model} onChange={(m) => { setModel(m); setEffort(""); }} label="默认模型" />
      </label>
      <div class="dk-inline">
        <EffortSelect agentId={a.id} harness={harness} model={model} value={effort} onChange={setEffort} fieldClass="dk-field grow" />
        <label class="dk-field grow"><span>默认审批</span>
          <LevelSelect value={approval} onChange={setApproval} label="默认审批" />
        </label>
      </div>
      <div class="dk-field"><span>头像</span>
        <div class="dk-emoji" role="radiogroup" aria-label="头像">
          {EMOJI.map((e) => <button type="button" key={e} role="radio" aria-checked={avatar === e} aria-label={e} onClick={() => setAvatar(e)}>{e}</button>)}
        </div>
      </div>
      <div class="dk-field"><span>底色</span><Swatches value={color} onChange={setColor} label="底色" /></div>
      <label class="dk-field">
        <span>人设指令<span class={len(instructions) > MAX_INSTRUCTIONS ? "dk-err" : ""}>{len(instructions)}/{MAX_INSTRUCTIONS}</span></span>
        <textarea rows={6} value={instructions} placeholder="这个 Bot 是谁、怎么说话、要遵守什么" onInput={(e) => setInstructions(e.currentTarget.value)} />
      </label>
      {err && <div class="dk-err" role="alert">{err}</div>}
    </Dialog>
  );
}
