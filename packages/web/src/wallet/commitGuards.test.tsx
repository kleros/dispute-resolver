import { render } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it } from "vitest";
import { TestDataProvider } from "../test/data";
import { TestWalletProvider, createTestWallet, type TestWallet } from "../test/wallet";
import { useCommitGuards } from "./commitGuards";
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
});
