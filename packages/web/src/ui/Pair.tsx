import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { decodePairFragment, publicKeyOf, type PairPayload } from "@harelay/protocol";
import { banner, getNet, rememberAgent, shortId, store } from "../app";
import { RequestError } from "../lib/net";
import { navigate } from "../router";
import { pairPath, scanned } from "../lib/pairlink";
import { Bar, Banner } from "./parts";
import { wide } from "./desktop/state";

const DEFAULT_CLIENT_NAME = "我的浏览器";

type Phase = "ready" | "waiting" | "error";

function parse(hash: string): PairPayload | null {
  const p = decodePairFragment(hash);
  if (!p) return null;
  try {
    if (!["ws:", "wss:"].includes(new URL(p.relay).protocol)) return null;
  } catch { return null; }
  return publicKeyOf(p.agentId) ? p : null;
}

export function Pair() {
  // keep the payload in state and drop the token from the address bar and history right away
  const payload = useMemo(() => {
    const p = parse(location.hash);
    if (location.hash) history.replaceState(null, "", "/pair");
    return p;
  }, []);
  const [name, setName] = useState(DEFAULT_CLIENT_NAME);
  const [phase, setPhase] = useState<Phase>("ready");
  const [error, setError] = useState("");
  const [relayUp, setRelayUp] = useState(false);
  const [link, setLink] = useState("");
  const abort = useRef<AbortController | null>(null);
  // came from the in-app scanner: name this client first, then pair; the work machine confirms after that
  const fromScan = useMemo(() => { const a = scanned.auto; scanned.auto = false; return a; }, []);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (fromScan) { nameInput.current?.focus(); nameInput.current?.select(); } }, []);
  useEffect(() => () => { abort.current?.abort(); }, []);
  useEffect(() => {
    if (phase !== "waiting" || !payload) return;
    const t = setInterval(() => setRelayUp(getNet().relayStatus(payload.relay) === "online"), 200);
    return () => clearInterval(t);
  }, [phase, payload]);

  if (!payload) {
    const open = () => {
      const path = pairPath(link);
      if (path) {
        history.replaceState(null, "", path);
        return location.reload();
      }
      banner.value = { tone: "error", text: "这不是有效的配对链接" };
    };
    return (
      <>
        <Bar title="配对" back="/" />
        <Banner />
        <main>
          <div class="empty">配对链接无效。请在工作机上重新运行 <span class="mono">harelay pair</span>，或把新链接粘贴到下面。</div>
          <div class="actions">
            <input aria-label="配对链接" value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="http://…/pair#…" />
            <button class="ghost" style={{ flex: "none" }} onClick={open} disabled={!link.trim()}>打开</button>
          </div>
        </main>
      </>
    );
  }
  const already = store.agents.value[payload.agentId];
  const myId = shortId(getNet().deviceId);

  const start = async () => {
    const ctl = (abort.current = new AbortController());
    setPhase("waiting");
    setRelayUp(getNet().relayStatus(payload.relay) === "online");
    setError("");
    try {
      const saved = await getNet().pair(payload, name.trim() || DEFAULT_CLIENT_NAME, ctl.signal);
      rememberAgent(saved);
      store.setActiveAgent(saved.id);
      navigate(wide.value ? "/" : `/m/${encodeURIComponent(saved.id)}`);
    } catch (e) {
      if (ctl.signal.aborted) return; // cancelled by the user, not an error
      setPhase("error");
      setError(e instanceof RequestError || e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <Bar title="配对新工作机" back="/" />
      <Banner />
      <main>
        <div class="card">
          <dl class="kv">
            <dt>relay</dt><dd class="mono">{new URL(payload.relay).host}</dd>
            <dt>工作机 ID</dt><dd class="mono">{shortId(payload.agentId)}</dd>
            <dt>本机 ID</dt><dd class="mono">{myId}</dd>
          </dl>
        </div>
        <div class="sub" style={{ whiteSpace: "normal" }}>
          配对后，工作机终端会显示一个确认提示，里面的设备 ID 应该是 <span class="mono">{myId}</span>。核对一致后再在工作机上输入 y。
        </div>
        {already && <div class="sub">这台工作机已经配对过（{already.name}），再次配对会更新它。</div>}
        <label class="sub" for="phone-name">给这个客户端起个名字（工作机上确认时会显示）</label>
        <input id="phone-name" ref={nameInput} value={name} onKeyDown={(e) => { if (e.key === "Enter" && phase !== "waiting") void start(); }} onInput={(e) => setName(e.currentTarget.value)} maxLength={64} disabled={phase === "waiting"} />
        {phase === "waiting" ? (
          <div class="actions">
            <div class="sub" style={{ alignSelf: "center" }}>{relayUp ? "等待工作机上确认…" : "连接 relay…"}</div>
            <button class="ghost" onClick={() => { abort.current?.abort(); setPhase("ready"); }}>取消</button>
          </div>
        ) : (
          <button onClick={start}>确认并配对</button>
        )}
        {phase === "error" && <div class="banner error"><span>{error}</span></div>}
      </main>
    </>
  );
}
