import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { UploadResult } from "../../atlas";
import { fakeUploader, testPdf, type FakeUploader } from "../../test/atlas";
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
  const view = renderWithProviders(
    <>
      {probe}
      <EvidenceSection dispute={dispute} chain={testChain(1)} />
    </>,
    { wallet: await createConnectedTestWallet(), uploader },
  );
  return { held, user: userEvent.setup(), view };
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

function chooseFile(modal: HTMLElement): void {
  const input = modal.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("The modal has no file input.");
  fireEvent.change(input, { target: { files: [testPdf("contract.pdf")] } });
}

describe("evidence holds", () => {
  it.each([
    { field: "title", label: "Evidence Title" },
    { field: "description", label: "Evidence Description" },
  ])("the open modal holds the page with nothing typed, and a typed $field holds it after the modal closes", async ({ label }) => {
    const { held, user } = await renderSection();
    const modal = await openModal(user);
    expect(held()).toBe(true);
    await user.type(within(modal).getByLabelText(label), "The signed contract.");
    await closeModal(user, modal);
    expect(held()).toBe(true);
  });

  it("an attachment upload still running holds the page after the modal closed during it", async () => {
    const { held, user } = await renderSection(fakeUploader({ upload: () => new Promise<UploadResult>(() => undefined) }));
    const modal = await openModal(user);
    chooseFile(modal);
    await closeModal(user, modal);
    expect(held()).toBe(true);
  });

  it("a draft with only an attachment holds the page after the modal closes", async () => {
    const { held, user } = await renderSection();
    const modal = await openModal(user);
    chooseFile(modal);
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

  it("the evidence.json upload holds the page after the section unmounts during it", async () => {
    const upload = deferred<UploadResult>();
    const { held, user, view } = await renderSection(fakeUploader({ uploadJson: () => upload.promise }));
    const modal = await openModal(user);
    await user.click(within(modal).getByRole("button", { name: /^(Submit|Awaiting Confirmation)$/ }));
    view.rerender(null);
    expect(held()).toBe(true);
  });
});
