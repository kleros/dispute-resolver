/** The shared Kleros image-hardening rules. The gateway is fixed here, not taken from `REACT_APP_IPFS_GATEWAY`. */
export const IPFS_GATEWAY = "https://cdn.kleros.link";

export interface ImageLimits {
  readonly maxSide: number;
  readonly maxPixels: number;
  readonly maxBytes: number;
  readonly maxFrames: number;
  readonly headBytes: number;
}

export const LIMITS: ImageLimits = Object.freeze({
  maxSide: 8192,
  maxPixels: 50_000_000,
  maxBytes: 20_000_000,
  // Some decoders do per-frame work that grows faster than linearly, so frames are capped on their own too.
  maxFrames: 1000,
  headBytes: 65_536,
});

export type ImageFormat = "png" | "jpeg" | "gif" | "webp" | "svg";

/** The size an image header declares. SVG is recognised only so that it can be refused. */
export interface ImageInfo {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
}

const GATEWAY_ORIGIN = new URL(IPFS_GATEWAY).origin;
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,199})$/;
const IPFS_PATH = /^\/ipfs\/([^/?#]+)(\/[^?#]*)?$/;

function ipfsPathOf(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.startsWith("ipfs://")) {
    const rest = trimmed.slice(7);
    const end = rest.search(/[?#]/);
    return "/ipfs/" + (end < 0 ? rest : rest.slice(0, end));
  }
  if (trimmed.startsWith("ipfs/")) return "/" + trimmed;
  if (!/^https:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    return url.username === "" && url.password === "" ? url.pathname : null;
  } catch {
    return null;
  }
}

/** The gateway URL for an IPFS reference with a valid CID (`ipfs://`, `/ipfs/`, `ipfs/`, or an https `/ipfs/<cid>` path), else `null`. */
export function toGatewayUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  let path = ipfsPathOf(value);
  if (path === null) return null;
  if (path.startsWith("/ipfs/ipfs/")) path = path.slice(5);
  if (/%(?:2f|5c)/i.test(path)) return null;
  const cid = IPFS_PATH.exec(path)?.[1];
  if (cid === undefined || !CID.test(cid)) return null;
  try {
    const url = new URL(path, GATEWAY_ORIGIN);
    const segments = url.pathname.split("/");
    return url.origin === GATEWAY_ORIGIN && segments[1] === "ipfs" && segments[2] === cid ? url.href : null;
  } catch {
    return null;
  }
}

/** Out-of-range reads are 0, as a bitwise operation on `undefined` would give. */
const byte = (b: Uint8Array, i: number): number => b[i] ?? 0;
const u32 = (b: Uint8Array, i: number): number => ((byte(b, i) << 24) | (byte(b, i + 1) << 16) | (byte(b, i + 2) << 8) | byte(b, i + 3)) >>> 0;
const u16le = (b: Uint8Array, i: number): number => byte(b, i) | (byte(b, i + 1) << 8);
const u32le = (b: Uint8Array, i: number): number => (byte(b, i) | (byte(b, i + 1) << 8) | (byte(b, i + 2) << 16) | (byte(b, i + 3) << 24)) >>> 0;
const u24le = (b: Uint8Array, i: number): number => byte(b, i) | (byte(b, i + 1) << 8) | (byte(b, i + 2) << 16);
const ascii = (b: Uint8Array, i: number, n: number): string => String.fromCodePoint(...b.subarray(i, i + n));
/** Compares four bytes with an ASCII tag without allocating, since segment walks can run over megabytes. */
const isTag = (b: Uint8Array, i: number, tag: string): boolean =>
  b[i] === tag.charCodeAt(0) && b[i + 1] === tag.charCodeAt(1) && b[i + 2] === tag.charCodeAt(2) && b[i + 3] === tag.charCodeAt(3);

/** An APNG multiplies decoded pixels by the frame count of its one `acTL`, which comes before the first `IDAT`. */
function png(b: Uint8Array): ImageInfo | null {
  if (b.length < 24 || u32(b, 0) !== 0x89504e47 || ascii(b, 12, 4) !== "IHDR") return null;
  let frames = 0;
  for (let i = 8; i + 8 <= b.length; i += 12 + u32(b, i)) {
    if (isTag(b, i + 4, "acTL")) {
      if (frames > 0 || i + 12 > b.length || u32(b, i) !== 8 || u32(b, i + 8) === 0) return null;
      frames = u32(b, i + 8);
    }
    if (isTag(b, i + 4, "IDAT")) break;
    if (isTag(b, i + 4, "IEND")) return null;
  }
  return { format: "png", width: u32(b, 16), height: u32(b, 20), frames: Math.max(1, frames) };
}

const isJpegFrameHeader = (m: number): boolean => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
const isStandaloneJpegMarker = (m: number): boolean => m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7);

/**
 * Walks JPEG markers as libjpeg does from the SOI at `start`, skipping bytes up to the next marker, until `visit`
 * returns false or EOI. Returns the offset after EOI, where `visit` stopped, or the end of `b`. -1 when the structure
 * is malformed: a reserved marker (0x02-0xBF), which decoders skip without a length, or a segment length below 2.
 */
function walkJpeg(b: Uint8Array, visit: (marker: number, at: number) => boolean, start = 0): number {
  for (let i = start + 2; i + 3 < b.length;) {
    const m = byte(b, i + 1);
    if (byte(b, i) !== 0xff || m === 0x00 || m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd9) return i + 2;
    if (!visit(m, i)) return i;
    if (m >= 0x02 && m <= 0xbf) return -1;
    if (isStandaloneJpegMarker(m)) {
      i += 2;
      continue;
    }
    const length = (byte(b, i + 2) << 8) | byte(b, i + 3);
    if (length < 2) return -1;
    i += 2 + length;
  }
  return b.length;
}

function jpeg(b: Uint8Array): ImageInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let info: ImageInfo | null = null;
  const end = walkJpeg(b, (m, i) => {
    if (!isJpegFrameHeader(m)) return true;
    if (i + 9 <= b.length) {
      info = { format: "jpeg", height: (byte(b, i + 5) << 8) | byte(b, i + 6), width: (byte(b, i + 7) << 8) | byte(b, i + 8), frames: 1 };
    }
    return false;
  });
  return end === -1 ? null : info;
}

