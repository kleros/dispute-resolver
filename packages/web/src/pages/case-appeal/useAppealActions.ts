import type { ChainConfig } from "@dispute-resolver/core";
import { useCallback, useMemo } from "react";
import { APPEAL_WRITE_WAITS, useCaseRefresh, type CaseDispute, type CaseWriteContext, type RefreshScope } from "../../data";

export interface AppealActions {
  readonly pageChainId: number;
  readonly context: CaseWriteContext | null;
  refresh(scope: RefreshScope): Promise<void>;
}

export function useAppealActions(dispute: CaseDispute, chain: ChainConfig): AppealActions {
  const caseRefresh = useCaseRefresh(dispute.chainId, dispute.disputeId);
  const refresh = useCallback((scope: RefreshScope) => caseRefresh(scope, scope === "appeal" ? APPEAL_WRITE_WAITS : undefined), [caseRefresh]);
  const context = dispute.write.status === "ready" ? dispute.write.value : null;
  return useMemo(() => ({ pageChainId: chain.id, context, refresh }), [chain.id, context, refresh]);
}
