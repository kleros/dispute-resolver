import { act, render, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it } from "vitest";
import { TestDataProvider } from "../test/data";
import { TestWalletProvider, createConnectedTestWallet, createTestWallet, declineNextSwitch, setWalletStatus, walletWrapper, type TestWallet } from "../test/wallet";
import { useCommitGuards } from "./commitGuards";
import { useNetworkSwitch } from "./switchChain";
import { WritesInFlightProvider } from "./writesInFlight";

describe("useCommitGuards", () => {
  it("reads the wallet setup that is current at the call, not the one at the render", () => {
    const probed: { first: ReturnType<typeof useCommitGuards> | null } = { first: null };
    function Probe() {
      const guards = useCommitGuards();
      useEffect(() => {
        probed.first ??= guards;
      }, [guards]);
      return null;
    }
    const tree = (wallet: TestWallet) => (
      <TestDataProvider>
        <TestWalletProvider wallet={wallet}>
          <WritesInFlightProvider>
            <Probe />
          </WritesInFlightProvider>
        </TestWalletProvider>
      </TestDataProvider>
    );
    const view = render(tree(createTestWallet()));
    const later = createTestWallet();
    later.modal?.isOpen.mockReturnValue(true);
    view.rerender(tree(later));
    expect(probed.first?.().clear).toBe(false);
  });

  it.each(["connecting", "reconnecting"] as const)("a wallet that is %s is not clear", (status) => {
    const wallet = createTestWallet();
    const { result } = renderHook(() => useCommitGuards(), { wrapper: walletWrapper(wallet) });
    expect(result.current().clear).toBe(true);
    setWalletStatus(wallet, status);
    expect(result.current().clear).toBe(false);
  });

  it("a chain switch waiting in the wallet is not clear until it settles", async () => {
    const wallet = await createConnectedTestWallet();
    const decline = declineNextSwitch(wallet);
    const { result } = renderHook(() => ({ guards: useCommitGuards(), network: useNetworkSwitch() }), { wrapper: walletWrapper(wallet) });
    act(() => {
      void result.current.network.switchTo(100);
    });
    expect(result.current.guards().clear).toBe(false);
    await act(async () => {
      decline();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.guards().clear).toBe(true);
  });
});
