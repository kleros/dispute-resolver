import { useEffect, useState } from "react";
import { loadCheckedImage } from "./imageGuard";

export type CheckedImage = { readonly status: "loading" } | { readonly status: "ready"; readonly src: string } | { readonly status: "failed" };

/** How far outside the viewport an image starts its check. */
const NEAR_SCREEN_MARGIN = "200px";

function useNearScreen(element: Element | null): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (near || element === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: NEAR_SCREEN_MARGIN },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [element, near]);

  return near;
}

const revoke = (src: string | null): void => {
  if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
};

interface SharedCheck {
  readonly result: Promise<string | null>;
  readonly controller: AbortController;
  users: number;
}

/** One check per URL, shared by every image showing it, so a page that repeats an image downloads and keeps one copy. */
const sharedChecks = new Map<string, SharedCheck>();

function acquireCheck(url: string): Promise<string | null> {
  let check = sharedChecks.get(url);
  if (check === undefined) {
    const controller = new AbortController();
    check = { result: loadCheckedImage(url, { signal: controller.signal }), controller, users: 0 };
    sharedChecks.set(url, check);
  }
  check.users++;
  return check.result;
}

/** The last user aborts the check and revokes its blob. */
function releaseCheck(url: string): void {
  const check = sharedChecks.get(url);
  if (check === undefined || --check.users > 0) return;
  sharedChecks.delete(url);
  check.controller.abort();
  check.result.then(revoke, () => undefined);
}

/**
 * Runs an https image through `loadCheckedImage` once the element given to `ref` is within 200px of the viewport.
 * The check is shared per URL; the last user to unmount or change URL aborts it and revokes its blob.
 */
export function useCheckedImage(url: string | null): CheckedImage & { readonly ref: (element: Element | null) => void } {
  const [element, setElement] = useState<Element | null>(null);
  const near = useNearScreen(element);
  const [result, setResult] = useState<{ readonly url: string; readonly image: CheckedImage } | null>(null);

  useEffect(() => {
    if (url === null || !near) return;
    let active = true;
    acquireCheck(url)
      .then((src) => {
        if (active) setResult({ url, image: src === null ? { status: "failed" } : { status: "ready", src } });
      })
      .catch(() => {
        if (active) setResult({ url, image: { status: "failed" } });
      });
    return () => {
      active = false;
      releaseCheck(url);
      // The blob may be revoked once released, so it must not be served if this URL comes back.
      setResult((previous) => (previous?.url === url ? null : previous));
    };
  }, [url, near]);

  let image: CheckedImage = { status: "loading" };
  if (url === null) image = { status: "failed" };
  else if (result?.url === url) image = result.image;
  return { ...image, ref: setElement };
}
