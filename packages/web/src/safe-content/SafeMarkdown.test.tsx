import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCheckedImage } from "./imageGuard";
import { SafeMarkdown } from "./SafeMarkdown";

vi.mock("./imageGuard", async (importOriginal) => ({ ...(await importOriginal<typeof import("./imageGuard")>()), loadCheckedImage: vi.fn(() => Promise.resolve(null)) }));

function renderMarkdown(source: string, className?: string): HTMLElement {
  const root = render(<SafeMarkdown source={source} className={className} />).container.firstElementChild;
  if (!(root instanceof HTMLElement)) throw new Error("SafeMarkdown rendered no root element.");
  return root;
}

function timedRender(source: string): { root: HTMLElement; elapsed: number } {
  const started = performance.now();
  const root = renderMarkdown(source);
  return { root, elapsed: performance.now() - started };
}

describe("SafeMarkdown raw HTML", () => {
  it("renders inline and block HTML as text, never as elements", () => {
    const root = renderMarkdown('Some <b>bold</b> <script>alert(1)</script>\n\n<div onclick="alert(1)">\nblock\n</div>\n\n<iframe src="https://evil.example"></iframe>');
    expect(root.querySelector("b, script, div, iframe")).toBeNull();
    expect(root).toHaveTextContent("<script>alert(1)</script>");
    expect(root).toHaveTextContent('<div onclick="alert(1)">');
  });
});

describe("SafeMarkdown links", () => {
  it.each(["[x](javascript:alert(1))", "[x](JAVASCRIPT:alert(1))", "[x](data:text/html,hi)", "<javascript:alert(1)>", "[x][r]\n\n[r]: javascript:alert(1)"])(
    "gives %j no javascript: or data: href",
    (source) => {
      const root = renderMarkdown(source);
      expect(root.querySelector("a")).toBeNull();
      expect(root.querySelector("[href]")).toBeNull();
    },
  );
});

const observerState = { nearScreen: true };

/** An `IntersectionObserver` that reports each observed element as near the screen when `observerState.nearScreen` is set. */
class StubIntersectionObserver {
  static readonly instances: StubIntersectionObserver[] = [];
  readonly elements: Element[] = [];

  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    StubIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.push(element);
    if (observerState.nearScreen) this.report();
  }

  disconnect(): void {
    this.elements.length = 0;
  }

  report(): void {
    const entries = this.elements.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry);
    if (entries.length > 0) this.callback(entries, this as unknown as IntersectionObserver);
  }
}

