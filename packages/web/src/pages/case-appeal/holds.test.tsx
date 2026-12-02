import {
  REGISTRY,
  buildAppealPanel,
  describeAppealRules,
  type AppealPanel,
  type CardFundingState,
  type Outcome,
  type RulingOptions,
  type VariableQuestionType,
  type WithdrawState,
} from "@dispute-resolver/core";
import { act, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, testChain, testFamily, testWriteContext } from "../../test/data";
import { TEST_SENT, TEST_WALLET_ADDRESS, createConnectedTestWallet, createTestWallet, fakeWriteController, holdsWrapper, type FakeWriteController } from "../../test/wallet";
import { AnswerField } from "./AnswerField";
import { APPEAL_COST_CHANGED_TITLE, APPEAL_COST_UNREAD_TITLE } from "./copy";
import { CrowdfundingPanel } from "./CrowdfundingPanel";
import { EscrowAppealPanel } from "./EscrowAppealPanel";
import { FundAction } from "./FundAction";
import type { AppealActions } from "./useAppealActions";
import { WithdrawPanel } from "./WithdrawPanel";

const writes = vi.hoisted((): { fake: FakeWriteController | null } => ({ fake: null }));

vi.mock("../../wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wallet")>();
  return { ...actual, useWriteSequence: () => (writes.fake ?? actual).useWriteSequence() };
});

const ETH = 10n ** 18n;
const CHAIN = testChain(1);
const APPEAL_START = 1_700_000_000;
/** Far ahead of the test clock: funding is open. */
const OPEN_END = 4_000_000_000;
/** Long past on the test clock: funding is closed. */
const CLOSED_END = APPEAL_START + 100;
const ACTIONS: AppealActions = { pageChainId: 1, context: testWriteContext(), refresh: () => Promise.resolve() };

/** A crowdfunding panel built by core, in the appeal period that ends at `end`. */
function crowdfunding(rulingOptions: RulingOptions, numberOfChoices: bigint, end: number): Extract<AppealPanel, { readonly kind: "crowdfunding" }> {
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
    appealInfo: { ok: true, value: { appealCost: ETH, appealPeriodStart: APPEAL_START, appealPeriodEnd: end } },
    multipliers: { ok: true, value: { winnerStakeMultiplier: 10_000n, loserStakeMultiplier: 20_000n, loserAppealPeriodMultiplier: 5_000n, denominator: 10_000n } },
    funding: { ok: true, value: { round: 0n, contributions: [], fundedRulings: [] } },
    withdraw: null,
  });
  if (panel.kind !== "crowdfunding") throw new Error(`expected crowdfunding, got ${panel.kind}`);
  return panel;
}

function renderPanel(rulingOptions: RulingOptions, numberOfChoices: bigint, end: number) {
  const { wrapper, held } = holdsWrapper(createTestWallet());
  render(<CrowdfundingPanel panel={crowdfunding(rulingOptions, numberOfChoices, end)} actions={ACTIONS} chain={CHAIN} />, { wrapper });
  return held;
}

function freeInputCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund a new answer" });
}

function composerCard(): HTMLElement {
  return screen.getByRole("listitem", { name: "Fund another combination" });
}

interface FieldProps {
  readonly type: VariableQuestionType;
  readonly fundingOpen: boolean;
  readonly mounted: boolean;
}

function Field({ type, fundingOpen, mounted }: FieldProps) {
  return mounted ? <AnswerField type={type} onChange={() => undefined} error={undefined} fundingOpen={fundingOpen} /> : null;
}

