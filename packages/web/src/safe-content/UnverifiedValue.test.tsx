import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Attachment } from "./Attachment";
import { UnverifiedValue } from "./UnverifiedValue";

const LONG = `ipfs://${"x".repeat(100)}${"y".repeat(20_000)}${"z".repeat(200_000)}`;

/** Every attribute value in `root`, so a test can check that the stored value never leaks into one. */
function attributeValues(root: Element): string[] {
  return [root, ...root.querySelectorAll("*")].flatMap((element) => [...element.attributes].map((attribute) => attribute.value));
}

describe("UnverifiedValue", () => {
  it("shows a short value whole, with a copy control and no expand control", () => {
    render(<UnverifiedValue value="http://example.com/file.pdf" />);
    expect(screen.getByText("http://example.com/file.pdf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show full link" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows the first 120 characters of a long value, then up to 10,000 after Show full link", async () => {
    const user = userEvent.setup();
    const { container } = render(<UnverifiedValue value={LONG} />);
    expect(container).toHaveTextContent(`${LONG.slice(0, 120)}…`);
    expect(container.textContent).not.toContain(LONG.slice(0, 121));
    await user.click(screen.getByRole("button", { name: "Show full link" }));
    expect(container).toHaveTextContent(`${LONG.slice(0, 10_000)}…`);
    expect(container.textContent).not.toContain(LONG.slice(0, 10_001));
    expect(screen.queryByRole("button", { name: "Show full link" })).toBeNull();
  });

  it("copies the exact value, not the shown part", async () => {
    const user = userEvent.setup();
    render(<UnverifiedValue value={LONG} />);
    await user.click(screen.getByRole("button", { name: "Copy link" }));
    await expect(navigator.clipboard.readText()).resolves.toBe(LONG);
  });

  it("never puts the value in an attribute, collapsed or expanded", async () => {
    const user = userEvent.setup();
    const short = "javascript:alert(document.domain)";
    const { container, rerender } = render(<UnverifiedValue value={short} />);
    expect(attributeValues(container).filter((value) => value.includes(short))).toEqual([]);
    rerender(<UnverifiedValue value={LONG} />);
    expect(attributeValues(container).filter((value) => value.includes(LONG.slice(0, 40)))).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Show full link" }));
    expect(attributeValues(container).filter((value) => value.includes(LONG.slice(0, 40)))).toEqual([]);
  });

  it("collapses again when the value changes", async () => {
    const user = userEvent.setup();
    const other = "o".repeat(300);
    const { container, rerender } = render(<UnverifiedValue value={LONG} />);
    await user.click(screen.getByRole("button", { name: "Show full link" }));
    rerender(<UnverifiedValue value={other} />);
    expect(container).toHaveTextContent(`${other.slice(0, 120)}…`);
    expect(screen.getByRole("button", { name: "Show full link" })).toBeInTheDocument();
  });
});

describe("Attachment shown as text", () => {
  it("bounds a long refused value and offers to copy it", () => {
    const { container } = render(<Attachment attachment={{ kind: "text", text: LONG }} />);
    expect(container).toHaveTextContent(`${LONG.slice(0, 120)}…`);
    expect(container.textContent).not.toContain(LONG.slice(0, 121));
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
