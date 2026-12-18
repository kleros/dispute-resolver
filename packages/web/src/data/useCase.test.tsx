import * as core from "@dispute-resolver/core";
import type { Address, DisputeEventResult, DisputeReads, EvidenceList, FamilyDetection, MetaEvidenceResult, Outcome, Period } from "@dispute-resolver/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import { numberToHex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  caseDispute,
  createTestDeps,
  createTestQueryClient,
  dataWrapper,
  deferred,
  testCourt,
  testDetails,
  testDisputeEvent,
  testEvidenceList,
  testFamily,
  testFoundLookup,
  testOkMetaEvidence,
  type RpcHandler,
} from "../test/data";
import { useChainClockOffset } from "./chainTime";
import { queryKeys } from "./queryKeys";
import type { CaseData, CaseDispute, CoreDeps, ShownFunding } from "./types";
import { useCase } from "./useCase";
import { useCaseRefresh } from "./useCaseRefresh";

vi.mock("@dispute-resolver/core", async (importOriginal) => (await import("../test/data/mockCoreReads")).mockCoreReads(importOriginal));

const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";
const EVIDENCE = testEvidenceList();
const FOUND_EVENT: Outcome<DisputeEventResult> = { ok: true, value: testDisputeEvent() };

const APPEAL_INFO = { ok: true, value: { appealCost: 1_000n, appealPeriodStart: 1_700_000_000, appealPeriodEnd: 4_000_000_000 } } as const;
const UNKNOWN_SESSION = { code: "not-found", message: "The governor session is unknown: the dispute's Dispute event was not read." } as const;

const escrowFamily: FamilyDetection = testFamily({
  family: "escrow-v1",
  writeFamily: "escrow-v1",
  capabilities: { localId: "disputeIDtoTransactionID", evidence: { kind: "local-id" }, appeal: { kind: "escrow-pay-cost" }, withdraw: { kind: "none" } },
});

const viewOnlyFamily: FamilyDetection = testFamily({
  family: "view-only",
  writeFamily: "view-only",
  capabilities: { localId: "none", evidence: { kind: "none" }, appeal: { kind: "none" }, withdraw: { kind: "none" } },
});

const governorFamily: FamilyDetection = testFamily({
  family: "governor",
  writeFamily: "governor",
  capabilities: { localId: "none", evidence: { kind: "none" }, appeal: { kind: "governor" }, withdraw: { kind: "governor" } },
});

function programReads(period: Period = 0, ruled = false): void {
  const lookup = testFoundLookup({ period, ruled });
  vi.mocked(core.lookupDispute).mockResolvedValue(lookup);
  vi.mocked(core.detectFamily).mockResolvedValue(testFamily());
  vi.mocked(core.loadMetaEvidence).mockResolvedValue(testOkMetaEvidence());
  vi.mocked(core.readDisputeEvent).mockResolvedValue(FOUND_EVENT);
  vi.mocked(core.loadEvidence).mockResolvedValue({ ok: true, value: EVIDENCE });
  vi.mocked(core.listCourts).mockResolvedValue({ ok: true, value: [testCourt()] });
  vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) =>
    Promise.resolve(
      testDetails(
        { status: "found", ...found },
        {
          appealDecisions: { ok: true, value: period >= 3 ? [{ blockNumber: 500n, appealedAt: 1_700_000_100 }] : [] },
          appealInfo: period >= 3 ? APPEAL_INFO : null,
        },
      ),
    ),
  );
  vi.mocked(core.readMultipliers).mockResolvedValue({
    ok: true,
    value: { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n },
  });
  vi.mocked(core.readRoundFunding).mockImplementation((_context, round) => Promise.resolve({ ok: true, value: { round, contributions: [], fundedRulings: [] } }));
  vi.mocked(core.readWithdrawable).mockResolvedValue({ status: "nothing" });
  vi.mocked(core.readExecutedRuling).mockResolvedValue({ status: "executed", ruling: 2n });
}

