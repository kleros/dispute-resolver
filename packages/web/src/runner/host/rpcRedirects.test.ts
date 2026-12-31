import { describe, expect, it } from "vitest";
import { redirectTarget } from "../page/rpcRedirect";
import { buildRpcRedirects } from "./rpcRedirects";

describe("buildRpcRedirects", () => {
  it("emits no rule for a chain without a configured RPC", () => {
    const rules = buildRpcRedirects({ REACT_APP_WEB3_PROVIDER_URL: "  " });
    expect(rules.map((rule) => rule.chainId).sort((a, b) => a - b)).toEqual([300, 324]);
  });

  it("covers exactly the Infura networks and the public Gnosis RPC of the configured chains", () => {
    const rules = buildRpcRedirects({
      REACT_APP_WEB3_PROVIDER_URL: "https://rpc.example/1",
      REACT_APP_WEB3_SEPOLIA_PROVIDER_URL: "https://rpc.example/11155111",
      REACT_APP_WEB3_POLYGON_PROVIDER_URL: "https://rpc.example/137",
      REACT_APP_ARBITRUM_ONE: "https://rpc.example/42161",
      REACT_APP_ARBITRUM_SEPOLIA: "https://rpc.example/421614",
      REACT_APP_OPTIMISM_SEPOLIA: "https://rpc.example/11155420",
      REACT_APP_BASE: "https://rpc.example/8453",
      REACT_APP_BASE_SEPOLIA: "https://rpc.example/84532",
      REACT_APP_UNICHAIN: "https://rpc.example/130",
      REACT_APP_UNICHAIN_SEPOLIA: "https://rpc.example/1301",
      REACT_APP_WEB3_XDAI_PROVIDER_URL: "https://rpc.example/100",
      REACT_APP_WEB3_CHIADO_PROVIDER_URL: "https://rpc.example/10200",
    });
    expect(Object.fromEntries(rules.map((rule) => [rule.host, rule.chainId]))).toEqual({
      "mainnet.infura.io": 1,
      "sepolia.infura.io": 11155111,
      "polygon-mainnet.infura.io": 137,
      "arbitrum-mainnet.infura.io": 42161,
      "arbitrum-sepolia.infura.io": 421614,
      "optimism-sepolia.infura.io": 11155420,
      "base-mainnet.infura.io": 8453,
      "base-sepolia.infura.io": 84532,
      "unichain-mainnet.infura.io": 130,
      "unichain-sepolia.infura.io": 1301,
      "zksync-mainnet.infura.io": 324,
      "zksync-sepolia.infura.io": 300,
      "rpc.gnosischain.com": 100,
    });
    expect(rules.filter((rule) => rule.host.endsWith(".infura.io")).every((rule) => rule.pathPrefix === "/v3/")).toBe(true);
    expect(redirectTarget(rules, "https://rpc.gnosischain.com")).toBe("https://rpc.example/100");
    expect(rules.find((rule) => rule.chainId === 1)?.target).toBe("https://rpc.example/1");
    expect(rules.find((rule) => rule.chainId === 324)?.target).toBe("https://mainnet.era.zksync.io");
  });

  it("sends a script's hardcoded RPC to the frame origin's address of the site's own RPC function", () => {
    const rules = buildRpcRedirects({ REACT_APP_WEB3_PROVIDER_URL: "https://app.example/rpc/1", REACT_APP_FRAME_RPC_ORIGIN: "https://frames.example" });
    expect(rules.find((rule) => rule.chainId === 1)?.target).toBe("https://frames.example/rpc/1");
  });

  it("emits no rule whose target is not https, which the https runner could not reach", () => {
    const rules = buildRpcRedirects({ REACT_APP_WEB3_PROVIDER_URL: "http://localhost:8545", REACT_APP_WEB3_XDAI_PROVIDER_URL: "http://localhost:8546" });
    expect(rules.map((rule) => rule.chainId).sort((a, b) => a - b)).toEqual([300, 324]);
  });
});
