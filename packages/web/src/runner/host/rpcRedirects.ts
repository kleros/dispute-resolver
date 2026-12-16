import { readRpcUrl, type Env } from "@dispute-resolver/core";
import type { RpcRedirectRule } from "../types";
import { isHttpsUrl } from "./httpsUrl";

const INFURA_NETWORKS: readonly (readonly [network: string, chainId: number])[] = [
  ["mainnet", 1],
  ["sepolia", 11155111],
  ["polygon-mainnet", 137],
  ["arbitrum-mainnet", 42161],
  ["arbitrum-sepolia", 421614],
  ["optimism-sepolia", 11155420],
  ["base-mainnet", 8453],
  ["base-sepolia", 84532],
  ["unichain-mainnet", 130],
  ["unichain-sepolia", 1301],
  ["zksync-mainnet", 324],
  ["zksync-sepolia", 300],
];

const PUBLIC_RPCS: readonly Omit<RpcRedirectRule, "target">[] = [
  ...INFURA_NETWORKS.map(([network, chainId]) => ({ chainId, host: `${network}.infura.io`, pathPrefix: "/v3/" })),
  { chainId: 100, host: "rpc.gnosischain.com", pathPrefix: "/" },
];

/**
 * Any `https://<network>.infura.io/v3/<key>` or `https://rpc.gnosischain.com` URL goes to that chain's read RPC, so a
 * pinned script that hardcodes either reads what the app reads, even with a dead Infura key. A chain whose read RPC is
 * unconfigured, or not https (which the https runner could not reach), gets no rule. Other hosts are never rewritten.
 */
export function buildRpcRedirects(env: Env): readonly RpcRedirectRule[] {
  return PUBLIC_RPCS.flatMap((rule): RpcRedirectRule[] => {
    const target = readRpcUrl(rule.chainId, env);
    if (target === null || !isHttpsUrl(target)) return [];
    return [{ ...rule, target }];
  });
}
