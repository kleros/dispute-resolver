import * as core from "@dispute-resolver/core";
import type { ArbitratorDispute, DisputeLookup, FamilyDetection, Hex, Outcome, Period, RulingOptions, WithdrawState } from "@dispute-resolver/core";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { writeContract } from "@wagmi/core";
import { useEffect, type ReactElement } from "react";
import { Route, Routes, useNavigate } from "react-router";
import { UserRejectedRequestError } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UploadResult } from "../../atlas";
import type { CoreDeps, WriteReceipt } from "../../data";
import { fakeUploader, testPdf, type FakeUploader } from "../../test/atlas";
import { createTestDeps, deferred, testCourt, testDetails, testDisputeEvent, testEvidenceList, testFamily, testFoundLookup, testOkMetaEvidence } from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import {
  TEST_TX_HASH,
  TEST_WALLET_ADDRESS,
  createConnectedTestWallet,
  createTestWallet,
  declineNextSwitch,
  installOfflineAppKitEnvironment,
  setWalletStatus,
  testReceipt,
  walletConnector,
  type TestWallet,
} from "../../test/wallet";
import { useNetworkSwitch, useWritesInFlight } from "../../wallet";
import { CasePage } from "./index";
import { UPDATING_MESSAGE } from "./ReloadOnReturn";

vi.mock("@dispute-resolver/core", async (importOriginal) => (await import("../../test/data/mockCoreReads")).mockCoreReads(importOriginal));

vi.mock("@wagmi/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@wagmi/core")>()), writeContract: vi.fn() }));

type FoundLookup = Extract<DisputeLookup, { status: "found" }>;
type Trigger = "visibilitychange" | "online";

/** A lookup the page's watcher made itself, outside the page's query, answered when the test says so. */
interface Check {
  readonly disputeId: bigint;
  readonly answer: ReturnType<typeof deferred<DisputeLookup>>;
}

const ETH = 10n ** 18n;
const MAX_CHOICES = 2n ** 256n - 1n;
const YES_NO: RulingOptions = { type: "single-select", titles: ["Yes", "No"] };
const UNAVAILABLE: DisputeLookup = { status: "unavailable", error: { code: "rpc-error", message: "The RPC did not answer." } };
const ESCROW: FamilyDetection = testFamily({
  family: "escrow-v1",
  writeFamily: "escrow-v1",
  capabilities: { localId: "disputeIDtoTransactionID", evidence: { kind: "local-id" }, appeal: { kind: "escrow-pay-cost" }, withdraw: { kind: "none" } },
});
const WITHDRAWABLE: WithdrawState = { status: "available", beneficiary: TEST_WALLET_ADDRESS, total: ETH / 2n, items: [{ dialect: "idr-v2", ruling: 1n, amount: ETH / 2n }] };
const UPLOAD_FAILED: UploadResult = { ok: false, error: "upload-failed", message: "The upload failed." };

/** Dispute `disputeId` in `period`, as the arbitrator returns it. */
function record(period: Period, options: { readonly disputeId?: bigint; readonly numberOfChoices?: bigint } = {}): FoundLookup {
  const found = testFoundLookup({ period, disputeId: options.disputeId });
  return { ...found, dispute: { ...found.dispute, numberOfChoices: options.numberOfChoices ?? found.dispute.numberOfChoices } };
}

/** The same dispute with its period changed `seconds` later. */
function moved(from: FoundLookup, seconds = 600, changes: Partial<ArbitratorDispute> = {}): FoundLookup {
  return { ...from, dispute: { ...from.dispute, lastPeriodChange: from.dispute.lastPeriodChange + seconds, ...changes } };
}

interface Program {
  /** What the page's own lookup query reads, per dispute; by default dispute 1 in the evidence period. */
  readonly lookups?: readonly FoundLookup[];
  readonly family?: FamilyDetection;
  readonly rulingOptions?: RulingOptions;
  readonly withdraw?: WithdrawState;
}

/** What the page's own reads answer; a test changes it, then reads again, to change what the page shows. */
const chain: {
  /** The lookup of each dispute, by its ID. */
  lookups: Map<string, DisputeLookup>;
  appealCost: bigint;
  /** The record every details read answers with; `null`: the record the read was asked for. */
  detailsFor: FoundLookup | null;
} = { lookups: new Map(), appealCost: ETH, detailsFor: null };
let checks: Check[] = [];
let reload = vi.fn<() => void>();
const client: { current: QueryClient | null } = { current: null };

function setPageLookup(lookup: DisputeLookup, disputeId = 1n): void {
  chain.lookups.set(disputeId.toString(), lookup);
}

