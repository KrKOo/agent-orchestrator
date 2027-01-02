/**
 * Layout of the task page where the chat and the details pane are stacked (below 1024px), decided from
 * the heights the pieces actually have rather than from shares of the viewport: a soft keyboard, a long
 * title and a tall details pane all change them, and fixed percentages let the two of them take the
 * page between them with nothing left for the log.
 *
 * The order of precedence is the requirement itself:
 * 1. The composer (the draft and Send) is never shrunk: it keeps its full height.
 * 2. The log keeps a usable height (a few lines of messages, and its share of a tall page) and scrolls on
 *    its own.
 * 3. The header and the details pane keep one control row each when the page has room for it, so their
 *    actions can be reached by touch and keyboard with their focus rings inside their scroll boxes, and
 *    share what is left, each allowed its natural height when there is room for it and scrolling inside
 *    its share when there is not. Neither can take the whole remainder, so a long title never hides the
 *    details and a tall pane never hides the actions.
 *
 * The minimums are what the pieces ask for, never more than the page has. When they do not fit together
 * (a 320px page with a draft at its cap) the log gives way first, down to one line of messages: a control
 * row with its focus ring clear (`PANE_ROW`) is the one thing a pane cannot lose, since without it its
 * actions cannot be reached by keyboard with a visible focus. Only when the page cannot even hold the
 * two rows and a line does every piece give up the same fraction of its minimum, so none of them is
 * collapsed while another keeps its full height, and the pieces always sum to the page. A pane with
 * nothing in it claims no row.
 *
 * All sizes are CSS px. `visible` is the height the page is laid out in (the visual viewport's, see
 * `visibleBox`). Returns `null` when there is nothing to lay out yet (no usable height).
 */
export interface StackedLayout {
  /** The header's height: its natural height, or less so that the others fit. */
  header: number;
  /** The details pane's height: its natural height, or less so that the log keeps its share. */
  details: number;
  /** The log's height: what the page keeps for the messages after the fixed pieces. */
  log: number;
}

/** Lines of text the log keeps at the least, before the header and the details pane give up more than
 * their own minimum. The log's padding (`var(--space-3)` above and below, 24px) is part of its box. */
const LOG_MIN_LINES = 3;
/** The log's minimum: three lines of 14px text at the root line height of 1.45 (61px) and its padding. */
const LOG_MIN = 24 + LOG_MIN_LINES * 14 * 1.45;
/** Share of the space left by the fixed pieces that the log keeps at least on a tall page. */
const LOG_MIN_SHARE = 0.35;
/**
 * What the header and the details pane ask for at the least: one control row, a button (a 14px icon in a
 * 20px line, 5px padding and a 1px border above and below: 32px) with its 4px focus ring inside the box's
 * padding (`var(--space-2)` above and below in the stacked layout) and the box's 1px border:
 * 8 + 32 + 4 + 8 + 1 = 53. A pane gets this when the page has room for all the minimums; otherwise the
 * same fraction of it as the other pieces get of theirs (see the module comment).
 */
const PANE_MIN = 53;
/**
 * The least a pane keeps whenever the page can hold it: its scroll box (`overflow: auto`) clips at its
 * padding edge, so the box's padding does not keep a focused control's ring clear; `scroll-padding: 4px`
 * does, and it needs the scroll box to be as tall as a focused row with 4px above and below it:
 * 4 + 32 + 4 = 40, plus the box's two 1px borders = 42. The log gives way down to one line (see
 * `LOG_LINE`) before a pane is given less than this. One pixel more than the 42 it needs: layout rounds
 * in fractions, and a scroll box a pixel short clips the ring's last pixel.
 */
const PANE_ROW = 43;
/** One line of messages and the log's padding: what the log keeps before the panes lose their row. */
const LOG_LINE = 24 + 14 * 1.45;
/** Share of the space left by the fixed pieces and the log that each of the header and the details pane
 * may take at most, so neither starves the other. */
const PANE_MAX_SHARE = 0.5;

