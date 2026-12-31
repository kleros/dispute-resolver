import "../calendar";
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// Vitest's globals are off, so React Testing Library's automatic setup, which would do this, never runs. With the flag,
// React reports every state update that happens outside act().
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// jsdom computes no pseudo-element style: asked for one, it logs "Not implemented" and returns the element's own style.
// The library's scrollbar asks on every mount, so the element's style is requested directly, which answers the same.
// Test files that run in Node have no window.
if (typeof window !== "undefined") {
  const elementStyle = window.getComputedStyle.bind(window);
  // react-aria builds its lists inside a <template>, whose document has no root element, and jsdom's getComputedStyle
  // throws there. The DOM types say every document has one, hence the cast.
  window.getComputedStyle = (element: Element) => elementStyle((element.ownerDocument.documentElement as Element | null) === null ? document.createElement("div") : element);

  // jsdom has no IntersectionObserver. This one never reports, as for an element far off the screen.
  window.IntersectionObserver = class {
    readonly root = null;
    readonly rootMargin = "0px";
    readonly thresholds = [];
    readonly observe = vi.fn();
    readonly unobserve = vi.fn();
    readonly disconnect = vi.fn();
    readonly takeRecords = vi.fn(() => []);
  };
}

afterEach(() => {
  cleanup();
});
