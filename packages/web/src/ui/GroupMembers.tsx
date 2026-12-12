import type { GroupInfo, GroupMember } from "@harelay/protocol";
import { useState } from "preact/hooks";
import { banner, getNet, store } from "../app";
import { agentReady, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { Bar } from "./parts";
import { useAction } from "./desktop/dialogs/Dialog";

export const roomPath = (host: string, id: string) => "/g/" + encodeURIComponent(host) + "/" + encodeURIComponent(id);

function MemberPicker({
  host,
  members,
  add,
}: {
  host: AgentView;
  members: GroupMember[];
  add: (m: GroupMember) => void;
}) {
  const agents = Object.values(store.agents.value).filter(
    (a) => a.groupsEnabled && agentReady(a) && a.relay === host.relay,
  );
  const [worker, setWorker] = useState(host.id),
    [botId, setBot] = useState(""),
    [projectId, setProject] = useState("");
  const a = agents.find((a) => a.id === worker) ?? agents[0];
  const available = a?.bots.filter((b) => !members.some((m) => m.worker === a.id && m.bot === b.id)) ?? [];
  const bot = available.find((b) => b.id === botId) ?? available[0];
  const project = a?.projects.find((p) => p.id === projectId) ?? a?.projects[0];
  return (
    <div class="group-picker">
      <p class="sub">托管机已配对的浏览器可以给成员分配任务，并处理群任务的单次工具审批。</p>
      <label>
        成员工作机
        <select value={a?.id ?? ""} onChange={(e) => setWorker(e.currentTarget.value)}>
          {agents.map((a) => (
            <option value={a.id}>{a.name}</option>
          ))}
        </select>
      </label>
      <label>
        Bot
        <select value={bot?.id ?? ""} onChange={(e) => setBot(e.currentTarget.value)}>
          {!bot && <option>暂无可添加的 Bot</option>}
          {available.map((b) => (
            <option value={b.id}>
              {b.name} · {b.harness}
            </option>
          ))}
        </select>
      </label>
      <label>
        工作项目
        <select value={project?.id ?? ""} onChange={(e) => setProject(e.currentTarget.value)}>
          {!project && <option>请先登记项目</option>}
          {a?.projects.map((p) => (
            <option value={p.id}>{p.name}</option>
          ))}
        </select>
      </label>
      <button
        type="button"
        class="ghost"
        disabled={!a || !bot || !project || members.length >= 16}
        onClick={() =>
          a &&
          bot &&
          project &&
          add({ id: crypto.randomUUID(), worker: a.id, bot: bot.id, name: bot.name, project: project.id })
        }
      >
        添加成员
      </button>
    </div>
  );
}
const memberLabel = (m: GroupMember) => {
  const a = store.agents.value[m.worker];
  return [m.name, a?.name ?? "远程工作机", a?.projects.find((p) => p.id === m.project)?.name]
    .filter(Boolean)
    .join(" · ");
};
async function bind(host: string, group: string, member: GroupMember, remove = false) {
  if (member.worker !== host) await getNet().request(member.worker, { t: "group_bind", host, group, member, remove });
}
export function CreateGroup({ initial }: { initial: string }) {
  const all = Object.values(store.agents.value),
    [choice, setHost] = useState(initial);
  const host = all.find((a) => a.id === choice) ?? all.find((a) => a.groupsEnabled);
  const [id] = useState(() => crypto.randomUUID()),
    [name, setName] = useState(""),
    [members, setMembers] = useState<GroupMember[]>([]),
    [lead, setLead] = useState("");
  const { go, busy, err } = useAction();
  const chosen = members.find((m) => m.id === lead) ?? members[0];
  async function create() {
    if (!host || !chosen) return;
    await getNet().request(host.id, { t: "group_create", info: { id, name: name.trim(), members, lead: chosen.id } });
    // The hosted group already exists if a member disconnects halfway. Its member controls can retry authorization.
    try {
      for (const member of members) await bind(host.id, id, member);
    } catch (e) {
      banner.value = { tone: "error", text: "群已创建。请在群成员里重新连接离线的工作机。" + String(e) };
    }
    navigate(roomPath(host.id, id), true);
  }
  return (
    <>
      <Bar title="新建群" back="/" />
      <main class="group-form">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void go(create);
          }}
        >
          <fieldset disabled={busy}>
            <label>
              群名称
              <input value={name} required maxLength={80} onInput={(e) => setName(e.currentTarget.value)} />
            </label>
            <label>
              托管工作机
              <select
                value={host?.id ?? ""}
                onChange={(e) => {
                  setHost(e.currentTarget.value);
                  setMembers([]);
                }}
              >
                {all
                  .filter((a) => a.groupsEnabled)
                  .map((a) => (
                    <option value={a.id}>{a.name}</option>
                  ))}
              </select>
            </label>
            {host && <MemberPicker host={host} members={members} add={(m) => setMembers([...members, m])} />}
            {members.map((m) => (
              <div class="group-member">
                <span>{memberLabel(m)}</span>
                <button type="button" class="ghost" onClick={() => setMembers(members.filter((x) => x.id !== m.id))}>
                  移除
                </button>
              </div>
            ))}
            <label>
              对接 Bot
              <select value={chosen?.id ?? ""} onChange={(e) => setLead(e.currentTarget.value)}>
                {members.map((m) => (
                  <option value={m.id}>{memberLabel(m)}</option>
                ))}
              </select>
            </label>
            {err && <p role="alert">{err}</p>}
            <button class="dk-btn" disabled={!host || !agentReady(host) || !chosen || !name.trim() || busy}>
              {busy ? "正在建群…" : "创建群"}
            </button>
          </fieldset>
        </form>
      </main>
    </>
  );
}
export function GroupMembers({ host, info }: { host: AgentView; info: GroupInfo }) {
  const { go, busy, err } = useAction();
  const change = (member: GroupMember, action: "add" | "remove" | "lead") =>
    void go(async () => {
      await getNet().request(host.id, { t: "group_member", group: info.id, member, action });
      if (action !== "lead") await bind(host.id, info.id, member, action === "remove");
    });
  return (
    <details class="group-members">
      <summary>成员 · {info.members.length}</summary>
      <fieldset disabled={busy || !agentReady(host)}>
        {info.members.map((m) => (
          <div class="group-member">
            <span>
              {memberLabel(m)}
              {info.lead === m.id && " · 对接 Bot"}
            </span>
            {m.worker !== host.id && (
              <button class="ghost" onClick={() => void go(() => bind(host.id, info.id, m))}>
                连接成员
              </button>
            )}
            {info.lead !== m.id && (
              <>
                <button class="ghost" onClick={() => change(m, "lead")}>
                  设为对接
                </button>
                <button class="ghost" onClick={() => change(m, "remove")}>
                  移除
                </button>
              </>
            )}
          </div>
        ))}
        <MemberPicker host={host} members={info.members} add={(m) => change(m, "add")} />
        {err && <p role="alert">{err}</p>}
      </fieldset>
    </details>
  );
}
