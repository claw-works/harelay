import { useEffect, useState } from "preact/hooks";
import { getNet } from "../../../app";
import { RequestError } from "../../../lib/net";
import { agentReady, type AgentView } from "../../../lib/store";
import { baseName } from "../../parts";
import { Dialog, Swatches, useAction } from "./Dialog";

/** Recent directories not yet registered (one click adds), or a typed path with optional name and colour. */
export function ProjectAdd(props: { a: AgentView; onClose: () => void }) {
  const { a, onClose } = props;
  const net = getNet();
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [color, setColor] = useState<string | undefined>();
  const { go, busy, err } = useAction();
  // asked again once the computer is reachable: a request sent before that fails at once
  const ready = agentReady(a);
  const [load, setLoad] = useState<"loading" | "done" | "failed">("loading");
  useEffect(() => {
    if (!ready) return;
    setLoad("loading");
    net.loadProjects(a.id).then(() => setLoad("done"), () => setLoad("failed"));
  }, [a.id, ready]);

  const known = new Set(a.projects.map((p) => p.path));
  const candidates = a.dirs.filter((d) => !known.has(d.path)).slice(0, 20);
  // A typed path that doesn't exist yet: offer to create it (the agent re-checks where it may go).
  const [missing, setMissing] = useState<string | null>(null);
  const add = async (p: string, n?: string, c?: string, create = false) => {
    setMissing(null);
    const ok = await go(() => net.addProject(a.id, p, n, c, create).catch((e) => {
      if (!create && e instanceof RequestError && e.code === "not_found") setMissing(p);
      throw e;
    }));
    if (ok) onClose();
  };

  return (
    <Dialog title="添加项目" wide dismissOnBackdrop={false} onClose={onClose} onSubmit={() => path.trim() && add(path.trim(), name.trim() || undefined, color)} footer={<>
      <button type="button" class="dk-btn ghost" onClick={onClose}>取消</button>
      <button class="dk-btn" disabled={!path.trim() || busy}>{busy ? "添加中…" : "添加"}</button>
    </>}>
      {candidates.length > 0 && (
        <div class="dk-field">
          <span>最近用过的目录</span>
          <div class="dk-pick">
            {candidates.map((d) => (
              <button type="button" key={d.path} class="dk-row" disabled={busy} onClick={() => add(d.path)} title={d.path}>
                <span class="name">{baseName(d.path)}<span class="meta mono"> {d.path}</span></span>
              </button>
            ))}
          </div>
        </div>
      )}
      {candidates.length === 0 && ready && load !== "done" && (
        <div class="dk-hint">{load === "loading" ? "最近用过的目录：加载中…" : "没能读取最近用过的目录，可以手动输入路径。"}</div>
      )}
      {candidates.length > 0 && <div class="dk-sep">或手动输入</div>}
      <label class="dk-field"><span>路径（工作机上的绝对路径）</span>
        <input class="mono" value={path} placeholder="/Users/me/projects/app" maxLength={4096} onInput={(e) => setPath(e.currentTarget.value)} />
      </label>
      <label class="dk-field"><span>名称（可选）</span>
        <input value={name} placeholder={path.trim() ? baseName(path.trim()) : "默认用目录名"} maxLength={60} onInput={(e) => setName(e.currentTarget.value)} />
      </label>
      <div class="dk-field"><span>颜色（可选）</span><Swatches value={color} onChange={setColor} label="颜色" /></div>
      {err && <div class="dk-err" role="alert">{err}</div>}
      {missing && missing === path.trim() && (
        <button type="button" class="dk-btn" disabled={busy} onClick={() => add(missing, name.trim() || undefined, color, true)}>创建目录并添加</button>
      )}
    </Dialog>
  );
}