function renderCase(disputeId: bigint | null, options: { readonly deps?: CoreDeps; readonly account?: Address; readonly client?: QueryClient } = {}) {
  const wrapper = dataWrapper({ deps: options.deps ?? createTestDeps(), client: options.client });
  return renderHook(({ id }: { id: bigint | null }) => useCase(1, id, options.account), { wrapper, initialProps: { id: disputeId } });
}

async function settledCase(result: { readonly current: CaseData }): Promise<CaseDispute> {
  await waitFor(() => {
    const current = caseDispute(result.current);
    expect(current.view.status).not.toBe("loading");
    expect(current.decision.status).not.toBe("loading");
    expect(current.appealPanel.status).not.toBe("loading");
    expect(current.evidence.status).not.toBe("loading");
  });
  return caseDispute(result.current);
}

function shownFunding(data: CaseData): ShownFunding | null {
  if (data.status !== "dispute") throw new Error("expected a dispute");
  return data.roundFunding;
}

beforeEach(() => {
  vi.clearAllMocks();
  programReads();
});

describe("useCase", () => {
  it("reads nothing without a dispute ID", () => {
    const { result } = renderCase(null);
    expect(result.current).toEqual({ status: "no-id", chainId: 1 });
    expect(core.lookupDispute).not.toHaveBeenCalled();
  });

  it("brings every section of a found dispute to ready", async () => {
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.view).toMatchObject({ status: "ready", value: { exists: true, period: 0, numberOfVotes: { ok: true, value: 3 } } });
    expect(current.family).toEqual({ status: "ready", value: testFamily() });
    expect(current.evidence).toEqual({ status: "ready", value: EVIDENCE });
    expect(current.appealPanel).toEqual({ status: "ready", value: { kind: "hidden" } });
    expect(current.decision).toEqual({ status: "ready", value: { kind: "none" } });
    expect(current.write.status).toBe("ready");
    expect(core.loadEvidence).toHaveBeenCalledWith(expect.objectContaining({ evidenceGroupId: 3n, arbitrable: testFoundLookup().binding.arbitrated }));
    expect(core.readDisputeDetails).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 1 }),
      expect.objectContaining({ binding: testFoundLookup().binding }),
      testFamily(),
      100n,
    );
  });

  it("takes the write context's binding from the arbitrator, whatever the meta-evidence says", async () => {
    vi.mocked(core.loadMetaEvidence).mockResolvedValue(testOkMetaEvidence({ aliases: { "0x2222222222222222222222222222222222222222": "Attacker" } }));
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.write).toMatchObject({ status: "ready", value: { binding: testFoundLookup().binding, localId: { kind: "local-id", value: 7n } } });
    expect(core.loadMetaEvidence).toHaveBeenCalledWith(expect.objectContaining({ arbitrable: testFoundLookup().binding.arbitrated, budgetMs: core.CASE_PAGE_BUDGET_MS }));
  });

  it("shows the not-found state for a nonexistent ID and reads nothing else", async () => {
    vi.mocked(core.lookupDispute).mockResolvedValue({ status: "not-found" });
    const { result } = renderCase(99n);
    await waitFor(() => {
      expect(caseDispute(result.current).view).toEqual({ status: "ready", value: { exists: false, reason: "not-found" } });
    });
    const current = caseDispute(result.current);
    expect(current.family).toMatchObject({ status: "unavailable", error: { code: "not-found" } });
    expect(current.appealPanel.status).toBe("unavailable");
    expect(core.detectFamily).not.toHaveBeenCalled();
    expect(core.loadMetaEvidence).not.toHaveBeenCalled();
  });

  it("shows nothing of the previous dispute while a new ID's lookup runs", async () => {
    const { result, rerender } = renderCase(1n);
    await settledCase(result);
    vi.mocked(core.lookupDispute).mockReturnValue(new Promise(() => undefined));
    rerender({ id: 2n });
    const current = caseDispute(result.current);
    expect(current.disputeId).toBe(2n);
    for (const section of [current.lookup, current.view, current.family, current.metaEvidence, current.evidence, current.appealPanel, current.decision, current.write]) {
      expect(section).toEqual({ status: "loading" });
    }
  });

  it("degrades only the appeal panel and the write context when family detection fails", async () => {
    vi.mocked(core.detectFamily).mockRejectedValue(new Error("eth_getCode failed"));
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.family).toEqual({ status: "unavailable", error: { code: "rpc-error", message: "The request failed." } });
    expect(core.detectFamily).toHaveBeenCalledTimes(2);
    expect(core.readDisputeDetails).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, 100n);
    expect(current.view).toMatchObject({ status: "ready", value: { exists: true, family: { ok: false } } });
    expect(current.appealPanel).toMatchObject({ status: "unavailable", error: { message: "The request failed." } });
    expect(current.write.status).toBe("unavailable");
    expect(current.evidence.status).toBe("ready");
  });

  it("explains the missing Dispute event in the evidence section and reads the details without its block", async () => {
    vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: { status: "not-found" } });
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.evidence).toMatchObject({ status: "unavailable", error: { code: "not-found" } });
    expect(core.loadEvidence).not.toHaveBeenCalled();
    expect(core.readDisputeDetails).toHaveBeenCalledWith(expect.anything(), expect.anything(), testFamily(), null);
    expect(current.view.status).toBe("ready");
  });

  it("degrades the evidence section with the reason of a failed Dispute-event scan", async () => {
    const error = { code: "rpc-error", message: "getLogs refused" } as const;
    vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: false, error });
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.disputeEvent).toEqual({ status: "unavailable", error });
    expect(current.evidence).toEqual({ status: "unavailable", error });
    expect(core.loadEvidence).not.toHaveBeenCalled();
    expect(current.view.status).toBe("ready");
  });

  it("degrades the appeal cards, not the rest of the page, when the meta-evidence fails to load", async () => {
    programReads(3);
    const failed: MetaEvidenceResult = { status: "failed", reason: "not-json", error: { code: "invalid-data", message: "The meta-evidence is not JSON." } };
    vi.mocked(core.loadMetaEvidence).mockResolvedValue(failed);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(current.metaEvidence).toEqual({ status: "ready", value: failed });
    expect(current.appealPanel).toEqual({ status: "unavailable", error: failed.error });
    expect(current.view).toMatchObject({ status: "ready", value: { exists: true } });
    expect(current.evidence.status).toBe("ready");
  });

  it("scans the current round's funding from the round's start block in the appeal period", async () => {
    programReads(3);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(core.readRoundFunding).toHaveBeenCalledWith(expect.objectContaining({ localId: { kind: "local-id", value: 7n } }), 1n, 500n);
    expect(core.readMultipliers).toHaveBeenCalledTimes(1);
    expect(core.readWithdrawable).not.toHaveBeenCalled();
    expect(current.appealPanel).toMatchObject({ status: "ready", value: { kind: "crowdfunding" } });
    expect(current.write.status).toBe("ready");
    expect(current.appealDecisions).toEqual({ status: "ready", value: [{ blockNumber: 500n, appealedAt: 1_700_000_100 }] });
  });

  it("the write context re-reads the appeal cost from the arbitrator on the page chain's read client", async () => {
    programReads(3);
    vi.mocked(core.detectFamily).mockResolvedValue(escrowFamily);
    vi.mocked(core.readAppealCost).mockResolvedValue({ ok: true, value: 2_000n });
    const deps = createTestDeps();
    const { result } = renderCase(1n, { deps });
    const current = await settledCase(result);
    if (current.write.status !== "ready") throw new Error("The write context is not ready.");
    expect(core.readAppealCost).not.toHaveBeenCalled();

    await expect(current.write.value.readAppealCost()).resolves.toEqual({ ok: true, value: 2_000n });
    expect(core.readAppealCost).toHaveBeenCalledTimes(1);
    const [context, binding] = vi.mocked(core.readAppealCost).mock.calls[0] ?? [];
    expect(context?.client).toBe(deps.getReadClient(1));
    expect(binding).toEqual(testFoundLookup().binding);
  });

  it("never scans an arbitrable that does not crowdfund for funding", async () => {
    programReads(3);
    vi.mocked(core.detectFamily).mockResolvedValue(escrowFamily);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(core.readRoundFunding).not.toHaveBeenCalled();
    expect(core.readMultipliers).not.toHaveBeenCalled();
    expect(current.appealPanel).toMatchObject({ status: "ready", value: { kind: "escrow-appeal" } });
  });

  it("reads the connected account's withdrawable amount over every round in execution", async () => {
    programReads(4);
    const { result } = renderCase(1n, { account: ACCOUNT });
    const current = await settledCase(result);
    expect(core.readWithdrawable).toHaveBeenCalledWith(expect.objectContaining({ binding: testFoundLookup().binding }), {
      beneficiary: ACCOUNT,
      rounds: [0n, 1n],
      roundStartBlocks: [100n, 500n],
    });
    expect(core.readMultipliers).not.toHaveBeenCalled();
    expect(current.appealPanel).toEqual({ status: "ready", value: { kind: "withdraw", state: { status: "nothing" }, noun: "answer" } });
  });

  it("reads a governor's withdrawable amount again for the session of a Dispute event that recovers", async () => {
    programReads(4);
    vi.mocked(core.detectFamily).mockResolvedValue(governorFamily);
    vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: false, error: { code: "rpc-error", message: "getLogs refused" } });
    vi.mocked(core.readWithdrawable).mockImplementation((context) =>
      Promise.resolve(context.evidenceGroupId === undefined ? { status: "unavailable", error: UNKNOWN_SESSION } : { status: "nothing" }),
    );
    const client = createTestQueryClient();
    const { result } = renderCase(1n, { account: ACCOUNT, client });
    const failed = await settledCase(result);
    expect(failed.appealPanel).toEqual({ status: "ready", value: { kind: "withdraw", state: { status: "unavailable", error: UNKNOWN_SESSION }, noun: "list" } });

    vi.mocked(core.readDisputeEvent).mockResolvedValue(FOUND_EVENT);
    await act(() => client.invalidateQueries({ queryKey: queryKeys.disputeEvent(1, 1n, testFoundLookup().binding.arbitrated) }));
    await waitFor(() => {
      expect(caseDispute(result.current).appealPanel).toEqual({ status: "ready", value: { kind: "withdraw", state: { status: "nothing" }, noun: "list" } });
    });
    expect(core.readWithdrawable).toHaveBeenLastCalledWith(expect.objectContaining({ family: governorFamily, evidenceGroupId: 3n }), {
      beneficiary: ACCOUNT,
      rounds: [0n, 1n],
      roundStartBlocks: [100n, 500n],
    });
  });

  it("reads a governor's round funding again for the session of a Dispute event that recovers", async () => {
    programReads(3);
    vi.mocked(core.detectFamily).mockResolvedValue(governorFamily);
    vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: false, error: { code: "rpc-error", message: "getLogs refused" } });
    vi.mocked(core.readRoundFunding).mockImplementation((context, round) =>
      Promise.resolve(context.evidenceGroupId === undefined ? { ok: false, error: UNKNOWN_SESSION } : { ok: true, value: { round, contributions: [], fundedRulings: [] } }),
    );
    const client = createTestQueryClient();
    const { result } = renderCase(1n, { client });
    const failed = await settledCase(result);
    expect(failed.appealPanel).toEqual({ status: "ready", value: { kind: "fees-unavailable", error: UNKNOWN_SESSION } });

    vi.mocked(core.readDisputeEvent).mockResolvedValue(FOUND_EVENT);
    await act(() => client.invalidateQueries({ queryKey: queryKeys.disputeEvent(1, 1n, testFoundLookup().binding.arbitrated) }));
    await waitFor(() => {
      expect(caseDispute(result.current).appealPanel).toMatchObject({ status: "ready", value: { kind: "crowdfunding" } });
    });
    expect(core.readRoundFunding).toHaveBeenLastCalledWith(expect.objectContaining({ family: governorFamily, evidenceGroupId: 3n }), 1n, 500n);
  });

  it("degrades the funding-dependent sections instead of guessing a round when the appeal decisions fail", async () => {
    programReads(4);
    vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) =>
      Promise.resolve(testDetails({ status: "found", ...found }, { appealDecisions: { ok: false, error: { code: "rpc-error", message: "logs refused" } } })),
    );
    const { result } = renderCase(1n, { account: ACCOUNT });
    const current = await settledCase(result);
    expect(core.readRoundFunding).not.toHaveBeenCalled();
    expect(core.readWithdrawable).not.toHaveBeenCalled();
    expect(current.appealPanel).toMatchObject({ status: "ready", value: { kind: "withdraw", state: { status: "unavailable", error: { message: "logs refused" } } } });
    expect(current.decision).toMatchObject({ status: "ready", value: { kind: "jury-decision", note: "not-executed" } });
    expect(current.appealDecisions).toMatchObject({ status: "unavailable", error: { code: "rpc-error", message: "logs refused" } });
  });

  it("the executed ruling is read only in execution once the arbitrator executed it, from the last round's start", async () => {
    programReads(4, true);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(core.readExecutedRuling).toHaveBeenCalledTimes(1);
    const [context, input] = vi.mocked(core.readExecutedRuling).mock.calls[0] ?? [];
    expect(context).toMatchObject({ chainId: 1 });
    expect(input).toEqual({ binding: testFoundLookup().binding, dispute: testFoundLookup({ period: 4, ruled: true }).dispute, fromBlock: 500n });
    expect(current.decision).toMatchObject({ status: "ready", value: { kind: "winner", winner: { ruling: 2n }, wonBy: "applied" } });
  });

  it("scans for the executed ruling from the dispute's start when the appeal decisions failed", async () => {
    programReads(4, true);
    vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) =>
      Promise.resolve(testDetails({ status: "found", ...found }, { appealDecisions: { ok: false, error: { code: "rpc-error", message: "logs refused" } } })),
    );
    const { result } = renderCase(1n);
    await settledCase(result);
    expect(vi.mocked(core.readExecutedRuling).mock.calls[0]?.[1]).toMatchObject({ fromBlock: 100n });
  });

  it.each([
    ["in the appeal period", 3, true],
    ["in execution before the arbitrator executed the ruling", 4, false],
  ] as const)("reads no executed ruling %s", async (_case, period, ruled) => {
    programReads(period, ruled);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(core.readExecutedRuling).not.toHaveBeenCalled();
    expect(current.decision.status).toBe("ready");
  });

  it("a view-only arbitrable that applied another ruling than the court's won by default when its own funding record shows that ruling alone fully funded", async () => {
    programReads(4, true);
    vi.mocked(core.detectFamily).mockResolvedValue(viewOnlyFamily);
    vi.mocked(core.readProductFunding).mockResolvedValue({ ok: true, value: [2n] });
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(vi.mocked(core.readProductFunding).mock.calls).toEqual([[expect.anything(), testFoundLookup().binding, viewOnlyFamily, expect.any(AbortSignal)]]);
    expect(current.decision).toMatchObject({ status: "ready", value: { kind: "winner", winner: { ruling: 2n }, wonBy: "default" } });
  });

  it("checks once in the appeal period whether a view-only arbitrable is a product that times its own appeals, and gives its notice the times", async () => {
    programReads(3);
    vi.mocked(core.detectFamily).mockResolvedValue(viewOnlyFamily);
    vi.mocked(core.recogniseProduct).mockResolvedValue(true);
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(vi.mocked(core.recogniseProduct).mock.calls).toEqual([[expect.anything(), testFoundLookup().binding, viewOnlyFamily, expect.any(AbortSignal)]]);
    expect(current.appealPanel).toMatchObject({
      status: "ready",
      value: { kind: "handled-by-arbitrable", terms: { appealPeriodEnd: 4_000_000_000, loserDeadline: 2_850_000_000 } },
    });
  });

  it.each([
    ["in execution", viewOnlyFamily, 4],
    ["for a family whose appeals the Dispute Resolver funds", testFamily(), 3],
  ] as const)("checks no arbitrable's product %s", async (_case, family, period) => {
    programReads(period, period === 4);
    vi.mocked(core.detectFamily).mockResolvedValue(family);
    const { result } = renderCase(1n);
    await settledCase(result);
    expect(core.recogniseProduct).not.toHaveBeenCalled();
  });

  it.each([
    ["the arbitrable applied the court's ruling", viewOnlyFamily, 1n],
    ["the Dispute Resolver reads the family's funding itself", testFamily(), 2n],
  ] as const)("reads no arbitrable's own funding record when %s", async (_case, family, executed) => {
    programReads(4, true);
    vi.mocked(core.detectFamily).mockResolvedValue(family);
    vi.mocked(core.readExecutedRuling).mockResolvedValue({ status: "executed", ruling: executed });
    const { result } = renderCase(1n);
    const current = await settledCase(result);
    expect(core.readProductFunding).not.toHaveBeenCalled();
    expect(current.decision).toMatchObject({ status: "ready", value: { kind: "winner", winner: { ruling: executed } } });
  });

  it.each([
    ["an executed ruling, which a later report can still contradict", { status: "executed", ruling: 2n }, 2],
    ["reports that disagree, which no later report can resolve", { status: "inconsistent" }, 1],
  ] as const)("reads the arbitrable's report again ten minutes later only for %s", async (_case, report, reads) => {
    programReads(4, true);
    vi.mocked(core.readExecutedRuling).mockResolvedValue(report);
    const client = createTestQueryClient();
    const first = renderCase(1n, { client });
    await settledCase(first.result);
    first.unmount();
    const later = Date.now() + 11 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      const second = renderCase(1n, { client });
      await settledCase(second.result);
      await waitFor(() => {
        expect(core.readExecutedRuling).toHaveBeenCalledTimes(reads);
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("degrades an unconfigured chain to no-rpc without a read", async () => {
    vi.mocked(core.lookupDispute).mockResolvedValue({ status: "unavailable", error: { code: "no-rpc", message: "No RPC is configured for chain 1." } });
    const { result } = renderCase(1n, { deps: createTestDeps({ unconfiguredChains: [1] }) });
    await waitFor(() => {
      expect(caseDispute(result.current).view).toMatchObject({ status: "ready", value: { exists: false, reason: "unavailable" } });
    });
    expect(vi.mocked(core.lookupDispute).mock.calls[0]?.[0].client).toBeUndefined();
    expect(caseDispute(result.current).family).toMatchObject({ status: "unavailable", error: { code: "no-rpc" } });
  });
});

describe("useCase: the round funding a watcher can read again", () => {
  it("crowdfunding cards offer the funding they show and a read of the same round from the same block, which leaves the page's funding query alone", async () => {
    programReads(3);
    const client = createTestQueryClient();
    const { result } = renderCase(1n, { client });
    await settledCase(result);
    const offered = shownFunding(result.current);
    if (offered === null) throw new Error("No round funding was offered.");
    expect(offered.shown).toEqual({ round: 1n, contributions: [], fundedRulings: [] });
    const fundingKey = queryKeys.funding(1, 1n, 1n, 500n, 3n);
    const held = client.getQueryData(fundingKey);
    const grown = { round: 1n, contributions: [{ ruling: 1n, amount: 5n }], fundedRulings: [] };
    vi.mocked(core.readRoundFunding).mockResolvedValue({ ok: true, value: grown });

    await expect(offered.read()).resolves.toEqual({ ok: true, value: grown });

    expect(vi.mocked(core.readRoundFunding).mock.lastCall).toEqual([expect.objectContaining({ localId: { kind: "local-id", value: 7n }, evidenceGroupId: 3n }), 1n, 500n]);
    expect(client.getQueryData(fundingKey)).toBe(held);
    expect(shownFunding(result.current)?.shown).toEqual({ round: 1n, contributions: [], fundedRulings: [] });
  });

  it.each<{ readonly when: string; readonly period: Period; readonly program?: () => void }>([
    { when: "before the appeal period", period: 0 },
    { when: "for an arbitrable that does not crowdfund", period: 3, program: () => vi.mocked(core.detectFamily).mockResolvedValue(escrowFamily) },
    {
      when: "while the round's funding read failed",
      period: 3,
      program: () => vi.mocked(core.readRoundFunding).mockResolvedValue({ ok: false, error: { code: "rpc-error", message: "logs refused" } }),
    },
    {
      when: "without the Dispute event for round 0, which would be scanned from the arbitrator's start",
      period: 3,
      program: () => {
        vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: { status: "not-found" } });
        vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) => Promise.resolve(testDetails({ status: "found", ...found }, { appealInfo: APPEAL_INFO })));
      },
    },
  ])("no round funding is offered $when", async ({ period, program }) => {
    programReads(period);
    program?.();
    const { result } = renderCase(1n);
    await settledCase(result);
    expect(shownFunding(result.current)).toBeNull();
  });

  it("without the Dispute event, the funding of a round that starts at an appeal decision is offered, read from that decision's block", async () => {
    programReads(3);
    vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: { status: "not-found" } });
    const { result } = renderCase(1n);
    await settledCase(result);
    const offered = shownFunding(result.current);
    if (offered === null) throw new Error("No round funding was offered.");

    await offered.read();

    expect(vi.mocked(core.readRoundFunding).mock.lastCall).toEqual([expect.objectContaining({ evidenceGroupId: undefined }), 1n, 500n]);
  });
});

