import type { Transfer, TransferDraft, TransferReceipt } from "@harelay/protocol";
import { useEffect, useState } from "preact/hooks";
import { getNet, store } from "../../app";
import { RequestError } from "../../lib/net";
import { agentReady, type SessionView } from "../../lib/store";
import { deliverTransfer, projectChoiceKey, retryTransfer, transferChanged, transferLabels } from "../../lib/transfers";
import { Dialog, useAction } from "../desktop/dialogs/Dialog";

export function TransferDialog({
  session,
  preset,
  onClose,
}: {
  session: SessionView;
  preset?: TransferDraft;
  onClose: () => void;
}) {
  const agents = store.agents.value;
  const source = agents[session.agentId];
  const others = Object.values(agents).filter((a) => a.id !== source.id);
  const [chosenTarget, setTarget] = useState("");
  const matching = others.filter((a) => a.id === preset?.target || a.name === preset?.target);
  const targetId =
    chosenTarget ||
    (preset ? (matching.length === 1 ? matching[0].id : "") : others.find(agentReady)?.id || others[0]?.id || "");
  const target = agents[targetId];
  const [id] = useState(() => preset?.id || crypto.randomUUID());
  const [title, setTitle] = useState(preset?.title || "");
  const [text, setText] = useState(preset?.text || "");
  const [commit, setCommit] = useState(preset?.commit);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(!preset);
  const [chosenProject, setProject] = useState("");
  const [existing, setExisting] = useState("");
  const [chosenHarness, setHarness] = useState("");
  const [saved, setSaved] = useState<Transfer>();
  const [failedReceipt, setFailedReceipt] = useState<TransferReceipt>();
  const { busy, err, setErr, go } = useAction();
  const ownerProject = source.projects.find((p) => p.id === session.projectId || p.path === session.cwd);
  const key = projectChoiceKey(source.id, ownerProject?.id || session.cwd, targetId);
  const projects = target?.projects || [];
  const project =
    projects.find((p) => p.id === chosenProject) ||
    (preset
      ? projects.find((p) => p.name === preset.project)
      : projects.find((p) => p.id === localStorage.getItem(key)) ||
        projects.find((p) => p.name === ownerProject?.name) ||
        projects[0]);
  const sessions = (target?.live || []).filter(
    (s) =>
      !s.automation && s.state !== "dead" && (s.projectId === project?.id || (!s.projectId && s.cwd === project?.path)),
  );
  const dest = sessions.find((s) => s.sid === existing);
  const harnesses = target?.harnesses || [];
  const harness =
    dest?.harness ||
    (harnesses.includes(chosenHarness)
      ? chosenHarness
      : harnesses.includes(session.harness)
        ? session.harness
        : harnesses[0]);
  const canSend =
    source.transfers &&
    target?.transfers &&
    agentReady(target) &&
    project &&
    harness &&
    title.trim() &&
    text.trim() &&
    !loading;
  useEffect(() => {
    if (preset) return;
    let live = true;
    void getNet()
      .request(source.id, { t: "handoff_preview", sid: session.sid })
      .then((r) => {
        if (!live || r.t !== "handoff_text") return;
        setText(r.text);
        setCommit(r.commit);
        setDirty(!!r.dirty);
      })
      .catch((e) => {
        if (live) setErr(String(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [source.id, session.sid]);
  const send = () => {
    if (!canSend || busy) return;
    void go(async () => {
      const transfer: Transfer = saved || {
        id,
        sourceAgent: source.id,
        sourceSid: session.sid,
        targetAgent: targetId,
        project: project!.id,
        existingSid: dest?.sid,
        harness: harness!,
        title: title.trim(),
        text: text.trim(),
        commit,
      };
      // Persist the original destination before delivery so a lost response can be reconciled after reload.
      setSaved(transfer);
      const r = await getNet().request(source.id, { t: "transfer_save", transfer });
      if (r.t !== "transfer_receipt") throw Error("来源工作机尚未保存转交卡");
      transferChanged.value++;
      try {
        localStorage.setItem(key, transfer.project);
      } catch {
        /* Remembering a project is optional. */
      }
      if (r.receipt.state === "pending") {
        try {
          await deliverTransfer(getNet(), transfer);
        } catch (e) {
          setFailedReceipt({ state: "pending", result: e instanceof Error ? e.message : String(e) });
          return;
        }
      }
      onClose();
    });
  };
  if (saved && failedReceipt) return <RetryTransfer transfer={saved} receipt={failedReceipt} onClose={onClose} />;
  return (
    <Dialog
      title="转交到其他工作机"
      wide
      dismissOnBackdrop={false}
      onClose={() => {
        if (!busy) onClose();
      }}
      onSubmit={send}
      footer={
        <>
          <button type="button" class="dk-btn ghost" disabled={busy} onClick={onClose}>
            关闭
          </button>
          <button class="dk-btn" disabled={!canSend || busy}>
            {busy ? "等待接收…" : saved ? "重试转交" : "转交任务"}
          </button>
        </>
      }
    >
      <fieldset class="transfer-fields" disabled={busy || !!saved}>
        <label class="dk-field">
          <span>目标工作机</span>
          <select
            value={targetId}
            onChange={(e) => {
              setTarget(e.currentTarget.value);
              setProject("");
              setExisting("");
              setHarness("");
            }}
          >
            {!targetId && <option value="">选择目标工作机</option>}
            {others.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {!agentReady(a) ? "（离线）" : ""}
              </option>
            ))}
          </select>
        </label>
        <label class="dk-field">
          <span>目标项目</span>
          <select
            value={project?.id || ""}
            onChange={(e) => {
              setProject(e.currentTarget.value);
              setExisting("");
            }}
          >
            {!project && <option value="">选择目标项目</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.path}
              </option>
            ))}
          </select>
        </label>
        <label class="dk-field">
          <span>接手会话</span>
          <select value={dest?.sid || ""} onChange={(e) => setExisting(e.currentTarget.value)}>
            <option value="">新建会话</option>
            {sessions.map((s) => (
              <option key={s.sid} value={s.sid}>
                {s.title} · {s.harness}
              </option>
            ))}
          </select>
        </label>
        <label class="dk-field">
          <span>Harness</span>
          <select disabled={!!dest} value={harness || ""} onChange={(e) => setHarness(e.currentTarget.value)}>
            {Array.from(new Set([...harnesses, ...(dest ? [dest.harness] : [])])).map((h) => (
              <option key={h}>{h}</option>
            ))}
          </select>
        </label>
        <label class="dk-field">
          <span>任务名称</span>
          <input required maxLength={80} value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
        </label>
        <label class="dk-field">
          <span>任务要求与验收标准</span>
          <textarea
            required
            rows={8}
            maxLength={48000}
            value={text}
            disabled={loading}
            onInput={(e) => setText(e.currentTarget.value)}
          />
        </label>
      </fieldset>
      {loading && <p role="status">正在读取交接摘要…</p>}
      {commit && (
        <p class="sub wrap">
          Git commit <code>{commit}</code>
        </p>
      )}
      {dirty && <p role="status">来源工作区有未提交改动。转交使用已提交版本。</p>}
      {!others.length ? (
        <p>请先配对第二台工作机。</p>
      ) : !source.transfers || (agentReady(target) && !target?.transfers) ? (
        <p>请更新并重启参与转交的工作机 agent。</p>
      ) : !agentReady(target) ? (
        <p>等待目标工作机上线。</p>
      ) : (
        !projects.length && <p>请先在目标工作机添加项目。</p>
      )}
      {err && (
        <div class="dk-err" role="alert">
          {err}
        </div>
      )}
    </Dialog>
  );
}

