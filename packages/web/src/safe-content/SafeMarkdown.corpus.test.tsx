import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MARKDOWN_CORPUS } from "../test/safe-content";
import type { LegacyRendering } from "../test/safe-content";
import { SafeMarkdown } from "./SafeMarkdown";

vi.mock("./imageGuard", async (importOriginal) => ({ ...(await importOriginal<typeof import("./imageGuard")>()), loadCheckedImage: vi.fn(() => new Promise(() => undefined)) }));

/** react-markdown 4 wrote this for a refused link; SafeMarkdown renders the label without an anchor instead. */
const LEGACY_REFUSED_HREF = "javascript:void(0)";

interface RecordedDifference {
  readonly reason: string;
  /** Exactly what SafeMarkdown renders instead. */
  readonly observed: LegacyRendering;
}

/**
 * remark-parse 5 linked bracketed text that no definition names to the current page (`href=""`), brackets dropped.
 * SafeMarkdown keeps that text but not the dead link, as it does for a refused URL.
 */
const LEGACY_UNDEFINED_REFERENCE_HREF = "";

const DIFFERENCES: Readonly<Record<string, RecordedDifference>> = {
  images: {
    reason: "an https image shows its alt text until the size check accepts it; any other image shows its alt text",
    observed: { text: "httpsimagehttpimagejs", links: [], images: [] },
  },
  "entities-escapes": {
    reason: "CommonMark: `\\<` escapes the bracket, where remark-parse 5 kept the backslash",
    observed: { text: "&©#*notemphasis*<tag>", links: [], images: [] },
  },
  "line-break-backslash": {
    reason: "CommonMark: a backslash before a line ending is a hard break, where remark-parse 5 kept the backslash",
    observed: { text: "LineoneLinetwo", links: [], images: [] },
  },
};

/** Whitespace is dropped: react-markdown 9 writes a newline between block elements where react-markdown 4 wrote none. */
function observe(root: HTMLElement): LegacyRendering {
  return {
    text: root.textContent.replace(/\s+/g, ""),
    links: [...root.querySelectorAll("a")].map((a) => ({ text: a.textContent, href: a.getAttribute("href") })),
    images: [...root.querySelectorAll("img")].map((img) => ({ alt: img.getAttribute("alt"), src: img.getAttribute("src") })),
  };
}

function legacyObservation(legacy: LegacyRendering): LegacyRendering {
  const links = legacy.links.filter((link) => link.href !== LEGACY_REFUSED_HREF && link.href !== LEGACY_UNDEFINED_REFERENCE_HREF);
  return { text: legacy.text.replace(/\s+/g, ""), links, images: legacy.images };
}

function renderObservation(source: string): LegacyRendering {
  const { container } = render(<SafeMarkdown source={source} />);
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) throw new Error("SafeMarkdown rendered no root element");
  return observe(root);
}

describe("SafeMarkdown on the markdown corpus", () => {
  it.each(MARKDOWN_CORPUS.map((entry) => [entry.id, entry] as const))("%s renders exactly as react-markdown 4 did unless a difference is recorded", (id, entry) => {
    expect(renderObservation(entry.source)).toEqual(DIFFERENCES[id]?.observed ?? legacyObservation(entry.legacy));
  });
});
