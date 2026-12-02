import * as core from "@dispute-resolver/core";
import type { DisputeLookup } from "@dispute-resolver/core";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadResult } from "../../atlas";
import { fakeUploader } from "../../test/atlas";
import { deferred, testCourt, testDetails, testDisputeEvent, testEvidenceList, testFamily, testFoundLookup, testOkMetaEvidence } from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import { createTestWallet, installOfflineAppKitEnvironment } from "../../test/wallet";
import { CasePage, UPDATING_MESSAGE } from "../case";
import { useCreateDispute } from "./useCreateDispute";

vi.mock("@dispute-resolver/core", async (importOriginal) => (await import("../../test/data/mockCoreReads")).mockCoreReads(importOriginal));

type CreateAction = ReturnType<typeof useCreateDispute>;

const INPUT: core.CreateDisputeInput = {
  courtId: 0n,
  votes: 3n,
  category: "",
  title: "Rent deposit",
  description: "",
  questionType: "single-select",
  question: "Should the deposit be returned?",
  options: [
    { title: "Yes", description: "" },
    { title: "No", description: "" },
  ],
  aliases: {},
  primaryDocument: null,
};

const PAGE = testFoundLookup({ period: 0 });
const MOVED: DisputeLookup = { ...PAGE, dispute: { ...PAGE.dispute, period: 1, lastPeriodChange: PAGE.dispute.lastPeriodChange + 600 } };

/** The lookups the case page's watcher made itself, answered when the test says so. */
let checks: ReturnType<typeof deferred<DisputeLookup>>[] = [];

function Harness({ onAction }: { readonly onAction: (action: CreateAction) => void }) {
  const action = useCreateDispute(INPUT, null);
  useEffect(() => {
    onAction(action);
  });
  return null;
}

async function returnTo(lookup: DisputeLookup): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
  });
  const check = checks.at(-1);
  if (check === undefined) throw new Error("The return started no check.");
  await act(async () => {
    check.resolve(lookup);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  checks = [];
  // jsdom's `document.hidden` is a read-only getter, so the test shadows it: the tab is in view.
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  // jsdom has no ResizeObserver, which the library accordion uses; this double stubs it with the rest of the browser surface.
  installOfflineAppKitEnvironment();
  Object.defineProperty(HTMLElement.prototype, "inert", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("inert");
    },
  });
  vi.mocked(core.lookupDispute).mockImplementation((context) => {
    // The page's query passes its abort signal; the watcher's own lookup has none.
    if (context.signal !== undefined) return Promise.resolve(PAGE);
    const answer = deferred<DisputeLookup>();
    checks.push(answer);
    return answer.promise;
  });
  vi.mocked(core.detectFamily).mockResolvedValue(testFamily());
  vi.mocked(core.loadMetaEvidence).mockResolvedValue(testOkMetaEvidence({ title: "Dispute title" }));
  vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: testDisputeEvent() });
  vi.mocked(core.loadEvidence).mockResolvedValue({ ok: true, value: testEvidenceList() });
  vi.mocked(core.listCourts).mockResolvedValue({ ok: true, value: [testCourt({ name: "General Court" })] });
  vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) => Promise.resolve(testDetails({ status: "found", ...found })));
  vi.mocked(core.readArbitrationCost).mockResolvedValue({ ok: true, value: 10n ** 16n });
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "hidden");
  Reflect.deleteProperty(HTMLElement.prototype, "inert");
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Create's run and the case page's reload on return", () => {
  it("a Create run still uploading its meta-evidence keeps the case page from reloading, and the first return after the run ends reloads it once", async () => {
    const upload = deferred<UploadResult>();
    const reload = vi.fn<() => void>();
    const found: { action: CreateAction | null } = { action: null };
    const wallet = createTestWallet({ chainId: 1 });
    renderWithProviders(
      <>
        <Routes>
          <Route path="cases/:id?" element={<CasePage reload={reload} />} />
        </Routes>
        <Harness
          onAction={(action) => {
            found.action = action;
          }}
        />
      </>,
      { path: "/1/cases/1", wallet, uploader: fakeUploader({ uploadJson: () => upload.promise }) },
    );
    await act(async () => {
      await wallet.connect();
    });
    await waitFor(() => {
      expect(within(screen.getByRole("region", { name: "Dispute #1" })).getByText("General Court")).toBeInTheDocument();
    });

    act(() => {
      void found.action?.create();
    });
    await returnTo(MOVED);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByText(UPDATING_MESSAGE)).toBeNull();

    await act(async () => {
      upload.resolve({ ok: false, error: "upload-failed", message: "The upload failed." });
      await upload.promise;
    });
    await returnTo(MOVED);
    expect(reload).toHaveBeenCalledOnce();
    expect(screen.getByText(UPDATING_MESSAGE)).toBeInTheDocument();
  });
});
