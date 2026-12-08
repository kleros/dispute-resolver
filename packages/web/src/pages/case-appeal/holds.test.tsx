import {
  REGISTRY,
  buildAppealPanel,
  describeAppealRules,
  type AppealPanel,
  type CardFundingState,
  type Outcome,
  type RulingOptions,
  type VariableQuestionType,
} from "@dispute-resolver/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { deferred, testChain, testFamily, testWriteContext } from "../../test/data";
import { createConnectedTestWallet, createTestWallet, holdsWrapper } from "../../test/wallet";
import { AnswerField } from "./AnswerField";
import { APPEAL_COST_CHANGED_TITLE } from "./copy";
import { CrowdfundingPanel } from "./CrowdfundingPanel";
import { EscrowAppealPanel } from "./EscrowAppealPanel";
import { FundAction } from "./FundAction";
import type { AppealActions } from "./useAppealActions";

const ETH = 10n ** 18n;
const CHAIN = testChain(1);
const APPEAL_START = 1_700_000_000;
/** Far ahead of the test clock: funding is open. */
const OPEN_END = 4_000_000_000;
/** Long past on the test clock: funding is closed. */
const CLOSED_END = APPEAL_START + 100;
const ACTIONS: AppealActions = { pageChainId: 1, context: testWriteContext(), refresh: () => Promise.resolve() };

/** A crowdfunding panel built by core, with its appeal period ending at `appealPeriodEnd`. */
function crowdfunding(rulingOptions: RulingOptions, numberOfChoices: bigint, appealPeriodEnd: number): Extract<AppealPanel, { readonly kind: "crowdfunding" }> {
  const family = testFamily();
  const panel = buildAppealPanel({
    family,
    period: 3,
    rules: describeAppealRules(REGISTRY, family),
    override: undefined,
    rulingOptions,
    fallbackOutcomes: null,
    numberOfChoices,
    currentRuling: { ok: true, value: 1n },
    appealInfo: { ok: true, value: { appealCost: ETH, appealPeriodStart: APPEAL_START, appealPeriodEnd } },
    multipliers: { ok: true, value: { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n } },
    funding: { ok: true, value: { round: 0n, contributions: [], fundedRulings: [] } },
    withdraw: null,
  });
  if (panel.kind !== "crowdfunding") throw new Error(`expected crowdfunding, got ${panel.kind}`);
  return panel;
}

function renderPanel(rulingOptions: RulingOptions, numberOfChoices: bigint, appealPeriodEnd: number) {
  const { wrapper, held } = holdsWrapper(createTestWallet());
  render(<CrowdfundingPanel panel={crowdfunding(rulingOptions, numberOfChoices, appealPeriodEnd)} actions={ACTIONS} chain={CHAIN} />, { wrapper });
  return held;
}

const FUNDING = [
  { funding: "still open", end: OPEN_END, holds: true, effect: "holds the page" },
  { funding: "closed", end: CLOSED_END, holds: false, effect: "does not hold the page" },
] as const;

function freeInputCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund a new answer" });
}

function composerCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund another combination" });
}

function renderAnswerField(type: VariableQuestionType, fundingOpen: boolean) {
  const { wrapper, held } = holdsWrapper(createTestWallet());
  const field = (open: boolean) => <AnswerField type={type} onChange={() => undefined} error={undefined} fundingOpen={open} />;
  const view = render(field(fundingOpen), { wrapper });
  return {
    held,
    rerender: (open: boolean) => {
      view.rerender(field(open));
    },
    unmount: () => {
      view.rerender(null);
    },
  };
}

/** Types a date (MMDDYYYY) into the date field, from its month segment. */
async function typeDate(user: UserEvent, date: string): Promise<void> {
  const [month] = screen.getAllByRole("spinbutton", { name: /month/i });
  if (month === undefined) throw new Error("The date field has no month segment.");
  await user.click(month);
  await user.keyboard(date);
}

