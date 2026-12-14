import { useEffect } from "preact/hooks";
import { store } from "../../app";
import type { LibraryTab } from "../../lib/desktop";
import { navigate, path } from "../../router";
import { Overlays } from "../Machine";
import { Banner, Bar } from "../parts";
import { wide } from "../desktop/state";
import { libraryPath } from "./navigation";
import { LibraryWorkspace } from "./Workspace";

export function LibraryPage({ tab }: { tab: LibraryTab }) {
  const agent = store.agents.value[tab.agentId];
  const desktop = wide.value;
  // Keep the worker scope even while Android's Back button is holding a modal history entry.
  const fromAll = history.state?.fromAll === true;
  const home = fromAll ? "/all" : "/m/" + encodeURIComponent(tab.agentId);
  useEffect(() => {
    if (desktop && agent) {
      store.setActiveAgent(agent.id);
      store.openTab(tab);
      store.setLibraryLocation(tab);
      navigate(home, true);
    }
  }, [desktop, agent?.id]);
  if (!agent)
    return (
      <>
        <Bar title="文件库" back="/" />
        <div class="empty">找不到这台工作机。</div>
      </>
    );
  const go = (to: string, replace = false) => {
    if (!replace && history.state?.libraryPrevious === to) {
      history.back();
      return;
    }
    navigate(to, replace, {
      fromAll: fromAll ? true : undefined,
      libraryPrevious: replace ? history.state?.libraryPrevious : path.peek(),
    });
  };
  return (
    <div class="lb-phone-page">
      <LibraryWorkspace
        agent={agent}
        tab={tab}
        mobile
        all={fromAll}
        onSelect={(next, replace) => go(libraryPath(next), replace)}
        onExit={() => go(home, history.state?.libraryPrevious !== home)}
      />
      <Banner />
      <Overlays a={agent} />
    </div>
  );
}
