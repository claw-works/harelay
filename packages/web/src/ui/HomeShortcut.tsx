import { signal } from "@preact/signals";
import { useState } from "preact/hooks";

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const mobile = ios || /Android|Mobile/i.test(navigator.userAgent);
const standalone = matchMedia("(display-mode: standalone)");
const installed = signal(standalone.matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
let deferred: InstallPrompt | undefined;
let prompting = false;

// Capture the one-use prompt before the app mounts. Calling prompt() requires a user gesture.
if (mobile) {
  if (import.meta.env.PROD && window.isSecureContext && "serviceWorker" in navigator) {
    void navigator.serviceWorker.register("/sw.js").catch(() => {}); // the manual shortcut also works without a worker
  }
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferred = event as InstallPrompt;
  });
  window.addEventListener("appinstalled", () => { deferred = undefined; installed.value = true; });
  standalone.addEventListener("change", (event) => { if (event.matches) installed.value = true; });
}

export function useHomeShortcut() {
  const [showHelp, setShowHelp] = useState(false);
  const available = mobile && !installed.value;
  const add = async () => {
    if (!available || prompting) return;
    const prompt = deferred;
    if (!prompt) { setShowHelp(true); return; }
    deferred = undefined;
    prompting = true;
    setShowHelp(false);
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      setShowHelp(true);
    } finally {
      prompting = false;
    }
  };
  const help = available && showHelp && (
    <aside class="banner info shortcut-help" aria-label="添加到主屏幕">
      <span role="status">{ios
        ? "在 Safari 中打开 harelay，点「分享」→「添加到主屏幕」，再点「添加」。"
        : "打开浏览器菜单（☰ 或 ⋮），选择「添加到手机」「添加到主屏幕」或「安装应用」，然后确认。"}</span>
      <button class="shortcut-close" aria-label="关闭添加说明" onClick={() => setShowHelp(false)}>✕</button>
    </aside>
  );
  return { available, add, help };
}