export function stackedLayout(sizes: {
  visible: number | null;
  /** The mobile bar above the page. */
  bar: number;
  /** The header at its natural height. */
  header: number;
  /** The composer at its natural height (draft and Send button). */
  composer: number;
  /** The details pane at its natural height. */
  details: number;
}): StackedLayout | null {
  const { visible, bar, header, composer, details } = sizes;
  if (visible === null || !Number.isFinite(visible) || visible <= 0) return null;
  // A measured size that is not a positive number (not laid out yet) counts as nothing.
  const size = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  // The fixed pieces first: the bar and the composer keep their heights whatever the viewport.
  const rest = Math.max(0, visible - size(bar) - size(composer));
  const naturalHeader = size(header);
  const naturalDetails = size(details);
  // What each piece needs at the least. The log keeps three lines, or its share of a tall page.
  const needs = [
    Math.max(LOG_MIN, rest * LOG_MIN_SHARE),
    naturalHeader > 0 ? PANE_MIN : 0,
    naturalDetails > 0 ? PANE_MIN : 0,
  ];
  const needed = needs[0] + needs[1] + needs[2];
  // The minimums never take more than the page has: when they do not fit, each takes the same fraction of
  // what it asked for (the same fraction of the page), so the pieces still fill it exactly and none of
  // them is left with nothing. Without a shortage every piece keeps its whole minimum.
  const fit = needed > rest ? rest / needed : 1;
  let logFloor = needs[0] * fit;
  let headerFloor = needs[1] * fit;
  let detailsFloor = needs[2] * fit;
  // A pane's scaled share may be less than a control row with its focus ring clear (`PANE_ROW`), which
  // cuts the ring of a button scrolled into view: the row is the one thing a pane cannot lose, since
  // without it its actions cannot be reached by keyboard with a visible focus. So whenever the page can
  // hold the rows and a line of messages, each pane keeps its row and the log gives way instead, down to
  // that line. Only below that does the scaling above stand.
  const headerRow = naturalHeader > 0 && headerFloor < PANE_ROW ? PANE_ROW : headerFloor;
  const detailsRow = naturalDetails > 0 && detailsFloor < PANE_ROW ? PANE_ROW : detailsFloor;
  if (headerRow + detailsRow + LOG_LINE <= rest) {
    headerFloor = headerRow;
    detailsFloor = detailsRow;
    logFloor = Math.min(needs[0], Math.max(LOG_LINE, rest - headerFloor - detailsFloor));
  }
  // The panes share what the log leaves, each up to its share so neither starves the other, and never
  // less than the row they were given above.
  const forPanes = rest - logFloor;
  const headerMax = Math.max(headerFloor, forPanes * PANE_MAX_SHARE);
  const detailsMax = Math.max(detailsFloor, forPanes * PANE_MAX_SHARE);
  const headerHeight = Math.min(naturalHeader, headerMax);
  const detailsHeight = Math.min(naturalDetails, detailsMax);
  // Whatever one does not use is free for the other, so a short header leaves the pane the room. Clamped at
  // zero: nothing is left to hand out when the two take their shares to the last rounding error.
  const spare = Math.max(0, forPanes - headerHeight - detailsHeight);
  const finalHeader = headerHeight + Math.min(spare, Math.max(0, naturalHeader - headerHeight));
  const finalDetails = detailsHeight + Math.min(spare, Math.max(0, naturalDetails - detailsHeight));
  // The log takes what the panes leave (`.task-log` is `flex: 1`), so the pieces always fill the page.
  // Clamped: the subtraction can land a rounding error below zero when the panes take all of it.
  return { header: finalHeader, details: finalDetails, log: Math.max(0, rest - finalHeader - finalDetails) };
}

/** How far from its end, in CSS px, the chat log still counts as scrolled to the newest message. */
export const FOLLOW_BOTTOM_PX = 40;