const colourTableBytes = (packed: number): number => (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0);

function skipSubBlocks(b: Uint8Array, start: number): number {
  let i = start;
  while (i < b.length && b[i] !== 0) i += byte(b, i) + 1;
  return i + 1;
}

/** `false` for a graphic control extension that is not 4 bytes, or an application block of a non-standard shape. */
function isStandardGifExtension(b: Uint8Array, i: number): boolean {
  const label = b[i + 1];
  if (label === 0xf9) return b[i + 2] === 4;
  if (label !== 0xff) return true;
  // Decoders differ on what follows the first sub-block, so a 3-byte sub-block must be followed by the terminator.
  return b[i + 2] === 11 && (i + 14 >= b.length || b[i + 14] === 3 || b[i + 14] === 0) && !(b[i + 14] === 3 && i + 18 < b.length && b[i + 18] !== 0);
}

/** A GIF is sized by its largest frame including the frame's offset, which decoders may use over the logical screen. */
function gif(b: Uint8Array): ImageInfo | null {
  if (b.length < 13 || !ascii(b, 0, 6).startsWith("GIF8")) return null;
  let i = 13 + colourTableBytes(byte(b, 10));
  let frames = 0;
  let width = u16le(b, 6);
  let height = u16le(b, 8);
  while (i < b.length) {
    if (b[i] === 0x2c) {
      if (i + 10 > b.length) break;
      frames++;
      width = Math.max(width, u16le(b, i + 1) + u16le(b, i + 5));
      height = Math.max(height, u16le(b, i + 3) + u16le(b, i + 7));
      i = skipSubBlocks(b, i + 11 + colourTableBytes(byte(b, i + 9)));
    } else if (b[i] === 0x21) {
      if (!isStandardGifExtension(b, i)) return null;
      i = skipSubBlocks(b, i + 2);
    } else break;
  }
  return { format: "gif", width, height, frames: Math.max(1, frames) };
}

/** `true` when an ANMF frame holds one image sub-chunk (with an optional ALPH before it) that ends at the frame's end. */
function isPlainWebpFrame(b: Uint8Array, start: number, end: number): boolean {
  let j = start;
  if (j + 8 <= end && isTag(b, j, "ALPH")) {
    const alphaSize = u32le(b, j + 4);
    j += 8 + alphaSize + (alphaSize & 1);
  }
  if (j + 8 > end || !(isTag(b, j, "VP8 ") || isTag(b, j, "VP8L"))) return false;
  const size = u32le(b, j + 4);
  const imageEnd = j + 8 + size;
  return imageEnd === end || imageEnd + (size & 1) === end;
}

