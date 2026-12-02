import { act, render, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { deferred } from "../test/data";
import { probeHolds } from "../test/wallet";
import { WritesInFlightProvider, useHoldWhile, useWritesInFlight } from "./writesInFlight";

function Holder() {
  useHoldWhile(true);
  return null;
}

function renderHolds() {
  return renderHook(() => useWritesInFlight(), { wrapper: WritesInFlightProvider }).result;
}

describe("page holds", () => {
  it("a hold keeps the page held until it ends; its start and its end each move the generation once, and a second end changes nothing", () => {
    const holds = renderHolds();
    const before = holds.current.generation();
    const end = holds.current.begin();
    expect(holds.current.isHeld()).toBe(true);
    expect(holds.current.generation()).toBe(before + 1);

    end();
    expect(holds.current.isHeld()).toBe(false);
    expect(holds.current.generation()).toBe(before + 2);

    end();
    expect(holds.current.isHeld()).toBe(false);
    expect(holds.current.generation()).toBe(before + 2);
  });

  it("the page stays held until every hold has ended", () => {
    const holds = renderHolds();
    const first = holds.current.begin();
    const second = holds.current.begin();
    first();
    expect(holds.current.isHeld()).toBe(true);
    second();
    expect(holds.current.isHeld()).toBe(false);
  });

  it("work holds the page until it settles, whether it succeeds or fails, and is handed back unchanged", async () => {
    const holds = renderHolds();
    const succeeding = deferred<string>();
    const returned = holds.current.holdUntilSettled(succeeding.promise);
    expect(returned).toBe(succeeding.promise);
    expect(holds.current.isHeld()).toBe(true);
    succeeding.resolve("done");
    await expect(returned).resolves.toBe("done");
    expect(holds.current.isHeld()).toBe(false);

    const failing = deferred<string>();
    const failed = holds.current.holdUntilSettled(failing.promise);
    expect(holds.current.isHeld()).toBe(true);
    failing.reject(new Error("upload failed"));
    await expect(failed).rejects.toThrow("upload failed");
    expect(holds.current.isHeld()).toBe(false);
  });

  it("a condition holds the page while it is true, and its end moves the generation", () => {
    const { result, rerender } = renderHook(
      ({ active }: { readonly active: boolean }) => {
        useHoldWhile(active);
        return useWritesInFlight();
      },
      { wrapper: WritesInFlightProvider, initialProps: { active: false } },
    );
    expect(result.current.isHeld()).toBe(false);
    const before = result.current.generation();

    rerender({ active: true });
    expect(result.current.isHeld()).toBe(true);
    rerender({ active: true });
    expect(result.current.generation()).toBe(before + 1);

    rerender({ active: false });
    expect(result.current.isHeld()).toBe(false);
    expect(result.current.generation()).toBe(before + 2);
  });

  it("a condition still true when its component unmounts stops holding the page", () => {
    const { probe, held } = probeHolds();
    const tree = (mounted: boolean) => (
      <WritesInFlightProvider>
        {probe}
        {mounted ? <Holder /> : null}
      </WritesInFlightProvider>
    );
    const view = render(tree(true));
    expect(held()).toBe(true);
    view.rerender(tree(false));
    expect(held()).toBe(false);
  });

  it("nothing holds the page without the provider", async () => {
    const { result } = renderHook(() => {
      useHoldWhile(true);
      return useWritesInFlight();
    });
    result.current.begin();
    const work = deferred<undefined>();
    void result.current.holdUntilSettled(work.promise);
    expect(result.current.isHeld()).toBe(false);
    await act(async () => {
      work.resolve(undefined);
      await work.promise;
    });
    expect(result.current.generation()).toBe(0);
  });
});
