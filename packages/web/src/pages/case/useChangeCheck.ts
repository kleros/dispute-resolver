import type { ArbitratorDispute } from "@dispute-resolver/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEvidenceLogsNow, useLookupNow, useRefreshing } from "../../data";
import { useChainNow, useNowSeconds } from "../../ui";
import { changeTitle, fundingMark, mergeFound, seenAtClose, stampKinds, type Found, type ShownDispute, type Stamps } from "./changeMarks";

const CHECK_EVERY_MS = 10 * 60 * 1000;
/** A change shows once it was due this long, so the page's own refresh after the user's own write lands first. */
const SETTLE_SECONDS = 30;
/** A reorg can move a log below the head the last read ended at, so the blocks just below it are read again. */
const REREAD_BLOCKS = 63n;

interface Pending {
  readonly visit: number;
  readonly found: Found;
  readonly stamps: Stamps;
  /** What was found when the user dismissed the bar: only a later find shows it again. */
  readonly seen: Found | null;
}

interface ChangeCheck {
  /** The bar's title while a change the page does not show is due and settled; `null` otherwise. */
  readonly title: string | null;
  /** Adds a record a check outside the timer found, as the timer's own finds are added. */
  readonly note: (record: ArbitratorDispute) => void;
  readonly dismiss: () => void;
}

/**
 * While the tab is visible, reads the record, the evidence and the round's funding every 10 minutes, until the ruling is
 * executed. It only ever shows what changed; it never reloads. Each shown dispute is a visit of its own: what an earlier
 * visit read changes nothing.
 */
export function useChangeCheck(shown: ShownDispute | null): ChangeCheck {
  const lookupNow = useLookupNow();
  const evidenceLogsNow = useEvidenceLogsNow();
  const now = useNowSeconds();
  const chainNow = useChainNow();
  // The page's own refresh after the user's own write can outlast the settle, so a kind it is reading again waits for it.
  const refreshing = { record: false, evidence: useRefreshing("evidence", shown), funding: useRefreshing("funding", shown) };
  const key = shown === null ? null : `${String(shown.chainId)}:${shown.disputeId.toString()}`;
  const [visit, setVisit] = useState({ key, number: 0 });
  if (visit.key !== key) setVisit({ key, number: visit.number + 1 });
  const [pending, setPending] = useState<Pending | null>(null);
  const page = useRef<ShownDispute | null>(null);
  const visitNow = useRef(visit.number);
  const lastCheck = useRef(0);
  const cursor = useRef<bigint | null>(null);
  /** The visit whose check is in flight, so one left unanswered never holds back the next visit's checks. */
  const checking = useRef<number | null>(null);

  useLayoutEffect(() => {
    page.current = shown;
  }, [shown]);

  useLayoutEffect(() => {
    visitNow.current = visit.number;
    lastCheck.current = Date.now();
    cursor.current = null;
  }, [visit.number]);

  const add = useCallback(
    (found: Found, at: number) => {
      const current = page.current;
      if (at !== visitNow.current || current === null) return;
      const stamp = chainNow();
      setPending((held) => {
        const kept = held?.visit === at ? held : null;
        const merged = kept === null ? found : mergeFound(kept.found, found);
        return { visit: at, found: merged, stamps: stampKinds(merged, kept, current, stamp), seen: kept?.seen ?? null };
      });
    },
    [chainNow],
  );

  const check = useCallback(() => {
    const checked = page.current;
    const at = visitNow.current;
    // A clock set back would hold the next check back by as much; the wait counts from the time it went back to instead.
    lastCheck.current = Math.min(lastCheck.current, Date.now());
    if (checked === null || document.hidden || checking.current === at || Date.now() - lastCheck.current < CHECK_EVERY_MS) return;
    checking.current = at;
    lastCheck.current = Date.now();
    const { evidence, funding } = checked;
    const from = (cursor.current ?? evidence?.newest?.blockNumber ?? evidence?.disputeBlock ?? 0n) - REREAD_BLOCKS;
    void Promise.allSettled([
      lookupNow(checked.chainId, checked.disputeId),
      evidence === null
        ? null
        : evidenceLogsNow(checked.chainId, {
            arbitrable: evidence.arbitrable,
            arbitrator: evidence.arbitrator,
            evidenceGroupId: evidence.evidenceGroupId,
            fromBlock: from > 0n ? from : 0n,
          }),
      funding?.read() ?? null,
    ]).then(([record, logs, round]) => {
      if (checking.current === at) checking.current = null;
      if (at !== visitNow.current) return;
      const scan = logs.status === "fulfilled" && logs.value?.ok === true ? logs.value.value : null;
      if (scan !== null && (cursor.current === null || scan.readTo > cursor.current)) cursor.current = scan.readTo;
      const read = round.status === "fulfilled" && round.value?.ok === true ? round.value.value : null;
      add(
        {
          record: record.status === "fulfilled" && record.value.status === "found" ? record.value.dispute : null,
          evidence: scan?.logs.at(-1) ?? null,
          funding: read === null ? null : fundingMark(read),
        },
        at,
      );
    });
  }, [add, evidenceLogsNow, lookupNow]);

  const live = pending?.visit === visit.number ? pending : null;
  const executed = shown !== null && (shown.lookup.ruled || shown.details?.ruled === true);
  const stopped = executed || live?.found.record?.ruled === true;
  useEffect(() => {
    if (!stopped) check();
  }, [check, now, stopped]);

  const note = useCallback(
    (record: ArbitratorDispute) => {
      add({ record, evidence: null, funding: null }, visitNow.current);
    },
    [add],
  );
  const settled = (stamps: Stamps) => (kind: "record" | "evidence" | "funding") => !refreshing[kind] && now - (stamps[kind] ?? now) >= SETTLE_SECONDS;
  const dismiss = () => {
    setPending((held) => (held === null ? null : { ...held, seen: seenAtClose(held.found, held.seen, settled(held.stamps)) }));
  };
  const title = shown === null || live === null ? null : changeTitle(shown.disputeId, live.found, shown, settled(live.stamps), live.seen);
  return { title, note, dismiss };
}
