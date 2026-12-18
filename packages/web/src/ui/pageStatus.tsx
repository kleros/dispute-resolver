import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface PageStatusValue {
  readonly slot: HTMLElement | null;
  readonly setSlot: (slot: HTMLElement | null) => void;
  readonly covered: boolean;
  readonly setCovered: (covered: boolean) => void;
}

const PageStatusContext = createContext<PageStatusValue | null>(null);

export function PageStatusProvider({ children }: { readonly children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [covered, setCovered] = useState(false);
  const value = useMemo(() => ({ slot, setSlot, covered, setCovered }), [slot, covered]);
  return <PageStatusContext.Provider value={value}>{children}</PageStatusContext.Provider>;
}

interface PageStatusSlotProps {
  readonly className?: string;
  /** The frame lays something over the slot and hides it from sight only, so a status that arrives meanwhile is still announced. */
  readonly covered?: boolean;
}

/**
 * The polite live region. It is in the document, empty and with no height, before a page shows a status in it: a screen
 * reader announces only what is added to a region it already knows, so the region is never hidden while empty.
 */
export function PageStatusSlot({ className, covered = false }: PageStatusSlotProps) {
  const status = useContext(PageStatusContext);
  const setCovered = status?.setCovered;
  useLayoutEffect(() => {
    setCovered?.(covered);
  }, [covered, setCovered]);
  return <div ref={status?.setSlot} role="status" aria-live="polite" aria-atomic="true" className={className} />;
}

/** Whether the frame lays something over the slot; a status keeps its controls out of the tab order meanwhile. */
export function usePageStatusCovered(): boolean {
  return useContext(PageStatusContext)?.covered ?? false;
}

/**
 * Where the browser anchors the scroll, the page stays put while the slot grows over it, so a field focused in the page
 * would sit behind the slot until the next keystroke. It is scrolled below the slot, where other browsers leave it.
 */
function uncoverFocus(slot: HTMLElement): void {
  const main = document.querySelector("main");
  const focused = document.activeElement;
  if (main === null || focused === null || focused === main || !main.contains(focused)) return;
  const field = focused.getBoundingClientRect();
  const row = slot.getBoundingClientRect();
  if (field.bottom > row.top && field.top < row.bottom) focused.scrollIntoView({ block: "nearest" });
}

/**
 * Renders a page's status into the frame's slot, wherever the frame placed it. While it shows, the slot's height is
 * `--dr-change-bar`, which index.css adds to the scroll padding, so what is focused or scrolled to lands below it, and
 * the height of the frame's rows above the slot is `--dr-status-top`, which index.css needs to tell whether both fit.
 */
export function PageStatus({ children }: { readonly children: ReactNode }) {
  const slot = useContext(PageStatusContext)?.slot ?? null;
  useLayoutEffect(() => {
    if (slot === null) return undefined;
    const root = document.documentElement.style;
    const observer = new ResizeObserver(() => {
      root.setProperty("--dr-change-bar", `${String(slot.offsetHeight)}px`);
      root.setProperty("--dr-status-top", `${String(slot.offsetTop)}px`);
      uncoverFocus(slot);
    });
    // The border box: under the reduced-motion guard's 1 ms transitions the inset arrives after the status, unseen by the content box.
    observer.observe(slot, { box: "border-box" });
    // The frame's rows above the slot can re-wrap while the slot keeps its size.
    if (slot.offsetParent !== null) observer.observe(slot.offsetParent);
    return () => {
      observer.disconnect();
      root.removeProperty("--dr-change-bar");
      root.removeProperty("--dr-status-top");
    };
  }, [slot]);
  return slot === null ? null : createPortal(children, slot);
}
