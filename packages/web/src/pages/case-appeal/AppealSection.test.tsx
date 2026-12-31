import {
  NONE_OF_THE_OPTIONS_TEXT,
  REGISTRY,
  asQuestionType,
  buildAppealPanel,
  describeAppealRules,
  type AnswerEncodingError,
  type AppealInfo,
  type AppealPanel,
  type AppealPanelInput,
  type BehaviorOverride,
  type Decision,
  type FamilyDetection,
  type FundingTerms,
  type LocalIdResolution,
  type Multipliers,
  type Outcome,
  type Period,
  type RulingAmount,
  type RulingOptions,
  type WithdrawState,
  type WriteCall,
} from "@dispute-resolver/core";
import { getLocalTimeZone, resetLocalTimeZone, setLocalTimeZone } from "@internationalized/date";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { writeContract } from "@wagmi/core";
import { useState } from "react";
import { formatEther, maxUint256 } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from "vitest";
import type { CaseDispute, CaseWriteContext, CoreDeps, SectionData, WriteReceipt } from "../../data";
import {
  TEST_ARBITRABLE,
  createTestDeps,
  deferred,
  sectionLoading,
  sectionReady,
  sectionUnavailable,
  testChain,
  testFamily,
  testFoundLookup,
  testOkMetaEvidence,
  testWriteContext,
  type RpcHandler,
} from "../../test/data";
import { renderWithProviders } from "../../test/shell";
import { hasVisibleText } from "../../ui";
import {
  TEST_MINED,
  TEST_REPLACEMENT_TX_HASH,
  TEST_SENT,
  TEST_TX_HASH,
  TEST_WALLET_ADDRESS,
  TEST_WALLET_SECOND_ACCOUNT,
  createConnectedTestWallet,
  createTestWallet,
  fakeWriteController,
  heldWriteController,
  holdChainSwitches,
  testReceipt,
  type FakeWriteController,
  type HeldWriteController,
  type TestWallet,
} from "../../test/wallet";
import { AppealSection } from "./AppealSection";
import { ANSWER_ERROR_MESSAGES } from "./answer";
import {
  ANSWER_NOT_ACCEPTED,
  APPEAL_COST_CHECKING,
  COMBINATION_NOT_ACCEPTED,
  CROWDFUNDING_EXPLANATION,
  ESCROW_ENDED,
  ESCROW_EXPLANATION,
  FEES_UNAVAILABLE_TITLE,
  FUNDING_UNSUPPORTED_BODY,
  FUNDING_UNSUPPORTED_TITLE,
  HANDLED_BY_ARBITRABLE_BODY,
  HANDLED_BY_ARBITRABLE_TITLE,
  NOT_APPEALABLE_BODY,
  NOT_APPEALABLE_TITLE,
  rewardsBody,
  withdrawEligible,
  withdrawNothing,
  WITHDRAW_UNSUPPORTED,
  matchedCardLine,
  newAnswerLine,
} from "./copy";

/** `null`: the wallet's real write hooks, whose chain guard runs before anything is signed. Otherwise the fake. */
const writes = vi.hoisted((): { fake: FakeWriteController | null } => ({ fake: null }));

/** The real signing call, watched so a refused write can be shown to send nothing. */
vi.mock("@wagmi/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wagmi/core")>();
  return { ...actual, writeContract: vi.fn(actual.writeContract) };
});

vi.mock("../../wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wallet")>();
  return {
    ...actual,
    useWrite: () => (writes.fake ?? actual).useWrite(),
    useWriteSequence: () => (writes.fake ?? actual).useWriteSequence(),
  };
});

const ETH = 10n ** 18n;
const APPEAL_START = 1_700_000_000;
const APPEAL_END = 4_000_000_000;
const APPEAL_INFO: AppealInfo = { appealCost: ETH, appealPeriodStart: APPEAL_START, appealPeriodEnd: APPEAL_END };
/** Winner side: 2 ETH until the end of the appeal period. Loser side: 3 ETH until half-way through it. */
const MULTIPLIERS: Multipliers = { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n };
const WINNER_TOTAL = 2n * ETH;
const LOSER_TOTAL = 3n * ETH;
const LOCAL_ID: LocalIdResolution = { kind: "local-id", value: 7n };
const YES_NO: RulingOptions = { type: "single-select", titles: ["Yes", "No"] };
const REFUSE = "Invalid / Refused to Arbitrate / Tied";
/** The countdowns at the start of the appeal period: APPEAL_END − APPEAL_START (2,300,000,000 s) to the winner deadline, half of it to the loser deadline. */
const WINNER_TIME_LEFT = "26620d 08h 53m";
const LOSER_TIME_LEFT = "13310d 04h 26m";
const ENTERED_ANSWER_CARDS: ReadonlySet<string> = new Set(["Fund a new answer", "Fund another combination"]);

/** The same time a card shows its funding closing at. */
function utc(seconds: number): string {
  return new Date(seconds * 1000).toUTCString();
}

const LOSER_DEADLINE = APPEAL_START + (APPEAL_END - APPEAL_START) / 2;
const GOVERNOR = testFamily({
  family: "governor",
  writeFamily: "governor",
  capabilities: { localId: "none", evidence: { kind: "uri-only" }, appeal: { kind: "governor" }, withdraw: { kind: "governor" } },
});
/** Unslashed on mainnet, whose ruling 0 cannot be funded. */
const UNSLASHED = testFamily({ arbitrable: "0xe0e1bc8c6cd1b81993e2fcfb80832d814886ea38" });
const UNSLASHED_OVERRIDE: BehaviorOverride = { justification: "test", refuseToArbitrateFundable: false, roundIndexOffset: 1 };

const ESCROW = testFamily({
  family: "escrow-v1",
  writeFamily: "escrow-v1",
  capabilities: { localId: "disputeIDtoTransactionID", evidence: { kind: "local-id" }, appeal: { kind: "escrow-pay-cost" }, withdraw: { kind: "none" } },
});

const AVAILABLE_WITHDRAW: WithdrawState = {
  status: "available",
  beneficiary: TEST_WALLET_ADDRESS,
  total: ETH / 2n,
  items: [
    { dialect: "idr-v2", ruling: 1n, amount: ETH / 4n },
    { dialect: "idr-v2", ruling: 2n, amount: ETH / 4n },
  ],
};

interface PanelOptions {
  readonly family?: FamilyDetection;
  readonly override?: BehaviorOverride;
  readonly rulingOptions?: RulingOptions;
  /** The arbitrator's `numberOfChoices`; by default the choices the question needs (`choicesOf`). */
  readonly numberOfChoices?: bigint;
  readonly currentRuling?: bigint;
  /** The arbitrator's `currentRuling` read; `currentRuling` gives a successful one. */
  readonly currentRulingRead?: Outcome<bigint>;
  readonly contributions?: readonly RulingAmount[];
  readonly fundedRulings?: readonly bigint[];
  readonly multipliers?: Multipliers;
}

/**
 * The choices an arbitrable gives its question when it creates the dispute: one per single-select title, one per
 * multiple-select combination, every code for a typed answer (as a Reality proxy's disputes have), else Yes and No.
 */
function choicesOf({ type, titles }: RulingOptions): bigint {
  const question = asQuestionType(type);
  if (question === "single-select") return titles === undefined ? 2n : BigInt(titles.length);
  if (question === "multiple-select") return titles === undefined ? 2n : 1n << BigInt(titles.length);
  return question === null ? 2n : maxUint256;
}

/** A period-3 panel built by core, as `useCase` assembles it. */
function crowdfunding(options: PanelOptions = {}): AppealPanel {
  const family = options.family ?? testFamily();
  const rulingOptions = options.rulingOptions ?? YES_NO;
  const input: AppealPanelInput = {
    family,
    period: 3,
    rules: describeAppealRules(REGISTRY, family),
    override: options.override,
    rulingOptions,
    fallbackOutcomes: null,
    numberOfChoices: options.numberOfChoices ?? choicesOf(rulingOptions),
    currentRuling: options.currentRulingRead ?? { ok: true, value: options.currentRuling ?? 1n },
    appealInfo: { ok: true, value: APPEAL_INFO },
    multipliers: { ok: true, value: options.multipliers ?? MULTIPLIERS },
    funding: { ok: true, value: { round: 0n, contributions: options.contributions ?? [], fundedRulings: options.fundedRulings ?? [] } },
    withdraw: null,
  };
  return buildAppealPanel(input);
}

interface DisputeOptions {
  readonly chainId?: number;
  readonly family?: FamilyDetection;
  readonly localId?: LocalIdResolution;
  readonly write?: SectionData<CaseWriteContext>;
  /** The appeal cost read again before an appeal; by default the cost the panel shows. */
  readonly readAppealCost?: CaseWriteContext["readAppealCost"];
  readonly decision?: SectionData<Decision>;
  readonly period?: Period;
  readonly ruled?: boolean;
}

function caseDispute(panel: AppealPanel | SectionData<AppealPanel>, options: DisputeOptions = {}): CaseDispute {
  const chainId = options.chainId ?? 1;
  const family = options.family ?? testFamily({ chainId });
  const lookup = testFoundLookup({ chainId, period: options.period ?? 3, ruled: options.ruled ?? false });
  const appealPanel = "status" in panel ? panel : sectionReady(panel);
  const shownCost = appealPanel.status === "ready" && appealPanel.value.kind === "escrow-appeal" ? appealPanel.value.appealCost : APPEAL_INFO.appealCost;
  const context = testWriteContext({
    binding: lookup.binding,
    family,
    localId: options.localId ?? LOCAL_ID,
    readAppealCost: options.readAppealCost ?? (() => Promise.resolve({ ok: true, value: shownCost })),
  });
  return {
    status: "dispute",
    chainId,
    disputeId: 1n,
    lookup: sectionReady(lookup),
    view: sectionLoading,
    family: sectionReady(family),
    metaEvidence: sectionReady(testOkMetaEvidence()),
    disputeEvent: sectionLoading,
    evidence: sectionLoading,
    appealDecisions: sectionLoading,
    courts: sectionLoading,
    appealPanel,
    appealHold: null,
    decision: options.decision ?? sectionLoading,
    write: options.write ?? sectionReady(context),
  };
}

interface WalletOptions {
  readonly wallet?: TestWallet;
  /** `false` renders without a wallet; by default the wallet is connected first, on its own chain. */
  readonly connected?: boolean;
  /** The check and the receipt of the real write hooks. */
  readonly deps?: CoreDeps;
}

/** An Escrow V1 appeal of 1 ETH on transaction 9. */
function escrowDispute(readAppealCost?: CaseWriteContext["readAppealCost"]): CaseDispute {
  return caseDispute({ kind: "escrow-appeal", appealCost: ETH, deadline: APPEAL_END }, { family: ESCROW, localId: { kind: "transaction-id", value: 9n }, readAppealCost });
}

async function renderSection(dispute: CaseDispute, { wallet = createTestWallet(), connected = true, deps }: WalletOptions = {}): Promise<HTMLElement> {
  if (connected) await wallet.connect();
  return renderWithProviders(<AppealSection dispute={dispute} chain={testChain(dispute.chainId)} />, { path: `/${String(dispute.chainId)}`, wallet, deps }).container;
}

/** The app's toast region, where every write reports. */
function toastRegion(): HTMLElement {
  return screen.getByRole("region", { name: "Notifications" });
}

function toastsShown(): HTMLElement[] {
  return [...toastRegion().querySelectorAll<HTMLElement>(":scope > output")];
}

/** Fixes the clock at `seconds`; by default at the start of the appeal period, so each countdown shows the whole time left to its deadline. */
function freezeClockAtAppealStart(seconds = APPEAL_START): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(seconds * 1000);
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function cardTitle(item: HTMLElement): string {
  return within(item).getByRole("heading", { level: 4 }).textContent;
}

function cardElements(): HTMLElement[] {
  const list = screen.queryByRole("list", { name: "Rulings to fund" });
  if (list === null) return [];
  return within(list)
    .getAllByRole("listitem")
    .filter((item) => !ENTERED_ANSWER_CARDS.has(cardTitle(item)));
}

function cardTitles(): string[] {
  return cardElements().map(cardTitle);
}

function card(title: string): HTMLElement {
  return screen.getByRole("listitem", { name: title });
}

function contributionField(container: HTMLElement): HTMLInputElement {
  return within(container).getByRole<HTMLInputElement>("textbox", { name: /Contribution/ });
}

function fundButton(container: HTMLElement): HTMLElement {
  return within(container).getByRole("button", { name: /^Fund/ });
}

function sentCalls(fake: FakeWriteController): WriteCall[] {
  return fake.executions.flatMap((execution) =>
    execution.builds.map((build) => {
      if (!build.ok) throw new Error(`A build was refused: ${build.refusal}.`);
      return build.call;
    }),
  );
}

async function sentCallsAfter(executions = 1): Promise<WriteCall[]> {
  await waitFor(() => {
    expect(writes.fake?.executions).toHaveLength(executions);
  });
  if (writes.fake === null) throw new Error("The fake write hooks are not installed.");
  return sentCalls(writes.fake);
}

/** Renders the section over successive reads of its panel; "Next read" moves to the next one, as a refresh would. */
async function renderReads(reads: readonly AppealPanel[], connected?: TestWallet, deps?: CoreDeps) {
  const wallet = connected ?? (await createConnectedTestWallet());
  function Changing() {
    const [read, setRead] = useState(0);
    return (
      <>
        <button
          type="button"
          onClick={() => {
            setRead((current) => current + 1);
          }}
        >
          Next read
        </button>
        <AppealSection dispute={caseDispute(reads[read] ?? crowdfunding())} chain={testChain(1)} />
      </>
    );
  }
  return renderWithProviders(<Changing />, { path: "/1", wallet, deps });
}

async function nextRead(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole("button", { name: "Next read" }));
}

function freeInputCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund a new answer" });
}

/** Types a date (MMDDYYYY) into the free-input card's date field, from its month segment. */
async function typeDateAnswer(user: ReturnType<typeof userEvent.setup>, date: string): Promise<void> {
  const [month] = within(freeInputCard()).getAllByRole("spinbutton", { name: /month/i });
  if (month === undefined) throw new Error("The date field has no month segment.");
  await user.click(month);
  await user.keyboard(date);
}

/** Runs the rest of the test in `zone`, for the browser's dates and the date field's calendar alike. */
function inBrowserZone(zone: string): void {
  vi.stubEnv("TZ", zone);
  setLocalTimeZone(zone);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    resetLocalTimeZone();
  });
}

