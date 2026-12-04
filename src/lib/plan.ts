// Turn the low-level diff between a customized menu and a fresh site index
// into a small set of semantic changes a human can review one at a time.
//
// The merge policy this encodes:
//   - the SITE INDEX is authoritative for structure and URLs
//   - the EXISTING MENU is authoritative for page names and for logical
//     groupings that have no counterpart in the site hierarchy
//
// diffForests() answers "what is textually different". It cannot answer "what
// happened", and the difference matters: when a disabled group page
// (/USAWC/Carlisle-Experience/, href-less in the menu because it could not be
// visited) becomes a real page, the raw diff reports one add plus one move for
// every descendant — 38 entries for a single editorial event. Reviewing those
// individually is not just tedious, it is misleading: each move points at a
// parent that does not exist yet.
//
// So this module consolidates first, then hands the UI a plan:
//
//   phase 'identity'  — what a node IS   (promote/demote, url-rename)
//   phase 'structure' — where nodes LIVE (add-subtree, move, remove)
//   phase 'labels'    — cosmetic         (relabel)
//
// Phases fall out of a real dependency graph — you cannot place a page inside a
// container before deciding what that container is — which is what makes the
// review order explainable rather than arbitrary.
//
// Nothing here mutates. buildMergePlan is pure; applyPlan takes the plan plus
// the user's decisions and produces one new forest in a single pass, so the
// menu never sits in a half-merged state and node ids never churn mid-review.

import {
  diffForests,
  normalizeHrefForMatch,
  insertAtSitePosition,
  cloneSiteSubtree,
  type DiffEntry,
} from './diff'
import { findDuplicateLinks } from './duplicates'
import {
  addChild,
  findNode,
  removeNode,
  renameNode,
  reorderChildrenSubset,
  selectSubtree,
  setExternal,
  setHref,
  type SitemapNode,
} from './sitemap'

// ── Types ───────────────────────────────────────────────────────────────────

export type ChangePhase = 'identity' | 'structure' | 'labels'

export type ChangeKind =
  | 'promote'      // href-less group in the menu is a real page in the index
  | 'demote'       // real page in the menu is href-less/absent as a page
  | 'url-rename'   // same page, new slug (a paired add + remove)
  | 'add-subtree'  // page in the index that the menu lacks, with its descendants
  | 'move'         // page re-parented in the index
  | 'reorder'      // same parent, siblings listed in a different order
  | 'remove'       // page in the menu that the index no longer has
  | 'relabel'      // same URL, different page name

export type Confidence = 'high' | 'medium' | 'low'

export interface ChangeOption {
  id: string
  label: string
  description: string
  // Selecting this option means "make no change".
  isSkip?: boolean
}

interface ChangeBase {
  // Stable for the life of the plan. Derived from node identity rather than
  // list position so decisions survive a scope change that rebuilds the plan.
  id: string
  phase: ChangePhase
  title: string
  // One line explaining what accepting would do.
  detail: string
  // Change ids that must be applied before this one can be.
  dependsOn: string[]
  defaultOptionId: string
  options: ChangeOption[]
  // Raw diff entries folded into this change. Powers "37 move artifacts hidden".
  absorbedCount: number
  // Set when the change cannot be applied at all — surfaced in the UI before
  // the user wastes a decision on it, rather than failing at apply time.
  blockedReason?: string
}

export type MergeChange =
  | (ChangeBase & {
      kind: 'promote'
      menuNode: SitemapNode
      siteNode: SitemapNode
      newHref: string
    })
  | (ChangeBase & {
      kind: 'demote'
      menuNode: SitemapNode
    })
  | (ChangeBase & {
      kind: 'url-rename'
      menuNode: SitemapNode
      siteNode: SitemapNode
      newHref: string
      siteLabel: string
      confidence: Confidence
      matchReason: string
      // Paired by hand (BuildPlanOptions.manualPairs). "Not the same page" is
      // never an option here, for any pair: it is Unpair in the review, which
      // rebuilds the plan (BuildPlanOptions.rejectedPairs) so the pair stops
      // being offered as one at all.
      manual?: boolean
    })
  | (ChangeBase & {
      kind: 'add-subtree'
      siteNode: SitemapNode
      parentMenuNodeId: string | null
      parentLabel: string
      // Descendants coming along with this page (absorbed child adds).
      descendantCount: number
      siteSiblingHrefs: string[]
      siteSiblingIndex: number
      // Ids the inserted copy takes: `${insertIdPrefix}${siteId}` per node.
      // Fixed at plan time so a move can name a page this change creates.
      insertIdPrefix?: string
      // Pages under this one in the index that are already in the menu. They
      // are left out of the copy and moved under it by their own changes.
      adoptedCount?: number
    })
  | (ChangeBase & {
      kind: 'move'
      menuNode: SitemapNode
      toMenuParentId: string | null
      toMenuParentLabel: string
      // Where the index puts it among its new siblings. Absent: appended.
      siteSiblingHrefs?: string[]
      siteSiblingIndex?: number
    })
  | (ChangeBase & {
      kind: 'reorder'
      // The menu parent whose children are resequenced. null = forest top level.
      parentMenuNodeId: string | null
      parentLabel: string
      // Participating children in the order the site index lists them. This is
      // what gets applied; only these ids move, and only among the slots they
      // already occupy.
      toOrderIds: string[]
      // Labels parallel to toOrderIds, carried so the review can draw the
      // resulting sequence without re-walking the forest.
      toOrderLabels: string[]
      // The subset that actually has to move to get there — the complement of
      // the longest increasing subsequence. This is what gets REPORTED, so one
      // displaced page reads as one page moving rather than a whole list being
      // rewritten around it.
      movedIds: string[]
      movedLabels: string[]
      // Mover id → the sibling it currently follows, null when it is first.
      wasAfterLabels: Record<string, string | null>
    })
  | (ChangeBase & {
      kind: 'remove'
      menuNode: SitemapNode
      childCount: number
    })
  | (ChangeBase & {
      kind: 'relabel'
      menuNode: SitemapNode
      siteLabel: string
      // True when the menu's name looks strictly more informative than the
      // index's — e.g. "Strategic Research and Assessment Department (SRAD)"
      // against "SRAD". Informational; the default is to keep the menu's name
      // either way.
      menuLabelExpandsSite: boolean
    })

export interface MergePlan {
  // Topologically ordered: dependencies first, then phase, then menu order.
  changes: MergeChange[]
  // What consolidation removed from the raw diff, for the "n hidden" line.
  suppressed: {
    moveArtifacts: number
    duplicateLinks: number
    absorbedAdds: number
    autoHomeRelabels: number
  }
  // Pairs too weakly evidenced to connect on their own: offered in Match up,
  // left as a separate removal and addition until the user says otherwise.
  suggestedPairs: SuggestedPair[]
}

export interface SuggestedPair {
  removeId: string
  addId: string
  menuNode: SitemapNode
  siteNode: SitemapNode
  match: RenameMatch
}

// changeId → selected option id.
export type Decisions = Record<string, string>

export interface ApplyResult {
  forest: SitemapNode[]
  applied: string[]
  skipped: string[]
  // Changes that could not be applied, with the reason.
  blocked: Array<{ id: string; reason: string }>
}

// ── Option vocabulary ───────────────────────────────────────────────────────

const ACCEPT: ChangeOption = {
  id: 'accept',
  label: 'Accept',
  description: 'Apply this change to the menu.',
}
const SKIP: ChangeOption = {
  id: 'skip',
  label: 'Skip',
  description: 'Leave the menu as it is.',
  isSkip: true,
}
const KEEP_LABEL: ChangeOption = {
  id: 'keep-label',
  label: 'Adopt new URL, keep my label',
  description: 'The page moves to its new address and keeps the name you gave it.',
}
const TAKE_LABEL: ChangeOption = {
  id: 'take-label',
  label: 'Adopt new URL and label',
  description: "Use the site index's address and page name.",
}
const KEEP_MY_LABEL: ChangeOption = {
  id: 'keep',
  label: 'Keep my label',
  description: 'Your page name wins.',
  isSkip: true,
}
const TAKE_SITE_LABEL: ChangeOption = {
  id: 'take',
  label: "Use the site index's label",
  description: 'Replace your page name with the one from the site index.',
}
const KEEP_MY_ORDER: ChangeOption = {
  id: 'keep-order',
  label: 'Keep my order',
  description: 'Your arrangement wins.',
  isSkip: true,
}
const TAKE_SITE_ORDER: ChangeOption = {
  id: 'take-order',
  label: "Use the site index's order",
  description: 'Move these entries into the positions the site index lists them in.',
}

// ── Small text helpers used by rename pairing ───────────────────────────────

function alnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function tokens(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

// Last path segment of an href: '/a/b/emerging-tech/' → 'emerging-tech'.
function lastSlug(href: string): string {
  const segs = normalizeHrefForMatch(href).split('/').filter(Boolean)
  return segs[segs.length - 1] ?? ''
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2))
  return out
}

// Sørensen–Dice over character bigrams. Cheap, order-insensitive, and forgiving
// of the small edits that slug renames actually involve.
function dice(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter += 1
  return (2 * inter) / (A.size + B.size)
}

// 'shadows-and-steel' ⊂ 'shadows-and-steel-2045', 'wdc' ⊂
// 'wargame-designer-course-wdc'. The '-' boundary requirement stops 'news' from
// matching 'newsroom'.
function slugPrefixOrSuffix(a: string, b: string): boolean {
  if (!a || !b || a === b) return false
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (short.length < 3) return false
  return long.startsWith(short + '-') || long.endsWith('-' + short)
}

// 'Emerging Tech' → 'Emerging Technology': same token count, each token of one
// a prefix of the other's.
//
// Requires at least two tokens on purpose. With a single token this rule
// degenerates into bare string-prefix matching and would call 'News' →
// 'Newsroom' a rename with high confidence. Multi-token names carry their own
// corroboration: the untouched words have to line up exactly.
function tokenwisePrefix(a: string, b: string): boolean {
  const A = tokens(a)
  const B = tokens(b)
  if (A.length < 2 || A.length !== B.length) return false
  let anyShorter = false
  for (let i = 0; i < A.length; i++) {
    const [short, long] = A[i].length <= B[i].length ? [A[i], B[i]] : [B[i], A[i]]
    if (!long.startsWith(short)) return false
    if (short !== long) {
      if (short.length < 3) return false
      anyShorter = true
    }
  }
  return anyShorter
}

// 'WDC' against 'Wargame Designer Course (WDC)' — parenthetical first, then
// plain initials.
export function isAcronymOf(acronym: string, phrase: string): boolean {
  const a = alnum(acronym)
  if (a.length < 2) return false
  for (const paren of phrase.match(/\(([^)]+)\)/g) ?? []) {
    if (alnum(paren) === a) return true
  }
  const initials = tokens(phrase).map(t => t[0]).join('')
  return initials.length >= 2 && initials === a
}

// 'Strategic Competition' ⊂ 'Strategic Competition Center'.
function tokenSubset(a: string, b: string): boolean {
  const A = new Set(tokens(a))
  const B = new Set(tokens(b))
  if (A.size === 0 || B.size === 0 || A.size === B.size) return false
  const [small, big] = A.size <= B.size ? [A, B] : [B, A]
  for (const t of small) if (!big.has(t)) return false
  return true
}

export interface RenameMatch {
  score: number
  confidence: Confidence | null
  reason: string
}

// How likely it is that a removed menu page and an added site page are the same
// page under a new URL. Only ever called on candidates that already share a
// parent, so this is a tiebreaker among siblings, not a global search.
//
// 'high' is reserved for structural evidence. A good bigram overlap earns
// 'medium' at best — it is suggestive, not proof.
export function scoreRename(menuNode: SitemapNode, siteNode: SitemapNode): RenameMatch {
  const mSlug = lastSlug(menuNode.href)
  const sSlug = lastSlug(siteNode.href)
  const mLabel = menuNode.label
  const sLabel = siteNode.label

  if (slugPrefixOrSuffix(mSlug, sSlug)) {
    return { score: 1, confidence: 'high', reason: 'the URL slug is a prefix of the other' }
  }
  if (tokenwisePrefix(mSlug, sSlug) || tokenwisePrefix(mLabel, sLabel)) {
    return { score: 1, confidence: 'high', reason: 'the names differ only by an abbreviated word' }
  }
  if (isAcronymOf(sLabel, mLabel) || isAcronymOf(mLabel, sLabel)) {
    return { score: 1, confidence: 'high', reason: 'one name is the acronym of the other' }
  }
  if (tokenSubset(mLabel, sLabel)) {
    return { score: 1, confidence: 'high', reason: 'one name contains the other' }
  }
  const d = Math.max(dice(alnum(mSlug), alnum(sSlug)), dice(alnum(mLabel), alnum(sLabel)))
  if (d >= 0.6) return { score: d, confidence: 'medium', reason: 'the names are closely similar' }
  if (d >= 0.35) return { score: d, confidence: 'low', reason: 'the names are loosely similar' }
  return { score: d, confidence: null, reason: '' }
}

