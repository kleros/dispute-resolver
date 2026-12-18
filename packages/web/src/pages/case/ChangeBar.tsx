import { Button } from "@kleros/ui-components-library";
import { useState } from "react";
import { Notice, PageStatus, usePageStatusCovered } from "../../ui";

interface ChangeBarProps {
  readonly title: string;
  readonly body: string;
  readonly onReload: () => void;
  readonly onDismiss: () => void;
}

/**
 * The library alert takes no action, so the controls sit in a track of their own over the alert's end. The alert (its
 * wrapper drops out of the layout) is a subgrid of the bar's tracks, so its text stops where the controls begin, whatever
 * their size. In a narrow bar, a small phone or large text, they move under the text instead.
 */
const BAR =
  "grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_auto] gap-2 sm:gap-4 *:first:contents @min-[22rem]:grid-cols-[auto_minmax(0,1fr)_auto] @min-[22rem]:grid-rows-[auto]";
const ALERT = "col-span-full row-span-full grid-cols-subgrid grid-rows-subgrid gap-2 px-3 py-3 sm:pt-4 sm:pb-5";
const ACTIONS =
  "col-start-2 row-start-2 flex flex-wrap gap-2 pr-3 pb-3 sm:pr-6 sm:pb-5 @min-[22rem]:col-start-3 @min-[22rem]:row-start-1 @min-[22rem]:flex-col @min-[22rem]:self-center @min-[22rem]:py-3 @min-[40rem]:flex-row";
/** Equal widths while stacked beside the text, and a narrower inset until they stand in a row. */
const BUTTON = "@min-[22rem]:w-full @min-[40rem]:w-auto @max-[40rem]:px-3";
/**
 * The library pads a small primary button in rem and a small secondary one in px, so under enlarged text Dismiss would keep
 * its height while its label grows out of it. This is Reload's padding less the border: the library's 5 px at 16 px text.
 */
const SECONDARY_BUTTON = `${BUTTON} py-[calc(0.375rem-1px)]`;
/** A later change swaps the text in place; the row's entrance is not replayed. */
const TEXT_SWAP =
  "[&_h2]:animate-[t-text-swap-in_var(--text-swap-dur)_var(--text-swap-ease)_backwards] [&_small]:animate-[t-text-swap-in_var(--text-swap-dur)_var(--text-swap-ease)_backwards] motion-reduce:[&_h2]:animate-none motion-reduce:[&_small]:animate-none";

/**
 * Main is a focus target only while it holds the focus: kept, it would take the focus of every press on the page's
 * background.
 */
function focusMain(): void {
  const main = document.querySelector("main");
  if (main === null) return;
  main.tabIndex = -1;
  main.addEventListener(
    "blur",
    () => {
      main.removeAttribute("tabindex");
    },
    { once: true },
  );
  main.focus({ preventScroll: true });
}

/** Shown in the frame's status slot, which stays in the window wherever the page is scrolled. */
export function ChangeBar({ title, body, onReload, onDismiss }: ChangeBarProps) {
  const [shown, setShown] = useState({ title, swaps: 0 });
  if (shown.title !== title) setShown({ title, swaps: shown.swaps + 1 });
  const covered = usePageStatusCovered();
  return (
    <PageStatus>
      <div className="@container">
        <div className={BAR}>
          <Notice key={shown.swaps} variant="warning" title={title} body={body} className={shown.swaps > 0 ? `${ALERT} ${TEXT_SWAP}` : ALERT} />
          <div className={ACTIONS}>
            <Button text="Reload" small excludeFromTabOrder={covered} onPress={onReload} className={BUTTON} />
            <Button
              text="Dismiss"
              variant="secondary"
              small
              excludeFromTabOrder={covered}
              onPress={({ target }) => {
                // Dismissing removes the button; the focus would fall back to the document.
                if (target === document.activeElement) focusMain();
                onDismiss();
              }}
              className={SECONDARY_BUTTON}
            />
          </div>
        </div>
      </div>
    </PageStatus>
  );
}
