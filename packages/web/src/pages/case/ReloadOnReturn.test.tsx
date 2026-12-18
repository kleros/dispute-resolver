import * as core from "@dispute-resolver/core";
import type { DisputeLookup, EvidenceList, EvidenceLog, EvidenceScan, Hex, Outcome, Period, RoundFunding, WithdrawState } from "@dispute-resolver/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { writeContract } from "@wagmi/core";
import type { ReactElement } from "react";
import { Link, Route, Routes } from "react-router";
import { UserRejectedRequestError } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AtlasUploader } from "../../atlas";
import type { CoreDeps, FoundLookup, WriteReceipt } from "../../data";
import { TEST_UPLOAD_PATH, fakeUploader } from "../../test/atlas";
import {
  createTestDeps,
  createTestQueryClient,
  deferred,
  testCourt,
  testDetails,
  testDisputeEvent,
  testEvidenceList,
  testFamily,
  testFoundLookup,
  testOkMetaEvidence,
} from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import { TEST_TX_HASH, TEST_WALLET_ADDRESS, createConnectedTestWallet, createTestWallet, installOfflineAppKitEnvironment, testReceipt, type TestWallet } from "../../test/wallet";
import { PageStatusProvider, PageStatusSlot } from "../../ui";
import { useWritesInFlight } from "../../wallet";
import { CasePage } from "./index";
import { ReloadOnReturn } from "./ReloadOnReturn";

vi.mock("@dispute-resolver/core", async (importOriginal) => (await import("../../test/data/mockCoreReads")).mockCoreReads(importOriginal));

vi.mock("@wagmi/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@wagmi/core")>()), writeContract: vi.fn() }));

/** A lookup the page's watcher made itself, outside the page's query, answered when the test says so. */
interface Check {
  readonly disputeId: bigint;
  readonly answer: ReturnType<typeof deferred<DisputeLookup>>;
}

const ETH = 10n ** 18n;
const UNAVAILABLE: DisputeLookup = { status: "unavailable", error: { code: "rpc-error", message: "The RPC did not answer." } };
const WITHDRAWABLE: WithdrawState = { status: "available", beneficiary: TEST_WALLET_ADDRESS, total: ETH / 2n, items: [{ dialect: "idr-v2", ruling: 1n, amount: ETH / 2n }] };

function record(period: Period, disputeId?: bigint): FoundLookup {
  return testFoundLookup({ period, disputeId });
}

/** The same dispute with its period changed `seconds` later. */
function moved(from: FoundLookup, seconds = 600): FoundLookup {
  return { ...from, dispute: { ...from.dispute, lastPeriodChange: from.dispute.lastPeriodChange + seconds } };
}

interface Program {
  /** What the page's own lookup query reads, per dispute; by default dispute 1 in the evidence period. */
  readonly lookups?: readonly FoundLookup[];
  readonly withdraw?: WithdrawState;
}

function noFunding(round: bigint): Promise<Outcome<RoundFunding>> {
  return Promise.resolve({ ok: true, value: { round, contributions: [], fundedRulings: [] } });
}

/** What the page's own reads answer; a test changes it, then reads again, to change what the page shows. */
const chain: {
  /** The lookup of each dispute, by its ID. */
  lookups: Map<bigint, DisputeLookup>;
  /** The record every details read answers with; `null`: the record the read was asked for. */
  detailsFor: FoundLookup | null;
  evidence: EvidenceList;
  /** What the page's own funding read answers for a round. */
  funding: (round: bigint) => Promise<Outcome<RoundFunding>>;
} = { lookups: new Map(), detailsFor: null, evidence: testEvidenceList(), funding: noFunding };
let checks: Check[] = [];
/** The evidence and round-funding reads the watcher made itself, answered when the test says so. */
let evidenceReads: { readonly fromBlock: bigint; readonly answer: ReturnType<typeof deferred<Outcome<EvidenceScan>>> }[] = [];
let fundingReads: { readonly round: bigint; readonly answer: ReturnType<typeof deferred<Outcome<RoundFunding>>> }[] = [];
let reload = vi.fn<() => void>();
let client = createTestQueryClient();
const browserLocation = window.location;
/** jsdom's `location.reload` can be neither replaced nor proxied, so the page gets a stand-in that passes every other read on. */
const locationStandIn = new Proxy({}, { get: (_target, property) => (property === "reload" ? reload : Reflect.get(browserLocation, property)) as unknown });

function setPageLookup(lookup: DisputeLookup): void {
  chain.lookups.set(1n, lookup);
}

