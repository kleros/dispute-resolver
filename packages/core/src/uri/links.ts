import { parseAbsoluteUrl } from "./syntax";
import type { SelfHosts } from "./types";

const EXPLICIT_HTTPS_AUTHORITY = /^https:\/\//i;

/**
 * True only for an absolute `https:` URL that spells its `//` authority: without it a parser given no base reads what follows
 * as the host, but a browser on an https page resolves the same `href` (or `fetch` argument) against that page, so the two
 * disagree on where it leads. Protocol-relative, `http:`, `javascript:`, `data:` and authority-less `https:/host` references fail,
 * and so does a URL with a username or password part, whose host a reader can mistake for the text before `@`.
 */
export function isSafeNavigationUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!EXPLICIT_HTTPS_AUTHORITY.test(trimmed)) return false;
  const parsed = parseAbsoluteUrl(trimmed);
  return parsed !== null && parsed.username === "" && parsed.password === "";
}

/**
 * Whether a URL points at this app: its host name equals the app's or a canonical host's, compared lowercase and exactly
 * (never as a substring), with the fully qualified spelling `resolve.kleros.io.` read as `resolve.kleros.io`.
 * Ports are ignored, so a dev server's `localhost:5173` matches its own links.
 */
function isSelfLink(url: string, hosts: SelfHosts): boolean {
  const hostname = parseAbsoluteUrl(url.trim())?.hostname;
  if (hostname === undefined) return false;
  const target = canonicalHostname(hostname);
  return [hosts.appHost, ...hosts.canonicalHosts].some((host) => hostnameOf(host) === target);
}

export function resolveArbitrableAppLink(uri: unknown, hosts: SelfHosts): string | null {
  if (typeof uri !== "string" || !isSafeNavigationUrl(uri)) return null;
  const url = uri.trim();
  return isSelfLink(url, hosts) ? null : url;
}

function hostnameOf(host: string): string | null {
  const hostname = parseAbsoluteUrl(`https://${host.trim()}`)?.hostname;
  return hostname === undefined ? null : canonicalHostname(hostname);
}

/** The fully qualified spelling, with a final `.`, names the same DNS host. */
function canonicalHostname(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}
