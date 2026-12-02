import { act, renderHook, waitFor } from "@testing-library/react";
import { writeContract } from "@wagmi/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WriteReceipt } from "../data";
import { createTestDeps, deferred } from "../test/data";
import { TEST_TX_HASH, createConnectedTestWallet, holdsWrapper, testReceipt, testWriteBuild } from "../test/wallet";
import type { WriteOutcome, WriteWording } from "./types";
import { useWrite } from "./useWrite";
import { useWriteSequence } from "./useWriteSequence";
import { useWritesInFlight } from "./writesInFlight";

vi.mock("@wagmi/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@wagmi/core")>()), writeContract: vi.fn() }));

const WORDING: WriteWording = { doing: "funding “Yes” with 1 ETH", done: "Funded “Yes” with 1 ETH." };

/** The receipt and the refresh after it, each answered when the test says so. */
async function renderWrites() {
  const receipt = deferred<WriteReceipt>();
  const refresh = deferred<undefined>();
  const onMined = vi.fn(() => refresh.promise);
  const { wrapper } = holdsWrapper(await createConnectedTestWallet(), createTestDeps({ waitForReceipt: () => receipt.promise }));
  const { result } = renderHook(() => ({ write: useWrite(), sequence: useWriteSequence(), holds: useWritesInFlight() }), { wrapper });
  return { result, receipt, refresh, onMined };
}

beforeEach(() => {
  vi.mocked(writeContract).mockReset();
  vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
});

describe("write holds", () => {
  it("a write holds the page from the press until it settles, the refresh after it included", async () => {
    const { result, receipt, refresh, onMined } = await renderWrites();
    const before = result.current.holds.generation();
    let outcome: Promise<WriteOutcome> = Promise.resolve({ phase: "rejected" });
    act(() => {
      outcome = result.current.write.execute(testWriteBuild(1), { pageChainId: 1, onMined, wording: WORDING });
    });
    expect(result.current.holds.isHeld()).toBe(true);

    receipt.resolve(testReceipt());
    await waitFor(() => {
      expect(onMined).toHaveBeenCalledOnce();
    });
    expect(result.current.holds.isHeld()).toBe(true);

    await act(async () => {
      refresh.resolve(undefined);
      await outcome;
    });
    expect(result.current.holds.isHeld()).toBe(false);
    expect(result.current.holds.generation()).toBe(before + 2);
  });

  it("a withdrawal sequence holds the page from the press until it settles, the refresh after it included", async () => {
    const { result, receipt, refresh, onMined } = await renderWrites();
    let outcome: Promise<WriteOutcome> = Promise.resolve({ phase: "rejected" });
    act(() => {
      outcome = result.current.sequence.execute([testWriteBuild(1)], { pageChainId: 1, onMined, wording: () => WORDING });
    });
    expect(result.current.holds.isHeld()).toBe(true);

    receipt.resolve(testReceipt());
    await waitFor(() => {
      expect(onMined).toHaveBeenCalledOnce();
    });
    expect(result.current.holds.isHeld()).toBe(true);

    await act(async () => {
      refresh.resolve(undefined);
      await outcome;
    });
    expect(result.current.holds.isHeld()).toBe(false);
  });
});
