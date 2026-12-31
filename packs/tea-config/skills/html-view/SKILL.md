---
name: html-view
description: "html_view: UI choices, batch decisions, live tuning; offer graphs/forms first."
---

# Interactive HTML (`html_view`)

## When to open a window

Honor explicit requests to open a view or stay in the terminal. Otherwise, do the analysis first. Choose by what the user needs to do, not by what you could visualize. Open proactively only if a real choice remains for the user and interaction makes that choice easier than text or `ask_user`.

| User need | Default action | Example |
|---|---|---|
| Choose a visual design, decide many items individually, or weigh live parameter tradeoffs | **Open directly** with your recommendation and the remaining choices | Compare rendered layouts, adjust a proposed shortlist, or vary concurrency to see measured costs and latency |
| Explore complex relationships or configure multiple fields | **Offer first**: explain the benefit in one sentence and wait for agreement before opening | Trace dependencies in a clickable graph or preview linked settings in a form |
| Get advice, a quick comparison, an explanation, or an answer you can determine | **Answer in text** | “Which approach do you recommend?” needs a recommendation, not a picker. A long review is not a batch decision by itself. |

Use `ask_user` for 1–4 simple questions, terminal Markdown or `/code` for prose, diffs and logs, and an external browser for long-lived apps or DevTools. Closing a view without submitting is not a choice; do not reopen it unless asked.

If `html_view` fails with `details.status` of `helper_unavailable`, `gui_unavailable`, or `ui_unavailable` (missing `tea-html`, headless/SSH session without desktop GUI, or non-interactive mode), do **not** retry it—fall back immediately to `ask_user` or concise plain text (and share the saved `.html` path if you wrote one).

## Runtime Contract