beforeEach(() => {
  observerState.nearScreen = true;
  StubIntersectionObserver.instances.length = 0;
  vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SafeMarkdown images", () => {
  const CID = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("SafeMarkdown fetched outside loadCheckedImage"))),
    );
  });

  afterEach(() => {
    vi.mocked(loadCheckedImage).mockReset().mockResolvedValue(null);
    vi.unstubAllGlobals();
  });

  const GATEWAY_URL = `https://cdn.kleros.link/ipfs/${CID}/a.png`;
  const SIGNAL = expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }) as unknown;

  it.each([`/ipfs/${CID}/a.png`, `https://ipfs.io/ipfs/${CID}/a.png`])("shows the gateway image for %j once the check accepts it", async (src) => {
    vi.mocked(loadCheckedImage).mockResolvedValue(GATEWAY_URL);
    const root = renderMarkdown(`![diagram](${src})`);
    expect(root.querySelector("img")).toBeNull();
    const image = await screen.findByRole("img", { name: "diagram" });
    expect(image).toHaveAttribute("src", GATEWAY_URL);
    expect(loadCheckedImage).toHaveBeenCalledWith(GATEWAY_URL, SIGNAL);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows a refused gateway image as a notice with a link behind a confirmation, never as an image", async () => {
    const root = renderMarkdown(`![diagram](/ipfs/${CID}/a.png)`);
    expect(await screen.findByText("Image could not be shown")).toBeInTheDocument();
    expect(root.querySelector("img")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Open file" }));
    const link = within(await screen.findByRole("dialog")).getByRole("link");
    expect(link).toHaveAttribute("href", GATEWAY_URL);
  });

  it.each([
    ["a gateway image", `/ipfs/${CID}/a.png`, GATEWAY_URL],
    ["an image from another server", "https://example.com/a.png", "blob:checked"],
  ])("bounds the size of %s whatever its file says", async (_name, src, checked) => {
    vi.mocked(loadCheckedImage).mockResolvedValue(checked);
    renderMarkdown(`![diagram](${src})`);
    const classes = (await screen.findByRole("img", { name: "diagram" })).classList;
    expect(classes).toContain("max-w-full");
    expect(classes).toContain("object-contain");
    expect([...classes].filter((name) => /^max-h-\[\d+(px|rem|em|ch|vh|vw|svh|lvh|dvh)\]$/.test(name))).toHaveLength(1);
  });

  it("shows an image from another server from the checked blob URL", async () => {
    vi.mocked(loadCheckedImage).mockResolvedValue("blob:checked");
    renderMarkdown("![diagram](https://example.com/a.png)");
    expect(await screen.findByRole("img", { name: "diagram" })).toHaveAttribute("src", "blob:checked");
    expect(loadCheckedImage).toHaveBeenCalledWith("https://example.com/a.png", SIGNAL);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["the blob URL of another server's image", "https://example.com/a.png", "blob:checked", ["blob:checked"]],
    ["nothing for a gateway image", `/ipfs/${CID}/a.png`, GATEWAY_URL, []],
  ])("revokes %s when the image leaves the page", async (_name, src, checked, revoked) => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { revokeObjectURL: revoke }));
    vi.mocked(loadCheckedImage).mockResolvedValue(checked);
    const { unmount } = render(<SafeMarkdown source={`![diagram](${src})`} />);
    await screen.findByRole("img", { name: "diagram" });
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revoke.mock.calls.flat()).toEqual(revoked);
  });

  it("checks an image repeated on the page once, and revokes its blob only when the last copy leaves", async () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { revokeObjectURL: revoke }));
    vi.mocked(loadCheckedImage).mockResolvedValue("blob:checked");
    const first = render(<SafeMarkdown source="![a](https://example.com/a.png)" />);
    const second = render(<SafeMarkdown source="![b](https://example.com/a.png)" />);
    expect(await screen.findAllByRole("img")).toHaveLength(2);
    expect(loadCheckedImage).toHaveBeenCalledTimes(1);
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revoke).not.toHaveBeenCalled();
    second.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revoke.mock.calls.flat()).toEqual(["blob:checked"]);
  });

  it("shows the fallback when the browser cannot decode a checked image", async () => {
    vi.mocked(loadCheckedImage).mockResolvedValue("blob:checked");
    renderMarkdown("![diagram](https://example.com/a.png)");
    fireEvent.error(await screen.findByRole("img", { name: "diagram" }));
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("button", { name: "Image from example.com" })).toBeInTheDocument();
  });

  it("starts the check only when the image comes within 200px of the screen", async () => {
    observerState.nearScreen = false;
    vi.mocked(loadCheckedImage).mockResolvedValue("blob:checked");
    renderMarkdown("![diagram](https://example.com/a.png)");
    expect(loadCheckedImage).not.toHaveBeenCalled();
    expect(StubIntersectionObserver.instances.map((observer) => observer.options?.rootMargin)).toEqual(["200px"]);
    act(() => {
      for (const observer of StubIntersectionObserver.instances) observer.report();
    });
    expect(await screen.findByRole("img", { name: "diagram" })).toHaveAttribute("src", "blob:checked");
    expect(loadCheckedImage).toHaveBeenCalledTimes(1);
  });

  it("aborts the check when the image leaves the page before it ends", () => {
    vi.mocked(loadCheckedImage).mockReturnValue(new Promise(() => undefined));
    const { unmount } = render(<SafeMarkdown source="![diagram](https://example.com/a.png)" />);
    const signal = vi.mocked(loadCheckedImage).mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("names the host of a refused image from another server and opens it only behind a confirmation", async () => {
    const root = renderMarkdown("![diagram](https://example.com/a.png)");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Image from example.com" }));
    expect(root.querySelector("img")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("example.com");
    const link = within(dialog).getByRole("link", { name: "https://example.com/a.png" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("opens the confirmation, not the surrounding link, when the placeholder sits inside a link", async () => {
    renderMarkdown("[![diagram](https://example.com/a.png)](https://example.org)");
    const followed = fireEvent.click(await screen.findByRole("button", { name: "Image from example.com" }));
    expect(followed).toBe(false);
    expect(screen.getByRole("dialog")).toHaveTextContent("example.com");
  });

  it.each([
    "![alt text](http://example.com/a.png)",
    "![alt text](//example.com/a.png)",
    "![alt text](/a.png)",
    "![alt text](javascript:alert(1))",
    "![alt text](data:image/png;base64,AAAA)",
  ])("renders no image for %j, only its alt text", (source) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("img, button")).toBeNull();
    expect(root).toHaveTextContent("alt text");
  });

  it.each(["https://user:secret@example.com/a.png", `https://cdn.kleros.link@evil.example/ipfs/${CID}/a.png`])(
    "never checks or offers an image whose URL has a username or password part: %s",
    async (src) => {
      vi.mocked(loadCheckedImage).mockResolvedValue("blob:checked");
      const root = renderMarkdown(`![alt text](${src})`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(loadCheckedImage).not.toHaveBeenCalled();
      expect(root.querySelector("img, button")).toBeNull();
      expect(root).toHaveTextContent("alt text");
    },
  );
});

describe("SafeMarkdown structure", () => {
  it("renders CommonMark structure through React", () => {
    const root = renderMarkdown("# Heading\n\nText with *emphasis* and `code`.\n\n- one\n- two\n\n> quote");
    expect(screen.getByRole("heading", { name: "Heading" })).toBeInTheDocument();
    expect(root.querySelector("em")).toHaveTextContent("emphasis");
    expect(root.querySelector("code")).toHaveTextContent("code");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(root.querySelector("blockquote")).toHaveTextContent("quote");
  });

  it("puts the caller's class on its root", () => {
    expect(renderMarkdown("text", "custom")).toHaveClass("custom");
  });

  it("renders nothing but its root for an empty source", () => {
    expect(renderMarkdown("")).toBeEmptyDOMElement();
  });
});

describe("SafeMarkdown GitHub-flavored syntax of remark-parse 5", () => {
  it("reads a literal URL before the emphasis inside it and renders one link", () => {
    const root = renderMarkdown("https://x(*https://y*)");
    const links = [...root.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://x(*https://y*"]);
    expect(links[0]?.querySelector("em")).toHaveTextContent(/^https:\/\/y$/);
    expect(root.querySelector("p")).toHaveTextContent(/^https:\/\/x\(https:\/\/y\)$/);
  });

  it("renders link syntax inside a link's label as text", () => {
    const root = renderMarkdown("[x <https://a> *<b@c.co>*](https://y) and https://z(*[d](https://e)*), ~~https://z(*[f]*)~~\n\n[f]: https://g");
    expect([...root.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["x <https://a> <b@c.co>", "https://z([d](https://e))", "https://z([f]"]);
    expect([...root.querySelectorAll("a em")].map((emphasis) => emphasis.textContent)).toEqual(["<b@c.co>", "[d](https://e)", "[f]"]);
    expect(root.querySelector("p")).toHaveTextContent(/^x <https:\/\/a> <b@c\.co> and https:\/\/z\(\[d\]\(https:\/\/e\)\), https:\/\/z\(\[f\]\)$/);
  });

  it.each([
    ["https&#58;//x", "https://x"],
    ["https:/&#47;x", "https://x"],
    ["&#104;ttps://x", "https://x"],
    ["HTTP&#58;//example.com", "HTTP://example.com"],
    ["mailto&#58;a@b.co", "mailto:a@b.co"],
    ["http\\://example.com", "http://example.com"],
  ])("a URL scheme written with a character reference or an escape (%j) is no link", (source, text) => {
    const root = renderMarkdown(`${source} and https://y`);
    expect([...root.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://y"]);
    expect(root).toHaveTextContent(`${text} and https://y`);
  });

  it("strikes through ~~text~~ but not ~single~ or escaped tildes", () => {
    const root = renderMarkdown("This is ~~struck~~ text, ~single~ and \\~~escaped~~.");
    expect([...root.querySelectorAll("del")].map((element) => element.textContent)).toEqual(["struck"]);
    expect(root).toHaveTextContent("~single~ and ~~escaped~~.");
  });

  it("finds syntax after characters outside the Basic Multilingual Plane", () => {
    const root = renderMarkdown("🧑‍⚖️🧑‍⚖️ ruled ~~twice~~");
    expect(root.querySelector("del")).toHaveTextContent("twice");
  });

  it("renders a pipe table with header cells, alignment and an escaped pipe", () => {
    const root = renderMarkdown("| Party | Claim |\n| --- | :---: |\n| Alice | 10 \\| 20 ETH |");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Party", "Claim"]);
    const cells = screen.getAllByRole("cell");
    expect(cells.map((cell) => cell.textContent)).toEqual(["Alice", "10 | 20 ETH"]);
    expect(cells[1]).toHaveStyle({ textAlign: "center" });
    expect(root).not.toHaveTextContent("---");
  });

  it("ends the table at the first line without a pipe and keeps that line as a paragraph", () => {
    const root = renderMarkdown("a | b\n--- | ---\n1 | 2\nafter");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["1", "2"]);
    expect(root.querySelector("p")).toHaveTextContent("after");
  });

  it("leaves pipe lines that follow other text as text", () => {
    const root = renderMarkdown("Intro\n| a | b |\n|---|---|");
    expect(root.querySelector("table")).toBeNull();
    expect(root).toHaveTextContent("| a | b |");
  });

  it.each([
    ["a|b\n-&#124;-", "a|b -|-"],
    ["a|b\n-\\|-", "a|b -|-"],
    ["a|b\n&#45;|-", "a|b -|-"],
    ["a|b\n&#58;-|-", "a|b :-|-"],
  ])("an alignment row with a pipe, dash or colon written as a reference or an escape (%j) is text", (source, text) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("table")).toBeNull();
    expect(root.querySelector("p")).toHaveTextContent(text);
  });

  it.each([["a&#124;b\n-|-"], ["a&#x7C;b\n-|-"], ["a&vert;b\n-|-"], ["a&verbar;b\n-|-"]])("a header row whose only pipe is a character reference (%j) is text", (source) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("table")).toBeNull();
    expect(root.querySelector("p")?.textContent).toBe("a|b\n-|-");
  });

  it("a body row whose only pipe is a character reference ends the table", () => {
    const root = renderMarkdown("a|b\n-|-\nc&#124;d");
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["a", "b"]);
    expect(screen.queryAllByRole("cell")).toEqual([]);
    const after = root.lastElementChild;
    expect(after?.tagName).toBe("P");
    expect(after?.textContent).toBe("c|d");
    expect(root.querySelectorAll("p")).toHaveLength(1);
  });

  it("a literal pipe still makes the row and a referenced pipe stays inside its cell", () => {
    renderMarkdown("a&#124;b|c\n-|-");
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["a|b", "c"]);
  });

  it.each([
    ["a\\|b\n-|-", ["a|b"], []],
    ["| a \\| b |\n|---|---|", ["a | b"], []],
    ["a|b\n-|-|-", ["a", "b"], []],
    ["a|b\n-|-\nc|", ["a", "b"], ["c"]],
    ["a|b\n-|-\nc\\|d", ["a", "b"], ["c|d"]],
    ["a|b\n-|-\nc|d|e", ["a", "b"], ["c", "d", "e"]],
  ])("a row has only its own cells, never padded to the alignment row or the widest row (%j)", (source, header, body) => {
    renderMarkdown(source);
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(header);
    expect(screen.queryAllByRole("cell").map((cell) => cell.textContent)).toEqual(body);
  });

  it("each cell takes the alignment of its column, and a cell past the alignment row has none", () => {
    renderMarkdown(":a|b\n:-|-:\nc|d|e");
    expect(screen.getAllByRole("columnheader").map((cell) => cell.style.textAlign)).toEqual(["left", "right"]);
    expect(screen.getAllByRole("cell").map((cell) => cell.style.textAlign)).toEqual(["left", "right", ""]);
  });

  it.each([
    ["a&#124;b &fjlig;j *c*\n-|-", "a|b fjj c\n-|-"],
    ["|a&#124;b &fjlig;j *c*\n-|-", "|a|b fjj c\n-|-"],
  ])("a pipe written as a character reference makes no row when its text cannot be aligned with its source, whatever pipe precedes it (%j)", (source, text) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("table")).toBeNull();
    expect(root.querySelector("p")?.textContent).toBe(text);
  });

  it.each([["a|b &fjlig;j *c*\n-|-"], ["a\\|b &fjlig;j *c*\n-|-"], ["&#124;a|b &fjlig;j *c*\n-|-"], ["a\\&#124;b|c &fjlig;j *c*\n-|-"], ["a&Vert;b|c &fjlig;j *c*\n-|-"]])(
    "a pipe written as itself or as a backslash escape still makes a row when its text cannot be aligned with its source (%j)",
    (source) => {
      expect(renderMarkdown(source).querySelector("table")).not.toBeNull();
    },
  );

  it("a body line cut from an unaligned text ends the table when its only pipe is a character reference", () => {
    const root = renderMarkdown("a|b\n-|-\nc|d *x*\ne|f\ng&#124;h &fjlig;j");
    expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
    const after = root.lastElementChild;
    expect(after?.tagName).toBe("P");
    expect(after?.textContent).toBe("g|h fjj");
  });

  it("renders task items as read-only checkboxes without their markers", () => {
    const root = renderMarkdown("- [ ] open task\n- [x] done task");
    const boxes = screen.getAllByRole("checkbox", { name: "Task" });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([false, true]);
    boxes.forEach((box) => {
      expect(box).toBeDisabled();
    });
    expect(root).not.toHaveTextContent("[x]");
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.textContent.trim())).toEqual(["open task", "done task"]);
    items.forEach((item) => {
      expect(item).toHaveClass("list-none");
    });
  });

  it("keeps raw HTML inside a table cell and a struck span as text", () => {
    const root = renderMarkdown("| a |\n|---|\n| <img src=x onerror=alert(1)> |\n\n~~<script>alert(1)</script>~~");
    expect(root.querySelector("img, script")).toBeNull();
    expect(screen.getByRole("cell")).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(root.querySelector("del")).toHaveTextContent("<script>alert(1)</script>");
  });

  it("drops the brackets of a reference no definition names and renders no link, inside emphasis and tables too", () => {
    const root = renderMarkdown("See [1], *[a] [b]* and [^1].\n\n[^1]: The note.\n\n| [x] |\n|---|\n| [y][] |");
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("p")).toHaveTextContent("See 1, a and ^1.");
    expect(root.querySelector("em")).toHaveTextContent(/^a$/);
    expect(root).toHaveTextContent("^1: The note.");
    expect(screen.getByRole("columnheader")).toHaveTextContent(/^x$/);
    expect(screen.getByRole("cell")).toHaveTextContent(/^y$/);
  });

  it("a defined reference stays a link, and an escaped or empty bracket stays text", () => {
    const root = renderMarkdown("[Kleros] and \\[kept], [] and ![alt]\n\n[kleros]: https://kleros.io");
    expect([...root.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([["Kleros", "https://kleros.io"]]);
    expect(root).toHaveTextContent("Kleros and [kept], [] and ![alt]");
  });

  it.each([
    ["[a <https://b>]", "a <https://b>"],
    ["[a <b@c.co>] d", "a <b@c.co> d"],
    ["x[<https://b>]", "x<https://b>"],
    ["[a <https://b>][]", "a <https://b>"],
    ["[a <https://b>] [c]", "a <https://b>"],
    ["[a][<https://b>]", "a"],
  ])("an autolink in or after the label of an undefined reference is text (%j)", (source, text) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("p")?.textContent).toBe(text);
  });

  it("an autolink that emphasis or strikethrough holds in the label of an undefined reference is text", () => {
    const root = renderMarkdown("[a *<https://b>*]\n\n[a ~~<https://b>~~]");
    expect(root.querySelector("a")).toBeNull();
    expect([...root.querySelectorAll("p")].map((paragraph) => paragraph.textContent)).toEqual(["a <https://b>", "a <https://b>"]);
    expect(root.querySelector("em")).toHaveTextContent(/^<https:\/\/b>$/);
    expect(root.querySelector("del")).toHaveTextContent(/^<https:\/\/b>$/);
  });

  it.each([
    ["[a *[b](https://c)*]", "[a b]", ["b"]],
    ["[a *[b]*]", "[a b]", []],
    ["[a `[`]", "[a []", []],
    ["[a *<https://x/[>*]", "[a https://x/[]", ["https://x/["]],
    ["[a <https://x/[> d]", "[a https://x/[ d]", ["https://x/["]],
    ["[a *\\[x*]", "a [x", []],
  ])("a bracket in a node inside the brackets of %j keeps them unless escaped", (source, text, links) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("p")?.textContent).toBe(text);
    expect([...root.querySelectorAll("a")].map((link) => link.textContent)).toEqual(links);
  });

  it.each([
    ["[a `[` b] c][x]", "a [ b] c"],
    ["[a <https://x/[> b] c][x]", "a <https://x/[> b] c"],
  ])("a `[` in a node's source opens a bracket, so %j is one undefined reference", (source, text) => {
    const root = renderMarkdown(source);
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("p")?.textContent).toBe(text);
  });

  it("a `[` in a code span takes the `]` after it, so the brackets around it pair with nothing", () => {
    const root = renderMarkdown("[<mailto:c@d.co>`[`https://x][r]");
    expect([...root.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["c@d.co", "https://x"]);
    expect(root.querySelector("p")?.textContent).toBe("[c@d.co[https://x]r");
  });

  it("a link or an image in the label of an undefined reference with an identifier stays inside it", async () => {
    const root = renderMarkdown("[a [b](https://c) d][x]\n\n[a ![i](https://c) d][x]");
    await screen.findByRole("button", { name: "Image from c" });
    expect(root.querySelector("a")).toBeNull();
    expect([...root.querySelectorAll("p")].map((paragraph) => paragraph.textContent)).toEqual(["a [b](https://c) d", "a Image from c d"]);
    expect(within(root).getByRole("button", { name: "Image from c" }).closest("p")).toBe(root.querySelectorAll("p")[1]);
  });

  it("a bare task marker is text without its brackets and no link", () => {
    const root = renderMarkdown("- [x]\n- [ ] open");
    expect(root.querySelector("a")).toBeNull();
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent(/^x$/);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("many unclosed brackets render as text in linear time", () => {
    const { root, elapsed } = timedRender("[".repeat(50_000) + "x" + "]".repeat(10));
    expect(elapsed).toBeLessThan(5_000);
    expect(root.textContent).toContain("[".repeat(100));
  });
});

describe("SafeMarkdown on hostile descriptions", () => {
  it("reads a 40,000-column alignment row in linear time", () => {
    const { root, elapsed } = timedRender("a|b\n" + "|-".repeat(40_000) + "|x");
    expect(elapsed).toBeLessThan(1_000);
    expect(root.querySelector("table")).toBeNull();
    expect(root.textContent).toContain("|-|-|x");
  });

  it("walks a failed mailto: literal URL once, not again from each later mailto:", () => {
    const { root, elapsed } = timedRender("mailto:".repeat(7_000) + "x".repeat(50_000) + ")@a");
    expect(elapsed).toBeLessThan(1_000);
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent).toContain("x)@a");
  });

  it("a failed mailto: still lets a strikethrough, an https URL and a later address inside it through", () => {
    const root = renderMarkdown("mailto:~~x~~)@a\n\nmailto:https://k.io)@a\n\nmailto:a)mailto:(x)@a\n\nmailto:x]mailto:y@z.co");
    expect(root.querySelector("del")).toHaveTextContent(/^x$/);
    expect([...root.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["https://k.io", "https://k.io"],
      ["(x)@a", "mailto:(x)@a"],
      ["y@z.co", "mailto:y@z.co"],
    ]);
  });

  it("scans 300 levels of nested emphasis around 200,000 characters in linear time", () => {
    const { root, elapsed } = timedRender("*a ".repeat(300) + "x".repeat(200_000) + " a*".repeat(300));
    expect(elapsed).toBeLessThan(1_500);
    expect(root.querySelectorAll("em")).toHaveLength(300);
    expect(root.textContent).toContain("x".repeat(200_000));
  });
});
