import { act } from "@testing-library/react";

export type Trigger = "visibilitychange" | "online";

/** jsdom's `document.hidden` is a read-only getter, so the test shadows it. */
export function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

export function supportInert(): void {
  Object.defineProperty(HTMLElement.prototype, "inert", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("inert");
    },
    set(this: HTMLElement, value: boolean) {
      this.toggleAttribute("inert", value);
    },
  });
}

export function dropInertSupport(): void {
  Reflect.deleteProperty(HTMLElement.prototype, "inert");
}

/** The tab comes back into view, or the connection comes back while it is in view. */
export async function comeBack(trigger: Trigger = "visibilitychange"): Promise<void> {
  await act(async () => {
    setHidden(false);
    if (trigger === "visibilitychange") document.dispatchEvent(new Event("visibilitychange"));
    else window.dispatchEvent(new Event("online"));
    await Promise.resolve();
  });
}
