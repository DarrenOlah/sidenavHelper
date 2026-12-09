# CLAUDE.md

## Commands

```bash
npm run dev         # Vite dev server (localhost:5173)
npm run build       # tsc --noEmit && vite build → dist/
npm run test:run    # one-shot vitest (happy-dom env)
npm run typecheck
```

## Architecture

Single-page React app: React 19 + Vite + Tailwind v4 + Vitest. All state in a single `useState<State>` at the `App` root; pure helpers live in `src/lib/sitemap.ts` with co-located vitest files.

### Pipeline

```
clipboard text/html
   ↓ parseSitemapHtml (DOMParser → walk <ul>/<li>/<a>)
SitemapNode[]                      ←── editable in App via rename/toggle/reorder/selectSubtree
   ↓ generateSidenavHtml
<nav class="au-sidenav">…</nav>    ←── targets the au-sidenav component
   ↓ inline preview (dangerouslySetInnerHTML + window.AuSidenav.initNav)
```

### Merge pipeline (site index → existing menu)

When a previously-generated menu is pasted and then a fresh site index is pasted on top, the app opens a **staged review** instead of editing anything:

```
diffForests()      raw entries: added / removed / renamed / moved        lib/diff.ts
   ↓
buildMergePlan()   MergeChange[] grouped into phases, with dependsOn     lib/plan.ts
   ↓
applyPlan()        one transactional forest rewrite, on Apply only       lib/plan.ts
   ↓
<ReviewMode/>      full-screen: plan list + stepper + staged result      ReviewMode.tsx
```

The merge policy: **the site index is authoritative for structure and URLs; the existing menu is authoritative for page names and for logical groupings that have no counterpart in the site hierarchy.**

`diff.ts` answers "what is textually different". It cannot answer "what happened", and consolidating the two is the point of `plan.ts`. A single editorial event — an href-less group page becoming a real page — produces one add plus a move for *every* descendant in the raw diff. On the checked-in example that is 38 entries for one decision.

`buildMergePlan` folds those into three phases, which fall out of a real dependency graph (you cannot place a page inside a container before deciding what that container is):

| phase | means | change kinds |
|---|---|---|
| `identity` | what a node **is** | `promote`, `demote`, `url-rename` |
| `structure` | where nodes **live** | `add-subtree`, `move`, `remove`, `reorder` |
| `labels` | cosmetic | `relabel` |

Consolidation rules, in order: promote a menu-only group whose internal pages all sit under a new site page — preferring the same name, then the one holding the most of those pages, so a heading nested inside the right one never wins (suppressing the descendant "moves" that were only describing the missing level); turn a **label-matched pair whose hrefs differ** into a `url-rename`; turn a removed menu page whose label matches an href-less site node at the same URL-path position — or, if it was renamed too, whose already-matched children mostly sit directly under one — into one `demote` (DNN renders disabled pages as `href="javascript:void()"`, which parses to href-less — the page is still there, just unlinked); pair a leftover remove + add into one `url-rename` — by the user's manual pair first, then by name between pages with the same **effective parent**, then by shared sub-pages anywhere (a pair whose parents differ also gets a `move`); fold descendant adds into their ancestor, and when those adds sit under an href-less site heading the menu lacks, add the heading's whole subtree as one `add-subtree` rather than flattening its pages into the linked ancestor; ignore site-index shortcut links; suppress descendant moves that only reflect an ancestor's URL rename (paths compared through the rename map) or whose site parent is already their menu parent; suppress the tool's own sibling-mode `" Home"` suffix.

That second rule exists because `diffForests` cannot express it. Its label fallback pairs "same name, no URL match" nodes, and from then on the href difference has nowhere to go — `renamed` is href-matched-only and `moved` compares *ancestor* paths, which don't change when only the node's own URL did. The pair is reported on `DiffResult.matched` and `plan.ts` decides it is a rename. Before that rule existed these pages vanished from the review entirely and the merged menu kept a dead link.

**Shared headings.** `UrlPath` skips href-less ancestors, so a disabled site item (no link) is invisible to `diffForests`. `plan.ts` pairs href-less nodes that **both** trees have by `categoryKey` (URL path + label) and treats those as real levels: adds under one resolve to the menu's copy (which also lets Rule B pair a rename there), and a page whose effective parent — nearest linked ancestor or shared heading — differs between the trees gets a `move` (Rule E). Menu-only groupings stay transparent.