function programReads(program: Program = {}): void {
  chain.lookups = new Map((program.lookups ?? [record(0)]).map((lookup) => [lookup.dispute.id, lookup]));
  vi.mocked(core.lookupDispute).mockImplementation((context, id) => {
    // The page's query passes its abort signal; the watcher's own lookup has none.
    if (context.signal !== undefined) return Promise.resolve(chain.lookups.get(id) ?? { status: "not-found" });
    const answer = deferred<DisputeLookup>();
    checks.push({ disputeId: id, answer });
    return answer.promise;
  });
  vi.mocked(core.detectFamily).mockResolvedValue(testFamily());
  vi.mocked(core.loadMetaEvidence).mockResolvedValue(testOkMetaEvidence());
  vi.mocked(core.readDisputeEvent).mockResolvedValue({ ok: true, value: testDisputeEvent() });
  vi.mocked(core.loadEvidence).mockImplementation(() => Promise.resolve({ ok: true, value: chain.evidence }));
  vi.mocked(core.readEvidenceLogs).mockImplementation(({ fromBlock }) => {
    const answer = deferred<Outcome<EvidenceScan>>();
    evidenceReads.push({ fromBlock, answer });
    return answer.promise;
  });
  vi.mocked(core.listCourts).mockResolvedValue({ ok: true, value: [testCourt()] });
  vi.mocked(core.readDisputeDetails).mockImplementation((_context, found) => {
    const read = chain.detailsFor ?? { status: "found" as const, ...found };
    const appealInfo = read.dispute.period >= 3 ? { ok: true as const, value: { appealCost: ETH, appealPeriodStart: 1_700_000_000, appealPeriodEnd: 4_000_000_000 } } : null;
    return Promise.resolve(testDetails(read, { appealInfo }));
  });
  vi.mocked(core.readMultipliers).mockResolvedValue({
    ok: true,
    value: { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n },
  });
  vi.mocked(core.readRoundFunding).mockImplementation((context, round) => {
    // The page's query passes its abort signal; the watcher's own read has none.
    if (context.signal !== undefined) return chain.funding(round);
    const answer = deferred<Outcome<RoundFunding>>();
    fundingReads.push({ round, answer });
    return answer.promise;
  });
  vi.mocked(core.readWithdrawable).mockResolvedValue(program.withdraw ?? { status: "nothing" });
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

interface RenderOptions {
  readonly wallet?: TestWallet;
  readonly deps?: CoreDeps;
  readonly uploader?: AtlasUploader;
  readonly beside?: ReactElement;
  /** `page`: the app's frame, whose header holds the status slot; by default a bare slot above the page. */
  readonly frame?: "page";
}

function renderCase(options: RenderOptions = {}) {
  client = createTestQueryClient();
  const screens = (
    <>
      <Routes>
        <Route path="cases/:id?" element={<CasePage />} />
        <Route path="ongoing" element={<p>Ongoing disputes</p>} />
      </Routes>
      <Link to="/1/ongoing">Go to /1/ongoing</Link>
      <Link to="/1/cases/1">Go to /1/cases/1</Link>
      {options.beside}
    </>
  );
  return renderWithProviders(
    options.frame === "page" ? (
      screens
    ) : (
      <PageStatusProvider>
        <PageStatusSlot />
        {screens}
      </PageStatusProvider>
    ),
    { path: "/1/cases/1", client, wallet: options.wallet, deps: options.deps, uploader: options.uploader, frame: options.frame },
  );
}

async function settled(disputeId = 1n): Promise<void> {
  await waitFor(() => {
    expect(within(screen.getByRole("region", { name: `Dispute #${disputeId.toString()}` })).getByText("General Court")).toBeInTheDocument();
  });
}

/** Shows the case page of `program`'s first dispute, read and settled, and returns that dispute's lookup. */
async function showCase(program: Program = {}, options: RenderOptions = {}): Promise<FoundLookup> {
  const [shown = record(0)] = program.lookups ?? [];
  programReads({ lookups: [shown], ...program });
  renderCase(options);
  await settled();
  return shown;
}

/** Reads `kind` of every dispute again, as a Retry does: no page hold covers it. Returns once the page shows the read. */
async function readAgain(kind: "lookup" | "details"): Promise<void> {
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["dr", kind] });
    // TanStack tells the page about the read on a timer, so the page renders it a task later.
    await new Promise((resolve) => setTimeout(resolve, 0));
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

