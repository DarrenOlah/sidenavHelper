import { useState, useMemo, useRef, useEffect, type ClipboardEvent as RClipboardEvent } from 'react'

import { HELPER_URL, REPO_URL, HERO_IMAGE_URL, HERO_VIDEO_URL, COMPONENT_DRAWER_URL, COMPONENT_CARDS_URL, COMPONENT_SLIDESHOW_URL } from './lib/config'

type NavItem =
  | { kind: 'current'; id: string; label: string }
  | { kind: 'external'; id: string; label: string; href: string }

const NAV_ITEMS: NavItem[] = [
  { kind: 'external', id: 'image', label: 'Hero Image', href: HERO_IMAGE_URL },
  { kind: 'external', id: 'video', label: 'Hero Video', href: HERO_VIDEO_URL },
  { kind: 'current', id: 'sidenav', label: 'Sidenav' },
  { kind: 'external', id: 'drawer', label: 'Drawer', href: COMPONENT_DRAWER_URL },
  { kind: 'external', id: 'cards', label: 'Cards', href: COMPONENT_CARDS_URL },
  { kind: 'external', id: 'slideshow', label: 'Slideshow', href: COMPONENT_SLIDESHOW_URL },
]

import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

// Vendored copies of the au-sidenav component. To refresh after the upstream
// component changes, copy sidenav.css/sidenav.js from au-components/sidenav/
// over the files in src/vendor/au-sidenav/.
import sidenavCss from './vendor/au-sidenav/sidenav.css?raw'
// Side-effect import: the sidenav IIFE registers window.AuSidenav for the
// in-helper preview. The same source is also imported as a raw string so we
// can optionally embed it in the copied output as a <script> block.
import './vendor/au-sidenav/sidenav.js'
import sidenavJs from './vendor/au-sidenav/sidenav.js?raw'
import { EXAMPLE_FOREST, EXAMPLE_CURRENT_PATH } from './lib/example'
import { buildMobilePreviewDoc } from './lib/mobilePreview'
import { MobilePreview } from './MobilePreview'
import { ToolActions } from './ToolActions'
import { DRAFT_KEY, coerceMenuDraft, type MenuDraft } from './lib/draft'

// Font Awesome 6 Free's Solid webfont, used by the live preview's
// `.external::after` rule to render the exact glyph the host site shows. The
// host (army.edu, a DNN/AFPIMS site) loads Font Awesome 6 — its `<head>` pulls
// `font-awesome6/css/all.min.css` plus FA's `v4-shims.min.css`, which maps
// legacy FA4 class names and codepoints onto FA6 glyphs. So the host's `\f08e`
// (FA4's `external-link`) resolves to FA6's redesigned `arrow-up-right-from-
// square` (free solid, weight 900). Only the FA6 webfont draws that glyph at
// \f08e, so it's the face we import here. We pull just the woff2 (and define our
// own @font-face below) rather than FA's full CSS. The dependency is pinned
// (exact, no caret) to 6.4.2 to match the version the live site currently ships.
// Helper-app only — never part of the copied output.
import faSolidWoff2 from '@fortawesome/fontawesome-free/webfonts/fa-solid-900.woff2'

declare global {
  interface Window {
    AuSidenav?: {
      init: () => void
      initNav: (nav: Element) => void
    }
  }
}

import {
  parseBestSitemap,
  generateSidenavHtml,
  renameNode,
  setIncluded,
  reorderSiblings,
  promoteNode,
  demoteNode,
  selectSubtree,
  findNode,
  makeNode,
  addChild,
  addFirstChild,
  removeNode,
  setHref,
  setExternal,
  detectSiteUrls,
  applySiteUrl,
  isValidSiteUrl,
  ensureIdsPast,
  type SitemapNode,
  type RootMode,
  type HrefMode,
  type ParseResult,
} from './lib/sitemap'
import {
  detectMenuScope,
  listScopeCandidates,
  filterSiteIndexByScope,
  detectSiblingModeRoot,
} from './lib/diff'
import {
  buildMergePlan,
  defaultDecisions,
  pairKey,
  type Decisions,
  type ManualPair,
} from './lib/plan'
import { findDuplicateLinks, unreachableLinkIds, type DuplicateGroup } from './lib/duplicates'
import ReviewMode from './ReviewMode'
import { Combobox } from '@base-ui/react/combobox'
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  applyAccentColor,
  normalizeHex,
} from './lib/accent'

// ── State ────────────────────────────────────────────────────────────────────

interface State {
  forest: SitemapNode[]
  rootId: string | null
  headerText: string
  rootMode: RootMode
  hrefMode: HrefMode
  includeCss: boolean
  includeJs: boolean
  accentColor: string
  // Accent color recovered from the last menu paste, shown as a confirmation
  // under the paste box. Empty when the paste carried no accent rule.
  detectedAccentColor: string
  pageCount: number
  maxDepth: number
  parseError: string
  // Href of the link the user clicked in the preview to simulate "you are
  // currently on this page". Fed through data-au-current-path to the vendored
  // sidenav.js so the preview shows the gold accent bar + current-link styling.
  previewCurrentPath: string | null
  // Ids of nodes the user added (vs. parsed from the pasted sitemap). Drives
  // delete-button visibility and auto-opens the URL editor on those rows.
  addedIds: Set<string>
  // Origin (e.g. 'https://www.army.edu/') that defines what counts as an
  // internal link. Drives the per-node `external` flag via applySiteUrl.
  // Only updates when the user commits a valid value from SiteUrlField —
  // the draft (typed but not yet valid) lives inside SiteUrlField so App
  // doesn't re-render on every keystroke.
  siteUrl: string
  // Read-only snapshot of the most-common detected origin on the last paste.
  // Used to populate the "Detected site URL" message and the revert button.
  // Never changes when the user edits siteUrl.
  detectedSiteUrl: string
  // All distinct origins from the last paste, ranked by frequency desc.
  // Populates the combobox dropdown.
  detectedSiteUrls: string[]
  // True when the first paste's HTML carried au-sidenav class markers — i.e.
  // the user pasted a previously-generated menu. Enables the Compare-with-
  // Site-Index flow (otherwise the ⇆ Compare button stays hidden).
  isMenuPaste: boolean
  // Raw HTML of the second paste (the fresh site index). Kept around so
  // toggling compareMode off and back on doesn't drop the comparison.
  siteIndexHtml: string
  // Parsed second paste. null when no site index is loaded.
  siteIndexForest: SitemapNode[] | null
  siteIndexParseError: string
  // Origin that defines internal-ness for the SITE INDEX forest. Separate from
  // `siteUrl` because the site index can use a different URL convention
  // (absolute) than the menu (root-relative); no single root is a prefix of
  // both. Drives applySiteUrl on siteIndexForest. '' when no index is loaded.
  siteIndexUrl: string
  // Read-only snapshot of the most-common detected origin in the site index.
  detectedSiteIndexUrl: string
  // All distinct origins from the site index paste, ranked by frequency desc.
  detectedSiteIndexUrls: string[]
  // Review decisions, keyed by merge-change id. The menu is not touched until
  // the user presses Apply, so this is the entire record of the in-progress
  // review — which is what lets the change list keep a stable order and stable
  // ids while the user works through it.
  decisions: Decisions
  // Pages the user paired by hand in the review ("this missing page is that
  // new one"). An input to buildMergePlan, not a decision: a pair changes which
  // changes exist at all. Cleared whenever decisions are.
  manualPairs: ManualPair[]
  // Automatic pairs the user undid ("not the same page"). Also an input to
  // buildMergePlan, so they stay undone. Cleared whenever decisions are.
  rejectedPairs: ManualPair[]
  // Automatic pairs the user looked at and confirmed, by pairKey(). A review
  // mark only — the plan doesn't read it. Cleared whenever decisions are.
  confirmedPairs: string[]
  // Manual override for the compare scope (which site-index branch the menu is
  // diffed against). null = use the autodetected scope; '' = explicit whole
  // site index; any other value = an explicit branch prefix. Resets to null on
  // every new paste so a stale override never silently mis-scopes a new menu.
  manualScope: string | null
  // The forest as it stood immediately before the last Apply, so a merge can be
  // undone in one click. Applying is the only bulk edit in the app; every other
  // change is a single visible tweak the user can reverse by hand.
  undoForest: SitemapNode[] | null
}

const INITIAL_STATE: State = {
  forest: [],
  rootId: null,
  headerText: 'In this section',
  rootMode: 'sibling',
  hrefMode: 'site-root-relative',
  includeCss: true,
  includeJs: true,
  accentColor: DEFAULT_ACCENT,
  detectedAccentColor: '',
  pageCount: 0,
  maxDepth: 0,
  parseError: '',
  previewCurrentPath: null,
  addedIds: new Set(),
  siteUrl: '',
  detectedSiteUrl: '',
  detectedSiteUrls: [],
  isMenuPaste: false,
  siteIndexHtml: '',
  siteIndexForest: null,
  siteIndexParseError: '',
  siteIndexUrl: '',
  detectedSiteIndexUrl: '',
  detectedSiteIndexUrls: [],
  decisions: {},
  manualPairs: [],
  rejectedPairs: [],
  confirmedPairs: [],
  manualScope: null,
  undoForest: null,
}

// The output settings ("Reset settings" restores these, keeping the pages).
const SETTINGS_DEFAULTS = {
  headerText: INITIAL_STATE.headerText,
  rootMode: INITIAL_STATE.rootMode,
  hrefMode: INITIAL_STATE.hrefMode,
  includeCss: INITIAL_STATE.includeCss,
  includeJs: INITIAL_STATE.includeJs,
  accentColor: INITIAL_STATE.accentColor,
}

// The autosaved menu when there is one (see lib/draft.ts), else a blank editor.
function initialAppState(): State {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    const draft = raw ? coerceMenuDraft(JSON.parse(raw), SETTINGS_DEFAULTS) : null
    if (draft) return { ...INITIAL_STATE, ...draft, addedIds: new Set(draft.addedIds) }
  } catch {
    // unreadable draft → start fresh
  }
  return INITIAL_STATE
}

function toDraft(s: State): MenuDraft {
  return {
    forest: s.forest, rootId: s.rootId, headerText: s.headerText, rootMode: s.rootMode, hrefMode: s.hrefMode,
    includeCss: s.includeCss, includeJs: s.includeJs, accentColor: s.accentColor,
    detectedAccentColor: s.detectedAccentColor, pageCount: s.pageCount, maxDepth: s.maxDepth,
    previewCurrentPath: s.previewCurrentPath, addedIds: [...s.addedIds], siteUrl: s.siteUrl,
    detectedSiteUrl: s.detectedSiteUrl, detectedSiteUrls: s.detectedSiteUrls, isMenuPaste: s.isMenuPaste,
  }
}

// ── Asset download (panel 4) ─────────────────────────────────────────────────

