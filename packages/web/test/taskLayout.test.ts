import { describe, expect, test } from "bun:test";
import { atLogBottom, FOLLOW_BOTTOM_PX, stackedLayout, visibleBox } from "../src/taskLayout";

describe("atLogBottom", () => {
  // A log 1000px tall in a 200px window: scrolled to the end, scrollTop is 800.
  const SCROLL_HEIGHT = 1000;
  const CLIENT_HEIGHT = 200;

  test("a reader at the end of the log follows the newest message", () => {
    expect(atLogBottom(800, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(true);
    // Still at the end after the last message: nothing to scroll.
    expect(atLogBottom(780, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(true);
  });

  test("a reader who scrolled up to an older message is not pulled back down", () => {
    expect(atLogBottom(300, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(false);
    expect(atLogBottom(0, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(false);
  });

  test("just inside the threshold follows, just outside it does not", () => {
    // The distance from the end is scrollHeight - scrollTop - clientHeight, so the edge sits
    // FOLLOW_BOTTOM_PX above the maximum scroll position.
    const atEdge = SCROLL_HEIGHT - CLIENT_HEIGHT - FOLLOW_BOTTOM_PX;
    expect(atLogBottom(atEdge + 1, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(true);
    expect(atLogBottom(atEdge - 1, SCROLL_HEIGHT, CLIENT_HEIGHT)).toBe(false);
  });

  test("when the content shrinks (a message collapses) a reader the browser clamped to the new end is still at the end", () => {
    // Less content, the same window: the browser clamps the scroll position to the new maximum and fires
    // scroll; that recomputation must still say "at the end", so the reader keeps following.
    const shorter = 700;
    const clampedTop = shorter - CLIENT_HEIGHT;
    expect(atLogBottom(clampedTop, shorter, CLIENT_HEIGHT)).toBe(true);
  });

  test("a reader away from the end stays away from it when the content shrinks", () => {
    // Scrolled up 500 from the end before the shrink; the position is not clamped, so they keep it.
    expect(atLogBottom(200, 700, CLIENT_HEIGHT)).toBe(false);
  });

  test("a keyboard that shrinks the window leaves an at-the-end reader above the end until the observer follows", () => {
    // The keyboard shrinks the log's window (clientHeight 200 -> 80), not its content (1000 stays). The
    // old position (800) is still a valid one, so nothing scrolls and no scroll event fires: the reader
    // is now 120px above the end, and only the resize observer (TaskView) scrolls them to the new maximum.
    expect(atLogBottom(800, SCROLL_HEIGHT, 80)).toBe(false);
    expect(atLogBottom(920, SCROLL_HEIGHT, 80)).toBe(true);
    // A reader who had scrolled up is not moved: they keep their position and stay away from the end.
    expect(atLogBottom(300, SCROLL_HEIGHT, 80)).toBe(false);
  });
});

describe("visibleBox", () => {
  // A phone whose layout viewport is 915px tall, as `window.innerHeight` reports it.
  const LAYOUT = 915;

  test("a keyboard that covers only the bottom of the window shrinks the page to what is left", () => {
    // The browser did not resize the layout viewport (no `resizes-content`), so `100dvh` would still be
    // the full 915px and the composer would sit behind the keyboard.
    expect(visibleBox(352.4, 0, 1, LAYOUT)).toEqual({ height: 352, offsetTop: 0 });
  });

  test("follows the view when the browser panned it down to show the focused field", () => {
    // A page sized to 350 but left at the layout's top would sit 120px above the keyboard.
    expect(visibleBox(350, 120, 1, LAYOUT)).toEqual({ height: 350, offsetTop: 120 });
  });

  test("an offset that is not a number is not followed either", () => {
    expect(visibleBox(350, -40, 1, LAYOUT)).toEqual({ height: 350, offsetTop: 0 });
    expect(visibleBox(350, Number.NaN, 1, LAYOUT)).toEqual({ height: 350, offsetTop: 0 });
    expect(visibleBox(350, Number.POSITIVE_INFINITY, 1, LAYOUT)).toEqual({ height: 350, offsetTop: 0 });
  });

  test("without a keyboard the page keeps its default layout, so the browser's resized layout is not shrunk twice", () => {
    // `interactive-widget=resizes-content`: the layout viewport itself shrank to the visible area, and
    // `100dvh` already is it; the visual viewport is that layout, whole.
    expect(visibleBox(615, 0, 1, 615)).toBeNull();
    expect(visibleBox(915, 0, 1, LAYOUT)).toBeNull();
    // A desktop window, and a visual viewport a rounding error larger than the layout.
    expect(visibleBox(915.6, 0, 1, LAYOUT)).toBeNull();
  });

  test("falls back to the page's default layout without a visual viewport or a usable height", () => {
    // Desktop browsers without visualViewport, and heights that are not positive numbers.
    expect(visibleBox(undefined, undefined, undefined, undefined)).toBeNull();
    expect(visibleBox(null, null, 1, LAYOUT)).toBeNull();
    expect(visibleBox(0, 0, 1, LAYOUT)).toBeNull();
    expect(visibleBox(-300, 0, 1, LAYOUT)).toBeNull();
    expect(visibleBox(Number.NaN, 0, 1, LAYOUT)).toBeNull();
    expect(visibleBox(Number.POSITIVE_INFINITY, 0, 1, LAYOUT)).toBeNull();
    expect(visibleBox(350, 0, 1, undefined)).toBeNull();
    expect(visibleBox(350, 0, 1, 0)).toBeNull();
    expect(visibleBox(350, 0, 1, Number.NaN)).toBeNull();
  });

  test("pinch zoom alone is not a keyboard: the page is neither resized nor moved while the reader pans", () => {
    // Zoomed in, the visual viewport shows layoutHeight / scale layout px: 610 of a 915px page at 1.5.
    // That is the whole zoomed layout viewport, with room for the keyboard nowhere: the page keeps its
    // default layout, and the reader pans over it as over any page.
    expect(visibleBox(610, 0, 1.5, LAYOUT)).toBeNull();
    expect(visibleBox(610, 305, 1.5, LAYOUT)).toBeNull();
    expect(visibleBox(457.5, 0, 2, LAYOUT)).toBeNull();
    // A pixel off is rounding, not a keyboard.
    expect(visibleBox(609.2, 0, 1.5, LAYOUT)).toBeNull();
  });

  test("a slight pinch zoom is not a keyboard either: the page is neither resized nor moved", () => {
    // The visual height is already in scaled px, so a small zoom reports only a little less than the
    // layout height with no keyboard anywhere: 910.4 of a 915px page at 1.005, 906 at 1.01. That is the
    // whole zoomed layout viewport (layoutHeight / scale), and the page must keep its default layout
    // instead of shrinking and shifting under the reader's fingers while they pan.
    for (const scale of [1.005, 1.009, 1.01]) {
      const zoomedLayout = LAYOUT / scale;
      expect(zoomedLayout).toBeLessThan(LAYOUT - 1);
      expect(visibleBox(zoomedLayout, 0, scale, LAYOUT)).toBeNull();
      expect(visibleBox(zoomedLayout, 40, scale, LAYOUT)).toBeNull();
    }
    // A pixel off is rounding, not a keyboard.
    expect(visibleBox(LAYOUT / 1.005 - 0.8, 0, 1.005, LAYOUT)).toBeNull();
  });

  test("a keyboard under a slight pinch zoom still lifts the composer above it, following the pan", () => {
    // 400 is well below the 910 layout px the 1.005-zoomed viewport shows: a keyboard. The zoom is within
    // the tolerance, so the browser's pan is followed as on an unzoomed page.
    expect(visibleBox(400, 120, 1.005, LAYOUT)).toEqual({ height: 400, offsetTop: 120 });
    expect(visibleBox(400, 120, 1.01, LAYOUT)).toEqual({ height: 400, offsetTop: 120 });
    // Just past the tolerance the pan is the reader's: the page follows the keyboard's height only.
    expect(visibleBox(400, 120, 1.02, LAYOUT)).toEqual({ height: 400, offsetTop: null });
  });

  test("a keyboard under a zoomed page still lifts the composer above it, without following the pan", () => {
    // The window above the keyboard shows 400 of the 610 layout px the zoomed layout viewport is tall.
    expect(visibleBox(400, 120, 1.5, LAYOUT)).toEqual({ height: 400, offsetTop: null });
    expect(visibleBox(400, 0, 2, LAYOUT)).toEqual({ height: 400, offsetTop: null });
  });

  test("rounding noise in the zoom factor is not a zoom", () => {
    expect(visibleBox(400, 0, 1.001, LAYOUT)).toEqual({ height: 400, offsetTop: 0 });
    expect(visibleBox(400, 0, 1.01, LAYOUT)).toEqual({ height: 400, offsetTop: 0 });
  });

  test("an unknown zoom factor does not hide the keyboard's height", () => {
    expect(visibleBox(333, 0, undefined, LAYOUT)).toEqual({ height: 333, offsetTop: 0 });
    expect(visibleBox(333, 0, null, LAYOUT)).toEqual({ height: 333, offsetTop: 0 });
    expect(visibleBox(333, 0, Number.NaN, LAYOUT)).toEqual({ height: 333, offsetTop: 0 });
  });
});

describe("stackedLayout", () => {
  // The pieces the task page is made of, as laid out at 375px wide: the composer is a three-row textarea
  // (3 lines of 14px text at the 1.45 line height, 10px padding, 2px border: 73px), an 8px gap, the 32px
  // Send row, 16px padding and a 1px border. Its cap (`max(73px, 20% of the visible height)`) never takes
  // it below the three rows, so the composer is the same at every visible height; the larger drafts below
  // stand for a browser or platform that sizes the field taller.
  const BAR = 48;
  const COMPOSER = 130;
  const CAPPED_COMPOSER = COMPOSER;
  const LONG_HEADER = 95;
  const TALL_DETAILS = 400;
  /** The log's padding above and below, which is part of its height but not of its text. */
  const LOG_PADDING = 24;
  const LINE = 14 * 1.45;

  test("nothing to lay out without a usable visible height", () => {
    expect(stackedLayout({ visible: null, bar: BAR, header: 0, composer: 0, details: 0 })).toBeNull();
    expect(stackedLayout({ visible: 0, bar: BAR, header: 0, composer: 0, details: 0 })).toBeNull();
    expect(stackedLayout({ visible: Number.NaN, bar: BAR, header: 0, composer: 0, details: 0 })).toBeNull();
  });

  test("with room to spare every piece keeps its natural height and the log takes the rest", () => {
    const layout = stackedLayout({ visible: 667, bar: BAR, header: 70, composer: COMPOSER, details: 150 })!;
    expect(layout.header).toBe(70);
    expect(layout.details).toBe(150);
    expect(layout.log).toBe(667 - BAR - 70 - COMPOSER - 150);
  });

  test("a short header leaves the details pane the room it does not use, short of the log's own share", () => {
    // The pane may grow past its own share into what the header left, but the log keeps the share it is
    // guaranteed, so a 300px pane does not get all of its height here.
    const layout = stackedLayout({ visible: 667, bar: BAR, header: 40, composer: COMPOSER, details: 300 })!;
    expect(layout.header).toBe(40);
    expect(layout.details).toBeGreaterThan(150);
    expect(layout.details).toBeLessThan(300);
    expect(layout.log / (667 - BAR - COMPOSER)).toBeCloseTo(0.35, 6);
  });

  test("the pieces always fill the page exactly, whatever their natural heights", () => {
    // The layout never hands out more than the page has (the composer pushed below the fold) nor less
    // (a gap under the composer), at any visible height, draft length or content height.
    for (const visible of [320, 400, 667, 900]) {
      for (const composer of [70, COMPOSER, 160, 230, 300]) {
        for (const [header, details] of [[0, 0], [0, 400], [60, 0], [LONG_HEADER, TALL_DETAILS], [10, 10], [53, 53]]) {
          const layout = stackedLayout({ visible, bar: BAR, header, composer, details });
          if (layout === null) throw new Error("null layout");
          const page = BAR + composer + layout.header + layout.details + layout.log;
          // The composer is never shrunk, so only it can overflow a page shorter than it is; otherwise the
          // pieces fill the page to the pixel, with no gap under the composer.
          expect(page).toBeCloseTo(Math.max(visible, BAR + composer), 6);
          expect(layout.header).toBeGreaterThanOrEqual(0);
          expect(layout.details).toBeGreaterThanOrEqual(0);
          expect(layout.log).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  test("at 320px visible a long title, a tall details pane and a draft at its cap keep each pane a control row with its ring clear", () => {
    // The case the percentage caps failed: the two panes took the page between them and the log got
    // nothing. The minimums (three lines for the log, one control row per pane) do not all fit here
    // (191px for 142px), so the log gives way first and the panes keep their row.
    const layout = stackedLayout({ visible: 320, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    const rest = 320 - BAR - CAPPED_COMPOSER;
    // A pane's scroll box (overflow: auto) clips at its padding edge: the padding does not keep a focused
    // control's 4px ring clear, `scroll-padding: 4px` does, and that needs a scroll box of a 32px row with
    // 4px above and below it: 40px, plus the box's two 1px borders. The old equal-fraction scaling left
    // 39px here, which cut the ring.
    const ROW_WITH_RING = 4 + 32 + 4 + 2;
    expect(layout.header).toBeGreaterThanOrEqual(ROW_WITH_RING);
    expect(layout.details).toBeGreaterThanOrEqual(ROW_WITH_RING);
    // The log gives way, but keeps more than a line of messages, and the pieces still fill the page.
    expect(layout.log - LOG_PADDING).toBeGreaterThanOrEqual(LINE);
    expect(320 - BAR - CAPPED_COMPOSER - layout.log - layout.header - layout.details).toBe(0);
    // Nothing of the shortage is hidden: the rest is split between the log and the two panes as it was
    // before, each above its own least.
    expect(layout.header + layout.details + layout.log).toBeCloseTo(rest, 6);
  });

  test("a pane never keeps more than its row at another's expense once the page has room again", () => {
    // Just above the boundary (rows and a line fit in 142px) the panes have their row; with room to spare
    // the equal shares come back and the panes grow past it, the log keeping its three lines.
    const atBoundary = stackedLayout({ visible: 320, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(atBoundary.header).toBe(43);
    const roomy = stackedLayout({ visible: 400, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(roomy.header).toBeGreaterThan(53);
    expect(roomy.log).toBeGreaterThanOrEqual(LOG_PADDING + 3 * LINE - 1e-6);
  });

  test("when the page cannot hold two rows and a line, every piece gives up the same fraction of its minimum", () => {
    // 48 + 130 fixed leave -18: nothing fits; the layout reports nothing rather than a negative height.
    const layout = stackedLayout({ visible: 160, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(layout).toEqual({ header: 0, details: 0, log: 0 });
    // Rows (86) and a line (44.3) do not fit in 97px: the rows are scaled with everything else, equally.
    const crushed = stackedLayout({ visible: 275, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(crushed.header).toBeCloseTo(crushed.details, 6);
    expect(crushed.header).toBeGreaterThan(0);
    expect(crushed.log).toBeGreaterThan(0);
    // A pane shorter than a row is never stretched to it.
    const tiny = stackedLayout({ visible: 400, bar: BAR, header: 10, composer: CAPPED_COMPOSER, details: 10 })!;
    expect(tiny.header).toBe(10);
    expect(tiny.details).toBe(10);
  });

  test("at 400px visible the same page keeps the log its three lines and the panes one row each", () => {
    const layout = stackedLayout({ visible: 400, bar: BAR, header: LONG_HEADER, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(layout.log).toBeGreaterThanOrEqual(LOG_PADDING + 3 * LINE - 1e-6);
    expect(layout.header).toBeGreaterThanOrEqual(53);
    expect(layout.details).toBeGreaterThanOrEqual(53);
    // What is left beyond the minimums is split evenly between the two panes.
    expect(layout.header).toBeCloseTo(layout.details, 6);
  });

  test("a long title never hides the details, and a tall pane never hides the actions", () => {
    // Each is bounded by its own share, so neither can take what the other needs.
    const layout = stackedLayout({ visible: 667, bar: BAR, header: LONG_HEADER, composer: COMPOSER, details: TALL_DETAILS })!;
    expect(layout.header).toBe(LONG_HEADER);
    expect(layout.details).toBeGreaterThan(0);
    expect(layout.details).toBeLessThan(TALL_DETAILS);
    const tallTitle = stackedLayout({ visible: 667, bar: BAR, header: 600, composer: COMPOSER, details: 60 })!;
    expect(tallTitle.details).toBe(60);
    expect(tallTitle.header).toBeLessThan(600);
  });

  test("the log keeps its share of what the fixed pieces leave on a tall page", () => {
    // Three lines are little on a tall page: the log keeps its share of the space left by the bar and
    // the composer when the panes would take more than their part.
    const layout = stackedLayout({ visible: 667, bar: BAR, header: LONG_HEADER, composer: COMPOSER, details: TALL_DETAILS })!;
    expect(layout.log / (667 - BAR - COMPOSER)).toBeCloseTo(0.35, 6);
  });

  test("a draft that grows to several lines never shrinks: the log and the panes give way", () => {
    const threeLines = stackedLayout({ visible: 400, bar: BAR, header: 70, composer: COMPOSER, details: 150 })!;
    const longDraft = stackedLayout({ visible: 400, bar: BAR, header: 70, composer: 160, details: 150 })!;
    expect(longDraft.header).toBeLessThanOrEqual(threeLines.header);
    expect(longDraft.details).toBeLessThanOrEqual(threeLines.details);
    // Checked against the real 160px composer, not the 118px one.
    expect(longDraft.log).toBeGreaterThan(0);
  });

  test("a pane with nothing in it claims no row: the space goes to the log", () => {
    const layout = stackedLayout({ visible: 320, bar: BAR, header: 0, composer: CAPPED_COMPOSER, details: TALL_DETAILS })!;
    expect(layout.header).toBe(0);
    // The details pane keeps its whole row now, and the log its three lines.
    expect(layout.details).toBeGreaterThanOrEqual(53);
    expect(layout.log).toBeGreaterThanOrEqual(LOG_PADDING + 3 * LINE - 1e-6);
  });

  test("a piece that is not laid out yet counts as nothing", () => {
    const layout = stackedLayout({ visible: 320, bar: BAR, header: Number.NaN, composer: 0, details: -10 })!;
    expect(layout).toEqual({ header: 0, details: 0, log: 320 - BAR });
  });
});
