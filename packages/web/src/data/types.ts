import type {
  Address,
  AppealDecisionEvent,
  AppealPanel,
  ArbitratedBinding,
  ArbitratorDispute,
  ChainConfig,
  Court,
  Decision,
  DisputeEventResult,
  DisputeLookup,
  DisputeView,
  Env,
  EvidenceList,
  FamilyCache,
  FamilyDetection,
  Fetcher,
  GatewayOrigin,
  GetReadClient,
  Hex,
  LocalIdResolution,
  LosingSideDeadline,
  MetaEvidenceResult,
  OngoingList,
  Outcome,
  RealityQuestionCache,
  Registry,
  RoundFunding,
  ScriptRunner,
  SimulationResult,
  Unavailable,
  WriteCall,
} from "@dispute-resolver/core";

export type SectionData<T> = { readonly status: "loading" } | { readonly status: "ready"; readonly value: T } | { readonly status: "unavailable"; readonly error: Unavailable };

export interface WriteReceipt {
  readonly transactionHash: Hex;
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly logs: readonly { readonly address: string; readonly topics: readonly Hex[] }[];
  /**
   * Set when the awaited transaction was replaced and this is the receipt of the replacement, with the reason, as viem
   * names it. Only `repriced` executed the awaited call.
   */
  readonly replacement?: { readonly reason: "cancelled" | "replaced" | "repriced" };
}

/**
 * Resolves with the receipt of the transaction mined for `hash`, however long that takes. `onCannotConfirmYet` is called
 * at most once, when the read RPC has failed three looks in a row or no receipt has been found after 10 minutes, while
 * the wait goes on. Rejects when the chain has no read RPC to wait through.
 */
export type ReceiptWaiter = (chainId: number, hash: Hex, onCannotConfirmYet?: () => void) => Promise<WriteReceipt>;

export interface CoreDeps {
  readonly env: Env;
  readonly getReadClient: GetReadClient;
  readonly fetcher: Fetcher;
  readonly runner: ScriptRunner;
  readonly familyCache: FamilyCache;
  readonly realityCache: RealityQuestionCache;
  readonly gateway: GatewayOrigin;
  readonly registry: Registry;
  readonly waitForReceipt: ReceiptWaiter;
  /** Checks a write against its contract through the call chain's read RPC, as `from` would send it; never the wallet's transport. */
  simulate(call: WriteCall, from: Address): Promise<SimulationResult>;
}

export type MetaEvidenceBudget = "case" | "ongoing";

export type OngoingTitle = { readonly kind: "title"; readonly text: string } | { readonly kind: "missing" };

export interface OngoingData {
  readonly list: SectionData<OngoingList>;
  readonly courts: SectionData<readonly Court[]>;
}

/** The write target always comes from the arbitrator, never from the meta-evidence. */
export interface CaseWriteContext {
  readonly binding: ArbitratedBinding;
  readonly family: FamilyDetection;
  readonly localId: LocalIdResolution;
  readAppealCost(): Promise<Outcome<bigint>>;
}

export interface CaseDispute {
  readonly status: "dispute";
  readonly chainId: number;
  readonly disputeId: bigint;
  readonly lookup: SectionData<DisputeLookup>;
  readonly view: SectionData<DisputeView>;
  readonly family: SectionData<FamilyDetection>;
  readonly metaEvidence: SectionData<MetaEvidenceResult>;
  readonly disputeEvent: SectionData<DisputeEventResult>;
  readonly evidence: SectionData<EvidenceList>;
  readonly appealDecisions: SectionData<readonly AppealDecisionEvent[]>;
  readonly courts: SectionData<readonly Court[]>;
  readonly appealPanel: SectionData<AppealPanel>;
  /** Set while the cards wait for a governor's list titles; `appealPanel` is then unavailable. */
  readonly appealHold: AppealHold | null;
  /** The jury's decision and, in execution, the winner; it degrades on its own, never the header or the timeline. */
  readonly decision: SectionData<Decision>;
  readonly write: SectionData<CaseWriteContext>;
}

/** The losing side's funding time comes from the chain, not the titles, so the timeline keeps it through the hold. */
export interface AppealHold {
  readonly losingSide: LosingSideDeadline | null;
}

export type FoundLookup = Extract<DisputeLookup, { status: "found" }>;

/** The round funding the crowdfunding cards show, and a read of it at the call that never touches the page's query. */
export interface ShownFunding {
  readonly shown: RoundFunding;
  readonly read: () => Promise<Outcome<RoundFunding>>;
}

/**
 * `useCase`'s dispute also carries the record its details were read with (`null` while they are not read), and the round
 * funding of crowdfunding cards (`null` without them, and for round 0 without the Dispute event).
 */
export type CaseData =
  { readonly status: "no-id"; readonly chainId: number } | (CaseDispute & { readonly detailsRecord: ArbitratorDispute | null; readonly roundFunding: ShownFunding | null });

export interface CaseSectionProps {
  readonly dispute: CaseDispute;
  readonly chain: ChainConfig;
}

export type RefreshScope = "evidence" | "appeal" | "withdraw";