function programReads(program: Program = {}): void {
  chain.lookups = new Map((program.lookups ?? [record(0)]).map((lookup) => [lookup.dispute.id.toString(), lookup]));
  vi.mocked(core.lookupDispute).mockImplementation((context, id) => {
    // The page's query passes its abort signal; the watcher's own lookup has none.
    if (context.signal !== undefined) return Promise.resolve(chain.lookups.get(id.toString()) ?? { status: "not-found" });
    const answer = deferred<DisputeLookup>();
    checks.push({ disputeId: id, answer });
    return answer.promise;
  });
  vi.mocked(core.detectFamily).mockResolvedValue(program.family ?? testFamily());
  vi.mocked(core.loadMetaEvidence).mockResolvedValue(testOkMetaEvidence({ title: "Dispute title", rulingOptions: program.rulingOptions ?? YES_NO }));
  vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: testDisputeEvent() });
  vi.mocked(core.loadEvidence).mockResolvedValue({ ok: true, value: testEvidenceList() });
  vi.mocked(core.listCourts).mockResolvedValue({ ok: true, value: [testCourt({ name: "General Court" })] });
  vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) => {
    const read = chain.detailsFor ?? { status: "found" as const, ...found };
    const appealInfo =
      read.dispute.period >= 3 ? { ok: true as const, value: { appealCost: chain.appealCost, appealPeriodStart: 1_700_000_000, appealPeriodEnd: 4_000_000_000 } } : null;
    return Promise.resolve(testDetails(read, { appealInfo }));
  });
  vi.mocked(core.readMultipliers).mockResolvedValue({
    ok: true,
    value: { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n },
  });
  vi.mocked(core.readRoundFunding).mockImplementation((_context, round) => Promise.resolve({ ok: true, value: { round, contributions: [], fundedRulings: [] } }));
  vi.mocked(core.readWithdrawable).mockResolvedValue(program.withdraw ?? { status: "nothing" });
}

function ClientProbe() {
  const queryClient = useQueryClient();
  useEffect(() => {
    client.current = queryClient;
  }, [queryClient]);
  return null;
}

function GoTo({ to }: { readonly to: string }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => {
        void navigate(to);
      }}
    >
      Go to {to}
    </button>
  );
}

/** Starts a page hold and ends it at once, as a press that settles at once does. */
function BriefHold() {
  const holds = useWritesInFlight();
  return (
    <button
      type="button"
      onClick={() => {
        holds.begin()();
      }}
    >
      Hold briefly
    </button>
  );
}

function SwitchNetwork() {
  const network = useNetworkSwitch();
  return (
    <button
      type="button"
      onClick={() => {
        void network.switchTo(100);
      }}
    >
      Switch network
    </button>
  );
}

interface RenderOptions {
  readonly wallet?: TestWallet;
  readonly deps?: CoreDeps;
  readonly uploader?: FakeUploader;
  readonly frame?: "test" | "page";
  readonly beside?: ReactElement;
}

function renderCase(options: RenderOptions = {}) {
  return renderWithProviders(
    <>
      <Routes>
        <Route path="cases/:id?" element={<CasePage reload={reload} />} />
        <Route path="ongoing" element={<p>Ongoing disputes</p>} />
      </Routes>
      <ClientProbe />
      <GoTo to="/1/ongoing" />
      <GoTo to="/1/cases/1" />
      {options.beside}
    </>,
    { path: "/1/cases/1", wallet: options.wallet, deps: options.deps, uploader: options.uploader, frame: options.frame },
  );
}

async function settled(disputeId = 1n): Promise<void> {
  await waitFor(() => {
    expect(within(screen.getByRole("region", { name: `Dispute #${disputeId.toString()}` })).getByText("General Court")).toBeInTheDocument();
  });
}

function queryClient(): QueryClient {
  if (client.current === null) throw new Error("The page has not rendered.");
  return client.current;
}

