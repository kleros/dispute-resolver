import { getAccount } from "@wagmi/core";
import { createContext, useCallback, useContext, useLayoutEffect, useRef } from "react";
import { useWalletSetup } from "./context";
import { isSwitchingChain } from "./switchChain";
import type { WalletSetup } from "./types";
import { useWritesInFlight } from "./writesInFlight";

/** What the page-wide guards say at one instant. */
export interface CommitGuards {
  /** Nothing holds the page, no toast is listed, and the wallet is idle with its modal closed. */
  readonly clear: boolean;
  /** The holds' generation: a commit needs the one its check began with, so no hold started or ended meanwhile. */
  readonly generation: number;
}

const ToastsListedContext = createContext<() => boolean>(() => false);

/** The shell's toast list, read at the instant of the call: a toast showing, closing or waiting for room counts. */
export const ToastsListedProvider = ToastsListedContext.Provider;

/**
 * wagmi's own status, not `useWallet`'s, which shows a connection the user starts as disconnected. The modal is
 * AppKit's, closed while AppKit is not loaded.
 */
function walletBusy(setup: WalletSetup): boolean {
  const { status } = getAccount(setup.wagmiConfig);
  if (status === "connecting" || status === "reconnecting" || isSwitchingChain(setup.wagmiConfig)) return true;
  return setup.mode === "appkit" && setup.modal.isOpen();
}

/** Reads every page-wide guard in one synchronous call, so a commit can decide in the same step it acts. */
export function useCommitGuards(): () => CommitGuards {
  const holds = useWritesInFlight();
  const toastsListed = useContext(ToastsListedContext);
  const setup = useWalletSetup();
  // The setup changes once AppKit loads: the guards read the one current at the call, not at the render.
  const currentSetup = useRef(setup);
  useLayoutEffect(() => {
    currentSetup.current = setup;
  }, [setup]);
  return useCallback(
    () => ({ clear: !holds.isHeld() && !toastsListed() && !walletBusy(currentSetup.current), generation: holds.generation() }),
    [holds, toastsListed],
  );
}
