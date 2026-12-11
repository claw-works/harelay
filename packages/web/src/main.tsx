import { render } from "preact";
import { ready } from "@harelay/protocol";
import { initApp, store } from "./app";
import { App } from "./ui/App";
import { match, navigate } from "./router";
import { readTransferPreset, preparedTransfer } from "./lib/transfers";
import { approvalFocus } from "./ui/Inbox";
import { openSession, wide } from "./ui/desktop/state";
import "./styles.css";

await ready;
initApp();
function openNotice(url: URL) {
  const params = new URLSearchParams(url.hash.slice(1));
  const preset = readTransferPreset(params);
  if (!params.has("notice") && !preset) return;
  const session = match("/s/:agentId/:sid", url.pathname);
  if (!session || !store.agents.peek()[session.agentId]) {
    navigate("/inbox", true);
    return;
  }
  const { agentId, sid } = session;
  if (preset) preparedTransfer.value = {agentId,sid,preset};
  const id = params.get("approval");
  approvalFocus.value = id ? { agentId, sid, id } : null;
  store.setActiveAgent(agentId);
  if (wide.value) {
    navigate("/", true);
    openSession(agentId, sid, true);
  } else navigate(url.pathname, true);
}
openNotice(new URL(location.href));
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.origin === location.origin && event.data?.t === "open_notice" && typeof event.data.path === "string")
    openNotice(new URL(event.data.path, location.origin));
});
render(<App />, document.getElementById("app")!);