/** Infinity, so the size check refuses it, when a complete frame is not plain, or when `complete` and a frame is cut. */
function countWebpFrames(b: Uint8Array, complete = false): number {
  let frames = 0;
  for (let i = 12; i + 8 <= b.length;) {
    const size = u32le(b, i + 4);
    if (isTag(b, i, "ANMF")) {
      frames++;
      const cut = i + 8 + size > b.length;
      if (cut ? complete : !isPlainWebpFrame(b, i + 8 + 16, i + 8 + size)) return Infinity;
    }
    i += 8 + size + (size & 1);
  }
  return Math.max(1, frames);
}

function webp(b: Uint8Array): ImageInfo | null {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const kind = ascii(b, 12, 4);
  if (kind === "VP8X") {
    const frames = byte(b, 20) & 2 ? countWebpFrames(b) : 1;
    return { format: "webp", width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, frames };
  }
  if (kind === "VP8L") {
    const bits = u32le(b, 21);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
  }
  if (kind === "VP8 ") return { format: "webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, frames: 1 };
  return null;
}

function svg(b: Uint8Array): ImageInfo | null {
  const text = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  const isSvg = text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"));
  return isSvg ? { format: "svg", width: 0, height: 0, frames: 1 } : null;
}

/** The size the header declares, or `null` when the bytes are not a supported image. */
export function readImageSize(bytes: Uint8Array): ImageInfo | null {
  return png(bytes) ?? jpeg(bytes) ?? gif(bytes) ?? webp(bytes) ?? svg(bytes);
}

/** SVG is never allowed. Frames count against the pixel limit as well as their own. */
export function isAllowedSize(info: ImageInfo | null, limits: ImageLimits = LIMITS): boolean {
  if (info === null || info.format === "svg") return false;
  const { width, height, frames } = info;
  return width > 0 && height > 0 && width <= limits.maxSide && height <= limits.maxSide && frames <= limits.maxFrames && width * height * frames <= limits.maxPixels;
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const isGatewayUrl = (url: string): boolean => toGatewayUrl(url) === url;
const isJpegStart = (b: Uint8Array): boolean => b[0] === 0xff && b[1] === 0xd8;

/** `refused`, or the size the head declares; `info` is `null` for a JPEG, which can carry more than `headBytes` of metadata before its size. */
function checkHead(head: Uint8Array, limits: ImageLimits): { readonly refused: boolean; readonly info: ImageInfo | null } {
  const info = readImageSize(head);
  if (info === null) return { refused: !isJpegStart(head), info: null };
  return isAllowedSize(info, limits) ? { refused: false, info } : { refused: true, info: null };
}

interface Body {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly headInfo: ImageInfo | null;
}

/** Reads the body, checking the head once `headBytes` have arrived; `null` as soon as a check fails or the byte cap is passed. */
async function readCapped(reader: ReadableStreamDefaultReader<Uint8Array>, limits: ImageLimits): Promise<Body | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let headInfo: ImageInfo | null = null;
  let headDone = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: concat(chunks, total), headInfo };
    chunks.push(value);
    total += value.length;
    if (!headDone && total >= limits.headBytes) {
      headDone = true;
      const head = checkHead(concat(chunks, total).subarray(0, limits.headBytes), limits);
      if (head.refused) return null;
      headInfo = head.info;
    }
    if (total > limits.maxBytes) return null;
  }
}

/** Each scan is a full decode pass. */
const MAX_JPEG_SCANS = 32;

/** Browsers may decode every image a JPEG stores: MPF entries and any JPEG after the first EOI, such as a gain map. */
const MAX_JPEG_IMAGES = 4;

interface MpfSegment {
  readonly at: number;
  readonly end: number;
}

interface JpegImage {
  readonly width: number;
  readonly height: number;
  readonly end: number;
  readonly mpf: MpfSegment | null;
}

