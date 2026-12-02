import { describe, expect, it } from "vitest";
import { isNewer, reloadDue, type DisputeRecord } from "./recordMoved";

const R0: DisputeRecord = { lastPeriodChange: 1_000, ruled: false };
const R1: DisputeRecord = { lastPeriodChange: 2_000, ruled: false };
const R2: DisputeRecord = { lastPeriodChange: 3_000, ruled: false };
const R1_RULED: DisputeRecord = { lastPeriodChange: 2_000, ruled: true };

describe("isNewer", () => {
  it.each<{ readonly name: string; readonly record: DisputeRecord; readonly than: DisputeRecord; readonly newer: boolean }>([
    { name: "a later period change is newer", record: R1, than: R0, newer: true },
    { name: "an earlier period change is not newer", record: R0, than: R1, newer: false },
    { name: "the same record is not newer", record: R1, than: R1, newer: false },
    { name: "the same period change with the ruling executed since is newer", record: R1_RULED, than: R1, newer: true },
    { name: "the same period change with the ruling no longer executed is not newer", record: R1, than: R1_RULED, newer: false },
    { name: "a later period change is newer whatever the ruling flag says", record: R2, than: R1_RULED, newer: true },
  ])("$name", ({ record, than, newer }) => {
    expect(isNewer(record, than)).toBe(newer);
  });
});

describe("reloadDue", () => {
  it.each<{ readonly name: string; readonly answer: DisputeRecord; readonly lookup: DisputeRecord; readonly details: DisputeRecord | null; readonly due: boolean }>([
    { name: "an answer newer than the page's lookup and details is due", answer: R1, lookup: R0, details: R0, due: true },
    { name: "an answer equal to the page's record is not due", answer: R0, lookup: R0, details: R0, due: false },
    { name: "an answer older than the page's record is not due", answer: R0, lookup: R1, details: R1, due: false },
    { name: "an answer equal to a lookup that is ahead of the details is due", answer: R1, lookup: R1, details: R0, due: true },
    { name: "an answer between the details and a lookup ahead of it is not due", answer: R1, lookup: R2, details: R0, due: false },
    { name: "an answer that only executes the ruling the page shows unexecuted is due", answer: R1_RULED, lookup: R1, details: R1, due: true },
    { name: "without details read, an answer newer than the lookup is due", answer: R1, lookup: R0, details: null, due: true },
    { name: "without details read, an answer equal to the lookup is not due", answer: R0, lookup: R0, details: null, due: false },
  ])("$name", ({ answer, lookup, details, due }) => {
    expect(reloadDue(answer, lookup, details)).toBe(due);
  });
});
