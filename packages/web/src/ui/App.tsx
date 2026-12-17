import { LibraryPage } from "./library/Page";
import { libraryRoute } from "./library/navigation";
import { GroupPage } from "./Groups";
import { CreateGroup } from "./GroupMembers";
import { HistorySearchPage } from "./HistorySearch";
import { match, path, projectFiles } from "../router";
import { SessionFilePreview } from "./SessionFilePreview";
import { WorkspaceFiles } from "./WorkspaceFiles";
import { rootKey } from "../lib/desktop";
import { DesktopApp } from "./desktop/DesktopApp";
import { wide } from "./desktop/state";
import { Inbox } from "./Inbox";
import { Home } from "./Home";
import { Machine } from "./Machine";
import { Pair } from "./Pair";
import { Session } from "./Session";

export function App() {
  const files = projectFiles.value;
  return <><Page />{files && ("attachment" in files ? <SessionFilePreview key={files.agentId + "/" + files.sid + "/" + files.attachment.id} {...files} /> : <WorkspaceFiles key={files.agentId + "/" + rootKey(files.root)} {...files} />)}</>;
}

function Page() {
  const p = path.value;
  const library = libraryRoute(p);
  if (library) return <LibraryPage key={library.agentId + library.category} tab={library}/>;
  const room=match("/g/:host/:group",p),newGroup=match("/groups/new/:host",p);
  if(room)return <GroupPage key={p} host={room.host} group={room.group}/>;
  if(newGroup)return <CreateGroup initial={newGroup.host}/>;
  if (p === "/search") return <HistorySearchPage />;
  if (p === "/inbox") return <Inbox />;
  if (p === "/pair") return <Pair />;
  if (wide.value) return <DesktopApp all={p === "/all"} />;
  if (p === "/all") return <Machine />;
  let m = match("/m/:agentId", p);
  if (m) return <Machine agentId={m.agentId} />;
  m = match("/s/:agentId/:sid", p);
  if (m) return <Session agentId={m.agentId} sid={m.sid} key={`${m.agentId}/${m.sid}`} />;
  return <Home />;
}
