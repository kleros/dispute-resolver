import type { ArbitratorDispute, RoundFunding } from "@dispute-resolver/core";
import { describe, expect, it } from "vitest";
import { testFoundLookup } from "../../test/data";
import { changeTitle, dueKinds, later, mergeFound, seenAtClose, stampKinds, type Found, type FundingMark, type LogPlace, type ShownDispute } from "./changeMarks";

const RECORD = testFoundLookup({ period: 3 }).dispute;
const NOTHING: Found = { record: null, evidence: null, funding: null };

function moved(from: ArbitratorDispute, changes: Partial<ArbitratorDispute> = {}): ArbitratorDispute {
  return { ...from, lastPeriodChange: from.lastPeriodChange + 600, ...changes };
}

function place(blockNumber: bigint, logIndex = 0): LogPlace {
  return { blockNumber, logIndex };
}

function funding(round: bigint, amounts: readonly bigint[], funded: readonly bigint[] = []): RoundFunding {
  return { round, contributions: amounts.map((amount, index) => ({ ruling: BigInt(index + 1), amount })), fundedRulings: funded };
}

function mark(round: bigint, total: bigint, funded = 0): FundingMark {
  return { round, total, funded };
}

const LIST: NonNullable<ShownDispute["evidence"]> = {
  arbitrable: RECORD.arbitrated,
  arbitrator: RECORD.arbitrated,
  evidenceGroupId: 3n,
  disputeBlock: 10n,
  newest: place(100n, 1),
};

function page(overrides: Partial<ShownDispute> = {}): ShownDispute {
  const shown = funding(1n, [3n, 4n], [1n]);
  return { chainId: 1, disputeId: 5n, lookup: RECORD, details: RECORD, evidence: LIST, funding: { shown, read: () => Promise.resolve({ ok: true, value: shown }) }, ...overrides };
}

describe("change marks: later", () => {
  it("a log in a later block, or later in the same block, is later; the same place is not", () => {
    expect(later(place(101n), place(100n, 5))).toBe(true);
    expect(later(place(100n, 2), place(100n, 1))).toBe(true);
    expect(later(place(100n, 1), place(100n, 1))).toBe(false);
    expect(later(place(99n, 9), place(100n))).toBe(false);
  });
});

describe("change marks: what is due against the page", () => {
  it("nothing found is never due", () => {
    expect(dueKinds(NOTHING, page())).toEqual([]);
  });

  it("a record is due exactly when a reload for it would be", () => {
    expect(dueKinds({ ...NOTHING, record: moved(RECORD) }, page())).toEqual(["record"]);
    expect(dueKinds({ ...NOTHING, record: RECORD }, page())).toEqual([]);
    expect(dueKinds({ ...NOTHING, record: moved(RECORD) }, page({ lookup: moved(RECORD, { lastPeriodChange: RECORD.lastPeriodChange + 1200 }) }))).toEqual([]);
  });

  it("a log is due when it is later than the page's newest, or the page's list is empty, and never while the page shows no list", () => {
    expect(dueKinds({ ...NOTHING, evidence: place(100n, 2) }, page())).toEqual(["evidence"]);
    expect(dueKinds({ ...NOTHING, evidence: place(100n, 1) }, page())).toEqual([]);
    expect(dueKinds({ ...NOTHING, evidence: place(50n) }, page({ evidence: { ...LIST, newest: null } }))).toEqual(["evidence"]);
    expect(dueKinds({ ...NOTHING, evidence: place(500n) }, page({ evidence: null }))).toEqual([]);
  });

  it("funding is due when the page's round has more contributed or more rulings funded, and never for another round or a page without cards", () => {
    expect(dueKinds({ ...NOTHING, funding: mark(1n, 8n, 1) }, page())).toEqual(["funding"]);
    expect(dueKinds({ ...NOTHING, funding: mark(1n, 7n, 2) }, page())).toEqual(["funding"]);
    expect(dueKinds({ ...NOTHING, funding: mark(1n, 7n, 1) }, page())).toEqual([]);
    expect(dueKinds({ ...NOTHING, funding: mark(2n, 90n, 2) }, page())).toEqual([]);
    expect(dueKinds({ ...NOTHING, funding: mark(1n, 90n, 2) }, page({ funding: null }))).toEqual([]);
  });

  it("every due kind is listed, the record first, then the evidence, then the funding", () => {
    expect(dueKinds({ record: moved(RECORD), evidence: place(200n), funding: mark(1n, 9n, 1) }, page())).toEqual(["record", "evidence", "funding"]);
  });
});