async function failCheck(): Promise<void> {
  await act(async () => {
    latestCheck().answer.reject(new Error("socket hang up"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

type Trigger = "visibilitychange" | "online";

/** jsdom's `document.hidden` is a read-only getter, so the test shadows it. */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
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

function expectNotReloaded(): void {
  expect(reload).not.toHaveBeenCalled();
  expect(reloadTargets()).toEqual([]);
}

function expectReloadedOnce(): void {
  expect(reload).toHaveBeenCalledOnce();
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

function fundButton(container: HTMLElement): HTMLElement {
  return within(container).getByRole("button", { name: /^Fund/ });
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
  evidenceReads = [];
  fundingReads = [];
  chain.evidence = testEvidenceList();
  chain.funding = noFunding;
  reload = vi.fn<() => void>();
  chain.detailsFor = null;
  Object.defineProperty(window, "location", { configurable: true, value: locationStandIn });
  // jsdom has no ResizeObserver, which the library accordion uses; this double stubs it with the rest of the browser surface.
  installOfflineAppKitEnvironment();
  setHidden(false);
  vi.mocked(writeContract).mockReset();
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "location", { configurable: true, value: browserLocation });
  Reflect.deleteProperty(document, "hidden");
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("reload on return: when it fires", () => {
  it.each<Trigger>(["visibilitychange", "online"])("a return through %s after the dispute moved reloads the page once", async (trigger) => {
    const current = await showCase();

    await returnTo(moved(current), trigger);

    expectReloadedOnce();
    expect(checks.map((check) => check.disputeId)).toEqual([1n]);
    expect(JSON.parse(sessionStorage.getItem("dr-reload-target:1:1") ?? "null")).toEqual({ lastPeriodChange: current.dispute.lastPeriodChange + 600, ruled: false });
  });

  it("a return answering the lookup's record reloads the page while its details were read with an older one", async () => {
    chain.detailsFor = record(0);
    const shown = await showCase({ lookups: [moved(record(0))] });

    await returnTo(shown);

    expectReloadedOnce();
  });
});

describe("reload on return: when it does not fire", () => {
  it("a return to a page that shows no found dispute starts no lookup", async () => {
    programReads({ lookups: [] });
    renderCase();
    expect(await screen.findByRole("heading", { level: 1, name: "Dispute with ID 1 does not exist on this network." })).toBeInTheDocument();

    await comeBack();
    await comeBack("online");

    expect(checks).toHaveLength(0);
  });

  it("the tab going hidden, or the connection coming back while it is hidden, starts no lookup", async () => {
    await showCase();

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
    const current = await showCase();
    await comeBack();

    await user.click(screen.getByRole("link", { name: "Go to /1/ongoing" }));
    expect(await screen.findByText("Ongoing disputes")).toBeInTheDocument();
    await answer(moved(current));

    expectNotReloaded();
  });

  it("an answer for the dispute the page left reloads nothing, and its slow check does not keep the new dispute's return from checking and reloading", async () => {
    const user = userEvent.setup();
    const second = record(0, 2n);
    const first = await showCase({ lookups: [record(0), second] });
    await comeBack();
    const slow = latestCheck();

    await search(user, "2");
    await settled(2n);
    await comeBack();
    expect(checks.map((check) => check.disputeId)).toEqual([1n, 2n]);

    await answer(moved(first), slow);
    expectNotReloaded();

    await answer(moved(second));
    expectReloadedOnce();
  });

  it("reloads once per record: a page reloaded for a record that still shows the older one does not reload for it again, only for a newer one, an executed ruling included", async () => {
    const current = await showCase();
    const next = moved(current);
    await returnTo(next);
    expectReloadedOnce();

    // The reloaded page, read from a node that is still behind, shows the record before `next`.
    cleanup();
    reload.mockClear();
    renderCase();
    await settled();
    await returnTo(next);
    expect(reload).not.toHaveBeenCalled();

    const newer = moved(next);
    await returnTo(newer);
    expectReloadedOnce();

    reload.mockClear();
    const ruled = { ...newer, dispute: { ...newer.dispute, ruled: true } };
    await returnTo(ruled);
    await returnTo(ruled);
    expectReloadedOnce();
  });
});

describe("reload on return: the guards", () => {
  it("a page hidden again before the answer arrives reloads nothing, and the next return reloads it once", async () => {
    const current = await showCase();

    await comeBack();
    setHidden(true);
    await answer(moved(current));
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a hold that starts and ends while the lookup runs reloads nothing, and the next return reloads the page once", async () => {
    const user = userEvent.setup();
    const current = await showCase({}, { beside: <BriefHold /> });

    await comeBack();
    await user.click(screen.getByRole("button", { name: "Hold briefly" }));
    await answer(moved(current));
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a wallet modal opened while the lookup runs keeps the page from reloading, and the next return reloads the page once", async () => {
    const wallet = createTestWallet();
    const next = moved(await showCase({}, { wallet }));

    await comeBack();
    wallet.modal?.isOpen.mockReturnValue(true);
    await answer(next);
    expectNotReloaded();

    wallet.modal?.isOpen.mockReturnValue(false);
    await returnTo(next);
    expectReloadedOnce();
  });
});

interface Arranged {
  readonly deps?: CoreDeps;
  readonly hold: (user: UserEvent) => Promise<void>;
  readonly clear: (user: UserEvent) => Promise<void>;
}

interface HoldCase {
  readonly kind: string;
  readonly program: Program;
  readonly arrange: () => Arranged;
}

/** A write waiting for its signature with its toast dismissed, so only the write holds the page. */
function pendingWrite(press: (user: UserEvent) => Promise<void>): Arranged {
  const signing = deferred<Hex>();
  vi.mocked(writeContract).mockReturnValue(signing.promise);
  return {
    hold: async (user) => {
      await openItem(user, "Appeal");
      await press(user);
      expect(await within(toastRegion()).findByText("Waiting for your wallet")).toBeInTheDocument();
      await dismissToasts(user);
    },
    clear: async (user) => {
      signing.reject(new UserRejectedRequestError(new Error("The user declined.")));
      expect(await within(toastRegion()).findByText("Transaction cancelled")).toBeInTheDocument();
      await dismissToasts(user);
    },
  };
}

/** The page holds proved through the case page itself, made and cleared as a user would. */
const HOLDS: readonly HoldCase[] = [
  {
    kind: "a Fund from its press until it settles",
    program: { lookups: [record(3)] },
    arrange: () => pendingWrite(async (user) => user.click(fundButton(await card("No")))),
  },
  {
    kind: "a withdrawal from its press until it settles",
    program: { lookups: [record(4)], withdraw: WITHDRAWABLE },
    arrange: () => pendingWrite(async (user) => user.click(await screen.findByRole("button", { name: "Withdraw 0.5 ETH" }))),
  },
  {
    kind: "the line saying what was withdrawn, until the page is left",
    program: { lookups: [record(4)], withdraw: WITHDRAWABLE },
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
          await user.click(screen.getByRole("link", { name: "Go to /1/ongoing" }));
          await user.click(await screen.findByRole("link", { name: "Go to /1/cases/1" }));
          await settled();
        },
      };
    },
  },
];

describe("reload on return: page holds", () => {
  it.each(HOLDS)("$kind keeps the page from reloading, and the first return once it clears reloads the page once", async ({ program, arrange }) => {
    const user = userEvent.setup();
    const { deps, hold, clear } = arrange();
    const current = await showCase(program, { wallet: await createConnectedTestWallet(), deps });

    await hold(user);
    await returnTo(moved(current));
    expectNotReloaded();

    await clear(user);
    await returnTo(moved(current));
    expectReloadedOnce();
  });
});

describe("reload on return: the commit", () => {
  it("a commit refused by a failed storage write stores nothing, and the first return after storage recovers reloads the page once", async () => {
    const next = moved(await showCase());
    const restore = blockStorageWrites();

    await returnTo(next);
    expectNotReloaded();

    restore();
    await returnTo(next);
    expectReloadedOnce();
  });

  it("the reload is called in the step that handles the answer, before anything queued after the answer can run", async () => {
    const next = moved(await showCase());
    await comeBack();

    await act(async () => {
      latestCheck().answer.resolve(next);
      // Queued behind the step that handles the answer: a reload deferred from that step would come after this check.
      await Promise.resolve();
      expectReloadedOnce();
    });
  });

  it("a return looks the shown dispute up on its own chain", async () => {
    programReads();
    renderWithProviders(<ReloadOnReturn shown={{ chainId: 100, disputeId: 1n, lookup: record(0).dispute, details: null, evidence: null, funding: null }} />);

    await comeBack();

    expect(vi.mocked(core.lookupDispute)).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chainId: 100 }), 1n);
  });

  it("a visibilitychange and an online event while one check runs start one lookup, nothing is queued, and the first return after it settled starts another", async () => {
    const current = await showCase();

    await comeBack("visibilitychange");
    await comeBack("online");
    await comeBack("visibilitychange");
    expect(checks).toHaveLength(1);
    await answer(current);
    expect(checks).toHaveLength(1);

    await returnTo(moved(current));
    expect(checks).toHaveLength(2);
    expectReloadedOnce();
  });

  it.each<{ readonly failure: string; readonly fail: () => Promise<void> }>([
    { failure: "answers unavailable", fail: () => answer(UNAVAILABLE) },
    { failure: "throws", fail: failCheck },
  ])("a check whose lookup $failure leaves the next return free to check and reload", async ({ fail }) => {
    const current = await showCase();

    await comeBack();
    await fail();
    expectNotReloaded();

    await returnTo(moved(current));
    expectReloadedOnce();
  });

  it("a lookup read again while the check runs is the one the commit compares with", async () => {
    const current = await showCase();

    await comeBack();
    setPageLookup(moved(current, 1200));
    await readAgain("lookup");
    await answer(moved(current, 600));

    expectNotReloaded();
  });

  it("details read again while the check runs are the ones the commit compares with", async () => {
    const current = record(0);
    const next = moved(current);
    chain.detailsFor = current;
    await showCase({ lookups: [next] });

    await comeBack();
    chain.detailsFor = null;
    await readAgain("details");
    await answer(next);

    expectNotReloaded();
  });
});