function costCheckRegion(panel: HTMLElement): HTMLElement {
  const region = panel.querySelector<HTMLElement>('[aria-live="polite"][aria-atomic="true"]');
  if (region === null) throw new Error("The escrow panel has no status region for the cost check.");
  return region;
}

function liveRegions(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[aria-live="polite"][aria-atomic="true"]')];
}

function composerCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund another combination" });
}

beforeEach(() => {
  writes.fake = null;
});

describe("AppealSection: section states", () => {
  it("shows a placeholder while the panel loads, without a panel body", async () => {
    const panel = await renderSection(caseDispute(sectionLoading));
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(within(panel).queryByRole("heading")).toBeNull();
    expect(within(panel).queryByRole("button")).toBeNull();
    expect(within(panel).queryByRole("list")).toBeNull();
  });

  it("an unavailable panel says why, with a retry", async () => {
    await renderSection(caseDispute(sectionUnavailable("not-found", "This dispute has no meta-evidence, so its answers are unknown.")));
    expect(screen.getByText("Appeal unavailable")).toBeInTheDocument();
    expect(screen.getByText("This dispute has no meta-evidence, so its answers are unknown.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry Appeal" })).toBeInTheDocument();
  });
});

describe("AppealSection: panel kinds", () => {
  /** Each kind with the texts only its body shows, and whether it offers any button. */
  const kinds: readonly (readonly [AppealPanel["kind"], AppealPanel, readonly string[], boolean])[] = [
    ["handled-by-arbitrable", { kind: "handled-by-arbitrable" }, [HANDLED_BY_ARBITRABLE_TITLE, HANDLED_BY_ARBITRABLE_BODY], false],
    ["not-appealable", { kind: "not-appealable" }, [NOT_APPEALABLE_TITLE, NOT_APPEALABLE_BODY], false],
    ["funding-unsupported", { kind: "funding-unsupported" }, [FUNDING_UNSUPPORTED_TITLE, FUNDING_UNSUPPORTED_BODY], false],
    ["escrow-appeal", { kind: "escrow-appeal", appealCost: ETH, deadline: APPEAL_END }, [ESCROW_EXPLANATION], true],
    ["escrow-ended", { kind: "escrow-ended" }, [ESCROW_ENDED], false],
    ["crowdfunding", crowdfunding(), [CROWDFUNDING_EXPLANATION, rewardsBody("answer")], true],
    ["fees-unavailable", { kind: "fees-unavailable", error: { code: "unsupported", message: "The appeal multipliers could not be read." } }, [FEES_UNAVAILABLE_TITLE], false],
    ["withdraw", { kind: "withdraw", state: { status: "nothing" }, noun: "answer" }, [withdrawNothing("answer", false)], false],
    ["withdraw-unsupported", { kind: "withdraw-unsupported" }, ["Withdrawals unavailable here", WITHDRAW_UNSUPPORTED], false],
  ];

  it.each(kinds)("the %s panel shows its own body and no other kind's", async (_kind, appealPanel, shown, hasButton) => {
    const panel = await renderSection(caseDispute(appealPanel));
    for (const text of shown) expect(panel).toHaveTextContent(text);
    for (const [, , others] of kinds) {
      if (others !== shown) for (const other of others) expect(panel).not.toHaveTextContent(other);
    }
    expect(within(panel).queryAllByRole("button").length > 0).toBe(hasButton);
    if (!hasButton) expect(panel).not.toHaveTextContent(/\d ETH/);
  });

  it("the hidden panel renders nothing to read", async () => {
    const panel = await renderSection(caseDispute({ kind: "hidden" }));
    expect(panel.textContent).toBe("");
    expect(within(panel).queryByRole("button")).toBeNull();
  });

  it.each([
    ["rpc-error", "offer a retry, since a new read can change them", true],
    ["reverted", "offer a retry, since a new read can change them", true],
    ["not-found", "offer a retry, since a new read can change them", true],
    ["unsupported", "offer no retry, since a new read cannot change them", false],
    ["invalid-data", "offer no retry, since a new read cannot change them", false],
    ["no-rpc", "offer no retry, since a new read cannot change them", false],
  ] as const)("fees that failed with %s %s", async (code, _offer, retryable) => {
    await renderSection(caseDispute({ kind: "fees-unavailable", error: { code, message: "The read failed." } }));
    expect(screen.queryByRole("button", { name: "Retry the appeal fees" }) !== null).toBe(retryable);
  });

  it("a failed current-ruling read names no winner and prices no card, and says why the fees could not be calculated", async () => {
    const failed = { code: "rpc-error", message: "Could not read the current ruling: the RPC did not answer." } as const;
    const panel = await renderSection(caseDispute(crowdfunding({ currentRulingRead: { ok: false, error: failed } })));
    expect(panel).toHaveTextContent(FEES_UNAVAILABLE_TITLE);
    expect(panel).toHaveTextContent(failed.message);
    expect(panel).not.toHaveTextContent("Current ruling");
    expect(panel).not.toHaveTextContent(/\d ETH/);
    expect(cardElements()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Fund/ })).toBeNull();
  });

  it("actions name the write context's failure when it could not be read", async () => {
    const panel = await renderSection(caseDispute(crowdfunding(), { write: sectionUnavailable("rpc-error", "The dispute details could not be read.") }));
    expect(panel).toHaveTextContent("The dispute details could not be read.");
    expect(fundButton(card("Yes"))).toBeDisabled();
  });
});

describe("AppealSection: funding times", () => {
  const AT_END = { ...MULTIPLIERS, loserAppealPeriodMultiplier: 10_000n };
  it.each([
    ["before either deadline", APPEAL_START, {}, `Funding for the current ruling (“Yes”) closes ${utc(APPEAL_END)}. Funding for every other answer closes ${utc(LOSER_DEADLINE)}.`],
    [
      "once the other answers' deadline passed",
      LOSER_DEADLINE,
      {},
      `Funding for the current ruling (“Yes”) closes ${utc(APPEAL_END)}. Funding for every other answer closed ${utc(LOSER_DEADLINE)}.`,
    ],
    [
      "once both deadlines passed",
      APPEAL_END,
      {},
      `Funding for the current ruling (“Yes”) closed ${utc(APPEAL_END)}. Funding for every other answer closed ${utc(LOSER_DEADLINE)}.`,
    ],
    [
      "in a tie where ruling 0 is the current ruling",
      APPEAL_START,
      { currentRuling: 0n },
      `Funding for the current ruling (“${REFUSE}”) closes ${utc(APPEAL_END)}. Funding for every other answer closes ${utc(LOSER_DEADLINE)}.`,
    ],
    [
      "for a current ruling that is not one of the options",
      APPEAL_START,
      { currentRuling: 3n },
      `Funding for the current ruling closes ${utc(APPEAL_END)}. Funding for every other answer closes ${utc(LOSER_DEADLINE)}.`,
    ],
    ["when the other answers' deadline is the appeal period's end", APPEAL_START, { multipliers: AT_END }, `Funding for every answer closes ${utc(APPEAL_END)}.`],
    [
      "in a governor tie, where every list shares one deposit",
      APPEAL_START,
      { family: GOVERNOR, currentRuling: 0n, multipliers: { ...MULTIPLIERS, sharedMultiplier: 10_000n } },
      `Funding for every list closes ${utc(APPEAL_END)}.`,
    ],
    [
      "in a tie where ruling 0 cannot be funded",
      APPEAL_END,
      { family: UNSLASHED, override: UNSLASHED_OVERRIDE, currentRuling: 0n },
      `Funding for every answer closed ${utc(APPEAL_END)}.`,
    ],
  ] as const)("one line above the cards says when funding closes %s", async (_case, now, options: PanelOptions, line) => {
    freezeClockAtAppealStart(now);
    await renderSection(caseDispute(crowdfunding(options), { family: options.family }));
    const shown = screen.getByText(line);
    expect(shown.tagName).toBe("P");
    expect(screen.getByRole("list", { name: "Rulings to fund" })).not.toContainElement(shown);
  });

  it("an open card counts down and says when its funding closes", async () => {
    freezeClockAtAppealStart();
    await renderSection(caseDispute(crowdfunding()));
    expect(card("No")).toHaveTextContent(`Time left to fund${LOSER_TIME_LEFT}Funding closes ${utc(LOSER_DEADLINE)}`);
    expect(within(card("No")).getByText(utc(LOSER_DEADLINE))).toHaveAttribute("datetime", new Date(LOSER_DEADLINE * 1000).toISOString());
  });

  it("a card past its deadline shows funding closed and when, and disables its contribution and Fund", async () => {
    freezeClockAtAppealStart(LOSER_DEADLINE);
    await renderSection(caseDispute(crowdfunding()));
    expect(card("No")).toHaveTextContent(`FundingClosedClosed at ${utc(LOSER_DEADLINE)}`);
    expect(card("No")).not.toHaveTextContent("Time left to fund");
    expect(contributionField(card("No"))).toBeDisabled();
    expect(fundButton(card("No"))).toBeDisabled();
    expect(contributionField(card("No"))).toHaveAccessibleDescription(`Closed at ${utc(LOSER_DEADLINE)}`);
    expect(fundButton(card("No"))).toHaveAccessibleDescription(`Closed at ${utc(LOSER_DEADLINE)}`);
    expect(fundButton(card("Yes"))).not.toHaveAttribute("aria-describedby");
    expect(card("Yes")).toHaveTextContent("Time left to fund");
    expect(fundButton(card("Yes"))).toBeEnabled();
  });

  it("a ruling the contract reports fully funded shows it, whatever today's total, and disables Fund", async () => {
    await renderSection(caseDispute(crowdfunding({ contributions: [{ ruling: 2n, amount: ETH }], fundedRulings: [2n] })));
    expect(card("No")).toHaveTextContent("FundingFully funded");
    expect(card("No")).toHaveTextContent("Remaining 0 ETH of 3 ETH");
    expect(card("No")).not.toHaveTextContent(/Time left to fund|Funding closes/);
    expect(contributionField(card("No"))).toBeDisabled();
    expect(fundButton(card("No"))).toBeDisabled();
    expect(fundButton(card("No"))).toHaveAccessibleDescription("Fully funded");
  });

  it("a press after the card's deadline sends nothing and says funding closed", async () => {
    freezeClockAtAppealStart(LOSER_DEADLINE - 1);
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding()));
    expect(fundButton(card("No"))).toBeEnabled();
    vi.setSystemTime(LOSER_DEADLINE * 1000);
    await user.click(fundButton(card("No")));
    expect(await within(toastRegion()).findByRole("alert")).toHaveTextContent("Funding for this ruling has closed, so nothing was sent.");
    expect(within(card("No")).queryByRole("alert")).toBeNull();
    expect(vi.mocked(writeContract)).not.toHaveBeenCalled();
  });
});

describe("AppealSection: times in the arbitrable application's notice", () => {
  /** Gnosis 1052, Proof of Humanity v2, whose current ruling is 2. */
  const LOSER = 1_793_431_805;
  const END = 1_793_529_005;
  const TERMS: FundingTerms = { noun: "answer", tie: null, appealPeriodEnd: END, loserDeadline: LOSER };
  const VIEW_ONLY = testFamily({
    family: "view-only",
    writeFamily: "view-only",
    capabilities: { localId: "none", evidence: { kind: "none" }, appeal: { kind: "none" }, withdraw: { kind: "none" } },
  });

  function decided(ruling: bigint, rulingText: string): SectionData<Decision> {
    return sectionReady({ kind: "jury-decision", court: { ruling, rulingText }, note: "appealable-in-arbitrable", noun: "answer" });
  }

  function noticeBody(): HTMLElement {
    const body = screen.getByText(HANDLED_BY_ARBITRABLE_BODY, { exact: false });
    expect(body.tagName).toBe("SMALL");
    return body;
  }

  it.each<[string, number, FundingTerms, SectionData<Decision>, string]>([
    ["before either time", LOSER - 1, TERMS, decided(2n, "No"), `Funding for the current ruling (“No”) closes ${utc(END)}. Funding for every other answer closes ${utc(LOSER)}.`],
    [
      "once the other answers' time passed",
      LOSER,
      TERMS,
      decided(2n, "No"),
      `Funding for the current ruling (“No”) closes ${utc(END)}. Funding for every other answer closed ${utc(LOSER)}.`,
    ],
    [
      "a second before the appeal period ends",
      END - 1,
      TERMS,
      decided(2n, "No"),
      `Funding for the current ruling (“No”) closes ${utc(END)}. Funding for every other answer closed ${utc(LOSER)}.`,
    ],
    [
      "once the appeal period ended",
      END,
      TERMS,
      decided(2n, "No"),
      `Funding for the current ruling (“No”) closed ${utc(END)}. Funding for every other answer closed ${utc(LOSER)}.`,
    ],
    ["after ruling 0, for every answer until the end", END - 1, { ...TERMS, tie: "shared-full-period" }, decided(0n, REFUSE), `Funding for every answer closes ${utc(END)}.`],
    ["after ruling 0, once the appeal period ended", END, { ...TERMS, tie: "shared-full-period" }, decided(0n, REFUSE), `Funding for every answer closed ${utc(END)}.`],
    [
      "without quotes when the ruling reads as nothing",
      LOSER - 1,
      TERMS,
      decided(1n, ""),
      `Funding for the current ruling closes ${utc(END)}. Funding for every other answer closes ${utc(LOSER)}.`,
    ],
    [
      "without quotes when the ruling's title is only spaces",
      LOSER - 1,
      TERMS,
      decided(1n, "  "),
      `Funding for the current ruling closes ${utc(END)}. Funding for every other answer closes ${utc(LOSER)}.`,
    ],
    [
      "without the ruling's title when the decision could not be read",
      LOSER - 1,
      TERMS,
      sectionUnavailable("rpc-error", "The decision could not be read."),
      `Funding for the current ruling closes ${utc(END)}. Funding for every other answer closes ${utc(LOSER)}.`,
    ],
  ])("a product the Dispute Resolver recognised says in the notice when funding closes %s", async (_case, now, terms, decision, line) => {
    freezeClockAtAppealStart(now);
    const panel = await renderSection(caseDispute({ kind: "handled-by-arbitrable", terms }, { family: VIEW_ONLY, decision }), { connected: false });
    expect(noticeBody().textContent).toBe(`${HANDLED_BY_ARBITRABLE_BODY}\n\n${line}`);
    expect(within(panel).queryAllByRole("button")).toHaveLength(0);
  });

  it("an arbitrable the Dispute Resolver did not recognise keeps the notice without times", async () => {
    await renderSection(caseDispute({ kind: "handled-by-arbitrable" }, { family: VIEW_ONLY, decision: decided(2n, "No") }), { connected: false });
    expect(noticeBody().textContent).toBe(HANDLED_BY_ARBITRABLE_BODY);
  });

  it("holds a recognised product's notice until the decision names the current ruling, so the line never changes after it shows", async () => {
    const panel = await renderSection(caseDispute({ kind: "handled-by-arbitrable", terms: TERMS }, { family: VIEW_ONLY }), { connected: false });
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(panel).not.toHaveTextContent(HANDLED_BY_ARBITRABLE_TITLE);
  });
});

