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

function useReloadCheck(shown: ShownDispute | null) {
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
      if (document.hidden || !guards.clear || guards.generation !== generation) return;
      const page = current.current;
      if (page?.chainId !== checked.chainId || page.disputeId !== checked.disputeId) return;
      // It compares with the records as last rendered, so a read that lands within one task before the answer can
      // cause one reload the cache would refuse; the stored target prevents a repeat.
      if (!reloadDue(answer, page.lookup, page.details)) return;
      const target = readReloadTarget(page.chainId, page.disputeId);
      if (target !== null && !isNewer(answer, target)) return;
      if (!storeReloadTarget(page.chainId, page.disputeId, answer)) return;
      window.location.reload();
    },
    [readGuards],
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

interface ReloadOnReturnProps {
  readonly shown: ShownDispute | null;
}

export function ReloadOnReturn({ shown }: ReloadOnReturnProps) {
  const check = useReloadCheck(shown);
  useEffect(() => {
    const onReturn = () => {
      if (!document.hidden) check();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("online", onReturn);
    };
  }, [check]);
  return null;
}