1. **Delivery**:
   - Prefer inline `html_view({ title, html })` (`<= 512 KiB`, self-contained) for ephemeral interactive UIs.
   - Use `html_view({ title, file })` when the page should persist in the workspace or load sibling static assets (assets are confined to the file's directory inside the workspace).
2. **Bidirectional bridge (`window.tea`)**:
   - `window.tea` is injected frozen on the top frame before scripts execute:
     - `window.tea.submit(data)` sends a JSON-serializable payload (`<= 64 KiB`) back as the tool result and closes the panel.
     - `window.tea.cancel(reason?)` cancels and closes the panel.
   - Always keep an explicit primary action button (plus Cancel) pinned in a sticky bottom bar calling `window.tea.submit(...)` / `window.tea.cancel(...)`. Return minimal, clean JSON (IDs, choices, edited values)—never dump raw HTML back.
   - Ordinary `<form>` controls work normally for client-side state; they only submit to the Agent when JS calls `window.tea.submit(...)`.
3. **Viewport & layout (~960 × 640px default, resizable)**:
   - Use an app-shell layout (`html, body { margin: 0; height: 100vh; overflow: hidden; display: flex; flex-direction: column; }`) with a compact top bar, scrollable main region (`flex: 1; min-height: 0; overflow: auto;`), and a sticky footer so actions never scroll out of sight.
   - Design fluidly so layouts adapt smoothly when resized: use `min-width: 0` on flex/grid children, `minmax(0, 1fr)` columns, `white-space: nowrap; flex-shrink: 0;` on badges/numeric cells/action buttons, and `overflow: auto` on side panes rather than clipping with `overflow: hidden`.
   - Keep interactive targets comfortable (**button/row/checkbox height `>= 28px`**, clear hover and selected states).
4. **Stay fast & avoid blocked browser features**:
   - Inline CSS, SVG, and vanilla JS paint in milliseconds offline. Do **not** import external font CDNs (e.g. Google Fonts); use local system sans/mono font stacks. Only load external JS libraries (Chart.js, Mermaid, D3) when clean inline SVG/Canvas cannot express the visualization.
   - **Never** use `alert()`, `confirm()`, or `prompt()`.
   - **Never** bind `Esc` or `Cmd/Ctrl+R` for conflicting in-page actions (reserved by the host to close or reload; `Cmd/Ctrl+C` copies selected text natively).
   - **Never** rely on `window.open()`, file downloads, `<input type="file">`, or top-level `<a href="https://...">` navigation (blocked by host confinement).

## Choose a Visual Mode First

Do **not** force every task into a generic dark-modal-with-three-cards template. Pick the layout grammar that matches the task:

1. **Workbench** *(batch triage, audit tables, parameter configurators, multi-field forms)*
   - Dense developer-tool aesthetic: quiet off-black surface, `1px` hairline dividers, flat scannable rows or a clean 2-column split (controls left, live output right).
   - Avoid wrapping every row or section in rounded cards; use spacing, alignment, weight, and `1px` hairlines for hierarchy.
2. **Schematic** *(architecture graphs, DAGs, state machines, charts)*
   - Visual-first asymmetric split: wide interactive SVG/Canvas on the left (~65–72%) and a slim detail/selection inspector on the right (~28–35%).
   - Let the diagram carry the structure; prose only annotates the focused node or edge.
3. **Specimen** *(UI/theme comparison, before/after diff previews, layout prototypes)*
   - Render real working samples directly as the hero surface—no fake browser windows, traffic-light dots, or nested outer frames.
   - Put the explicit decision question and comparison toggles (e.g. Before/After, Light/Dark, Compact/Cozy) in a thin neutral toolbar; let the preview area use light or target-authentic surfaces clearly separated from the dark chrome.

## Visual Craft & Anti-Slop Rules

- **Surface, color & contrast**:
  - Use calm off-black (`#11141a`–`#161a22`) and crisp secondary surfaces (`#1a1f29`), never pure `#000`/`#fff` fills; keep neutral greys at a consistent temperature.
  - Pick **one** purposeful accent color (<10% visual area) and keep it consistent across the whole view. Reserve green/amber/red strictly for real status semantics (`pass`/`warn`/`fail`, diff `+/-`, severity).
  - Ensure clear readability (`>= 4.5:1` for body text and SVG node labels, `>= 3:1` for muted text, badges, and chart series) and visible `1px` surface boundaries—no ghost panels.
- **Typography & first-screen density**:
  - Show live content immediately inside the first ~450px height—no hero banners, oversized titles, or filler subtitles.
  - Use compact scale (`13–14px` body, `12–12.5px` dense tables/meta; tighter `1.35–1.45` line-height for CJK text) and root `-webkit-font-smoothing: antialiased`.
  - Apply `font-variant-numeric: tabular-nums` to counts, timings, metrics, and numeric columns; use monospace (`ui-monospace, SFMono-Regular, Menlo, monospace`) for IDs, paths, SHAs, and code.
- **Anti-slop ban list**:
  - **No** default AI purple, neon glow, glassmorphism, or multi-color gradients.
  - **No** emoji as UI icons and **no** ASCII box-art inside HTML—draw crisp inline SVG icons/diagrams with consistent `1.5px` stroke instead.
  - **No** `border-left` colored accent strips on cards/rows, **no** decorative status dots before every item, **no** filler KPI summary cards, and **no** nested card-inside-card soup. When showing `>= 3` homogeneous items, prefer a table, list, or master-detail rail over equal-sized cards.
  - **No** fake placeholder names/metrics (`Acme`, `John Doe`, `99.99%`) or hollow filler copy (`Seamless`, `Overview`, `Next-Gen`, em-dash flourish).
  - **No** distracting entrance, fade-in, or pulse animations—keep interactions snappy and limited to subtle hover/selected state feedback.
- **Controls & microcopy**:
  - Use segmented toggles, tabs, or radio pills for mutually exclusive modes/filters—not a row of identical bordered buttons.
  - Label the primary button with a concrete verb and live state (e.g. `Apply 4 fixes`, `Choose Variant B`, `Save 3 rules`) rather than a generic `Submit`, and handle zero-selection or empty states cleanly.

## Minimal Structural Shell

Treat this purely as the viewport + bridge wiring; customize tokens and layout to match your chosen mode:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --bg: #12151c; --surface: #181c26; --surface-2: #202634;
    --border: #2a3142; --text: #e6ebf2; --muted: #8f9bb0;
    --accent: #38bdf8; --accent-fg: #08121a;
    --ok: #34d399; --warn: #fbbf24; --danger: #f87171;
    --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100vh; overflow: hidden; display: flex; flex-direction: column;
    background: var(--bg); color: var(--text); font: 13px/1.42 var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  .muted { color: var(--muted); }
  .num { font-variant-numeric: tabular-nums; }
  .mono { font-family: var(--mono); font-size: 12px; }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 8px 14px; border-bottom: 1px solid var(--border); background: var(--surface);
  }
  main { flex: 1; min-height: 0; overflow: auto; } /* min-height: 0 prevents flex overflow clipping */
  footer {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 14px; border-top: 1px solid var(--border); background: var(--surface);
  }
  .actions { display: flex; gap: 8px; }
  button {
    min-height: 30px; /* >= 28px comfortable hit target */
    padding: 0 12px; border-radius: 5px; border: 1px solid var(--border);
    background: var(--surface-2); color: var(--text); cursor: pointer; font: 500 13px/1 var(--sans);
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); font-weight: 600; }
  button:hover:not(:disabled) { filter: brightness(1.1); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
</head>
<body>
  <header><strong>Decision Title</strong><span class="muted">Concise context</span></header>
  <main id="app"><!-- Workbench, Schematic, or Specimen content --></main>
  <footer>
    <span id="summary" class="muted num">0 selected</span>
    <div class="actions">
      <button type="button" onclick="window.tea.cancel('user_cancelled')">Cancel</button>
      <button type="button" class="primary" id="submitBtn">Apply selection</button>
    </div>
  </footer>
  <script>
    document.getElementById("submitBtn").addEventListener("click", () => {
      // Return minimal structured JSON (<= 64 KiB) — never raw HTML
      window.tea.submit({ /* minimal structured JSON */ });
    });
  </script>
</body>
</html>
```

## Pre-Launch Check

Before calling `html_view`, verify:
1. Core content and the decision are visible within the first ~450px without scrolling past chrome.
2. Zero AI slop: no emoji icons, no neon/AI purple, no `border-left` accent strips, no nested card soup, no fake data.
3. Click targets `>= 28px`, high contrast, `tabular-nums` on numbers, sticky footer with a live action label + Cancel.
4. No blocked APIs (`alert`, `window.open`, hijacked `Esc`/`Cmd/Ctrl+R`) and minimal clean JSON passed to `window.tea.submit()`.