const TICK_MS = 30_000;
const HEAD = 9_000n;
const BODY = "Reload the page to see it. Reloading clears what you typed or opened on this page.";
const READ_FAILED = { ok: false, error: { code: "rpc-error", message: "The RPC did not answer." } } as const;

/** Lets `minutes` pass, one tick of the shared 30 s clock at a time, as the browser runs them. */
function idle(minutes: number): void {
  for (let tick = 0; tick < (minutes * 60_000) / TICK_MS; tick += 1) {
    act(() => {
      vi.advanceTimersByTime(TICK_MS);
    });
  }
}

function evidenceList(blockNumber: bigint, title = "Earlier evidence"): EvidenceList {
  return testEvidenceList([
    { title, description: "", submitter: TEST_WALLET_ADDRESS, timestamp: 1_700_000_000, blockNumber, transactionHash: TEST_TX_HASH, uri: TEST_UPLOAD_PATH, attachment: null },
  ]);
}

function logAt(blockNumber: bigint): EvidenceLog {
  return { blockNumber, logIndex: 0, transactionHash: TEST_TX_HASH, party: TEST_WALLET_ADDRESS, decoded: { evidenceUri: TEST_UPLOAD_PATH, submitter: TEST_WALLET_ADDRESS } };
}

function scanned(logs: readonly EvidenceLog[], readTo = HEAD): Outcome<EvidenceScan> {
  return { ok: true, value: { logs, readTo } };
}

function contributed(round: bigint, amount: bigint): Outcome<RoundFunding> {
  return { ok: true, value: { round, contributions: [{ ruling: 1n, amount }], fundedRulings: [] } };
}

function withPeriod(lookup: FoundLookup, period: Period, ruled = false): FoundLookup {
  return { ...lookup, dispute: { ...lookup.dispute, period, ruled } };
}

interface CheckAnswers {
  readonly record?: DisputeLookup | Error;
  readonly evidence?: Outcome<EvidenceScan>;
  readonly funding?: (round: bigint) => Outcome<RoundFunding>;
}