function RetryTransfer({
  transfer: initial,
  receipt: initialReceipt,
  onClose,
}: {
  transfer: Transfer;
  receipt?: TransferReceipt;
  onClose: () => void;
}) {
  const [{transfer, receipt}, setSaved] = useState<{transfer: Transfer; receipt?: TransferReceipt}>({ transfer: initial, receipt: initialReceipt });
  const target = store.agents.value[transfer.targetAgent];
  const project = target?.projects.find((p) => p.id === transfer.project);
  const destSid = receipt?.sid || transfer.existingSid;
  const dest = target?.live.find((s) => s.sid === destSid);
  const { busy, err, go } = useAction();
  const accepted = !!receipt && receipt.state !== "pending";
  const send = (newSession = false) => {
    if (accepted || busy || !agentReady(target)) return;
    void go(async () => {
      await retryTransfer(getNet(), transfer.sourceAgent, transfer.id, newSession, setSaved);
      onClose();
    });
  };
  return (
    <Dialog
      title="已保存的转交任务"
      onClose={() => {
        if (!busy) onClose();
      }}
      onSubmit={send}
      footer={
        <>
          <button type="button" class="dk-btn ghost" disabled={busy} onClick={onClose}>
            关闭
          </button>
          {!accepted && (
            <button class="dk-btn" disabled={busy || !agentReady(target)}>
              {busy ? "等待接收…" : "重试转交"}
            </button>
          )}
        </>
      }
    >
      <strong>{transfer.title}</strong>
      {receipt && <p role="status">{transferLabels[receipt.state]}</p>}
      <p class="sub wrap">
        {target?.name || transfer.targetAgent} · {project?.name || transfer.project} · {transfer.harness} ·{" "}
        {dest?.title || destSid || "新建会话"}
      </p>
      {transfer.commit && (
        <p class="sub wrap">
          Git commit <code>{transfer.commit}</code>
        </p>
      )}
      <details>
        <summary>任务要求与验收标准</summary>
        <p class="transfer-result">{transfer.text}</p>
      </details>
      {receipt?.result && !err && <p role={accepted ? "status" : "alert"} class="transfer-result">{receipt.result}</p>}
      {!accepted && transfer.existingSid && transfer.commit && store.agents.value[transfer.sourceAgent]?.transferNewSession && (
        <button type="button" class="dk-btn ghost" disabled={busy || !agentReady(target)} onClick={() => send(true)}>
          在独立新会话接手
        </button>
      )}
      {err && (
        <p role="alert" class="dk-err">
          {err}
        </p>
      )}
    </Dialog>
  );
}

