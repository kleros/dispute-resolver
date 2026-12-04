import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { deferred } from "../test/data";
import { createTestWallet, holdsWrapper } from "../test/wallet";
import { useConnectWallet } from "./useConnectWallet";

function renderConnect(opening: Promise<void>) {
  const wallet = createTestWallet();
  wallet.modal?.openConnect.mockReturnValue(opening);
  const { wrapper, held } = holdsWrapper(wallet);
  const { result } = renderHook(() => useConnectWallet(), { wrapper });
  return { connect: result, held };
}

describe("wallet holds", () => {
  it("a Connect press whose modal fails to open stops holding the page, with nothing to report", async () => {
    const opening = deferred<undefined>();
    const { connect, held } = renderConnect(opening.promise);
    act(() => {
      connect.current.open(1);
    });
    expect(held()).toBe(true);
    await act(async () => {
      opening.reject(new Error("The modal could not open."));
      await opening.promise.catch(() => undefined);
    });
    expect(held()).toBe(false);
  });
});
