import { WorkerDetails } from "./WorkerDetails";
import { LibraryDialog } from "../../FileLibrary";
import type { AgentView } from "../../../lib/store";
import { store } from "../../../app";
import { path } from "../../../router";
import { agentStatus } from "../../parts";
import { Dialog } from "./Dialog";
import { TaskDetail } from "../../Automations";
import { dialog } from "../state";
import { BotEditor } from "./BotEditor";
import { NewSession } from "./NewSession";
import { ProjectAdd } from "./ProjectAdd";
import { Rename } from "./Rename";
import { ResumeSession } from "./ResumeSession";

/** Shows the requested dialog; mounted by both layouts (full screen on a phone). */
export function Dialogs(props: { a: AgentView }) {
  const d = dialog.value;
  const close = () => { dialog.value = null; };
  if (!d) return null;
  if (d.kind === "text") return <Rename req={d} onClose={close} />;
  if (path.value === "/all" && !d.agentId && (d.kind === "new" || d.kind === "bot" || d.kind === "library") && Object.keys(store.agents.value).length > 1) {
    return (
      <Dialog title="选择工作机" onClose={close} footer={<button class="dk-btn ghost" onClick={close}>取消</button>}>
        {Object.values(store.agents.value).map(worker => (
          <button type="button" class="dk-row" key={worker.id} onClick={() => { dialog.value = { ...d, agentId: worker.id }; }}>
            <span class={`dot ${agentStatus(worker).cls}`} /><span class="name">{worker.name}</span>
            <span class="meta">{agentStatus(worker).text}</span>
          </button>
        ))}
      </Dialog>
    );
  }
  const a = d.agentId ? store.agents.value[d.agentId] : props.a;
  if (!a) return null;
  if (d.kind === "worker-details") return <WorkerDetails key={a.id} agent={a} onClose={close} />;
  if (d.kind === "library") return <LibraryDialog key={a.id+d.project} agent={a} project={d.project} onClose={close} />;
  if (d.kind === "task") {
    const task = a.tasks?.find(t => t.id === d.id);
    if (!task) return <Dialog title="任务已移除" onClose={close} footer={<button class="dk-btn" onClick={close}>关闭</button>}>{a.name}</Dialog>;
    return <TaskDetail key={a.id + d.id} agent={a} task={task} rename={d.rename} onClose={close} />;
  }
  if (d.kind === "new") return <NewSession key={a.id} a={a} target={d.target} onClose={close} />;
  if (d.kind === "resume") return <ResumeSession key={d.project.id} a={a} project={d.project} onClose={close} />;
  if (d.kind === "project") return <ProjectAdd a={a} onClose={close} />;
  return <BotEditor a={a} bot={d.bot} onClose={close} key={d.bot?.id} />;
}