// ── Forest indexing ─────────────────────────────────────────────────────────

interface IndexEntry {
  node: SitemapNode
  parent: SitemapNode | null
  order: number
}

function indexForest(roots: SitemapNode[]): Map<string, IndexEntry> {
  const map = new Map<string, IndexEntry>()
  let order = 0
  function walk(nodes: SitemapNode[], parent: SitemapNode | null): void {
    for (const n of nodes) {
      map.set(n.id, { node: n, parent, order: order++ })
      walk(n.children, n)
    }
  }
  walk(roots, null)
  return map
}

function descendants(node: SitemapNode): SitemapNode[] {
  const out: SitemapNode[] = []
  function walk(nodes: SitemapNode[]): void {
    for (const n of nodes) {
      out.push(n)
      walk(n.children)
    }
  }
  walk(node.children)
  return out
}

function countNodes(node: SitemapNode): number {
  return 1 + descendants(node).length
}

// Is `maybeAncestorId` an ancestor of `node` in the indexed forest?
function hasAncestor(index: Map<string, IndexEntry>, node: SitemapNode, ancestorId: string): boolean {
  let cur = index.get(node.id)?.parent ?? null
  while (cur) {
    if (cur.id === ancestorId) return true
    cur = index.get(cur.id)?.parent ?? null
  }
  return false
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// Positions of a longest strictly-increasing subsequence of `seq`. Patience
// sorting with parent pointers — O(n log n), though at menu sizes that is
// beside the point.
//
// Used to answer "which of these siblings actually moved". Everything in the
// subsequence is already in relative site order and can stay where it is; the
// complement is the minimum set that has to be relocated. Reporting the
// complement instead of the whole list is the difference between "Annual
// Estimate and IRPs moved to the end" and "all five of these are in a different
// position" — the same consolidation instinct as the rest of this module.
export function longestIncreasingSubsequence(seq: readonly number[]): number[] {
  if (seq.length === 0) return []
  // tails[k] = index into seq of the smallest tail of an increasing run of
  // length k+1. prev[i] = index of i's predecessor in the run ending at i.
  const tails: number[] = []
  const prev = new Array<number>(seq.length).fill(-1)
  for (let i = 0; i < seq.length; i++) {
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (seq[tails[mid]] < seq[i]) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  }
  const out: number[] = []
  let cur = tails[tails.length - 1]
  while (cur !== -1) {
    out.push(cur)
    cur = prev[cur]
  }
  return out.reverse()
}

// ── buildMergePlan ──────────────────────────────────────────────────────────

// How many sub-pages two nodes must demonstrably share before that alone counts
// as evidence they are the same node. One shared child is too easy to get by
// accident (every section has a "Contact Us").
const MIN_SHARED_CHILDREN = 2

export interface BuildPlanOptions {
  // The picked menu root, when the user has one. Used to recognise the
  // tool-generated " Home" suffix and to keep top-level inserts inside the root.
  rootId?: string | null
  // Pairs the user made by hand: "this missing menu page is that new site
  // page". Honoured before any automatic pairing, and regardless of parent,
  // since the user's word is the evidence. A pair whose removal or addition is
  // no longer in the plan (new paste, new scope) is ignored.
  manualPairs?: readonly ManualPair[]
  // Automatic pairs the user undid: "these are NOT the same page". Never
  // paired again automatically — by name, by sub-pages, or as a suggestion —
  // though the user can still pair them by hand.
  rejectedPairs?: readonly ManualPair[]
}

export interface ManualPair {
  menuNodeId: string
  // Normalized with normalizeHrefForMatch — stable across re-parses of the
  // same site index, unlike node ids.
  siteHref: string
}

// Salts the ids of pages a plan inserts, so two plans never hand out the same
// id — the menu keeps them after Apply, and the next plan inserts beside them.
let planCount = 0

export function buildMergePlan(
  menuForest: SitemapNode[],
  siteForest: SitemapNode[],
  options: BuildPlanOptions = {},
): MergePlan {
  const rejected = new Set((options.rejectedPairs ?? []).map(p => `${p.menuNodeId}|${p.siteHref}`))
  const isRejected = (menuNode: SitemapNode, siteNode: SitemapNode): boolean =>
    rejected.has(`${menuNode.id}|${normalizeHrefForMatch(siteNode.href)}`)
  const diff = diffForests(menuForest, siteForest, { rejectLabelPair: isRejected })
  const insertSalt = `ins${++planCount}`
  const menuIndex = indexForest(menuForest)
  const siteIndex = indexForest(siteForest)

  const changes: MergeChange[] = []
  const suppressed = {
    moveArtifacts: 0,
    duplicateLinks: diff.siteShortcutNodes.length,
    absorbedAdds: 0,
    autoHomeRelabels: 0,
  }

  const addEntries = diff.entries.filter(e => e.kind === 'added')
  const moveEntries = diff.entries.filter(e => e.kind === 'moved')
  const removeEntries = diff.entries.filter(e => e.kind === 'removed')
  const relabelEntries = diff.entries.filter(e => e.kind === 'renamed')

  // Site href (normalized) → the menu node that represents it, plus the change
  // that has to be applied first for that to be true. Seeded from the pages the
  // two trees already agree on, then extended by promotions and url-renames.
  const menuNodeBySiteHref = new Map<string, { menuNodeId: string; dependsOn: string | null }>()
  for (const pair of diff.matched) {
    const h = normalizeHrefForMatch(pair.siteNode.href)
    if (h && !menuNodeBySiteHref.has(h)) {
      menuNodeBySiteHref.set(h, { menuNodeId: pair.menuNode.id, dependsOn: null })
    }
  }

  const consumedAddIds = new Set<string>()
  const consumedRemoveIds = new Set<string>()
  const suppressedMoveIds = new Set<string>()

  // Pages the two trees already agree on (by URL or by name), before any
  // rename pairing. The evidence base for the sub-page signals below.
  const siteByMenuId = new Map<string, SitemapNode>()
  for (const pair of diff.matched) siteByMenuId.set(pair.menuNode.id, pair.siteNode)
  // Headings paired by content rather than name, reported as relabels.
  const renamedHeadings: Array<{ menuHeading: SitemapNode; siteLabel: string; shared: number }> = []

  // ── Rule A: a menu-only group turns out to be a real page ─────────────────
  //
  // Detected from the menu side: find the href-less category whose internal
  // pages all live under the new page's URL. Keeping the existing node (rather
  // than adding the site's copy beside it) preserves the label, the children,
  // their order and their include flags — and makes every descendant "move"
  // evaporate, because those moves only existed to describe a level that the
  // menu was missing.
  const menuCategories = diff.unmatchedMenuCategories
  for (const entry of addEntries) {
    if (entry.kind !== 'added') continue
    const siteHref = normalizeHrefForMatch(entry.siteNode.href)
    if (!siteHref) continue

    // Several nested headings can qualify — every heading inside the right one
    // has its pages under the new URL too. Rank by what actually identifies the
    // heading: the same name first, then how many of the pages under the new
    // URL it holds (the inner one holds a subset), and depth only to break a
    // tie, which is the case of a menu-only grouping wrapped round the heading.
    const siteLabel = entry.siteNode.label.trim().toLowerCase()
    let best: SitemapNode | null = null
    let bestRank: [number, number, number] = [-1, -1, -1]
    for (const category of menuCategories) {
      // Only weigh internal pages: a logical group commonly also holds a couple
      // of off-site links, and those legitimately sit outside the prefix.
      const internal = descendants(category).filter(
        d => d.href.trim() !== '' && !d.external,
      )
      if (internal.length === 0) continue
      const allUnder = internal.every(d =>
        normalizeHrefForMatch(d.href).startsWith(siteHref + '/'),
      )
      if (!allUnder) continue
      const rank: [number, number, number] = [
        category.label.trim().toLowerCase() === siteLabel ? 1 : 0,
        internal.length,
        countAncestors(menuIndex, category),
      ]
      const better = rank[0] !== bestRank[0]
        ? rank[0] > bestRank[0]
        : rank[1] !== bestRank[1]
          ? rank[1] > bestRank[1]
          : rank[2] > bestRank[2]
      if (better) {
        best = category
        bestRank = rank
      }
    }
    if (!best) continue

    const category = best
    const id = `promote:${category.id}`
    consumedAddIds.add(entry.id)

    // Every "moved" whose only difference is the newly-introduced level is an
    // artifact of the group having had no URL. Genuine moves inside the same
    // subtree survive this test because removing the new segment still leaves
    // their paths different.
    let artifacts = 0
    for (const mv of moveEntries) {
      if (mv.kind !== 'moved') continue
      if (suppressedMoveIds.has(mv.id)) continue
      if (!hasAncestor(menuIndex, mv.menuNode, category.id)) continue
      const withoutNewLevel = mv.siteParentPath.filter(p => p !== siteHref)
      const menuPath = menuPathOf(menuIndex, mv.menuNode)
      if (pathsEqual(withoutNewLevel, menuPath)) {
        suppressedMoveIds.add(mv.id)
        artifacts += 1
      }
    }
    suppressed.moveArtifacts += artifacts

    menuNodeBySiteHref.set(siteHref, { menuNodeId: category.id, dependsOn: id })

    changes.push({
      id,
      kind: 'promote',
      phase: 'identity',
      title: `${category.label} is now a real page`,
      detail:
        `"${category.label}" is a heading with no link in your menu, but the site index ` +
        `has it as a page at ${entry.siteNode.href}. Give the existing heading that ` +
        `address — its label, its ${category.children.length} child ` +
        `${category.children.length === 1 ? 'item' : 'items'} and their order all stay.`,
      dependsOn: [],
      defaultOptionId: ACCEPT.id,
      options: [ACCEPT, SKIP],
      absorbedCount: artifacts + 1,
      menuNode: category,
      siteNode: entry.siteNode,
      newHref: entry.siteNode.href,
    })
  }

  // ── Rule A2: a page both trees agree on, at a new address ─────────────────
  //
  // diffForests pairs these by label when the URL pass finds nothing (its label
  // fallback). The pair is real — same name, usually the same slot — but the
  // href difference it found has nowhere to go in a DiffEntry: 'renamed' is
  // only emitted for href-matched pairs, and 'moved' compares URL-bearing
  // ANCESTOR paths, which are unchanged when only the node's own URL moved. So
  // the difference used to be dropped on the floor and the menu kept a dead
  // link with nothing in the review to say so.
  //
  // diff.ts is not wrong to stay quiet — its contract is "what is textually
  // different", and it does expose both nodes on DiffResult.matched. Deciding
  // that a same-name page at a new address is a URL rename is a "what happened"
  // judgement, which is this module's job. It is the same editorial event
  // Rule B reconstructs from a leftover remove + add, so it produces the same
  // change kind.
  // samePlace is provisional: a parent whose own URL changed makes every
  // child's site path differ too. Re-checked once Rule B has found all renames.
  const labelMatchedRenames: Array<{ change: MergeChange; menuPath: string[]; sitePath: string[] }> = []
  for (const pair of diff.matched) {
    if (pair.matchedBy !== 'label') continue
    const siteHref = normalizeHrefForMatch(pair.siteNode.href)
    if (!siteHref || siteHref === normalizeHrefForMatch(pair.menuNode.href)) continue

    // Same name, same slot in the tree, new address — about as clear as this
    // gets. When the paths differ the page also moved, and diffForests has
    // already emitted a separate 'moved' for it; the two changes are
    // complementary (identity fixes the URL, structure re-parents) and their
    // apply paths don't interact, since 'move' works by node id.
    const samePlace = pathsEqual(pair.menuPath, pair.sitePath)

    // The label index keys on trimmed + lowercased text, so a label-matched
    // pair's labels can differ by case only — never in substance. When they are
    // exactly equal, "keep my label" and "take theirs" do the same thing, so
    // offering both is a decision the user cannot get wrong or right.
    const labelsIdentical = pair.menuNode.label.trim() === pair.siteNode.label.trim()

    const a2Change: MergeChange = {
      id: `rename-url:${pair.menuNode.id}`,
      kind: 'url-rename',
      phase: 'identity',
      title: labelsIdentical
        ? `${pair.menuNode.label} has a new address`
        : `${pair.menuNode.label} → ${pair.siteNode.label}`,
      ...labelMatchedRenameText(pair.menuNode, pair.siteNode, samePlace),
      dependsOn: [],
      defaultOptionId: labelsIdentical ? ACCEPT.id : KEEP_LABEL.id,
      options: labelsIdentical ? [ACCEPT, SKIP] : [KEEP_LABEL, TAKE_LABEL, SKIP],
      // Nothing is being folded away: the raw diff emitted no entry at all for
      // this pair. (Rule B uses 2 because it absorbs a remove AND an add.)
      absorbedCount: 1,
      menuNode: pair.menuNode,
      siteNode: pair.siteNode,
      newHref: pair.siteNode.href,
      siteLabel: pair.siteNode.label,
    }
    changes.push(a2Change)
    labelMatchedRenames.push({ change: a2Change, menuPath: pair.menuPath, sitePath: pair.sitePath })

    // Deliberately NOT registered in menuNodeBySiteHref with a dependsOn.
    // The seeding loop above already mapped this site href to this menu node
    // with dependsOn: null, and that is correct: unlike a promote — where the
    // parent node does not exist until the change is applied — the parent here
    // exists either way. Making a child add depend on the URL fix would block
    // it for no structural reason if the user skips the rename.
  }

  // ── Rule A3: a real page became a disabled (href-less) item in the index ──
  //
  // DNN renders a disabled page as <a href="javascript:void()">, which
  // parseSitemapHtml reduces to an href-less node — the page still exists as a
  // heading in the hierarchy, with its children under it, it just has no link.
  // diffForests never matches href-less nodes, so the raw diff reads this as
  // "the page is gone" plus a move for every descendant (each lost one URL
  // level). The truthful reading is one identity change: keep the item, drop
  // its link. Same name, same place in the URL hierarchy is the evidence.
  const siteCategories: SitemapNode[] = []
  for (const { node } of siteIndex.values()) {
    if (node.href.trim() === '') siteCategories.push(node)
  }
  const usedSiteCategoryIds = new Set<string>()
  // Disabled AND renamed in the same edit: no name to go by, so the pages under
  // it are the evidence, as for a renamed heading below. Removing it instead
  // would take those pages with it, and they are all still in the index.
  const demotedUnderNewName = new Map<string, { menuNode: SitemapNode; shared: number }>()
  const sharedUnderHeading = (menuNode: SitemapNode, heading: SitemapNode): number => {
    const kidSites = menuNode.children
      .map(c => siteByMenuId.get(c.id))
      .filter((x): x is SitemapNode => x !== undefined)
    const shared = kidSites.filter(x => siteIndex.get(x.id)?.parent?.id === heading.id).length
    return shared >= MIN_SHARED_CHILDREN && shared * 2 > kidSites.length ? shared : 0
  }
  for (const rm of removeEntries) {
    if (rm.kind !== 'removed') continue
    if (consumedRemoveIds.has(rm.id)) continue
    const menuNode = rm.menuNode
    const menuLabel = menuNode.label.trim().toLowerCase()
    const menuPath = menuPathOf(menuIndex, menuNode)
    const samePlace = siteCategories.filter(
      s => !usedSiteCategoryIds.has(s.id) && pathsEqual(menuPathOf(siteIndex, s), menuPath),
    )
    let siteNode = samePlace.find(s => s.label.trim().toLowerCase() === menuLabel) ?? null
    if (!siteNode) {
      let bestShared = 0
      for (const s of samePlace) {
        const shared = sharedUnderHeading(menuNode, s)
        if (shared > bestShared) {
          siteNode = s
          bestShared = shared
        }
      }
      if (siteNode) demotedUnderNewName.set(siteNode.id, { menuNode, shared: bestShared })
    }
    if (!siteNode) continue
    usedSiteCategoryIds.add(siteNode.id)
    consumedRemoveIds.add(rm.id)

    // Descendant moves that only describe the vanished URL level.
    const ownHref = normalizeHrefForMatch(menuNode.href)
    let artifacts = 0
    for (const mv of moveEntries) {
      if (mv.kind !== 'moved') continue
      if (suppressedMoveIds.has(mv.id)) continue
      if (!hasAncestor(menuIndex, mv.menuNode, menuNode.id)) continue
      const withoutLevel = menuPathOf(menuIndex, mv.menuNode).filter(p => p !== ownHref)
      if (pathsEqual(mv.siteParentPath, withoutLevel)) {
        suppressedMoveIds.add(mv.id)
        artifacts += 1
      }
    }
    suppressed.moveArtifacts += artifacts

    const childCount = menuNode.children.length
    changes.push({
      id: `demote:${menuNode.id}`,
      kind: 'demote',
      phase: 'identity',
      title: `${menuNode.label} no longer has a link`,
      detail:
        `The site index still lists "${siteNode.label}" in the same place, but disabled ` +
        `(no link). Keep it in your menu as a heading without a link` +
        (childCount > 0
          ? ` — its ${childCount} child ${childCount === 1 ? 'item stays' : 'items stay'} under it.`
          : '.'),
      dependsOn: [],
      defaultOptionId: ACCEPT.id,
      options: [ACCEPT, SKIP],
      absorbedCount: artifacts + 1,
      menuNode,
    })
  }

  // ── Heading map: href-less items both trees have ──────────────────────────
  //
  // UrlPath skips href-less ancestors, which is what lets a menu-only grouping
  // sit on top of the site hierarchy without every page under it reading as a
  // move. But when the site index has the heading too (a disabled page), it is
  // a real level: pages added under it belong under the menu's copy, and a
  // page sitting outside the menu's copy is misplaced. Paired by name plus
  // URL-path position, the only identity an href-less node has. A heading the
  // menu only has because a demote above turns it into one depends on that.
  const menuHeadingBySiteId = new Map<string, { menuNodeId: string; dependsOn: string | null }>()
  // A heading about to become a page is a URL level already: the pages and
  // headings under it are placed against its new address, not past it.
  const promotedHref = new Map<string, string>()
  for (const c of changes) {
    if (c.kind === 'promote') promotedHref.set(c.menuNode.id, normalizeHrefForMatch(c.newHref))
  }
  const menuPathPromoted = (node: SitemapNode): string[] => {
    const path: string[] = []
    let cur = menuIndex.get(node.id)?.parent ?? null
    while (cur) {
      const h = promotedHref.get(cur.id) ?? normalizeHrefForMatch(cur.href)
      if (h) path.unshift(h)
      cur = menuIndex.get(cur.id)?.parent ?? null
    }
    return path
  }
  {
    const menuHeadingByKey = new Map<string, { menuNodeId: string; dependsOn: string | null }>()
    const demotedIds = new Set(
      changes.filter(c => c.kind === 'demote').map(c => (c as MergeChange & { kind: 'demote' }).menuNode.id),
    )
    for (const { node } of menuIndex.values()) {
      const demoted = demotedIds.has(node.id)
      if (node.href.trim() !== '' && !demoted) continue
      if (promotedHref.has(node.id)) continue
      const key = categoryKey(menuPathPromoted(node), node.label)
      if (menuHeadingByKey.has(key)) continue
      menuHeadingByKey.set(key, { menuNodeId: node.id, dependsOn: demoted ? `demote:${node.id}` : null })
    }
    for (const { node } of siteIndex.values()) {
      if (node.href.trim() !== '') continue
      const hit = menuHeadingByKey.get(categoryKey(menuPathOf(siteIndex, node), node.label))
      if (hit) menuHeadingBySiteId.set(node.id, hit)
    }
    for (const [siteId, { menuNode, shared }] of demotedUnderNewName) {
      if (menuHeadingBySiteId.has(siteId)) continue
      menuHeadingBySiteId.set(siteId, { menuNodeId: menuNode.id, dependsOn: `demote:${menuNode.id}` })
      renamedHeadings.push({ menuHeading: menuNode, siteLabel: siteIndex.get(siteId)!.node.label, shared })
    }

    // A renamed heading ("Departments" → "Directorates") has no name to pair by.
    // What identifies it is its contents: same URL-path position, and the pages
    // the two trees already agree on sit directly under it on both sides. Only
    // pages matched before any rename pairing count, so this never rests on a
    // guess made further down.
    pairRenamedHeadings(id => siteByMenuId.get(id))
  }
  // Separate from the block above because it runs twice: once on the pages the
  // trees agree on outright, and again after Rule B, when pages under a heading
  // that were renamed as well (slug and all) have been paired too.
  function pairRenamedHeadings(
    siteOf: (menuId: string) => SitemapNode | undefined,
    readPath: (path: string[]) => string[] = p => p,
  ): SitemapNode[] {
    const paired: SitemapNode[] = []
    const pairedMenuHeadingIds = new Set(Array.from(menuHeadingBySiteId.values(), h => h.menuNodeId))
    const candidates: Array<{ menuHeading: SitemapNode; siteHeading: SitemapNode; shared: number }> = []
    for (const { node: menuHeading } of menuIndex.values()) {
      if (menuHeading.href.trim() !== '' || pairedMenuHeadingIds.has(menuHeading.id) || promotedHref.has(menuHeading.id)) continue
      const kidSites = menuHeading.children
        .map(c => siteOf(c.id))
        .filter((s): s is SitemapNode => s !== undefined)
      if (kidSites.length < MIN_SHARED_CHILDREN) continue
      const tally = new Map<string, number>()
      for (const s of kidSites) {
        const p = siteIndex.get(s.id)?.parent ?? null
        if (p && p.href.trim() === '') tally.set(p.id, (tally.get(p.id) ?? 0) + 1)
      }
      for (const [siteHeadingId, shared] of tally) {
        if (menuHeadingBySiteId.has(siteHeadingId)) continue
        if (shared < MIN_SHARED_CHILDREN || shared * 2 <= kidSites.length) continue
        const siteHeading = siteIndex.get(siteHeadingId)!.node
        if (!pathsEqual(menuPathOf(siteIndex, siteHeading), readPath(menuPathPromoted(menuHeading)))) continue
        candidates.push({ menuHeading, siteHeading, shared })
      }
    }
    candidates.sort((a, b) => b.shared - a.shared)
    for (const { menuHeading, siteHeading, shared } of candidates) {
      if (pairedMenuHeadingIds.has(menuHeading.id) || menuHeadingBySiteId.has(siteHeading.id)) continue
      pairedMenuHeadingIds.add(menuHeading.id)
      menuHeadingBySiteId.set(siteHeading.id, { menuNodeId: menuHeading.id, dependsOn: null })
      paired.push(menuHeading)
      if (menuHeading.label.trim().toLowerCase() !== siteHeading.label.trim().toLowerCase()) {
        renamedHeadings.push({ menuHeading, siteLabel: siteHeading.label, shared })
      }
    }
    return paired
  }
  const matchedMenuHeadingIds = new Set(Array.from(menuHeadingBySiteId.values(), h => h.menuNodeId))
  // The menu-side counterpart of how an add's parent is resolved: the nearest
  // ancestor that is a linked page or a heading both trees share. Menu-only
  // groupings are skipped, exactly as UrlPath skips them. Rule B compares the
  // two, so they have to speak the same language — comparing a removal's
  // literal parent (a menu-only heading) against an add's resolved parent (the
  // linked page above it) made every rename under such a heading unpairable.
  const menuEffectiveParent = (node: SitemapNode): SitemapNode | null => {
    let cur = menuIndex.get(node.id)?.parent ?? null
    while (cur && cur.href.trim() === '' && !matchedMenuHeadingIds.has(cur.id) && !promotedHref.has(cur.id)) {
      cur = menuIndex.get(cur.id)?.parent ?? null
    }
    return cur
  }
  // Nearest matched heading between a site node and its nearest linked
  // ancestor, or null when the node sits directly under a page (or under
  // headings the menu does not have).
  const matchedSiteHeadingAbove = (siteNode: SitemapNode): SitemapNode | null => {
    let cur = siteIndex.get(siteNode.id)?.parent ?? null
    while (cur && cur.href.trim() === '') {
      if (menuHeadingBySiteId.has(cur.id)) return cur
      cur = siteIndex.get(cur.id)?.parent ?? null
    }
    return null
  }

  // ── Rule B: pair leftover removes and adds into URL renames ───────────────
  //
  // Three sources of evidence, strongest first:
  //
  //   1. the user said so (options.manualPairs) — any two pages, anywhere;
  //   2. names, between pages with the same EFFECTIVE parent;
  //   3. shared sub-pages — most of the removed page's children are already
  //      known to live directly under the added page — anywhere.
  //
  // "Effective parent" is the same notion on both sides: menuEffectiveParent
  // for the removal, the resolved add parent for the addition. Both skip
  // menu-only headings. A pair whose parents differ is a page that was renamed
  // AND moved, so it also gets a move.
  const remainingAdds = addEntries.filter(e => !consumedAddIds.has(e.id))

  // Resolve where each add wants to live, following promotions.
  interface AddTarget {
    entry: DiffEntry & { kind: 'added' }
    parentMenuNodeId: string | null
    parentResolved: boolean
    dependsOn: string[]
    // Placed by a shared heading rather than by URL; never re-resolved.
    viaHeading: boolean
  }
  const addTargets: AddTarget[] = []
  for (const e of remainingAdds) {
    if (e.kind !== 'added') continue
    const heading = matchedSiteHeadingAbove(e.siteNode)
    const hit = heading ? menuHeadingBySiteId.get(heading.id)! : null
    addTargets.push({
      entry: e,
      viaHeading: hit !== null,
      ...(hit
        ? { parentMenuNodeId: hit.menuNodeId, parentResolved: true, dependsOn: hit.dependsOn ? [hit.dependsOn] : [] }
        : resolveAddParent(e, menuNodeBySiteHref)),
    })
  }

  // Unresolved parents get a key of their own so they cannot be paired by name
  // against a removal from an unrelated part of the menu.
  const addKey = (t: AddTarget): string =>
    t.parentResolved ? t.parentMenuNodeId ?? '__root__' : `__unresolved__:${t.entry.id}`
  const removeKey = (node: SitemapNode): string => menuEffectiveParent(node)?.id ?? '__root__'

  // Of the removed page's children that the two trees already agree on, how
  // many sit directly under the added page in the index. 0 unless that is at
  // least MIN_SHARED_CHILDREN and a clear majority.
  const sharedChildren = (menuNode: SitemapNode, siteNode: SitemapNode): number => {
    const kidSites = menuNode.children
      .map(c => siteByMenuId.get(c.id))
      .filter((s): s is SitemapNode => s !== undefined)
    let shared = 0
    for (const s of kidSites) {
      let p = siteIndex.get(s.id)?.parent ?? null
      while (p && p.href.trim() === '') p = siteIndex.get(p.id)?.parent ?? null
      if (p?.id === siteNode.id) shared += 1
    }
    return shared >= MIN_SHARED_CHILDREN && shared * 2 > kidSites.length ? shared : 0
  }
  const sharedReason = (shared: number): string =>
    `${shared} of its sub-pages are under the new page in the site index`

  const pushRename = (
    removeEntry: DiffEntry & { kind: 'removed' },
    target: AddTarget,
    match: RenameMatch,
    manual: boolean,
  ): void => {
    consumedRemoveIds.add(removeEntry.id)
    consumedAddIds.add(target.entry.id)
    const menuNode = removeEntry.menuNode
    const siteNode = target.entry.siteNode
    const id = `rename-url:${menuNode.id}`
    const siteHref = normalizeHrefForMatch(siteNode.href)
    if (siteHref) menuNodeBySiteHref.set(siteHref, { menuNodeId: menuNode.id, dependsOn: id })

    const relocated = removeKey(menuNode) !== addKey(target)
    const keepWhere = relocated
      ? ''
      : ' under the same parent'
    changes.push({
      id,
      kind: 'url-rename',
      phase: 'identity',
      title: `${menuNode.label} → ${siteNode.label}`,
      detail:
        (manual
          ? `You marked these as the same page: your menu's ${menuNode.href} is the site index's ${siteNode.href}. `
          : `The site index no longer has ${menuNode.href} but does have ${siteNode.href}${keepWhere} — ${match.reason}. `) +
        `Point your existing entry at the new address instead of removing and re-adding it, ` +
        `so its children, position and include state survive.` +
        (relocated ? ' The site index also puts it somewhere else, so a move follows.' : ''),
      // A same-place rename needs the parent the add resolved to (a promotion,
      // say). A relocated one stays where it is, so that is the move's concern.
      dependsOn: relocated ? [] : target.dependsOn,
      defaultOptionId: KEEP_LABEL.id,
      options: [KEEP_LABEL, TAKE_LABEL, SKIP],
      absorbedCount: 2,
      menuNode,
      siteNode,
      newHref: siteNode.href,
      siteLabel: siteNode.label,
      confidence: manual ? 'high' : match.confidence ?? 'low',
      matchReason: manual ? 'you paired them' : match.reason,
      manual,
    })

    if (relocated) {
      const label = target.parentMenuNodeId ? menuIndex.get(target.parentMenuNodeId)?.node.label ?? '' : ''
      changes.push({
        id: `move:${menuNode.id}`,
        kind: 'move',
        phase: 'structure',
        title: `Move ${menuNode.label}`,
        detail: target.parentResolved
          ? label
            ? `The site index puts the renamed page under "${label}".`
            : 'The site index puts the renamed page at the top level.'
          : 'The site index puts the renamed page under a page that is not in your menu.',
        // Moving only makes sense if it is the same page.
        dependsOn: [id, ...target.dependsOn],
        defaultOptionId: ACCEPT.id,
        options: [ACCEPT, SKIP],
        absorbedCount: 1,
        blockedReason: target.parentResolved ? undefined : "The page it would move under isn't in your menu.",
        menuNode,
        toMenuParentId: target.parentMenuNodeId,
        toMenuParentLabel: label,
      })
    }
  }

  const freeRemoves = (): Array<DiffEntry & { kind: 'removed' }> =>
    removeEntries.filter(
      (e): e is DiffEntry & { kind: 'removed' } => e.kind === 'removed' && !consumedRemoveIds.has(e.id),
    )
  const freeAdds = (): AddTarget[] => addTargets.filter(t => !consumedAddIds.has(t.entry.id))

  // 1. Manual pairs.
  for (const mp of options.manualPairs ?? []) {
    const r = freeRemoves().find(e => e.menuNode.id === mp.menuNodeId)
    const a = freeAdds().find(t => normalizeHrefForMatch(t.entry.siteNode.href) === mp.siteHref)
    if (r && a) pushRename(r, a, { score: 1, confidence: 'high', reason: 'you paired them' }, true)
  }

  // 2. Names (plus sub-pages as a tiebreaker), same effective parent.
  const lowPairs: Array<{ r: DiffEntry & { kind: 'removed' }; a: AddTarget; match: RenameMatch }> = []
  const removeBuckets = new Map<string, Array<DiffEntry & { kind: 'removed' }>>()
  for (const e of freeRemoves()) {
    const key = removeKey(e.menuNode)
    const list = removeBuckets.get(key) ?? []
    list.push(e)
    removeBuckets.set(key, list)
  }
  const addBuckets = new Map<string, AddTarget[]>()
  for (const t of freeAdds()) {
    const key = addKey(t)
    const list = addBuckets.get(key) ?? []
    list.push(t)
    addBuckets.set(key, list)
  }

  for (const [key, removesHere] of removeBuckets) {
    const addsHere = addBuckets.get(key)
    if (!addsHere || addsHere.length === 0) continue

    interface Candidate { r: number; a: number; match: RenameMatch }
    const candidates: Candidate[] = []
    for (let i = 0; i < removesHere.length; i++) {
      for (let j = 0; j < addsHere.length; j++) {
        if (isRejected(removesHere[i].menuNode, addsHere[j].entry.siteNode)) continue
        let match = scoreRename(removesHere[i].menuNode, addsHere[j].entry.siteNode)
        const shared = sharedChildren(removesHere[i].menuNode, addsHere[j].entry.siteNode)
        if (shared > 0 && match.confidence !== 'high') {
          match = { score: 1, confidence: 'high', reason: sharedReason(shared) }
        }
        if (match.confidence === null) continue
        candidates.push({ r: i, a: j, match })
      }
    }
    candidates.sort((x, y) => y.match.score - x.match.score || x.r - y.r || x.a - y.a)

    const usedR = new Set<number>()
    const usedA = new Set<number>()
    const pairs: Candidate[] = []
    for (const c of candidates) {
      if (usedR.has(c.r) || usedA.has(c.a)) continue
      usedR.add(c.r)
      usedA.add(c.a)
      pairs.push(c)
    }

    // Unique-residual fallback: one unexplained removal and one unexplained
    // addition under the same parent is almost always the same page, even when
    // nothing about the text says so ("Mideast" → "Middle East").
    if (pairs.length < Math.min(removesHere.length, addsHere.length)) {
      const freeR = removesHere.map((_, i) => i).filter(i => !usedR.has(i))
      const freeA = addsHere.map((_, i) => i).filter(i => !usedA.has(i))
      if (
        freeR.length === 1 &&
        freeA.length === 1 &&
        !isRejected(removesHere[freeR[0]].menuNode, addsHere[freeA[0]].entry.siteNode)
      ) {
        pairs.push({
          r: freeR[0],
          a: freeA[0],
          match: {
            score: 0,
            confidence: 'low',
            reason: 'the only unexplained removal and addition under this parent',
          },
        })
      }
    }

    // Only a real clue connects a pair. A loose name likeness, or being the
    // last two left under a parent, is offered as a suggestion instead: a
    // wrong connection points your label at someone else's page, which is
    // harder to spot than a removal and an addition sitting side by side.
    for (const p of pairs) {
      if (p.match.confidence === 'low') {
        lowPairs.push({ r: removesHere[p.r], a: addsHere[p.a], match: p.match })
      } else {
        pushRename(removesHere[p.r], addsHere[p.a], p.match, false)
      }
    }
  }

  // 3. Shared sub-pages, any parent. A page renamed AND moved keeps its
  // children; when most of them are already known to sit under one new page,
  // that page is this one, whatever it is called now.
  {
    const candidates: Array<{ r: DiffEntry & { kind: 'removed' }; a: AddTarget; shared: number }> = []
    for (const r of freeRemoves()) {
      for (const a of freeAdds()) {
        if (isRejected(r.menuNode, a.entry.siteNode)) continue
        const shared = sharedChildren(r.menuNode, a.entry.siteNode)
        if (shared > 0) candidates.push({ r, a, shared })
      }
    }
    candidates.sort((x, y) => y.shared - x.shared)
    for (const { r, a, shared } of candidates) {
      if (consumedRemoveIds.has(r.id) || consumedAddIds.has(a.entry.id)) continue
      pushRename(r, a, { score: 1, confidence: 'medium', reason: sharedReason(shared) }, false)
    }
  }

  // Pairing may have created the parent a surviving add was looking for (the
  // child of a renamed page). Re-resolve now that menuNodeBySiteHref knows.
  for (const t of addTargets) {
    if (t.viaHeading || consumedAddIds.has(t.entry.id)) continue
    Object.assign(t, resolveAddParent(t.entry, menuNodeBySiteHref))
  }

  // Headings whose pages could only be paired as renames.
  {
    const renamedSiteOf = new Map(siteByMenuId)
    const newHref = new Map<string, string>()
    for (const c of changes) {
      if (c.kind !== 'url-rename') continue
      renamedSiteOf.set(c.menuNode.id, c.siteNode)
      newHref.set(normalizeHrefForMatch(c.menuNode.href), normalizeHrefForMatch(c.newHref))
    }
    const paired = pairRenamedHeadings(
      id => renamedSiteOf.get(id),
      path => path.map(h => newHref.get(h) ?? h),
    )
    for (const h of paired) matchedMenuHeadingIds.add(h.id)
  }

  // ── Fallout from URL renames ──────────────────────────────────────────────
  //
  // A renamed page's descendants usually move with it (/a-old/x → /a-new/x),
  // so their site paths name the new parent URL and their menu paths the old
  // one. Read through the renames, those paths agree: the moves diffForests
  // reported are artifacts of the parent's rename, and the children are in
  // the same place.
  const renamedHref = new Map<string, string>()
  for (const c of changes) {
    if (c.kind !== 'url-rename') continue
    const from = normalizeHrefForMatch(c.menuNode.href)
    const to = normalizeHrefForMatch(c.newHref)
    if (from && to && from !== to) renamedHref.set(from, to)
  }
  const throughRenames = (path: readonly string[]): string[] => path.map(p => renamedHref.get(p) ?? p)
  for (const { change, menuPath, sitePath } of labelMatchedRenames) {
    if (change.kind !== 'url-rename') continue
    const samePlace = pathsEqual(throughRenames(menuPath), sitePath)
    Object.assign(change, labelMatchedRenameText(change.menuNode, change.siteNode, samePlace))
  }
  for (const mv of moveEntries) {
    if (mv.kind !== 'moved') continue
    if (suppressedMoveIds.has(mv.id)) continue
    if (pathsEqual(throughRenames(menuPathOf(menuIndex, mv.menuNode)), mv.siteParentPath)) {
      suppressedMoveIds.add(mv.id)
      suppressed.moveArtifacts += 1
      continue
    }
    // diffForests compares whole ancestor paths, so when a page moves, every
    // page under it reads as moved too. If the parent the index names is the
    // page's parent in the menu already, there is nothing to do: it travels
    // with its parent.
    const siteParentHref = mv.siteParentPath[mv.siteParentPath.length - 1] ?? ''
    const parentHit = siteParentHref ? menuNodeBySiteHref.get(siteParentHref) : undefined
    if (parentHit && parentHit.menuNodeId === menuEffectiveParent(mv.menuNode)?.id) {
      suppressedMoveIds.add(mv.id)
      suppressed.moveArtifacts += 1
    }
  }

  // ── Rule C: fold descendant adds into their ancestor's subtree add ────────
  //
  // Only up to the nearest page the menu already has. A new page under an
  // existing one belongs under the menu's copy of it, even when that page in
  // turn sits under something new: the add above leaves the existing page out
  // of its copy (see below), so absorbing past it would silently drop the page.
  const inMenuAlready = (s: SitemapNode): boolean =>
    s.href.trim() !== ''
      ? menuNodeBySiteHref.has(normalizeHrefForMatch(s.href))
      : menuHeadingBySiteId.has(s.id)
  const survivingAdds = addTargets.filter(t => !consumedAddIds.has(t.entry.id))
  const survivingAddSiteIds = new Set(survivingAdds.map(t => t.entry.siteNode.id))
  const topLevelAdds: AddTarget[] = []
  for (const t of survivingAdds) {
    let ancestor = siteIndex.get(t.entry.siteNode.id)?.parent ?? null
    let absorbed = false
    while (ancestor && !inMenuAlready(ancestor)) {
      if (survivingAddSiteIds.has(ancestor.id)) {
        absorbed = true
        break
      }
      ancestor = siteIndex.get(ancestor.id)?.parent ?? null
    }
    if (absorbed) suppressed.absorbedAdds += 1
    else topLevelAdds.push(t)
  }

  // ── Rule C2: bring a disabled (href-less) heading along with its pages ────
  //
  // diffForests never reports href-less site nodes as added, so pages under a
  // disabled item in the index would otherwise be added flat under the nearest
  // linked ancestor and the heading itself silently dropped. When the menu has
  // no such heading and every linked page beneath it is new, add the heading's
  // whole subtree as one change instead.
  const menuCategoryKeys = new Set<string>()
  for (const { node } of menuIndex.values()) {
    if (node.href.trim() !== '') continue
    menuCategoryKeys.add(categoryKey(menuPathOf(menuIndex, node), node.label))
  }
  const groupByHeadingId = new Map<string, { heading: SitemapNode; members: AddTarget[] }>()
  const ungroupedAdds: AddTarget[] = []
  for (const t of topLevelAdds) {
    let heading: SitemapNode | null = null
    let cur = siteIndex.get(t.entry.siteNode.id)?.parent ?? null
    while (cur && cur.href.trim() === '' && !menuHeadingBySiteId.has(cur.id)) {
      heading = cur
      cur = siteIndex.get(cur.id)?.parent ?? null
    }
    const eligible =
      heading !== null &&
      !menuCategoryKeys.has(categoryKey(menuPathOf(siteIndex, heading), heading.label)) &&
      descendants(heading)
        .filter(d => d.href.trim() !== '')
        .every(d => survivingAddSiteIds.has(d.id))
    if (!heading || !eligible) {
      ungroupedAdds.push(t)
      continue
    }
    const group = groupByHeadingId.get(heading.id) ?? { heading, members: [] }
    group.members.push(t)
    groupByHeadingId.set(heading.id, group)
  }

  for (const { heading, members } of groupByHeadingId.values()) {
    const first = members[0]
    const descendantCount = descendants(heading).length
    const parentLabel = first.parentMenuNodeId
      ? menuIndex.get(first.parentMenuNodeId)?.node.label ?? ''
      : ''
    const siteParent = siteIndex.get(heading.id)?.parent ?? null
    const siteSiblings = siteParent ? siteParent.children : siteForest
    suppressed.absorbedAdds += members.length - 1
    changes.push({
      id: `add-heading:${categoryKey(menuPathOf(siteIndex, heading), heading.label)}`,
      kind: 'add-subtree',
      phase: 'structure',
      title: `Add ${heading.label} (+${descendantCount})`,
      detail:
        `The site index has "${heading.label}" as a disabled item (no link)` +
        (parentLabel ? ` under "${parentLabel}"` : '') +
        ` and your menu does not. It is added as a heading without a link, ` +
        `with its ${descendantCount} sub-pages under it.`,
      dependsOn: first.dependsOn,
      defaultOptionId: ACCEPT.id,
      options: [ACCEPT, SKIP],
      absorbedCount: 1 + descendantCount,
      blockedReason: first.parentResolved
        ? undefined
        : "The page this belongs under isn't in your menu, so there is nowhere to put it.",
      siteNode: heading,
      parentMenuNodeId: first.parentMenuNodeId,
      parentLabel,
      descendantCount,
      siteSiblingHrefs: siteSiblings.map(c => normalizeHrefForMatch(c.href)),
      siteSiblingIndex: siteSiblings.indexOf(heading),
    })
  }

  // A new page can arrive with pages the menu already has beneath it — the
  // index inserted a level above them. Copying the whole site subtree would
  // link those pages twice (and be refused for it); leaving the add blocked
  // instead meant the next paste found exactly the same thing again. So the
  // copy leaves them out, and the moves below put the menu's own copies under
  // the new page, keeping their labels, children and include state.
  const withoutMenuPages = (node: SitemapNode): { node: SitemapNode; adopted: number } => {
    let adopted = 0
    const walk = (n: SitemapNode): SitemapNode => ({
      ...n,
      children: n.children.filter(c => {
        if (!inMenuAlready(c)) return true
        adopted += 1
        return false
      }).map(walk),
    })
    return { node: walk(node), adopted }
  }

  for (const t of ungroupedAdds) {
    const { entry, parentMenuNodeId, parentResolved, dependsOn } = t
    const pruned = withoutMenuPages(entry.siteNode)
    const descendantCount = descendants(pruned.node).length
    const parentLabel = parentMenuNodeId
      ? menuIndex.get(parentMenuNodeId)?.node.label ?? ''
      : ''
    const extra = descendantCount > 0 ? ` (+${descendantCount})` : ''
    const adoptedText = pruned.adopted > 0
      ? ` ${pruned.adopted} ${pruned.adopted === 1 ? 'page' : 'pages'} already in your menu move under it.`
      : ''
    changes.push({
      id: entry.id,
      kind: 'add-subtree',
      phase: 'structure',
      title: `Add ${entry.siteNode.label}${extra}`,
      detail: parentResolved
        ? parentMenuNodeId
          ? `The site index has this page under "${parentLabel}" and your menu does not.` +
            (descendantCount > 0 ? ` Its ${descendantCount} new sub-pages come with it.` : '') +
            adoptedText
          : 'The site index has this page at the top level and your menu does not.' + adoptedText
        : 'Its parent page is not in your menu.',
      dependsOn,
      defaultOptionId: ACCEPT.id,
      options: [ACCEPT, SKIP],
      absorbedCount: 1 + descendantCount,
      blockedReason: parentResolved
        ? undefined
        : "The page this belongs under isn't in your menu, so there is nowhere to put it.",
      siteNode: pruned.node,
      parentMenuNodeId,
      parentLabel,
      descendantCount,
      siteSiblingHrefs: entry.siteSiblingHrefs,
      siteSiblingIndex: entry.siteSiblingIndex,
      insertIdPrefix: `${insertSalt}-`,
      adoptedCount: pruned.adopted,
    })
  }

  // Every page an add creates can be a parent for the moves below: register it
  // under the id it will have once inserted, depending on that add.
  for (const c of changes) {
    if (c.kind !== 'add-subtree' || !c.insertIdPrefix || c.blockedReason) continue
    const register = (n: SitemapNode): void => {
      const hit = { menuNodeId: `${c.insertIdPrefix}${n.id}`, dependsOn: c.id }
      if (n.href.trim() === '') {
        if (!menuHeadingBySiteId.has(n.id)) menuHeadingBySiteId.set(n.id, hit)
      } else {
        const h = normalizeHrefForMatch(n.href)
        if (h && !menuNodeBySiteHref.has(h)) menuNodeBySiteHref.set(h, hit)
      }
      n.children.forEach(register)
    }
    register(c.siteNode)
  }
  const insertedLabel = new Map<string, string>()
  for (const c of changes) {
    if (c.kind !== 'add-subtree' || !c.insertIdPrefix) continue
    const walk = (n: SitemapNode): void => {
      insertedLabel.set(`${c.insertIdPrefix}${n.id}`, n.label)
      n.children.forEach(walk)
    }
    walk(c.siteNode)
  }
  const menuLabelOf = (id: string): string =>
    menuIndex.get(id)?.node.label ?? insertedLabel.get(id) ?? ''

  // Where the index puts a page, as a menu parent: the nearest ancestor that is
  // a heading the menu has, or a linked page the menu has or is about to have
  // (renamed, promoted, added). The same reading addTargets use, applied late
  // enough to see every rename and add — diffForests resolved moves against
  // the menu as it was, which knew none of them.
  const siteParentInMenu = (
    siteNode: SitemapNode,
  ): { menuNodeId: string | null; resolved: boolean; dependsOn: string[] } => {
    let cur = siteIndex.get(siteNode.id)?.parent ?? null
    while (cur) {
      const hit = cur.href.trim() === ''
        ? menuHeadingBySiteId.get(cur.id)
        : menuNodeBySiteHref.get(normalizeHrefForMatch(cur.href))
      if (hit) return { menuNodeId: hit.menuNodeId, resolved: true, dependsOn: hit.dependsOn ? [hit.dependsOn] : [] }
      if (cur.href.trim() !== '') return { menuNodeId: null, resolved: false, dependsOn: [] }
      cur = siteIndex.get(cur.id)?.parent ?? null
    }
    return { menuNodeId: null, resolved: true, dependsOn: [] }
  }
  const siteSlot = (siteNode: SitemapNode): { siteSiblingHrefs: string[]; siteSiblingIndex: number } => {
    const parent = siteIndex.get(siteNode.id)?.parent ?? null
    const siblings = parent ? parent.children : siteForest
    return {
      siteSiblingHrefs: siblings.map(c => normalizeHrefForMatch(c.href)),
      siteSiblingIndex: siblings.indexOf(siteNode),
    }
  }

  // ── Moves that survived promotion suppression ─────────────────────────────
  for (const mv of moveEntries) {
    if (mv.kind !== 'moved') continue
    if (suppressedMoveIds.has(mv.id)) continue
    // A page paired into a url-rename is handled there; its old node is gone.
    if (consumedRemoveIds.has(`remove:${mv.menuNode.id}`)) continue
    const siteNode = siteByMenuId.get(mv.menuNode.id)
    const target = siteNode
      ? siteParentInMenu(siteNode)
      : { menuNodeId: mv.toMenuParentId, resolved: mv.toMenuParentResolved, dependsOn: [] }
    // Already there once renames, promotions and shared headings are read in.
    if (target.resolved && target.menuNodeId === (menuEffectiveParent(mv.menuNode)?.id ?? null)) {
      suppressedMoveIds.add(mv.id)
      suppressed.moveArtifacts += 1
      continue
    }
    if (target.menuNodeId !== null && target.menuNodeId === mv.menuNode.id) continue
    const label = target.menuNodeId ? menuLabelOf(target.menuNodeId) : ''
    changes.push({
      id: mv.id,
      kind: 'move',
      phase: 'structure',
      title: `Move ${mv.menuNode.label}`,
      detail: target.resolved
        ? label
          ? `The site index puts this under "${label}".`
          : 'The site index puts this at the top level.'
        : 'The site index puts this under a page that is not in your menu.',
      dependsOn: target.dependsOn,
      defaultOptionId: ACCEPT.id,
      options: [ACCEPT, SKIP],
      absorbedCount: 1,
      blockedReason: target.resolved
        ? undefined
        : "The page it would move under isn't in your menu.",
      menuNode: mv.menuNode,
      toMenuParentId: target.menuNodeId,
      toMenuParentLabel: label,
      ...(siteNode ? siteSlot(siteNode) : {}),
    })
  }

  // A renamed page the index also relocated, under a parent that only exists
  // now that the adds are known.
  for (const c of changes) {
    if (c.kind !== 'move' || !c.blockedReason) continue
    const rename = changes.find(
      (r): r is MergeChange & { kind: 'url-rename' } => r.kind === 'url-rename' && r.menuNode.id === c.menuNode.id,
    )
    if (!rename) continue
    const target = siteParentInMenu(rename.siteNode)
    if (!target.resolved || target.menuNodeId === null) continue
    const label = menuLabelOf(target.menuNodeId)
    Object.assign(c, {
      blockedReason: undefined,
      toMenuParentId: target.menuNodeId,
      toMenuParentLabel: label,
      detail: `The site index puts the renamed page under "${label}".`,
      dependsOn: [rename.id, ...target.dependsOn],
      ...siteSlot(rename.siteNode),
    })
  }

  // ── Rule E: a page outside a heading both trees have ──────────────────────
  //
  // UrlPath cannot see this — /usancoa/academics/x directly under USANCOA and
  // the same page under an href-less "Academics" both have path [/usancoa] —
  // so it is checked here, against each side's effective parent: the nearest
  // ancestor that is either a linked page or a heading both trees share.
  // Menu-only groupings stay transparent, as everywhere else.
  {
    const movedMenuIds = new Set<string>()
    for (const c of changes) if (c.kind === 'move') movedMenuIds.add(c.menuNode.id)
    const pairs: Array<{ menuNode: SitemapNode; siteNode: SitemapNode }> = []
    for (const pair of diff.matched) pairs.push({ menuNode: pair.menuNode, siteNode: pair.siteNode })
    for (const c of changes) if (c.kind === 'url-rename') pairs.push({ menuNode: c.menuNode, siteNode: c.siteNode })
    const seen = new Set<string>()
    for (const { menuNode, siteNode } of pairs) {
      if (seen.has(menuNode.id) || movedMenuIds.has(menuNode.id)) continue
      seen.add(menuNode.id)

      // Site side: matched heading → its menu copy; linked page → its menu
      // counterpart. Only the heading case is new information; a linked
      // parent that disagrees is diffForests' 'moved', already handled.
      const siteHeading = matchedSiteHeadingAbove(siteNode)
      const menuEff = menuEffectiveParent(menuNode)
      const menuInHeading = menuEff !== null && matchedMenuHeadingIds.has(menuEff.id)

      let target: { menuNodeId: string | null; label: string; dependsOn: string[] } | null = null
      if (siteHeading) {
        const h = menuHeadingBySiteId.get(siteHeading.id)!
        if (menuEff?.id !== h.menuNodeId) {
          target = {
            menuNodeId: h.menuNodeId,
            label: menuIndex.get(h.menuNodeId)?.node.label ?? siteHeading.label,
            dependsOn: h.dependsOn ? [h.dependsOn] : [],
          }
        }
      } else if (menuInHeading) {
        // The menu has it inside a shared heading; the index does not.
        let siteParent = siteIndex.get(siteNode.id)?.parent ?? null
        while (siteParent && siteParent.href.trim() === '') siteParent = siteIndex.get(siteParent.id)?.parent ?? null
        const hit = siteParent ? menuNodeBySiteHref.get(normalizeHrefForMatch(siteParent.href)) : null
        if (siteParent && hit) {
          target = {
            menuNodeId: hit.menuNodeId,
            label: menuIndex.get(hit.menuNodeId)?.node.label ?? '',
            dependsOn: hit.dependsOn ? [hit.dependsOn] : [],
          }
        }
      }
      if (!target || target.menuNodeId === null) continue
      const targetNode = menuIndex.get(target.menuNodeId)?.node
      if (!targetNode) continue // a page being added: the move above already covers it
      if (target.menuNodeId === menuNode.id || hasAncestor(menuIndex, targetNode, menuNode.id)) continue

      changes.push({
        id: `move:${menuNode.id}`,
        kind: 'move',
        phase: 'structure',
        title: `Move ${menuNode.label}`,
        detail: `The site index puts this under "${target.label}".`,
        dependsOn: target.dependsOn,
        defaultOptionId: ACCEPT.id,
        options: [ACCEPT, SKIP],
        absorbedCount: 1,
        menuNode,
        toMenuParentId: target.menuNodeId,
        toMenuParentLabel: target.label,
      })
    }
  }

  // ── A grouping of yours whose pages all go to one place ───────────────────
  //
  // Per-page moves would empty a menu-only heading one page at a time and leave
  // it behind — breaking the rule that groupings with no counterpart in the
  // index are yours. When every page in it that the index knows about is going
  // to the same parent, move the heading instead and the pages travel inside.
  {
    const counterpartIds = new Set<string>(siteByMenuId.keys())
    for (const c of changes) {
      if (c.kind === 'url-rename' || c.kind === 'promote') counterpartIds.add(c.menuNode.id)
    }
    for (const id of matchedMenuHeadingIds) counterpartIds.add(id)
    const moveOf = new Map<string, MergeChange & { kind: 'move' }>()
    for (const c of changes) if (c.kind === 'move' && !c.blockedReason) moveOf.set(c.menuNode.id, c)
    // Innermost first, so a grouping inside a grouping folds into one move.
    for (const { node: heading } of [...menuIndex.values()].reverse()) {
      if (heading.href.trim() !== '' || counterpartIds.has(heading.id) || moveOf.has(heading.id)) continue
      const moves = heading.children.map(c => moveOf.get(c.id)).filter((m): m is MergeChange & { kind: 'move' } => !!m)
      if (moves.length === 0) continue
      const to = moves[0].toMenuParentId
      if (to === null || !moves.every(m => m.toMenuParentId === to)) continue
      // A page the index places, but that isn't moving, stays where the heading is.
      if (heading.children.some(c => counterpartIds.has(c.id) && !moveOf.has(c.id))) continue
      if (to === heading.id || hasAncestor(menuIndex, menuIndex.get(to)?.node ?? heading, heading.id)) continue

      const drop = new Set(moves.map(m => m.id))
      for (let i = changes.length - 1; i >= 0; i--) if (drop.has(changes[i].id)) changes.splice(i, 1)
      for (const m of moves) moveOf.delete(m.menuNode.id)
      const pageCount = moves.reduce((n, m) => n + m.absorbedCount, 0)
      const first = moves[0]
      const folded: MergeChange & { kind: 'move' } = {
        id: `move:${heading.id}`,
        kind: 'move',
        phase: 'structure',
        title: `Move ${heading.label}`,
        detail:
          `"${heading.label}" is a heading of yours with no counterpart here in the site index, but the ` +
          `${pageCount === 1 ? 'page' : `${pageCount} pages`} in it that the index knows about ` +
          `${pageCount === 1 ? 'is' : 'are all'} under "${first.toMenuParentLabel}" there, ` +
          `so the heading moves with ${pageCount === 1 ? 'it' : 'them'}.`,
        dependsOn: [...new Set(moves.flatMap(m => m.dependsOn))],
        defaultOptionId: ACCEPT.id,
        options: [ACCEPT, SKIP],
        absorbedCount: pageCount,
        menuNode: heading,
        toMenuParentId: to,
        toMenuParentLabel: first.toMenuParentLabel,
        siteSiblingHrefs: first.siteSiblingHrefs,
        siteSiblingIndex: first.siteSiblingIndex,
      }
      changes.push(folded)
      moveOf.set(heading.id, folded)
    }
  }

  // ── Rule D: siblings the index lists in a different order ─────────────────
  //
  // Reported per PARENT, not per displaced child. One page moving one slot
  // shifts every page it passes, and enumerating those shifts individually is
  // the failure mode the rest of this module exists to prevent.
  //
  // Two guards keep this off the menu's own logical groupings. diffForests
  // already tolerates an href-less category by skipping it when building
  // UrlPath; the equivalent here is to compare two child lists only when they
  // are genuinely sibling sets on BOTH sides:
  //
  //   1. the menu parent must have a site counterpart at all — an href-less
  //      group the index has no page for has no sequence to be compared against;
  //   2. each child must map to a DIRECT child of that counterpart — pages the
  //      menu tucks under a logical group but the index lists further up are not
  //      siblings of that group's other children, and lining the two lists up by
  //      position compares unrelated sequences.
  //
  // Drop either guard and the real USAWC pastes report a phantom reorder at the
  // top level and another under the menu's "Audiences" heading.
  const siteNodeByMenuId = new Map<string, SitemapNode>()
  for (const pair of diff.matched) siteNodeByMenuId.set(pair.menuNode.id, pair.siteNode)
  // Renamed and promoted pages hold a position too. Leaving them out let a
  // renamed page keep its old slot and turned up as a reorder on the next paste.
  for (const c of changes) {
    if ((c.kind === 'url-rename' || c.kind === 'promote') && !siteNodeByMenuId.has(c.menuNode.id)) {
      siteNodeByMenuId.set(c.menuNode.id, c.siteNode)
    }
  }
  const reparentedMenuIds = new Set(
    changes.filter(c => c.kind === 'move').map(c => (c.kind === 'move' ? c.menuNode.id : '')),
  )

  interface ReorderScope {
    parent: SitemapNode | null
    menuKids: SitemapNode[]
    siteKids: SitemapNode[]
  }
  // The top level is always a candidate; with a picked root the forest holds a
  // single node, so the participant count below discards it on its own.
  const reorderScopes: ReorderScope[] = [
    { parent: null, menuKids: menuForest, siteKids: siteForest },
  ]
  for (const { node } of menuIndex.values()) {
    if (node.children.length < 2) continue
    const counterpart = siteNodeByMenuId.get(node.id)
    if (!counterpart) continue // guard 1
    reorderScopes.push({ parent: node, menuKids: node.children, siteKids: counterpart.children })
  }

  for (const { parent, menuKids, siteKids } of reorderScopes) {
    const sitePosition = new Map(siteKids.map((c, i) => [c.id, i]))
    const participants: Array<{ menuNode: SitemapNode; at: number }> = []
    for (const child of menuKids) {
      // A page being re-parented has no meaningful position here any more.
      if (reparentedMenuIds.has(child.id)) continue
      const site = siteNodeByMenuId.get(child.id)
      if (!site) continue // menu-only: an external link, or something curated in
      const at = sitePosition.get(site.id)
      if (at === undefined) continue // guard 2
      participants.push({ menuNode: child, at })
    }
    if (participants.length < 2) continue

    // Everything in the longest increasing run is already in relative site order
    // and can stay put. The complement is the minimum set that has to move.
    const staying = new Set(longestIncreasingSubsequence(participants.map(p => p.at)))
    const moved = participants.filter((_, i) => !staying.has(i))
    if (moved.length === 0) continue

    const target = participants.slice().sort((a, b) => a.at - b.at)
    const movedIds = moved.map(p => p.menuNode.id)
    const movedLabels = moved.map(p => p.menuNode.label)
    // Where each mover sits today, so the review can show what it is leaving as
    // well as where it lands. Read off menuKids, not participants: the sibling
    // above may well be an external link that never made it into the sequence.
    const wasAfterLabels: Record<string, string | null> = {}
    for (const p of moved) {
      const at = menuKids.findIndex(c => c.id === p.menuNode.id)
      wasAfterLabels[p.menuNode.id] = at > 0 ? menuKids[at - 1].label : null
    }
    const where = moved.map(p => {
      const at = target.findIndex(t => t.menuNode.id === p.menuNode.id)
      return at === 0
        ? `"${p.menuNode.label}" moves to the top`
        : `"${p.menuNode.label}" moves after "${target[at - 1].menuNode.label}"`
    })
    const parentLabel = parent ? parent.label : ''

    changes.push({
      id: `reorder:${parent ? parent.id : '__root__'}`,
      kind: 'reorder',
      phase: 'structure',
      title:
        `Reorder ${moved.length} item${moved.length === 1 ? '' : 's'} ` +
        (parentLabel ? `under "${parentLabel}"` : 'at the top level'),
      detail:
        `The site index lists these pages in a different order: ${where.join(', ')}. ` +
        `Only the position of your existing entries changes — nothing is added, removed ` +
        `or moved to a different section.`,
      dependsOn: [],
      defaultOptionId: KEEP_MY_ORDER.id,
      options: [KEEP_MY_ORDER, TAKE_SITE_ORDER],
      absorbedCount: moved.length,
      parentMenuNodeId: parent ? parent.id : null,
      parentLabel,
      toOrderIds: target.map(p => p.menuNode.id),
      toOrderLabels: target.map(p => p.menuNode.label),
      movedIds,
      movedLabels,
      wasAfterLabels,
    })
  }

  // ── Removals — never staged by default ────────────────────────────────────
  //
  // A truncated paste or a mis-picked compare scope both look exactly like
  // "these pages are gone". Deleting curated work on that evidence is not a
  // default worth having; accepting is one click away.
  // Pages the plan moves out of a removed page leave before it goes (applyPlan
  // runs removals last), so they don't count as going with it.
  const movingOut = new Set<string>()
  for (const c of changes) if (c.kind === 'move') movingOut.add(c.menuNode.id)
  const goesWith = (node: SitemapNode): number =>
    node.children.reduce((n, c) => (movingOut.has(c.id) ? n : n + 1 + goesWith(c)), 0)
  for (const rm of removeEntries) {
    if (rm.kind !== 'removed') continue
    if (consumedRemoveIds.has(rm.id)) continue
    const childCount = descendants(rm.menuNode).length
    const dropped = goesWith(rm.menuNode)
    const leaving = childCount - dropped
    changes.push({
      id: rm.id,
      kind: 'remove',
      phase: 'structure',
      title: `Remove ${rm.menuNode.label}`,
      detail:
        `${rm.menuNode.href} is not in the site index.` +
        (dropped > 0 ? ` Removing it would also drop ${dropped} sub-page${dropped === 1 ? '' : 's'}.` : '') +
        (leaving > 0
          ? ` ${leaving} page${leaving === 1 ? '' : 's'} under it ${leaving === 1 ? 'moves' : 'move'} elsewhere first.`
          : ''),
      dependsOn: [],
      defaultOptionId: SKIP.id,
      options: [SKIP, ACCEPT],
      absorbedCount: 1,
      menuNode: rm.menuNode,
      childCount,
    })
  }

  // ── Labels ────────────────────────────────────────────────────────────────
  for (const rl of relabelEntries) {
    if (rl.kind !== 'renamed') continue
    // The " Home" suffix on a sibling-mode root is this tool's own doing;
    // diffing against it and asking the user about it is noise.
    if (isAutoHomeSuffix(rl.menuNode, rl.siteLabel, options.rootId)) {
      suppressed.autoHomeRelabels += 1
      continue
    }
    const expands =
      isAcronymOf(rl.siteLabel, rl.menuNode.label) ||
      (rl.menuNode.label.length > rl.siteLabel.length &&
        alnum(rl.menuNode.label).includes(alnum(rl.siteLabel)))
    changes.push({
      id: rl.id,
      kind: 'relabel',
      phase: 'labels',
      title: `${rl.menuNode.label} → ${rl.siteLabel}`,
      detail: expands
        ? 'Your label spells out what the site index abbreviates.'
        : 'The site index uses a different name for this page.',
      dependsOn: [],
      defaultOptionId: KEEP_MY_LABEL.id,
      options: [KEEP_MY_LABEL, TAKE_SITE_LABEL],
      absorbedCount: 1,
      menuNode: rl.menuNode,
      siteLabel: rl.siteLabel,
      menuLabelExpandsSite: expands,
    })
  }

  // A heading paired by its contents rather than its name. Same policy as a
  // page relabel: your name is kept unless you take theirs.
  for (const { menuHeading, siteLabel, shared } of renamedHeadings) {
    changes.push({
      id: `relabel-heading:${menuHeading.id}`,
      kind: 'relabel',
      phase: 'labels',
      title: `${menuHeading.label} → ${siteLabel}`,
      detail:
        `The site index calls this heading "${siteLabel}". It sits in the same place, and ` +
        `${shared} of the pages under it in your menu are under "${siteLabel}" there.`,
      dependsOn: [],
      defaultOptionId: KEEP_MY_LABEL.id,
      options: [KEEP_MY_LABEL, TAKE_SITE_LABEL],
      absorbedCount: 1,
      menuNode: menuHeading,
      siteLabel,
      menuLabelExpandsSite: false,
    })
  }

  // Suggestions whose two sides are both still a plain removal and addition.
  const changeIds = new Set(changes.map(c => c.id))
  const suggestedPairs: SuggestedPair[] = []
  for (const { r, a, match } of lowPairs) {
    if (consumedRemoveIds.has(r.id) || consumedAddIds.has(a.entry.id)) continue
    if (!changeIds.has(r.id) || !changeIds.has(a.entry.id)) continue
    suggestedPairs.push({ removeId: r.id, addId: a.entry.id, menuNode: r.menuNode, siteNode: a.entry.siteNode, match })
  }

  return { changes: orderChanges(changes, menuIndex), suppressed, suggestedPairs }
}

// Where an added page wants to live, following any promotion or url-rename that
// creates its parent.
function resolveAddParent(
  entry: DiffEntry & { kind: 'added' },
  menuNodeBySiteHref: Map<string, { menuNodeId: string; dependsOn: string | null }>,
): { parentMenuNodeId: string | null; parentResolved: boolean; dependsOn: string[] } {
  const parentHref = entry.siteParentPath[entry.siteParentPath.length - 1] ?? ''
  if (!parentHref) {
    // Genuinely top-level in the (scoped) site index.
    return { parentMenuNodeId: null, parentResolved: true, dependsOn: [] }
  }
  const hit = menuNodeBySiteHref.get(parentHref)
  if (hit) {
    return {
      parentMenuNodeId: hit.menuNodeId,
      parentResolved: true,
      dependsOn: hit.dependsOn ? [hit.dependsOn] : [],
    }
  }
  if (entry.suggestedMenuParentResolved && entry.suggestedMenuParentId) {
    return { parentMenuNodeId: entry.suggestedMenuParentId, parentResolved: true, dependsOn: [] }
  }
  return { parentMenuNodeId: null, parentResolved: false, dependsOn: [] }
}

function countAncestors(index: Map<string, IndexEntry>, node: SitemapNode): number {
  let depth = 0
  let cur = index.get(node.id)?.parent ?? null
  while (cur) {
    depth += 1
    cur = index.get(cur.id)?.parent ?? null
  }
  return depth
}

function labelMatchedRenameText(
  menuNode: SitemapNode,
  siteNode: SitemapNode,
  samePlace: boolean,
): { detail: string; confidence: Confidence; matchReason: string } {
  return {
    detail:
      `Your menu points "${menuNode.label}" at ${menuNode.href}, but the site ` +
      `index has that page at ${siteNode.href}` +
      (samePlace
        ? ' — same name, same place in the menu, different address. '
        : ' — and also puts it somewhere else in the hierarchy. ') +
      `Update the address on your existing entry rather than removing and re-adding it, ` +
      `so its children, position and include state survive.`,
    confidence: samePlace ? 'high' : 'medium',
    matchReason: samePlace
      ? 'it has the same name and the same place in your menu'
      : 'it has the same name, but the site index also moved it',
  }
}

// Identity of an href-less heading: where it sits in the URL hierarchy plus its
// name. Href-less nodes have nothing else to be matched by.
function categoryKey(urlPath: readonly string[], label: string): string {
  return `${urlPath.join('>')}|${label.trim().toLowerCase()}`
}

// URL-bearing ancestor path of a menu node, matching how diff.ts builds
// UrlPath: href-less ancestors are skipped.
function menuPathOf(index: Map<string, IndexEntry>, node: SitemapNode): string[] {
  const path: string[] = []
  let cur = index.get(node.id)?.parent ?? null
  while (cur) {
    const h = normalizeHrefForMatch(cur.href)
    if (h) path.unshift(h)
    cur = index.get(cur.id)?.parent ?? null
  }
  return path
}

function isAutoHomeSuffix(
  menuNode: SitemapNode,
  siteLabel: string,
  rootId: string | null | undefined,
): boolean {
  if (rootId && menuNode.id !== rootId) return false
  return menuNode.label.trim() === `${siteLabel.trim()} Home`
}

const PHASE_RANK: Record<ChangePhase, number> = { identity: 0, structure: 1, labels: 2 }

// A reorder and an add under the same parent share a docOrder, so without this
// the tie falls to whatever order buildMergePlan happened to push them in. The
// reorder has to win: insertAtSitePosition anchors the new page against the
// siblings already in the menu, so resequencing first is what lets an accepted
// add land where the site index actually puts it. Applying it the other way
// round leaves the new page wherever the pre-reorder arrangement implied, which
// is not the order the user just asked for.
//
// Safe in both directions. The reorder's participants are all present before
// anything is inserted, and a re-parented child is excluded from the sequence
// by construction, so nothing later in the phase can invalidate it.
const kindRank = (c: MergeChange): number => (c.kind === 'reorder' ? 0 : 1)

// Phase, then menu document order, then a stable topological pass so a change
// never precedes something it depends on. Dependencies always run identity →
// structure or ancestor-add → descendant-add, so this settles in one sweep.
function orderChanges(changes: MergeChange[], menuIndex: Map<string, IndexEntry>): MergeChange[] {
  const docOrder = (c: MergeChange): number => {
    const id = 'menuNode' in c ? c.menuNode.id : ('parentMenuNodeId' in c ? c.parentMenuNodeId : null)
    if (!id) return Number.MAX_SAFE_INTEGER - 1
    return menuIndex.get(id)?.order ?? Number.MAX_SAFE_INTEGER - 1
  }
  const sorted = changes
    .slice()
    .sort(
      (a, b) =>
        PHASE_RANK[a.phase] - PHASE_RANK[b.phase] ||
        docOrder(a) - docOrder(b) ||
        kindRank(a) - kindRank(b),
    )

  const emitted = new Set<string>()
  const out: MergeChange[] = []
  const pending = sorted.slice()
  while (pending.length > 0) {
    const readyIdx = pending.findIndex(c =>
      c.dependsOn.every(d => emitted.has(d) || !changes.some(x => x.id === d)),
    )
    // A dependency cycle should be impossible; emitting in sorted order beats
    // looping forever if one ever appears.
    const idx = readyIdx === -1 ? 0 : readyIdx
    const [next] = pending.splice(idx, 1)
    emitted.add(next.id)
    out.push(next)
  }
  return out
}

// ── Decisions ───────────────────────────────────────────────────────────────

export function defaultDecisions(plan: MergePlan): Decisions {
  const out: Decisions = {}
  for (const c of plan.changes) out[c.id] = c.defaultOptionId
  return out
}

export function decisionFor(change: MergeChange, decisions: Decisions): string {
  return decisions[change.id] ?? change.defaultOptionId
}

export function isStaged(change: MergeChange, decisions: Decisions): boolean {
  if (change.blockedReason) return false
  const chosen = decisionFor(change, decisions)
  const option = change.options.find(o => o.id === chosen)
  return option !== undefined && !option.isSkip
}

// ── applyPlan ───────────────────────────────────────────────────────────────

export interface ApplyPlanOptions {
  // The picked menu root. A page the site index calls top-level must land
  // inside this root: appending it to the forest instead would put it outside
  // selectSubtree()'s view, which silently drops it from both the editor and
  // the generated HTML.
  rootId?: string | null
  // The menu's own site URL. '/' means the menu uses root-relative hrefs, so
  // absolute hrefs pulled from the site index get rebased to match.
  menuSiteUrl?: string
}

function rebaseHref(href: string, menuSiteUrl: string | undefined): string {
  if (menuSiteUrl !== '/') return href
  try {
    const u = new URL(href)
    return (u.pathname || '/') + u.search + u.hash
  } catch {
    return href
  }
}

function rebaseSubtree(node: SitemapNode, menuSiteUrl: string | undefined): SitemapNode {
  if (menuSiteUrl !== '/') return node
  return {
    ...node,
    href: node.external ? node.href : rebaseHref(node.href, menuSiteUrl),
    children: node.children.map(c => rebaseSubtree(c, menuSiteUrl)),
  }
}

function collectIds(roots: SitemapNode[]): Set<string> {
  const ids = new Set<string>()
  function walk(nodes: SitemapNode[]): void {
    for (const n of nodes) {
      ids.add(n.id)
      walk(n.children)
    }
  }
  walk(roots)
  return ids
}

function visibleForest(forest: SitemapNode[], rootId: string | null | undefined): SitemapNode[] {
  return rootId ? selectSubtree(forest, rootId) : forest
}

function errorCount(forest: SitemapNode[]): number {
  return findDuplicateLinks(forest).filter(g => g.severity === 'error').length
}

// Apply the staged decisions in one pass. Changes arrive topologically ordered,
// so a dependency has already been applied (or recorded as skipped) by the time
// its dependent is reached.
//
// Two invariants are enforced per change, and a change that would break either
// is rejected rather than half-applied:
//
//   no orphans     — every insert resolves a concrete parent. Nothing is ever
//                    appended to the forest top level, which is how pages used
//                    to disappear behind selectSubtree.
//   no duplicates  — a change that would put the same path in the menu twice is
//                    refused, because au-sidenav's current-page detection stops
//                    at the first match and would light up the wrong branch.
export function applyPlan(
  forest: SitemapNode[],
  plan: MergePlan,
  decisions: Decisions,
  options: ApplyPlanOptions = {},
): ApplyResult {
  const { rootId = null, menuSiteUrl } = options
  let current = forest
  const applied: string[] = []
  const skipped: string[] = []
  const blocked: Array<{ id: string; reason: string }> = []
  const appliedIds = new Set<string>()

  // Ids that must still be reachable at the end: everything we started with,
  // minus whatever an accepted change deliberately deletes.
  const mustSurvive = collectIds(visibleForest(forest, rootId))

  // Removals go last. Nothing depends on one, and a page the index moved out
  // of a removed page has to have left before its old parent is deleted —
  // otherwise accepting the removal takes the page with it, and the next paste
  // has to add it all back.
  const ordered = [
    ...plan.changes.filter(c => c.kind !== 'remove'),
    ...plan.changes.filter(c => c.kind === 'remove'),
  ]
  for (const change of ordered) {
    if (change.blockedReason) {
      blocked.push({ id: change.id, reason: change.blockedReason })
      continue
    }
    const chosen = decisionFor(change, decisions)
    const option = change.options.find(o => o.id === chosen)
    if (!option || option.isSkip) {
      skipped.push(change.id)
      continue
    }
    const unmet = change.dependsOn.filter(d => !appliedIds.has(d))
    if (unmet.length > 0) {
      blocked.push({ id: change.id, reason: 'A change it depends on was not applied.' })
      continue
    }

    // Already gone with a removed ancestor: that is what was asked for.
    if (change.kind === 'remove' && !findNode(current, change.menuNode.id) && findNode(forest, change.menuNode.id)) {
      applied.push(change.id)
      appliedIds.add(change.id)
      continue
    }

    const before = errorCount(visibleForest(current, rootId))
    const outcome = applyOne(current, change, chosen, rootId, menuSiteUrl, mustSurvive)
    if (typeof outcome === 'string') {
      blocked.push({ id: change.id, reason: outcome })
      continue
    }
    if (errorCount(visibleForest(outcome, rootId)) > before) {
      blocked.push({
        id: change.id,
        reason:
          'It would put the same link in the menu twice, which breaks the highlighted-page feature.',
      })
      continue
    }
    current = outcome
    applied.push(change.id)
    appliedIds.add(change.id)
  }

  // Safety net for the class of bug this rework exists to kill: a node that was
  // in the menu, was never deliberately removed, and is gone anyway.
  const survivors = collectIds(visibleForest(current, rootId))
  const lost = [...mustSurvive].filter(id => !survivors.has(id))
  if (lost.length > 0) {
    throw new Error(
      `applyPlan dropped ${lost.length} node(s) that no accepted change removed: ${lost.join(', ')}`,
    )
  }

  return { forest: current, applied, skipped, blocked }
}

// Apply a single change. Returns the new forest, or a string explaining why the
// change had to be refused.
function applyOne(
  forest: SitemapNode[],
  change: MergeChange,
  chosen: string,
  rootId: string | null,
  menuSiteUrl: string | undefined,
  mustSurvive: Set<string>,
): SitemapNode[] | string {
  switch (change.kind) {
    case 'promote': {
      if (!findNode(forest, change.menuNode.id)) return 'The heading is no longer in the menu.'
      const href = rebaseHref(change.newHref, menuSiteUrl)
      return setExternal(setHref(forest, change.menuNode.id, href), change.menuNode.id, false)
    }

    case 'demote': {
      if (!findNode(forest, change.menuNode.id)) return 'The page is no longer in the menu.'
      return setHref(forest, change.menuNode.id, '')
    }

    case 'url-rename': {
      if (!findNode(forest, change.menuNode.id)) return 'The page is no longer in the menu.'
      // Take the site node's own classification rather than assuming internal.
      // rebaseHref strips the host when the menu uses root-relative hrefs,
      // which is right for an internal page and breaks an off-site one — the
      // same guard rebaseSubtree applies when cloning a subtree.
      const isExternal = change.siteNode.external ?? false
      const href = isExternal ? change.newHref : rebaseHref(change.newHref, menuSiteUrl)
      let next = setExternal(setHref(forest, change.menuNode.id, href), change.menuNode.id, isExternal)
      if (chosen === TAKE_LABEL.id) next = renameNode(next, change.menuNode.id, change.siteLabel)
      return next
    }

    case 'add-subtree': {
      const parentId = resolveInsertParent(forest, change.parentMenuNodeId, rootId)
      if (parentId === undefined) return 'There is nowhere to put this page.'
      const prefix = change.insertIdPrefix
      const copy = prefix ? cloneWithIds(change.siteNode, prefix) : cloneSiteSubtree(change.siteNode)
      if (prefix && descendants(copy).concat(copy).some(n => findNode(forest, n.id))) {
        return 'Its pages would clash with ones already in the menu.'
      }
      const cloned = rebaseSubtree(copy, menuSiteUrl)
      return insertAtSitePosition(
        forest,
        parentId,
        cloned,
        change.siteSiblingHrefs,
        change.siteSiblingIndex,
      )
    }

    case 'move': {
      const node = findNode(forest, change.menuNode.id)
      if (!node) return 'The page is no longer in the menu.'
      if (change.toMenuParentId !== null && findNode([node], change.toMenuParentId)) {
        return 'That would move the page inside itself.'
      }
      const parentId = resolveInsertParent(forest, change.toMenuParentId, rootId)
      if (parentId === undefined) return 'The page it would move under is no longer in the menu.'
      const without = removeNode(forest, change.menuNode.id)
      return change.siteSiblingHrefs && change.siteSiblingIndex !== undefined && change.siteSiblingIndex >= 0
        ? insertAtSitePosition(without, parentId, node, change.siteSiblingHrefs, change.siteSiblingIndex)
        : addChild(without, parentId, node)
    }

    case 'reorder': {
      if (change.parentMenuNodeId !== null && !findNode(forest, change.parentMenuNodeId)) {
        return 'The section it reorders is no longer in the menu.'
      }
      // Nothing is created or destroyed, so neither applyPlan invariant can be
      // tripped: mustSurvive is untouched and the duplicate-link count cannot
      // rise. Ids dropped by an earlier accepted change are ignored.
      return reorderChildrenSubset(forest, change.parentMenuNodeId, change.toOrderIds)
    }

    case 'remove': {
      if (!findNode(forest, change.menuNode.id)) return 'The page is no longer in the menu.'
      mustSurvive.delete(change.menuNode.id)
      for (const d of descendants(change.menuNode)) mustSurvive.delete(d.id)
      return removeNode(forest, change.menuNode.id)
    }

    case 'relabel': {
      if (!findNode(forest, change.menuNode.id)) return 'The page is no longer in the menu.'
      return renameNode(forest, change.menuNode.id, change.siteLabel)
    }
  }
}

// A site subtree copied with the ids the plan promised its moves.
function cloneWithIds(node: SitemapNode, prefix: string): SitemapNode {
  return {
    id: `${prefix}${node.id}`,
    href: node.href,
    defaultLabel: node.defaultLabel,
    label: node.label,
    included: node.included,
    external: node.external,
    children: node.children.map(c => cloneWithIds(c, prefix)),
  }
}

// Resolve the id to insert under. `undefined` means "refuse" — the caller turns
// that into a blocked change. Never returns a value that would append to the
// forest top level while a root is picked.
function resolveInsertParent(
  forest: SitemapNode[],
  parentMenuNodeId: string | null,
  rootId: string | null,
): string | null | undefined {
  if (parentMenuNodeId === null) {
    // Genuinely top-level. With a picked root, "top level" means the top of
    // that root, not a second forest entry that selectSubtree would discard.
    if (rootId) return findNode(forest, rootId) ? rootId : undefined
    return null
  }
  return findNode(forest, parentMenuNodeId) ? parentMenuNodeId : undefined
}

// ── Summary helpers for the UI ──────────────────────────────────────────────

export interface PlanCounts {
  identity: number
  structure: number
  labels: number
  total: number
  staged: number
  blocked: number
}

export function planCounts(plan: MergePlan, decisions: Decisions): PlanCounts {
  const counts: PlanCounts = {
    identity: 0,
    structure: 0,
    labels: 0,
    total: plan.changes.length,
    staged: 0,
    blocked: 0,
  }
  for (const c of plan.changes) {
    counts[c.phase] += 1
    if (c.blockedReason) counts.blocked += 1
    else if (isStaged(c, decisions)) counts.staged += 1
  }
  return counts
}

// Preview the result of the current decisions without touching app state.
// Returns null when applying would violate an invariant — the caller should
// keep showing the previous preview rather than render a corrupt tree.
export function previewPlan(
  forest: SitemapNode[],
  plan: MergePlan,
  decisions: Decisions,
  options: ApplyPlanOptions = {},
): ApplyResult | null {
  try {
    return applyPlan(forest, plan, decisions, options)
  } catch {
    return null
  }
}

// ── Manual pairing support for the UI ───────────────────────────────────────

export interface PairingPool {
  // Menu pages the site index no longer has.
  missing: Array<MergeChange & { kind: 'remove' }>
  // Site pages the menu does not have. Disabled headings are left out: an
  // href-less node has no address to rename to.
  added: Array<MergeChange & { kind: 'add-subtree' }>
  // Every connected pair — found automatically or made by hand — so any of
  // them can be confirmed or undone.
  paired: Array<MergeChange & { kind: 'url-rename' }>
  // Weak guesses, offered but not connected.
  suggested: SuggestedPair[]
}

export function pairingPool(plan: MergePlan): PairingPool {
  const pool: PairingPool = { missing: [], added: [], paired: [], suggested: plan.suggestedPairs }
  for (const c of plan.changes) {
    if (c.kind === 'remove') pool.missing.push(c)
    else if (c.kind === 'add-subtree' && c.siteNode.href.trim() !== '') pool.added.push(c)
    else if (c.kind === 'url-rename') pool.paired.push(c)
  }
  return pool
}

// The key a pair is confirmed or rejected under. Site side by normalized href,
// which survives a re-parse of the same index; node ids do not.
export function pairKey(menuNodeId: string, siteHref: string): string {
  return `${menuNodeId}|${normalizeHrefForMatch(siteHref)}`
}

// A connected pair whose two sides carry the same name: the page only changed
// address. Listed apart from real guesses because there is little to check.
export function isSameNamePair(c: MergeChange & { kind: 'url-rename' }): boolean {
  return !c.manual && c.menuNode.label.trim().toLowerCase() === c.siteLabel.trim().toLowerCase()
}

// True when there is a pair worth a human look: a guess (not just a same-name
// page at a new address), a pair of yours, a suggestion, or pages left on both
// sides. The review opens on Match up only then.
export function needsMatchUp(pool: PairingPool): boolean {
  return (
    pool.paired.some(r => !isSameNamePair(r)) ||
    pool.suggested.length > 0 ||
    (pool.missing.length > 0 && pool.added.length > 0)
  )
}

// True when the review has anything to match up: a pair to check, a
// suggestion to decide, or at least one page on each side.
export function hasPairingWork(pool: PairingPool): boolean {
  return (
    pool.paired.length > 0 ||
    pool.suggested.length > 0 ||
    (pool.missing.length > 0 && pool.added.length > 0)
  )
}

// Candidates for "same page as…", best guess first. Unlike Rule B this ranks
// across every parent — the user is the one deciding.
export function rankPairCandidates<T>(
  node: SitemapNode,
  candidates: readonly T[],
  nodeOf: (candidate: T) => SitemapNode,
  // Which side `node` is on; scoreRename takes (menu, site).
  side: 'menu' | 'site',
): Array<{ candidate: T; match: RenameMatch }> {
  return candidates
    .map(candidate => ({
      candidate,
      match:
        side === 'menu' ? scoreRename(node, nodeOf(candidate)) : scoreRename(nodeOf(candidate), node),
    }))
    .sort((a, b) => b.match.score - a.match.score)
}

export { countNodes }
