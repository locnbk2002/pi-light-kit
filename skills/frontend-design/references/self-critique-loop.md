# Self-critique loop

Judge the rendered pixels, not the code. Code that "should" look good often does not.

## Render and capture

1. Run the bundled checker on Windows, macOS or Linux (Node 22+ and a local Chrome, Edge or
   Chromium; `CHROME_PATH`, then the shared `AK_BROWSER_EXECUTABLE_PATH`, override
   discovery (a shared path that is missing, a directory or not executable stops the run), and on macOS an installed Playwright
   Chromium Headless Shell is used before a GUI browser so batches do not flash a Dock
   icon; `--verbose` prints the browser it picked):

   ```bash
   node <skill-dir>/scripts/render-check.mjs index.html --expect-selector "#schedule" --out render-check
   ```

   Replace `#schedule` with a distinctive CSS selector in the main document, or
   use `--expect-title "River service"` for the exact document title. Without
   either marker the final URL must match the request. For an intended redirect
   supply a marker or pin the exact destination with `--expect-url`. All supplied
   expectations must match. URLs alone cannot identify a login wall served as 200.

   The checker accepts a file or a dev server URL, saves full-page screenshots at
   375×812, 768×1024 and 1440×900, and prints a text report per viewport: runtime
   errors, horizontal overflow, a squeezed main column, empty grid items, low text
   contrast, text runs that touch, clipped text, closed dialogs that still show, small
   touch targets, broken images and fonts, plus an outline of the large boxes with
   their positions. Exit 1 means defects were found. Exit 2 means verification
   could not finish. Read `render-report.json` for each viewport. A failed load,
   browser interstitial, HTTP error or mismatch yields `verified: false`. Ignore
   any older PNG and withhold scores for that viewport. If file access is blocked,
   retry the page over the project's local HTTP server.
2. Fix every ERROR and every WARN you cannot justify, then re-run until the report is
   clean. The report is the source of truth for layout; do not skip it because the
   code looks right.
3. Look at the screenshots when your environment accepts image input. If image input
   is unavailable or a screenshot read fails, do not stop the task: use the installed
   vision/analysis owner (see `visual-analysis.md`) if there is one, otherwise score
   the rubric from the report, the outline and the code, and mark visual items as
   unverified.
4. For product UI, also check one hover state, one open overlay and one empty or error
   state (open them in the page or through the project's browser automation).

If the checker cannot run (no Node 22 or no browser), use the environment's browser
automation or preview to capture the same viewports, and say which checks were skipped.

## Check a state change separately

Use a project test or the browser. Find a middle state from the start, go past
it and return. Compare the visible result, selected control and URL at the same
position. Verify focus with Tab and activation with Enter, then use touch.
Resize and reload there. Check the intended restore or reset behavior. With
reduced motion enabled, the same information and controls should remain available.
Change the content and repeat. Record the input, expected state and observation.

For an offline example use [route-card.html](../assets/route-card.html). The
second stop is Bridge at 08:35 and becomes Chợ Đêm at 17:36 with `?late`. A stale
label, misplaced focus or animated reduced-motion heading fails the check.
Run `node --test scripts/tests/route-card.test.mjs` from the skill directory with
Node 22+, local Chromium and `playwright@1.62.1` available to Node. This optional
test serves the example on loopback. A skip leaves interaction unverified. The
layout checker itself has no Playwright dependency.

## Score the rubric

Score each item 0 (fails), 1 (acceptable) or 2 (deliberate and polished). Write one line
of evidence per item, pointing at something visible in a screenshot.

| # | Item | Pass (2) looks like |
|---|---|---|
| 1 | Brief fidelity | The page visibly expresses the brief's direction, color strategy and signature element |
| 2 | Hierarchy | Squint test: blur your eyes; the most important element is still obvious, and there is one primary action per view |
| 3 | Spacing rhythm | Gaps come from the scale; gaps inside a group are clearly smaller than gaps between groups; nothing touches or crowds |
| 4 | Alignment | Edges line up on a grid; text is left-aligned (except short centered display text); numbers are right-aligned |
| 5 | Typography | ≤ 2 families, clear size steps, comfortable line length (45–75ch), balanced headings, no orphaned words in the hero |
| 6 | Color discipline | Grayscale test: the page still works without color; the accent appears only where it means something |
| 7 | Depth and shape | One depth strategy and one radius system across the page; no border plus heavy shadow combinations |
| 8 | States and feedback | Hover, focus-visible, active, disabled, loading, empty and error states exist and look designed |
| 9 | Responsiveness | No overflow or horizontal scroll at 375px; layout re-composes (not just shrinks); touch targets ≥ 44px |
| 10 | Slop tells | None of the anti-slop list in `aesthetic-recipes.md` appears unless the brief asked for it |
| 11 | Content and copy | Real, specific copy in the user's words; no clichés, placeholder names or invented numbers |
| 12 | Craft details | Consistent icons, tabular numbers in data, balanced headings, favicon/title, no default browser controls |

Target: no item below 1, and a total of at least 20 of 24.

## Fix and repeat

1. List the three lowest-scoring items with the specific change that raises each one
   (for example "section gaps 32px → 96px; related items 8px").
2. Apply the changes through tokens where possible.
3. Re-run `render-check.mjs` and re-score only what changed plus anything that
   might have regressed.
4. Stop after three rounds or when the target is met. Report the final table and any
   item still below 2 with the reason.

Do not raise a score by lowering the bar: if an item scored 1, the evidence line must
show what makes it 1, not 2. A perfect score in the first round usually means the
rubric was read, not applied; still name the three weakest items and improve them.
For item 1, write three adjectives the page gives off and check they match the mood
words in the Scene (a warm craft workshop should not read as "corporate" or "cool").

## Fast checks that catch common failures

- Remove one thing: if a badge, icon, divider or line of copy could be deleted without
  loss, delete it.
- Count accents: more than three accent-colored elements above the fold usually means
  color is decoration.
- Count type sizes on one screen: more than six distinct sizes means the scale was ignored.
- Search the CSS for raw hex values, pixel values not in the scale, `transition: all`,
  `z-index: 9999`, `100vh` and `!important` outside reduced-motion rules.
- Search visible copy for "Elevate", "Seamless", "Unleash", "Empower", "Supercharge",
  "Next-gen", lorem ipsum, "John Doe" and "Acme".
- Tab through the page: every interactive element shows a visible focus ring in order.
