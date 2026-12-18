import {
  detectFamily,
  evidenceScanStart,
  getChain,
  loadEvidence,
  lookupDispute,
  readDisputeDetails,
  readEvidenceLogs,
  readExecutedRuling,
  type Address,
  type ArbitratedBinding,
  type ArbitratorDispute,
  type DisputeEventResult,
  type DisputeLookup,
  type DisputeReads,
  type EvidenceContext,
  type EvidenceList,
  type EvidenceScan,
  type ExecutedRuling,
  type FamilyDetection,
  type MetaEvidenceResult,
  type Outcome,
} from "@dispute-resolver/core";
import { skipToken, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback } from "react";
import { EVIDENCE_FETCH_TIMEOUT_MS, STALE_TIME_MS } from "./constants";
import { useCoreDeps } from "./context";
import { withTimeout } from "./fetcher";
import { metaEvidenceQuery } from "./metaEvidenceQuery";
import { disputeEventQuery, onChainMetaEvidenceReader } from "./onChainMetaEvidence";
import { IDLE_KEY, queryKeys } from "./queryKeys";
import { LOADING, fromOutcome, fromQuery, noRpcError, ready, unavailable, unavailableFrom } from "./sectionData";
import type { SectionData } from "./types";

/** A `null` ID reads nothing. Never persisted: the binding must come from the chain, never from storage. */
export function useDisputeLookup(chainId: number, disputeId: bigint | null): SectionData<DisputeLookup> {
  const deps = useCoreDeps();
  const query = useQuery({
    queryKey: disputeId === null ? IDLE_KEY : queryKeys.lookup(chainId, disputeId),
    queryFn: disputeId === null ? skipToken : ({ signal }) => lookupDispute({ chainId, client: deps.getReadClient(chainId), signal }, disputeId),
    staleTime: STALE_TIME_MS.lookup,
  });
  return disputeId === null ? LOADING : fromQuery(query, ready);
}

/** Reads the dispute's record from the arbitrator at the call, outside the page's lookup query and its cache. */
export function useLookupNow(): (chainId: number, disputeId: bigint) => Promise<DisputeLookup> {
  const deps = useCoreDeps();
  return useCallback((chainId: number, disputeId: bigint) => lookupDispute({ chainId, client: deps.getReadClient(chainId) }, disputeId), [deps]);
}

type EvidenceLogsRequest = Pick<EvidenceContext, "arbitrable" | "arbitrator" | "evidenceGroupId" | "fromBlock">;

/** Reads the evidence group's logs at the call, outside the page's evidence query and its cache. Never rejects. */
export function useEvidenceLogsNow(): (chainId: number, request: EvidenceLogsRequest) => Promise<Outcome<EvidenceScan>> {
  const deps = useCoreDeps();
  return useCallback(
    (chainId: number, request: EvidenceLogsRequest) => {
      const client = deps.getReadClient(chainId);
      return client === undefined ? Promise.resolve<Outcome<EvidenceScan>>({ ok: false, error: noRpcError(chainId) }) : readEvidenceLogs({ ...request, client });
    },
    [deps],
  );
}