describe("AppealSection: crowdfunding cards", () => {
  it("each card shows its title, funded percent, remaining amount and the countdown to its deadline, in ruling order, and the current ruling's card is tagged as the current ruling", async () => {
    freezeClockAtAppealStart();
    await renderSection(caseDispute(crowdfunding({ contributions: [{ ruling: 1n, amount: ETH / 2n }] })));
    expect(cardTitles()).toEqual([REFUSE, "Yes", "No"]);
    expect(card("Yes")).toHaveTextContent("Current ruling");
    expect(card("No")).not.toHaveTextContent("Current ruling");
    expect(within(card("Yes")).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(card("Yes")).toHaveTextContent("25.00% Funded");
    expect(card("Yes")).toHaveTextContent("Remaining 1.5 ETH of 2 ETH");
    expect(contributionField(card("Yes"))).toHaveValue(formatEther(WINNER_TOTAL - ETH / 2n));
    expect(within(card("Yes")).getByText(WINNER_TIME_LEFT)).toBeInTheDocument();
    expect(card("No")).toHaveTextContent("Remaining 3 ETH of 3 ETH");
    expect(contributionField(card("No"))).toHaveValue(formatEther(LOSER_TOTAL));
    expect(within(card("No")).getByText(LOSER_TIME_LEFT)).toBeInTheDocument();
    expect(screen.queryByRole("listitem", { name: "Fund another combination" })).toBeNull();
  });

  it("the current ruling tag sits on the card's top edge, after the title in reading order", async () => {
    await renderSection(caseDispute(crowdfunding()));
    const winner = card("Yes");
    const title = within(winner).getByRole("heading", { level: 4 });
    const tag = within(winner).getByText("Current ruling");
    expect(title.compareDocumentPosition(tag) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(winner).toHaveAccessibleName("Yes");
    expect(tag).toHaveClass("absolute", "top-0", "left-4", "-translate-y-1/2");
    expect(tag.closest(".relative")).toBe(winner.firstElementChild);
    expect([...(title.parentElement?.children ?? [])]).toEqual([title, tag]);
    for (const funded of cardElements()) expect(funded.firstElementChild).toHaveClass("pt-6");
    expect(screen.getByRole("list", { name: "Rulings to fund" })).toHaveClass("gap-y-6", "pt-2");
  });

  it("the free-input card takes a row of its own", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
    const entered = freeInputCard();
    expect(entered).toHaveClass("md:col-span-2", "lg:col-span-3");
    expect(entered).not.toHaveClass("row-span-2");
    const [head, funding] = entered.firstElementChild?.children ?? [];
    expect(head).toContainElement(within(entered).getByRole("textbox", { name: /Answer/ }));
    expect(funding).toContainElement(fundButton(entered));
    expect(funding).toHaveClass("lg:border-l", "lg:pl-8");
    for (const fixed of cardElements()) expect(fixed).toHaveClass("row-span-2");
  });

  it("a title past the dispute's number of choices gets no card", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "single-select", titles: ["Yes", "No", "Maybe"] }, numberOfChoices: 2n })));
    expect(cardTitles()).toEqual([REFUSE, "Yes", "No"]);
    expect(screen.queryByRole("listitem", { name: "Maybe" })).toBeNull();
  });

  it("a typed answer past the dispute's number of choices gets a field error, no line says it is funded as a new answer, and Fund stays disabled", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, numberOfChoices: 5n, currentRuling: 3n })));
    const [region] = liveRegions(freeInputCard());
    const field = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });

    await user.type(field, "5");
    expect(freeInputCard()).toHaveTextContent(ANSWER_NOT_ACCEPTED);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(liveRegions(freeInputCard())).toEqual([region]);
    expect(region?.textContent).toBe("");
    expect(freeInputCard()).not.toHaveTextContent(newAnswerLine("answer"));
    expect(fundButton(freeInputCard())).toBeDisabled();

    await user.clear(field);
    await user.type(field, "4");
    expect(freeInputCard()).not.toHaveTextContent(ANSWER_NOT_ACCEPTED);
    expect(region).toHaveTextContent(newAnswerLine("answer"));
    await user.click(fundButton(freeInputCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 5n] }]);
  });

  it("a ticked combination past the dispute's number of choices gets an error that describes the options, no line says it is funded as a new combination, and Fund stays disabled", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, numberOfChoices: 8n, currentRuling: 3n })));
    const [region] = liveRegions(composerCard());

    await user.click(within(composerCard()).getByRole("checkbox", { name: "D" }));
    expect(within(composerCard()).getByText(/^Answer to fund:/)).toHaveTextContent(/^Answer to fund: D$/);
    expect(composerCard()).toHaveTextContent(COMBINATION_NOT_ACCEPTED);
    expect(within(composerCard()).getByRole("group", { name: /^Tick the options/ })).toHaveAccessibleDescription(COMBINATION_NOT_ACCEPTED);
    expect(liveRegions(composerCard())).toEqual([region]);
    expect(region?.textContent).toBe("");
    expect(composerCard()).not.toHaveTextContent(newAnswerLine("combination"));
    expect(fundButton(composerCard())).toBeDisabled();

    await user.click(within(composerCard()).getByRole("checkbox", { name: "D" }));
    await user.click(within(composerCard()).getByRole("checkbox", { name: "C" }));
    expect(composerCard()).not.toHaveTextContent(COMBINATION_NOT_ACCEPTED);
    expect(within(composerCard()).getByRole("group", { name: /^Tick the options/ })).not.toHaveAttribute("aria-describedby");
    expect(region).toHaveTextContent(newAnswerLine("combination"));
    await user.click(fundButton(composerCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 5n] }]);
  });

  it("the free-input card announces a new answer before any is typed; typing an answer that has its own card announces that card and its amounts, and Fund names it; clearing the answer announces a new answer again", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 6n, amount: ETH }] })));
    const [region] = liveRegions(freeInputCard());
    expect(region).toHaveTextContent(newAnswerLine("answer"));
    expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
    expect(within(freeInputCard()).getByRole("button", { name: "Fund the new answer" })).toBeInTheDocument();
    expect(within(freeInputCard()).getByRole("textbox", { name: "Contribution (ETH) for the new answer" })).toBeInTheDocument();
    const field = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
    await user.type(field, "5");
    expect(liveRegions(freeInputCard())).toEqual([region]);
    expect(region).toHaveTextContent(`${matchedCardLine("5")} 2 ETH remaining of 3 ETH.`);
    expect(region).not.toHaveTextContent(newAnswerLine("answer"));
    expect(within(freeInputCard()).getByRole("button", { name: "Fund 5" })).toBeInTheDocument();
    expect(within(freeInputCard()).getByRole("textbox", { name: "Contribution (ETH) for 5" })).toBeInTheDocument();

    await user.clear(field);
    expect(liveRegions(freeInputCard())).toEqual([region]);
    expect(region).toHaveTextContent(newAnswerLine("answer"));
    expect(region).not.toHaveTextContent("has its own card");
    expect(within(freeInputCard()).getByRole("button", { name: "Fund the new answer" })).toBeInTheDocument();
  });

  it("an answer that equals a contributed value funds that value's remaining amount until its loser deadline", async () => {
    freezeClockAtAppealStart();
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 6n, amount: ETH }] })));
    await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "5");
    const entered = freeInputCard();
    expect(entered).toHaveTextContent("This answer has its own card, “5”: its funding is shown here.");
    expect(entered).toHaveTextContent("Remaining 2 ETH of 3 ETH");
    expect(within(entered).getByText(LOSER_TIME_LEFT)).toBeInTheDocument();
    await user.click(fundButton(entered));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 6n], value: 2n * ETH }]);
  });

  it("a fully funded uint current ruling shows 0 and disables its contribution and Fund, on its card and on the free input when its answer is typed", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: WINNER_TOTAL }] })));
    expect(card("2")).toHaveTextContent("Remaining 0 ETH of 2 ETH");
    expect(contributionField(card("2"))).toHaveValue("0");
    expect(contributionField(card("2"))).toBeDisabled();
    expect(fundButton(card("2"))).toBeDisabled();

    await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "2");
    expect(freeInputCard()).toHaveTextContent("Remaining 0 ETH of 2 ETH");
    expect(contributionField(freeInputCard())).toHaveValue("0");
    expect(contributionField(freeInputCard())).toBeDisabled();
    expect(fundButton(freeInputCard())).toBeDisabled();
  });

  it("the contribution follows the remaining amount until the user edits it", async () => {
    const user = userEvent.setup();
    await renderReads([crowdfunding(), crowdfunding({ contributions: [{ ruling: 2n, amount: ETH }] }), crowdfunding({ contributions: [{ ruling: 2n, amount: 2n * ETH }] })]);
    expect(contributionField(card("No"))).toHaveValue("3");

    await nextRead(user);
    expect(contributionField(card("No"))).toHaveValue("2");

    await user.clear(contributionField(card("No")));
    await user.type(contributionField(card("No")), "0.7");
    await nextRead(user);
    expect(contributionField(card("No"))).toHaveValue("0.7");
  });

  it.each([
    ["kept below what the card needs", ETH, "Remaining 2 ETH of 3 ETH", "0.7", (7n * ETH) / 10n],
    ["lowered to what the card needs", LOSER_TOTAL - ETH / 5n, "Remaining 0.2 ETH of 3 ETH", "0.2", ETH / 5n],
  ] as const)(
    "a card fully funded after the user edited its contribution shows 0 and is disabled, and a later read that reopens it brings the typed amount back, %s",
    async (_case, contributed, remaining, shown, sent) => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderReads([
        crowdfunding(),
        crowdfunding({ contributions: [{ ruling: 2n, amount: LOSER_TOTAL }] }),
        crowdfunding({ contributions: [{ ruling: 2n, amount: contributed }] }),
      ]);
      await user.clear(contributionField(card("No")));
      await user.type(contributionField(card("No")), "0.7");

      await nextRead(user);
      expect(card("No")).toHaveTextContent("Remaining 0 ETH of 3 ETH");
      expect(contributionField(card("No"))).toHaveValue("0");
      expect(contributionField(card("No"))).toBeDisabled();
      expect(fundButton(card("No"))).toBeDisabled();

      await nextRead(user);
      expect(card("No")).toHaveTextContent(remaining);
      expect(contributionField(card("No"))).toHaveValue(shown);
      expect(contributionField(card("No"))).toBeEnabled();
      await user.click(fundButton(card("No")));
      expect(await sentCallsAfter()).toMatchObject([{ kind: "fund-appeal", args: [7n, 2n], value: sent }]);
    },
  );

  it("a contribution typed for one answer, below what another new answer needs, is kept when the free input's answer changes to it", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
    const answer = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
    await user.type(answer, "7");
    await user.clear(contributionField(freeInputCard()));
    await user.type(contributionField(freeInputCard()), "0.3");

    await user.clear(answer);
    await user.type(answer, "8");
    expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
    expect(contributionField(freeInputCard())).toHaveValue("0.3");
    await user.click(fundButton(freeInputCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 9n], value: (3n * ETH) / 10n }]);
  });

  it("a contribution typed for one answer, below what an answer with its own card needs, is kept when the free input's answer changes to it, whose funding the card then shows", async () => {
    freezeClockAtAppealStart();
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: ETH / 2n }] })));
    const answer = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
    await user.type(answer, "7");
    await user.clear(contributionField(freeInputCard()));
    await user.type(contributionField(freeInputCard()), "0.3");

    await user.clear(answer);
    await user.type(answer, "2");
    expect(freeInputCard()).toHaveTextContent("Remaining 1.5 ETH of 2 ETH");
    expect(within(freeInputCard()).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(within(freeInputCard()).getByText(WINNER_TIME_LEFT)).toBeInTheDocument();
    expect(contributionField(freeInputCard())).toHaveValue("0.3");
    expect(fundButton(freeInputCard())).toBeEnabled();
    await user.click(fundButton(freeInputCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: (3n * ETH) / 10n }]);
  });

  it("while the free input's answer is a fully funded card the field shows what remains, and the typed contribution comes back on the next answer", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(
      caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: WINNER_TOTAL }], fundedRulings: [3n] })),
    );
    const answer = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
    await user.type(answer, "7");
    await user.clear(contributionField(freeInputCard()));
    await user.type(contributionField(freeInputCard()), "0.3");

    await user.clear(answer);
    await user.type(answer, "2");
    expect(contributionField(freeInputCard())).toHaveValue("0");
    expect(contributionField(freeInputCard())).toBeDisabled();
    expect(contributionField(freeInputCard())).not.toHaveAttribute("aria-invalid", "true");
    expect(freeInputCard()).not.toHaveTextContent("Enter an amount greater than 0.");

    await user.clear(answer);
    await user.type(answer, "8");
    expect(contributionField(freeInputCard())).toHaveValue("0.3");
    expect(contributionField(freeInputCard())).toBeEnabled();
    await user.click(fundButton(freeInputCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 9n], value: (3n * ETH) / 10n }]);
  });

  it("a contribution typed in the composer, below what the ticked combinations need, is kept when its ticks change, to a new combination or to one with its own card", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(
      caseDispute(
        crowdfunding({ rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: ETH / 2n }] }),
      ),
    );
    await user.clear(contributionField(composerCard()));
    await user.type(contributionField(composerCard()), "0.3");

    await user.click(within(composerCard()).getByRole("checkbox", { name: "A" }));
    expect(composerCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
    expect(contributionField(composerCard())).toHaveValue("0.3");

    await user.click(within(composerCard()).getByRole("checkbox", { name: "A" }));
    await user.click(within(composerCard()).getByRole("checkbox", { name: "B" }));
    expect(composerCard()).toHaveTextContent("Remaining 1.5 ETH of 2 ETH");
    expect(contributionField(composerCard())).toHaveValue("0.3");
    expect(fundButton(composerCard())).toBeEnabled();
    await user.click(fundButton(composerCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: (3n * ETH) / 10n }]);
  });

  describe("when the answer under the field changes", () => {
    /** Answer "2", the current ruling, still needs 0.2 ETH of its 2 ETH; a new answer needs 3 ETH. */
    const NEARLY_FUNDED = { rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: WINNER_TOTAL - ETH / 5n }] } as const;
    /** Combination "B", the current ruling, still needs 0.2 ETH of its 2 ETH; a new combination needs 3 ETH. */
    const NEARLY_FUNDED_COMBINATION = {
      rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] },
      currentRuling: 3n,
      contributions: [{ ruling: 3n, amount: WINNER_TOTAL - ETH / 5n }],
    } as const;

    /** Answer "2", the current ruling, is fully funded; answer "25" still needs 0.2 ETH of its 3 ETH. */
    const FUNDED_ON_THE_WAY = {
      rulingOptions: { type: "uint", precision: 0 },
      currentRuling: 3n,
      contributions: [
        { ruling: 3n, amount: WINNER_TOTAL },
        { ruling: 26n, amount: LOSER_TOTAL - ETH / 5n },
      ],
      fundedRulings: [3n],
    } as const;

    async function typeAnswer(user: ReturnType<typeof userEvent.setup>, answer: string): Promise<void> {
      const field = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
      await user.clear(field);
      await user.type(field, answer);
    }

    async function typeContribution(user: ReturnType<typeof userEvent.setup>, container: HTMLElement, amount: string): Promise<void> {
      await user.clear(contributionField(container));
      await user.type(contributionField(container), amount);
    }

    it("a typed amount above what the new answer still needs is lowered to it, Fund sends the lowered amount, and a later answer that needs more does not raise it", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), "0.5");

      await typeAnswer(user, "2");
      expect(freeInputCard()).toHaveTextContent("Remaining 0.2 ETH of 2 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");

      await typeAnswer(user, "8");
      expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");

      await typeAnswer(user, "2");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 5n }]);
    });

    it("a typed amount at or below what the new answer still needs stays as typed and is sent", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), "0.1");

      await typeAnswer(user, "2");
      expect(contributionField(freeInputCard())).toHaveValue("0.1");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 10n }]);
    });

    it("each keystroke that changes the answer counts, so an answer typed through one that needs less keeps the lowered amount", async () => {
      const user = userEvent.setup();
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), "1");

      await typeAnswer(user, "27");
      expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");
    });

    it.each(["1,000", "abc"])("typed text that cannot be read as an amount stays as typed: %s", async (typed) => {
      const user = userEvent.setup();
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), typed);

      await typeAnswer(user, "2");
      expect(contributionField(freeInputCard())).toHaveValue(typed);
      expect(fundButton(freeInputCard())).toBeDisabled();
    });

    it("an untouched contribution follows what each answer still needs", async () => {
      const user = userEvent.setup();
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED)));
      await typeAnswer(user, "7");
      expect(contributionField(freeInputCard())).toHaveValue("3");

      await typeAnswer(user, "2");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");

      await typeAnswer(user, "8");
      expect(contributionField(freeInputCard())).toHaveValue("3");
    });

    it("a contribution typed in the composer is lowered when the ticks change to a combination that needs less, and an amount below it stays", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding(NEARLY_FUNDED_COMBINATION)));
      const b = within(composerCard()).getByRole("checkbox", { name: "B" });
      await typeContribution(user, composerCard(), "0.5");

      await user.click(b);
      expect(composerCard()).toHaveTextContent("Remaining 0.2 ETH of 2 ETH");
      expect(contributionField(composerCard())).toHaveValue("0.2");
      await user.click(fundButton(composerCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 5n }]);

      await user.click(b);
      await typeContribution(user, composerCard(), "0.1");
      await user.click(b);
      expect(contributionField(composerCard())).toHaveValue("0.1");
    });

    it("an answer typed through a fully funded one keeps a typed amount below what it needs, and Fund sends it", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding(FUNDED_ON_THE_WAY)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), "0.1");

      await typeAnswer(user, "2");
      expect(freeInputCard()).toHaveTextContent("Remaining 0 ETH of 2 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0");
      expect(contributionField(freeInputCard())).toBeDisabled();
      expect(contributionField(freeInputCard())).not.toHaveAttribute("aria-invalid", "true");
      expect(freeInputCard()).not.toHaveTextContent("Enter an amount greater than 0.");

      await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "4");
      expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.1");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 25n], value: ETH / 10n }]);
    });

    it.each(["1,000", "abc"])(
      "typed text that cannot be read as an amount is dropped once the answer passes through a fully funded one, so the next answer's field follows what it needs: %s",
      async (typed) => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding(FUNDED_ON_THE_WAY)));
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), typed);

        await typeAnswer(user, "2");
        expect(contributionField(freeInputCard())).toHaveValue("0");

        await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "4");
        expect(contributionField(freeInputCard())).toHaveValue("3");
        expect(contributionField(freeInputCard())).not.toHaveAttribute("aria-invalid", "true");
        expect(fundButton(freeInputCard())).toBeEnabled();
      },
    );

    it("an answer typed through a fully funded one lowers a typed amount above what it needs", async () => {
      const user = userEvent.setup();
      await renderSection(caseDispute(crowdfunding(FUNDED_ON_THE_WAY)));
      await typeAnswer(user, "7");
      await typeContribution(user, freeInputCard(), "1");

      await typeAnswer(user, "25");
      expect(freeInputCard()).toHaveTextContent("Remaining 0.2 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");

      await typeAnswer(user, "8");
      expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");
    });

    it("a typed amount is kept while the answer passes through one whose funding has closed, whose field shows what it would need, and comes back on the next answer", async () => {
      freezeClockAtAppealStart(LOSER_DEADLINE);
      const user = userEvent.setup();
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
      await typeAnswer(user, "2");
      await typeContribution(user, freeInputCard(), "0.5");

      await typeAnswer(user, "7");
      expect(contributionField(freeInputCard())).toHaveValue("3");
      expect(contributionField(freeInputCard())).toBeDisabled();
      expect(contributionField(freeInputCard())).not.toHaveAttribute("aria-invalid", "true");

      await typeAnswer(user, "2");
      expect(contributionField(freeInputCard())).toHaveValue("0.5");
      expect(contributionField(freeInputCard())).toBeEnabled();
    });

    it("an answer typed through one whose funding has closed keeps a typed amount, and Fund sends it", async () => {
      freezeClockAtAppealStart(LOSER_DEADLINE);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
      const answer = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
      await user.type(answer, "2");
      await typeContribution(user, freeInputCard(), "0.1");

      await user.type(answer, "7");
      expect(contributionField(freeInputCard())).toBeDisabled();
      await user.type(answer, "{Backspace}");
      expect(contributionField(freeInputCard())).toHaveValue("0.1");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 10n }]);
    });

    it("an answer cleared and typed again after the loser deadline, when an empty answer can no longer be funded, keeps a typed amount, and Fund sends it", async () => {
      freezeClockAtAppealStart(LOSER_DEADLINE);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
      const answer = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
      await user.type(answer, "2");
      await typeContribution(user, freeInputCard(), "0.1");

      await user.clear(answer);
      expect(contributionField(freeInputCard())).toBeDisabled();
      await user.type(answer, "2");
      expect(contributionField(freeInputCard())).toHaveValue("0.1");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 10n }]);
    });

    it("a typed amount kept through an answer whose funding has closed is lowered to what the next answer still needs, and a later read that asks for more does not raise it", async () => {
      freezeClockAtAppealStart(LOSER_DEADLINE);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      /** The second read costs the current ruling at 3 ETH instead of 2, so answer "2" then needs 1.2 ETH. */
      await renderReads([crowdfunding(NEARLY_FUNDED), crowdfunding({ ...NEARLY_FUNDED, multipliers: { ...MULTIPLIERS, winnerStakeMultiplier: 20_000n } })]);
      await typeAnswer(user, "2");
      await typeContribution(user, freeInputCard(), "0.5");

      await typeAnswer(user, "7");
      expect(contributionField(freeInputCard())).toBeDisabled();
      await typeAnswer(user, "2");
      expect(freeInputCard()).toHaveTextContent("Remaining 0.2 ETH of 2 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");

      await nextRead(user);
      expect(freeInputCard()).toHaveTextContent("Remaining 1.2 ETH of 3 ETH");
      expect(contributionField(freeInputCard())).toHaveValue("0.2");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 5n }]);
    });

    it("a contribution typed in the composer is kept when the ticks pass through a combination whose funding has closed, and Fund sends it", async () => {
      freezeClockAtAppealStart(LOSER_DEADLINE);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, currentRuling: 3n })));
      const a = within(composerCard()).getByRole("checkbox", { name: "A" });
      await user.click(within(composerCard()).getByRole("checkbox", { name: "B" }));
      await typeContribution(user, composerCard(), "0.1");

      await user.click(a);
      expect(contributionField(composerCard())).toBeDisabled();
      await user.click(a);
      expect(contributionField(composerCard())).toHaveValue("0.1");
      await user.click(fundButton(composerCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 10n }]);
    });

    it("an untouched composer contribution follows the ticked combination, and a typed one is kept while the ticks are on a fully funded combination, whose field shows what remains", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(
        caseDispute(
          crowdfunding({
            rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] },
            currentRuling: 3n,
            contributions: [{ ruling: 3n, amount: WINNER_TOTAL }],
            fundedRulings: [3n],
          }),
        ),
      );
      const b = within(composerCard()).getByRole("checkbox", { name: "B" });
      expect(contributionField(composerCard())).toHaveValue("3");
      await typeContribution(user, composerCard(), "0.5");

      await user.click(b);
      expect(contributionField(composerCard())).toHaveValue("0");
      expect(contributionField(composerCard())).toBeDisabled();
      expect(fundButton(composerCard())).toBeDisabled();
      expect(contributionField(composerCard())).not.toHaveAttribute("aria-invalid", "true");
      expect(composerCard()).not.toHaveTextContent("Enter an amount greater than 0.");

      await user.click(b);
      expect(contributionField(composerCard())).toHaveValue("0.5");
      expect(contributionField(composerCard())).toBeEnabled();

      await user.click(b);
      await user.click(within(composerCard()).getByRole("checkbox", { name: "C" }));
      expect(contributionField(composerCard())).toHaveValue("0.5");
      await user.click(fundButton(composerCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 7n], value: ETH / 2n }]);
    });

    describe("after the answer the amount was typed for locks without changing", () => {
      const NEW_ANSWERS = { rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n } as const;
      /** Answer "7" (ruling 8) read again as fully funded. */
      const SEVEN_FUNDED = { contributions: [{ ruling: 8n, amount: LOSER_TOTAL }], fundedRulings: [8n] } as const;

      it("a typed amount is kept when a refresh shows the answer fully funded, and the next answer's Fund sends it", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderReads([crowdfunding(NEW_ANSWERS), crowdfunding({ ...NEW_ANSWERS, ...SEVEN_FUNDED })]);
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), "0.1");

        await nextRead(user);
        expect(freeInputCard()).toHaveTextContent("Remaining 0 ETH of 3 ETH");
        expect(contributionField(freeInputCard())).toHaveValue("0");
        expect(contributionField(freeInputCard())).toBeDisabled();

        await typeAnswer(user, "5");
        expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
        expect(contributionField(freeInputCard())).toHaveValue("0.1");
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 6n], value: ETH / 10n }]);
      });

      it("a typed amount is kept when the answer's funding deadline passes, and the next open answer's Fund sends it", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
        vi.setSystemTime((LOSER_DEADLINE - 20) * 1000);
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderSection(caseDispute(crowdfunding(NEW_ANSWERS)));
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), "0.1");
        expect(contributionField(freeInputCard())).toBeEnabled();

        act(() => {
          vi.advanceTimersByTime(30_000);
        });
        expect(freeInputCard()).toHaveTextContent(`Closed at ${utc(LOSER_DEADLINE)}`);
        expect(contributionField(freeInputCard())).toHaveValue("3");
        expect(contributionField(freeInputCard())).toBeDisabled();

        await typeAnswer(user, "2");
        expect(contributionField(freeInputCard())).toHaveValue("0.1");
        expect(contributionField(freeInputCard())).toBeEnabled();
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 3n], value: ETH / 10n }]);
      });

      it("after the user's own funding is mined and fully funds the answer, the next answer's field shows what that answer needs, not the amount typed before", async () => {
        const user = userEvent.setup();
        const held = heldWriteController([{ phase: "pending" }, { phase: "submitted", hash: TEST_TX_HASH, explorerUrl: null }]);
        writes.fake = held;
        /** Answer "7" (ruling 8) still needs 0.1 ETH, which the user's funding pays. */
        const SEVEN_NEARLY_FUNDED = { contributions: [{ ruling: 8n, amount: LOSER_TOTAL - ETH / 10n }] } as const;
        await renderReads([crowdfunding({ ...NEW_ANSWERS, ...SEVEN_NEARLY_FUNDED }), crowdfunding({ ...NEW_ANSWERS, ...SEVEN_FUNDED })]);
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), "0.1");
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 8n], value: ETH / 10n }]);

        // The refresh after mining lands before the write reports it mined, as the real write hooks await it.
        await nextRead(user);
        expect(contributionField(freeInputCard())).toBeDisabled();
        held.release([TEST_MINED]);
        expect(await within(toastRegion()).findByText("Sent 0.1 ETH to fund “7”.")).toBeInTheDocument();

        await typeAnswer(user, "5");
        expect(contributionField(freeInputCard())).toHaveValue("3");
        expect(fundButton(freeInputCard())).toBeEnabled();
      });

      it("a kept amount above what the next answer needs is lowered to it, and a later answer that needs more does not raise it", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderReads([
          crowdfunding(NEARLY_FUNDED),
          crowdfunding({ ...NEARLY_FUNDED, contributions: [...NEARLY_FUNDED.contributions, ...SEVEN_FUNDED.contributions], fundedRulings: [8n] }),
        ]);
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), "0.5");

        await nextRead(user);
        expect(contributionField(freeInputCard())).toBeDisabled();

        await typeAnswer(user, "2");
        expect(freeInputCard()).toHaveTextContent("Remaining 0.2 ETH of 2 ETH");
        expect(contributionField(freeInputCard())).toHaveValue("0.2");

        await typeAnswer(user, "8");
        expect(freeInputCard()).toHaveTextContent("Remaining 3 ETH of 3 ETH");
        expect(contributionField(freeInputCard())).toHaveValue("0.2");
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 9n], value: ETH / 5n }]);
      });

      it.each(["1,000", "abc"])("typed text that cannot be read as an amount is dropped when a refresh shows the answer fully funded: %s", async (typed) => {
        const user = userEvent.setup();
        await renderReads([crowdfunding(NEW_ANSWERS), crowdfunding({ ...NEW_ANSWERS, ...SEVEN_FUNDED })]);
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), typed);

        await nextRead(user);
        expect(contributionField(freeInputCard())).toHaveValue("0");

        await typeAnswer(user, "5");
        expect(contributionField(freeInputCard())).toHaveValue("3");
        expect(contributionField(freeInputCard())).not.toHaveAttribute("aria-invalid", "true");
        expect(fundButton(freeInputCard())).toBeEnabled();
      });
    });

    describe("while the user's own funding runs", () => {
      const NEW_ANSWERS = { rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n } as const;
      /** Answer "7" (ruling 8) still needs 0.1 ETH, which the user's funding pays. */
      const SEVEN_NEARLY_FUNDED = { contributions: [{ ruling: 8n, amount: LOSER_TOTAL - ETH / 10n }] } as const;
      const SEVEN_FUNDED = { contributions: [{ ruling: 8n, amount: LOSER_TOTAL }], fundedRulings: [8n] } as const;

      async function fundSevenHeld(user: ReturnType<typeof userEvent.setup>): Promise<HeldWriteController> {
        const held = heldWriteController([{ phase: "pending" }, { phase: "submitted", hash: TEST_TX_HASH, explorerUrl: null }]);
        writes.fake = held;
        await renderReads([crowdfunding({ ...NEW_ANSWERS, ...SEVEN_NEARLY_FUNDED }), crowdfunding({ ...NEW_ANSWERS, ...SEVEN_FUNDED })]);
        await typeAnswer(user, "7");
        await typeContribution(user, freeInputCard(), "0.1");
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 8n], value: ETH / 10n }]);
        return held;
      }

      async function mine(user: ReturnType<typeof userEvent.setup>, held: HeldWriteController): Promise<void> {
        await nextRead(user);
        held.release([TEST_MINED]);
        expect(await within(toastRegion()).findByText("Sent 0.1 ETH to fund “7”.")).toBeInTheDocument();
      }

      it("an amount typed for another answer while the funding runs stays once it is mined, and Fund sends it", async () => {
        const user = userEvent.setup();
        const held = await fundSevenHeld(user);
        await typeAnswer(user, "5");
        await typeContribution(user, freeInputCard(), "0.2");

        await mine(user, held);
        expect(contributionField(freeInputCard())).toHaveValue("0.2");
        await user.click(fundButton(freeInputCard()));
        expect((await sentCallsAfter(2))[1]).toMatchObject({ args: [7n, 6n], value: ETH / 5n });
      });

      it("an answer changed while the funding runs keeps the amount typed before once it is mined, and Fund sends it", async () => {
        const user = userEvent.setup();
        const held = await fundSevenHeld(user);
        await typeAnswer(user, "5");
        expect(contributionField(freeInputCard())).toHaveValue("0.1");

        await mine(user, held);
        expect(contributionField(freeInputCard())).toHaveValue("0.1");
        await user.click(fundButton(freeInputCard()));
        expect((await sentCallsAfter(2))[1]).toMatchObject({ args: [7n, 6n], value: ETH / 10n });
      });

      it("an amount edited on a card while its funding runs stays once it is mined", async () => {
        const user = userEvent.setup();
        const held = heldWriteController([{ phase: "pending" }, { phase: "submitted", hash: TEST_TX_HASH, explorerUrl: null }]);
        writes.fake = held;
        await renderReads([crowdfunding(), crowdfunding({ contributions: [{ ruling: 2n, amount: ETH / 10n }] })]);
        await user.clear(contributionField(card("No")));
        await user.type(contributionField(card("No")), "0.1");
        await user.click(fundButton(card("No")));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 2n], value: ETH / 10n }]);
        await user.clear(contributionField(card("No")));
        await user.type(contributionField(card("No")), "0.05");

        await nextRead(user);
        held.release([TEST_MINED]);
        expect(await within(toastRegion()).findByText("Sent 0.1 ETH to fund “No”.")).toBeInTheDocument();
        expect(contributionField(card("No"))).toHaveValue("0.05");
      });
    });
  });

  it("what a contribution funds is read in the field's name only, not as text of its own", async () => {
    await renderSection(caseDispute(crowdfunding()));
    expect(within(card("No")).getByRole("textbox", { name: "Contribution (ETH) for No" })).toBeInTheDocument();
    expect(within(card("No")).getByText("for No")).not.toBeVisible();
  });

  it("an amount that cannot be sent is explained and keeps Fund disabled", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding()));
    await user.clear(contributionField(card("No")));
    expect(card("No")).toHaveTextContent("Enter the amount as a number, such as 0.5.");
    expect(fundButton(card("No"))).toBeDisabled();
    await user.type(contributionField(card("No")), "0");
    expect(card("No")).toHaveTextContent("Enter an amount greater than 0.");
    expect(fundButton(card("No"))).toBeDisabled();
  });

  it.each([
    ["0,5", "0.5 ETH", ETH / 2n],
    ["0,125", "0.125 ETH", ETH / 8n],
  ])("a comma typed as the decimal point is read as one: %s sends %s", async (typed, shown, wei) => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding()));
    const field = contributionField(card("No"));
    await user.clear(field);
    await user.type(field, typed);

    expect(field).toHaveValue(typed);
    await user.click(fundButton(card("No")));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 2n], value: wei }]);
    expect(writes.fake.executions[0]?.options.wording).toEqual({ doing: `funding “No” with ${shown}`, done: `Sent ${shown} to fund “No”.` });
  });

  it("a pasted amount with a comma as the decimal point is read as one", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding()));
    const field = contributionField(card("No"));
    await user.clear(field);
    await user.paste("0,5");

    expect(field).toHaveValue("0,5");
    await user.click(fundButton(card("No")));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 2n], value: ETH / 2n }]);
  });

  it.each([
    ["typed", "1,000"],
    ["typed", "1.000,5"],
    ["pasted", "1,000"],
  ])("an amount %s with a separator that could group thousands, %s, is refused with a message asking for a point and nothing is sent", async (entry, text) => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding()));
    const field = contributionField(card("No"));
    await user.clear(field);
    if (entry === "typed") await user.type(field, text);
    else await user.paste(text);

    expect(field).toHaveValue(text);
    expect(field).toHaveAccessibleDescription("Use a point (.) for decimals.");
    expect(fundButton(card("No"))).toBeDisabled();
    await user.click(fundButton(card("No")));
    expect(writes.fake.executions).toHaveLength(0);
  });

  it.each([
    ["the prefilled amount", null],
    ["an edited amount", "0.5"],
  ])("'-' typed over %s is refused with a message and nothing is sent", async (_amount, edit) => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding()));
    const field = contributionField(card("No"));
    if (edit !== null) {
      await user.clear(field);
      await user.type(field, edit);
    }
    await user.type(field, "-", { initialSelectionStart: 0, initialSelectionEnd: field.value.length });

    expect(field).toHaveValue("-");
    expect(card("No")).toHaveTextContent("Enter the amount as a number, such as 0.5.");
    expect(fundButton(card("No"))).toBeDisabled();
    await user.click(fundButton(card("No")));
    expect(writes.fake.executions).toHaveLength(0);
  });

  it("a negative amount is kept as typed and refused with a message", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding()));
    const field = contributionField(card("No"));
    await user.type(field, "-", { initialSelectionStart: 0, initialSelectionEnd: 0 });

    expect(field).toHaveValue("-3");
    expect(card("No")).toHaveTextContent("Enter the amount as a number, such as 0.5.");
    expect(fundButton(card("No"))).toBeDisabled();
  });

  it("five options show only the current and contributed combinations, plus a composer that funds None of the options while nothing is ticked", async () => {
    const titles = ["A", "B", "C", "D", "E"];
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles }, currentRuling: 3n, contributions: [{ ruling: 20n, amount: ETH }] })));
    expect(cardTitles()).toEqual([REFUSE, "B", "A / B / E"]);
    const composer = composerCard();
    expect(within(composer).getAllByRole("checkbox")).toHaveLength(5);
    expect(within(composer).getByText(/Ticking none funds/, { selector: "legend" })).toHaveTextContent(`Ticking none funds “${NONE_OF_THE_OPTIONS_TEXT}”.`);
    expect(within(composer).getByText(/^Answer to fund:/)).toHaveTextContent(new RegExp(`^Answer to fund: ${NONE_OF_THE_OPTIONS_TEXT}$`));
  });

  it("ticking a combination that has its own card announces that card and its amounts in the composer's live region, and Fund names the answer", async () => {
    const user = userEvent.setup();
    const titles = ["A", "B", "C", "D", "E"];
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles }, currentRuling: 3n, contributions: [{ ruling: 3n, amount: ETH / 2n }] })));
    const [region] = liveRegions(composerCard());
    expect(region).toHaveTextContent(newAnswerLine("combination"));
    expect(within(composerCard()).getByRole("button", { name: `Fund ${NONE_OF_THE_OPTIONS_TEXT}` })).toBeInTheDocument();
    expect(within(composerCard()).getByRole("textbox", { name: `Contribution (ETH) for ${NONE_OF_THE_OPTIONS_TEXT}` })).toBeInTheDocument();
    await user.click(within(composerCard()).getByRole("checkbox", { name: "B" }));
    expect(liveRegions(composerCard())).toEqual([region]);
    expect(region).toHaveTextContent(`${matchedCardLine("B")} 1.5 ETH remaining of 2 ETH.`);
    expect(within(composerCard()).getByRole("button", { name: "Fund B" })).toBeInTheDocument();
    await user.click(within(composerCard()).getByRole("checkbox", { name: "B" }));
    expect(region).toHaveTextContent(newAnswerLine("combination"));
    expect(within(composerCard()).getByRole("button", { name: `Fund ${NONE_OF_THE_OPTIONS_TEXT}` })).toBeInTheDocument();
    await user.click(within(composerCard()).getByRole("checkbox", { name: "A" }));
    await user.click(within(composerCard()).getByRole("checkbox", { name: "E" }));
    expect(region).toHaveTextContent(newAnswerLine("combination"));
    expect(within(composerCard()).getByRole("button", { name: "Fund A / E" })).toBeInTheDocument();
    expect(within(composerCard()).getByRole("textbox", { name: "Contribution (ETH) for A / E" })).toBeInTheDocument();
  });

  it("with nothing ticked the composer funds ruling 1, None of the options, as a new combination at the loser's amount", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const titles = ["A", "B", "C", "D", "E"];
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles }, currentRuling: 3n, contributions: [{ ruling: 20n, amount: ETH }] })));
    expect(cardTitles()).not.toContain(NONE_OF_THE_OPTIONS_TEXT);
    expect(within(composerCard()).queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
    const [region] = liveRegions(composerCard());
    expect(region).toHaveTextContent(newAnswerLine("combination"));
    expect(contributionField(composerCard())).toHaveValue(formatEther(LOSER_TOTAL));
    expect(fundButton(composerCard())).toBeEnabled();
    await user.click(fundButton(composerCard()));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 1n], value: LOSER_TOTAL }]);
  });

  it("with nothing ticked while None of the options is the current ruling, the composer announces its card and funds its remaining amount", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const titles = ["A", "B", "C", "D", "E"];
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles }, currentRuling: 1n })));
    expect(cardTitles()).toEqual([REFUSE, NONE_OF_THE_OPTIONS_TEXT]);
    const [region] = liveRegions(composerCard());
    expect(region).toHaveTextContent(`${matchedCardLine(NONE_OF_THE_OPTIONS_TEXT)} 2 ETH remaining of 2 ETH.`);
    expect(within(composerCard()).getByRole("textbox", { name: `Contribution (ETH) for ${NONE_OF_THE_OPTIONS_TEXT}` })).toHaveValue(formatEther(WINNER_TOTAL));
    await user.click(within(composerCard()).getByRole("button", { name: `Fund ${NONE_OF_THE_OPTIONS_TEXT}` }));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 1n], value: WINNER_TOTAL }]);
  });

  it("a 34-option multiple-select shows only the refuse card, the current and contributed combinations and a composer with 34 options", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const titles = Array.from({ length: 34 }, (_, index) => `Option ${String(index + 1)}`);
    const everyOption = 1n << 34n;
    await renderSection(
      caseDispute(
        crowdfunding({
          rulingOptions: { type: "multiple-select", titles },
          currentRuling: (1n << 33n) + 1n,
          contributions: [
            { ruling: everyOption, amount: ETH },
            { ruling: everyOption + 1n, amount: ETH },
          ],
        }),
      ),
    );
    expect(cardTitles()).toEqual([REFUSE, "Option 34", titles.join(" / ")]);
    const composer = composerCard();
    expect(within(composer).getAllByRole("checkbox")).toHaveLength(34);
    await user.click(within(composer).getByRole("checkbox", { name: "Option 1" }));
    await user.click(within(composer).getByRole("checkbox", { name: "Option 34" }));
    expect(within(composer).getByText(/^Answer to fund:/)).toHaveTextContent(/^Answer to fund: Option 1 \/ Option 34$/);
    await user.click(fundButton(composer));
    expect(await sentCallsAfter()).toMatchObject([{ args: [7n, ((1n << 33n) | 1n) + 1n], value: LOSER_TOTAL }]);
  });

  it("a free-input card without an answer keeps Fund disabled", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "string" } })));
    expect(within(freeInputCard()).getByRole("textbox", { name: /Answer/ })).toHaveAttribute("placeholder", "Enter a new answer");
    expect(fundButton(freeInputCard())).toBeDisabled();
  });

  const encodingErrors: readonly (readonly [AnswerEncodingError, RulingOptions, string])[] = [
    ["not-a-number", { type: "uint" }, "abc"],
    ["negative-uint", { type: "uint" }, "-1"],
    ["out-of-range", { type: "int" }, "9".repeat(80)],
    ["not-hex", { type: "hash" }, "0xzz"],
    ["too-long", { type: "string" }, "a".repeat(33)],
    ["malformed", { type: "string" }, "\uD800"],
  ];

  it.each(encodingErrors)("the free input explains %s and keeps Fund disabled", async (error, rulingOptions, typed) => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions })));
    fireEvent.change(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), { target: { value: typed } });
    expect(freeInputCard()).toHaveTextContent(ANSWER_ERROR_MESSAGES[error]);
    expect(fundButton(freeInputCard())).toBeDisabled();
  });

  it("the free input explains an emptied answer", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint" } })));
    const field = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
    await user.type(field, "4");
    expect(fundButton(freeInputCard())).toBeEnabled();
    await user.clear(field);
    expect(freeInputCard()).toHaveTextContent(ANSWER_ERROR_MESSAGES.empty);
    expect(fundButton(freeInputCard())).toBeDisabled();
  });

  it("an int free input has an empty live region for the answer it funds before anything is typed, which then names it", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "int" } })));
    const [intNote, matched] = liveRegions(freeInputCard());
    expect(intNote?.textContent).toBe("");
    expect(matched).toHaveTextContent(newAnswerLine("answer"));
    fireEvent.change(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), { target: { value: "-2" } });
    expect(liveRegions(freeInputCard())).toEqual([intNote, matched]);
    expect(intNote).toHaveTextContent("This card funds the answer: Answered too soon");
  });

  it("only int answers show the answer they fund", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 } })));
    fireEvent.change(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), { target: { value: "5" } });
    expect(freeInputCard()).not.toHaveTextContent("This card funds the answer");
  });
});

