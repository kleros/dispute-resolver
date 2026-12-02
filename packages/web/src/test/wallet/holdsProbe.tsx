import { useEffect, type ComponentType, type ReactElement, type ReactNode } from "react";
import type { CoreDeps } from "../../data";
import { WritesInFlightProvider, useWritesInFlight, type WritesInFlight } from "../../wallet";
import type { TestWallet } from "./testWallet";
import { walletWrapper } from "./walletWrapper";

function HoldsProbe({ onHolds }: { readonly onHolds: (holds: WritesInFlight) => void }) {
  const holds = useWritesInFlight();
  useEffect(() => {
    onHolds(holds);
  }, [holds, onHolds]);
  return null;
}

export interface ProbedHolds {
  /** Rendered beside the screen under test, it finds the page holds that screen sees. */
  readonly probe: ReactElement;
  /** Something holds the page now. */
  readonly held: () => boolean;
}

export function probeHolds(): ProbedHolds {
  const found: { holds: WritesInFlight | null } = { holds: null };
  return {
    probe: (
      <HoldsProbe
        onHolds={(seen) => {
          found.holds = seen;
        }}
      />
    ),
    held: () => {
      if (found.holds === null) throw new Error("The holds probe has not rendered.");
      return found.holds.isHeld();
    },
  };
}

/**
 * A `wrapper` of the wallet layer and the page holds, with the probe inside it, so `rerender` keeps the screen mounted
 * with its state.
 */
export function holdsWrapper(wallet: TestWallet, deps?: CoreDeps): Pick<ProbedHolds, "held"> & { readonly wrapper: ComponentType<{ readonly children?: ReactNode }> } {
  const { probe, held } = probeHolds();
  const Wallet = walletWrapper(wallet, deps);
  function HoldsWrapper({ children }: { readonly children?: ReactNode }) {
    return (
      <Wallet>
        <WritesInFlightProvider>
          {probe}
          {children}
        </WritesInFlightProvider>
      </Wallet>
    );
  }
  return { wrapper: HoldsWrapper, held };
}