/**
 * Whether the chat log is scrolled to (near) its end, so that a new message or a change in the log's size
 * (a keyboard, a rotation, the details pane) may scroll it to the newest message. A reader who scrolled up
 * to an older message is never pulled back down: their position is left alone.
 *
 * `scrollTop`, `scrollHeight` and `clientHeight` are the log's, in CSS px.
 */
export function atLogBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight < FOLLOW_BOTTOM_PX;
}

/** The part of the layout viewport the task page is laid out in, in CSS px. */
export interface VisibleBox {
  height: number;
  /**
   * The box's top edge below the layout viewport's top: how far the browser panned the view. `null` when the
   * page must not follow the pan (see `visibleBox`).
   */
  offsetTop: number | null;
}

/**
 * Where the task page is laid out while a soft keyboard covers the bottom of the window: the visual
 * viewport, i.e. what the window shows once the keyboard is up and after the browser panned the view to
 * reveal the focused field. Unlike `100dvh` this holds whether or not the browser resized the layout
 * viewport for the keyboard (`interactive-widget=resizes-content`): when it did, the layout viewport is
 * the visible area already and this returns `null`, so the page keeps its default layout and is never
 * shrunk twice. The offset matters when the browser pans without scrolling (common with a keyboard): a
 * page sized to the viewport's height but left at the layout's top would then sit above the keyboard, away
 * from it, by that offset.
 *
 * Pinch zoom is not a keyboard: zoomed in, the visual viewport is a window onto the page that shows
 * `layoutHeight / scale` layout px, exactly the zoomed layout viewport, and the page keeps its default
 * layout (it is neither resized nor moved, so the reader pans over the page as on any other). That holds
 * for every scale above 1, however small: the visual height already reflects the scale, so it is compared
 * with the layout height over the reported scale, and only one that is shorter than that is a keyboard.
 * The keyboard is what makes the visual viewport shorter than the zoomed layout viewport, and it is what
 * the page is then laid out in, zoomed or not.
 *
 * Whether the page follows the browser's pan (`offsetTop`) is decided separately: it does so only while
 * the page is not zoomed, within a tolerance of 1.01 (a scale of 1.001 is rounding noise, not a reader
 * zooming in), since while zoomed the reader's pan and the browser's are one movement.
 *
 * `height` and `offsetTop` are the visual viewport's, in CSS px (its height is in the layout's own px: the
 * visible area over the zoom factor); `scale` its zoom factor; `layoutHeight` the layout viewport's
 * (`window.innerHeight`), in CSS px. Returns `null` when the page should keep its default layout.
 */
export function visibleBox(
  height: number | null | undefined,
  offsetTop: number | null | undefined,
  scale: number | null | undefined,
  layoutHeight: number | null | undefined,
): VisibleBox | null {
  if (
    height === null || height === undefined || !Number.isFinite(height) || height <= 0 ||
    layoutHeight === null || layoutHeight === undefined || !Number.isFinite(layoutHeight) || layoutHeight <= 0
  ) return null;
  const known = scale !== null && scale !== undefined && Number.isFinite(scale);
  // The zoomed layout viewport, and a little slack for its rounding: the visual viewport reports the
  // same height without a keyboard, and a pixel off is not one. Any scale above 1 counts, however
  // small: the visual height is already in scaled px, so a 1.005 pinch reports 910 of a 915px page
  // with no keyboard anywhere.
  const factor = known && scale > 1 ? scale : 1;
  const full = layoutHeight / factor;
  if (height >= full - 1) return null;
  // The pan is followed only while the page is not zoomed. A little tolerance here: a scale of 1.001 is
  // rounding noise, not a reader zooming in; an unknown scale (no zoom reported) is followed too.
  const zoomed = known && scale > 1.01;
  // A negative offset is nothing to follow (it would push the page under the top edge).
  const top = offsetTop !== null && offsetTop !== undefined && Number.isFinite(offsetTop) ? Math.max(0, offsetTop) : 0;
  return { height: Math.round(height), offsetTop: zoomed ? null : Math.round(top) };
}
