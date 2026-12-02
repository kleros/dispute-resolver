import * as core from "@dispute-resolver/core";
import { act, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadResult } from "../../atlas";
import { TEST_UPLOAD_PATH, fakeUploader } from "../../test/atlas";
import { deferred } from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import { createTestWallet, heldWriteController, probeHolds, type HeldWriteController } from "../../test/wallet";
import { useCreateDispute } from "./useCreateDispute";

vi.mock("@dispute-resolver/core", async (importOriginal) => (await import("../../test/data/mockCoreReads")).mockCoreReads(importOriginal));

const writes = vi.hoisted(() => ({ controller: null as HeldWriteController | null }));

vi.mock("../../wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wallet")>();
  return {
    ...actual,
    useWrite: () => {
      if (writes.controller === null) throw new Error("No fake write controller for this test.");
      return writes.controller.useWrite();
    },
  };
});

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

function Harness({ onAction }: { readonly onAction: (action: CreateAction) => void }) {
  const action = useCreateDispute(INPUT, null);
  useEffect(() => {
    onAction(action);
  });
  return null;
}

async function renderCreate(uploadJson: () => Promise<UploadResult>) {
  const found: { action: CreateAction | null } = { action: null };
  const wallet = createTestWallet({ chainId: 1 });
  const { probe, held } = probeHolds();
  renderWithProviders(
    <>
      {probe}
      <Harness
        onAction={(action) => {
          found.action = action;
        }}
      />
    </>,
    { path: "/1", wallet, uploader: fakeUploader({ uploadJson }) },
  );
  await act(async () => {
    await wallet.connect();
  });
  const create = () => {
    if (found.action === null) throw new Error("The harness has not rendered.");
    void found.action.create();
  };
  return { create, held };
}

beforeEach(() => {
  vi.mocked(core.readArbitrationCost).mockResolvedValue({ ok: true, value: 10n ** 16n });
  writes.controller = heldWriteController([{ phase: "pending" }]);
});

afterEach(() => {
  writes.controller = null;
  vi.clearAllMocks();
});

describe("Create holds", () => {
  it("Create holds the page for its whole run, from the meta-evidence upload until its transaction settles", async () => {
    const upload = deferred<UploadResult>();
    const { create, held } = await renderCreate(() => upload.promise);
    expect(held()).toBe(false);
    act(() => {
      create();
    });
    expect(held()).toBe(true);

    upload.resolve({ ok: true, path: TEST_UPLOAD_PATH });
    await waitFor(() => {
      expect(writes.controller?.executions).toHaveLength(1);
    });
    expect(held()).toBe(true);

    await act(async () => {
      writes.controller?.release([{ phase: "rejected" }]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(held()).toBe(false);
    });
  });
});