export function PreparedTransfer({ session, id, onClose }: { session: SessionView; id: string; onClose: () => void }) {
  const agent = store.agents.value[session.agentId];
  const online = agentReady(agent);
  const [draft, setDraft] = useState<TransferDraft>();
  const [submitted, setSubmitted] = useState<{ transfer: Transfer; receipt?: TransferReceipt }>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!online || !agent.transfers) return;
    let active = true;
    const load = async () => {
      const net = getNet();
      try {
        const r = await net.request(agent.id, { t: "transfer_draft", id });
        if (r.t !== "transfer_details" || r.transfer.sourceAgent !== agent.id || r.transfer.sourceSid !== session.sid)
          throw Error("已保存的转交与来源会话不匹配");
        if (active) setSubmitted(r);
        return;
      } catch (e) {
        if (!(e instanceof RequestError) || e.code !== "not_found") throw e;
      }
      const r = await net.request(agent.id, { t: "transfer_template", sid: session.sid, id });
      if (r.t !== "transfer_template_details") throw Error("无法读取转交草稿");
      if (active) setDraft(r.draft);
    };
    void load().catch((e) => {
      if (active) setError(String(e));
    });
    return () => {
      active = false;
    };
  }, [online, agent.transfers, agent.id, session.sid, id]);
  if (submitted) return <RetryTransfer transfer={submitted.transfer} receipt={submitted.receipt} onClose={onClose} />;
  if (draft) return <TransferDialog session={session} preset={draft} onClose={onClose} />;
  return (
    <Dialog
      title="转交任务草稿"
      onClose={onClose}
      footer={
        <button type="button" class="dk-btn ghost" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div role="status">
        {error || (!online ? "等待来源工作机上线…" : agent.transfers ? "正在读取草稿…" : "请更新并重启来源工作机。")}
      </div>
    </Dialog>
  );
}