describe("AppealSection: funding", () => {
  it("Fund sends fundAppeal for the card's ruling with the contribution to the arbitrable the arbitrator names, on the page chain, with a refresh for once it is mined and with the wording that names the answer and the amount", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding()));
    await user.clear(contributionField(card("No")));
    await user.type(contributionField(card("No")), "0.5");
    await user.click(fundButton(card("No")));
    expect(await within(toastRegion()).findByText("Transaction confirmed")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Sent 0.5 ETH to fund “No”.")).toBeInTheDocument();
    expect(card("No")).not.toHaveTextContent("Transaction confirmed");
    const [execution] = writes.fake.executions;
    expect(execution?.options.pageChainId).toBe(1);
    expect(execution?.options.onMined).toBeTypeOf("function");
    expect(execution?.options.wording).toEqual({ doing: "funding “No” with 0.5 ETH", done: "Sent 0.5 ETH to fund “No”." });
    expect(sentCalls(writes.fake)).toMatchObject([{ kind: "fund-appeal", functionName: "fundAppeal", address: TEST_ARBITRABLE, chainId: 1, args: [7n, 2n], value: ETH / 2n }]);
  });

  describe("a date answer", () => {
    /** 2026-01-02T00:00:00Z, funded as ruling 1767312001. */
    const JANUARY_2_2026 = 1_767_312_000n;
    const DATE_MESSAGE = "Enter a full date, from 1970 on.";

    it.each([
      ["Asia/Tokyo", -540],
      ["America/Los_Angeles", 480],
      ["UTC", 0],
    ])("a typed date is funded as midnight UTC of that date whatever the browser's zone: %s", async (zone, offsetMinutes) => {
      inBrowserZone(zone);
      expect(getLocalTimeZone()).toBe(zone);
      expect(new Date(2026, 0, 2).getTimezoneOffset()).toBe(offsetMinutes);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
      await typeDateAnswer(user, "01022026");
      await user.click(fundButton(freeInputCard()));
      const [call] = await sentCallsAfter();
      expect(call).toMatchObject({ args: [7n, JANUARY_2_2026 + 1n], value: LOSER_TOTAL });
      const ruling = call?.args[1];
      expect(typeof ruling === "bigint" && (ruling - 1n) % 86_400n).toBe(0n);
    });

    it("the date field takes a date without a time of day, in the field and on its calendar, and a day picked on the calendar is funded as midnight UTC of that day", async () => {
      // 05:00 on 2 January in Tokyo, still 1 January in UTC: the calendar opens on January 2026 either way.
      freezeClockAtAppealStart(Number(JANUARY_2_2026) - 4 * 3600);
      inBrowserZone("Asia/Tokyo");
      expect(getLocalTimeZone()).toBe("Asia/Tokyo");
      expect(new Date(2026, 0, 2).getTimezoneOffset()).toBe(-540);
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
      expect(within(freeInputCard()).getByText("Answer (date, UTC)")).toBeInTheDocument();
      expect(within(freeInputCard()).queryAllByRole("spinbutton", { name: /hour|minute/i })).toEqual([]);

      await user.click(within(freeInputCard()).getByRole("button", { name: /calendar/i }));
      const calendar = await screen.findByRole("dialog");
      expect(within(calendar).queryByRole("group", { name: "time-selection" })).toBeNull();
      await user.click(within(calendar).getByRole("button", { name: /January 2, 2026/ }));
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);
    });

    it("a funded date reads as the plain date on its card, without a time of day", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderReads([
        crowdfunding({ rulingOptions: { type: "datetime" } }),
        crowdfunding({ rulingOptions: { type: "datetime" }, contributions: [{ ruling: JANUARY_2_2026 + 1n, amount: ETH }] }),
      ]);
      await typeDateAnswer(user, "01022026");
      await user.click(fundButton(freeInputCard()));
      expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);

      await nextRead(user);
      expect(cardTitles()).toContain("2026-01-02");
      expect(screen.getByRole("list", { name: "Rulings to fund" })).not.toHaveTextContent("Invalid datetime");
    });

    it("funding a new date answer quotes the plain date in its toast, as its card will read", async () => {
      const user = userEvent.setup();
      writes.fake = fakeWriteController(TEST_SENT);
      await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
      await typeDateAnswer(user, "01022026");
      await user.click(fundButton(freeInputCard()));
      expect(await within(toastRegion()).findByText("Sent 3 ETH to fund “2026-01-02”.")).toBeInTheDocument();
      expect(writes.fake.executions[0]?.options.wording).toEqual({ doing: "funding “2026-01-02” with 3 ETH", done: "Sent 3 ETH to fund “2026-01-02”." });
    });

    describe("in a browser whose language uses another calendar", () => {
      /** Sets the browser language, or restores it with `null`, and dispatches `languagechange` as the browser does. */
      async function changeBrowserLanguage(language: string | null): Promise<void> {
        if (language === null) Reflect.deleteProperty(navigator, "language");
        else Object.defineProperty(navigator, "language", { value: language, configurable: true });
        await act(async () => {
          window.dispatchEvent(new Event("languagechange"));
          await Promise.resolve();
        });
      }

      // Before the global cleanup unmounts the field: the library only hears `languagechange` while a field is mounted.
      afterEach(async () => {
        await changeBrowserLanguage(null);
      });

      /** Types a year, month and day into the date field's segments, in whatever order the language lays them out. */
      async function typeDateParts(user: ReturnType<typeof userEvent.setup>, parts: { readonly year: string; readonly month: string; readonly day: string }): Promise<void> {
        for (const type of ["year", "month", "day"] as const) {
          const segment = within(freeInputCard())
            .getAllByRole("spinbutton")
            .find((candidate) => candidate.dataset.type === type);
          if (segment === undefined) throw new Error(`The date field has no ${type} segment.`);
          await user.click(segment);
          await user.keyboard(parts[type]);
        }
      }

      it.each(["fa-IR", "fa", "ps-AF", "ar-SA-u-ca-islamic-umalqura", "th-TH", "en-US-u-ca-ethiopic", "en-US"])(
        "a date typed in a %s browser is the Gregorian date and is funded as midnight UTC of that date",
        async (language) => {
          const user = userEvent.setup();
          writes.fake = fakeWriteController(TEST_SENT);
          await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
          await changeBrowserLanguage(language);
          await typeDateParts(user, { year: "2026", month: "01", day: "02" });
          await user.click(fundButton(freeInputCard()));
          expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);
          expect(await within(toastRegion()).findByText("Sent 3 ETH to fund “2026-01-02”.")).toBeInTheDocument();
        },
      );

      it("a Persian year typed in a Persian-language browser is a date before 1970, so Fund stays disabled and the field explains why", async () => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await changeBrowserLanguage("fa-IR");
        await typeDateParts(user, { year: "1404", month: "01", day: "02" });
        await user.click(contributionField(freeInputCard()));
        expect(freeInputCard()).toHaveTextContent(DATE_MESSAGE);
        expect(fundButton(freeInputCard())).toBeDisabled();
      });

      it("a Traditional Chinese browser keeps the Traditional Chinese labels of the date field", async () => {
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await changeBrowserLanguage("zh-TW");
        expect(within(freeInputCard()).getByRole("button", { name: "日曆 Answer (date, UTC)" })).toBeInTheDocument();
      });
    });

    describe("checked once focus leaves the field", () => {
      function expectNoDateMessage(): void {
        expect(freeInputCard()).not.toHaveTextContent(DATE_MESSAGE);
        expect(freeInputCard()).not.toHaveTextContent(ANSWER_ERROR_MESSAGES["out-of-range"]);
        expect(within(freeInputCard()).getByRole("group", { name: /Answer \(date, UTC\)/ })).not.toHaveAttribute("data-invalid");
      }

      function yearSegment(): HTMLElement {
        const [year] = within(freeInputCard()).getAllByRole("spinbutton", { name: /year/i });
        if (year === undefined) throw new Error("The date field has no year segment.");
        return year;
      }

      it("a date typed digit by digit shows no message at any keystroke, and Fund is enabled only once the year is complete", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "0102");
        expectNoDateMessage();
        expect(fundButton(freeInputCard())).toBeDisabled();
        for (const digit of ["2", "0", "2"]) {
          await user.keyboard(digit);
          expectNoDateMessage();
          expect(fundButton(freeInputCard())).toBeDisabled();
        }

        await user.keyboard("6");
        expectNoDateMessage();
        expect(fundButton(freeInputCard())).toBeEnabled();
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);
      });

      it("erasing the day of a complete date disables Fund until the date is complete again, and Fund pays for the new date", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "01052026");
        expect(fundButton(freeInputCard())).toBeEnabled();

        const [day] = within(freeInputCard()).getAllByRole("spinbutton", { name: /day/i });
        if (day === undefined) throw new Error("The date field has no day segment.");
        await user.click(day);
        await user.keyboard("{Backspace}");
        expect(fundButton(freeInputCard())).toBeDisabled();

        await user.keyboard("02");
        expect(fundButton(freeInputCard())).toBeEnabled();
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);
      });

      it("a two-digit year left in the field is explained once focus leaves the field and its calendar button, Fund stays disabled, and fixing the year clears the message", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "010226");
        await user.tab();
        expect(within(freeInputCard()).getByRole("button", { name: /calendar/i })).toHaveFocus();
        expectNoDateMessage();

        await user.tab();
        expect(freeInputCard()).toHaveTextContent(DATE_MESSAGE);
        expect(freeInputCard()).not.toHaveTextContent(ANSWER_ERROR_MESSAGES["out-of-range"]);
        expect(fundButton(freeInputCard())).toBeDisabled();

        await user.click(yearSegment());
        await user.keyboard("2026");
        await user.tab();
        await user.tab();
        expectNoDateMessage();
        expect(fundButton(freeInputCard())).toBeEnabled();
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, JANUARY_2_2026 + 1n] }]);
      });

      it("a two-digit year is still explained when focus leaves the field after its calendar was opened and closed", async () => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "010226");
        await user.click(within(freeInputCard()).getByRole("button", { name: /calendar/i }));
        await screen.findByRole("dialog");
        expect(screen.queryByText(DATE_MESSAGE)).toBeNull();
        await user.keyboard("{Escape}");
        await waitFor(() => {
          expect(screen.queryByRole("dialog")).toBeNull();
        });
        expectNoDateMessage();

        await user.click(contributionField(freeInputCard()));
        expect(freeInputCard()).toHaveTextContent(DATE_MESSAGE);
        expect(fundButton(freeInputCard())).toBeDisabled();
      });

      it("the date message stays hidden while the calendar is open, even when the calendar opens without focus entering the field, as a screen reader can open it", async () => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "010226");
        await user.click(contributionField(freeInputCard()));
        const card = freeInputCard();
        const group = within(card).getByRole("group", { name: /Answer \(date, UTC\)/ });
        expect(card).toHaveTextContent(DATE_MESSAGE);

        fireEvent.click(within(card).getByRole("button", { name: /calendar/i }));
        await screen.findByRole("dialog");
        expect(card).not.toHaveTextContent(DATE_MESSAGE);
        expect(group).not.toHaveAttribute("data-invalid");
      });

      it("the date message describes the date field and is announced politely as it appears, from a region that stays in place while it comes and goes", async () => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        const group = within(freeInputCard()).getByRole("group", { name: /Answer \(date, UTC\)/ });
        await typeDateAnswer(user, "010226");
        await user.click(contributionField(freeInputCard()));
        const region = within(freeInputCard()).getByText(DATE_MESSAGE).closest('[aria-live="polite"]');
        expect(region).not.toBeNull();
        expect(group).toHaveAccessibleDescription(expect.stringContaining(DATE_MESSAGE));

        await user.click(yearSegment());
        await user.keyboard("2026");
        await user.click(contributionField(freeInputCard()));
        expectNoDateMessage();
        expect(region).toBeInTheDocument();
        expect(region).toBeEmptyDOMElement();
        expect(group).not.toHaveAccessibleDescription(expect.stringContaining(DATE_MESSAGE));

        await user.click(yearSegment());
        await user.keyboard("19");
        await user.click(contributionField(freeInputCard()));
        expect(region).toHaveTextContent(DATE_MESSAGE);
      });

      it("a day picked on the calendar shows no message, before or after focus leaves the field", async () => {
        freezeClockAtAppealStart(Number(JANUARY_2_2026) + 12 * 3600);
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await user.click(within(freeInputCard()).getByRole("button", { name: /calendar/i }));
        const calendar = await screen.findByRole("dialog");
        await user.click(within(calendar).getByRole("button", { name: /January 2, 2026/ }));
        expectNoDateMessage();
        await user.click(contributionField(freeInputCard()));
        expectNoDateMessage();
        expect(fundButton(freeInputCard())).toBeEnabled();
      });

      it("the first day of 1970 is a date the field funds, as ruling 1", async () => {
        const user = userEvent.setup();
        writes.fake = fakeWriteController(TEST_SENT);
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "datetime" } })));
        await typeDateAnswer(user, "01011970");
        await user.click(contributionField(freeInputCard()));
        expectNoDateMessage();
        await user.click(fundButton(freeInputCard()));
        expect(await sentCallsAfter()).toMatchObject([{ args: [7n, 1n] }]);
      });

      it("a whole-number answer out of range is explained while it is typed, as before", async () => {
        const user = userEvent.setup();
        await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "int" } })));
        const field = within(freeInputCard()).getByRole("textbox", { name: /Answer/ });
        await user.type(field, "9".repeat(80));
        expect(field).toHaveFocus();
        expect(freeInputCard()).toHaveTextContent(ANSWER_ERROR_MESSAGES["out-of-range"]);
        expect(fundButton(freeInputCard())).toBeDisabled();
      });
    });
  });

  it("Fund on a large uint current ruling sends its exact code to fundAppeal", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const large = 10n ** 18n + 1n;
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 18 }, currentRuling: large })));
    await user.click(fundButton(card("1")));
    await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "1");
    await user.click(fundButton(freeInputCard()));
    expect(await sentCallsAfter(2)).toMatchObject([
      { args: [7n, large], value: WINNER_TOTAL },
      { args: [7n, large], value: WINNER_TOTAL },
    ]);
  });

  it("a failed funding is reported in a toast and the card does not grow", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController([{ phase: "pending" }, { phase: "failed", hash: TEST_TX_HASH, explorerUrl: null, message: "The transaction reverted." }]);
    await renderSection(caseDispute(crowdfunding()));
    const before = card("No").textContent;
    await user.click(fundButton(card("No")));
    const alert = await within(toastRegion()).findByRole("alert");
    expect(within(alert).getByText("Transaction failed")).toBeInTheDocument();
    expect(within(alert).getByText("Funding “No” with 3 ETH failed. The transaction reverted.")).toBeInTheDocument();
    expect(within(card("No")).queryByRole("alert")).toBeNull();
    expect(card("No").textContent).toBe(before);
  });

  it("a refused funding renders its reason in a toast and the page stays", async () => {
    const user = userEvent.setup();
    const unresolved: LocalIdResolution = { kind: "unresolved", reason: "reverted" };
    await renderSection(caseDispute(crowdfunding(), { localId: unresolved }));
    await user.click(fundButton(card("No")));
    const alert = await within(toastRegion()).findByRole("alert");
    expect(alert).toHaveTextContent("could not be read, so nothing was sent");
    expect(within(card("No")).queryByRole("alert")).toBeNull();
    expect(cardElements()).toHaveLength(3);
  });

  it("a free-input funding quotes the typed answer in its toast", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "uint", precision: 0 }, currentRuling: 3n })));
    await user.type(within(freeInputCard()).getByRole("textbox", { name: /Answer/ }), "7");
    await user.click(fundButton(freeInputCard()));
    expect(await within(toastRegion()).findByText("Sent 3 ETH to fund “7”.")).toBeInTheDocument();
    expect(writes.fake.executions[0]?.options.wording).toEqual({ doing: "funding “7” with 3 ETH", done: "Sent 3 ETH to fund “7”." });
  });

  it("the toast of a mined funding says what was sent and to which answer, and calls an answer without a visible title an untitled answer", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "single-select", titles: ["Yes", " "] } })));
    await user.clear(contributionField(card("Yes")));
    await user.type(contributionField(card("Yes")), "0.5");
    await user.click(fundButton(card("Yes")));
    expect(await within(toastRegion()).findByText("Sent 0.5 ETH to fund “Yes”.")).toBeInTheDocument();

    const untitled = cardElements().find((item) => !hasVisibleText(cardTitle(item)));
    if (untitled === undefined) throw new Error("The panel has no card for the untitled answer.");
    await user.click(fundButton(untitled));
    expect(await within(toastRegion()).findByText("Sent 3 ETH to fund an untitled answer.")).toBeInTheDocument();
    expect(writes.fake.executions[1]?.options.wording).toEqual({ doing: "funding an untitled answer with 3 ETH", done: "Sent 3 ETH to fund an untitled answer." });
  });

  it("Fund is disabled without a wallet and the panel says one is needed, once", async () => {
    await renderSection(caseDispute(crowdfunding({ rulingOptions: { type: "multiple-select", titles: ["A", "B", "C", "D", "E"] } })), { connected: false });
    const buttons = within(screen.getByRole("list", { name: "Rulings to fund" })).getAllByRole("button", { name: /^Fund/ });
    expect(buttons.length).toBeGreaterThan(1);
    for (const button of buttons) expect(button).toBeDisabled();
    expect(screen.getAllByText("Connect a wallet to fund an appeal.")).toHaveLength(1);
    expect(within(screen.getByRole("list", { name: "Rulings to fund" })).queryByText("Connect a wallet to fund an appeal.")).toBeNull();
  });

  it("the contribution field stays editable without a wallet", async () => {
    const user = userEvent.setup();
    await renderSection(caseDispute(crowdfunding()), { connected: false });
    const field = contributionField(card("No"));
    expect(field).toBeEnabled();
    await user.clear(field);
    await user.type(field, "0.5");
    expect(field).toHaveValue("0.5");
  });
});