// Trigger a browser download of `content` as `filename`. Stamps a header
// comment with the helper version + URL so a recipient can trace where the
// file came from. The /* … */ form is valid in both CSS and JS.
function downloadAsset(filename: string, content: string, mimeType: string) {
  const stamped =
    `/* ${filename} — bundled with sidenavHelper v${__APP_VERSION__}\n` +
    `   ${HELPER_URL}\n` +
    `   This is a vendored copy of the au-sidenav asset. */\n\n` +
    content
  const blob = new Blob([stamped], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

// ── Section label (mirrors heroHelper) ───────────────────────────────────────

interface SectionLabelProps {
  number: number
  title: string
  done: boolean
}

function SectionLabel({ number, title, done }: SectionLabelProps) {
  return (
    <div className="flex items-center gap-2 mb-3">
      <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0
        ${done ? 'bg-green-500 text-white' : 'bg-blue-600 text-white'}`}>
        {done ? '✓' : number}
      </div>
      <h2 className="text-base font-semibold text-gray-800">{title}</h2>
    </div>
  )
}

// ── App ──────────────────────────────────────────────────────────────────────

export default function App() {
  const [state, setState] = useState<State>(initialAppState)
  const [copied, setCopied] = useState(false)
  // Expanded mode hides cols 1 & 4 and reshapes cols 2/3 to a 3:1 ratio
  // (Edit menu + Live preview only) for iterating on the menu in cramped layouts.
  // Only meaningful at the lg breakpoint; below that, columns stack and the
  // toggle has no visual effect.
  const [expanded, setExpanded] = useState(false)
  // Compare-with-Site-Index mode: hides cols 1 & 4 and inserts a ComparePanel
  // between the Edit Menu and Live Preview. Same lg-breakpoint behavior as
  // `expanded`. Mutually exclusive with `expanded` — toggling either off the
  // other so the layout never tries to honor both at once.
  const [compareMode, setCompareMode] = useState(false)
  // Live preview viewport. Mobile renders in a phone-width frame (the sidenav's
  // mobile layout is a media query); Desktop is the inline preview.
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'mobile'>('desktop')
  // Simulated current page for the placeholder example shown before any paste.
  const [exampleCurrentPath, setExampleCurrentPath] = useState(EXAMPLE_CURRENT_PATH)
  const pasteRef = useRef<HTMLDivElement | null>(null)
  const sitePasteRef = useRef<HTMLDivElement | null>(null)

  const { forest, rootId, headerText, rootMode, hrefMode, includeCss, includeJs, accentColor, detectedAccentColor, pageCount, maxDepth, parseError, previewCurrentPath, addedIds, siteUrl, detectedSiteUrl, detectedSiteUrls, isMenuPaste, siteIndexForest, siteIndexParseError, siteIndexUrl, detectedSiteIndexUrl, detectedSiteIndexUrls, decisions, manualPairs, rejectedPairs, confirmedPairs, manualScope, undoForest } = state
  const confirmedPairSet = useMemo(() => new Set(confirmedPairs), [confirmedPairs])

  const hasForest = forest.length > 0
  const detectedAccentName = ACCENT_PRESETS.find(p => p.hex === detectedAccentColor)?.name
  const hasPickedRoot = rootId !== null && findNode(forest, rootId) !== null
  const activeForest = useMemo(() => rootId ? selectSubtree(forest, rootId) : forest, [forest, rootId])

  // The editable tree mirrors what the generated HTML will contain. When a
  // root is picked, reshape based on rootMode so what the user edits matches
  // what they'll get. Top-level reorders in 'sibling' mode are translated
  // to operate on the underlying root.children (see handleReorder).
  const displayedForest = useMemo(() => {
    if (!hasPickedRoot || activeForest.length !== 1) return activeForest
    const root = activeForest[0]
    if (rootMode === 'hide') return root.children
    if (rootMode === 'sibling') return [{ ...root, children: [] }, ...root.children]
    return activeForest
  }, [activeForest, hasPickedRoot, rootMode])

  const generatedHtml = useMemo(
    () => hasForest
      ? generateSidenavHtml(activeForest, {
          headerText,
          rootMode: hasPickedRoot ? rootMode : 'parent',
          hrefMode,
        })
      : '',
    [hasForest, activeForest, headerText, rootMode, hrefMode, hasPickedRoot],
  )

  // Before anything is pasted, the preview shows a placeholder example menu
  // (Parent / Child / Grandchild / Sibling). It never feeds the output below.
  const exampleHtml = useMemo(() => generateSidenavHtml(EXAMPLE_FOREST), [])
  const previewHtml = hasForest ? generatedHtml : exampleHtml
  const previewPath = hasForest ? previewCurrentPath : exampleCurrentPath
  const mobilePreviewDoc = useMemo(
    () => previewDevice === 'mobile'
      ? buildMobilePreviewDoc({
          navHtml: previewHtml,
          css: applyAccentColor(sidenavCss, accentColor) + '\n' + PREVIEW_EXTERNAL_CSS,
          js: sidenavJs,
          currentPath: previewPath,
        })
      : '',
    [previewDevice, previewHtml, accentColor, previewPath],
  )

  // The bare <nav> is what the live preview consumes — its CSS and JS are
  // already attached to the helper's document. The output panel optionally
  // wraps that nav with <style>/<script> blocks for users whose deployment
  // can't reference the assets externally. The provenance comment is always
  // first so it's the first thing a future reader sees regardless of which
  // embed toggles are on.
  const outputHtml = useMemo(() => {
    if (!generatedHtml) return ''
    const provenance = `<!-- Generated by sidenavHelper v${__APP_VERSION__} — ${HELPER_URL} -->\n`
    const css = includeCss ? `<style>\n${applyAccentColor(sidenavCss, accentColor)}\n</style>\n` : ''
    const js = includeJs ? `\n<script>\n${sidenavJs}\n</script>` : ''
    return provenance + css + generatedHtml + js
  }, [generatedHtml, includeCss, includeJs, accentColor])


  // ── Handlers ───────────────────────────────────────────────────────────────

  const ingestHtml = (result: ParseResult) => {
    if (result.forest.length === 0) {
      setState(s => ({
        ...s,
        forest: [],
        rootId: null,
        pageCount: 0,
        maxDepth: 0,
        parseError: 'No links or list items found. Paste a hierarchical list of <ul>/<li>/<a> tags — either a copied site-index page or its raw source HTML.',
        isMenuPaste: false,
        siteIndexHtml: '',
        siteIndexForest: null,
        siteIndexParseError: '',
        siteIndexUrl: '',
        detectedSiteIndexUrl: '',
        detectedSiteIndexUrls: [],
        decisions: {},
        manualPairs: [],
        rejectedPairs: [],
        confirmedPairs: [],
        manualScope: null,
      }))
      setCompareMode(false)
      return
    }
    const detectedList = detectSiteUrls(result.forest)
    const detected = detectedList[0] ?? ''
    let forest = applySiteUrl(result.forest, detected)
    // If the paste is a previously-generated au-sidenav menu AND its top-level
    // shape matches sibling-mode rooting (first item is a leaf, every other
    // top-level item is strictly under its URL), restore the rooted shape so
    // the user gets their original rootId/rootMode back. Without this, compare
    // mode flags every one of the root's children as a phantom 'moved' entry.
    //
    // If detection misfires, the user can re-paste; "Use entire sitemap"
    // clears rootId but leaves the reshaped forest in place (no clean undo).
    // detectSiblingModeRoot is deliberately strict to make false positives rare.
    let nextRootId: string | null = null
    let nextRootModeOverride: RootMode | null = null
    if (result.isAuSidenavOutput) {
      const sibling = detectSiblingModeRoot(forest)
      if (sibling) {
        const root = forest[sibling.rootIndex]
        const rest = forest.filter((_, i) => i !== sibling.rootIndex)
        forest = [{ ...root, children: rest }]
        nextRootId = root.id
        nextRootModeOverride = 'sibling'
      }
    }
    // Round-trip a previously-generated menu's custom header. The default is
    // "In this section"; only override when the pasted markup carried a real
    // custom header so a fresh sitemap paste doesn't clobber the user's edits.
    const hasCustomHeader =
      result.detectedHeaderText !== '' && result.detectedHeaderText !== 'In this section'
    setState(s => ({
      ...s,
      forest,
      rootId: nextRootId,
      rootMode: nextRootModeOverride ?? s.rootMode,
      pageCount: result.pageCount,
      maxDepth: result.maxDepth,
      parseError: '',
      siteUrl: detected,
      detectedSiteUrl: detected,
      detectedSiteUrls: detectedList,
      headerText: hasCustomHeader ? result.detectedHeaderText : s.headerText,
      // Round-trip a previously-generated menu's accent color. Only override
      // when the paste carried one, so a site-index paste (or a menu copied
      // without its <style>) keeps the user's current choice.
      accentColor: result.detectedAccentColor ?? s.accentColor,
      detectedAccentColor: result.detectedAccentColor ?? '',
      // A new menu paste invalidates any pending compare flow.
      isMenuPaste: result.isAuSidenavOutput,
      siteIndexHtml: '',
      siteIndexForest: null,
      siteIndexParseError: '',
      siteIndexUrl: '',
      detectedSiteIndexUrl: '',
      detectedSiteIndexUrls: [],
      decisions: {},
      manualPairs: [],
      rejectedPairs: [],
      confirmedPairs: [],
      manualScope: null,
    }))
    // Exit compare mode whenever the menu changes — the previous comparison
    // doesn't apply to the new paste.
    setCompareMode(false)
  }

  // Parse a fresh site-index HTML for comparison against the customized menu.
  // Skips the menu-side reshaping (no rootId, no rootMode) — the comparison
  // always operates on the full forest, since the user's pick of a root is a
  // rendering choice, not a structural one.
  // Returns true when the paste parsed into a usable forest. The caller uses
  // this to decide whether to switch into the compare layout — a failed parse
  // keeps the user on the paste box (with the error) rather than dropping them
  // into an empty compare panel.
  const ingestSiteIndexHtml = (result: ParseResult, source: string): boolean => {
    if (result.forest.length === 0) {
      setState(s => ({
        ...s,
        siteIndexHtml: source,
        siteIndexForest: null,
        siteIndexParseError: 'No links or list items found in the site index paste.',
        siteIndexUrl: '',
        detectedSiteIndexUrl: '',
        detectedSiteIndexUrls: [],
      }))
      return false
    }
    // Classify the site index against its OWN detected root, independent of the
    // menu's siteUrl. The two forests can use different URL conventions (the
    // menu root-relative, the index absolute), so each needs its own root to
    // mark external links correctly — without this, externals added from the
    // index would lose their `external` flag (see ComparePanel's accept flow).
    const detectedList = detectSiteUrls(result.forest)
    const detected = detectedList[0] ?? ''
    const classified = applySiteUrl(result.forest, detected)
    // parseSitemapHtml reset the id counter to 0 and ran up to N. The menu
    // forest already has ids in the 'n*' range from an earlier parse — advance
    // the counter past the union so any later makeNode() call (e.g. "+ Add
    // page") produces ids that don't collide with existing menu nodes.
    setState(s => {
      ensureIdsPast(s.forest, classified)
      return {
        ...s,
        siteIndexHtml: source,
        siteIndexForest: classified,
        siteIndexParseError: '',
        siteIndexUrl: detected,
        detectedSiteIndexUrl: detected,
        detectedSiteIndexUrls: detectedList,
        // A fresh site index supersedes any previously-rejected entries —
        // they were keyed against the previous diff and may not match anymore.
        decisions: {},
        manualPairs: [],
        rejectedPairs: [],
        confirmedPairs: [],
        // A fresh site index also clears any manual scope override — the new
        // index may have a different shape than the one the user scoped against.
        manualScope: null,
      }
    })
    return true
  }

  // Paste handler for the second paste box (shown under the main paste once a
  // menu paste is detected). On a successful parse it switches into the compare
  // layout so the diff appears immediately; on failure it leaves the user on
  // the paste box, where ingestSiteIndexHtml has surfaced the error.
  const handleSitePaste = (e: RClipboardEvent<HTMLDivElement>) => {
    e.preventDefault()
    // Same dual-flavor parse as handlePaste — accept raw source HTML as well as
    // a copied rendered page (see parseBestSitemap).
    const { result, source } = parseBestSitemap(
      e.clipboardData.getData('text/html'),
      e.clipboardData.getData('text/plain'),
    )
    if (!source) return
    if (ingestSiteIndexHtml(result, source)) {
      setExpanded(false)
      setCompareMode(true)
    }
  }

  const handleClearSiteIndex = () => {
    setState(s => ({
      ...s,
      siteIndexHtml: '',
      siteIndexForest: null,
      siteIndexParseError: '',
      siteIndexUrl: '',
      detectedSiteIndexUrl: '',
      detectedSiteIndexUrls: [],
      decisions: {},
      manualPairs: [],
      rejectedPairs: [],
      confirmedPairs: [],
      manualScope: null,
    }))
    // Drop back to the default layout so the (now-only) site-index paste box
    // in column 1 is visible again for a re-paste.
    setCompareMode(false)
    if (sitePasteRef.current) sitePasteRef.current.innerHTML = ''
  }

  // Record one review decision. Nothing is applied here — the plan and the
  // forest stay untouched until Apply, which is what keeps the change list
  // stable (and reversible) while the user works through it.
  const handleSetDecision = (changeId: string, optionId: string) => {
    setState(s => ({ ...s, decisions: { ...s.decisions, [changeId]: optionId } }))
  }

  // Pair a missing menu page with a new site page by hand, or undo that. Either
  // rebuilds the plan; decisions on surviving change ids are kept.
  const handlePair = (menuNodeId: string, siteHref: string) => {
    setState(s => ({
      ...s,
      manualPairs: [
        ...s.manualPairs.filter(p => p.menuNodeId !== menuNodeId && p.siteHref !== siteHref),
        { menuNodeId, siteHref },
      ],
      rejectedPairs: s.rejectedPairs.filter(p => !(p.menuNodeId === menuNodeId && p.siteHref === siteHref)),
    }))
  }
  // "Not the same page", for any pair: one made by hand is dropped, and the
  // pair is remembered so automatic matching doesn't connect it again.
  const handleUnpair = (menuNodeId: string, siteHref: string) => {
    setState(s => ({
      ...s,
      manualPairs: s.manualPairs.filter(p => p.menuNodeId !== menuNodeId),
      rejectedPairs: [
        ...s.rejectedPairs.filter(p => !(p.menuNodeId === menuNodeId && p.siteHref === siteHref)),
        { menuNodeId, siteHref },
      ],
      confirmedPairs: s.confirmedPairs.filter(k => k !== pairKey(menuNodeId, siteHref)),
    }))
  }
  const handleConfirmPairs = (keys: string[], on: boolean) => {
    setState(s => ({
      ...s,
      confirmedPairs: on
        ? [...new Set([...s.confirmedPairs, ...keys])]
        : s.confirmedPairs.filter(k => !keys.includes(k)),
    }))
  }

  // Commit the whole reviewed plan in one step. ReviewMode has already run
  // applyPlan to build (and preview) this forest, so there is nothing left to
  // compute — just swap it in and leave review mode. Undo is the previous
  // forest, kept in `undoForest`.
  const handleApplyPlan = (nextForest: SitemapNode[]) => {
    setState(s => ({
      ...s,
      forest: nextForest,
      undoForest: s.forest,
      // The merge is done; drop the index so the editor isn't still offering to
      // re-review a comparison the user has already resolved.
      siteIndexHtml: '',
      siteIndexForest: null,
      siteIndexUrl: '',
      detectedSiteIndexUrl: '',
      detectedSiteIndexUrls: [],
      decisions: {},
      manualPairs: [],
      rejectedPairs: [],
      confirmedPairs: [],
      manualScope: null,
    }))
    setCompareMode(false)
    if (sitePasteRef.current) sitePasteRef.current.innerHTML = ''
  }

  const handleUndoApply = () => {
    setState(s => (s.undoForest ? { ...s, forest: s.undoForest, undoForest: null } : s))
  }

  // Manual compare-scope override. null = autodetect, '' = whole site index,
  // otherwise an explicit branch prefix. Fed into filterSiteIndexByScope.
  const handleSetScope = (scope: string | null) => {
    setState(s => ({ ...s, manualScope: scope }))
  }

  // Layout toggle: cols 1 + 4 hide, Edit Menu + Compare panel take 3/4 of the
  // page, Live Preview gets the remaining 1/4. Mutually exclusive with the
  // existing `expanded` mode (Edit Menu + Preview only).
  const handleToggleCompare = () => {
    setCompareMode(m => {
      const next = !m
      if (next) setExpanded(false)
      return next
    })
  }

  const handleToggleExpand = () => {
    setExpanded(e => {
      const next = !e
      if (next) setCompareMode(false)
      return next
    })
  }

  const handlePaste = (e: RClipboardEvent<HTMLDivElement>) => {
    e.preventDefault()
    // Parse both clipboard flavors and keep whichever yields a real forest:
    // a rendered page puts real DOM in text/html, while copying source from a
    // code/view-source pane puts syntax-highlight noise there and the actual
    // markup in text/plain. text/plain also covers a hand-typed list of URLs.
    const { result } = parseBestSitemap(
      e.clipboardData.getData('text/html'),
      e.clipboardData.getData('text/plain'),
    )
    ingestHtml(result)
  }

  // Strip the auto-added " Home" suffix from a root, but only when we know we
  // added it ourselves (label is exactly `${defaultLabel} Home`). If the user
  // edited the label further, or "Home" was part of the original label, this
  // is a no-op.
  const stripAutoHomeSuffix = (forest: SitemapNode[], id: string | null): SitemapNode[] => {
    if (!id) return forest
    const node = findNode(forest, id)
    if (!node || node.label !== `${node.defaultLabel} Home`) return forest
    return renameNode(forest, id, node.defaultLabel)
  }

  // Auto-suggest "${defaultLabel} Home" as the root's label, but only if the
  // user hasn't customized it. Reused by handleSetRoot and handleRootMode.
  const applyAutoHomeSuffix = (forest: SitemapNode[], id: string): SitemapNode[] => {
    const node = findNode(forest, id)
    if (!node || node.label !== node.defaultLabel) return forest
    return renameNode(forest, id, `${node.defaultLabel} Home`)
  }

  // When picking a root in 'sibling' mode, suggest "{name} Home" as the
  // root's label. When switching away from a previously-picked root, undo
  // any auto-added " Home" suffix on the old root so it doesn't linger.
  const handleSetRoot = (id: string | null) =>
    setState(s => {
      const oldRootId = s.rootId
      let forest = oldRootId !== id ? stripAutoHomeSuffix(s.forest, oldRootId) : s.forest
      if (id !== null && s.rootMode === 'sibling') {
        forest = applyAutoHomeSuffix(forest, id)
      }
      return { ...s, rootId: id, forest }
    })

  const handleRename = (id: string, label: string) =>
    setState(s => ({ ...s, forest: renameNode(s.forest, id, label) }))

  const handleToggleInclude = (id: string, included: boolean) =>
    setState(s => ({ ...s, forest: setIncluded(s.forest, id, included) }))

  // In 'sibling' mode, the displayed top-level mixes the pinned root row
  // (index 0) with the root's actual children (indices 1+). Translate any
  // top-level drag into a reorder of root.children with both indices shifted
  // by -1. Drags that involve the pinned root row never reach this handler
  // because the root's drag handle is disabled.
  const handleReorder = (parentId: string | null, fromIndex: number, toIndex: number) =>
    setState(s => {
      if (parentId === null && s.rootMode === 'sibling' && s.rootId) {
        return {
          ...s,
          forest: reorderSiblings(s.forest, s.rootId, fromIndex - 1, toIndex - 1),
        }
      }
      return { ...s, forest: reorderSiblings(s.forest, parentId, fromIndex, toIndex) }
    })

  const handlePromote = (id: string) =>
    setState(s => ({ ...s, forest: promoteNode(s.forest, id) }))

  const handleDemote = (id: string) =>
    setState(s => ({ ...s, forest: demoteNode(s.forest, id) }))

  // Adds a child under the named parent. The new id is recorded in addedIds
  // so the row gets a delete button and an auto-opened URL editor.
  const handleAddChild = (parentId: string) =>
    setState(s => {
      const node = makeNode()
      const nextAdded = new Set(s.addedIds)
      nextAdded.add(node.id)
      return { ...s, forest: addFirstChild(s.forest, parentId, node), addedIds: nextAdded }
    })

  // Adds a sibling at the level identified by parentId. The 'sibling' rootMode
  // shows the picked root pinned at index 0 of the displayed top level, with
  // the root's actual children below it — so a top-level "+ Add page" in that
  // mode must append to the underlying root's children, not to the forest.
  const handleAddSibling = (parentId: string | null) =>
    setState(s => {
      const node = makeNode()
      const nextAdded = new Set(s.addedIds)
      nextAdded.add(node.id)
      if (parentId === null && s.rootMode === 'sibling' && s.rootId) {
        return { ...s, forest: addChild(s.forest, s.rootId, node), addedIds: nextAdded }
      }
      return { ...s, forest: addChild(s.forest, parentId, node), addedIds: nextAdded }
    })

  const handleDelete = (id: string) =>
    setState(s => {
      const nextAdded = new Set(s.addedIds)
      nextAdded.delete(id)
      return { ...s, forest: removeNode(s.forest, id), addedIds: nextAdded }
    })

  const handleSetHref = (id: string, href: string) =>
    setState(s => ({ ...s, forest: setHref(s.forest, id, href) }))

  const handleSetExternal = (id: string, external: boolean) =>
    setState(s => ({ ...s, forest: setExternal(s.forest, id, external) }))

  // Called by SiteUrlField when its local draft becomes valid (debounced).
  // App takes the value as-is and re-classifies the forest. Invalid drafts
  // never reach here — they stay in the child's local state.
  const handleSiteUrlCommit = (value: string) => {
    setState(s => ({ ...s, siteUrl: value, forest: applySiteUrl(s.forest, value) }))
  }

  const handleRevertSiteUrl = () => {
    setState(s => ({
      ...s,
      siteUrl: s.detectedSiteUrl,
      forest: applySiteUrl(s.forest, s.detectedSiteUrl),
    }))
  }

  // Same as the menu's Site URL handlers, but for the site-index root — keeps
  // siteIndexForest classified so future "added" accepts carry the right
  // `external` flag. The site index uses its own root because it may follow a
  // different URL convention (absolute) than the menu (root-relative).
  const handleSiteIndexUrlCommit = (value: string) => {
    setState(s => ({
      ...s,
      siteIndexUrl: value,
      siteIndexForest: s.siteIndexForest ? applySiteUrl(s.siteIndexForest, value) : s.siteIndexForest,
    }))
  }

  const handleRevertSiteIndexUrl = () => {
    setState(s => ({
      ...s,
      siteIndexUrl: s.detectedSiteIndexUrl,
      siteIndexForest: s.siteIndexForest
        ? applySiteUrl(s.siteIndexForest, s.detectedSiteIndexUrl)
        : s.siteIndexForest,
    }))
  }

  const handleHeaderText = (val: string) =>
    setState(s => ({ ...s, headerText: val }))

  const handleRootMode = (mode: RootMode) =>
    setState(s => {
      if (mode === s.rootMode || !s.rootId) return { ...s, rootMode: mode }
      // Apply the suffix when entering sibling mode; remove it when leaving.
      const forest = mode === 'sibling'
        ? applyAutoHomeSuffix(s.forest, s.rootId)
        : stripAutoHomeSuffix(s.forest, s.rootId)
      return { ...s, rootMode: mode, forest }
    })

  const handleHrefMode = (mode: HrefMode) =>
    setState(s => ({ ...s, hrefMode: mode }))

  const handleIncludeCss = (val: boolean) =>
    setState(s => ({ ...s, includeCss: val }))

  const handleIncludeJs = (val: boolean) =>
    setState(s => ({ ...s, includeJs: val }))

  const handleAccentColor = (color: string) =>
    setState(s => ({ ...s, accentColor: color }))

  const handleSelectPreviewPath = (href: string) =>
    setState(s => ({ ...s, previewCurrentPath: href }))

  const handleCopy = () => {
    if (!outputHtml) return
    navigator.clipboard.writeText(outputHtml).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  // Autosave the menu (debounced). An empty editor clears the saved draft.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        if (state.forest.length) localStorage.setItem(DRAFT_KEY, JSON.stringify(toDraft(state)))
        else localStorage.removeItem(DRAFT_KEY)
      } catch {
        // storage full or blocked → keep working without autosave
      }
    }, 400)
    return () => clearTimeout(t)
  }, [state])

  const settingsAreDefault = (Object.keys(SETTINGS_DEFAULTS) as (keyof typeof SETTINGS_DEFAULTS)[])
    .every(k => state[k] === SETTINGS_DEFAULTS[k])

  // Reset only the output settings, keeping the pages and their edits.
  const handleResetSettings = () => setState(s => ({ ...s, ...SETTINGS_DEFAULTS }))

  const handleReset = () => {
    try { localStorage.removeItem(DRAFT_KEY) } catch { /* ignore */ }
    setState(INITIAL_STATE)
    setCopied(false)
    setCompareMode(false)
    if (pasteRef.current) pasteRef.current.innerHTML = ''
    if (sitePasteRef.current) sitePasteRef.current.innerHTML = ''
  }

  // Infer the menu's original branch from its hrefs — the common URL-path
  // prefix of the menu's top-level branches. When non-empty, the diff only
  // compares within that subtree of the site index, hiding noise from pages
  // outside the user's original root pick.
  const autoScope = useMemo(() => detectMenuScope(forest), [forest])
  // Effective scope: the manual override when set, else the autodetected scope.
  // Uses ?? (not ||) so an explicit '' (whole site index) is honored.
  const menuScope = manualScope ?? autoScope
  // Candidate branches the manual-override control offers (in addition to its
  // own "Auto" and "Whole site index" choices).
  const scopeCandidates = useMemo(() => listScopeCandidates(forest), [forest])
  const scopedSiteForest = useMemo(
    () => siteIndexForest ? filterSiteIndexByScope(siteIndexForest, menuScope, forest) : null,
    [siteIndexForest, menuScope, forest],
  )

  // The consolidated review plan. Derived purely from (menu, scoped index), NOT
  // from the decisions — so working through the review never reshuffles the
  // list or re-keys a change out from under the user. Applying happens once, at
  // the end, in ReviewMode.
  const plan = useMemo(
    () =>
      scopedSiteForest
        ? buildMergePlan(forest, scopedSiteForest, { rootId, manualPairs, rejectedPairs })
        : null,
    [forest, scopedSiteForest, rootId, manualPairs, rejectedPairs],
  )
  // Seed defaults for any change the user hasn't touched. Keeping this out of
  // state means a rebuilt plan (new scope, new paste) picks up defaults for new
  // changes while decisions on surviving change ids are preserved.
  const effectiveDecisions = useMemo(
    () => (plan ? { ...defaultDecisions(plan), ...decisions } : {}),
    [plan, decisions],
  )
  const changeCount = plan?.changes.length ?? 0

  // Standing validation, independent of the compare flow: au-sidenav's
  // current-page detection stops at the FIRST link matching the visitor's path,
  // so the same page linked twice leaves the second copy unreachable and
  // expands the wrong section. Runs on the forest the user will actually copy.
  const duplicateGroups = useMemo(() => findDuplicateLinks(activeForest), [activeForest])
  const unreachableIds = useMemo(() => unreachableLinkIds(duplicateGroups), [duplicateGroups])

  // Review takes over the whole workspace, so only enter it when there is
  // actually something to review.
  const inReview = compareMode && siteIndexForest !== null && plan !== null

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 to-blue-50 flex flex-col">
      <div className="flex-1 w-full py-2 px-4">

        {/* Nav row: same height and spacing as the sister apps' (which hold an
            Import button on the right), so switching tools doesn't shift the page. */}
        <div className="mb-2 min-h-8 flex items-center justify-between gap-3">
        <nav className="text-sm" aria-label="Tool selector">
          {NAV_ITEMS.map((item, i) => (
            <span key={item.id}>
              {i > 0 && <span className="mx-2 text-gray-300">|</span>}
              {item.kind === 'external' ? (
                <a href={item.href} className="text-gray-500 hover:text-blue-600 hover:underline">{item.label}</a>
              ) : (
                <span className="font-semibold text-blue-600" aria-current="page">{item.label}</span>
              )}
            </span>
          ))}
        </nav>
        </div>

        {/* Header */}
        <header className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h1 className="text-xl font-bold text-gray-900">Sidenav Helper</h1>
          <p className="text-sm text-gray-500">
            Paste a styled site-index page, pick a root, edit pages, copy a paste-ready sidenav.
          </p>
        </header>

        {/* ── REVIEW WORKSPACE ──
            Merging is a mode, not a fifth column. It replaces the editor
            entirely: the editor mutates the forest the review is staged
            against, the raw site-index tree is no longer something you act on,
            and the live preview shows the pre-merge menu. Showing any of them
            beside the review would invite exactly the confusion this rework
            exists to remove. */}
        {inReview && plan && scopedSiteForest ? (
          <ReviewMode
            menuForest={forest}
            siteForest={scopedSiteForest}
            rootId={hasPickedRoot ? rootId : null}
            menuSiteUrl={siteUrl}
            plan={plan}
            decisions={effectiveDecisions}
            onSetDecision={handleSetDecision}
            onPair={handlePair}
            onUnpair={handleUnpair}
            confirmedPairs={confirmedPairSet}
            onConfirmPairs={handleConfirmPairs}
            onCancel={handleClearSiteIndex}
            onApply={handleApplyPlan}
            settingsSummary={`Comparing within ${formatScopeLabel(menuScope)}`}
            settings={
              <div className="space-y-2 max-w-xl">
                <SiteUrlField
                  label="Site index URL"
                  appliedSiteUrl={siteIndexUrl}
                  detectedSiteUrl={detectedSiteIndexUrl}
                  detectedSiteUrls={detectedSiteIndexUrls}
                  hasForest={siteIndexForest !== null}
                  onCommit={handleSiteIndexUrlCommit}
                  onRevert={handleRevertSiteIndexUrl}
                />
                <label className="flex items-center gap-2 text-[11px] text-gray-600">
                  <span className="shrink-0">Compare within</span>
                  <select
                    value={manualScope === null ? '__auto__' : manualScope}
                    onChange={e => handleSetScope(e.target.value === '__auto__' ? null : e.target.value)}
                    className="flex-1 min-w-0 text-[11px] border border-gray-300 rounded px-1.5 py-0.5 font-mono bg-white"
                  >
                    <option value="__auto__">Auto-detected: {formatScopeLabel(autoScope)}</option>
                    <option value="">Whole site index</option>
                    {scopeCandidates.map(c => (
                      <option key={c} value={c}>{formatScopeLabel(c)}</option>
                    ))}
                  </select>
                </label>
                <p className="text-[11px] text-gray-400">
                  Changing either rebuilds the list of changes. Decisions you have already made are
                  kept wherever the same change still exists.
                </p>
              </div>
            }
          />
        ) : (
        <>
        <ToolActions
          canDiscard={hasForest || !settingsAreDefault}
          onDiscard={handleReset}
          discardWhat="this menu and its settings"
          onResetSettings={handleResetSettings}
          canResetSettings={!settingsAreDefault}
          resetHint="Accent color, header text, root display, link format, and the embed options go back to their defaults. Your pages are kept."
        />
        <div className="flex flex-col lg:flex-row gap-4 items-start">

          {/* ── COL 1: Paste + Choose root ── */}
          <div className={`w-full lg:flex-1 lg:min-w-0 space-y-4 ${expanded ? 'lg:hidden' : ''}`}>

            {/* Section 1: Paste */}
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
              <SectionLabel number={1} title="Paste a site index or sidenav" done={hasForest} />
              <p className="text-xs text-gray-500 mb-2">
                Open a site-index or an existing sidenav in your browser, copy it, then paste here. Works best if your paste contained a hierarchical list based on <code className="px-1 py-0.5 rounded bg-gray-100 text-gray-700 font-mono text-[11px]">&lt;ul&gt;</code>, <code className="px-1 py-0.5 rounded bg-gray-100 text-gray-700 font-mono text-[11px]">&lt;li&gt;</code>, and <code className="px-1 py-0.5 rounded bg-gray-100 text-gray-700 font-mono text-[11px]">&lt;a&gt;</code> tags.
              </p>
              <div
                ref={pasteRef}
                contentEditable
                suppressContentEditableWarning
                onPaste={handlePaste}
                className="min-h-[80px] w-full px-3 py-2 border-2 border-dashed border-blue-300 rounded-lg text-xs text-gray-600 bg-blue-50/40 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 cursor-text"
                aria-label="Paste site index or existing sidenav here"
              />
              {hasForest && (
                <p className="mt-2 text-xs text-green-700 font-medium">
                  ✓ Captured {pageCount} page{pageCount === 1 ? '' : 's'} across {maxDepth} level{maxDepth === 1 ? '' : 's'}{isMenuPaste ? ' from a pasted sidenav' : ''}.
                </p>
              )}
              {hasForest && detectedSiteUrl && (
                <p className="mt-1 text-xs text-green-700 font-medium">
                  ✓ Detected site URL <code className="font-mono">{detectedSiteUrl}</code>
                </p>
              )}
              {hasForest && detectedAccentColor && (
                <p className="mt-1 text-xs text-green-700 font-medium flex items-center gap-1">
                  ✓ Detected accent color
                  <span
                    aria-hidden="true"
                    className="inline-block w-3 h-3 rounded-sm border border-gray-300"
                    style={{ backgroundColor: detectedAccentColor }}
                  />
                  <code className="font-mono">{detectedAccentColor}</code>
                  {detectedAccentName && <span className="font-normal">({detectedAccentName})</span>}
                </p>
              )}
              {/* Collapsed sub-menus are display:none in the rendered sidenav, so
                  copying a rendered page drops their children from the clipboard.
                  Pasting the source HTML keeps every level — nudge the user there
                  if items look missing. Only relevant for sidenav pastes. */}
              {isMenuPaste && (
                <p className="mt-1 text-xs text-blue-700">
                  ⓘ Items missing? Collapsed menu items aren't included when you copy. Fully expand the menu before copying, or copy its source HTML.
                </p>
              )}
              {parseError && (
                <p className="mt-2 text-xs text-red-600">{parseError}</p>
              )}
            </div>

            {/* Compare entry: appears once a previously-generated menu is pasted.
                Pasting a fresh site index here parses it and switches into the
                compare layout (see handleSitePaste). Replaces the old hidden
                paste box that lived inside ComparePanel. */}
            {isMenuPaste && (
              <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
                <h2 className="text-base font-semibold text-gray-800 mb-2">Compare sidenav against a site index</h2>
                <p className="text-xs text-gray-500 mb-2">
                  Optionally paste a site index here to compare your sidenav to it and choose which differences to approve or reject.
                </p>
                <div
                  ref={sitePasteRef}
                  contentEditable
                  suppressContentEditableWarning
                  onPaste={handleSitePaste}
                  className="min-h-[80px] w-full px-3 py-2 border-2 border-dashed border-blue-300 rounded-lg text-xs text-gray-600 bg-blue-50/40 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 cursor-text"
                  aria-label="Paste fresh site index to compare"
                />
                {siteIndexParseError && (
                  <p className="mt-2 text-xs text-red-600">{siteIndexParseError}</p>
                )}
              </div>
            )}

            {/* Section 2: Choose root */}
            <div className={`bg-white rounded-xl shadow-sm border border-gray-100 p-4 transition-opacity
              ${hasForest ? 'opacity-100' : 'opacity-50 pointer-events-none'}`}>
              <SectionLabel number={2} title="Choose the root" done={hasPickedRoot} />
              <p className="text-xs text-gray-500 mb-2">
                Select the root—the page which is the parent of the pages that should appear in the menu.
              </p>
              <div className="border border-gray-200 rounded-lg max-h-48 overflow-auto">
                <RootPicker forest={forest} rootId={rootId} onPick={handleSetRoot} />
              </div>

              {hasPickedRoot && (
                <button
                  onClick={() => handleSetRoot(null)}
                  className="mt-2 text-xs text-blue-600 hover:text-blue-800 underline"
                >
                  Use entire sitemap
                </button>
              )}

              {hasPickedRoot && (
                <fieldset className="mt-3">
                  <legend className="text-xs font-medium text-gray-700 mb-1">Root display</legend>
                  <div className="space-y-1">
                    {([
                      ['sibling', 'Show root as sibling (default)', 'Root appears as the first item with "Home" appended and its children as siblings.'],
                      ['hide', 'Omit root', 'Root is omitted; only its children appear.'],
                      ['parent', 'Show root as parent', 'Root appears as a parent item, with its children collapsed.'],
                      ['parent-expanded', 'Show root as parent (children expanded)', 'Root appears as a parent item, with its children expanded by default.'],
                    ] as const).map(([value, label, hint]) => (
                      <label key={value} className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                        <input
                          type="radio"
                          name="rootMode"
                          value={value}
                          checked={rootMode === value}
                          onChange={() => handleRootMode(value)}
                          className="mt-0.5 shrink-0"
                        />
                        <span>
                          <span className="font-medium">{label}</span>
                          <span className="block text-[11px] text-gray-500">{hint}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              <SiteUrlField
                appliedSiteUrl={siteUrl}
                detectedSiteUrl={detectedSiteUrl}
                detectedSiteUrls={detectedSiteUrls}
                hasForest={hasForest}
                onCommit={handleSiteUrlCommit}
                onRevert={handleRevertSiteUrl}
              />

              <fieldset className="mt-3" disabled={!siteUrl}>
                <legend className={`text-xs font-medium mb-1 ${siteUrl ? 'text-gray-700' : 'text-gray-400'}`}>Internal link format</legend>
                <label className={`flex items-start gap-2 text-xs ${siteUrl ? 'text-gray-700 cursor-pointer' : 'text-gray-400 cursor-not-allowed'}`}>
                  <input
                    type="checkbox"
                    checked={hrefMode === 'absolute'}
                    onChange={e => handleHrefMode(e.target.checked ? 'absolute' : 'site-root-relative')}
                    className="mt-0.5 shrink-0"
                  />
                  <span>
                    <span className="font-medium">Keep full URL on internal links</span>
                    <span className={`block text-[11px] ${siteUrl ? 'text-gray-500' : 'text-gray-400'}`}>
                      Off (default): internal links are stripped to paths (e.g. <code>/about/team</code>). External links always keep their full URL.
                    </span>
                  </span>
                </label>
              </fieldset>
            </div>

          </div>

          {/* ── COL 2: Edit Menu ── */}
          <div className={`w-full lg:min-w-0 ${expanded || compareMode ? 'lg:flex-[3]' : 'lg:flex-1'}`}>
            <div className={`bg-white rounded-xl shadow-sm border border-gray-100 p-4 transition-opacity
              ${hasForest ? 'opacity-100' : 'opacity-50 pointer-events-none'}`}>
              <div className="flex items-start justify-between gap-2">
                <SectionLabel number={3} title="Edit Menu" done={hasForest} />
                <div className="flex items-center gap-1">
                  {undoForest && (
                    <button
                      type="button"
                      onClick={handleUndoApply}
                      title="Undo the merge you just applied"
                      className="inline-flex shrink-0 items-center gap-1 text-[11px] px-2 py-1 rounded border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
                    >
                      ↩ Undo merge
                    </button>
                  )}
                  {siteIndexForest && changeCount > 0 && (
                    <button
                      type="button"
                      onClick={handleToggleCompare}
                      title="Resume reviewing the site index"
                      className="inline-flex shrink-0 items-center gap-1 text-[11px] px-2 py-1 rounded border border-blue-300 bg-blue-50 text-blue-700"
                    >
                      ⇆ Resume review ({changeCount})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleToggleExpand}
                    title={expanded ? 'Restore all panels' : 'Expand Edit Menu + Preview only'}
                    aria-pressed={expanded}
                    className="hidden lg:inline-flex shrink-0 items-center gap-1 text-[11px] px-2 py-1 rounded border border-gray-200 text-gray-500 hover:text-blue-700 hover:border-blue-300"
                  >
                    {expanded ? '⤢ Collapse' : '⤢ Expand'}
                  </button>
                </div>
              </div>
              <div className="mb-3">
                <AccentColorPicker value={accentColor} onChange={handleAccentColor} />
              </div>
              <div className="mb-3">
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Header text
                </label>
                <input
                  type="text"
                  value={headerText}
                  onChange={e => handleHeaderText(e.target.value)}
                  className="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <p className="text-xs text-gray-500 mb-2">
                Drag rows to reorder within a level. Uncheck to exclude. Type to override the page name.
              </p>
              <DuplicateLinkBanner groups={duplicateGroups} />
              <div className="border border-gray-200 rounded-lg max-h-[640px] overflow-auto p-2">
                <EditableTree
                  nodes={displayedForest}
                  parentId={null}
                  pinnedId={hasPickedRoot && rootMode === 'sibling' ? rootId : null}
                  promoteBoundaryId={hasPickedRoot ? rootId : null}
                  addedIds={addedIds}
                  unreachableIds={unreachableIds}
                  onRename={handleRename}
                  onToggle={handleToggleInclude}
                  onReorder={handleReorder}
                  onAddChild={handleAddChild}
                  onAddSibling={handleAddSibling}
                  onDelete={handleDelete}
                  onSetHref={handleSetHref}
                  onSetExternal={handleSetExternal}
                  onPromote={handlePromote}
                  onDemote={handleDemote}
                />
              </div>
            </div>
          </div>

          {/* ── COL 3: Live preview ── */}
          <div className="w-full lg:flex-1 lg:min-w-0">
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
              <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                <h2 className="text-base font-semibold text-gray-800">Live preview</h2>
                <div className="flex gap-1" role="group" aria-label="Preview screen size">
                  {(['desktop', 'mobile'] as const).map(d => (
                    <button
                      key={d}
                      type="button"
                      aria-pressed={previewDevice === d}
                      onClick={() => setPreviewDevice(d)}
                      className={`px-2 py-0.5 rounded text-xs font-medium transition-colors
                        ${previewDevice === d
                          ? 'bg-blue-600 text-white'
                          : 'bg-white text-gray-500 hover:bg-gray-200 border border-gray-300'}`}
                    >
                      {d === 'desktop' ? 'Desktop' : 'Mobile'}
                    </button>
                  ))}
                </div>
              </div>
              {!hasForest && (
                <p className="mb-2 text-xs text-gray-500">
                  <span className="inline-block mr-1 px-1.5 py-px rounded bg-amber-100 text-amber-800 font-semibold uppercase tracking-wide text-[10px]">Example</span>
                  Paste your site index in step 1 to build your own. Click a page to see how the menu marks where you are.
                </p>
              )}
              {previewDevice === 'mobile' ? (
                <MobilePreview
                  doc={mobilePreviewDoc}
                  onSelectPath={hasForest ? handleSelectPreviewPath : setExampleCurrentPath}
                />
              ) : (
                <SidenavPreview
                  html={previewHtml}
                  accentColor={accentColor}
                  currentPath={previewPath}
                  onSelectPath={hasForest ? handleSelectPreviewPath : setExampleCurrentPath}
                />
              )}
            </div>
          </div>

          {/* ── COL 4: HTML output ── */}
          <div className={`w-full lg:flex-1 lg:min-w-0 ${expanded || compareMode ? 'lg:hidden' : ''}`}>
            <div className={`bg-white rounded-xl shadow-sm border p-4 transition-opacity
              ${hasForest ? 'border-gray-100 opacity-100' : 'border-gray-100 opacity-50 pointer-events-none'}`}>
              <SectionLabel number={4} title="Your HTML code" done={false} />
              {hasForest ? (
                <>
                  <p className="text-xs text-gray-500 mb-3">
                    Copy and paste this into your DNN Text/HTML module.
                  </p>
                  <fieldset className="mb-3 space-y-1">
                    <legend className="text-xs font-medium text-gray-700 mb-1">Include assets inline</legend>
                    <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeCss}
                        onChange={e => handleIncludeCss(e.target.checked)}
                        className="mt-0.5 shrink-0"
                      />
                      <span>
                        <span className="font-medium">Embed CSS in a <code className="px-1 py-0.5 rounded bg-gray-100 text-gray-700 font-mono text-[11px]">&lt;style&gt;</code> tag</span>
                        <span className="block text-[11px] text-gray-500">
                          Useful when you can't reference <code className="font-mono">sidenav.css</code> from the page skin.
                        </span>
                        {!includeCss && (
                          <button
                            type="button"
                            onClick={e => { e.preventDefault(); downloadAsset('sidenav.css', applyAccentColor(sidenavCss, accentColor), 'text/css') }}
                            className="mt-1 text-[11px] text-blue-600 hover:text-blue-800 underline"
                          >
                            Download sidenav.css
                          </button>
                        )}
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeJs}
                        onChange={e => handleIncludeJs(e.target.checked)}
                        className="mt-0.5 shrink-0"
                      />
                      <span>
                        <span className="font-medium">Embed JS in a <code className="px-1 py-0.5 rounded bg-gray-100 text-gray-700 font-mono text-[11px]">&lt;script&gt;</code> tag</span>
                        <span className="block text-[11px] text-gray-500">
                          Useful when you can't reference <code className="font-mono">sidenav.js</code> from the page skin.
                        </span>
                        {!includeJs && (
                          <button
                            type="button"
                            onClick={e => { e.preventDefault(); downloadAsset('sidenav.js', sidenavJs, 'text/javascript') }}
                            className="mt-1 text-[11px] text-blue-600 hover:text-blue-800 underline"
                          >
                            Download sidenav.js
                          </button>
                        )}
                      </span>
                    </label>
                  </fieldset>
                  <div className="bg-gray-900 rounded-lg overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 border-b border-gray-700">
                      <span className="text-xs text-gray-400 font-medium">HTML</span>
                      <button
                        onClick={handleCopy}
                        className={`text-xs font-medium px-3 py-1 rounded-md transition-colors
                          ${copied ? 'bg-green-500 text-white' : 'bg-gray-700 text-gray-200 hover:bg-gray-600'}`}
                      >
                        {copied ? '✓ Copied!' : 'Copy to clipboard'}
                      </button>
                    </div>
                    <pre className="p-3 text-xs text-green-300 overflow-x-auto overflow-y-auto whitespace-pre font-mono leading-relaxed max-h-[500px]">
                      {outputHtml}
                    </pre>
                  </div>
                </>
              ) : (
                <p className="text-xs text-gray-400">
                  Paste a site index to generate the code.
                </p>
              )}
            </div>
          </div>
        </div>
        </>
        )}

      </div>
      <footer className="sticky bottom-0 px-2 py-1 bg-white border-t border-gray-200 flex-shrink-0 flex justify-center sm:justify-end">
        <span className="text-[10px] text-gray-400 leading-none">
          Sidenav Helper v{__APP_VERSION__} •{' '}
          <a className="underline hover:text-blue-500" href={REPO_URL} target="_blank" rel="noreferrer">View on GitHub</a>
        </span>
      </footer>
    </div>
  )
}

// ── Site URL field ──────────────────────────────────────────────────────────

// Owns the typed-but-not-yet-applied draft locally so keystrokes don't trigger
// an App re-render (which would re-walk the forest + regenerate preview every
// keystroke). Only commits upstream when the draft is valid, debounced so a
// burst of typing doesn't flood applySiteUrl. When the applied value changes
// from outside (paste, revert), the draft re-syncs.
interface SiteUrlFieldProps {
  appliedSiteUrl: string
  detectedSiteUrl: string
  detectedSiteUrls: string[]
  hasForest: boolean
  onCommit: (value: string) => void
  onRevert: () => void
  // Field label. Defaults to "Site URL" (the menu's root); the compare panel
  // reuses this component for the site index with label="Site index URL".
  label?: string
}

function SiteUrlField({
  appliedSiteUrl,
  detectedSiteUrl,
  detectedSiteUrls,
  hasForest,
  onCommit,
  onRevert,
  label = 'Site URL',
}: SiteUrlFieldProps) {
  const [draft, setDraft] = useState(appliedSiteUrl)
  const { contains } = Combobox.useFilter({ sensitivity: 'base' })

  // Re-sync draft when the applied value changes from outside (new paste,
  // revert button). The guard prevents resetting the input mid-typing in the
  // common case where the commit we're hearing back is our own. Done during
  // render (tracking the previous prop) rather than in an effect, per
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  const [prevAppliedSiteUrl, setPrevAppliedSiteUrl] = useState(appliedSiteUrl)
  if (appliedSiteUrl !== prevAppliedSiteUrl) {
    setPrevAppliedSiteUrl(appliedSiteUrl)
    if (appliedSiteUrl !== draft) setDraft(appliedSiteUrl)
  }

  // Debounce committing valid drafts so a burst of keystrokes only fires one
  // applySiteUrl + preview regeneration at the end.
  const commitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (commitTimeoutRef.current) clearTimeout(commitTimeoutRef.current)
    }
  }, [])

  const scheduleCommit = (value: string) => {
    if (commitTimeoutRef.current) clearTimeout(commitTimeoutRef.current)
    if (!isValidSiteUrl(value)) return
    commitTimeoutRef.current = setTimeout(() => {
      commitTimeoutRef.current = null
      onCommit(value)
    }, 250)
  }

  const handleInputValueChange = (value: string) => {
    setDraft(value)
    scheduleCommit(value)
  }

  // Explicit selection (Enter on a highlighted item, click): commit immediately
  // and cancel any pending debounced commit.
  const handleValueChange = (value: string | null) => {
    if (value == null) return
    if (commitTimeoutRef.current) {
      clearTimeout(commitTimeoutRef.current)
      commitTimeoutRef.current = null
    }
    setDraft(value)
    if (isValidSiteUrl(value)) onCommit(value)
  }

  const draftInvalid = hasForest && !isValidSiteUrl(draft)

  return (
    <fieldset className="mt-3">
      <legend className="text-xs font-medium text-gray-700 mb-1">{label}</legend>
      <Combobox.Root
        items={detectedSiteUrls}
        inputValue={draft}
        onInputValueChange={handleInputValueChange}
        onValueChange={handleValueChange}
        autoHighlight
        openOnInputClick={false}
        filter={(itemValue, query) =>
          query === appliedSiteUrl ? true : contains(itemValue, query)
        }
      >
        <div className="relative">
          <Combobox.Input
            placeholder="https://www.example.edu/"
            className="w-full text-xs px-2 py-1 pr-6 border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          {detectedSiteUrls.length > 0 && (
            <Combobox.Trigger
              aria-label="Show detected URLs"
              className="absolute inset-y-0 right-0 px-1.5 flex items-center text-gray-400 hover:text-gray-600"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                <path d="M1 3l4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" />
              </svg>
            </Combobox.Trigger>
          )}
        </div>
        <Combobox.Portal>
          <Combobox.Positioner sideOffset={4} className="z-50">
            <Combobox.Popup className="w-[var(--anchor-width)] max-h-48 overflow-y-auto bg-white border border-gray-200 rounded shadow-lg text-xs">
              <Combobox.List>
                {(item: string) => (
                  <Combobox.Item
                    key={item}
                    value={item}
                    className="px-2 py-1 cursor-pointer data-[highlighted]:bg-blue-50 data-[selected]:font-medium"
                  >
                    {item}
                  </Combobox.Item>
                )}
              </Combobox.List>
              <Combobox.Empty className="px-2 py-1 text-gray-400">No matches</Combobox.Empty>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      {draftInvalid && (
        <p className="mt-1 text-[11px] text-red-600">
          Site URL is required. Use a full URL ending with <code>/</code> (e.g. <code>https://www.example.edu/</code>), or just <code>/</code> for a menu built from root-relative links.
        </p>
      )}
      {detectedSiteUrl && draft !== detectedSiteUrl && (
        <button
          type="button"
          onClick={onRevert}
          className="mt-1 text-[11px] text-blue-600 hover:text-blue-800 underline"
        >
          Revert to most common URL ({detectedSiteUrl})
        </button>
      )}
      <span className="block text-[11px] text-gray-500 mt-1">
        Links not starting with this URL are treated as external and will open in a new tab.
      </span>
    </fieldset>
  )
}

// ── Accent color picker ─────────────────────────────────────────────────────

// The text input keeps its own draft so users can type freely (e.g. "#FF" on
// the way to "#FF8800") without the parent state flapping back to the last
// valid value on every keystroke. We commit upstream only when normalizeHex
// accepts the input. When the parent value changes (preset click, native
// picker), we sync the draft back so the field stays in step.
interface AccentColorPickerProps {
  value: string
  onChange: (color: string) => void
}

function AccentColorPicker({ value, onChange }: AccentColorPickerProps) {
  const [draft, setDraft] = useState(value)

  // Sync the draft when the parent value changes, during render rather than
  // in an effect (avoids an extra cascading render).
  const [prevValue, setPrevValue] = useState(value)
  if (value !== prevValue) {
    setPrevValue(value)
    setDraft(value)
  }

  const handleDraft = (raw: string) => {
    setDraft(raw)
    const normalized = normalizeHex(raw)
    if (normalized) onChange(normalized)
  }

  // The native <input type="color"> fires onChange continuously while the user
  // drags inside the color wheel. Each fire re-runs the parent's outputHtml
  // memo (full sidenav.css regex replace) and re-applies the preview <style>,
  // which gets noticeably laggy. Debounce the commit so we coalesce a burst of
  // events into a single upstream update once the user pauses.
  const pickerDebounceRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (pickerDebounceRef.current !== null) window.clearTimeout(pickerDebounceRef.current)
  }, [])
  const handlePickerChange = (color: string) => {
    if (pickerDebounceRef.current !== null) window.clearTimeout(pickerDebounceRef.current)
    pickerDebounceRef.current = window.setTimeout(() => {
      pickerDebounceRef.current = null
      onChange(color.toUpperCase())
    }, 80)
  }

  const activePreset = ACCENT_PRESETS.find(p => p.hex.toUpperCase() === value.toUpperCase())
  const isValidDraft = normalizeHex(draft) !== null

  return (
    <fieldset>
      <legend className="text-xs font-medium text-gray-700 mb-1">
        Accent bar color
        {activePreset && <span className="ml-1 text-gray-500 font-normal">— {activePreset.name}</span>}
      </legend>
      <div className="flex flex-wrap items-center gap-1.5 mb-2">
        {ACCENT_PRESETS.map(preset => {
          const isActive = preset.hex.toUpperCase() === value.toUpperCase()
          return (
            <button
              key={preset.hex}
              type="button"
              onClick={() => onChange(preset.hex)}
              aria-label={preset.name}
              aria-pressed={isActive}
              title={`${preset.name} (${preset.hex})`}
              className={`w-6 h-6 rounded border transition-all ${
                isActive
                  ? 'border-gray-800 ring-2 ring-offset-1 ring-blue-500 scale-110'
                  : 'border-gray-300 hover:border-gray-500'
              }`}
              style={{ backgroundColor: preset.hex }}
            />
          )
        })}
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={e => handleDraft(e.target.value)}
          placeholder="#RRGGBB"
          spellCheck={false}
          className={`flex-1 min-w-0 px-2 py-1 border rounded text-xs font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 ${
            isValidDraft ? 'border-gray-300' : 'border-red-400'
          }`}
          aria-label="Custom hex color"
          aria-invalid={!isValidDraft}
        />
        <input
          type="color"
          value={normalizeHex(value) ?? '#FFCC33'}
          onChange={e => handlePickerChange(e.target.value)}
          aria-label="Pick a custom color"
          className="w-8 h-8 rounded border border-gray-300 cursor-pointer"
        />
      </div>
    </fieldset>
  )
}

// ── Root picker (read-only tree, click a row to set it as root) ─────────────

interface RootPickerProps {
  forest: SitemapNode[]
  rootId: string | null
  onPick: (id: string | null) => void
}

function RootPicker({ forest, rootId, onPick }: RootPickerProps) {
  return (
    <ul className="text-xs">
      {forest.map(node => (
        <RootPickerRow key={node.id} node={node} rootId={rootId} onPick={onPick} depth={0} />
      ))}
    </ul>
  )
}

interface RootPickerRowProps {
  node: SitemapNode
  rootId: string | null
  onPick: (id: string | null) => void
  depth: number
}

function RootPickerRow({ node, rootId, onPick, depth }: RootPickerRowProps) {
  const isRoot = rootId === node.id
  return (
    <li>
      <button
        onClick={() => onPick(isRoot ? null : node.id)}
        className={`w-full text-left px-2 py-1 rounded transition-colors
          ${isRoot ? 'bg-blue-100 text-blue-800 font-medium' : 'hover:bg-gray-100 text-gray-700'}`}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
      >
        {node.label || '(no label)'}
      </button>
      {node.children.length > 0 && (
        <ul>
          {node.children.map(child => (
            <RootPickerRow key={child.id} node={child} rootId={rootId} onPick={onPick} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  )
}

// ── Editable tree (sortable, includes per-node controls) ────────────────────

interface EditableTreeProps {
  nodes: SitemapNode[]
  parentId: string | null
  // When set, the row whose id matches is rendered without a working drag
  // handle and is excluded from reorders. Used by 'sibling' rootMode to pin
  // the synthetic root row at index 0.
  pinnedId?: string | null
  // When set, promote is disabled for any row whose displayed parent matches
  // this id. Used to keep edits inside the picked subtree (the picked root
  // itself is the boundary; promoting one of its children would lift the
  // node out of the visible editor).
  promoteBoundaryId?: string | null
  addedIds: Set<string>
  onRename: (id: string, label: string) => void
  onToggle: (id: string, included: boolean) => void
  onReorder: (parentId: string | null, from: number, to: number) => void
  onAddChild: (parentId: string) => void
  onAddSibling: (parentId: string | null) => void
  onDelete: (id: string) => void
  onSetHref: (id: string, href: string) => void
  onSetExternal: (id: string, external: boolean) => void
  onPromote: (id: string) => void
  onDemote: (id: string) => void
  // Nodes whose link is unreachable because an earlier row in the menu points
  // at the same path. See findDuplicateLinks in lib/duplicates.ts.
  unreachableIds?: Set<string>
}

function EditableTree({
  nodes,
  parentId,
  pinnedId = null,
  promoteBoundaryId = null,
  addedIds,
  onRename,
  onToggle,
  onReorder,
  onAddChild,
  onAddSibling,
  onDelete,
  onSetHref,
  onSetExternal,
  onPromote,
  onDemote,
  unreachableIds,
}: EditableTreeProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const handleDragEnd = (e: DragEndEvent) => {
    const { active, over } = e
    if (!over || active.id === over.id) return
    if (pinnedId && (active.id === pinnedId || over.id === pinnedId)) return
    const from = nodes.findIndex(n => n.id === active.id)
    const to = nodes.findIndex(n => n.id === over.id)
    if (from === -1 || to === -1) return
    onReorder(parentId, from, to)
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={nodes.map(n => n.id)} strategy={verticalListSortingStrategy}>
        <ul className="space-y-1">
          {nodes.map((node, idx) => (
            <SortableEditableRow
              key={node.id}
              node={node}
              pinned={pinnedId === node.id}
              isAdded={addedIds.has(node.id)}
              addedIds={addedIds}
              // Promote crosses out of the current level — disable when there
              // is no level above to land in: at the top of the forest, or at
              // the picked-root boundary in a rooted view.
              canPromote={parentId !== null && parentId !== promoteBoundaryId}
              // Demote moves into the previous sibling — needs one to exist,
              // and never operates on the pinned (root) row in sibling mode.
              canDemote={idx > (pinnedId ? 1 : 0) && pinnedId !== node.id}
              promoteBoundaryId={promoteBoundaryId}
              onRename={onRename}
              onToggle={onToggle}
              onReorder={onReorder}
              onAddChild={onAddChild}
              onAddSibling={onAddSibling}
              onDelete={onDelete}
              onSetHref={onSetHref}
              onSetExternal={onSetExternal}
              onPromote={onPromote}
              onDemote={onDemote}
              unreachableIds={unreachableIds}
              isUnreachable={!!unreachableIds?.has(node.id)}
            />
          ))}
          <li>
            <button
              type="button"
              onClick={() => onAddSibling(parentId)}
              className="w-full text-left px-2 py-1 rounded border border-dashed border-gray-300 text-[11px] text-gray-500 hover:text-blue-700 hover:border-blue-400 hover:bg-blue-50/40 transition-colors"
            >
              + Add sibling page
            </button>
          </li>
        </ul>
      </SortableContext>
    </DndContext>
  )
}

interface SortableEditableRowProps {
  node: SitemapNode
  pinned?: boolean
  isAdded: boolean
  addedIds: Set<string>
  canPromote: boolean
  canDemote: boolean
  promoteBoundaryId?: string | null
  onRename: (id: string, label: string) => void
  onToggle: (id: string, included: boolean) => void
  onReorder: (parentId: string | null, from: number, to: number) => void
  onAddChild: (parentId: string) => void
  onAddSibling: (parentId: string | null) => void
  onDelete: (id: string) => void
  onSetHref: (id: string, href: string) => void
  onSetExternal: (id: string, external: boolean) => void
  onPromote: (id: string) => void
  onDemote: (id: string) => void
  // This row's link is already claimed by an earlier row in the menu.
  isUnreachable?: boolean
  // Threaded down so descendant rows can be marked too.
  unreachableIds?: Set<string>
}

function SortableEditableRow({
  node,
  pinned = false,
  isAdded,
  addedIds,
  canPromote,
  canDemote,
  promoteBoundaryId = null,
  onRename,
  onToggle,
  onReorder,
  onAddChild,
  onAddSibling,
  onDelete,
  onSetHref,
  onSetExternal,
  onPromote,
  onDemote,
  isUnreachable = false,
  unreachableIds,
}: SortableEditableRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: node.id, disabled: pinned })

  // Newly-added rows always need a URL — open the editor by default for those.
  // Existing rows keep it collapsed; the user clicks "URL" to reveal it.
  const [urlOpen, setUrlOpen] = useState(isAdded)

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
  }

  // A row whose link an earlier row already claims can never be highlighted as
  // the current page, and visiting it expands the wrong branch instead.
  const rowAccent = isUnreachable ? 'border-l-4 border-l-red-400' : ''

  return (
    <li ref={setNodeRef} style={style}>
      <div className={`flex items-center gap-2 px-2 py-1 rounded border ${node.included ? 'border-gray-200 bg-white' : 'border-gray-200 bg-gray-50 opacity-60'} ${rowAccent}`}>
        <button
          {...(pinned ? {} : attributes)}
          {...(pinned ? {} : listeners)}
          aria-label={pinned ? 'Pinned (root)' : 'Drag to reorder'}
          className={`px-1 ${pinned ? 'cursor-not-allowed text-gray-300' : 'cursor-grab active:cursor-grabbing text-gray-400 hover:text-gray-600'}`}
          type="button"
          disabled={pinned}
        >
          ⋮⋮
        </button>
        <input
          type="checkbox"
          checked={node.included}
          onChange={e => onToggle(node.id, e.target.checked)}
          className="shrink-0"
          aria-label={node.included ? 'Exclude from menu' : 'Include in menu'}
        />
        <input
          type="text"
          value={node.label}
          placeholder={node.defaultLabel}
          onChange={e => onRename(node.id, e.target.value)}
          className="flex-1 min-w-0 px-2 py-0.5 text-xs border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        <button
          type="button"
          onClick={() => setUrlOpen(o => !o)}
          aria-expanded={urlOpen}
          title={urlOpen ? 'Hide URL' : 'Edit URL'}
          className={`shrink-0 text-[10px] font-mono px-1.5 py-0.5 rounded border ${urlOpen ? 'bg-blue-50 border-blue-300 text-blue-700' : 'border-gray-200 text-gray-500 hover:text-blue-700 hover:border-blue-300'}`}
        >
          URL
        </button>
        <button
          type="button"
          onClick={() => onPromote(node.id)}
          disabled={!canPromote || pinned}
          aria-label="Promote (outdent)"
          title="Promote (outdent)"
          className="shrink-0 px-1.5 py-0.5 text-xs rounded border border-gray-200 text-gray-500 enabled:hover:text-blue-700 enabled:hover:border-blue-300 disabled:opacity-30 disabled:cursor-not-allowed"
        >
          ⇤
        </button>
        <button
          type="button"
          onClick={() => onDemote(node.id)}
          disabled={!canDemote || pinned}
          aria-label="Demote (indent)"
          title="Demote (indent)"
          className="shrink-0 px-1.5 py-0.5 text-xs rounded border border-gray-200 text-gray-500 enabled:hover:text-blue-700 enabled:hover:border-blue-300 disabled:opacity-30 disabled:cursor-not-allowed"
        >
          ⇥
        </button>
        <button
          type="button"
          onClick={() => onAddChild(node.id)}
          aria-label="Add child page"
          title="Add child page"
          className="shrink-0 px-1.5 py-0.5 text-xs rounded border border-gray-200 text-gray-500 hover:text-green-700 hover:border-green-300"
        >
          +
        </button>
        {isAdded && (
          <button
            type="button"
            onClick={() => onDelete(node.id)}
            aria-label="Delete page"
            title="Delete page"
            className="shrink-0 px-1.5 py-0.5 text-xs rounded border border-gray-200 text-gray-500 hover:text-red-700 hover:border-red-300"
          >
            ×
          </button>
        )}
      </div>
      {isUnreachable && (
        <div className="ml-6 mt-1 inline-block text-[11px] px-2 py-0.5 rounded border text-red-700 bg-red-50 border-red-200">
          Duplicate link — an earlier item in this menu points at the same page, so this one can
          never be highlighted as the current page.
        </div>
      )}
      {urlOpen && (
        <div className="ml-6 mt-1 space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-mono text-gray-400 shrink-0">URL</span>
            <input
              type="text"
              value={node.href}
              placeholder="path/to/page"
              onChange={e => onSetHref(node.id, e.target.value)}
              className="flex-1 min-w-0 px-2 py-0.5 text-xs font-mono border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <label className="flex items-center gap-1.5 text-[11px] text-gray-600 cursor-pointer pl-9">
            <input
              type="checkbox"
              checked={!!node.external}
              onChange={e => onSetExternal(node.id, e.target.checked)}
              className="shrink-0"
            />
            <span>External link <span className="text-gray-400">(use full link URL and open in new tab)</span></span>
          </label>
        </div>
      )}
      {node.children.length > 0 && (
        <div className="ml-6 mt-1">
          <EditableTree
            nodes={node.children}
            parentId={node.id}
            promoteBoundaryId={promoteBoundaryId}
            addedIds={addedIds}
            onRename={onRename}
            onToggle={onToggle}
            onReorder={onReorder}
            onAddChild={onAddChild}
            onAddSibling={onAddSibling}
            onDelete={onDelete}
            onSetHref={onSetHref}
            onSetExternal={onSetExternal}
            onPromote={onPromote}
            onDemote={onDemote}
            unreachableIds={unreachableIds}
          />
        </div>
      )}
    </li>
  )
}

// ── Live preview (inline, no iframe) ────────────────────────────────────────

// One <style> tag per app load, injected into <head> so it's outside React's
// virtual DOM and can't be removed/reapplied on re-renders. The sidenav CSS
// is fully scoped under .au-sidenav (designed for drop-in DNN deployment),
// so it can't leak onto the helper's own UI. Updating textContent on each
// color change is how the live preview reflects the chosen accent without
// re-rendering the nav itself (so initNav state survives).
// Preview-only imitation of the host site's external-link affordance. The real
// site stylesheet appends an nbsp + Font Awesome's external-link glyph after any
// `.external` element:
//
//   .external:after{content:"\00a0\f08e";font-family:var(--textIcon);font-weight:900}
//
// (\f08e is FA's `external-link`; \00a0 is a leading non-breaking space.)
//
// We deliberately do NOT add this to the vendored sidenav.css, because that CSS
// is shipped verbatim in the copied output — emitting our own `.external::after`
// there would double the icon (or conflict) once it lands on the real page that
// already defines the rule. Instead we inject it only into the live-preview
// <style>, using the bundled Font Awesome 6 Free Solid face (see the import near
// the top) in place of the site's `--textIcon` variable, which only exists on
// the real page. This mirrors the host rule exactly — same \f08e codepoint,
// same weight 900 (solid) — and because the host loads FA6 (with v4-shims),
// FA6's \f08e (`arrow-up-right-from-square`) is the glyph it actually draws, so
// the preview icon matches production. Scoped under .au-sidenav so it can't
// bleed onto the helper's own chrome.
const PREVIEW_EXTERNAL_CSS = `
@font-face {
  font-family: "Font Awesome 6 Free";
  font-style: normal;
  font-weight: 900;
  font-display: block;
  src: url(${JSON.stringify(faSolidWoff2)}) format("woff2");
}
.au-sidenav .external::after { content: "\\00a0\\f08e"; font-family: "Font Awesome 6 Free"; font-weight: 900; }`

function applyPreviewSidenavCss(color: string) {
  if (typeof document === 'undefined') return
  let style = document.head.querySelector<HTMLStyleElement>('style[data-au-sidenav-preview]')
  if (!style) {
    style = document.createElement('style')
    style.setAttribute('data-au-sidenav-preview', '')
    document.head.appendChild(style)
  }
  style.textContent = applyAccentColor(sidenavCss, color) + '\n' + PREVIEW_EXTERNAL_CSS
}

interface SidenavPreviewProps {
  html: string
  accentColor: string
  currentPath: string | null
  onSelectPath: (href: string) => void
}

// Class modifiers that sidenav.js applies during initNav based on the current
// path. On a re-init with a different path we strip them first so the new
// init runs against a clean slate (initNav uses classList.add, not replace).
const SIDENAV_INIT_CLASSES = [
  'au-sidenav__link--current',
  'au-sidenav__item--current-section',
  'au-sidenav__item--expanded',
  'au-sidenav__item--collapsed',
]

function SidenavPreview({ html, accentColor, currentPath, onSelectPath }: SidenavPreviewProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => { applyPreviewSidenavCss(accentColor) }, [accentColor])

  // (Re)initialize the sidenav so chevron toggles + depth indents +
  // current-page highlighting reflect the latest state. Triggered by:
  //   (a) the wrapper's children changing — i.e. dangerouslySetInnerHTML has
  //       just replaced the nav — caught via MutationObserver. Using the
  //       observer instead of `useEffect([html])` avoids a timing race where
  //       the effect could fire before the inner DOM was queryable on large
  //       pastes, leaving the preview rendered as a flat list (no `--depth`,
  //       no collapsed/expanded classes).
  //   (b) currentPath changing — re-run init so the current marker updates.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const initIfPresent = () => {
      const nav = wrap.querySelector<HTMLElement>('.au-sidenav')
      if (!nav || !window.AuSidenav) return
      if (currentPath) nav.setAttribute('data-au-current-path', currentPath)
      else nav.removeAttribute('data-au-current-path')
      for (const cls of SIDENAV_INIT_CLASSES) {
        nav.querySelectorAll('.' + cls).forEach(el => el.classList.remove(cls))
      }
      delete nav.dataset.auSidenavInit
      window.AuSidenav.initNav(nav)
    }
    initIfPresent()
    const observer = new MutationObserver(initIfPresent)
    observer.observe(wrap, { childList: true })
    return () => observer.disconnect()
  }, [currentPath])

  // Intercept link clicks: a plain click sets the previewed current page;
  // ctrl/cmd/shift-click and middle-click fall through so the browser's
  // native "open in new tab/window" still works. Chevron toggles are
  // <button>s, not anchors, so sidenav.js's own delegated handler is
  // unaffected.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null
      const a = target?.closest('a[href]') as HTMLAnchorElement | null
      if (!a || !wrap.contains(a)) return
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return
      e.preventDefault()
      onSelectPath(a.getAttribute('href') || '')
    }
    wrap.addEventListener('click', onClick)
    return () => wrap.removeEventListener('click', onClick)
  }, [onSelectPath])

  return (
    <div
      ref={wrapRef}
      className="border border-gray-200 rounded bg-white p-4 max-w-[320px]"
      // Preview HTML is generated by us from parsed clipboard data; rendered
      // directly so the real sidenav.js can wire up state on actual DOM nodes.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

// detectMenuScope joins segments with '/', no leading slash for relative paths
// and host-first for absolute. For display, prefix '/' on relative (no-host)
// scopes so users see a familiar URL-path form. '' = the whole site index.
function formatScopeLabel(scope: string): string {
  if (!scope) return 'entire site index'
  return scope.includes('.') ? scope : '/' + scope
}

// ── Duplicate-link warning ───────────────────────────────────────────────────

// The same page linked from two places silently breaks the deployed menu:
// sidenav.js's findCurrentLink returns the FIRST anchor matching the visitor's
// path, so the later copy can never be highlighted, and the ancestor walk
// expands the first copy's branch instead of the real one. Nothing in the
// generated HTML looks wrong, which is exactly why this needs to be loud.
//
// Shown whenever the current menu has a collision, not just during a merge —
// duplicates can just as easily be introduced by hand.
function DuplicateLinkBanner({ groups }: { groups: DuplicateGroup[] }) {
  if (groups.length === 0) return null
  const errors = groups.filter(g => g.severity === 'error')
  const warnings = groups.filter(g => g.severity === 'warning')
  return (
    <div
      role="alert"
      className={`mb-2 rounded-lg border p-2 ${
        errors.length > 0 ? 'border-red-300 bg-red-50' : 'border-amber-300 bg-amber-50'
      }`}
    >
      <p className={`text-xs font-semibold ${errors.length > 0 ? 'text-red-800' : 'text-amber-800'}`}>
        {errors.length > 0 ? '⚠ ' : 'ⓘ '}
        {groups.length} duplicate link{groups.length === 1 ? '' : 's'} in this menu
      </p>
      <p className="mt-0.5 text-[11px] text-gray-700">
        A page linked twice breaks the highlighted-page feature: only the first copy is ever marked
        as the current page, and visiting it expands the wrong section. Point one of them somewhere
        else, or remove it.
      </p>
      <ul className="mt-1.5 space-y-1">
        {[...errors, ...warnings].map(g => (
          <li key={g.path} className="text-[11px]">
            <code className="font-mono text-gray-600">{g.path}</code>
            <ul className="ml-3">
              {g.nodes.map((node, i) => (
                <li key={node.id} className={i === 0 ? 'text-gray-800' : 'text-red-700'}>
                  {i === 0 ? '✓ ' : '✗ '}
                  {node.label || '(no label)'}
                  <span className="text-gray-400">
                    {i === 0 ? ' — this one wins' : ' — unreachable'}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  )
}
