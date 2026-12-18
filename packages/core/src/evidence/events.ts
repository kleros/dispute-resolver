import { getAbiItem } from "viem";
import { erc1497Abi } from "../abi";
import type { ChainConfig } from "../chains/types";
import { toRegistryAddress } from "../registry";
import { describeError, getLogsChunked } from "../rpc";
import type { Address, Outcome, ReadClient } from "../types";
import { fail, succeed } from "../outcome";
import type { DisputeEventResult, EvidenceLog, EvidenceScan, MetaEvidenceEventResult } from "./types";

const DISPUTE_EVENT = getAbiItem({ abi: erc1497Abi, name: "Dispute" });
const META_EVIDENCE_EVENT = getAbiItem({ abi: erc1497Abi, name: "MetaEvidence" });
const EVIDENCE_EVENT = getAbiItem({ abi: erc1497Abi, name: "Evidence" });

interface ScanRequest {
  readonly client: ReadClient;
  readonly arbitrable: Address;
  readonly arbitrator: Address;
  readonly fromBlock: bigint;
  readonly signal?: AbortSignal;
}

/** The arbitrator deployment block on every arbitrator chain, testnets included: a scan from `head − lookback` misses older disputes. */
export function evidenceScanStart(chain: ChainConfig): bigint {
  return BigInt(chain.arbitratorDeployedAtBlock ?? 0);
}

/**
 * Zero or several logs are reported, not thrown. Never rejects: a failed read is `rpc-error`, a log whose data does not
 * decode is `invalid-data`.
 */
export async function readDisputeEvent(request: ScanRequest & { readonly disputeId: bigint }): Promise<Outcome<DisputeEventResult>> {
  const { client, signal } = request;
  try {
    signal?.throwIfAborted();
    const head = await client.getBlockNumber();
    const logs = await getLogsChunked(
      client,
      {
        address: request.arbitrable,
        event: DISPUTE_EVENT,
        args: { _arbitrator: request.arbitrator, _disputeID: request.disputeId },
        fromBlock: request.fromBlock,
        toBlock: head,
      },
      { signal },
    );
    const [log] = logs;
    if (log === undefined) return succeed({ status: "not-found" });
    if (logs.length > 1) return succeed({ status: "ambiguous", count: logs.length });
    const { _metaEvidenceID: metaEvidenceId, _evidenceGroupID: evidenceGroupId } = log.args;
    if (metaEvidenceId === undefined || evidenceGroupId === undefined) return fail("invalid-data", "The Dispute event's data does not decode.");
    signal?.throwIfAborted();
    const block = await client.getBlock({ blockNumber: log.blockNumber });
    return succeed({
      status: "found",
      event: { metaEvidenceId, evidenceGroupId, blockNumber: log.blockNumber, createdAt: Number(block.timestamp), transactionHash: log.transactionHash },
    });
  } catch (error) {
    return fail("rpc-error", `Could not read the Dispute event: ${describeError(error)}`);
  }
}

function isLater(log: { readonly blockNumber: bigint; readonly logIndex: number }, other: { readonly blockNumber: bigint; readonly logIndex: number }): boolean {
  return log.blockNumber === other.blockNumber ? log.logIndex > other.logIndex : log.blockNumber > other.blockNumber;
}

/**
 * Two passes: `[fromBlock, head]`, then, only when that finds nothing, `[0, fromBlock - 1]`, because the emission carries
 * no arbitrator and can precede the arbitrator's deployment. Several logs are not ambiguous: the latest wins and
 * `emissions` counts them; a latest log whose `_evidence` does not decode is `invalid-data`, with no fallback to an older
 * emission. Never rejects: a failed or aborted read is `rpc-error`.
 */
export async function readMetaEvidenceEvent(request: Omit<ScanRequest, "arbitrator"> & { readonly metaEvidenceId: bigint }): Promise<Outcome<MetaEvidenceEventResult>> {
  const { client, signal } = request;
  const scan = (fromBlock: bigint, toBlock: bigint) =>
    getLogsChunked(client, { address: request.arbitrable, event: META_EVIDENCE_EVENT, args: { _metaEvidenceID: request.metaEvidenceId }, fromBlock, toBlock }, { signal });
  try {
    signal?.throwIfAborted();
    const head = await client.getBlockNumber();
    let logs = await scan(request.fromBlock, head);
    if (logs.length === 0 && request.fromBlock > 0n) logs = await scan(0n, request.fromBlock - 1n);
    const [first, ...rest] = logs;
    if (first === undefined) return succeed({ status: "not-found" });
    const latest = rest.reduce((current, log) => (isLater(log, current) ? log : current), first);
    const uri = latest.args._evidence;
    if (uri === undefined) return fail("invalid-data", "The latest MetaEvidence event's data does not decode.");
    return succeed({
      status: "found",
      event: { uri, blockNumber: latest.blockNumber, logIndex: latest.logIndex, transactionHash: latest.transactionHash, emissions: logs.length },
    });
  } catch (error) {
    return fail("rpc-error", `Could not read the MetaEvidence event: ${describeError(error)}`);
  }
}

/**
 * The scan starts at `fromBlock`, not at the dispute, because evidence can precede the dispute. Logs come in chain order;
 * one whose URI or submitter does not decode keeps its place with `decoded: null`, and `loadEvidence` gives it a row.
 * A block window whose answer is too large is read again in smaller pieces; a single block still refused, or any other
 * failed read, rejects.
 */
async function scanLogs(request: ScanRequest & { readonly evidenceGroupId: bigint }): Promise<EvidenceScan> {
  const { client, signal } = request;
  signal?.throwIfAborted();
  const head = await client.getBlockNumber();
  const raw = await getLogsChunked(
    client,
    {
      address: request.arbitrable,
      event: EVIDENCE_EVENT,
      args: { _arbitrator: request.arbitrator, _evidenceGroupID: request.evidenceGroupId },
      fromBlock: request.fromBlock,
      toBlock: head,
    },
    { signal, splitCrowdedWindows: true },
  );
  const logs = raw.map((log) => {
    const evidenceUri = log.args._evidence;
    const party = log.args._party === undefined ? null : toRegistryAddress(log.args._party);
    const decoded = evidenceUri === undefined || party === null ? null : { evidenceUri, submitter: party };
    return { blockNumber: log.blockNumber, logIndex: log.logIndex, transactionHash: log.transactionHash, party, decoded };
  });
  return { logs, readTo: head };
}

export async function scanEvidenceLogs(request: ScanRequest & { readonly evidenceGroupId: bigint }): Promise<readonly EvidenceLog[]> {
  return (await scanLogs(request)).logs;
}

/** The same scan as `scanEvidenceLogs`, with the head it read to. Never rejects: a failed or aborted read is `rpc-error`. */
export async function readEvidenceLogs(request: ScanRequest & { readonly evidenceGroupId: bigint }): Promise<Outcome<EvidenceScan>> {
  try {
    return succeed(await scanLogs(request));
  } catch (error) {
    return fail("rpc-error", `Could not read the evidence: ${describeError(error)}`);
  }
}
