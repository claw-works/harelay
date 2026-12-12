import { useLayoutEffect, useRef } from "preact/hooks";

export function useViewportFrame(visible=true) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = frame.current, viewport = window.visualViewport;
    if (!el || !viewport) return;
    // Some mobile browsers pan or shrink only the visual viewport when the IME opens.
    const fit = () => {
      el.style.height = viewport.scale === 1 ? `${viewport.height}px` : "";
      el.style.top = viewport.scale === 1 ? `${viewport.offsetTop}px` : "";
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, [visible]);

  return frame;
}