/** Reads `kind` of every dispute again, as a Retry does: no page hold covers it. Returns once the page shows the read. */
async function readAgain(kind: "lookup" | "details"): Promise<void> {
  await act(async () => {
    await queryClient().invalidateQueries({ queryKey: ["dr", kind] });
    // TanStack tells the page about the read on a timer, so the page renders it a task later.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** jsdom's `document.hidden` is a read-only getter, so the test shadows it. */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

function supportInert(): void {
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

function dropInertSupport(): void {
  Reflect.deleteProperty(HTMLElement.prototype, "inert");
}

/** The tab comes back into view, or the connection comes back while it is in view. */
async function comeBack(trigger: Trigger = "visibilitychange"): Promise<void> {
  await act(async () => {
    setHidden(false);
    if (trigger === "visibilitychange") document.dispatchEvent(new Event("visibilitychange"));
    else window.dispatchEvent(new Event("online"));
    await Promise.resolve();
  });
}

function latestCheck(): Check {
  const check = checks.at(-1);
  if (check === undefined) throw new Error("No check has started.");
  return check;
}

/** Answers `check` and lets everything it started run to its end. */
async function answer(lookup: DisputeLookup, check = latestCheck()): Promise<void> {
  await act(async () => {
    check.answer.resolve(lookup);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function failCheck(check = latestCheck()): Promise<void> {
  await act(async () => {
    check.answer.reject(new Error("socket hang up"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A return whose check answers `lookup`. */
async function returnTo(lookup: DisputeLookup, trigger?: Trigger): Promise<void> {
  const started = checks.length;
  await comeBack(trigger);
  expect(checks).toHaveLength(started + 1);
  await answer(lookup);
}

function reloadTargets(): string[] {
  return Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.key(index) ?? "").filter((key) => key.startsWith("dr-reload-target"));
}

function inertChildren(): Element[] {
  return [...document.body.children].filter((child) => child.hasAttribute("inert"));
}

function expectNotReloaded(): void {
  expect(reload).not.toHaveBeenCalled();
  expect(reloadTargets()).toEqual([]);
  expect(inertChildren()).toEqual([]);
  expect(screen.queryByText(UPDATING_MESSAGE)).toBeNull();
}

function expectReloadedOnce(): void {
  expect(reload).toHaveBeenCalledOnce();
  expect(screen.getByText(UPDATING_MESSAGE)).toBeInTheDocument();
}

function alertContainer(): HTMLElement {
  const container = screen.getByText(UPDATING_MESSAGE).closest<HTMLElement>("[data-react-aria-top-layer]");
  if (container === null) throw new Error("The Alert has no top-layer container.");
  return container;
}

/** The app's own header; a dispute's summary has a header of its own. */
function appHeader(): HTMLElement {
  const [header] = screen.getAllByRole("banner");
  if (header === undefined) throw new Error("The page has no header.");
  return header;
}

function toastRegion(): HTMLElement {
  return screen.getByRole("region", { name: "Notifications" });
}

function toastsShown(): HTMLElement[] {
  return [...toastRegion().querySelectorAll<HTMLElement>(":scope > output")];
}

async function dismissToasts(user: UserEvent): Promise<void> {
  for (const dismiss of within(toastRegion()).queryAllByRole("button", { name: "Dismiss notification" })) await user.click(dismiss);
  await waitFor(() => {
    expect(toastsShown()).toHaveLength(0);
  });
}

async function openItem(user: UserEvent, name: string): Promise<void> {
  await user.click(await screen.findByRole("button", { name }));
}

function card(title: string): Promise<HTMLElement> {
  return screen.findByRole("listitem", { name: title });
}

function contributionField(container: HTMLElement): HTMLElement {
  return within(container).getByRole("textbox", { name: /Contribution/ });
}

function fundButton(container: HTMLElement): HTMLElement {
  return within(container).getByRole("button", { name: /^Fund/ });
}

async function openEvidenceModal(user: UserEvent): Promise<HTMLElement> {
  if (screen.queryByRole("button", { name: "Submit New Evidence" }) === null) await openItem(user, "Evidence");
  await user.click(await screen.findByRole("button", { name: "Submit New Evidence" }));
  return screen.getByRole("dialog", { name: "Submit Evidence" });
}

async function closeEvidenceModal(user: UserEvent): Promise<void> {
  await user.click(within(screen.getByRole("dialog", { name: "Submit Evidence" })).getByRole("button", { name: "Return" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
}

function chooseAttachment(modal: HTMLElement): void {
  const input = modal.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("The modal has no file input.");
  fireEvent.change(input, { target: { files: [testPdf("brief.pdf")] } });
}

async function search(user: UserEvent, id: string): Promise<void> {
  const field = screen.getByRole("searchbox", { name: "Dispute ID" });
  await act(async () => {
    await user.clear(field);
    await user.type(field, `${id}{Enter}`);
  });
}

/** Every storage write throws, as a full or blocked storage does; returns the restore. */
function blockStorageWrites(): () => void {
  const failing = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  });
  onTestFinished(() => {
    failing.mockRestore();
  });
  return () => {
    failing.mockRestore();
  };
}

beforeEach(() => {
  checks = [];
  reload = vi.fn<() => void>();
  client.current = null;
  chain.appealCost = ETH;
  chain.detailsFor = null;
  // jsdom has no ResizeObserver, which the library accordion uses; this double stubs it with the rest of the browser surface.
  installOfflineAppKitEnvironment();
  supportInert();
  setHidden(false);
  vi.mocked(writeContract).mockReset();
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "hidden");
  dropInertSupport();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("reload on return: when it fires", () => {
  it.each<Trigger>(["visibilitychange", "online"])("a return through %s after the dispute moved reloads the page once", async (trigger) => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await returnTo(moved(current, 600, { period: 1 }), trigger);

    expectReloadedOnce();
    expect(checks.map((check) => check.disputeId)).toEqual([1n]);
    expect(JSON.parse(sessionStorage.getItem("dr-reload-target:1:1") ?? "null")).toEqual({ lastPeriodChange: current.dispute.lastPeriodChange + 600, ruled: false });
  });

  it("a return reloads the page with a connected wallet", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet() });
    await settled();

    await returnTo(moved(current));

    expectReloadedOnce();
  });

  it("a return after the ruling was executed, with no period change, reloads the page", async () => {
    const current = record(4);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await returnTo(moved(current, 0, { ruled: true }));

    expectReloadedOnce();
  });

  it("after a confirmed Fund, a return reloads the page only once the Fund's toast has hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    const current = record(3);
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => Promise.resolve(testReceipt()) }) });
    await settled();
    await openItem(user, "Appeal");
    await user.click(fundButton(await card("No")));
    expect(await within(toastRegion()).findByText("Transaction confirmed")).toBeInTheDocument();

    await returnTo(moved(current));
    expectNotReloaded();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    await waitFor(() => {
      expect(toastsShown()).toHaveLength(0);
    });
    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("after a failed Fund of the suggested amount, a return reloads the page only once its toast was dismissed", async () => {
    const user = userEvent.setup();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    const current = record(3);
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => Promise.resolve(testReceipt(TEST_TX_HASH, "reverted")) }) });
    await settled();
    await openItem(user, "Appeal");
    await user.click(fundButton(await card("No")));
    expect(await within(toastRegion()).findByText("Transaction failed")).toBeInTheDocument();

    await returnTo(moved(current));
    expectNotReloaded();

    await dismissToasts(user);
    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("after a failed Fund of a typed amount, the amount stays and keeps the page from reloading after the toast was dismissed, until it is cleared", async () => {
    const user = userEvent.setup();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    const current = record(3);
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => Promise.resolve(testReceipt(TEST_TX_HASH, "reverted")) }) });
    await settled();
    await openItem(user, "Appeal");
    const field = contributionField(await card("No"));
    await user.clear(field);
    await user.type(field, "0.5");
    await user.click(fundButton(await card("No")));
    expect(await within(toastRegion()).findByText("Transaction failed")).toBeInTheDocument();
    await dismissToasts(user);

    await returnTo(moved(current));
    expect(contributionField(await card("No"))).toHaveValue("0.5");
    expectNotReloaded();

    await user.clear(contributionField(await card("No")));
    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("after the user's own write left the details read with the record before it, a return answering the lookup's record reloads the page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const receipt = deferred<WriteReceipt>();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    const current = record(3);
    const appealed = moved(current, 600, { period: 0 });
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => receipt.promise }) });
    await settled();
    await openItem(user, "Appeal");
    await user.click(fundButton(await card("No")));
    await waitFor(() => {
      expect(writeContract).toHaveBeenCalledOnce();
    });

    setPageLookup(appealed);
    receipt.resolve(testReceipt());
    expect(await within(toastRegion()).findByText("Transaction confirmed")).toBeInTheDocument();
    const detailsReads = vi.mocked(core.readDisputeDetails).mock.calls;
    expect(detailsReads.at(-1)?.[1].dispute).toEqual(current.dispute);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    await waitFor(() => {
      expect(toastsShown()).toHaveLength(0);
    });

    await returnTo(appealed);
    expectReloadedOnce();
  });
});

