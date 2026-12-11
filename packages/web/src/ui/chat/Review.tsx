import { useEffect, useState } from "preact/hooks";
import type { GitEntry, WsRoot } from "@harelay/protocol";
import { getNet, store } from "../../app";
import { reviewComment, reviewLines, type ReviewLine } from "../../lib/review";
import type { SessionView } from "../../lib/store";
import { Dialog, useAction } from "../desktop/dialogs/Dialog";

export function Review({
  session: s,
  root,
  onClose,
}: {
  session: SessionView;
  root: WsRoot;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<GitEntry[]>([]);
  const [path, choose] = useState("");
  const [lines, setLines] = useState<ReviewLine[]>([]);
  const [at, select] = useState(-1),
    [note, edit] = useState("");
  const [loading, load] = useState(true),
    [capped, cap] = useState(false);
  const { busy, go, err, setErr } = useAction();
  const [id] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
  );
  useEffect(() => {
    let active = true;
    load(true);
    setErr("");
    cap(false);
    select(-1);
    setLines([]);
    const fetch = path
      ? getNet()
          .gitDiff(s.agentId, root, path)
          .then((r) => {
            if (active) {
              setLines(r.diff ? reviewLines(r.diff) : []);
              cap(r.truncated);
            }
          })
      : getNet()
          .gitStatus(s.agentId, root)
          .then((r) => {
            if (active) {
              setFiles(r.entries);
              cap(r.truncated);
            }
          });
    fetch
      .catch((e) => {
        if (active) setErr(e.message);
      })
      .finally(() => {
        if (active) load(false);
      });
    return () => {
      active = false;
    };
  }, [path, s.agentId, s.sid]);
  const submit = () =>
    go(async () => {
      const text = reviewComment(path, lines, at, note);
      const net = getNet();
      if (store.agents.peek()[s.agentId]?.workerQueue) await net.enqueue(s.agentId, s.sid, id, text, []);
      else await net.send(s.agentId, s.sid, text);
      onClose();
    });
  const ready = !busy && !loading && !!lines[at]?.number && !!note.trim();
  return (
    <Dialog
      title="工作区改动"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={false}
      onSubmit={() => {
        if (ready) void submit();
      }}
      footer={
        <>
          <button type="button" class="ghost" disabled={busy} onClick={onClose}>
            关闭
          </button>
          {path && <button disabled={!ready}>{busy ? "发送中…" : "发到当前会话"}</button>}
        </>
      }
    >
      {loading && <p>正在读取改动…</p>}
      {err && <p role="alert">{err}</p>}
      {!path &&
        !loading &&
        !err &&
        (files.length ? (
          files.map((f) => (
            <button type="button" class="work-result" key={f.path} onClick={() => choose(f.path)}>
              {f.status}　{f.path}
            </button>
          ))
        ) : (
          <p>工作区没有改动。</p>
        ))}
      {path && (
        <>
          <button type="button" class="ghost" disabled={busy} onClick={() => choose("")}>
            ‹ 文件列表
          </button>
          <p class="mono wrap">{path}</p>
          <div class="review-diff">
            {lines.map((l, i) =>
              l.number === undefined ? (
                <pre>{l.text}</pre>
              ) : (
                <button
                  type="button"
                  key={i}
                  disabled={busy}
                  class={l.text[0] === "+" ? "added" : l.text[0] === "-" ? "removed" : ""}
                  aria-pressed={at === i}
                  onClick={() => select(i)}
                >
                  <small>{l.number}</small>
                  <code>{l.text}</code>
                </button>
              ),
            )}
          </div>
          {!loading && !lines.length && !err && <p>没有可评论的文本行。</p>}
          {at >= 0 && (
            <label>
              {lines[at].side}第 {lines[at].number} 行 · 评论
              <textarea
                rows={3}
                maxLength={6000}
                disabled={busy}
                value={note}
                onInput={(e) => edit(e.currentTarget.value)}
              />
            </label>
          )}
        </>
      )}
      {capped && <p>改动较大，仅显示前一部分。</p>}
    </Dialog>
  );
}
