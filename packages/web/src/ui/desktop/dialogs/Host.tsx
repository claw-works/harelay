import type { AgentView } from "../../../lib/store";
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
  if (d.kind === "new") return <NewSession a={props.a} target={d.target} onClose={close} />;
  if (d.kind === "resume") return d.agentId === props.a.id && <ResumeSession key={d.project.id} a={props.a} project={d.project} onClose={close} />;
  if (d.kind === "project") return <ProjectAdd a={props.a} onClose={close} />;
  if (d.kind === "bot") return <BotEditor a={props.a} bot={d.bot} onClose={close} key={d.bot?.id} />;
  return <Rename req={d} onClose={close} />;
}
