import { useState } from "preact/hooks";
import type { DialogReq } from "../state";
import { Dialog, Swatches, useAction } from "./Dialog";

/** One text field (sessions, projects, pairing link), plus colour swatches when the request has a colour. */
export function Rename(props: { req: Extract<DialogReq, { kind: "text" }>; onClose: () => void }) {
  const r = props.req;
  const [value, setValue] = useState(r.value);
  const [color, setColor] = useState(r.color);
  const { go, busy, err } = useAction();
  const ok = value.trim().length > 0;
  const submit = async () => { if (ok && (await go(() => r.onSubmit(value, color)))) props.onClose(); };
  return (
    <Dialog title={r.title} onClose={props.onClose} onSubmit={submit} footer={<>
      <button type="button" class="dk-btn ghost" onClick={props.onClose}>取消</button>
      <button class="dk-btn" disabled={!ok || busy}>{busy ? "保存中…" : "确定"}</button>
    </>}>
      <label class="dk-field"><span>{r.label}</span>
        <input value={value} placeholder={r.placeholder} maxLength={r.maxLength ?? 4096} onInput={(e) => setValue(e.currentTarget.value)}
          onFocus={(e) => e.currentTarget.select()} />
      </label>
      {r.color !== undefined && <div class="dk-field"><span>颜色</span><Swatches value={color} onChange={setColor} label="颜色" /></div>}
      {err && <div class="dk-err" role="alert">{err}</div>}
    </Dialog>
  );
}
