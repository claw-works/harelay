import { h } from "preact";
import { useEffect, useState } from "preact/hooks";

export async function copyText(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);

  // On HTTP the Clipboard API may be unavailable. Supply plain text during the native copy event.
  let written = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    written = true;
  };
  document.addEventListener("copy", onCopy);
  try {
    if (!document.execCommand("copy") || !written) throw new Error("Clipboard unavailable");
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);

  const copy = async () => {
    setFeedback("");
    try {
      await copyText(text);
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败");
    }
  };
  return h("button", { class: "copy-button", type: "button", onClick: copy, "aria-live": "polite", title: label }, feedback || label);
}