describe("change marks: after the bar was closed", () => {
  const CLOSED: Found = { record: moved(RECORD), evidence: place(200n), funding: mark(1n, 8n, 1) };

  it("what the bar was closed on is not due again", () => {
    expect(dueKinds(CLOSED, page(), CLOSED)).toEqual([]);
  });

  it("a newer record, a later log, more contributed or more rulings funded is due again", () => {
    expect(dueKinds({ ...CLOSED, record: moved(moved(RECORD)) }, page(), CLOSED)).toEqual(["record"]);
    expect(dueKinds({ ...CLOSED, record: { ...moved(RECORD), ruled: true } }, page(), CLOSED)).toEqual(["record"]);
    expect(dueKinds({ ...CLOSED, evidence: place(200n, 1) }, page(), CLOSED)).toEqual(["evidence"]);
    expect(dueKinds({ ...CLOSED, funding: mark(1n, 9n, 1) }, page(), CLOSED)).toEqual(["funding"]);
    expect(dueKinds({ ...CLOSED, funding: mark(1n, 8n, 2) }, page(), CLOSED)).toEqual(["funding"]);
  });

  it("a kind the bar was closed without is due when found", () => {
    expect(dueKinds({ ...NOTHING, record: moved(RECORD), evidence: place(200n) }, page(), { ...NOTHING, record: moved(RECORD) })).toEqual(["evidence"]);
  });

  it("a later find of a kind the bar was closed on is stamped now, so it settles before it shows, as a first find does", () => {
    const held = { found: CLOSED, stamps: { record: 10, evidence: 10, funding: 10 }, seen: CLOSED };
    expect(stampKinds({ ...CLOSED, evidence: place(300n) }, held, page(), 50)).toEqual({ record: 50, evidence: 50, funding: 50 });
  });

  it("the title names the first change later than what the bar was closed on", () => {
    expect(changeTitle(5n, { ...CLOSED, evidence: place(300n) }, page(), () => true, CLOSED)).toBe("New evidence was submitted to dispute 5");
    expect(changeTitle(5n, CLOSED, page(), () => true, CLOSED)).toBeNull();
  });

  it("funding of a round later than the one the bar was closed on is due once it is more than the page shows", () => {
    const shown = funding(2n, [1n]);
    const roundTwo = page({ funding: { shown, read: () => Promise.resolve({ ok: true, value: shown }) } });
    expect(dueKinds({ ...CLOSED, funding: mark(2n, 2n) }, roundTwo, CLOSED)).toEqual(["funding"]);
  });

  it("closing records each kind the bar could show at the press, and keeps what was recorded before for a kind still settling", () => {
    const before: Found = { ...NOTHING, evidence: place(150n) };
    expect(seenAtClose(CLOSED, before, (kind) => kind === "funding")).toEqual({ record: null, evidence: place(150n), funding: mark(1n, 8n, 1) });
    expect(seenAtClose(CLOSED, null, () => true)).toEqual(CLOSED);
  });
});

