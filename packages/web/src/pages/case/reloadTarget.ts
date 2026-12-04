import { z } from "@dispute-resolver/core";
import type { DisputeRecord } from "./recordMoved";

const recordSchema = z.object({ lastPeriodChange: z.number(), ruled: z.boolean() });

function storageKey(chainId: number, disputeId: bigint): string {
  return `dr-reload-target:${String(chainId)}:${disputeId.toString()}`;
}

/** The record the page last reloaded for; `null` when none is stored or the storage cannot be read. */
export function readReloadTarget(chainId: number, disputeId: bigint): DisputeRecord | null {
  try {
    const text = window.sessionStorage.getItem(storageKey(chainId, disputeId));
    return text === null ? null : recordSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Whether the record is stored. */
export function storeReloadTarget(chainId: number, disputeId: bigint, record: DisputeRecord): boolean {
  try {
    window.sessionStorage.setItem(storageKey(chainId, disputeId), JSON.stringify({ lastPeriodChange: record.lastPeriodChange, ruled: record.ruled }));
    return true;
  } catch {
    return false;
  }
}
