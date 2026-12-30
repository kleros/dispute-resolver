/**
 * Reads the chains below with an Alchemy key that stays on the server, since every `REACT_APP_*` value is public.
 * Every origin is answered, because dynamic scripts run in a sandboxed frame that sends `Origin: null`.
 */

declare const Netlify: { readonly env: { get(name: string): string | undefined } };

interface Context {
  readonly params: Readonly<Record<string, string | undefined>>;
}

interface Call {
  readonly jsonrpc: "2.0";
  readonly id: unknown;
  readonly method: string;
  readonly params: unknown;
}

const NETWORKS: ReadonlyMap<string, string> = new Map([
  ["1", "eth-mainnet"],
  ["130", "unichain-mainnet"],
  ["1301", "unichain-sepolia"],
]);

const READ_METHODS: ReadonlySet<string> = new Set([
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
]);

const MAX_BODY_BYTES = 100_000;
const UPSTREAM_TIMEOUT_MS = 30_000;

/** Netlify applies `public/_headers` to static files only. */
const ANSWER_HEADERS = {
  "access-control-allow-origin": "*",
  "cache-control": "no-store",
  "content-type": "application/json",
  "x-content-type-options": "nosniff",
};

const PREFLIGHT_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

/** No refusal may read like a block-range cap to `isRangeLimitError` in core, which would make the app retry in smaller ranges. */
function refuse(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), { status, headers: ANSWER_HEADERS });
}

/** Rebuilt, so that the node receives the `method` that was checked even when the body repeats it. */
function toCall(value: unknown): Call | undefined {
  if (typeof value !== "object" || value === null || !("method" in value) || typeof value.method !== "string") return undefined;
  return { jsonrpc: "2.0", id: "id" in value ? value.id : null, method: value.method, params: "params" in value ? value.params : [] };
}

/** `undefined` for a body that breaks off or is over the cap, where reading stops to protect the function's memory. */
async function readBody(request: Request): Promise<string | undefined> {
  if (request.body === null) return undefined;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(read.value, { stream: true });
    }
  } catch {
    return undefined;
  }
  return text + decoder.decode();
}

/** `undefined` for anything but one JSON-RPC call. A batch would count as one request in the rate limit. */
async function readCall(request: Request): Promise<Call | undefined> {
  const body = await readBody(request);
  if (body === undefined) return undefined;
  try {
    return toCall(JSON.parse(body));
  } catch {
    return undefined;
  }
}

/** Errors go out as text: viem still reads a JSON-RPC error in it, but loses the status of invalid JSON labelled as JSON. */
function relay(answer: Response): Response {
  return new Response(answer.body, { status: answer.status, headers: { ...ANSWER_HEADERS, "content-type": answer.ok ? "application/json" : "text/plain" } });
}

export default async function rpc(request: Request, context: Context): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
  if (request.method !== "POST") return refuse(405, -32000, "Send JSON-RPC calls with POST.");

  const network = NETWORKS.get(context.params.chain ?? "");
  if (network === undefined) return refuse(404, -32000, "This chain is not served here.");
  const key = Netlify.env.get("ALCHEMY_API_KEY");
  if (key === undefined) return refuse(503, -32000, "The RPC is not configured.");

  const call = await readCall(request);
  if (call === undefined) return refuse(400, -32700, "The body is not a single JSON-RPC call this endpoint accepts.");
  if (!READ_METHODS.has(call.method)) return refuse(403, -32601, "This endpoint does not offer that method.");

  try {
    const answer = await fetch(`https://${network}.g.alchemy.com/v2/${key}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(call),
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    return relay(answer);
  } catch {
    // The error can quote the URL, which holds the key.
    return refuse(502, -32000, "The RPC could not be reached.");
  }
}

/** A case page sends about 140 reads as it opens. */
export const config = {
  path: "/rpc/:chain",
  rateLimit: { windowLimit: 1500, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
