import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { TEST_UPLOAD_PATH, TestAtlasProvider, fakeUploader, testPdf, type FakeUploader } from "../test/atlas";
import { deferred } from "../test/data";
import { createConnectedTestWallet, holdsWrapper } from "../test/wallet";
import { AtlasFileField } from "./AtlasFileField";
import type { UploadResult, UploadedFile } from "./types";

function Field({ uploader, mounted }: { readonly uploader: FakeUploader; readonly mounted: boolean }) {
  const [value, setValue] = useState<UploadedFile | null>(null);
  return (
    <TestAtlasProvider uploader={uploader}>
      {mounted ? (
        <AtlasFileField
          role="evidence"
          label="Attachment"
          value={value}
          onUploaded={setValue}
          onCleared={() => {
            setValue(null);
          }}
        />
      ) : null}
    </TestAtlasProvider>
  );
}

async function renderField(uploader: FakeUploader) {
  const { wrapper, held } = holdsWrapper(await createConnectedTestWallet());
  const view = render(<Field uploader={uploader} mounted />, { wrapper });
  const choose = (name: string) => {
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("The field has no file input.");
    fireEvent.change(input, { target: { files: [testPdf(name)] } });
  };
  const unmount = () => {
    view.rerender(<Field uploader={uploader} mounted={false} />);
  };
  return { held, choose, unmount };
}

describe("AtlasFileField holds", () => {
  it("an upload holds the page from the chosen file until it settles, its sign-in included, even after the field unmounts", async () => {
    const upload = deferred<UploadResult>();
    const { held, choose, unmount } = await renderField(fakeUploader({ upload: () => upload.promise }));
    expect(held()).toBe(false);
    choose("brief.pdf");
    expect(held()).toBe(true);

    unmount();
    expect(held()).toBe(true);
    await act(async () => {
      upload.resolve({ ok: true, path: TEST_UPLOAD_PATH });
      await upload.promise;
    });
    expect(held()).toBe(false);
  });

  it("the failure line holds the page until a later file uploads", async () => {
    const uploader = fakeUploader();
    uploader.upload.mockResolvedValueOnce({ ok: false, error: "upload-failed", message: "The upload failed." });
    const { held, choose } = await renderField(uploader);
    choose("brief.pdf");
    expect(await screen.findByText("The upload failed.")).toBeInTheDocument();
    expect(held()).toBe(true);

    choose("brief.pdf");
    expect(await screen.findByText("Uploaded brief.pdf.")).toBeInTheDocument();
    expect(held()).toBe(false);
  });
});
