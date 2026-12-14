import { splitAttachments, type HarnessEvent } from "@harelay/protocol";

const MARK = "\n…[truncated]";
const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max) + MARK : s);
const MAX_INPUT = 16384;
function clampInput(input: unknown): unknown {
  let j: string;
  try { j = JSON.stringify(input) ?? ""; } catch { return { truncated: true, preview: "[unserializable]" }; }
  return j.length > MAX_INPUT ? { truncated: true, preview: j.slice(0, MAX_INPUT) } : input;
}

/** Bound the size of untrusted harness output before it is buffered and broadcast. */
export function clampEvent(ev: HarnessEvent): HarnessEvent {
  switch (ev.k) {
    case "tool_result": return { ...ev, output: cut(ev.output, 8192) };
    case "text":
    case "text_delta": return { ...ev, text: cut(ev.text, 65536) };
    case "user_text": {
      const {text, files} = splitAttachments(ev.text);
      return {...ev, text:cut(text,65536), ...(files.length && {files:files.map(({id,name,size,hash})=>({id,name,size,hash}))})};
    }
    case "error": return { ...ev, message: cut(ev.message, 4096) };
    case "turn_end": return ev.error === undefined ? ev : { ...ev, error: cut(ev.error, 4096) };
    case "approval_request":
      return { ...ev, input: clampInput(ev.input), key: ev.key == null ? ev.key : String(ev.key).slice(0, 200), ...(ev.reason === undefined ? {} : { reason: cut(ev.reason, 4096) }) };
    case "tool_call":
    case "approval_auto": return { ...ev, input: clampInput(ev.input) };
    default: return ev;
  }
}
