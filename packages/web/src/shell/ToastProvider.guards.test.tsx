import { act, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestWallet, walletWrapper } from "../test/wallet";
import { useCommitGuards } from "../wallet";
import { ToastProvider, useToast } from "./ToastProvider";
import type { ToastInput } from "./types";

/** The fade-out after a dismissal, on the fallback clock: jsdom loads no stylesheet to read it from. */
const CLOSE_MS = 250;

const FAILED: ToastInput = { variant: "error", title: "Transaction failed", autoHideMs: null };

function renderToasts() {
  const Wallet = walletWrapper(createTestWallet());
  function Wrapper({ children }: { readonly children?: ReactNode }) {
    return (
      <Wallet>
        <ToastProvider>{children}</ToastProvider>
      </Wallet>
    );
  }
  const { result } = renderHook(() => ({ toaster: useToast(), guards: useCommitGuards() }), { wrapper: Wrapper });
  return { toaster: () => result.current.toaster, clear: () => result.current.guards().clear };
}

function toastsShown(): number {
  return screen.getByRole("region", { name: "Notifications" }).querySelectorAll(":scope > output").length;
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ToastProvider for the page-wide guards", () => {
  it("a toast refuses a commit from the call that shows it, before the page renders it", () => {
    const { toaster, clear } = renderToasts();
    expect(clear()).toBe(true);
    act(() => {
      toaster().show(FAILED);
      expect(toastsShown()).toBe(0);
      expect(clear()).toBe(false);
    });
    expect(toastsShown()).toBe(1);
  });

  it("a dismissed toast refuses a commit while it closes, and the page is free once it is gone", () => {
    const { toaster, clear } = renderToasts();
    let id = -1;
    act(() => {
      id = toaster().show(FAILED);
    });
    act(() => {
      toaster().dismiss(id);
    });
    advance(CLOSE_MS - 1);
    expect(clear()).toBe(false);
    advance(1);
    expect(toastsShown()).toBe(0);
    expect(clear()).toBe(true);
  });

  it("an update that shows a removed toast again refuses a commit again", () => {
    const { toaster, clear } = renderToasts();
    let id = -1;
    act(() => {
      id = toaster().show(FAILED);
    });
    act(() => {
      toaster().dismiss(id);
    });
    advance(CLOSE_MS);
    expect(clear()).toBe(true);
    act(() => {
      toaster().update(id, FAILED);
      expect(clear()).toBe(false);
    });
  });
});
