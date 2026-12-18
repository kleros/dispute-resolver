import type { Address, ArbitratorDispute, RoundFunding } from "@dispute-resolver/core";
import type { ShownFunding } from "../../data";
import { periodLabel } from "../../ui";
import { isNewer, reloadDue } from "./recordMoved";

export interface LogPlace {
  readonly blockNumber: bigint;
  readonly logIndex: number;
}

export interface FundingMark {
  readonly round: bigint;
  /** Every contribution of the round, all rulings together. */
  readonly total: bigint;
  /** How many rulings are fully funded. */
  readonly funded: number;
}

/** What checks read: the record, the newest Evidence log and the round's funding; `null` where none was read. */
export interface Found {
  readonly record: ArbitratorDispute | null;
  readonly evidence: LogPlace | null;
  readonly funding: FundingMark | null;
}

/** The evidence list the page shows, of the Dispute event's evidence group. */
interface ShownEvidence {
  readonly arbitrable: Address;
  readonly arbitrator: Address;
  readonly evidenceGroupId: bigint;
  readonly disputeBlock: bigint;
  readonly newest: LogPlace | null;
}

export interface ShownDispute {
  readonly chainId: number;
  readonly disputeId: bigint;
  readonly lookup: ArbitratorDispute;
  readonly details: ArbitratorDispute | null;
  /** `null` while the page shows no evidence list. */
  readonly evidence: ShownEvidence | null;
  /** `null` while the page shows no crowdfunding cards. */
  readonly funding: ShownFunding | null;
}

const KINDS = ["record", "evidence", "funding"] as const;
type ChangeKind = (typeof KINDS)[number];
/** Chain time at which each kind found was stamped. */
export type Stamps = Readonly<Partial<Record<ChangeKind, number>>>;

export function later(log: LogPlace, than: LogPlace): boolean {
  return log.blockNumber === than.blockNumber ? log.logIndex > than.logIndex : log.blockNumber > than.blockNumber;
}

export function fundingMark({ round, contributions, fundedRulings }: RoundFunding): FundingMark {
  return { round, total: contributions.reduce((sum, { amount }) => sum + amount, 0n), funded: fundedRulings.length };
}

function grew(found: FundingMark, shown: FundingMark): boolean {
  return found.round === shown.round && (found.total > shown.total || found.funded > shown.funded);
}

/** Whether `found` holds a `kind` later than `seen` holds, by the order `mergeFound` keeps. */
function beyond(kind: ChangeKind, found: Found, seen: Found): boolean {
  if (kind === "record") return found.record !== null && (seen.record === null || isNewer(found.record, seen.record));
  if (kind === "evidence") return found.evidence !== null && (seen.evidence === null || later(found.evidence, seen.evidence));
  return found.funding !== null && (seen.funding === null || found.funding.round > seen.funding.round || grew(found.funding, seen.funding));
}

/**
 * The kinds of `found` the page does not show yet, in the order the bar names them. With `seen`, what was pending when the
 * user closed the bar, only kinds later than it are due.
 */
export function dueKinds(found: Found, page: ShownDispute, seen: Found | null = null): ChangeKind[] {
  const kinds: ChangeKind[] = [];
  if (found.record !== null && reloadDue(found.record, page.lookup, page.details)) kinds.push("record");
  const { evidence, funding } = page;
  if (found.evidence !== null && evidence !== null && (evidence.newest === null || later(found.evidence, evidence.newest))) kinds.push("evidence");
  if (found.funding !== null && funding !== null && grew(found.funding, fundingMark(funding.shown))) kinds.push("funding");
  return seen === null ? kinds : kinds.filter((kind) => beyond(kind, found, seen));
}

/** What the bar was closed on: each kind it could `show` at the press; a kind it could not show yet keeps what `seen` held. */
export function seenAtClose(found: Found, seen: Found | null, show: (kind: ChangeKind) => boolean): Found {
  return {
    record: show("record") ? found.record : (seen?.record ?? null),
    evidence: show("evidence") ? found.evidence : (seen?.evidence ?? null),
    funding: show("funding") ? found.funding : (seen?.funding ?? null),
  };
}

function combine<T>(a: T | null, b: T | null, merge: (a: T, b: T) => T): T | null {
  if (a === null) return b;
  return b === null ? a : merge(a, b);
}

function mergeFunding(a: FundingMark, b: FundingMark): FundingMark {
  if (a.round !== b.round) return a.round > b.round ? a : b;
  return { round: a.round, total: a.total > b.total ? a.total : b.total, funded: Math.max(a.funded, b.funded) };
}

/** What two checks found together: `null` never replaces a find, and the newer of two finds is kept. */
export function mergeFound(a: Found, b: Found): Found {
  return {
    record: combine(a.record, b.record, (kept, next) => (isNewer(next, kept) ? next : kept)),
    evidence: combine(a.evidence, b.evidence, (kept, next) => (later(next, kept) ? next : kept)),
    funding: combine(a.funding, b.funding, mergeFunding),
  };
}

function recordTitle(id: string, record: ArbitratorDispute, page: ShownDispute): string {
  if (record.ruled && !(page.details ?? page.lookup).ruled) return `The ruling of dispute ${id} was executed`;
  const label = periodLabel(record.period);
  return label === null ? `Dispute ${id} changed` : `Dispute ${id} is now in the ${label} period`;
}

/**
 * Stamps each kind `found` holds: a kind already due in `held` keeps its stamp, any other is stamped `now`, so the user's
 * own write found while another change shows settles as a first find does.
 */
export function stampKinds(found: Found, held: { readonly found: Found; readonly stamps: Stamps; readonly seen?: Found | null } | null, page: ShownDispute, now: number): Stamps {
  const due = held === null ? [] : dueKinds(held.found, page, held.seen);
  return Object.fromEntries(KINDS.filter((kind) => found[kind] !== null).map((kind) => [kind, (due.includes(kind) ? held?.stamps[kind] : undefined) ?? now]));
}

/** The bar's title for the first change due that `settled` lets show; `null` when none is. */
export function changeTitle(disputeId: bigint, found: Found, page: ShownDispute, settled: (kind: ChangeKind) => boolean, seen: Found | null = null): string | null {
  const id = disputeId.toString();
  const first = dueKinds(found, page, seen).find(settled);
  if (first === "record" && found.record !== null) return recordTitle(id, found.record, page);
  if (first === "evidence") return `New evidence was submitted to dispute ${id}`;
  if (first === "funding") return `The appeal funding of dispute ${id} changed`;
  return null;
}
