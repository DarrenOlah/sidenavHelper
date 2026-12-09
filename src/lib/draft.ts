// The autosaved menu draft (localStorage) and its validation. Only the menu work is
// saved — the pasted forest, its edits, and the output settings. A Compare-with-
// Site-Index review in progress is not: it's rebuilt from a fresh paste.
// Pure, so it's unit-tested.
import type { HrefMode, RootMode, SitemapNode } from './sitemap'

export const DRAFT_KEY = 'sidenavHelper-draft'

export interface MenuDraft {
  forest: SitemapNode[]
  rootId: string | null
  headerText: string
  rootMode: RootMode
  hrefMode: HrefMode
  includeCss: boolean
  includeJs: boolean
  accentColor: string
  detectedAccentColor: string
  pageCount: number
  maxDepth: number
  previewCurrentPath: string | null
  addedIds: string[]
  siteUrl: string
  detectedSiteUrl: string
  detectedSiteUrls: string[]
  isMenuPaste: boolean
}

const ROOT_MODES: RootMode[] = ['parent', 'parent-expanded', 'hide', 'sibling']
const MAX_NODES = 5000

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}
const str = (x: unknown, fallback = '') => (typeof x === 'string' ? x : fallback)
const bool = (x: unknown, fallback: boolean) => (typeof x === 'boolean' ? x : fallback)
const nat = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0)
const strings = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : [])

/** A node is kept only with a string id; its subtree is validated the same way. */
function coerceNodes(raw: unknown, budget: { left: number }): SitemapNode[] {
  if (!Array.isArray(raw)) return []
  const out: SitemapNode[] = []
  for (const n of raw) {
    if (!isObj(n) || typeof n.id !== 'string' || budget.left-- <= 0) continue
    const label = str(n.label)
    out.push({
      id: n.id,
      href: str(n.href),
      defaultLabel: str(n.defaultLabel, label),
      label,
      included: bool(n.included, true),
      children: coerceNodes(n.children, budget),
      ...(n.external === true ? { external: true } : {}),
    })
  }
  return out
}

/** null when the stored value isn't a usable menu draft (e.g. no pages). */
export function coerceMenuDraft(raw: unknown, defaults: { headerText: string; accentColor: string }): MenuDraft | null {
  if (!isObj(raw)) return null
  const forest = coerceNodes(raw.forest, { left: MAX_NODES })
  if (forest.length === 0) return null
  return {
    forest,
    rootId: typeof raw.rootId === 'string' ? raw.rootId : null,
    headerText: str(raw.headerText, defaults.headerText),
    rootMode: ROOT_MODES.includes(raw.rootMode as RootMode) ? (raw.rootMode as RootMode) : 'sibling',
    hrefMode: raw.hrefMode === 'absolute' ? 'absolute' : 'site-root-relative',
    includeCss: bool(raw.includeCss, true),
    includeJs: bool(raw.includeJs, true),
    accentColor: str(raw.accentColor, defaults.accentColor),
    detectedAccentColor: str(raw.detectedAccentColor),
    pageCount: nat(raw.pageCount),
    maxDepth: nat(raw.maxDepth),
    previewCurrentPath: typeof raw.previewCurrentPath === 'string' ? raw.previewCurrentPath : null,
    addedIds: strings(raw.addedIds),
    siteUrl: str(raw.siteUrl),
    detectedSiteUrl: str(raw.detectedSiteUrl),
    detectedSiteUrls: strings(raw.detectedSiteUrls),
    isMenuPaste: bool(raw.isMenuPaste, false),
  }
}