**Renamed headings.** A heading with no name match is still paired when it sits at the same URL-path position and at least two (and a majority) of its already-matched children sit directly under one site heading. It then behaves as a shared heading and is offered as a `relabel` (default: keep yours). This is what makes "Departments" → "Directorates" one label decision instead of a cascade.

**Effective parent.** Rule B buckets by the nearest ancestor that is a linked page or a shared heading, on *both* sides (`menuEffectiveParent` for removals, the resolved add parent for additions). Bucketing removals by their literal parent once made every rename under a menu-only heading unpairable — the add side never resolves to a menu-only heading — which on USANCOA left blocked moves, a refused add and dead links.

**Pairing is a step of its own.** Only `high`/`medium` evidence connects a pair. A `low` one — a loose name likeness, or being the last removal and addition under a parent — is left as a remove + add and reported on `MergePlan.suggestedPairs`, because a wrong connection points your label at someone else's page. Two plan *inputs* (not decisions) steer it, both `{ menuNodeId, siteHref }` with the href normalized: `manualPairs` (the user's word — honoured first, any parent, even over a rejection) and `rejectedPairs` ("not the same page" — never paired again automatically, not even as a suggestion; `diffForests` honours it in its label fallback via `rejectLabelPair`). A pair changes which changes exist, so App keeps both in state and clears them wherever decisions are cleared. ReviewMode opens on **Match up** whenever there is anything to pair: every connected pair as a card (automatic guesses, then yours, then suggestions, then same-name-new-address pairs collapsed), Confirm and Unpair on each, and the leftover two-column picker. Confirm is a review mark only (`confirmedPairs`, keyed by `pairKey`); Unpair adds to `rejectedPairs` and rebuilds the plan. No `url-rename` offers a "not the same page" option — that is Unpair, so there is one way to say it and the Match up cards never disagree with the change list. Match up opens first only when `needsMatchUp` (a pair that isn't merely same-name-new-address, a suggestion, or pages left on both sides).

**One paste should be enough.** Several rules exist so that accepting everything and re-pasting the same index finds nothing left to do:

- Diff `moved` entries are re-resolved against the plan (`siteParentInMenu`): through shared headings, renames, promotions and pages being added. `diffForests` resolved them against the menu as it was, which knew none of those, and a move whose target is already the page's effective parent is dropped.
- A new page inserted *above* pages the menu has is added without them (`adoptedCount`), and they move under it. The insert's node ids are fixed at plan time (`insertIdPrefix`) so those moves can name it; Rule C stops absorbing at the nearest page the menu already has.
- When every page in a menu-only grouping is moving to the same parent, the grouping moves instead (innermost first), so your grouping is not emptied out.
- Moves are placed at the site index's position (`siteSiblingHrefs`), the way adds are, and renamed or promoted pages count as siblings for `reorder`.
- `applyPlan` applies removals last, so a page moving out of a removed page has left before its old parent is deleted.

`reorder` is the one rule that reads position rather than identity, and it is per-container by construction: one change per parent, naming only the complement of the longest increasing subsequence of the site-side indices, so a single displaced page reads as one page moving rather than a list being rewritten around it. Two guards keep it off the href-less-category tolerance that `UrlPath` already encodes — a menu parent with no site counterpart is skipped whole, and a child whose counterpart is not a *direct* child of that counterpart is not a participant. Without them the `Audiences` fixture and the forest top level both report phantom reorders. Applying it is slot-preserving (`reorderChildrenSubset`): only participants move, and only among the slots they already occupy, which is why the change carries no `dependsOn` and composes with an add or a removal under the same parent either way. It does need to run *first* among them, though — `insertAtSitePosition` anchors a new page against the siblings already in the menu, so resequencing before inserting is what lets an accepted add land where the site index puts it. An add and a reorder under one parent share a `docOrder`, so `orderChanges` breaks that tie explicitly (`kindRank`) rather than leaving it to the order `buildMergePlan` pushed them in.

Defaults that encode the policy: renames keep **your** label, removals are **never** staged automatically, **order is yours** and is never rewritten without a click, adds and promotions are staged.

Two invariants in `applyPlan`, each enforced per change with the change refused rather than half-applied:

- **No orphans.** Every insert resolves a concrete parent id; nothing is ever appended to the forest top level. With a picked root the forest is `[rootNode]` and `App` renders `selectSubtree(forest, rootId)`, so a node appended beside the root is invisible in the editor *and* absent from the copied HTML. Blocked changes report a reason instead of guessing.
- **No duplicate links.** See below.

### Duplicate links break "you are here"

`sidenav.js`'s `findCurrentLink` returns on the **first** anchor whose path matches the visitor's, then walks up marking `--current-section` and expanding that branch. So the same page linked from two places leaves the second copy permanently unreachable *and* expands the wrong section — with nothing visibly wrong in the markup.

`lib/duplicates.ts` guards this. `normalizeMenuPath` **must** stay a mirror of `normalizePath` in `sidenav.js`: path only (`new URL(href, origin).pathname` — the host is discarded), lowercased, trailing slash forced. Neither `normalizeHref` (host-aware) nor `normalizeHrefForMatch` (keeps `?search`) produces the same buckets.

- `error` — two or more **internal** links share a path.
- `warning` — an internal and an external link share a path.
- **Not reported** — external-only groups. Off-site links commonly point at a host root, so several normalize to `/`; that is expected and flagging it is noise.

Surfaced as a standing banner over the Edit Menu (not just during a merge — duplicates can be introduced by hand), as a per-row marker, and as a hard block in `applyPlan`. `sidenav.test.ts` pins the first-wins behavior as a deliberate regression test: it is a property of the vendored component, so the helper's job is to refuse to emit menus that trigger it.

### Vendored au-sidenav

`src/vendor/au-sidenav/sidenav.css` and `src/vendor/au-sidenav/sidenav.js` are vendored copies of the **au-sidenav** component. They are imported at build time:

- `sidenav.css` via `?raw` and injected once into `<head>` so the inline preview matches the real DNN deployment.
- `sidenav.js` as a side-effect import — its IIFE registers `window.AuSidenav` which the preview re-invokes via `initNav(navEl)` after every state change.

These files are the authoritative copy of au-sidenav's CSS and JS — edit them here as the source of truth. There is no upstream to refresh from.

### Why dnd-kit

Reorder is sibling-only (within one `<ul>` level). Each `EditableTree` instance is its own `DndContext` + `SortableContext`. Cross-level drag is intentionally out of scope.

### XSS surface

The preview uses `dangerouslySetInnerHTML`, so `generateSidenavHtml`'s output must be safe by construction:

- Label text is escaped via `escapeHtml`.
- Hrefs are escaped via `escapeAttr` AND filtered against `REJECTED_SCHEMES = ['javascript:', 'data:', 'vbscript:', 'file:']` at both parse time (`resolveHref`) and render time (`safeHref`).
- Preview-only: anchors get `target="_blank" rel="noopener noreferrer"` added via DOM walk after init, so clicks don't navigate the helper away. The copied output is unchanged.
- **Autosave + ToolActions.** The menu work autosaves (debounced) to `sidenavHelper-draft` (`src/lib/draft.ts`, validated by `coerceMenuDraft`; a compare review in progress is not saved), so a refresh no longer clears the editor. **Discard and start over** (inline confirmation) and **Reset settings** (accent, header, root display, link format, embed options; pages kept) sit above step 1 in `src/ToolActions.tsx`, **copied from componentHelper** — keep in sync.
- **Example menu.** Before anything is pasted, the Live preview shows a placeholder menu (`src/lib/example.ts`: Parent / Child N / Grandchild N.N / Sibling N, opening on a grandchild so the current-page styling shows), labeled "Example". It goes through the real `generateSidenavHtml` but is never used for the output panel.
- **Desktop / Mobile.** Desktop is the inline preview. The sidenav's mobile layout is a `max-width: 768px` media query (sidenav.js checks it too), so Mobile renders in a 390px `<iframe srcDoc>` (`buildMobilePreviewDoc` in `src/lib/mobilePreview.ts`, `src/MobilePreview.tsx`) with the same CSS + sidenav.js inlined; it's scaled down in narrow columns, reports its height, and posts link clicks back as the simulated current page.

The `XSS hardening` describe block in `sitemap.generateSidenavHtml.test.ts` exercises malicious labels and hrefs and asserts no script tags, no rejected-scheme hrefs, and no `on*` attributes survive.

### Output format contract

`generateSidenavHtml` must produce markup that au-sidenav's `sidenav.js` can initialize. The hard rules:

- Every parent `<li>` needs **all three**: `<a>`, `<button class="au-sidenav__toggle">`, `<ul class="au-sidenav__sublist">`.
- Leaf `<li>` is just `<a>`.
- Don't pre-set `--collapsed` / `--expanded` / `--current-section` / `__link--current` — `sidenav.js` adds those on init.

The round-trip test in `sitemap.generateSidenavHtml.test.ts` re-parses the output to assert structural fidelity.