export function useFamily(chainId: number, arbitrable: Address | undefined): SectionData<FamilyDetection> {
  const deps = useCoreDeps();
  const client = deps.getReadClient(chainId);
  const query = useQuery({
    queryKey: arbitrable === undefined ? IDLE_KEY : queryKeys.family(chainId, arbitrable),
    queryFn: arbitrable === undefined || client === undefined ? skipToken : () => detectFamily({ client, chainId, arbitrable, registry: deps.registry, cache: deps.familyCache }),
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  if (arbitrable === undefined) return LOADING;
  if (client === undefined) return unavailableFrom(noRpcError(chainId));
  return fromQuery(query, ready);
}

/**
 * The case page loads it uncached: a mount, and the move from the idle key to the dispute's key once the lookup
 * settles, always run the pipeline, and no stored result, whatever its status, is shown until that run settles. Only
 * the Ongoing cards are served from the stored results. The case page passes the on-chain reader, whose `MetaEvidence`
 * event URI wins over the locator's when it is found.
 */
export function useMetaEvidence(chainId: number, binding: ArbitratedBinding | undefined): SectionData<MetaEvidenceResult> {
  const deps = useCoreDeps();
  const client = useQueryClient();
  const target = binding === undefined ? undefined : { disputeId: binding.disputeId, arbitrable: binding.arbitrated };
  const onChain = binding === undefined ? undefined : onChainMetaEvidenceReader(client, deps, chainId, binding);
  const query = useQuery({
    ...metaEvidenceQuery(deps, chainId, target, "case", onChain),
    refetchOnMount: "always",
    // A key switch fetches only a stale query, so the stored result must count as stale for this observer. A refetch
    // trigger that consults staleness (focus, reconnect, an interval) would re-run the 120 s pipeline: keep them off.
    staleTime: 0,
  });
  if (binding === undefined || !query.isFetchedAfterMount) return LOADING;
  return fromQuery(query, ready);
}

export function useDisputeEvent(chainId: number, binding: ArbitratedBinding | undefined): SectionData<DisputeEventResult> {
  const deps = useCoreDeps();
  const query = useQuery(disputeEventQuery(deps, chainId, binding));
  if (binding === undefined) return LOADING;
  if (deps.getReadClient(chainId) === undefined || getChain(chainId) === undefined) return unavailableFrom(noRpcError(chainId));
  return fromQuery(query, fromOutcome);
}

function missingEventMessage(event: Exclude<DisputeEventResult, { status: "found" }>): string {
  return event.status === "ambiguous"
    ? `The dispute's Dispute event was found ${event.count.toString()} times, so its evidence group is unknown.`
    : "The dispute's Dispute event was not found, so its evidence group is unknown.";
}

/**
 * A read again (a refresh after a mined write) reads the page the list holds, so the visitor stays on the page they
 * opened; `useEvidencePage` puts any other page into the same query.
 */
export function useEvidence(chainId: number, binding: ArbitratedBinding | undefined, disputeEvent: SectionData<DisputeEventResult>): SectionData<EvidenceList> {
  const deps = useCoreDeps();
  const queryClient = useQueryClient();
  const client = deps.getReadClient(chainId);
  const chain = getChain(chainId);
  const event = disputeEvent.status === "ready" ? disputeEvent.value : undefined;
  const found = event?.status === "found" ? event.event : undefined;
  const key = binding === undefined || found === undefined ? IDLE_KEY : queryKeys.evidence(chainId, binding.disputeId, binding.arbitrated, found.evidenceGroupId);
  const query = useQuery({
    queryKey: key,
    queryFn:
      binding === undefined || found === undefined || client === undefined || chain === undefined
        ? skipToken
        : ({ signal }) => {
            const held = queryClient.getQueryData<Outcome<EvidenceList>>(key);
            return loadEvidence({
              client,
              fetcher: withTimeout(deps.fetcher, EVIDENCE_FETCH_TIMEOUT_MS),
              gateway: deps.gateway,
              arbitrable: binding.arbitrated,
              arbitrator: binding.arbitrator,
              evidenceGroupId: found.evidenceGroupId,
              fromBlock: evidenceScanStart(chain),
              page: held?.ok === true ? held.value.page : undefined,
              signal,
            });
          },
    staleTime: STALE_TIME_MS.evidence,
  });
  if (binding === undefined || disputeEvent.status === "loading") return LOADING;
  if (disputeEvent.status === "unavailable") return unavailableFrom(disputeEvent.error);
  if (disputeEvent.value.status !== "found") return unavailable("not-found", missingEventMessage(disputeEvent.value));
  if (client === undefined || chain === undefined) return unavailableFrom(noRpcError(chainId));
  return fromQuery(query, fromOutcome);
}

export interface FoundDispute {
  readonly dispute: ArbitratorDispute;
  readonly binding: ArbitratedBinding;
}

export function useDisputeDetails(
  chainId: number,
  found: FoundDispute | undefined,
  family: FamilyDetection | undefined,
  disputeEventBlock: bigint | null,
): SectionData<DisputeReads> {
  const deps = useCoreDeps();
  const query = useQuery({
    queryKey: found === undefined ? IDLE_KEY : queryKeys.details(chainId, found.dispute.id, family?.writeFamily ?? "unknown", disputeEventBlock),
    queryFn: found === undefined ? skipToken : ({ signal }) => readDisputeDetails({ chainId, client: deps.getReadClient(chainId), signal }, found, family, disputeEventBlock),
    staleTime: STALE_TIME_MS.details,
  });
  return found === undefined ? LOADING : fromQuery(query, ready);
}

/**
 * Reports already inconsistent or out of range are kept: more events can never turn them into a winner. One executed
 * ruling is not, since the arbitrable can still emit a different one, and a report not made yet may still come.
 */
function executedRulingStaleTime(query: Query<ExecutedRuling>): number {
  switch (query.state.data?.status) {
    case "inconsistent":
    case "out-of-range":
      return Number.POSITIVE_INFINITY;
    case "executed":
    case "none-reported":
      return STALE_TIME_MS.executedRulingReport;
    default:
      return STALE_TIME_MS.details;
  }
}

const NOT_EXECUTED: SectionData<ExecutedRuling> = ready({ status: "not-executed" });

/**
 * The ruling the arbitrable reports it executed, scanned from `fromBlock` (`undefined` until it is known). `null` outside
 * execution; `not-executed`, with no read, until the arbitrator has executed the ruling. It only ever feeds the decision
 * text, never a write, a panel or an address.
 */
export function useExecutedRuling(chainId: number, found: FoundDispute | undefined, fromBlock: bigint | undefined): SectionData<ExecutedRuling> | null {
  const deps = useCoreDeps();
  const client = deps.getReadClient(chainId);
  const dispute = found?.dispute;
  const enabled = found !== undefined && dispute?.period === 4 && dispute.ruled && client !== undefined && fromBlock !== undefined;
  const query = useQuery({
    queryKey: enabled ? queryKeys.executedRuling(chainId, found.binding.disputeId, fromBlock) : IDLE_KEY,
    queryFn: enabled ? ({ signal }) => readExecutedRuling({ chainId, client, signal }, { binding: found.binding, dispute: found.dispute, fromBlock }) : skipToken,
    staleTime: executedRulingStaleTime,
  });
  if (dispute === undefined) return LOADING;
  if (dispute.period !== 4) return null;
  if (!dispute.ruled) return NOT_EXECUTED;
  if (client === undefined) return ready({ status: "unread", error: noRpcError(chainId) });
  if (fromBlock === undefined) return LOADING;
  return fromQuery(query, ready);
}
