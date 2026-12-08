import * as core from "@dispute-resolver/core";
import type { DisputeLookup, Hex, Period, WithdrawState } from "@dispute-resolver/core";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { writeContract } from "@wagmi/core";
import type { ReactElement } from "react";
import { Link, Route, Routes } from "react-router";
import { UserRejectedRequestError } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CoreDeps, FoundLookup } from "../../data";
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

/** What the page's own reads answer; a test changes it, then reads again, to change what the page shows. */
const chain: {
  /** The lookup of each dispute, by its ID. */
  lookups: Map<bigint, DisputeLookup>;
  /** The record every details read answers with; `null`: the record the read was asked for. */
  detailsFor: FoundLookup | null;
} = { lookups: new Map(), detailsFor: null };
let checks: Check[] = [];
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
  vi.mocked(core.loadEvidence).mockResolvedValue({ ok: true, value: testEvidenceList() });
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
  vi.mocked(core.readRoundFunding).mockImplementation((_context, round) => Promise.resolve({ ok: true, value: { round, contributions: [], fundedRulings: [] } }));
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
  readonly beside?: ReactElement;
}

function renderCase(options: RenderOptions = {}) {
  client = createTestQueryClient();
  return renderWithProviders(
    <>
      <Routes>
        <Route path="cases/:id?" element={<CasePage />} />
        <Route path="ongoing" element={<p>Ongoing disputes</p>} />
      </Routes>
      <Link to="/1/ongoing">Go to /1/ongoing</Link>
      <Link to="/1/cases/1">Go to /1/cases/1</Link>
      {options.beside}
    </>,
    { path: "/1/cases/1", client, wallet: options.wallet, deps: options.deps },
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
    renderWithProviders(<ReloadOnReturn shown={{ chainId: 100, disputeId: 1n, lookup: record(0).dispute, details: null }} />);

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
