import { useEffect, useState } from "preact/hooks";
import { getNet, store } from "../app";
import { localSubscription, pushSupported, subscribePush, unsubscribePush } from "../lib/browser-push";
import { agentReady, type AgentView } from "../lib/store";

function WorkerNotifications({ agent }: { agent: AgentView }) {
  const [local, setLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const ready = agentReady(agent);
  const info = agent.push;
  useEffect(() => {
    let active = true;
    localSubscription(agent.id)
      .then((sub) => {
        if (active) setLocal(!!sub && Notification.permission === "granted");
      })
      .catch(() => {
        if (active) setLocal(false);
      });
    return () => {
      active = false;
    };
  }, [agent.id, info?.publicKey, info?.enabled]);
  const change = async (action: "on" | "off" | "test") => {
    if (!info || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const net = getNet();
      if (action === "test") {
        await net.request(agent.id, { t: "test_push" }, 20000);
        setMessage("推送服务已接收，请查看系统通知。");
      } else {
        const subscription = action === "on" ? await subscribePush(agent.id, info.publicKey) : null;
        await net.request(agent.id, { t: "set_push", subscription });
        store.setPushEnabled(agent.id, !!subscription);
        setLocal(!!subscription);
        if (!subscription) await unsubscribePush(agent.id);
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
      void getNet()
        .refresh(agent.id)
        .catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  const enabled = info?.enabled && local;
  return (
    <div class="push-worker">
      <span>{agent.name}</span>
      {!ready ? (
        <small>工作机离线</small>
      ) : !info ? (
        <small>更新工作机后可用</small>
      ) : (
        <>
          {enabled ? (
            <button class="ghost" disabled={busy} onClick={() => void change("test")}>
              测试通知
            </button>
          ) : (
            <button disabled={busy} onClick={() => void change("on")}>
              {info.enabled ? "重新开启" : "开启通知"}
            </button>
          )}
          {info.enabled && (
            <button class="ghost" disabled={busy} onClick={() => void change("off")}>
              关闭通知
            </button>
          )}
        </>
      )}
      {message && <small role="status">{message}</small>}
    </div>
  );
}

export function PushSettings({ agents }: { agents: AgentView[] }) {
  return (
    <details class="card push-settings">
      <summary>系统通知</summary>
      {pushSupported() ? (
        <>
          <p>选择要接收审批和失败提醒的工作机。</p>
          {agents.map((agent) => (
            <WorkerNotifications key={agent.id} agent={agent} />
          ))}
        </>
      ) : (
        <p>请在支持 Web Push 的 HTTPS 浏览器中打开。iPhone 或 iPad 请先将网页添加到主屏幕，再从图标进入。</p>
      )}
    </details>
  );
}
