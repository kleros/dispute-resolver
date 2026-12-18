import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PageStatus, PageStatusProvider, PageStatusSlot } from "./pageStatus";

// jsdom lays nothing out: the slot's offsets and its offset parent are set here, as a header with rows above the slot has them.

type Report = (entries: readonly { readonly target: Element }[]) => void;

const observers = new Set<{ readonly report: Report; readonly targets: Set<Element> }>();

/** A ResizeObserver that reports an element once when it starts observing it, as a browser does, and on each `resize`. */
class RecordingResizeObserver {
  readonly #entry: { readonly report: Report; readonly targets: Set<Element> };
  constructor(report: Report) {
    this.#entry = { report, targets: new Set() };
    observers.add(this.#entry);
  }
  observe(target: Element): void {
    this.#entry.targets.add(target);
    this.#entry.report([{ target }]);
  }
  disconnect(): void {
    observers.delete(this.#entry);
  }
}

function resize(target: Element): void {
  act(() => {
    for (const { report, targets } of observers) if (targets.has(target)) report([{ target }]);
  });
}

function Frame({ shown }: { readonly shown: boolean }) {
  return (
    <PageStatusProvider>
      <header>
        <div>
          <PageStatusSlot />
        </div>
      </header>
      {shown ? <PageStatus>Dispute 1 is now in the Appeal period</PageStatus> : null}
    </PageStatusProvider>
  );
}

function layOut(rows: { current: number }) {
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  const isSlot = (element: HTMLElement) => element.getAttribute("role") === "status";
  const spies = [
    vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
      return isSlot(this) ? this.closest("header") : null;
    }),
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return isSlot(this) ? rows.current : 0;
    }),
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return isSlot(this) ? 154 : 0;
    }),
  ];
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
    vi.unstubAllGlobals();
  });
}

const statusTop = () => document.documentElement.style.getPropertyValue("--dr-status-top");

describe("PageStatus", () => {
  it("while a status shows, the height of the frame's rows above the slot is published beside the slot's own, and both go with the status", () => {
    layOut({ current: 116 });
    const { rerender } = render(<Frame shown />);
    expect(statusTop()).toBe("116px");
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("154px");

    rerender(<Frame shown={false} />);
    expect(statusTop()).toBe("");
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("");
  });

  it("when the frame's rows above the slot change height and the slot keeps its own, the published height of the rows follows", () => {
    const rows = { current: 116 };
    layOut(rows);
    render(<Frame shown />);

    rows.current = 208;
    resize(screen.getByRole("banner"));

    expect(statusTop()).toBe("208px");
  });
});
