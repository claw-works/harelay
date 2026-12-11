import { useEffect, useState } from "preact/hooks";
import { getNet, store } from "../../app";
import { openSession } from "../desktop/state";
import { Dialog, useAction } from "../desktop/dialogs/Dialog";
import type { SessionView } from "../../lib/store";

export function Handoff({ session: s, onClose }: { session: SessionView; onClose: () => void }) {
  const choices = store.agents.value[s.agentId].harnesses.filter((h) => h !== s.harness);
  const [harness, choose] = useState(choices[0] ?? "");
  const [text, edit] = useState("");
  const [loading, setLoading] = useState(true);
  const [id] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
  );
  const { go, busy, err, setErr } = useAction();
  useEffect(() => {
    let active = true;
    getNet()
      .request(s.agentId, { t: "handoff_preview", sid: s.sid })
      .then((r) => {
        if (r.t !== "handoff_text") throw Error("工作机返回的交接预览无效");
        if (active) edit(r.text);
      })
      .catch((e) => {
        if (active) setErr(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [s.agentId, s.sid]);
  const submit = () =>
    go(async () => {
      const r = await getNet().request(s.agentId, { t: "handoff_start", sid: s.sid, id, harness, text }, 100_000);
      if (r.t !== "session_started") throw Error("未收到新会话");
      store.ensureSession(s.agentId, { sid: r.sid, cwd: r.cwd, harness, projectId: s.projectId, botId: s.botId });
      onClose();
      openSession(s.agentId, r.sid, true);
    });
  return (
    <Dialog
      title="交给其他 Agent"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={false}
      onSubmit={() => {
        if (harness && text.trim() && !busy) void submit();
      }}
      footer={
        <>
          <button type="button" class="ghost" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button disabled={loading || busy || !text.trim() || !harness}>
            {busy ? "正在交接…" : "创建会话并发送"}
          </button>
        </>
      }
    >
      <label>
        接手的 Agent
        <select value={harness} disabled={busy} onChange={(e) => choose(e.currentTarget.value)}>
          {choices.map((h) => (
            <option key={h}>{h}</option>
          ))}
        </select>
      </label>
      {!choices.length && <p>这台工作机没有其他可用的 Agent。</p>}
      <label>
        交接内容
        <textarea
          rows={13}
          maxLength={48000}
          disabled={busy || loading}
          value={text}
          onInput={(e) => edit(e.currentTarget.value)}
        />
      </label>
      {loading && <p>正在读取会话和工作区改动…</p>}
      {err && <p role="alert">{err}</p>}
    </Dialog>
  );
}
