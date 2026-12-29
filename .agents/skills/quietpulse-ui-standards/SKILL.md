---
name: quietpulse-ui-standards
description: >-
  QuietPulse frontend UI design system, layout tokens, accessibility guardrails,
  and multi-viewport browser verification workflow. Use whenever creating,
  redesigning, or auditing pages, styles, components, modals, charts, or static
  preview assets under worker/web/, website/docs/, or website/demo/. Do not
  activate for pure Go agent, Worker API/SQL backend, or CI script tasks.
---

# QuietPulse Frontend UI Standards & Verification

QuietPulse follows a **Precision Edge Telemetry** aesthetic: restrained, high-contrast, information-dense without clutter, and unmistakably systems-oriented.

## 1. Existing Design Tokens First

Always reuse existing CSS tokens and component primitives in `worker/web/styles.css` and `website/docs/.vitepress/theme/custom.css` before introducing new colors, shadows, or radii.

- **Canvas vs. Surface separation**:
  - Light mode: `#f4f6f9` canvas, `#ffffff` elevated cards/dialogs, `#eef2f7` inset trays.
  - Dark mode: `#0a0e15` canvas, `#111824` elevated cards/dialogs, `#0b1019` inset trays.
- **Brand accent**: Calm ocean teal (`#0e7490` in light mode, `#22d3ee` in dark mode). Use `color-mix(in oklab, ...)` rather than `in srgb` or `in oklch` for neutral/alpha tints.
- **Strict exclusions (anti-AI-slop)**:
  - No default purple/blue gradients (`#6366f1`, `#4f46e5`, `#818cf8`) or neon blur glow halos.
  - No per-icon rainbow pastel background boxes; unify neutral icon containers and stroke widths (`1.8px–2px`).
  - Never apply rectangular `box-shadow` directly to SVGs/PNGs with transparent padding; use `filter: drop-shadow(...)` or a dedicated surface card container.
  - Keep elevation shadows light and natural, with separate light/dark shadow tokens for cards and `<dialog>` modals.

## 2. Border Radius, Spacing & Layout

- **Radius scale** (match component size & keep peer components consistent):
  - `6px` (`--r-xs` / `--qp-r-xs`): tags, badges, alert chips, eyebrows, status labels.
  - `8px` (`--r-sm` / `--qp-r-sm`): buttons, inputs, selects, tabs, compact controls.
  - `12px` (`--r-md` / `--qp-r-md`): inset panels, menus, chart/spec cards, banners.
  - `16px` (`--r-lg` / `--qp-r-lg`): primary surface cards, dialogs, table frames.
  - `999px` (`--r-pill`): **strictly reserved** for toggle switches, progress bar tracks, and small status dots — never turn ordinary buttons, tags, or eyebrows into capsules.
- **Concentric inner radius**: calculate nested radii with `R_inner = max(0, R_outer - padding)` (e.g., `10px` segmented wrapper + `3px` padding → `7px` inner button).
- **Spacing scale**: prefer `4 / 8 / 12 / 16 / 24 / 32 / 48px`; intra-group spacing must be strictly smaller than inter-group spacing; text must never hug card edges.
- **Layout variety & de-layering**:
  - Avoid repeating walls of identical equal-sized cards; mix hairline-divided panels, data tables, key-value lists, and telemetry visuals based on content role.
  - Avoid card-in-card double borders: lists inside a bordered surface card (e.g. node lists, IM channel accordions, token lists) should use `1px` hairline row dividers instead of nested bordered boxes.
  - Avoid thick `border-top` stripes directly on rounded cards (which pinch top corners); use `box-shadow: inset ...` with `overflow: hidden` or semantic left-edge bars.
  - Ensure sibling grid cards stay equal height (keep placeholder text / `min-block-size` on empty metric subtitles for offline/pending states).

## 3. Typography, Data Hierarchy, Accessibility & Integrity

- **Contrast & hierarchy**:
  - Meet WCAG AA contrast in both Light and Dark modes (normal text ≥ 4.5:1; large text, icons, and input/control boundaries ≥ 3:1).
  - Give each section one clear focal point; avoid bolding all text simultaneously; keep body line-height `1.5–1.7`, heading `1.15–1.3`, and minimum readable size `>= 11–12px`.
  - Apply `text-wrap: balance` selectively on headings and `text-wrap: pretty` on body descriptions.
- **Numeric discipline**:
  - Apply `font-variant-numeric: tabular-nums` to all KPIs, rates, counters, percentages, billing figures, and table numbers; right-align numeric table columns (`.num`).
- **Non-color state cues**:
  - Never rely on color alone for status, alerts, or active navigation; pair color with icons, labels, or structural indicators, and keep `@media (forced-colors: active)` and `@media (prefers-reduced-motion)` support intact.
- **Form & control guardrails**:
  - Any generic input selector (such as `.qp-field input`) must exclude checkboxes and radios (`:not([type="checkbox"]):not([type="radio"])`) so switches and checkboxes are never stretched.
  - In stacked `@container` mobile tables, include `<caption>` alongside `tr/th/td` so captions never collapse into a narrow side column.
  - Keep `<dialog>` headers wrappable (`flex-wrap: wrap`) with `max-inline-size: calc(100dvw - ...)` and `overflow: hidden` so mobile dialogs never clip off-screen.
- **Content authenticity & bilingual parity**:
  - Use real specs, real product capabilities, and synchronized version/migration numbers (`pnpm run check:version`); never fabricate fake metrics, testimonials, or dead controls.
  - Keep Dashboard UI bilingual (`zh` / `en` via `worker/web/i18n.ts` and `data-en` attributes); test both Chinese and English widths on narrow screens.

## 4. Conditional Multi-Viewport Browser Verification

### When to run
- **Required** for: new pages, layout/responsive changes, notable CSS/component refactors, modal/table/form styling changes, or when the user asks for visual review.
- **Skip** for: pure backend/Worker API/D1 SQL, Go agent, build scripts, or trivial copy edits that do not affect layout.

### Verification matrix
1. Rebuild assets before checking:
   - Dashboard: `pnpm --dir worker run build:web`
   - Portal & embedded Demo: `pnpm --dir website run build:demo` (and `pnpm --dir website run build` before finalizing)
2. Inspect rendered pages in a real browser across three fixed viewports:
   - **Desktop**: `1440×900` (Light + Dark)
   - **Tablet**: `768×1024` (Light + Dark)
   - **Mobile**: `390×844` (Light + Dark)
3. Check affected surfaces:
   - Portal (`/` and modified guide pages, plus `ImageZoom` if touched).
   - Dashboard (`/demo/index.html` or local Worker `http://127.0.0.1:8788/`): Overview (Cards & Table), Events, Settings (Nodes / Notify / System), key modals (Detail / Edit), and **English (`EN`)** mode on Desktop & Mobile.
4. Hard pass criteria:
   - `0px` document horizontal overflow on all viewports (`document.documentElement.scrollWidth <= window.innerWidth`).
   - Zero clipped/overlapping headers, modals, toolbars, ribbons, or stacked table captions.
   - Concentric radii, equal row heights, readable light/dark contrast, and crisp visual hierarchy.
5. **Iteration cap**: fix all P0 layout/clipping/contrast defects and re-verify via fresh screenshots; cap subjective polish loops to at most 2 rounds.
6. Final automated gates:
   - `pnpm --dir worker run typecheck`
   - `pnpm --dir worker run check:version`
   - `pnpm --dir worker test`
   - `pnpm --dir website run build`