/** Answers every read of the latest check, by default with what the page shows, and lets it settle. */
async function answerCheck(answers: CheckAnswers = {}): Promise<void> {
  await act(async () => {
    const record = answers.record ?? chain.lookups.get(1n) ?? UNAVAILABLE;
    if (record instanceof Error) latestCheck().answer.reject(record);
    else latestCheck().answer.resolve(record);
    evidenceReads.at(-1)?.answer.resolve(answers.evidence ?? scanned([]));
    const funding = fundingReads.at(-1);
    funding?.answer.resolve(answers.funding?.(funding.round) ?? { ok: true, value: { round: funding.round, contributions: [], fundedRulings: [] } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The crowdfunding cards are on the page, so the round's funding they show is read. */
async function cardsShown(): Promise<void> {
  await openItem(userEvent.setup(), "Appeal");
  await card("No");
}

function barRegion(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Reload" })?.closest<HTMLElement>('[aria-live="polite"]') ?? null;
}

function expectBar(title: string): void {
  const region = barRegion();
  if (region === null) throw new Error("No bar shows.");
  expect(within(region).getByRole("heading", { level: 2 })).toHaveTextContent(title);
  expect(within(region).getByText(BODY)).toBeInTheDocument();
}

/** The bar's title, read even while an open dialog hides the rest of the page from assistive technology. */
function barTitle(): string | null {
  const region = screen.queryByRole("button", { name: "Reload", hidden: true })?.closest('[aria-live="polite"]');
  return region?.querySelector("h2")?.textContent ?? null;
}

/** Submits evidence through the page, its write signed and sent, its receipt not in yet. */
async function submitOwnEvidence(user: UserEvent): Promise<void> {
  await openItem(user, "Evidence");
  await user.click(await screen.findByRole("button", { name: "Submit New Evidence" }));
  const modal = screen.getByRole("dialog", { name: "Submit Evidence" });
  await user.type(within(modal).getByLabelText("Evidence Title"), "Our contract");
  await user.type(within(modal).getByLabelText("Evidence Description"), "Signed by both.");
  await user.click(within(modal).getByRole("button", { name: "Submit" }));
  await waitFor(() => {
    expect(writeContract).toHaveBeenCalledOnce();
  });
}

/** The receipt of the user's own write comes in, and the page's own refresh after it runs. */
async function mined(receipt: ReturnType<typeof deferred<WriteReceipt>>): Promise<void> {
  await act(async () => {
    receipt.resolve(testReceipt());
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A ResizeObserver that reports at once, as a browser does for an element it starts observing that has a size. */
class ReportingResizeObserver {
  readonly #report: (entries: readonly { readonly target: Element }[]) => void;
  constructor(report: (entries: readonly { readonly target: Element }[]) => void) {
    this.#report = report;
  }
  observe(target: Element): void {
    this.#report([{ target }]);
  }
  unobserve(): void {
    // Nothing is left to report.
  }
  disconnect(): void {
    // Nothing is left to report.
  }
}

function expectNoBar(): void {
  expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
}

async function barFor(found: CheckAnswers): Promise<void> {
  idle(10);
  await answerCheck(found);
  idle(0.5);
  expect(barTitle()).not.toBeNull();
}

async function dismissBar(): Promise<void> {
  await userEvent.setup().click(screen.getByRole("button", { name: "Dismiss" }));
  expectNoBar();
}

/** The banner around the main navigation, since jsdom also gives a page's own `header` the banner role. */
function appHeader(): HTMLElement {
  const header = screen.getAllByRole("banner").find((banner) => within(banner).queryByRole("navigation", { name: "Main" }) !== null);
  if (header === undefined) throw new Error("The app header is not rendered.");
  return header;
}

describe("the change bar", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("a record that moved, found by the timer, never reloads the page: the bar names the new period and its Reload reloads", async () => {
    const user = userEvent.setup();
    const current = await showCase();

    idle(9.5);
    expect(checks).toHaveLength(0);
    idle(0.5);
    expect(checks.map((check) => check.disputeId)).toEqual([1n]);
    await answerCheck({ record: withPeriod(moved(current), 1) });
    idle(30);

    expectNotReloaded();
    expectBar("Dispute 1 is now in the Commit period");
    await user.click(screen.getByRole("button", { name: "Reload" }));
    expectReloadedOnce();
  });

  it("an executed ruling found by the timer shows that it was executed, and nothing is checked after it", async () => {
    const current = await showCase({ lookups: [record(4)] });

    await barFor({ record: withPeriod(current, 4, true) });
    expectBar("The ruling of dispute 1 was executed");

    idle(30);
    expect(checks).toHaveLength(1);
    expectNotReloaded();
  });

  it("new evidence found by the timer shows the new-evidence bar", async () => {
    chain.evidence = evidenceList(500n);
    await showCase();

    await barFor({ evidence: scanned([logAt(500n), logAt(700n)]) });

    expectBar("New evidence was submitted to dispute 1");
    expectNotReloaded();
  });

  it("a page that shows an executed ruling checks nothing", async () => {
    vi.mocked(core.readExecutedRuling).mockResolvedValue({ status: "executed", ruling: 1n });
    await showCase({ lookups: [withPeriod(record(4), 4, true)] });

    idle(30);

    expect(checks).toHaveLength(0);
  });

  it("a hidden tab checks nothing, and the first tick once it is visible again checks", async () => {
    await showCase();
    setHidden(true);

    idle(30);
    expect(checks).toHaveLength(0);

    setHidden(false);
    idle(0.5);
    expect(checks).toHaveLength(1);
  });

  it("an answer for the dispute the page left changes nothing on the dispute it shows now", async () => {
    const user = userEvent.setup();
    const first = await showCase({ lookups: [record(0), record(0, 2n)] });
    idle(10);
    expect(checks.map((check) => check.disputeId)).toEqual([1n]);

    await search(user, "2");
    await settled(2n);
    await answerCheck({ record: withPeriod(moved(first), 1), evidence: scanned([logAt(700n)]) });
    idle(5);

    expectNoBar();
    expect(checks).toHaveLength(1);
  });

  it("the evidence read starts 63 blocks below the page's newest log, then 63 blocks below where the last read ended, and a failed read moves nothing", async () => {
    chain.evidence = evidenceList(500n);
    await showCase();

    idle(10);
    await answerCheck({ evidence: scanned([logAt(500n)], 900n) });
    idle(10);
    await answerCheck({ evidence: READ_FAILED });
    idle(10);
    await answerCheck({ evidence: scanned([logAt(500n)], 850n) });
    idle(10);

    expect(evidenceReads.map((read) => read.fromBlock)).toEqual([437n, 837n, 837n, 837n]);
  });

  it("a page whose evidence list is empty reads from 63 blocks below the Dispute event", async () => {
    await showCase();

    idle(10);

    expect(evidenceReads.map((read) => read.fromBlock)).toEqual([37n]);
  });

  it("a part that fails shows nothing for that part, while the parts that answered still show", async () => {
    const current = await showCase({ lookups: [record(3)] });
    await cardsShown();

    idle(10);
    expect(fundingReads).toHaveLength(1);
    await answerCheck({ record: new Error("socket hang up"), evidence: scanned([logAt(700n)]), funding: () => READ_FAILED });
    idle(0.5);
    expectBar("New evidence was submitted to dispute 1");

    await barFor({ record: withPeriod(moved(current), 4), evidence: READ_FAILED, funding: () => READ_FAILED });
    expectBar("Dispute 1 is now in the Execution period");
  });

  it("a change shows once it was found 30 s ago, not at the tick right after it", async () => {
    await showCase();

    idle(10);
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    await answerCheck({ evidence: scanned([logAt(700n)]) });
    idle(0.5);
    expectNoBar();

    idle(0.5);
    expectBar("New evidence was submitted to dispute 1");
  });

  it("the user's own evidence, found by a check while the page's own refresh after its receipt is still reading, shows no bar until that read lands, and none after", async () => {
    const user = userEvent.setup();
    const receipt = deferred<WriteReceipt>();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    await showCase({}, { wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => receipt.promise }), uploader: fakeUploader() });
    await submitOwnEvidence(user);
    idle(10);
    await answerCheck({ evidence: scanned([logAt(700n)]) });

    const refresh = deferred<Outcome<EvidenceList>>();
    vi.mocked(core.loadEvidence).mockImplementation(() => refresh.promise);
    await mined(receipt);
    idle(2);
    expect(barTitle()).toBeNull();

    await act(async () => {
      refresh.resolve({ ok: true, value: evidenceList(700n, "Our contract") });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByRole("heading", { level: 3, name: "Our contract" })).toBeInTheDocument();
    idle(0.5);
    expect(barTitle()).toBeNull();
    expectNotReloaded();
  });

  it("the user's own contribution, found by a check while the page's own refresh after its receipt is still reading, shows no bar until that read lands, and none after", async () => {
    const user = userEvent.setup();
    const receipt = deferred<WriteReceipt>();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    await showCase({ lookups: [record(3)] }, { wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => receipt.promise }) });
    await cardsShown();
    await user.click(fundButton(await card("No")));
    await waitFor(() => {
      expect(writeContract).toHaveBeenCalledOnce();
    });
    idle(10);
    await answerCheck({ funding: (round) => contributed(round, ETH) });
    expectNoBar();

    const refresh = deferred<Outcome<RoundFunding>>();
    chain.funding = () => refresh.promise;
    await mined(receipt);
    idle(2);
    expect(barTitle()).toBeNull();

    await act(async () => {
      refresh.resolve(contributed(0n, ETH));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByText("50.00% Funded")).toBeInTheDocument();
    idle(0.5);
    expect(barTitle()).toBeNull();
    expectNotReloaded();
  });

  it("a page without crowdfunding cards reads no funding, and one whose evidence list did not load reads no evidence", async () => {
    programReads();
    vi.mocked(core.loadEvidence).mockResolvedValue({ ok: false, error: { code: "rpc-error", message: "The RPC did not answer." } });
    renderCase();
    await settled();

    idle(10);

    expect(checks).toHaveLength(1);
    expect(evidenceReads).toHaveLength(0);
    expect(fundingReads).toHaveLength(0);
  });

  it("the user's own evidence, found while the appeal-funding bar shows, leaves that bar's title until the find has settled, and the page's refresh then shows it", async () => {
    const user = userEvent.setup();
    const receipt = deferred<WriteReceipt>();
    vi.mocked(writeContract).mockResolvedValue(TEST_TX_HASH);
    await showCase(
      { lookups: [record(3)] },
      { wallet: await createConnectedTestWallet(), deps: createTestDeps({ waitForReceipt: () => receipt.promise }), uploader: fakeUploader() },
    );
    await cardsShown();
    await barFor({ funding: (round) => contributed(round, ETH) });
    expectBar("The appeal funding of dispute 1 changed");

    await submitOwnEvidence(user);
    idle(10);
    await answerCheck({ evidence: scanned([logAt(700n)]), funding: (round) => contributed(round, ETH) });
    expect(barTitle()).toBe("The appeal funding of dispute 1 changed");

    chain.evidence = evidenceList(700n, "Our contract");
    await mined(receipt);
    expect(await screen.findByRole("heading", { level: 3, name: "Our contract" })).toBeInTheDocument();
    idle(0.5);
    expect(barTitle()).toBe("The appeal funding of dispute 1 changed");
    expectNotReloaded();
  });

  it("a return whose reload a hold refuses shows the moved record in the bar instead", async () => {
    const wallet = createTestWallet();
    const current = await showCase({}, { wallet });
    wallet.modal?.isOpen.mockReturnValue(true);

    await returnTo(withPeriod(moved(current), 1));
    idle(0.5);

    expectNotReloaded();
    expectBar("Dispute 1 is now in the Commit period");
  });

  it("the bar appears inside a polite, atomic live region that was on the page, empty, before the change was found", async () => {
    await showCase();
    const emptyRegions = [...document.querySelectorAll<HTMLElement>('[aria-live="polite"][aria-atomic="true"]')].filter((region) => region.textContent === "");

    await barFor({ evidence: scanned([logAt(700n)]) });

    expect(emptyRegions).toContain(barRegion());
  });

  it("while the bar shows, the page leaves its height clear above what it scrolls to, and gives that room back once the page shows the change", async () => {
    const current = await showCase();
    // Installed once the page is up, so only the bar's region is measured by them.
    vi.stubGlobal("ResizeObserver", ReportingResizeObserver);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(72);
    onTestFinished(() => {
      height.mockRestore();
    });
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("");

    await barFor({ record: withPeriod(moved(current), 1) });
    expectBar("Dispute 1 is now in the Commit period");
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("72px");

    setPageLookup(withPeriod(moved(current), 1));
    await readAgain("lookup");
    await readAgain("details");
    expectNoBar();
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("");
  });

  it("Dismiss closes the bar without reloading, leaves its live region on the page, empty, and gives its height back", async () => {
    const current = await showCase();
    vi.stubGlobal("ResizeObserver", ReportingResizeObserver);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(72);
    onTestFinished(() => {
      height.mockRestore();
    });
    await barFor({ record: withPeriod(moved(current), 1) });
    const region = barRegion();
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("72px");

    await dismissBar();

    expect(region).toBeInTheDocument();
    expect(region).toBeEmptyDOMElement();
    expect(document.documentElement.style.getPropertyValue("--dr-change-bar")).toBe("");
    expectNotReloaded();
  });

  it("a later change of the same kind, found after Dismiss, shows the bar again with its own title once it has settled", async () => {
    const current = await showCase();
    await barFor({ record: withPeriod(moved(current), 1) });
    await dismissBar();

    idle(10);
    await answerCheck({ record: withPeriod(moved(current, 1200), 2) });
    expectNoBar();
    idle(0.5);

    expectBar("Dispute 1 is now in the Voting period");
  });

  it("a change of another kind, found after Dismiss, shows the bar again", async () => {
    const current = await showCase();
    const commit = withPeriod(moved(current), 1);
    await barFor({ record: commit });
    await dismissBar();

    await barFor({ record: commit, evidence: scanned([logAt(700n)]) });

    expectBar("New evidence was submitted to dispute 1");
  });

  it("a return whose reload a hold refuses shows the bar again after Dismiss, for a record later than the one dismissed", async () => {
    const wallet = createTestWallet();
    const current = await showCase({}, { wallet });
    await barFor({ record: withPeriod(moved(current), 1) });
    await dismissBar();
    wallet.modal?.isOpen.mockReturnValue(true);

    await returnTo(withPeriod(moved(current, 1200), 2));
    idle(0.5);

    expectNotReloaded();
    expectBar("Dispute 1 is now in the Voting period");
  });

  it("a dispute shown again after Dismiss starts with nothing dismissed", async () => {
    const user = userEvent.setup();
    const first = record(0);
    await showCase({ lookups: [first, record(0, 2n)] });
    const commit = withPeriod(moved(first), 1);
    await barFor({ record: commit });
    await dismissBar();

    await search(user, "2");
    await settled(2n);
    await search(user, "1");
    await settled(1n);
    await barFor({ record: commit });

    expectBar("Dispute 1 is now in the Commit period");
  });

  it("an executed ruling found while another change shows, with Dismiss pressed before it settled, still shows, and nothing is checked after it", async () => {
    const current = await showCase();
    await barFor({ evidence: scanned([logAt(700n)]) });
    expectBar("New evidence was submitted to dispute 1");

    idle(10);
    await answerCheck({ record: withPeriod(moved(current), 4, true), evidence: scanned([logAt(700n)]) });
    expect(barTitle()).toBe("New evidence was submitted to dispute 1");
    await dismissBar();
    idle(0.5);
    expectBar("The ruling of dispute 1 was executed");
    idle(30);

    expect(checks).toHaveLength(2);
    expectBar("The ruling of dispute 1 was executed");
  });

  it("a record a hold kept from reloading, returned while an older change shows, still shows after Dismiss pressed before it settled", async () => {
    const wallet = createTestWallet();
    const current = await showCase({}, { wallet });
    await barFor({ evidence: scanned([logAt(700n)]) });
    expectBar("New evidence was submitted to dispute 1");
    wallet.modal?.isOpen.mockReturnValue(true);
    const appeal = withPeriod(moved(current), 3);

    await returnTo(appeal);
    expect(barTitle()).toBe("New evidence was submitted to dispute 1");
    await dismissBar();
    idle(2);
    await returnTo(appeal);
    idle(2);

    expectNotReloaded();
    expect(barTitle()).toBe("Dispute 1 is now in the Appeal period");
  });

  it("through the app's frame the bar shows in the header, and Dismiss pressed from the keyboard leaves the focus on the page's main content, which gives up its tabindex once the focus moves on", async () => {
    const current = await showCase({}, { frame: "page" });
    await barFor({ record: withPeriod(moved(current), 1) });
    expect(appHeader()).toContainElement(barRegion());

    screen.getByRole("button", { name: "Dismiss" }).focus();
    await userEvent.setup().keyboard("{Enter}");

    expectNoBar();
    const main = screen.getByRole("main");
    expect(main).toHaveFocus();
    expect(main).toHaveAttribute("tabindex", "-1");
    act(() => {
      screen.getByRole("searchbox", { name: "Dispute ID" }).focus();
    });
    expect(main).not.toHaveAttribute("tabindex");
  });

  it("Dismiss pressed while another element holds the focus, as a pointer press in Safari leaves it, keeps the focus there", async () => {
    const current = await showCase({}, { frame: "page" });
    await barFor({ record: withPeriod(moved(current), 1) });
    const field = screen.getByRole("searchbox", { name: "Dispute ID" });
    act(() => {
      field.focus();
    });

    // A click with no pointer press before it, so the focus does not move to the button.
    await act(async () => {
      screen.getByRole("button", { name: "Dismiss" }).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
      await Promise.resolve();
    });

    expectNoBar();
    expect(field).toHaveFocus();
  });

  it("while the menu drawer is open the bar is out of sight but still read, and Reload and Dismiss leave the tab order until the drawer has closed", async () => {
    const current = await showCase({}, { frame: "page" });
    await barFor({ record: withPeriod(moved(current), 1) });
    const region = barRegion();
    const band = region?.parentElement;
    const controls = [screen.getByRole("button", { name: "Reload" }), screen.getByRole("button", { name: "Dismiss" })];
    const menu = within(appHeader()).getByRole("button", { name: "Menu" });
    const user = userEvent.setup();

    await user.click(menu);
    expect(band).toHaveClass("opacity-0", "pointer-events-none");
    expect(region?.closest(".invisible")).toBeNull();
    expect(controls.map((control) => control.tabIndex)).toEqual([-1, -1]);

    await user.click(menu);
    const panel = document.getElementById(menu.getAttribute("aria-controls") ?? "");
    if (panel === null) throw new Error("The menu button controls no element.");
    fireEvent.animationEnd(panel);

    expect(band).not.toHaveClass("opacity-0");
    expect(controls.map((control) => control.tabIndex)).toEqual([0, 0]);
  });

  it("the menu drawer opened by a press that moves no focus, while Reload holds the focus, takes the focus to the Menu button, so a key cannot press Reload behind the drawer", async () => {
    const current = await showCase({}, { frame: "page" });
    await barFor({ record: withPeriod(moved(current), 1) });
    const menu = within(appHeader()).getByRole("button", { name: "Menu" });
    act(() => {
      screen.getByRole("button", { name: "Reload" }).focus();
    });

    fireEvent.click(menu);

    expect(menu).toHaveAttribute("aria-expanded", "true");
    expect(menu).toHaveFocus();
  });

  it("the menu drawer opened by a press that moves no focus, while a field in the page holds the focus, leaves the focus on the field", async () => {
    const current = await showCase({}, { frame: "page" });
    await barFor({ record: withPeriod(moved(current), 1) });
    const field = screen.getByRole("searchbox", { name: "Dispute ID" });
    act(() => {
      field.focus();
    });

    fireEvent.click(within(appHeader()).getByRole("button", { name: "Menu" }));

    expect(field).toHaveFocus();
  });

  it.each([
    ["a field in the page that the opening bar covers is scrolled below it", () => screen.getByRole("searchbox", { name: "Dispute ID" }), 156, true],
    ["a field in the page below the opening bar leaves the page where it is", () => screen.getByRole("searchbox", { name: "Dispute ID" }), 400, false],
    ["a field in the page scrolled out of the window above leaves the page where it is", () => screen.getByRole("searchbox", { name: "Dispute ID" }), -500, false],
    ["the focus in the header leaves the page where it is", () => within(appHeader()).getByRole("button", { name: "Menu" }), 156, false],
    [
      "the focus on the page's main content, as Dismiss leaves it, leaves the page where it is",
      () => {
        const main = screen.getByRole("main");
        main.tabIndex = -1;
        return main;
      },
      156,
      false,
    ],
  ])("%s", async (_name, focusTarget, top, scrolls) => {
    const current = await showCase({}, { frame: "page" });
    vi.stubGlobal("ResizeObserver", ReportingResizeObserver);
    // jsdom lays nothing out and has no scrollIntoView.
    const scrollIntoView = vi.fn<(options?: ScrollIntoViewOptions) => void>();
    Element.prototype.scrollIntoView = scrollIntoView;
    onTestFinished(() => {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
    const focused = focusTarget();
    act(() => {
      focused.focus();
    });
    const row = within(appHeader()).getByRole("status");
    const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this === row) return new DOMRect(0, 116, 390, 154);
      return this === focused ? new DOMRect(0, top, 300, 45) : new DOMRect();
    });
    onTestFinished(() => {
      rects.mockRestore();
    });

    await barFor({ record: withPeriod(moved(current), 1) });

    expect(scrollIntoView.mock.contexts).toEqual(scrolls ? [focused] : []);
    expect(scrollIntoView.mock.calls).toEqual(scrolls ? [[{ block: "nearest" }]] : []);
  });

  it("a check left unanswered keeps the ticks after it from starting another, and the first tick after it is answered checks again", async () => {
    await showCase();

    idle(10);
    idle(15);
    expect(checks).toHaveLength(1);
    expect(evidenceReads).toHaveLength(1);

    await answerCheck();
    idle(0.5);
    expect(checks).toHaveLength(2);
  });

  it("the next check starts 10 minutes after the one before, even when that one was answered at once", async () => {
    await showCase();

    idle(10);
    await answerCheck();
    idle(9.5);
    expect(checks).toHaveLength(1);

    idle(0.5);
    expect(checks).toHaveLength(2);
  });

  it("a check still unanswered for the dispute the page left does not hold back the checks of the dispute it shows now, and its answer, arriving after that dispute found a change, leaves that change's bar as it is", async () => {
    const user = userEvent.setup();
    const [first, second] = [record(0), record(0, 2n)];
    await showCase({ lookups: [first, second] });
    idle(10);
    const stale = { check: latestCheck(), evidence: evidenceReads.at(-1) };

    await search(user, "2");
    await settled(2n);
    idle(10);
    expect(checks.map((check) => check.disputeId)).toEqual([1n, 2n]);
    await answerCheck({ record: withPeriod(moved(second), 1) });
    idle(0.5);
    expectBar("Dispute 2 is now in the Commit period");

    await act(async () => {
      stale.check.answer.resolve(withPeriod(moved(first), 2));
      stale.evidence?.answer.resolve(scanned([logAt(700n)]));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    idle(0.5);

    expectBar("Dispute 2 is now in the Commit period");
  });

  it("a page whose lookup, read again, shows the ruling executed checks nothing, while its details still show it unexecuted", async () => {
    vi.mocked(core.readExecutedRuling).mockResolvedValue({ status: "executed", ruling: 1n });
    await showCase({ lookups: [record(4)] });
    setPageLookup(withPeriod(record(4), 4, true));
    await readAgain("lookup");

    idle(30);

    expect(checks).toHaveLength(0);
  });

  it("a clock set back an hour still checks ten minutes and one tick after it went back", async () => {
    await showCase();
    idle(5);

    vi.setSystemTime(Date.now() - 60 * 60_000);
    idle(10);
    expect(checks).toHaveLength(0);
    idle(0.5);

    expect(checks).toHaveLength(1);
  });
});