describe("AppealSection: Escrow V1 appeal", () => {
  it("the appeal pays the cost read again right before signing, to the escrow's transaction, with a refresh for once it is mined", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const executionsAtRead: number[] = [];
    const fake = writes.fake;
    const readAppealCost = vi.fn(() => {
      executionsAtRead.push(fake.executions.length);
      return Promise.resolve<Outcome<bigint>>({ ok: true, value: ETH });
    });
    await renderSection(escrowDispute(readAppealCost));
    expect(readAppealCost).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Appeal - 1 ETH" }));
    expect(await screen.findByText("Transaction confirmed")).toBeInTheDocument();
    expect(executionsAtRead).toEqual([0]);
    expect(sentCalls(fake)).toMatchObject([{ kind: "escrow-appeal", functionName: "appeal", args: [9n], value: ETH }]);
    expect(fake.executions[0]?.options.onMined).toBeTypeOf("function");
  });

  it("while the appeal cost is read again the status region says so, a changed cost is announced in that same region and on the button, and nothing is sent until Appeal pays it", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const answers: ((cost: Outcome<bigint>) => void)[] = [];
    const readAppealCost = () =>
      new Promise<Outcome<bigint>>((resolve) => {
        answers.push(resolve);
      });
    const panel = await renderSection(escrowDispute(readAppealCost));
    const region = costCheckRegion(panel);
    expect(region.textContent).toBe("");
    await user.click(screen.getByRole("button", { name: "Appeal - 1 ETH" }));
    expect(await within(region).findByText(APPEAL_COST_CHECKING)).toBeInTheDocument();
    await act(async () => {
      answers[0]?.({ ok: true, value: 2n * ETH });
      await Promise.resolve();
    });
    expect(costCheckRegion(panel)).toBe(region);
    expect(region).toHaveTextContent("The appeal cost changed");
    expect(region).toHaveTextContent("The appeal now costs 2 ETH. Press Appeal again to pay it. Nothing was sent.");
    expect(region).not.toHaveTextContent(APPEAL_COST_CHECKING);
    expect(screen.getByRole("button", { name: "Appeal - 2 ETH" })).toBeInTheDocument();
    expect(writes.fake.executions).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Appeal - 2 ETH" }));
    expect(await within(region).findByText(APPEAL_COST_CHECKING)).toBeInTheDocument();
    expect(answers).toHaveLength(2);
    await act(async () => {
      answers[1]?.({ ok: true, value: 2n * ETH });
      await Promise.resolve();
    });
    expect(await screen.findByText("Transaction confirmed")).toBeInTheDocument();
    expect(sentCalls(writes.fake)).toMatchObject([{ kind: "escrow-appeal", args: [9n], value: 2n * ETH }]);
    expect(panel).not.toHaveTextContent("The appeal cost changed");
  });

  it("an appeal cost that cannot be read again is reported and nothing is sent", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const readAppealCost = () => Promise.resolve<Outcome<bigint>>({ ok: false, error: { code: "rpc-error", message: "Could not read the appeal cost: the RPC did not answer." } });
    const panel = await renderSection(escrowDispute(readAppealCost));
    await user.click(screen.getByRole("button", { name: "Appeal - 1 ETH" }));
    expect(await within(panel).findByText("Appeal cost unavailable")).toBeInTheDocument();
    expect(panel).toHaveTextContent("The appeal cost could not be read again, so nothing was sent. Could not read the appeal cost: the RPC did not answer.");
    expect(screen.getByRole("button", { name: "Appeal - 1 ETH" })).toBeEnabled();
    expect(writes.fake.executions).toHaveLength(0);
  });

  it.each([
    ["ends", APPEAL_START],
    ["ended", APPEAL_END],
  ])("the Escrow V1 appeal says the appeal period %s, with its end time, without a countdown, and Appeal stays enabled", async (verb, now) => {
    freezeClockAtAppealStart(now);
    const panel = await renderSection(escrowDispute());
    expect(panel).not.toHaveTextContent("Time left");
    expect(within(panel).getByText(new RegExp(`^The appeal period ${verb} `)).textContent).toBe(`The appeal period ${verb} ${utc(APPEAL_END)}.`);
    expect(within(panel).getByText(utc(APPEAL_END))).toHaveAttribute("datetime", new Date(APPEAL_END * 1000).toISOString());
    expect(within(panel).getByRole("button", { name: "Appeal - 1 ETH" })).toBeEnabled();
  });

  it("a failed Escrow V1 appeal is reported as an error toast", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController([{ phase: "pending" }, { phase: "failed", hash: TEST_TX_HASH, explorerUrl: null, message: "The transaction reverted." }]);
    const panel = await renderSection(escrowDispute());
    await user.click(screen.getByRole("button", { name: "Appeal - 1 ETH" }));
    const alert = await within(toastRegion()).findByRole("alert");
    expect(within(alert).getByText("Paying 1 ETH to appeal failed. The transaction reverted.")).toBeInTheDocument();
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("the escrow Appeal button is disabled without a wallet and the panel says one is needed", async () => {
    writes.fake = fakeWriteController(TEST_SENT);
    const panel = await renderSection(escrowDispute(), { connected: false });
    expect(screen.getByRole("button", { name: "Appeal - 1 ETH" })).toBeDisabled();
    expect(panel).toHaveTextContent("Connect a wallet to appeal.");
    expect(writes.fake.executions).toHaveLength(0);
  });
});

