import type { ArbitratorDispute } from "@dispute-resolver/core";

export type DisputeRecord = Pick<ArbitratorDispute, "lastPeriodChange" | "ruled">;

/** A later period change, or the same one with the ruling executed since. */
export function isNewer(record: DisputeRecord, than: DisputeRecord): boolean {
  return record.lastPeriodChange > than.lastPeriodChange || (record.lastPeriodChange === than.lastPeriodChange && record.ruled && !than.ruled);
}

/**
 * `answer` is newer than the record the page's details were read with (its lookup's while they are not read), and the
 * page's lookup is not newer than `answer`.
 */
export function reloadDue(answer: DisputeRecord, lookup: DisputeRecord, details: DisputeRecord | null): boolean {
  return isNewer(answer, details ?? lookup) && !isNewer(lookup, answer);
}