function readJpegAt(b: Uint8Array, start: number): JpegImage | null {
  if (b[start] !== 0xff || b[start + 1] !== 0xd8) return null;
  let width = 0;
  let height = 0;
  let frames = 0;
  let scans = 0;
  let mpf: MpfSegment | null = null;
  let mpfSegments = 0;
  const end = walkJpeg(
    b,
    (m, i) => {
      if (isJpegFrameHeader(m) && ++frames === 1 && i + 9 <= b.length) {
        height = (byte(b, i + 5) << 8) | byte(b, i + 6);
        width = (byte(b, i + 7) << 8) | byte(b, i + 8);
      }
      if (m === 0xda) scans++;
      if (m === 0xe2 && isTag(b, i + 4, "MPF\0") && ++mpfSegments === 1) mpf = { at: i + 4, end: Math.min(i + 2 + ((byte(b, i + 2) << 8) | byte(b, i + 3)), b.length) };
      return frames <= 1 && scans <= MAX_JPEG_SCANS && mpfSegments <= 1;
    },
    start,
  );
  return end !== -1 && frames === 1 && scans <= MAX_JPEG_SCANS && mpfSegments <= 1 ? { width, height, end, mpf } : null;
}

interface TiffReader {
  readonly r16: (i: number) => number;
  readonly r32: (i: number) => number;
}

function tiffReader(b: Uint8Array, base: number): TiffReader | null {
  if (b[base] === 0x49 && b[base + 1] === 0x49) return { r16: (i) => u16le(b, i), r32: (i) => u32le(b, i) };
  if (b[base] === 0x4d && b[base + 1] === 0x4d) return { r16: (i) => (byte(b, i) << 8) | byte(b, i + 1), r32: (i) => u32(b, i) };
  return null;
}

function readMpEntries(b: Uint8Array, { r32 }: TiffReader, base: number, tag: number, limit: number): number[] | null {
  const size = r32(tag + 4);
  const entries = base + r32(tag + 8);
  if (size < 16 || size % 16 !== 0 || size / 16 > MAX_JPEG_IMAGES || entries + size > limit) return null;
  const starts: number[] = [];
  for (let at = entries + 16; at < entries + size; at += 16) {
    const offset = r32(at + 8);
    const start = base + offset;
    if (offset === 0 || start + 2 > b.length || b[start] !== 0xff || b[start + 1] !== 0xd8) return null;
    starts.push(start);
  }
  return starts;
}

function readMpIfd(b: Uint8Array, reader: TiffReader, base: number, ifd: number, limit: number): number[] | null {
  if (ifd + 2 > limit) return null;
  const tagsEnd = ifd + 2 + reader.r16(ifd) * 12;
  if (tagsEnd > limit) return null;
  let starts: number[] | null = null;
  for (let tag = ifd + 2; tag < tagsEnd; tag += 12) {
    const id = reader.r16(tag);
    if (id === 0xb001 && reader.r32(tag + 8) > MAX_JPEG_IMAGES) return null;
    if (id === 0xb002) {
      if (starts !== null) return null;
      starts = readMpEntries(b, reader, base, tag, limit);
      if (starts === null) return null;
    }
  }
  return starts;
}

/** An MPF index without an entry table, or a second MPF segment, is refused: decoders differ on which images they read. */
function readMpfStarts(b: Uint8Array, segment: MpfSegment | null): number[] | null {
  if (segment === null) return [];
  const base = segment.at + 4;
  const reader = tiffReader(b, base);
  if (reader === null || base + 8 > segment.end || reader.r16(base + 2) !== 0x2a) return null;
  return readMpIfd(b, reader, base, base + reader.r32(base + 4), segment.end);
}

function readExtraJpegs(b: Uint8Array, first: JpegImage, mpfStarts: readonly number[]): JpegImage[] | null {
  const extras = new Map<number, JpegImage>();
  const add = (start: number): JpegImage | null => {
    const known = extras.get(start);
    if (known !== undefined) return known;
    const image = extras.size < MAX_JPEG_IMAGES - 1 ? readJpegAt(b, start) : null;
    if (image !== null) extras.set(start, image);
    return image;
  };
  if (!mpfStarts.every((start) => add(start) !== null)) return null;
  for (let i = first.end; i + 1 < b.length;) {
    if (b[i] === 0xff && b[i + 1] === 0xd8) {
      const image = add(i);
      if (image === null) return null;
      // Step past the SOI only: an image can carry another JPEG inside one of its segments.
      i += 2;
    } else i++;
  }
  return [...extras.values()];
}