describe("AppealSection: withdraw", () => {
  const NOTHING = withdrawNothing("answer", false);
  const WITHDRAWN: AppealPanel = { kind: "withdraw", state: { status: "nothing" }, noun: "answer" };
  /** What remains after the first of AVAILABLE_WITHDRAW's two withdrawals. */
  const REMAINING: AppealPanel = {
    kind: "withdraw",
    state: { status: "available", beneficiary: TEST_WALLET_ADDRESS, total: ETH / 4n, items: [{ dialect: "idr-v2", ruling: 2n, amount: ETH / 4n }] },
    noun: "answer",
  };

  it("shows the sum across rulings on the Withdraw button, in the chain's currency", async () => {
    const panel = await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, { chainId: 100 }));
    expect(screen.getByRole("button", { name: `Withdraw ${formatEther(ETH / 2n)} ${testChain(100).currency}` })).toBeInTheDocument();
    expect(panel).toHaveTextContent(withdrawEligible("answer"));
    expect(panel).toHaveTextContent(/2 transactions/);
  });

  it.each([
    ["an answer", "answer", "If you have contributed to an answer and in the end that answer was the winner", "the answer you have contributed to did not win"],
    ["a list", "list", "If you have contributed to a list and in the end that list was the winner", "the list you have contributed to did not win"],
  ] as const)("names what was funded %s in the withdraw copy", async (_case, noun, eligible, nothing) => {
    const available = await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun }));
    expect(available).toHaveTextContent(eligible);
    expect(available).not.toHaveTextContent(/option/);
    const empty = await renderSection(caseDispute({ kind: "withdraw", state: { status: "nothing" }, noun }));
    expect(empty).toHaveTextContent(nothing);
    expect(empty).not.toHaveTextContent(/option/);
  });

  it.each([
    ["with nothing to withdraw it explains why", { status: "nothing" }, true, NOTHING],
    ["without a wallet it asks to connect one", { status: "no-account" }, false, /Connect a wallet/],
    [
      "an unreadable withdrawable amount says why",
      { status: "unavailable", error: { code: "rpc-error", message: "The withdrawable amount could not be read." } },
      true,
      "The withdrawable amount could not be read.",
    ],
  ] as const)("%s, with no amount and no button", async (_case, state: WithdrawState, connected, shown) => {
    const panel = await renderSection(caseDispute({ kind: "withdraw", state, noun: "answer" }), { connected });
    expect(panel).toHaveTextContent(shown);
    expect(panel).not.toHaveTextContent(/\d ETH/);
    if (shown !== NOTHING) expect(panel).not.toHaveTextContent(NOTHING);
    expect(panel).not.toHaveTextContent(/You withdrew/);
    expect(within(panel).queryByRole("button")).toBeNull();
  });

  it.each([
    [
      "a read that failed says to reload, since the panel has no Retry",
      "rpc-error",
      "The arbitrable's local dispute ID could not be read.",
      "The arbitrable's local dispute ID could not be read. Reload the page to try again.",
    ],
    [
      "a read error without a full stop gets one before the reload advice",
      "rpc-error",
      'Could not read the withdrawable amount: The contract function "getTotalWithdrawableAmount" reverted with the following reason: Internal error',
      'Could not read the withdrawable amount: The contract function "getTotalWithdrawableAmount" reverted with the following reason: Internal error. Reload the page to try again.',
    ],
    [
      "a call the contract refused does not say to reload",
      "reverted",
      "The arbitrable's local dispute ID could not be read.",
      "The arbitrable's local dispute ID could not be read.",
    ],
  ] as const)("an unreadable withdrawable amount: %s", async (_case, code, message, body) => {
    const state: WithdrawState = { status: "unavailable", error: { code, message } };
    const panel = await renderSection(caseDispute({ kind: "withdraw", state, noun: "answer" }));
    expect(within(panel).getByText(body)).toBeInTheDocument();
  });

  it("with nothing to withdraw before the arbitrator executed the ruling, gives that as one reason", async () => {
    const panel = await renderSection(caseDispute(WITHDRAWN, { period: 4, ruled: false }));
    expect(panel).toHaveTextContent(
      "You don't have any amount to withdraw. Reason might be that you did not contribute, the answer you have contributed to did not win, you already withdrew or the ruling is not executed yet by the arbitrator.",
    );
  });

  it("with nothing to withdraw once the arbitrator executed the ruling, no longer gives an unexecuted ruling as a reason", async () => {
    const panel = await renderSection(caseDispute(WITHDRAWN, { period: 4, ruled: true }));
    expect(panel).toHaveTextContent(
      "You don't have any amount to withdraw. Reason might be that you did not contribute, the answer you have contributed to did not win, or you already withdrew.",
    );
    expect(panel).not.toHaveTextContent(/not executed/);
  });

  it("withdraws every ruling in one sequence, one transaction each, with a refresh for the end", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }));
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    expect(await screen.findByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();
    const [execution] = writes.fake.executions;
    expect(execution?.builds).toHaveLength(2);
    expect(sentCalls(writes.fake)).toMatchObject([
      { kind: "withdraw", functionName: "withdrawFeesAndRewardsForAllRounds", args: [7n, TEST_WALLET_ADDRESS, 1n], value: 0n },
      { kind: "withdraw", functionName: "withdrawFeesAndRewardsForAllRounds", args: [7n, TEST_WALLET_ADDRESS, 2n], value: 0n },
    ]);
    expect(execution?.options.onMined).toBeTypeOf("function");
  });

  it("right after a withdrawal that leaves nothing, says what was withdrawn, and one toast confirms the last of its transactions with the total", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const { container } = await renderReads([{ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, WITHDRAWN]);
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    expect(await within(toastRegion()).findByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();

    await nextRead(user);

    expect(await screen.findByText("You withdrew 0.5 ETH.")).toBeInTheDocument();
    expect(toastsShown()).toHaveLength(1);
    expect(within(toastRegion()).getByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrew 0.5 ETH in total.")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("Transaction confirmed");
    expect(container).not.toHaveTextContent(NOTHING);
    expect(screen.queryByRole("button", { name: /^Withdraw/ })).toBeNull();
  });

  it("a withdrawal in two transactions keeps one toast that counts them, names the total at the last and closes only after it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
      vi.mocked(writeContract).mockClear();
    });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const firstReceipt = deferred<WriteReceipt>();
    const secondCheck = deferred<{ readonly status: "ok" }>();
    vi.mocked(writeContract).mockResolvedValueOnce(TEST_TX_HASH).mockResolvedValueOnce(TEST_REPLACEMENT_TX_HASH);
    const deps = createTestDeps({
      waitForReceipt: (_chainId, hash) => (hash === TEST_TX_HASH ? firstReceipt.promise : Promise.resolve(testReceipt(hash))),
      simulate: vi.fn<CoreDeps["simulate"]>().mockResolvedValueOnce({ status: "ok" }).mockReturnValueOnce(secondCheck.promise),
    });
    await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }), { deps });
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));

    expect(await within(toastRegion()).findByText("Transaction submitted (1 of 2)")).toBeInTheDocument();
    expect(within(toastRegion()).getByRole("link")).toHaveAttribute("href", expect.stringContaining(TEST_TX_HASH) as string);

    firstReceipt.resolve(testReceipt(TEST_TX_HASH));
    expect(await within(toastRegion()).findByText("Transaction confirmed (1 of 2)")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrew 0.25 ETH.")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(within(toastRegion()).getByText("Transaction confirmed (1 of 2)")).toBeInTheDocument();

    secondCheck.resolve({ status: "ok" });
    expect(await within(toastRegion()).findByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrew 0.5 ETH in total.")).toBeInTheDocument();
    expect(toastsShown()).toHaveLength(1);
    expect(within(toastRegion()).getByRole("link")).toHaveAttribute("href", expect.stringContaining(TEST_REPLACEMENT_TX_HASH) as string);
    expect(vi.mocked(writeContract)).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    await waitFor(() => {
      expect(toastsShown()).toHaveLength(0);
    });
  });

  it("after a withdrawal that stopped part way, shows the remaining amount and its button, not what was withdrawn", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT, [TEST_SENT, [{ phase: "pending" }, { phase: "rejected" }]]);
    const { container } = await renderReads([{ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, REMAINING]);
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    await waitFor(() => {
      expect(writes.fake?.executions).toHaveLength(1);
    });
    expect(await screen.findByText(/\(2 of 2\)$/)).toBeInTheDocument();

    await nextRead(user);

    expect(await screen.findByRole("button", { name: "Withdraw 0.25 ETH" })).toBeInTheDocument();
    expect(container).toHaveTextContent(withdrawEligible("answer"));
    expect(container).not.toHaveTextContent(/You withdrew/);
  });

  it("an emptied panel read for another account explains why there is nothing, not what the first account withdrew", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const wallet = await createConnectedTestWallet();
    const { container } = await renderReads([{ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, WITHDRAWN], wallet);
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    await nextRead(user);
    expect(await screen.findByText("You withdrew 0.5 ETH.")).toBeInTheDocument();

    act(() => {
      wallet.changeAccount(TEST_WALLET_SECOND_ACCOUNT);
    });

    await waitFor(() => {
      expect(container).toHaveTextContent(NOTHING);
    });
    expect(container).not.toHaveTextContent(/You withdrew/);
  });
});

