import { useState } from "react";
import { CopyControl } from "../ui";

const PREVIEW_CHARS = 120;
const EXPANDED_CHARS = 10_000;

/** Not the library's Button: it renders a `<p>`, and this sits inside inline text. */
const TOGGLE_CLASS =
  "rounded-base text-klerosUIComponentsPrimaryBlue underline underline-offset-2 hover:cursor-pointer hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-klerosUIComponentsPrimaryBlue";

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

interface UnverifiedValueProps {
  readonly value: string;
}

/** A stored value the app refused to link: shown in part as text and never in an attribute, since it can be any size. */
export function UnverifiedValue({ value }: UnverifiedValueProps) {
  const [expandedValue, setExpandedValue] = useState<string | null>(null);
  const expanded = expandedValue === value;
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-klerosUIComponentsSecondaryText">
      <CopyControl label="Copy link" content={value} layout="inline-flex min-w-0 max-w-full" copiableClassName="min-w-0 items-start">
        <span className="min-w-0 [overflow-wrap:anywhere]">{clip(value, expanded ? EXPANDED_CHARS : PREVIEW_CHARS)}</span>
      </CopyControl>
      {!expanded && value.length > PREVIEW_CHARS ? (
        <button
          type="button"
          className={TOGGLE_CLASS}
          onClick={() => {
            setExpandedValue(value);
          }}
        >
          Show full link
        </button>
      ) : null}
    </span>
  );
}