describe("appeal holds", () => {
  it("the escrow Appeal holds the page from the press through its cost read, even after the panel unmounts, and into its notice until the page reads a cost of its own", async () => {
    const user = userEvent.setup();
    let cost = deferred<Outcome<bigint>>();
    const actions: AppealActions = { ...ACTIONS, context: testWriteContext({ readAppealCost: () => cost.promise }) };
    const { wrapper, held } = holdsWrapper(await createConnectedTestWallet());
    const panel = (appealCost: bigint) => <EscrowAppealPanel appealCost={appealCost} deadline={OPEN_END} actions={actions} chain={CHAIN} />;
    const view = render(panel(ETH), { wrapper });
    expect(held()).toBe(false);

    await user.click(screen.getByRole("button", { name: /^Appeal/ }));
    expect(held()).toBe(true);
    await act(async () => {
      cost.resolve({ ok: true, value: 2n * ETH });
      // The press has run to its end, and the page has not rendered the notice yet.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByText(APPEAL_COST_CHANGED_TITLE)).toBeNull();
      expect(held()).toBe(true);
    });
    expect(screen.getByText(APPEAL_COST_CHANGED_TITLE)).toBeInTheDocument();
    expect(held()).toBe(true);

    view.rerender(panel(3n * ETH));
    expect(screen.queryByText(APPEAL_COST_CHANGED_TITLE)).toBeNull();
    expect(held()).toBe(false);

    cost = deferred<Outcome<bigint>>();
    await user.click(screen.getByRole("button", { name: /^Appeal/ }));
    view.rerender(null);
    expect(held()).toBe(true);
  });

  it("a contribution typed on a card still open holds the page until it is emptied, the card closes or nothing is left to fund on it", async () => {
    const user = userEvent.setup();
    const { wrapper, held } = holdsWrapper(createTestWallet());
    const fund = (state: CardFundingState, suggested = ETH) => <FundAction subject="Yes" answer="Yes" code={1n} suggested={suggested} deadline={OPEN_END} state={state} actions={ACTIONS} chain={CHAIN} />;
    const view = render(fund("open"), { wrapper });
    const field = screen.getByRole("textbox", { name: /Contribution/ });
    expect(held()).toBe(false);

    await user.clear(field);
    expect(held()).toBe(false);
    await user.type(field, "0.5");
    expect(held()).toBe(true);

    view.rerender(fund("closed"));
    expect(held()).toBe(false);
    view.rerender(fund("open"));
    expect(held()).toBe(true);

    view.rerender(fund("open", 0n));
    expect(held()).toBe(false);
    view.rerender(fund("open"));
    expect(held()).toBe(true);
  });

  it("a typed answer holds the page while the card still takes funding, keyed on the field's own text", async () => {
    const user = userEvent.setup();
    const { held } = renderAnswerField("uint", true);
    const field = screen.getByRole("textbox", { name: /^Answer/ });
    await user.type(field, "12");
    expect(held()).toBe(true);
    await user.clear(field);
    expect(held()).toBe(false);
  });

  it("a date in the answer field holds the page, even one before 1970 that funds no answer", async () => {
    const user = userEvent.setup();
    const { held, rerender } = renderAnswerField("datetime", true);
    expect(held()).toBe(false);
    await typeDate(user, "01011960");
    expect(held()).toBe(true);
    rerender(false);
    expect(held()).toBe(false);
  });

  it("the date field's open calendar holds the page until the field unmounts with it open", async () => {
    const user = userEvent.setup();
    const { held, unmount } = renderAnswerField("datetime", false);
    await user.click(screen.getByRole("button", { name: /calendar/i }));
    await screen.findByRole("dialog");
    expect(held()).toBe(true);
    unmount();
    expect(held()).toBe(false);
  });

  it.each(FUNDING)("an answer typed into a new-answer card whose funding is $funding $effect", async ({ end, holds }) => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "uint", precision: 0 }, 2n ** 256n - 1n, end);
    const field = within(freeInputCard()).getByRole("textbox", { name: /^Answer/ });
    await user.type(field, "25");
    expect(field).toHaveValue("25");
    expect(held()).toBe(holds);
  });

  it.each(FUNDING)("a combination ticked on a card whose funding is $funding $effect", async ({ end, holds }) => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, 32n, end);
    const option = within(composerCard()).getByRole("checkbox", { name: "B" });
    expect(held()).toBe(false);
    await user.click(option);
    expect(option).toBeChecked();
    expect(held()).toBe(holds);
  });
});
