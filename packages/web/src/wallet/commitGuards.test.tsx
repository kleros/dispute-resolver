import { act, render, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it } from "vitest";
import { TestDataProvider } from "../test/data";
import { TestWalletProvider, createConnectedTestWallet, createTestWallet, declineNextSwitch, holdsWrapper, setWalletStatus, type TestWallet } from "../test/wallet";
import { useCommitGuards, type CommitGuards } from "./commitGuards";
import { switchWalletChain } from "./switchChain";
import { currentWalletState } from "./useWallet";
import { WritesInFlightProvider, useWritesInFlight } from "./writesInFlight";

function renderGuards(wallet: TestWallet) {
  return renderHook(() => ({ guards: useCommitGuards(), holds: useWritesInFlight() }), { wrapper: holdsWrapper(wallet).wrapper }).result;
}

describe("useCommitGuards", () => {
  it("lets the page commit with nothing held, no toast and an idle wallet, connected or not", async () => {
    const wallet = createTestWallet();
    const result = renderGuards(wallet);
    expect(result.current.guards().clear).toBe(true);
    await act(async () => {
      await wallet.connect();
    });
    expect(result.current.guards().clear).toBe(true);
  });

  it("refuses a commit while a hold lasts, and the generation shows the hold started and ended", () => {
    const result = renderGuards(createTestWallet());
    const before = result.current.guards().generation;
    const end = result.current.holds.begin();
    expect(result.current.guards()).toEqual({ clear: false, generation: before + 1 });
    end();
    expect(result.current.guards()).toEqual({ clear: true, generation: before + 2 });
  });

  it("refuses a commit while wagmi connects a wallet the user chose, though the app still shows it disconnected", () => {
    const wallet = createTestWallet();
    const result = renderGuards(wallet);
    setWalletStatus(wallet, "connecting");
    expect(currentWalletState(wallet.config).status).toBe("disconnected");
    expect(result.current.guards().clear).toBe(false);
    setWalletStatus(wallet, "disconnected");
    expect(result.current.guards().clear).toBe(true);
  });

  it("refuses a commit while wagmi restores a remembered connection", () => {
    const wallet = createTestWallet();
    const result = renderGuards(wallet);
    setWalletStatus(wallet, "reconnecting");
    expect(result.current.guards().clear).toBe(false);
  });

  it("refuses a commit while a chain switch waits in the wallet, until the wallet answers", async () => {
    const wallet = await createConnectedTestWallet();
    const result = renderGuards(wallet);
    const decline = declineNextSwitch(wallet);
    let switching: Promise<unknown> = Promise.resolve();
    act(() => {
      switching = switchWalletChain(wallet.config, 100);
    });
    expect(result.current.guards().clear).toBe(false);
    await act(async () => {
      decline();
      await switching;
    });
    expect(result.current.guards().clear).toBe(true);
  });

  it("refuses a commit while the wallet modal is open", () => {
    const wallet = createTestWallet();
    const result = renderGuards(wallet);
    wallet.modal?.isOpen.mockReturnValue(true);
    expect(result.current.guards().clear).toBe(false);
    wallet.modal?.isOpen.mockReturnValue(false);
    expect(result.current.guards().clear).toBe(true);
  });

  it("keeps one function across renders that reads the wallet setup current at the call", () => {
    const seen: (() => CommitGuards)[] = [];
    function Probe() {
      const guards = useCommitGuards();
      useEffect(() => {
        seen.push(guards);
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
    const first = createTestWallet();
    const view = render(tree(first));
    const later = createTestWallet();
    later.modal?.isOpen.mockReturnValue(true);
    view.rerender(tree(later));
    const [guards] = seen;
    expect(seen).toHaveLength(1);
    expect(guards?.().clear).toBe(false);
  });
});
