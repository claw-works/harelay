import { longPress } from "../../lib/mobile";
import type { ComponentChildren } from "preact";
import { batch, signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

export type MenuItem = { label: string; icon?: ComponentChildren; danger?: boolean; disabled?: boolean; onSelect: () => void } | "sep";
/** `up`: the menu grows upwards from y (for triggers at the bottom of the window). */
export const menu = signal<{ x: number; y: number; up?: boolean; items: MenuItem[] } | null>(null);

export function openMenu(e: MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  e.stopPropagation();
  // the context-menu key fires at (0,0): anchor to the element instead
  if (e.clientX === 0 && e.clientY === 0 && e.currentTarget instanceof Element) return openMenuAt(e.currentTarget, items);
  menu.value = { x: e.clientX, y: e.clientY, items };
}

export function openMenuAt(el: Element, items: MenuItem[], up = false) {
  const r = el.getBoundingClientRect();
  menu.value = up ? { x: r.left, y: r.top - 4, up, items } : { x: r.left, y: r.bottom + 4, items };
}

/** Absolutely positioned menu: closes on a click outside, Esc, a wheel outside it, resize or blur; arrow keys move between items. */
export function ContextMenu() {
  const m = menu.value;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: string; top: string } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!m || !el) return setPos(null);
    const { width, height } = el.getBoundingClientRect();
    // Preact 11 adds no "px" to numbers
    setPos({ left: `${Math.max(4, Math.min(m.x, innerWidth - width - 4))}px`, top: `${Math.max(4, Math.min(m.up ? m.y - height : m.y, innerHeight - height - 4))}px` });
    el.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [m]);

  useEffect(() => {
    if (!m) return;
    const close = () => { menu.value = null; };
    const outside = (e: Event) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); close(); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...(ref.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
      const i = items.indexOf(document.activeElement as HTMLElement);
      items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    };
    addEventListener("pointerdown", outside, true);
    addEventListener("keydown", key, true);
    addEventListener("resize", close);
    addEventListener("blur", close);
    // wheel, not scroll: the transcript sets scrollTop on every streamed delta
    addEventListener("wheel", outside, { capture: true, passive: true });
    return () => {
      removeEventListener("pointerdown", outside, true);
      removeEventListener("keydown", key, true);
      removeEventListener("resize", close);
      removeEventListener("blur", close);
      removeEventListener("wheel", outside, true);
    };
  }, [m]);

  if (!m) return null;
  return (
    <div class="dk-menu" role="menu" ref={ref} style={pos ?? { left: `${m.x}px`, top: `${m.y}px`, visibility: "hidden" }}>
      {m.items.map((it, i) => it === "sep" ? <hr key={i} /> : (
        <button key={i} role="menuitem" class={it.danger ? "danger" : ""} disabled={it.disabled} onClick={() => { menu.value = null; it.onSelect(); }}>
          {it.icon}<span>{it.label}</span>
        </button>
      ))}
    </div>
  );
}

/** The phone's menu: a sheet from the bottom with the same items. */
export const sheet = signal<{ title: string; items: MenuItem[] } | null>(null);

// One press at a time, so one tracker serves every row (and survives the row re-rendering mid-press).
let onLong: (() => void) | undefined;
const press = longPress(() => onLong?.());

/** How a row opens its menu: right click on the desktop; long press (or right click) as a sheet on a touch screen. */
export function menuOn(touch: boolean, title: string, items: () => MenuItem[]) {
  if (!touch) return {
    onContextMenu: (e: MouseEvent) => openMenu(e, items()),
    onKeyDown: (e: KeyboardEvent) => {
      if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && e.currentTarget instanceof Element) {
        e.preventDefault();
        openMenuAt(e.currentTarget, items());
      }
    },
  };
  const show = () => { sheet.value = { title, items: items() }; };
  return {
    onContextMenu: (e: MouseEvent) => { e.preventDefault(); onLong = show; press.trigger(); },
    onPointerDown: (e: PointerEvent) => { if (e.pointerType !== "mouse") { onLong = show; press.down(e.clientX, e.clientY); } },
    onPointerMove: (e: PointerEvent) => press.move(e.clientX, e.clientY),
    onPointerUp: press.cancel,
    onPointerCancel: press.cancel,
  };
}

export function More(props: { title: string; items: () => MenuItem[]; touch: boolean }) {
  return (
    <button class="dk-icon dk-more" aria-label={`${props.title} 的操作`} aria-haspopup="menu"
      onClick={(e) => {
        const items = props.items();
        if (props.touch) sheet.value = { title: props.title, items };
        else openMenuAt(e.currentTarget, items);
      }}>⋯</button>
  );
}

/** Closes on a tap on the backdrop, 取消 or Esc; focus moves into it so a keyboard can reach the items. */
export function ActionSheet() {
  const s = sheet.value;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Android can retarget a held finger's release click to a newly opened sheet item.
    const click = (e: MouseEvent) => {
      if (press.takeFired() && e.detail > 0) { e.preventDefault(); e.stopPropagation(); }
    };
    const down = () => { press.takeFired(); };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("click", click, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("click", click, true);
    };
  }, []);
  useEffect(() => { if (s) ref.current?.focus(); }, [s]);
  if (!s) return null;
  const close = () => { sheet.value = null; };
  return (
    <div class="mb-sheet-bg" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div class="mb-sheet" role="menu" aria-label={s.title} tabIndex={-1} ref={ref} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
        <div class="mb-sheet-t">{s.title}</div>
        {s.items.map((it, i) => it === "sep" ? <hr key={i} /> : (
          // batched: the sheet closing and a dialog opening count as one change (see the back-button handling)
          <button key={i} role="menuitem" class={it.danger ? "danger" : ""} disabled={it.disabled} onClick={() => batch(() => { sheet.value = null; it.onSelect(); })}>
            {it.icon}<span>{it.label}</span>
          </button>
        ))}
        <button class="cancel" onClick={close}>取消</button>
      </div>
    </div>
  );
}
