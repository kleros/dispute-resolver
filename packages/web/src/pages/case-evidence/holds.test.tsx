import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { UploadResult } from "../../atlas";
import { fakeUploader, type FakeUploader } from "../../test/atlas";
import { deferred, sectionReady, testCaseDispute, testChain, testDisputeEvent, testEvidenceList, testFamily, testFoundLookup, testWriteContext } from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import { createConnectedTestWallet, probeHolds } from "../../test/wallet";
import { EvidenceSection } from "./EvidenceSection";

async function renderSection(uploader: FakeUploader = fakeUploader()) {
  const dispute = testCaseDispute({
    lookup: sectionReady(testFoundLookup({ period: 0 })),
    family: sectionReady(testFamily()),
    disputeEvent: sectionReady(testDisputeEvent()),
    evidence: sectionReady(testEvidenceList([])),
    appealDecisions: sectionReady([]),
    write: sectionReady(testWriteContext()),
  });
  const { probe, held } = probeHolds();
  renderWithProviders(
    <>
      {probe}
      <EvidenceSection dispute={dispute} chain={testChain(1)} />
    </>,
    { wallet: await createConnectedTestWallet(), uploader },
  );
  return { held, user: userEvent.setup() };
}

async function openModal(user: UserEvent): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name: "Submit New Evidence" }));
  return screen.getByRole("dialog", { name: "Submit Evidence" });
}

async function closeModal(user: UserEvent, modal: HTMLElement): Promise<void> {
  await user.click(within(modal).getByRole("button", { name: "Return" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
}

describe("evidence holds", () => {
  it("the evidence modal holds the page while it is open, even with nothing typed", async () => {
    const { held, user } = await renderSection();
    expect(held()).toBe(false);
    const modal = await openModal(user);
    expect(held()).toBe(true);
    await closeModal(user, modal);
    expect(held()).toBe(false);
  });

  it("a draft with text holds the page after the modal closes, until its text is gone", async () => {
    const { held, user } = await renderSection();
    let modal = await openModal(user);
    await user.type(within(modal).getByLabelText("Evidence Description"), "The signed contract.");
    await closeModal(user, modal);
    expect(held()).toBe(true);

    modal = await openModal(user);
    await user.clear(within(modal).getByLabelText("Evidence Description"));
    await closeModal(user, modal);
    expect(held()).toBe(false);
  });

  it("a draft with only an attachment holds the page after the modal closes", async () => {
    const { held, user } = await renderSection();
    const modal = await openModal(user);
    const input = modal.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("The modal has no file input.");
    fireEvent.change(input, { target: { files: [new File(["%PDF-1.4"], "contract.pdf", { type: "application/pdf" })] } });
    expect(await within(modal).findByText("Uploaded contract.pdf.")).toBeInTheDocument();
    await closeModal(user, modal);
    expect(held()).toBe(true);
  });

  it("the evidence.json upload holds the page until the notice of its failure takes over, and that notice holds it until the modal opens again and closes", async () => {
    const upload = deferred<UploadResult>();
    const { held, user } = await renderSection(fakeUploader({ uploadJson: () => upload.promise }));
    let modal = await openModal(user);
    await user.click(within(modal).getByRole("button", { name: /^(Submit|Awaiting Confirmation)$/ }));
    await closeModal(user, modal);
    expect(held()).toBe(true);

    await act(async () => {
      upload.resolve({ ok: false, error: "upload-failed", message: "The upload failed." });
      // The submission has run to its end, and the page has not rendered the notice yet.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByText("The upload failed.")).toBeNull();
      expect(held()).toBe(true);
    });
    expect(screen.getByText("The upload failed.")).toBeInTheDocument();
    expect(held()).toBe(true);

    modal = await openModal(user);
    expect(screen.queryByText("The upload failed.")).toBeNull();
    await closeModal(user, modal);
    expect(held()).toBe(false);
  });
});