function isAllowedJpeg(b: Uint8Array, info: ImageInfo, limits: ImageLimits): boolean {
  const first = readJpegAt(b, 0);
  const mpfStarts = first === null ? null : readMpfStarts(b, first.mpf);
  const extras = first === null || mpfStarts === null ? null : readExtraJpegs(b, first, mpfStarts);
  if (extras === null) return false;
  let pixels = info.width * info.height;
  for (const { width, height } of extras) {
    if (width === 0 || height === 0 || width > limits.maxSide || height > limits.maxSide) return false;
    pixels += width * height;
  }
  return pixels <= limits.maxPixels;
}

function checkBody({ bytes, headInfo }: Body, limits: ImageLimits): ImageInfo | null {
  const info = readImageSize(bytes);
  if (info === null || (headInfo !== null && info.format !== headInfo.format)) return null;
  if (info.format === "webp" && countWebpFrames(bytes, true) === Infinity) return null;
  if (!isAllowedSize(info, limits) || bytes.length > limits.maxBytes) return null;
  return info.format !== "jpeg" || isAllowedJpeg(bytes, info, limits) ? info : null;
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_CHECKS = 4;

interface CheckPool {
  running: number;
  readonly waiting: (() => void)[];
}

/** Separate pools, so stalled hosts never hold the slots gateway images wait for. */
const gatewayPool: CheckPool = { running: 0, waiting: [] };
const otherHostPool: CheckPool = { running: 0, waiting: [] };

/** Resolves `true` once a slot in `pool` is free, or `false` when `signal` aborts first. */
function acquireCheck(pool: CheckPool, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    if (pool.running < MAX_CONCURRENT_CHECKS) {
      pool.running++;
      resolve(true);
      return;
    }
    const start = (): void => {
      signal?.removeEventListener("abort", cancel);
      pool.running++;
      resolve(true);
    };
    const cancel = (): void => {
      const index = pool.waiting.indexOf(start);
      if (index >= 0) pool.waiting.splice(index, 1);
      resolve(false);
    };
    pool.waiting.push(start);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

function releaseCheck(pool: CheckPool): void {
  pool.running--;
  pool.waiting.shift()?.();
}

function withTimeout(signal: AbortSignal | undefined): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, FETCH_TIMEOUT_MS);
  if (signal?.aborted) controller.abort();
  else
    signal?.addEventListener(
      "abort",
      () => {
        controller.abort();
      },
      { once: true },
    );
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
    },
  };
}

export interface LoadCheckedImageOptions {
  readonly limits?: ImageLimits;
  readonly signal?: AbortSignal;
}

/**
 * The URL to put in `<img src>`, or `null` when the image must not be shown. One plain GET, since `Range` is not
 * CORS-safelisted on every host. A gateway URL comes back as is, since its CID fixes the content; another host gets a
 * `blob:` copy, which the caller revokes.
 */
export async function loadCheckedImage(url: unknown, { limits = LIMITS, signal }: LoadCheckedImageOptions = {}): Promise<string | null> {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
  const gateway = isGatewayUrl(url);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const pool = gateway ? gatewayPool : otherHostPool;
  if (!(await acquireCheck(pool, signal))) return null;
  const timeout = withTimeout(signal);
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: timeout.signal });
    if (!response.ok || response.body === null) {
      response.body?.cancel().catch(() => undefined);
      return null;
    }
    reader = response.body.getReader();
    const body = await readCapped(reader, limits);
    if (body === null) return null;
    reader = null;
    const info = checkBody(body, limits);
    if (info === null) return null;
    return gateway ? url : URL.createObjectURL(new Blob([body.bytes], { type: `image/${info.format}` }));
  } catch {
    return null;
  } finally {
    releaseCheck(pool);
    timeout.clear();
    reader?.cancel().catch(() => undefined);
  }
}

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/=\s]+)$/i;

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i) ?? 0;
  return bytes;
}

/** The `data:` image when its decoded bytes pass the same checks as a fetched body, else `null`. Base64 is about 4/3 of the bytes. */
export function checkDataImage(value: unknown, limits: ImageLimits = LIMITS): string | null {
  if (typeof value !== "string" || value.length > limits.maxBytes * 1.4) return null;
  const match = DATA_IMAGE.exec(value.trim());
  const base64 = match?.[2];
  if (match === null || base64 === undefined) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeBase64(base64.replace(/\s/g, ""));
  } catch {
    return null;
  }
  return checkBody({ bytes, headInfo: null }, limits) ? match[0] : null;
}