describe("useCaseRefresh", () => {
  /** The only RPC request left once core's reads are mocked: the latest block, for the chain clock. */
  const latestBlock = vi.fn<RpcHandler>(({ method }) => {
    if (method !== "eth_getBlockByNumber") throw new Error(`unexpected ${method}`);
    return { number: "0x10", timestamp: numberToHex(1_700_000_000), hash: `0x${"cd".repeat(32)}`, transactions: [] };
  });

  function renderCaseWithRefresh(client?: QueryClient) {
    const deps = createTestDeps({ rpc: latestBlock });
    return renderHook(() => ({ data: useCase(1, 1n, ACCOUNT), refresh: useCaseRefresh(1, 1n), clockOffset: useChainClockOffset(1) }), { wrapper: dataWrapper({ deps, client }) });
  }

  function settledData(result: { readonly current: { readonly data: CaseData } }): Promise<CaseDispute> {
    return settledCase({
      get current() {
        return result.current.data;
      },
    });
  }

  it("reads nothing again until a mined write asks, and an evidence refresh rereads only the lookup and the evidence", async () => {
    programReads(3);
    const { result } = renderCaseWithRefresh();
    await settledData(result);
    expect(core.loadEvidence).toHaveBeenCalledTimes(1);

    await act(() => result.current.refresh("evidence"));

    expect(core.lookupDispute).toHaveBeenCalledTimes(2);
    expect(core.loadEvidence).toHaveBeenCalledTimes(2);
    expect(core.readDisputeDetails).toHaveBeenCalledTimes(1);
    expect(core.readRoundFunding).toHaveBeenCalledTimes(1);
    expect(core.loadMetaEvidence).toHaveBeenCalledTimes(1);
  });

  it("an appeal refresh reads the executed ruling of an executed dispute again, and the arbitrable's own funding record the decision depends on", async () => {
    programReads(4, true);
    vi.mocked(core.detectFamily).mockResolvedValue(viewOnlyFamily);
    vi.mocked(core.readProductFunding).mockResolvedValue({ ok: true, value: [2n] });
    const { result } = renderCaseWithRefresh();
    await settledData(result);
    await waitFor(() => {
      expect(core.readProductFunding).toHaveBeenCalledTimes(1);
    });
    await act(() => result.current.refresh("appeal"));
    expect(core.readExecutedRuling).toHaveBeenCalledTimes(2);
    expect(core.readProductFunding).toHaveBeenCalledTimes(2);
  });

  it("a refresh that names its reads settles once they are read again while another read it started still runs, and naming none waits for every read", async () => {
    programReads(3);
    const client = createTestQueryClient();
    const { result } = renderCaseWithRefresh(client);
    await settledData(result);
    const details = deferred<DisputeReads>();
    const evidence = deferred<Outcome<EvidenceList>>();
    vi.mocked(core.readDisputeDetails).mockReturnValueOnce(details.promise);
    vi.mocked(core.loadEvidence).mockReturnValue(evidence.promise);
    const settled = { named: false, all: false };

    act(() => {
      void result.current.refresh("appeal", ["details"]).then(() => {
        settled.named = true;
      });
    });
    await waitFor(() => {
      expect(core.readDisputeDetails).toHaveBeenCalledTimes(2);
      expect(core.loadEvidence).toHaveBeenCalledTimes(2);
    });
    expect(settled.named).toBe(false);
    await act(async () => {
      details.resolve(testDetails(testFoundLookup({ period: 3 }), { appealInfo: APPEAL_INFO }));
      await details.promise;
    });
    await waitFor(() => {
      expect(settled.named).toBe(true);
    });

    act(() => {
      void result.current.refresh("appeal").then(() => {
        settled.all = true;
      });
    });
    await waitFor(() => {
      expect(core.readDisputeDetails).toHaveBeenCalledTimes(3);
      expect(client.isFetching()).toBe(1);
    });
    expect(settled.all).toBe(false);
    await act(async () => {
      evidence.resolve({ ok: true, value: EVIDENCE });
      await evidence.promise;
    });
    await waitFor(() => {
      expect(settled.all).toBe(true);
    });
  });

  it("a refresh after a mined funding reads the details, the round's funding from the Dispute event, the evidence and the chain time again", async () => {
    programReads(3);
    vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) => Promise.resolve(testDetails({ status: "found", ...found }, { appealInfo: APPEAL_INFO })));
    const { result } = renderCaseWithRefresh();
    await settledData(result);
    await waitFor(() => {
      expect(latestBlock).toHaveBeenCalledTimes(1);
    });

    await act(() => result.current.refresh("evidence"));
    expect(latestBlock).toHaveBeenCalledTimes(1);

    await act(() => result.current.refresh("appeal"));
    expect(core.readDisputeDetails).toHaveBeenCalledTimes(2);
    expect(core.loadEvidence).toHaveBeenCalledTimes(3);
    expect(core.readRoundFunding).toHaveBeenCalledTimes(2);
    expect(core.readRoundFunding).toHaveBeenLastCalledWith(expect.anything(), 0n, 100n);
    expect(latestBlock).toHaveBeenCalledTimes(2);
    expect(latestBlock).toHaveBeenLastCalledWith({ chainId: 1, method: "eth_getBlockByNumber", params: ["latest", false] });
  });
});