describe("reload on return: when it does not fire", () => {
  it.each<{ readonly name: string; readonly page: FoundLookup; readonly details?: FoundLookup; readonly answer: DisputeLookup }>([
    { name: "an answer equal to the page's record", page: record(1), answer: record(1) },
    { name: "an answer older than the page's record", page: moved(record(1)), answer: record(1) },
    { name: "an answer between the page's details and its lookup ahead of them", page: moved(record(1), 1200), details: record(1), answer: moved(record(1)) },
    { name: "a failed answer", page: record(1), answer: UNAVAILABLE },
    { name: "an answer with no dispute", page: record(1), answer: { status: "not-found" } },
  ])("$name starts one lookup and reloads nothing", async ({ page, details, answer: answered }) => {
    programReads({ lookups: [page] });
    chain.detailsFor = details ?? null;
    renderCase();
    await settled();

    await returnTo(answered);

    expect(checks).toHaveLength(1);
    expectNotReloaded();
  });

  it("a return to a page that shows no found dispute starts no lookup", async () => {
    programReads({ lookups: [] });
    renderCase();
    expect(await screen.findByRole("heading", { level: 1, name: "Dispute with ID 1 does not exist on this network." })).toBeInTheDocument();

    await comeBack();
    await comeBack("online");

    expect(checks).toHaveLength(0);
  });

  it("the tab going hidden, or the connection coming back while it is hidden, starts no lookup", async () => {
    programReads();
    renderCase();
    await settled();

    await act(async () => {
      setHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });

    expect(checks).toHaveLength(0);
  });

  it("an answer arriving after the case page was left reloads nothing", async () => {
    const user = userEvent.setup();
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();
    await comeBack();

    await user.click(screen.getByRole("button", { name: "Go to /1/ongoing" }));
    expect(await screen.findByText("Ongoing disputes")).toBeInTheDocument();
    await answer(moved(current));

    expectNotReloaded();
  });

  it("an answer arriving after the page switched to another dispute reloads nothing", async () => {
    const user = userEvent.setup();
    const first = record(0);
    programReads({ lookups: [first, record(0, { disputeId: 2n })] });
    renderCase();
    await settled();
    await comeBack();

    await search(user, "2");
    await settled(2n);
    await answer(moved(first));

    expectNotReloaded();
  });

  it("reloads once per record: a page reloaded for a record that still shows the older one does not reload for it again, only for a newer one", async () => {
    const current = record(0);
    const next = moved(current);
    programReads({ lookups: [current] });
    renderCase();
    await settled();
    await returnTo(next);
    expectReloadedOnce();

    // The reloaded page, read from a node that is still behind, shows the record before `next`.
    cleanup();
    document.body.replaceChildren();
    reload.mockClear();
    renderCase();
    await settled();
    await returnTo(next);
    expect(reload).not.toHaveBeenCalled();
    expect(inertChildren()).toEqual([]);

    await returnTo(moved(next));
    expectReloadedOnce();
  });
});

