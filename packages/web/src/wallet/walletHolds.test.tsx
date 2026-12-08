import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../test/data";
import { testPageChain } from "../test/routing";
import { createConnectedTestWallet, createTestWallet, holdsWrapper, walletConnector } from "../test/wallet";
import { useConnectWallet } from "./useConnectWallet";
import { WalletControl } from "./WalletControl";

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

  it("Disconnect holds the page until the wallet has disconnected", async () => {
    const user = userEvent.setup();
    const wallet = await createConnectedTestWallet();
    const disconnecting = deferred<undefined>();
    const connector = walletConnector(wallet);
    const disconnect = connector.disconnect.bind(connector);
    vi.spyOn(connector, "disconnect").mockImplementation(async () => {
      await disconnecting.promise;
      await disconnect();
    });
    const { wrapper, held } = holdsWrapper(wallet);
    render(<WalletControl chain={testPageChain(1).chain} />, { wrapper });

    await user.click(screen.getByRole("button", { name: /^Account / }));
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(held()).toBe(true);

    disconnecting.resolve(undefined);
    await waitFor(() => {
      expect(held()).toBe(false);
    });
  });
});
