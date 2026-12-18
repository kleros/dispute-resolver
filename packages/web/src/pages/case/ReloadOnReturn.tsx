import type { ArbitratorDispute } from "@dispute-resolver/core";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useLookupNow } from "../../data";
import { useCommitGuards } from "../../wallet";
import { ChangeBar } from "./ChangeBar";
import type { ShownDispute } from "./changeMarks";
import { isNewer, reloadDue } from "./recordMoved";
import { readReloadTarget, storeReloadTarget } from "./reloadTarget";
import { useChangeCheck } from "./useChangeCheck";

const BODY = "Reload the page to see it. Reloading clears what you typed or opened on this page.";

function useReloadCheck(shown: ShownDispute | null, onHeld: (answer: ArbitratorDispute) => void) {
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
      if (document.hidden) return;
      const page = current.current;
      if (page?.chainId !== checked.chainId || page.disputeId !== checked.disputeId) return;
      // It compares with the records as last rendered, so a read that lands within one task before the answer can
      // cause one reload the cache would refuse; the stored target prevents a repeat.
      if (!reloadDue(answer, page.lookup, page.details)) return;
      if (!guards.clear || guards.generation !== generation) {
        onHeld(answer);
        return;
      }
      const target = readReloadTarget(page.chainId, page.disputeId);
      if (target !== null && !isNewer(answer, target)) return;
      if (!storeReloadTarget(page.chainId, page.disputeId, answer)) return;
      window.location.reload();
    },
    [onHeld, readGuards],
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
  const { title, note, dismiss } = useChangeCheck(shown);
  const check = useReloadCheck(shown, note);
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
  return title === null ? null : (
    <ChangeBar
      title={title}
      body={BODY}
      onReload={() => {
        window.location.reload();
      }}
      onDismiss={dismiss}
    />
  );
}