describe("change marks: merging what checks found", () => {
  it("nothing found never overwrites what an earlier check found", () => {
    const found: Found = { record: moved(RECORD), evidence: place(200n), funding: mark(1n, 9n) };
    expect(mergeFound(found, NOTHING)).toEqual(found);
    expect(mergeFound(NOTHING, found)).toEqual(found);
  });

  it("the newer record and the later log are kept, whichever check found them", () => {
    const older: Found = { ...NOTHING, record: moved(RECORD), evidence: place(200n, 3) };
    const newer: Found = { ...NOTHING, record: moved(moved(RECORD)), evidence: place(201n) };
    expect(mergeFound(older, newer)).toEqual(newer);
    expect(mergeFound(newer, older)).toEqual(newer);
  });

  it("an executed ruling of the same period change is newer", () => {
    const executed = { ...RECORD, ruled: true };
    expect(mergeFound({ ...NOTHING, record: executed }, { ...NOTHING, record: RECORD }).record).toEqual(executed);
  });

  it("funding of one round keeps the larger of each, and of two rounds the later round", () => {
    expect(mergeFound({ ...NOTHING, funding: mark(1n, 9n, 0) }, { ...NOTHING, funding: mark(1n, 5n, 2) }).funding).toEqual(mark(1n, 9n, 2));
    expect(mergeFound({ ...NOTHING, funding: mark(2n, 1n) }, { ...NOTHING, funding: mark(1n, 9n, 2) }).funding).toEqual(mark(2n, 1n));
  });
});

describe("change marks: when each kind was found", () => {
  const DUE: Found = { record: null, evidence: place(200n), funding: mark(1n, 9n) };

  it("each kind found for the first time is stamped now, and a kind not found gets no stamp", () => {
    expect(stampKinds(DUE, null, page(), 50)).toEqual({ evidence: 50, funding: 50 });
  });

  it("a kind already due keeps its stamp, while a kind newly found is stamped now, so the user's own write found beside a shown change still settles", () => {
    const held = { found: { ...NOTHING, funding: mark(1n, 9n) }, stamps: { funding: 10 } };
    expect(stampKinds({ ...DUE, record: moved(RECORD) }, held, page(), 50)).toEqual({ record: 50, evidence: 50, funding: 10 });
  });

  it("a kind the page has caught up with is stamped again when found again", () => {
    const held = { found: { ...NOTHING, evidence: place(100n, 1) }, stamps: { evidence: 10 } };
    expect(stampKinds({ ...NOTHING, evidence: place(200n) }, held, page(), 50)).toEqual({ evidence: 50 });
  });
});

describe("change marks: the bar's title", () => {
  const always = () => true;

  it("names the first change due: an executed ruling, a new period, an unknown change, then evidence, then funding", () => {
    const evidenceAndFunding: Found = { record: null, evidence: place(200n), funding: mark(1n, 9n) };
    expect(changeTitle(5n, { ...evidenceAndFunding, record: moved(RECORD, { period: 4, ruled: true }) }, page(), always)).toBe("The ruling of dispute 5 was executed");
    expect(changeTitle(5n, { ...evidenceAndFunding, record: moved(RECORD, { period: 0 }) }, page(), always)).toBe("Dispute 5 is now in the Evidence period");
    expect(changeTitle(5n, { ...evidenceAndFunding, record: moved(RECORD, { period: 7 as ArbitratorDispute["period"] }) }, page(), always)).toBe("Dispute 5 changed");
    expect(changeTitle(5n, evidenceAndFunding, page(), always)).toBe("New evidence was submitted to dispute 5");
    expect(changeTitle(5n, { ...NOTHING, funding: mark(1n, 9n) }, page(), always)).toBe("The appeal funding of dispute 5 changed");
    expect(changeTitle(5n, NOTHING, page(), always)).toBeNull();
  });

  it("skips a due change that may not show yet, and names none while no due change may", () => {
    const evidenceAndFunding: Found = { record: null, evidence: place(200n), funding: mark(1n, 9n) };
    expect(changeTitle(5n, evidenceAndFunding, page(), (kind) => kind !== "evidence")).toBe("The appeal funding of dispute 5 changed");
    expect(changeTitle(5n, evidenceAndFunding, page(), () => false)).toBeNull();
  });
});