function renderAnswerField(type: VariableQuestionType, fundingOpen: boolean) {
  const { wrapper, held } = holdsWrapper(createTestWallet());
  const view = render(<Field type={type} fundingOpen={fundingOpen} mounted />, { wrapper });
  return {
    held,
    rerender: (open: boolean, mounted = true) => {
      view.rerender(<Field type={type} fundingOpen={open} mounted={mounted} />);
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

beforeEach(() => {
  writes.fake = null;
});

describe("appeal holds", () => {
  it.each<{ readonly read: Outcome<bigint>; readonly title: string }>([
    { read: { ok: true, value: 2n * ETH }, title: APPEAL_COST_CHANGED_TITLE },
    { read: { ok: false, error: { code: "rpc-error", message: "The node is down." } }, title: APPEAL_COST_UNREAD_TITLE },
  ])("the escrow Appeal holds the page from the press through its cost read into its notice ($title), until the page reads a cost of its own", async ({ read, title }) => {
    const user = userEvent.setup();
    const cost = deferred<Outcome<bigint>>();
    const actions: AppealActions = { ...ACTIONS, context: testWriteContext({ readAppealCost: () => cost.promise }) };
    const { wrapper, held } = holdsWrapper(await createConnectedTestWallet());
    const panel = (appealCost: bigint) => <EscrowAppealPanel appealCost={appealCost} deadline={OPEN_END} actions={actions} chain={CHAIN} />;
    const view = render(panel(ETH), { wrapper });
    expect(held()).toBe(false);

    await user.click(screen.getByRole("button", { name: /^Appeal/ }));
    expect(held()).toBe(true);
    await act(async () => {
      cost.resolve(read);
      // The press has run to its end, and the page has not rendered the notice yet.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByText(title)).toBeNull();
      expect(held()).toBe(true);
    });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(held()).toBe(true);

    view.rerender(panel(3n * ETH));
    expect(screen.queryByText(title)).toBeNull();
    expect(held()).toBe(false);
  });

  it("the line saying what was withdrawn holds the page while it shows", async () => {
    const user = userEvent.setup();
    writes.fake = fakeWriteController(TEST_SENT);
    const available: WithdrawState = { status: "available", beneficiary: TEST_WALLET_ADDRESS, total: ETH / 2n, items: [{ dialect: "idr-v2", ruling: 1n, amount: ETH / 2n }] };
    function Withdrawing() {
      const [state, setState] = useState<WithdrawState>(available);
      const actions: AppealActions = {
        ...ACTIONS,
        refresh: () => {
          setState({ status: "nothing" });
          return Promise.resolve();
        },
      };
      return <WithdrawPanel state={state} noun="answer" executed={false} actions={actions} chain={CHAIN} />;
    }
    const { wrapper, held } = holdsWrapper(await createConnectedTestWallet());
    render(<Withdrawing />, { wrapper });
    expect(held()).toBe(false);

    await user.click(screen.getByRole("button", { name: "Withdraw 0.5 ETH" }));
    expect(await screen.findByText("You withdrew 0.5 ETH.")).toBeInTheDocument();
    expect(held()).toBe(true);
  });

  it("a contribution typed on a card still open holds the page until it is emptied or the card closes", async () => {
    const user = userEvent.setup();
    const { wrapper, held } = holdsWrapper(createTestWallet());
    const fund = (state: CardFundingState) => <FundAction subject="Yes" answer="Yes" code={1n} suggested={ETH} deadline={OPEN_END} state={state} actions={ACTIONS} chain={CHAIN} />;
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
  });

  it("a typed answer holds the page while the card still takes funding, keyed on the field's own text", async () => {
    const user = userEvent.setup();
    const { held, rerender } = renderAnswerField("uint", true);
    const field = screen.getByRole("textbox", { name: /^Answer/ });
    await user.type(field, "12");
    expect(held()).toBe(true);
    await user.clear(field);
    expect(held()).toBe(false);

    await user.type(field, "12");
    rerender(false);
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

  it("the date field's open calendar holds the page until it closes, or until the field unmounts with it open", async () => {
    const user = userEvent.setup();
    const { held, rerender } = renderAnswerField("datetime", false);
    await user.click(screen.getByRole("button", { name: /calendar/i }));
    await screen.findByRole("dialog");
    expect(held()).toBe(true);
    await user.keyboard("{Escape}");
    expect(held()).toBe(false);

    await user.click(screen.getByRole("button", { name: /calendar/i }));
    await screen.findByRole("dialog");
    expect(held()).toBe(true);
    rerender(false, false);
    expect(held()).toBe(false);
  });

  it("an answer typed into the new-answer card holds the page while that card takes funding", async () => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "uint", precision: 0 }, 2n ** 256n - 1n, OPEN_END);
    await user.type(within(freeInputCard()).getByRole("textbox", { name: /^Answer/ }), "25");
    expect(held()).toBe(true);
  });

  it("an answer typed into a new-answer card whose funding closed does not hold the page", async () => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "uint", precision: 0 }, 2n ** 256n - 1n, CLOSED_END);
    const field = within(freeInputCard()).getByRole("textbox", { name: /^Answer/ });
    await user.type(field, "25");
    expect(field).toHaveValue("25");
    expect(held()).toBe(false);
  });

  it("a combination ticked on a card still open holds the page until every tick is cleared", async () => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, 32n, OPEN_END);
    const option = within(composerCard()).getByRole("checkbox", { name: "B" });
    await user.click(option);
    expect(held()).toBe(true);
    await user.click(option);
    expect(held()).toBe(false);
  });

  it("a combination ticked on a card whose funding closed does not hold the page", async () => {
    const user = userEvent.setup();
    const held = renderPanel({ type: "multiple-select", titles: ["A", "B", "C", "D", "E"] }, 32n, CLOSED_END);
    const option = within(composerCard()).getByRole("checkbox", { name: "B" });
    await user.click(option);
    expect(option).toBeChecked();
    expect(held()).toBe(false);
  });
});
