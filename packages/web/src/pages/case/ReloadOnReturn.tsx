import type { ArbitratorDispute } from "@dispute-resolver/core";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useLookupNow } from "../../data";
import { useCommitGuards } from "../../wallet";
import { isNewer, reloadDue } from "./recordMoved";
import { readReloadTarget, storeReloadTarget } from "./reloadTarget";

export interface ShownDispute {
  readonly chainId: number;
  readonly disputeId: bigint;
  readonly lookup: ArbitratorDispute;
  readonly details: ArbitratorDispute | null;
}

function reloadDocument(): void {
  window.location.reload();
}

function pageVisible(): boolean {
  return !document.hidden;
}

function useReloadCheck(shown: ShownDispute | null, reload: () => void) {
  const lookupNow = useLookupNow();
  const readGuards = useCommitGuards();
  const current = useRef<ShownDispute | null>(null);
  const inFlight = useRef(new Set<string>());

  useLayoutEffect(() => {
    current.current = shown;
    return () => {
      current.current = null;
    };
  }, [shown]);

  // One synchronous step from the guards to the reload() call, so nothing can start between them.
  const commit = useCallback(
    (checked: ShownDispute, answer: ArbitratorDispute, generation: number) => {
      const guards = readGuards();
      if (!pageVisible() || !guards.clear || guards.generation !== generation) return;
      const page = current.current;
      if (page?.chainId !== checked.chainId || page.disputeId !== checked.disputeId) return;
      // It compares with the records as last rendered, so a read that lands within one task before the answer can
      // cause one reload the cache would refuse; the stored target prevents a repeat.
      if (!reloadDue(answer, page.lookup, page.details)) return;
      const target = readReloadTarget(page.chainId, page.disputeId);
      if (target !== null && !isNewer(answer, target)) return;
      if (!storeReloadTarget(page.chainId, page.disputeId, answer)) return;
      reload();
    },
    [readGuards, reload],
  );

  const check = useCallback(() => {
    const checked = current.current;
    if (checked === null) return;
    const key = `${String(checked.chainId)}:${checked.disputeId.toString()}`;
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    const { generation } = readGuards();
    void lookupNow(checked.chainId, checked.disputeId)
      .then(
        (answer) => {
          if (answer.status === "found") commit(checked, answer.dispute, generation);
        },
        // A lookup that throws is a failed check, as one that answers unavailable is.
        () => undefined,
      )
      .finally(() => {
        inFlight.current.delete(key);
      });
  }, [commit, lookupNow, readGuards]);

  return check;
}

/** Apart from the check, so another trigger can call the same check. */
function useReturnTriggers(check: () => void): void {
  useEffect(() => {
    const onReturn = () => {
      if (pageVisible()) check();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("online", onReturn);
    };
  }, [check]);
}

interface ReloadOnReturnProps {
  readonly shown: ShownDispute | null;
  /** The browser's reload by default; jsdom's cannot be replaced, so tests pass their own. */
  readonly reload?: () => void;
}

export function ReloadOnReturn({ shown, reload = reloadDocument }: ReloadOnReturnProps) {
  const check = useReloadCheck(shown, reload);
  useReturnTriggers(check);
  return null;
}