describe("AppealSection: warning for an account a low-gas transfer cannot reach", () => {
  const WARNING_BODY =
    "Refunds and rewards may not reach this account because of its smart-wallet code. Regular accounts receive them. If your wallet can switch this account back to a regular account, do that before you withdraw.";
  const FAQ_URL = "https://docs.kleros.io/welcome/faq#can-i-use-a-smart-contract-account-to-stake-in-the-court";
  const DELEGATION = "0xef01007702cb554e6bfb442cb743a7df23154544a7176c";
  const WITHDRAWN: AppealPanel = { kind: "withdraw", state: { status: "nothing" }, noun: "answer" };
  const SINGLE_WITHDRAW: WithdrawState = {
    status: "available",
    beneficiary: TEST_WALLET_ADDRESS,
    total: ETH / 4n,
    items: [{ dialect: "idr-v2", ruling: 1n, amount: ETH / 4n }],
  };

  /** The connected account's code, and the payout probe's answer for it. */
  function accountRpc(code: string, probe: () => unknown = () => "0x"): Mock<RpcHandler> {
    return vi.fn<RpcHandler>(({ method }) => {
      if (method === "eth_getCode") return code;
      if (method === "eth_call") return probe();
      throw new Error(`unexpected ${method}`);
    });
  }

  const cannotReceive = () =>
    accountRpc(DELEGATION, () => {
      throw Object.assign(new Error("execution reverted"), { code: 3 });
    });

  const notFlagged: readonly (readonly [string, () => Mock<RpcHandler>, string])[] = [
    ["a delegated account that receives", () => accountRpc(DELEGATION), "eth_call"],
    [
      "a delegated account whose check could not tell",
      () =>
        accountRpc(DELEGATION, () => {
          throw Object.assign(new Error("invalid argument 2: too many arguments, want at most 2"), { code: -32602 });
        }),
      "eth_call",
    ],
    ["an account without code", () => accountRpc("0x"), "eth_getCode"],
    ["a contract wallet", () => accountRpc("0x6080604052"), "eth_getCode"],
  ];

  /** Waits for the account's last read, `method`, and for its answer to reach the section. */
  async function readsSettled(rpc: Mock<RpcHandler>, method: string): Promise<void> {
    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ method }));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }

  function warning(): HTMLElement {
    return screen.getByRole("region", { name: "Payout warning" });
  }

  function isBefore(first: Element, second: Element): boolean {
    return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  async function expectWarningAbove(heading: string): Promise<void> {
    const region = await screen.findByRole("region", { name: "Payout warning" });
    expect(within(region).getByText("Warning")).toBeInTheDocument();
    expect(within(region).getByText(WARNING_BODY)).toBeInTheDocument();
    expect(within(region).getByRole("link", { name: "Learn more" })).toHaveAttribute("href", FAQ_URL);
    expect(within(region).queryByRole("button")).toBeNull();
    expect(isBefore(region, screen.getByRole("heading", { name: heading }))).toBe(true);
  }

  it("opens the section above the Fund cards, with a Learn more link and no way to dismiss it", async () => {
    await renderSection(caseDispute(crowdfunding()), { deps: createTestDeps({ rpc: cannotReceive() }) });
    await expectWarningAbove("Appeal the decision");
  });

  it("opens the Withdraw panel while there is something to withdraw", async () => {
    await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }), { deps: createTestDeps({ rpc: cannotReceive() }) });
    await expectWarningAbove("Withdraw crowdfunding rewards and refunds");
  });

  it("stays beside the withdrawn line once that account withdrew everything, and the line and the toast say the withdrawal was sent", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const deps = createTestDeps({ rpc: cannotReceive() });
    const { container } = await renderReads([{ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, WITHDRAWN], undefined, deps);
    await screen.findByRole("region", { name: "Payout warning" });
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    expect(await within(toastRegion()).findByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();

    await nextRead(user);

    expect(await within(container).findByText("Withdrawal of 0.5 ETH sent.")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrawals of 0.5 ETH sent.")).toBeInTheDocument();
    expect(isBefore(warning(), within(container).getByText("Withdrawal of 0.5 ETH sent."))).toBe(true);
    expect(container).not.toHaveTextContent(/You withdrew|Withdrew/);
  });

  it("a withdrawal in one transaction says in the line and the toast that it was sent", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const deps = createTestDeps({ rpc: cannotReceive() });
    const { container } = await renderReads([{ kind: "withdraw", state: SINGLE_WITHDRAW, noun: "answer" }, WITHDRAWN], undefined, deps);
    await screen.findByRole("region", { name: "Payout warning" });
    await user.click(screen.getByRole("button", { name: "Withdraw 0.25 ETH" }));
    expect(await within(toastRegion()).findByText("Transaction confirmed")).toBeInTheDocument();

    await nextRead(user);

    expect(await within(container).findByText("Withdrawal of 0.25 ETH sent.")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrawal of 0.25 ETH sent.")).toBeInTheDocument();
    expect(warning()).toBeInTheDocument();
  });

  it.each([
    ["one transaction", SINGLE_WITHDRAW, "Withdraw 0.25 ETH", "Withdrawal of 0.25 ETH sent.", "Withdrawal of 0.25 ETH sent."],
    ["several transactions", AVAILABLE_WITHDRAW, "Withdraw 0.5 ETH", "Withdrawal of 0.5 ETH sent.", "Withdrawals of 0.5 ETH sent."],
  ])("a withdrawal in %s pressed before the check finds that the account cannot receive still ends with a toast saying it was sent", async (_case, state, button, line, toast) => {
    const user = userEvent.setup();
    const held = heldWriteController([{ phase: "pending" }, { phase: "submitted", hash: TEST_TX_HASH, explorerUrl: null }]);
    writes.fake = held;
    let revert: () => void = () => undefined;
    const verdict = new Promise<never>((_resolve, reject) => {
      revert = () => {
        reject(Object.assign(new Error("execution reverted"), { code: 3 }));
      };
    });
    const rpc = accountRpc(DELEGATION, () => verdict);
    const { container } = await renderReads([{ kind: "withdraw", state, noun: "answer" }, WITHDRAWN], undefined, createTestDeps({ rpc }));
    await readsSettled(rpc, "eth_call");
    expect(screen.queryByRole("region", { name: "Payout warning" })).toBeNull();
    await user.click(screen.getByRole("button", { name: button }));
    await waitFor(() => {
      expect(held.executions).toHaveLength(1);
    });

    revert();
    await screen.findByRole("region", { name: "Payout warning" });
    held.release([TEST_MINED]);
    expect(await within(toastRegion()).findByText(toast)).toBeInTheDocument();

    await nextRead(user);

    expect(await within(container).findByText(line)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/You withdrew|Withdrew/);
  });

  it.each(notFlagged)("is never shown above the Fund cards for %s", async (_case, rpcOf, lastRead) => {
    const rpc = rpcOf();
    const deps = createTestDeps({ rpc });
    await renderSection(caseDispute(crowdfunding()), { deps });
    await readsSettled(rpc, lastRead);
    expect(screen.queryByRole("region", { name: "Payout warning" })).toBeNull();
    expect(screen.queryByText(WARNING_BODY)).toBeNull();
  });

  it.each(notFlagged)("is never shown in the Withdraw panel for %s", async (_case, rpcOf, lastRead) => {
    const rpc = rpcOf();
    await renderSection(caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }), { deps: createTestDeps({ rpc }) });
    await readsSettled(rpc, lastRead);
    expect(screen.queryByText(WARNING_BODY)).toBeNull();
  });

  it.each([
    ["with nothing to withdraw", caseDispute(WITHDRAWN)],
    ["for an Escrow V1 appeal", escrowDispute()],
  ])("is never shown %s, even for an account that cannot receive", async (_case, dispute) => {
    const rpc = cannotReceive();
    await renderSection(dispute, { deps: createTestDeps({ rpc }) });
    await readsSettled(rpc, "eth_call");
    expect(screen.queryByText(WARNING_BODY)).toBeNull();
  });

  it.each(notFlagged)("after a withdrawal by %s, the line and the toast keep saying what was withdrawn", async (_case, rpcOf, lastRead) => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const rpc = rpcOf();
    const { container } = await renderReads([{ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }, WITHDRAWN], undefined, createTestDeps({ rpc }));
    await readsSettled(rpc, lastRead);
    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    expect(await within(toastRegion()).findByText("Transaction confirmed (2 of 2)")).toBeInTheDocument();

    await nextRead(user);

    expect(await within(container).findByText("You withdrew 0.5 ETH.")).toBeInTheDocument();
    expect(within(toastRegion()).getByText("Withdrew 0.5 ETH in total.")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/sent\./);
    expect(screen.queryByText(WARNING_BODY)).toBeNull();
  });
});

describe("AppealSection: wallet on another chain", () => {
  it.each([
    ["Fund", caseDispute(crowdfunding()), "Fund No", "Wrong network"],
    ["the Escrow V1 appeal", escrowDispute(), "Appeal - 1 ETH", "Wrong network"],
    ["Withdraw", caseDispute({ kind: "withdraw", state: AVAILABLE_WITHDRAW, noun: "answer" }), "Withdraw 0.5 ETH", "Wrong network (1 of 2)"],
  ])("while the wallet's switch to the page chain waits, %s is refused in a toast, sends nothing and shows the waiting switch", async (_path, dispute, button, title) => {
    const user = userEvent.setup();
    const wallet = holdChainSwitches(createTestWallet({ chainId: 100 }));
    const panel = await renderSection(dispute, { wallet, connected: false });
    await act(() => wallet.connect());
    await user.click(within(panel).getByRole("button", { name: button }));
    expect(await within(toastRegion()).findByText(title)).toBeInTheDocument();
    expect(within(toastRegion()).getByText("A switch to Ethereum Mainnet is waiting in your wallet.")).toBeInTheDocument();
    expect(within(panel).queryByText(title)).toBeNull();
    expect(vi.mocked(writeContract)).not.toHaveBeenCalled();
  });
});
