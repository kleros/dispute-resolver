// @vitest-environment node
import { createPublicClient, http, HttpRequestError, RpcRequestError } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRangeLimitError } from "../../core/src/rpc";
import rpc from "./edge-functions/rpc";

const KEY = "server-only-key";
const CALL = { jsonrpc: "2.0", id: 7, method: "eth_call", params: [{ to: "0x01" }, "latest"] };

const upstream = vi.fn<typeof fetch>();
let env: Record<string, string>;

function post(body: unknown, chain = "1", headers: Record<string, string> = {}): Promise<Response> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return rpc(new Request(`https://site.example/rpc/${chain}`, { method: "POST", body: text, headers }), { params: { chain } });
}

function sentBody(): unknown {
  const body = upstream.mock.lastCall?.[1]?.body;
  return typeof body === "string" ? JSON.parse(body) : undefined;
}

beforeEach(() => {
  env = { ALCHEMY_API_KEY: KEY };
  upstream.mockReset();
  upstream.mockImplementation(() =>
    Promise.resolve(new Response('{"jsonrpc":"2.0","id":7,"result":"0x1"}', { headers: { "content-type": "application/json; charset=utf-8", "x-upstream": "alchemy" } })),
  );
  vi.stubGlobal("fetch", upstream);
  vi.stubGlobal("Netlify", { env: { get: (name: string) => env[name] } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the RPC function", () => {
  it.each([
    ["1", "eth-mainnet"],
    ["130", "unichain-mainnet"],
    ["1301", "unichain-sepolia"],
  ])("sends a read of chain %s to %s with the server's key and answers with the RPC's body", async (chain, network) => {
    const response = await post(CALL, chain);

    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.lastCall?.[0]).toBe(`https://${network}.g.alchemy.com/v2/${KEY}`);
    expect(sentBody()).toEqual(CALL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 7, result: "0x1" });
  });

  it("forwards nothing of the visitor but the call, and none of the RPC's headers", async () => {
    const response = await post(CALL, "1", { origin: "https://cdn.kleros.link", cookie: "session=1", authorization: "Bearer visitor" });

    expect(upstream.mock.lastCall?.[1]?.headers).toEqual({ "content-type": "application/json" });
    expect(response.headers.has("x-upstream")).toBe(false);
  });

  it.each([
    ["a JSON-RPC refusal", 400, '{"jsonrpc":"2.0","id":7,"error":{"code":-32600,"message":"up to a 10000 block range"}}', "application/json"],
    ["an empty body labelled as JSON", 413, "", "application/json"],
    ["an error page", 413, "<html>Payload too large</html>", "text/html"],
  ])("lets the app narrow a block range that the RPC refuses with %s", async (_, status, body, contentType) => {
    upstream.mockResolvedValue(new Response(body, { status, headers: { "content-type": contentType } }));
    const url = "https://site.example/rpc/1";
    const client = createPublicClient({
      transport: http(url, { retryCount: 0, fetchFn: (input, init) => rpc(new Request(input, init), { params: { chain: "1" } }) }),
    });

    const error: unknown = await client.getLogs({ fromBlock: 0n, toBlock: 20_000n }).catch((thrown: unknown) => thrown);

    expect(isRangeLimitError(error)).toBe(true);
  });

  it("never serves an error page as a page", async () => {
    upstream.mockResolvedValue(new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));

    const response = await post(CALL);

    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    "eth_blockNumber",
    "eth_call",
    "eth_chainId",
    "eth_getBalance",
    "eth_getBlockByNumber",
    "eth_getCode",
    "eth_getLogs",
    "eth_getStorageAt",
    "eth_getTransactionByHash",
    "eth_getTransactionReceipt",
  ])("offers %s", async (method) => {
    expect((await post({ ...CALL, method })).status).toBe(200);
  });

  it.each(["debug_traceCall", "eth_getBlockReceipts", "trace_block", "alchemy_getAssetTransfers", "eth_sendRawTransaction", "ETH_CALL", ""])(
    "refuses %j without calling the RPC",
    async (method) => {
      expect((await post({ ...CALL, method })).status).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it("sends only the method it checked when the body spells `method` more than once", async () => {
    await post('{"jsonrpc":"2.0","id":7,"Method":"debug_traceCall","method":"debug_traceCall","method":"eth_call","params":[]}');

    expect(sentBody()).toEqual({ jsonrpc: "2.0", id: 7, method: "eth_call", params: [] });
  });

  it("stops reading a body once it is over the cap", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(50_000));
      },
    });
    const request = new Request("https://site.example/rpc/1", { method: "POST", body: endless, duplex: "half" } as RequestInit);

    expect((await rpc(request, { params: { chain: "1" } })).status).toBe(400);
    expect(pulled).toBeLessThan(10);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a body that breaks off", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    const request = new Request("https://site.example/rpc/1", { method: "POST", body: broken, duplex: "half" } as RequestInit);

    expect((await rpc(request, { params: { chain: "1" } })).status).toBe(400);
  });

  it.each(["", "not JSON", "null", "3", "[]", JSON.stringify([CALL]), "{}", '{"method":1}', JSON.stringify({ ...CALL, params: ["0".repeat(100_000)] })])(
    "refuses a body that is not a call it accepts (%#)",
    async (body) => {
      expect((await post(body)).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(["100", "01", "", "eth-mainnet", "__proto__", "1/../x"])("refuses the chain %j", async (chain) => {
    const response = await rpc(new Request("https://site.example/rpc/x", { method: "POST", body: JSON.stringify(CALL) }), { params: { chain } });

    expect(response.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("says the RPC is not configured when the key is missing", async () => {
    env = {};

    expect((await post(CALL)).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not repeat the key when the RPC cannot be reached", async () => {
    upstream.mockRejectedValue(new TypeError(`error sending request for url (https://eth-mainnet.g.alchemy.com/v2/${KEY})`));

    const response = await post(CALL);

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(KEY);
  });

  it("answers the CORS preflight of a sandboxed script without calling the RPC", async () => {
    const response = await rpc(new Request("https://site.example/rpc/1", { method: "OPTIONS", headers: { origin: "null" } }), { params: { chain: "1" } });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe("POST");
    expect(response.headers.get("access-control-allow-headers")).toBe("content-type");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses any other HTTP method", async () => {
    expect((await rpc(new Request("https://site.example/rpc/1"), { params: { chain: "1" } })).status).toBe(405);
  });

  it("lets every origin read every answer, as JSON that is never cached or sniffed", async () => {
    upstream.mockRejectedValueOnce(new TypeError("offline"));
    const answers = [await post(CALL), await post(CALL), await post("{}"), await post({ ...CALL, method: "debug_traceCall" }), await post(CALL, "5")];

    expect(answers.map((answer) => answer.status)).toEqual([502, 200, 400, 403, 404]);
    for (const { headers } of answers) {
      expect(headers.get("access-control-allow-origin")).toBe("*");
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("words its refusals so that the app does not take them for a block-range cap", async () => {
    upstream.mockRejectedValueOnce(new TypeError("offline"));
    const refusals = [await post(CALL), await post("{}"), await post({ ...CALL, method: "debug_traceCall" }), await post(CALL, "5")];
    env = {};
    refusals.push(await post(CALL));

    for (const refusal of refusals) {
      const { error } = (await refusal.json()) as { error: { code: number; message: string } };
      const url = "https://site.example/rpc/1";
      expect(isRangeLimitError(new HttpRequestError({ url, status: refusal.status, details: JSON.stringify(error) }))).toBe(false);
      expect(isRangeLimitError(new RpcRequestError({ body: {}, url, error }))).toBe(false);
    }
  });
});
