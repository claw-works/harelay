import { useEffect } from "preact/hooks";
import { getNet } from "../../../app";
import { agentReady, type AgentView } from "../../../lib/store";
import { agentStatus } from "../../parts";
import { Dialog, useAction } from "./Dialog";

const startResult = { started: "启动成功", unavailable: "CLI 不可用", timeout: "启动超时", failed: "启动失败" };

export function WorkerDetails({ agent, onClose }: { agent: AgentView; onClose: () => void }) {
  const { go, busy, err } = useAction();
  const refresh = () => void go(() => getNet().refresh(agent.id));
  useEffect(() => { if (agent.relayStatus === "online") refresh(); }, [agent.id, agent.relayStatus]);
  const d = agent.diagnostics;
  const online = agentReady(agent);
  const features = [
    agent.libraryLimit && "文件库", agent.automations && "自动化", agent.transfers && "跨工作机转交",
    agent.groupsEnabled && "群协作", agent.historySearch && "会话搜索",
  ].filter(Boolean).join("、");
  return <Dialog title={"工作机详情 · " + agent.name} wide onClose={onClose} footer={<>
    <button type="button" class="dk-btn ghost" disabled={busy || agent.relayStatus !== "online"} onClick={refresh}>{busy ? "刷新中…" : "刷新"}</button>
    <button type="button" class="dk-btn" onClick={onClose}>关闭</button>
  </>}>
    <dl class="worker-details">
      <dt>工作机状态</dt><dd>{agentStatus(agent).text}</dd>
      <dt>Relay</dt><dd>{agent.relay}</dd>
      <dt>Agent 版本</dt><dd>{d?.version ?? "未知"}</dd>
      <dt>最近连上 relay</dt><dd>{d?.connectedAt ? new Date(d.connectedAt).toLocaleString() : "未知"}</dd>
      {features && <><dt>支持功能</dt><dd>{features}</dd></>}
    </dl>
    {err && <p role="alert">{err}</p>}
    {!online && <p class="sub">{d ? "工作机未连接，以下为上次收到的状态。" : "等待工作机连接以读取诊断信息。"}</p>}
    {online && !d && !busy && <p class="sub">更新并重启工作机 agent 后可查看版本和启动记录。</p>}
    <strong>Harness</strong>
    <ul class="worker-harnesses">
      {(d?.harnesses ?? agent.harnesses.map(name => ({ name, available: true, lastStart: undefined }))).map(h =>
        <li key={h.name}><b>{h.name}</b> · {h.available ? "可用" : "不可用"}
          {d && <div>{h.lastStart ? [new Date(h.lastStart.at).toLocaleString(), startResult[h.lastStart.result], h.lastStart.code].filter(Boolean).join(" · ") : "暂无启动记录"}</div>}
        </li>)}
    </ul>
  </Dialog>;
}