describe("reload on return: the guards", () => {
  it("a page hidden again before the answer arrives reloads nothing, and the next return reloads it once", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await comeBack();
    setHidden(true);
    await answer(moved(current));
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a hold that starts and ends while the lookup runs reloads nothing, and the next return reloads the page once", async () => {
    const user = userEvent.setup();
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase({ beside: <BriefHold /> });
    await settled();

    await comeBack();
    await user.click(screen.getByRole("button", { name: "Hold briefly" }));
    await answer(moved(current));
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it.each<{ readonly guard: string; readonly connected: boolean; readonly hold: (wallet: TestWallet, user: UserEvent) => Promise<() => Promise<void>> }>([
    {
      guard: "wagmi connecting a wallet the user chose",
      connected: false,
      hold: (wallet) => {
        setWalletStatus(wallet, "connecting");
        return Promise.resolve(() => {
          setWalletStatus(wallet, "disconnected");
          return Promise.resolve();
        });
      },
    },
    {
      guard: "wagmi restoring a remembered connection",
      connected: true,
      hold: (wallet) => {
        setWalletStatus(wallet, "reconnecting");
        return Promise.resolve(() => {
          setWalletStatus(wallet, "connected");
          return Promise.resolve();
        });
      },
    },
    {
      guard: "a chain switch waiting in the wallet",
      connected: true,
      hold: async (wallet, user) => {
        const decline = declineNextSwitch(wallet);
        await user.click(screen.getByRole("button", { name: "Switch network" }));
        return async () => {
          await act(async () => {
            decline();
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
        };
      },
    },
    {
      guard: "the wallet modal open",
      connected: false,
      hold: (wallet) => {
        wallet.modal?.isOpen.mockReturnValue(true);
        return Promise.resolve(() => {
          wallet.modal?.isOpen.mockReturnValue(false);
          return Promise.resolve();
        });
      },
    },
  ])("$guard keeps the page from reloading, and the first return once it ends reloads the page once", async ({ connected, hold }) => {
    const user = userEvent.setup();
    const current = record(0);
    programReads({ lookups: [current] });
    const wallet = connected ? await createConnectedTestWallet() : createTestWallet();
    renderCase({ wallet, beside: <SwitchNetwork /> });
    await settled();

    const release = await hold(wallet, user);
    await returnTo(moved(current));
    expectNotReloaded();

    await release();
    await returnTo(moved(current));
    expectReloadedOnce();
  });
});

interface Arranged {
  readonly uploader?: FakeUploader;
  readonly deps?: CoreDeps;
  readonly prepare?: (wallet: TestWallet) => void;
  readonly hold: (user: UserEvent) => Promise<void>;
  readonly clear: (user: UserEvent) => Promise<void>;
}

interface HoldCase {
  readonly kind: string;
  readonly program?: Program;
  readonly connected?: boolean;
  readonly frame?: "page";
  readonly arrange: () => Arranged;
}

const PERIOD_3 = record(3);

/** Each kind of page hold, made and cleared through the case page as a user would. */
const HOLDS: readonly HoldCase[] = [
  {
    kind: "a Fund amount typed on a card still taking funding",
    program: { lookups: [PERIOD_3] },
    arrange: () => ({
      hold: async (user) => {
        await openItem(user, "Appeal");
        const field = contributionField(await card("No"));
        await user.clear(field);
        await user.type(field, "0.5");
      },
      clear: async (user) => {
        await user.clear(contributionField(await card("No")));
      },
    }),
  },
  {
    kind: "a new answer typed on a card still taking funding",
    program: { lookups: [record(3, { numberOfChoices: MAX_CHOICES })], rulingOptions: { type: "uint", precision: 0 } },
    arrange: () => ({
      hold: async (user) => {
        await openItem(user, "Appeal");
        await user.type(within(await card("Fund a new answer")).getByRole("textbox", { name: /^Answer/ }), "7");
      },
      clear: async (user) => {
        await user.clear(within(await card("Fund a new answer")).getByRole("textbox", { name: /^Answer/ }));
      },
    }),
  },
  {
    kind: "a combination ticked on a card still taking funding",
    program: { lookups: [record(3, { numberOfChoices: 32n })], rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] } },
    arrange: () => ({
      hold: async (user) => {
        await openItem(user, "Appeal");
        await user.click(within(await card("Fund another combination")).getByRole("checkbox", { name: "B" }));
      },
      clear: async (user) => {
        await user.click(within(await card("Fund another combination")).getByRole("checkbox", { name: "B" }));
      },
    }),
  },
  {
    kind: "the date answer's open calendar",
    program: { lookups: [record(3, { numberOfChoices: MAX_CHOICES })], rulingOptions: { type: "datetime" } },
    arrange: () => ({
      hold: async (user) => {
        await openItem(user, "Appeal");
        await user.click(within(await card("Fund a new answer")).getByRole("button", { name: /calendar/i }));
        await screen.findByRole("dialog");
      },
      clear: async (user) => {
        await user.keyboard("{Escape}");
        await waitFor(() => {
          expect(screen.queryByRole("dialog")).toBeNull();
        });
      },
    }),
  },
  {
    kind: "a Fund from its press until it settles",
    program: { lookups: [PERIOD_3] },
    connected: true,
    arrange: () => {
      const signing = deferred<Hex>();
      vi.mocked(writeContract).mockReturnValue(signing.promise);
      return {
        hold: async (user) => {
          await openItem(user, "Appeal");
          await user.click(fundButton(await card("No")));
          await waitFor(() => {
            expect(writeContract).toHaveBeenCalledOnce();
          });
        },
        clear: async (user) => {
          signing.reject(new UserRejectedRequestError(new Error("The user declined.")));
          expect(await within(toastRegion()).findByText("Transaction cancelled")).toBeInTheDocument();
          await dismissToasts(user);
        },
      };
    },
  },
  {
    kind: "the escrow Appeal's cost read, then its notice",
    program: { lookups: [PERIOD_3], family: ESCROW },
    connected: true,
    arrange: () => {
      const cost = deferred<Outcome<bigint>>();
      vi.mocked(core.readAppealCost).mockReturnValue(cost.promise);
      return {
        hold: async (user) => {
          await openItem(user, "Appeal");
          await user.click(await screen.findByRole("button", { name: /^Appeal - / }));
        },
        clear: async () => {
          await act(async () => {
            cost.resolve({ ok: false, error: { code: "rpc-error", message: "The node is down." } });
            await cost.promise;
          });
          expect(await screen.findByText("The node is down.", { exact: false })).toBeInTheDocument();
          chain.appealCost = 2n * ETH;
          await readAgain("details");
          expect(await screen.findByRole("button", { name: /^Appeal - 2/ })).toBeInTheDocument();
        },
      };
    },
  },
  {
    kind: "a withdrawal from its press until it settles",
    program: { lookups: [record(4)], withdraw: WITHDRAWABLE },
    connected: true,
    arrange: () => {
      const signing = deferred<Hex>();
      vi.mocked(writeContract).mockReturnValue(signing.promise);
      return {
        hold: async (user) => {
          await openItem(user, "Appeal");
          await user.click(await screen.findByRole("button", { name: "Withdraw 0.5 ETH" }));
          await waitFor(() => {
            expect(writeContract).toHaveBeenCalledOnce();
          });
        },
        clear: async (user) => {
          signing.reject(new UserRejectedRequestError(new Error("The user declined.")));
          expect(await within(toastRegion()).findByText("Transaction cancelled")).toBeInTheDocument();
          await dismissToasts(user);
        },
      };
    },
  },
  {
    kind: "the line saying what was withdrawn, until the page is left",
    program: { lookups: [record(4)], withdraw: WITHDRAWABLE },
    connected: true,
    arrange: () => {
      vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
      return {
        deps: createTestDeps({ waitForReceipt: () => Promise.resolve(testReceipt()) }),
        hold: async (user) => {
          await openItem(user, "Appeal");
          vi.mocked(core.readWithdrawable).mockResolvedValue({ status: "nothing" });
          await user.click(await screen.findByRole("button", { name: "Withdraw 0.5 ETH" }));
          expect(await screen.findByText("You withdrew 0.5 ETH.")).toBeInTheDocument();
          await dismissToasts(user);
        },
        clear: async (user) => {
          await user.click(screen.getByRole("button", { name: "Go to /1/ongoing" }));
          await user.click(await screen.findByRole("button", { name: "Go to /1/cases/1" }));
          await settled();
        },
      };
    },
  },
  {
    kind: "the evidence modal open with nothing typed",
    connected: true,
    arrange: () => ({
      hold: async (user) => {
        await openEvidenceModal(user);
      },
      clear: closeEvidenceModal,
    }),
  },
  {
    kind: "an evidence draft with text, after the modal closed",
    connected: true,
    arrange: () => ({
      hold: async (user) => {
        const modal = await openEvidenceModal(user);
        await user.type(within(modal).getByLabelText("Evidence Description"), "The signed contract.");
        await closeEvidenceModal(user);
      },
      clear: async (user) => {
        const modal = await openEvidenceModal(user);
        await user.clear(within(modal).getByLabelText("Evidence Description"));
        await closeEvidenceModal(user);
      },
    }),
  },
  {
    kind: "the evidence.json upload, after the modal closed during it",
    connected: true,
    arrange: () => {
      const upload = deferred<UploadResult>();
      return {
        uploader: fakeUploader({ uploadJson: () => upload.promise }),
        hold: async (user) => {
          const modal = await openEvidenceModal(user);
          await user.click(within(modal).getByRole("button", { name: /^(Submit|Awaiting Confirmation)$/ }));
          await closeEvidenceModal(user);
        },
        clear: async (user) => {
          await act(async () => {
            upload.resolve(UPLOAD_FAILED);
            await upload.promise;
          });
          await openEvidenceModal(user);
          await closeEvidenceModal(user);
        },
      };
    },
  },
  {
    kind: "an evidence notice under the button, for a submission that failed after the modal closed",
    connected: true,
    arrange: () => {
      const upload = deferred<UploadResult>();
      return {
        uploader: fakeUploader({ uploadJson: () => upload.promise }),
        hold: async (user) => {
          const modal = await openEvidenceModal(user);
          await user.click(within(modal).getByRole("button", { name: "Submit" }));
          await closeEvidenceModal(user);
          await act(async () => {
            upload.resolve(UPLOAD_FAILED);
            await upload.promise;
          });
          expect(await screen.findByText("The upload failed.")).toBeInTheDocument();
        },
        clear: async (user) => {
          await openEvidenceModal(user);
          await closeEvidenceModal(user);
          expect(screen.queryByText("The upload failed.")).toBeNull();
        },
      };
    },
  },
  {
    kind: "an attachment upload, after the modal closed during it",
    connected: true,
    arrange: () => {
      const upload = deferred<UploadResult>();
      return {
        uploader: fakeUploader({ upload: () => upload.promise }),
        hold: async (user) => {
          chooseAttachment(await openEvidenceModal(user));
          await closeEvidenceModal(user);
        },
        clear: async () => {
          await act(async () => {
            upload.resolve(UPLOAD_FAILED);
            await upload.promise;
          });
        },
      };
    },
  },
  {
    kind: "an attachment field showing its failure",
    connected: true,
    arrange: () => ({
      uploader: fakeUploader({ upload: () => Promise.resolve(UPLOAD_FAILED) }),
      hold: async (user) => {
        chooseAttachment(await openEvidenceModal(user));
        expect(await screen.findByText("The upload failed.")).toBeInTheDocument();
      },
      clear: closeEvidenceModal,
    }),
  },
  {
    kind: "a Connect press until the wallet modal opens",
    frame: "page",
    arrange: () => {
      const opening = deferred<undefined>();
      return {
        prepare: (wallet) => {
          wallet.modal?.openConnect.mockReturnValue(opening.promise);
        },
        hold: async (user) => {
          await user.click(within(appHeader()).getByRole("button", { name: "Connect" }));
        },
        clear: async () => {
          await act(async () => {
            opening.resolve(undefined);
            await opening.promise;
          });
        },
      };
    },
  },
  {
    kind: "Disconnect until the wallet has disconnected",
    frame: "page",
    connected: true,
    arrange: () => {
      const disconnecting = deferred<undefined>();
      return {
        prepare: (wallet) => {
          const connector = walletConnector(wallet);
          const disconnect = connector.disconnect.bind(connector);
          vi.spyOn(connector, "disconnect").mockImplementation(async () => {
            await disconnecting.promise;
            await disconnect();
          });
        },
        hold: async (user) => {
          await user.click(within(appHeader()).getByRole("button", { name: /^Account / }));
          await user.click(await screen.findByRole("button", { name: "Disconnect" }));
        },
        clear: async () => {
          disconnecting.resolve(undefined);
          await waitFor(() => {
            expect(within(appHeader()).getByRole("button", { name: "Connect" })).toBeInTheDocument();
          });
        },
      };
    },
  },
];

describe("reload on return: page holds", () => {
  it.each(HOLDS)("$kind keeps the page from reloading, and the first return once it clears reloads the page once", async ({ program, connected = false, frame, arrange }) => {
    const user = userEvent.setup();
    const current = program?.lookups?.[0] ?? record(0);
    programReads(program);
    const { uploader, deps, prepare, hold, clear } = arrange();
    const wallet = connected ? await createConnectedTestWallet() : createTestWallet();
    prepare?.(wallet);
    renderCase({ wallet, uploader, deps, frame });
    await settled();

    await hold(user);
    await returnTo(moved(current));
    expectNotReloaded();

    await clear(user);
    await returnTo(moved(current));
    expectReloadedOnce();
  });
});

describe("reload on return: the commit", () => {
  it("makes every child of the body inert except the Alert's container, a status region in react-aria's top layer", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();
    const toasts = toastRegion();

    await returnTo(moved(current));

    expectReloadedOnce();
    const container = alertContainer();
    expect(container).toHaveAttribute("role", "status");
    expect(within(container).getByRole("heading", { name: "Info" })).toBeInTheDocument();
    expect(container.parentElement).toBe(document.body);
    expect(container).not.toHaveAttribute("inert");
    expect(toasts).toHaveAttribute("data-react-aria-top-layer");
    expect(toasts.closest("[inert]")).not.toBeNull();
    for (const child of document.body.children) {
      if (child !== container) expect(child).toHaveAttribute("inert");
    }
  });

  it("keeps the page inert after reload() was called, with no button usable again, however long the reload takes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const current = record(3);
    programReads({ lookups: [current] });
    renderCase({ wallet: await createConnectedTestWallet() });
    await settled();

    await returnTo(moved(current));
    expectReloadedOnce();
    act(() => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    });

    expect(reload).toHaveBeenCalledOnce();
    expect(screen.getByText(UPDATING_MESSAGE)).toBeInTheDocument();
    const container = alertContainer();
    expect(within(container).queryAllByRole("button")).toEqual([]);
    for (const button of screen.getAllByRole("button")) expect(button.closest("[inert]")).not.toBeNull();
    expect(inertChildren()).toHaveLength(document.body.children.length - 1);
  });

  it.each<{ readonly refusal: string; readonly refuse: (wallet: TestWallet) => Promise<() => Promise<void>> }>([
    {
      refusal: "a guard",
      refuse: (wallet) => {
        wallet.modal?.isOpen.mockReturnValue(true);
        return Promise.resolve(() => {
          wallet.modal?.isOpen.mockReturnValue(false);
          return Promise.resolve();
        });
      },
    },
    {
      refusal: "the page no longer showing the found dispute",
      refuse: async () => {
        setPageLookup(UNAVAILABLE);
        await readAgain("lookup");
        expect(await screen.findByRole("heading", { level: 1, name: /could not be loaded/ })).toBeInTheDocument();
        return async () => {
          setPageLookup(record(0));
          await readAgain("lookup");
          await settled();
        };
      },
    },
    {
      refusal: "a browser without inert",
      refuse: () => {
        dropInertSupport();
        return Promise.resolve(() => {
          supportInert();
          return Promise.resolve();
        });
      },
    },
    {
      refusal: "a storage write that fails",
      refuse: () => {
        const restore = blockStorageWrites();
        return Promise.resolve(() => {
          restore();
          return Promise.resolve();
        });
      },
    },
  ])("a commit refused by $refusal while the lookup runs stores nothing, and the next return can reload the page for the same record", async ({ refuse }) => {
    const current = record(0);
    const next = moved(current);
    programReads({ lookups: [current] });
    const wallet = createTestWallet();
    renderCase({ wallet });
    await settled();

    await comeBack();
    const allow = await refuse(wallet);
    await answer(next);
    expectNotReloaded();

    await allow();
    await returnTo(next);
    expectReloadedOnce();
  });

  it("a commit refused by a failed storage write leaves every press usable", async () => {
    const user = userEvent.setup();
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();
    blockStorageWrites();

    await returnTo(moved(current));
    expectNotReloaded();

    await user.click(screen.getByRole("button", { name: "Question" }));
    expect(screen.getByRole("button", { name: "Question" })).toHaveAttribute("aria-expanded", "true");
  });

  it("two returns, the second after the first check settled and within seconds of it, each start a lookup", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await returnTo(current);
    await returnTo(current, "online");

    expect(checks).toHaveLength(2);
    expectNotReloaded();
  });

  it("a visibilitychange and an online event while one check runs start one lookup, and nothing is queued after it", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await comeBack("visibilitychange");
    await comeBack("online");
    await comeBack("visibilitychange");
    expect(checks).toHaveLength(1);
    await answer(current);
    expect(checks).toHaveLength(1);

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a slow check on one dispute does not keep a return on another dispute from checking and reloading", async () => {
    const user = userEvent.setup();
    const first = record(0);
    const second = record(0, { disputeId: 2n });
    programReads({ lookups: [first, second] });
    renderCase();
    await settled();
    await comeBack();
    const slow = latestCheck();

    await search(user, "2");
    await settled(2n);
    await returnTo(moved(second));
    expect(checks.map((check) => check.disputeId)).toEqual([1n, 2n]);
    expectReloadedOnce();

    await answer(moved(first), slow);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each<{ readonly failure: string; readonly fail: () => Promise<void> }>([
    { failure: "answers unavailable", fail: () => answer(UNAVAILABLE) },
    { failure: "throws", fail: () => failCheck() },
  ])("a check whose lookup $failure leaves the next return free to check and reload", async ({ fail }) => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await comeBack();
    await fail();
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a lookup read again while the check runs is the one the commit compares with", async () => {
    const current = record(0);
    programReads({ lookups: [current] });
    renderCase();
    await settled();

    await comeBack();
    setPageLookup(moved(current, 1200));
    await readAgain("lookup");
    await answer(moved(current, 600));

    expectNotReloaded();
  });

  it("details read again while the check runs are the ones the commit compares with", async () => {
    const current = record(0);
    const next = moved(current);
    programReads({ lookups: [next] });
    chain.detailsFor = current;
    renderCase();
    await settled();

    await comeBack();
    chain.detailsFor = null;
    await readAgain("details");
    await answer(next);

    expectNotReloaded();
  });
});
