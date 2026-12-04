import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import type { WriteOutcome } from "./types";

export interface WritesInFlight {
  /** The write held under `key`, until it settles. */
  find(key: string): Promise<WriteOutcome> | undefined;
  has(key: string): boolean;
  hold(key: string, write: Promise<WriteOutcome>): void;
  /** Holds the page against an automatic reload until the returned function is called; calling it again does nothing. */
  begin(): () => void;
  /** Holds the page until `work` settles; returns `work`. */
  holdUntilSettled<T>(work: Promise<T>): Promise<T>;
  /** Something holds the page. */
  isHeld(): boolean;
  /** Moves at every start and every end of a page hold. */
  generation(): number;
}

/** Without the provider nothing is held, and every screen keeps its own busy state. */
const NOTHING_HELD: WritesInFlight = {
  find: () => undefined,
  has: () => false,
  hold: () => undefined,
  begin: () => () => undefined,
  holdUntilSettled: (work) => work,
  isHeld: () => false,
  generation: () => 0,
};

const WritesInFlightContext = createContext<WritesInFlight>(NOTHING_HELD);

function createWritesInFlight(): WritesInFlight {
  const held = new Map<string, Promise<WriteOutcome>>();
  let holds = 0;
  let generation = 0;
  const begin = () => {
    holds += 1;
    generation += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      holds -= 1;
      generation += 1;
    };
  };
  return {
    find: (key) => held.get(key),
    has: (key) => held.has(key),
    hold(key, write) {
      held.set(key, write);
      const release = () => {
        if (held.get(key) === write) held.delete(key);
      };
      void write.then(release, release);
    },
    begin,
    holdUntilSettled(work) {
      const end = begin();
      void work.then(end, end);
      return work;
    },
    isHeld: () => holds > 0,
    generation: () => generation,
  };
}

/**
 * Above the routes, so a screen that navigation remounts finds the write its earlier mount started. Nothing is stored:
 * a reload ends the wait, as it does for a dropped transaction.
 */
export function WritesInFlightProvider({ children }: { readonly children?: ReactNode }) {
  const [writes] = useState(createWritesInFlight);
  return <WritesInFlightContext.Provider value={writes}>{children}</WritesInFlightContext.Provider>;
}

export function useWritesInFlight(): WritesInFlight {
  return useContext(WritesInFlightContext);
}

/**
 * Holds the page while `active` and the calling component is mounted. The hold ends in the effect's cleanup, since an
 * unmount fires none of the component's own change callbacks.
 */
export function useHoldWhile(active: boolean): void {
  const holds = useWritesInFlight();
  useLayoutEffect(() => (active ? holds.begin() : undefined), [active, holds]);
}
