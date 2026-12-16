import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PALETTE } from "../state";

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Modal with a backdrop: Esc or a click outside closes it (`dismissOnBackdrop: false` keeps typed work on a stray click), the first field gets focus and Tab stays inside. */
export function Dialog(props: { title: string; wide?: boolean; dismissOnBackdrop?: boolean; onClose: () => void; onSubmit?: () => void; children: ComponentChildren; footer: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const el = ref.current;
    (el?.querySelector<HTMLElement>("input:not(:disabled), select:not(:disabled), textarea:not(:disabled)") ?? el?.querySelector<HTMLElement>(FOCUSABLE) ?? el)?.focus();
    return () => back?.focus?.();
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); props.onClose(); return; }
    if (e.key !== "Tab" || !ref.current) return;
    const f = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && (i === f.length - 1 || i < 0)) { e.preventDefault(); f[0].focus(); }
  };
  return (
    <div class="dk-overlay" onPointerDown={(e) => { if (e.target === e.currentTarget && props.dismissOnBackdrop !== false) props.onClose(); }}>
      {/* tabIndex -1: a click on plain text inside keeps focus (and Esc / Tab handling) in the dialog */}
      <div class={`dk-dialog ${props.wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={props.title} tabIndex={-1} ref={ref} onKeyDown={onKeyDown}>
        <form style={{ display: "contents" }} onSubmit={(e) => { e.preventDefault(); props.onSubmit?.(); }}>
          <h2>{props.title}</h2>
          <div class="dk-dialog-body">{props.children}</div>
          <div class="dk-dialog-foot">{props.footer}</div>
        </form>
      </div>
    </div>
  );
}

/** Runs a request for a dialog: busy while it runs, the error message stays in the dialog. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setErr("");
    try { await fn(); return true; } catch (e) { setErr(e instanceof Error ? e.message : String(e)); return false; } finally { setBusy(false); }
  };
  return { go, busy, err, setErr };
}

export function Swatches(props: { value?: string; onChange: (c: string) => void; label: string }) {
  return (
    <div class="dk-swatches" role="radiogroup" aria-label={props.label}>
      {PALETTE.map((c) => (
        <button type="button" key={c} class="dk-swatch" role="radio" aria-checked={props.value?.toLowerCase() === c} aria-label={c}
          style={{ background: c }} onClick={() => props.onChange(c)} />
      ))}
    </div>
  );
}
