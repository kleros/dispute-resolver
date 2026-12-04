import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { deferred } from "../test/data";
import { WritesInFlightProvider, useHoldWhile, useWritesInFlight } from "./writesInFlight";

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

  it("nothing holds the page without the provider", () => {
    const { result } = renderHook(() => {
      useHoldWhile(true);
      return useWritesInFlight();
    });
    result.current.begin();
    void result.current.holdUntilSettled(Promise.resolve());
    expect(result.current.isHeld()).toBe(false);
    expect(result.current.generation()).toBe(0);
  });
});
