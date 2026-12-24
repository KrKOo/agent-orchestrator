import { type ReactNode, useState } from "react";
import { CopyButton } from "../ui";
import { LongText } from "./LongText";

/** Text past either limit starts height-limited. */
const SHORT_LINES = 6;
const SHORT_CHARS = 500;

/** Whether `text` needs more room than the height-limited block has. */
function isLong(text: string): boolean {
  return text.length > SHORT_CHARS || text.split("\n", SHORT_LINES + 1).length > SHORT_LINES;
}

/**
 * A labelled text with a copy button; long text starts height-limited behind "Show all". `head` sits beside the
 * label, `children` replaces the default rendering of `text` (which is still what is copied).
 */
export function TextBlock({
  label,
  labelled = false,
  text,
  markdown = false,
  head,
  children,
}: {
  label: string;
  /** The label is already on screen beside the block: only name the controls with it. */
  labelled?: boolean;
  text: string;
  markdown?: boolean;
  head?: ReactNode;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const long = isLong(text);
  return (
    <div className="text-block">
      <div className="text-block-head">
        {!labelled && <strong className="small">{label}</strong>}
        {head}
        <span className="grow" />
        {long && (
          <button type="button" className="btn small" aria-expanded={expanded} aria-label={`${expanded ? "Show less" : "Show all"}: ${label}`} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show less" : "Show all"}
          </button>
        )}
        {text !== "" && <CopyButton value={text} title={`Copy: ${label}`} />}
      </div>
      {text === "" ? (
        <p className="muted small">(empty)</p>
      ) : (
        <div
          className={`text-block-body${long ? (expanded ? " expanded" : " clamped") : ""}`}
          // The expanded box scrolls, so the keyboard must be able to reach it.
          {...(long && expanded ? { tabIndex: 0, role: "group", "aria-label": label } : {})}
        >
          {children ?? <LongText text={text} markdown={markdown} />}
        </div>
      )}
    </div>
  );
}
