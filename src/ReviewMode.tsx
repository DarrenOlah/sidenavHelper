// Full-screen review workspace for merging a fresh site index into a
// customized menu.
//
// It replaces the whole four-column editor rather than sitting beside it,
// because the old side-by-side compare could not express what the merge
// actually does. Reviewing a menu tree and a 342-page site index next to each
// other, with accept buttons scattered over both, made a single editorial event
// ("this heading is a real page now") look like 38 unrelated decisions.
//
// Three panes, left to right:
//   PLAN       every consolidated change, grouped by phase, always visible
//   DETAIL     the focused change on its own, with before/after and options
//   MENU AFTER the staged result, so the outcome is visible before committing
//
// Nothing here mutates the menu. Decisions accumulate in a plain map owned by
// App; the forest is only rewritten when Apply is pressed.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  decisionFor,
  hasPairingWork,
  isStaged,
  pairingPool,
  pairKey,
  isSameNamePair,
  needsMatchUp,
  rankPairCandidates,
  planCounts,
  previewPlan,
  longestIncreasingSubsequence,
  type ChangePhase,
  type Decisions,
  type MergeChange,
  type MergePlan,
  type PairingPool,
  type PlanCounts,
  type RenameMatch,
} from './lib/plan'
import { normalizeHrefForMatch } from './lib/diff'
import { findDuplicateLinks } from './lib/duplicates'
import { selectSubtree, type SitemapNode } from './lib/sitemap'

// ── Presentation vocabulary ─────────────────────────────────────────────────

const PHASES: Array<{ id: ChangePhase; n: number; title: string; blurb: string }> = [
  {
    id: 'identity',
    n: 1,
    title: 'Identity',
    blurb: 'What a page is. Decided first because everything else can depend on it.',
  },
  {
    id: 'structure',
    n: 2,
    title: 'Structure',
    blurb: 'Where pages live.',
  },
  {
    id: 'labels',
    n: 3,
    title: 'Labels',
    blurb: 'Page names. Yours are kept unless you say otherwise.',
  },
]

const KIND_GLYPH: Record<MergeChange['kind'], string> = {
  promote: '⬆',
  demote: '⬇',
  'url-rename': '⇄',
  'add-subtree': '＋',
  move: '→',
  reorder: '⇅',
  remove: '−',
  relabel: '✎',
}

const KIND_TITLE: Record<MergeChange['kind'], string> = {
  promote: 'Group → real page',
  demote: 'Real page → group',
  'url-rename': 'Renamed (new URL)',
  'add-subtree': 'New page',
  move: 'Moved',
  reorder: 'Different order',
  remove: 'Gone from site index',
  relabel: 'Different label',
}

function ConfidenceChip({ level }: { level: 'high' | 'medium' | 'low' }) {
  const map = {
    high: { dots: '●●●', cls: 'text-green-700 bg-green-50 border-green-200', word: 'high' },
    medium: { dots: '●●○', cls: 'text-amber-700 bg-amber-50 border-amber-200', word: 'medium' },
    low: { dots: '●○○', cls: 'text-gray-600 bg-gray-50 border-gray-300', word: 'low' },
  }[level]
  return (
    <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border font-mono ${map.cls}`}>
      {map.dots} {map.word}
    </span>
  )
}

// ── Staged-result markers ───────────────────────────────────────────────────

type Marker = 'added' | 'changed' | 'moved' | null

function collectById(roots: SitemapNode[], out = new Map<string, SitemapNode>()): Map<string, SitemapNode> {
  for (const n of roots) {
    out.set(n.id, n)
    collectById(n.children, out)
  }
  return out
}

// parent id (null at top level) → its children's ids, in order.
function collectSiblings(
  roots: SitemapNode[],
  parentId: string | null = null,
  out = new Map<string | null, string[]>(),
): Map<string | null, string[]> {
  out.set(parentId, roots.map(n => n.id))
  for (const n of roots) collectSiblings(n.children, n.id, out)
  return out
}

// Which of `ids` had to change position to get from the before-order to here.
// A reorder alters nothing about a node itself, so position is the only
// evidence — but a plain index comparison would also flag every sibling pushed
// down by an insert, and every sibling of a single mover. Restricting to ids
// present on both sides absorbs the first, and taking the complement of the
// longest increasing subsequence absorbs the second, so the marks in the
// preview match the movers the plan named.
function movedAmongSiblings(beforeIds: string[], afterIds: string[]): string[] {
  const was = new Map(beforeIds.map((id, i) => [id, i]))
  const common = afterIds.filter(id => was.has(id))
  if (common.length < 2) return []
  const staying = new Set(longestIncreasingSubsequence(common.map(id => was.get(id)!)))
  return common.filter((_, i) => !staying.has(i))
}

// Compare the staged forest against the current one so the preview can mark
// what the accepted decisions would actually do.
function diffMarkers(before: SitemapNode[], after: SitemapNode[]): Map<string, Marker> {
  const prev = collectById(before)
  const markers = new Map<string, Marker>()
  function walk(nodes: SitemapNode[]): void {
    for (const n of nodes) {
      const old = prev.get(n.id)
      if (!old) markers.set(n.id, 'added')
      else if (old.href !== n.href || old.label !== n.label) markers.set(n.id, 'changed')
      walk(n.children)
    }
  }
  walk(after)

  // Positional marks last, and never over a stronger one: a page that was
  // renamed AND shifted is more usefully shown as renamed.
  const beforeSiblings = collectSiblings(before)
  for (const [parentId, afterIds] of collectSiblings(after)) {
    for (const id of movedAmongSiblings(beforeSiblings.get(parentId) ?? [], afterIds)) {
      if (!markers.has(id)) markers.set(id, 'moved')
    }
  }
  return markers
}

// Nodes the focused change is about, so the result tree can highlight them.
// Additions have no menu id until they are applied, so they are found by href.
function focusTargets(change: MergeChange | undefined): { ids: Set<string>; hrefs: Set<string> } {
  const ids = new Set<string>()
  const hrefs = new Set<string>()
  if (!change) return { ids, hrefs }
  if ('menuNode' in change) ids.add(change.menuNode.id)
  if (change.kind === 'add-subtree') hrefs.add(lastPath(change.siteNode.href))
  if (change.kind === 'url-rename') hrefs.add(lastPath(change.newHref))
  // Only the movers, not every participant — the rest are staying put.
  if (change.kind === 'reorder') for (const id of change.movedIds) ids.add(id)
  return { ids, hrefs }
}

function lastPath(href: string): string {
  try {
    return new URL(href, 'https://x.invalid').pathname.toLowerCase().replace(/\/$/, '')
  } catch {
    return href.toLowerCase().replace(/\/$/, '')
  }
}

// ── Panes ───────────────────────────────────────────────────────────────────

function PlanPane({
  plan,
  decisions,
  cursor,
  onFocus,
  pool,
  matchUpActive,
  onOpenMatchUp,
}: {
  plan: MergePlan
  decisions: Decisions
  // -1 while the match-up step is open, so no change row reads as focused.
  cursor: number
  onFocus: (index: number) => void
  pool: PairingPool
  matchUpActive: boolean
  onOpenMatchUp: () => void
}) {
  const activeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  return (
    <div className="space-y-3">
      {hasPairingWork(pool) && (
        <div>
          <div className="flex items-baseline gap-2 mb-1">
            <span className="text-[11px] font-semibold text-gray-700">0 MATCH UP</span>
          </div>
          <p className="text-[10px] text-gray-400 mb-1.5 leading-snug">
            Which pages are the same page under a new address or name.
          </p>
          <button
            type="button"
            onClick={onOpenMatchUp}
            aria-current={matchUpActive ? 'step' : undefined}
            className={`w-full text-left flex items-start gap-1.5 px-1.5 py-1 rounded text-[11px] border ${
              matchUpActive
                ? 'bg-blue-50 border-blue-300 text-blue-900'
                : 'border-transparent text-gray-600 hover:bg-gray-50'
            }`}
          >
            <span className="shrink-0 text-gray-400">⇄</span>
            <span className="min-w-0 flex-1">
              {pool.paired.length} paired
              {pool.suggested.length > 0 && (
                <span className="text-amber-700"> · {pool.suggested.length} suggested</span>
              )}
              {pool.missing.length > 0 && pool.added.length > 0 && (
                <span className="text-gray-400">
                  {' '}· {pool.missing.length} missing · {pool.added.length} new
                </span>
              )}
            </span>
          </button>
        </div>
      )}
      {PHASES.map(phase => {
        const rows = plan.changes
          .map((c, index) => ({ c, index }))
          .filter(({ c }) => c.phase === phase.id)
        if (rows.length === 0) return null
        return (
          <div key={phase.id}>
            <div className="flex items-baseline gap-2 mb-1">
              <span className="text-[11px] font-semibold text-gray-700">
                {phase.n} {phase.title.toUpperCase()}
              </span>
              <span className="text-[11px] text-gray-400">{rows.length}</span>
            </div>
            <p className="text-[10px] text-gray-400 mb-1.5 leading-snug">{phase.blurb}</p>
            <ul className="space-y-0.5">
              {rows.map(({ c, index }) => {
                const staged = isStaged(c, decisions)
                const focused = index === cursor
                const mark = c.blockedReason ? '⚠' : staged ? '✓' : '○'
                const markCls = c.blockedReason
                  ? 'text-amber-600'
                  : staged
                    ? 'text-green-600'
                    : 'text-gray-300'
                return (
                  <li key={c.id}>
                    <button
                      ref={focused ? activeRef : undefined}
                      type="button"
                      onClick={() => onFocus(index)}
                      aria-current={focused ? 'step' : undefined}
                      className={`w-full text-left flex items-start gap-1.5 px-1.5 py-1 rounded text-[11px] border ${
                        focused
                          ? 'bg-blue-50 border-blue-300 text-blue-900'
                          : 'border-transparent text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      <span className={`shrink-0 ${markCls}`}>{mark}</span>
                      <span className="shrink-0 text-gray-400">{KIND_GLYPH[c.kind]}</span>
                      <span className="min-w-0 flex-1 truncate" title={c.title}>
                        {c.title}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
    </div>
  )
}

// How many siblings to show either side of the focused page.
const CONTEXT_RADIUS = 3

// Where a page sits in the site index: its parent plus the handful of siblings
// around it. Windowed rather than complete — a real site index section can hold
// forty pages, and pasting all of them into the detail pane buries the change
// the user is supposed to be looking at.
function SiteContext({
  siteNode,
  siteParents,
}: {
  siteNode: SitemapNode
  siteParents: Map<string, SitemapNode | null>
}) {
  const parent = siteParents.get(siteNode.id) ?? null
  const all = parent ? parent.children : [siteNode]
  const at = all.findIndex(s => s.id === siteNode.id)
  const centre = at === -1 ? 0 : at
  const start = Math.max(0, centre - CONTEXT_RADIUS)
  const end = Math.min(all.length, centre + CONTEXT_RADIUS + 1)
  const window = all.slice(start, end)

  return (
    <div className="mt-3 rounded border border-gray-200 bg-gray-50/60 p-2">
      <div className="text-[10px] uppercase tracking-wide text-gray-400 mb-1">
        In the site index
      </div>
      <div className="text-[11px] text-gray-600">{parent ? parent.label : 'Top level'}</div>
      <ul className="mt-1 ml-3 space-y-0.5">
        {start > 0 && <li className="text-[11px] text-gray-400">… {start} more above</li>}
        {window.map(s => (
          <li
            key={s.id}
            className={`text-[11px] truncate ${
              s.id === siteNode.id ? 'text-blue-800 font-medium' : 'text-gray-500'
            }`}
          >
            {s.id === siteNode.id ? '▸ ' : '  '}
            {s.label}
          </li>
        ))}
        {end < all.length && (
          <li className="text-[11px] text-gray-400">… {all.length - end} more below</li>
        )}
      </ul>
    </div>
  )
}

// The resulting sequence for a reorder, windowed around the items that move.
// Showing the whole list would be the wrong emphasis: the point of the LIS in
// buildMergePlan is that one displaced page reads as one page moving, and a
// pane listing all forty siblings undoes that. Everything within
// CONTEXT_RADIUS of a mover is kept so each one is shown with the neighbours it
// lands between; the rest collapses to a count.
function ReorderContext({
  labels,
  movedAt,
  wasAfter,
}: {
  labels: string[]
  // Indices into `labels` that had to move to reach this order.
  movedAt: Set<number>
  // Mover index → the label it used to follow, or null when it was first.
  wasAfter: Map<number, string | null>
}) {
  const keep = new Set<number>()
  for (const at of movedAt) {
    for (let i = at - CONTEXT_RADIUS; i <= at + CONTEXT_RADIUS; i++) {
      if (i >= 0 && i < labels.length) keep.add(i)
    }
  }

  const rows: Array<{ at: number } | { gap: number }> = []
  let gap = 0
  labels.forEach((_, i) => {
    if (keep.has(i)) {
      if (gap > 0) rows.push({ gap })
      gap = 0
      rows.push({ at: i })
    } else {
      gap++
    }
  })
  if (gap > 0) rows.push({ gap })

  return (
    <div className="mt-3 rounded border border-gray-200 bg-gray-50/60 p-2">
      <div className="text-[10px] uppercase tracking-wide text-gray-400 mb-1">
        The order this would produce
      </div>
      <ul className="ml-1 space-y-0.5">
        {rows.map((row, i) =>
          'gap' in row ? (
            <li key={`gap-${i}`} className="text-[11px] text-gray-400">
              … {row.gap} unchanged
            </li>
          ) : (
            <li key={labels[row.at] + row.at}>
              <div
                className={`text-[11px] truncate ${
                  movedAt.has(row.at) ? 'text-blue-800 font-medium' : 'text-gray-500'
                }`}
              >
                {movedAt.has(row.at) ? '▸ ' : '  '}
                {labels[row.at]}
                {movedAt.has(row.at) && (
                  <span className="ml-1.5 font-normal text-blue-600">← moves here</span>
                )}
              </div>
              {movedAt.has(row.at) && (
                <div className="ml-3 text-[10px] text-gray-400">
                  {wasAfter.get(row.at) === null
                    ? 'was: first'
                    : `was: after “${wasAfter.get(row.at)}”`}
                </div>
              )}
            </li>
          ),
        )}
      </ul>
    </div>
  )
}

// ── Manual pairing ──────────────────────────────────────────────────────────

function pathOf(href: string): string {
  try {
    return new URL(href, 'https://x.invalid').pathname
  } catch {
    return href
  }
}

function MatchChip({ match }: { match: RenameMatch }) {
  if (match.confidence === null) return null
  const likely = match.confidence !== 'low'
  return (
    <span
      title={match.reason}
      className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border ${
        likely
          ? 'text-green-700 bg-green-50 border-green-200'
          : 'text-gray-600 bg-gray-50 border-gray-300'
      }`}
    >
      {likely ? 'likely' : 'possible'}
    </span>
  )
}

function PageLine({ label, href }: { label: string; href: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block text-xs text-gray-800 truncate" title={label}>
        {label}
      </span>
      <code className="block text-[10px] font-mono text-gray-500 truncate" title={href}>
        {pathOf(href)}
      </code>
    </span>
  )
}

type CardTone = 'auto' | 'confirmed' | 'manual' | 'suggested'

const CARD_TONE: Record<CardTone, string> = {
  auto: 'border-gray-200 bg-white',
  confirmed: 'border-green-200 bg-green-50/40',
  manual: 'border-blue-200 bg-blue-50/40',
  suggested: 'border-dashed border-gray-300 bg-white',
}

const BTN = 'shrink-0 text-[11px] px-2 py-0.5 rounded border'
const BTN_PLAIN = `${BTN} border-gray-300 bg-white text-gray-600 hover:bg-gray-50`
const BTN_BLUE = `${BTN} border-blue-300 bg-white text-blue-700 hover:bg-blue-50`
const BTN_GREEN = `${BTN} border-green-300 bg-white text-green-700 hover:bg-green-50`

// One pair, your page on the left and the site index's on the right. The same
// card serves every state a pair can be in, so confirming or unpairing changes
// its colour, not its place on the screen.
function PairCard({
  menu,
  site,
  tone,
  status,
  reason,
  children,
}: {
  menu: { label: string; href: string }
  site: { label: string; href: string }
  tone: CardTone
  status: ReactNode
  reason: string
  children: ReactNode
}) {
  return (
    <li className={`rounded border ${CARD_TONE[tone]}`} data-pair-tone={tone}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-2 px-2 pt-1.5">
        <PageLine label={menu.label} href={menu.href} />
        <span className={`text-xs pt-0.5 ${tone === 'suggested' ? 'text-gray-300' : 'text-gray-500'}`}>
          {tone === 'suggested' ? '?' : '⇄'}
        </span>
        <PageLine label={site.label} href={site.href} />
      </div>
      <div className="flex items-center gap-2 px-2 pb-1.5 pt-1">
        {status}
        <span className="min-w-0 flex-1 text-[10px] text-gray-500 truncate" title={reason}>
          {reason}
        </span>
        {children}
      </div>
    </li>
  )
}

function SectionHead({ tone, title, count, action }: {
  tone: string
  title: string
  count: number
  action?: ReactNode
}) {
  return (
    <div className="flex items-center gap-2 mb-1">
      <span className={`text-[10px] uppercase tracking-wide ${tone}`}>
        {title} · {count}
      </span>
      <span className="flex-1" />
      {action}
    </div>
  )
}

// The first step of a merge: every pair the tool connected, every guess it
// wasn't sure enough to connect, and the pages left over on each side. A
// renamed page reviewed as a removal plus an addition loses your label, its
// sub-pages and its position, so this is worth a look before anything else —
// but it is never required, and "Continue" leaves it as it is.
function MatchUpPane({
  pool,
  confirmed,
  onPair,
  onUnpair,
  onConfirm,
  onContinue,
}: {
  pool: PairingPool
  confirmed: ReadonlySet<string>
  onPair: (menuNodeId: string, siteHref: string) => void
  onUnpair: (menuNodeId: string, siteHref: string) => void
  onConfirm: (keys: string[], on: boolean) => void
  onContinue: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected =
    pool.missing.find(m => m.menuNode.id === selectedId) ?? pool.missing[0] ?? null
  const ranked = selected
    ? rankPairCandidates(selected.menuNode, pool.added, a => a.siteNode, 'menu')
    : []
  const canPair = pool.missing.length > 0 && pool.added.length > 0

  const keyOf = (r: MergeChange & { kind: 'url-rename' }) => pairKey(r.menuNode.id, r.newHref)
  const guesses = pool.paired.filter(r => !r.manual && !isSameNamePair(r))
  const byYou = pool.paired.filter(r => r.manual)
  const sameName = pool.paired.filter(isSameNamePair)
  const unconfirmed = guesses.filter(r => !confirmed.has(keyOf(r)))

  const pairCard = (r: MergeChange & { kind: 'url-rename' }) => {
    const key = keyOf(r)
    const isConfirmed = confirmed.has(key)
    const tone: CardTone = r.manual ? 'manual' : isConfirmed ? 'confirmed' : 'auto'
    return (
      <PairCard
        key={r.id}
        menu={{ label: r.menuNode.label, href: r.menuNode.href }}
        site={{ label: r.siteLabel, href: r.newHref }}
        tone={tone}
        status={
          r.manual ? (
            <span className="shrink-0 text-[10px] text-blue-700">Paired by you</span>
          ) : isConfirmed ? (
            <span className="shrink-0 text-[10px] text-green-700">✓ Confirmed</span>
          ) : (
            <MatchChip match={{ score: 1, confidence: r.confidence, reason: r.matchReason }} />
          )
        }
        reason={r.manual ? '' : r.matchReason}
      >
        {!r.manual && !isConfirmed && (
          <button type="button" className={BTN_GREEN} onClick={() => onConfirm([key], true)}>
            Confirm
          </button>
        )}
        <button
          type="button"
          className={BTN_PLAIN}
          onClick={() => onUnpair(r.menuNode.id, normalizeHrefForMatch(r.newHref))}
          title="Not the same page: review them as a removal and an addition instead"
        >
          Unpair
        </button>
      </PairCard>
    )
  }

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-700">
          <span className="text-base leading-none">⇄</span>
          MATCH UP PAGES
        </span>
        <span className="text-[11px] text-gray-400">
          {pool.paired.length} paired
          {pool.suggested.length > 0 && ` · ${pool.suggested.length} suggested`}
        </span>
      </div>

      <div className="flex-1 min-h-0 overflow-auto pr-1">
        <h3 className="text-sm font-semibold text-gray-900">Are these the same pages?</h3>
        <p className="mt-1.5 text-xs text-gray-600 leading-relaxed">
          Pages your menu has (left) that the site index lists under a new address or name
          (right). A paired entry keeps your label, sub-pages and position and takes the new
          address. Unpair anything that isn’t really the same page — the two are then reviewed
          as a removal and an addition.
        </p>

        {guesses.length > 0 && (
          <div className="mt-3">
            <SectionHead
              tone="text-gray-700"
              title="Paired automatically"
              count={guesses.length}
              action={
                unconfirmed.length > 1 && (
                  <button
                    type="button"
                    className={BTN_GREEN}
                    onClick={() => onConfirm(unconfirmed.map(keyOf), true)}
                  >
                    Confirm all {unconfirmed.length}
                  </button>
                )
              }
            />
            <ul className="space-y-1">{guesses.map(pairCard)}</ul>
          </div>
        )}

        {byYou.length > 0 && (
          <div className="mt-3">
            <SectionHead tone="text-blue-700" title="Paired by you" count={byYou.length} />
            <ul className="space-y-1">{byYou.map(pairCard)}</ul>
          </div>
        )}

        {pool.suggested.length > 0 && (
          <div className="mt-3">
            <SectionHead tone="text-gray-500" title="Suggested — not paired yet" count={pool.suggested.length} />
            <ul className="space-y-1">
              {pool.suggested.map(sp => (
                <PairCard
                  key={sp.removeId}
                  menu={{ label: sp.menuNode.label, href: sp.menuNode.href }}
                  site={{ label: sp.siteNode.label, href: sp.siteNode.href }}
                  tone="suggested"
                  status={<MatchChip match={sp.match} />}
                  reason={sp.match.reason}
                >
                  <button
                    type="button"
                    className={BTN_BLUE}
                    onClick={() => onPair(sp.menuNode.id, normalizeHrefForMatch(sp.siteNode.href))}
                  >
                    Pair
                  </button>
                  <button
                    type="button"
                    className={BTN_PLAIN}
                    onClick={() => onUnpair(sp.menuNode.id, normalizeHrefForMatch(sp.siteNode.href))}
                  >
                    Not the same
                  </button>
                </PairCard>
              ))}
            </ul>
          </div>
        )}

        {sameName.length > 0 && (
          <details className="mt-3 group" open={guesses.length + byYou.length + pool.suggested.length === 0}>
            <summary className="cursor-pointer text-[10px] uppercase tracking-wide text-gray-500 select-none">
              Same name, new address · {sameName.length}
            </summary>
            <ul className="mt-1 space-y-1">{sameName.map(pairCard)}</ul>
          </details>
        )}

        {canPair && (
          <div className="mt-4">
            <div className="text-[10px] uppercase tracking-wide text-gray-700 mb-1">
              Not paired — pick a missing page, then its new version
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="min-w-0">
                <div className="text-[10px] uppercase tracking-wide text-red-700 mb-1">
                  Missing from site index · {pool.missing.length}
                </div>
                <ul className="space-y-1">
                  {pool.missing.map(m => {
                    const active = selected?.menuNode.id === m.menuNode.id
                    return (
                      <li key={m.id}>
                        <button
                          type="button"
                          onClick={() => setSelectedId(m.menuNode.id)}
                          aria-pressed={active}
                          className={`w-full text-left flex items-start gap-2 rounded border px-2 py-1 ${
                            active
                              ? 'border-blue-300 bg-blue-50/60'
                              : 'border-gray-200 hover:bg-gray-50'
                          }`}
                        >
                          <span className={`shrink-0 text-xs ${active ? 'text-blue-600' : 'text-gray-300'}`}>
                            {active ? '▸' : '•'}
                          </span>
                          <PageLine label={m.menuNode.label} href={m.menuNode.href} />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
              <div className="min-w-0">
                <div className="text-[10px] uppercase tracking-wide text-green-700 mb-1 truncate">
                  New in site index · best match first
                </div>
                <ul className="space-y-1">
                  {ranked.map(({ candidate: a, match }) => (
                    <li
                      key={a.id}
                      className="flex items-start gap-2 rounded border border-gray-200 px-2 py-1"
                    >
                      <PageLine label={a.siteNode.label} href={a.siteNode.href} />
                      <MatchChip match={match} />
                      <button
                        type="button"
                        onClick={() =>
                          selected && onPair(selected.menuNode.id, normalizeHrefForMatch(a.siteNode.href))
                        }
                        className={BTN_BLUE}
                        title={selected ? `Pair with “${selected.menuNode.label}”` : undefined}
                      >
                        Pair
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="mt-3 pt-2 border-t border-gray-100 flex items-center gap-2">
        <span className="text-[11px] text-gray-400">
          {unconfirmed.length > 0
            ? `${unconfirmed.length} automatic ${unconfirmed.length === 1 ? 'pair' : 'pairs'} not yet confirmed — they apply either way.`
            : ''}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onContinue}
          className="px-2.5 py-1 text-[11px] rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >
          Continue to changes ▶
        </button>
      </div>
    </div>
  )
}

// "Same page as…" on a single removal or addition: the few likeliest
// counterparts, with a way out to the full side-by-side list.
function PairSuggestions({
  heading,
  rows,
  poolSize,
  onOpenMatchUp,
}: {
  heading: string
  rows: Array<{ key: string; label: string; href: string; match: RenameMatch; pair: () => void }>
  poolSize: number
  onOpenMatchUp: () => void
}) {
  const likely = rows.filter(r => r.match.confidence !== null).slice(0, 3)
  return (
    <div className="mt-3 rounded border border-blue-200 bg-blue-50/30 p-2">
      <div className="text-[10px] uppercase tracking-wide text-blue-700 mb-1">{heading}</div>
      {likely.length > 0 ? (
        <ul className="space-y-1">
          {likely.map(r => (
            <li key={r.key} className="flex items-start gap-2 rounded border border-gray-200 bg-white px-2 py-1">
              <PageLine label={r.label} href={r.href} />
              <MatchChip match={r.match} />
              <button
                type="button"
                onClick={r.pair}
                className="shrink-0 text-[11px] px-2 py-0.5 rounded border border-blue-300 text-blue-700 hover:bg-blue-50"
              >
                Same page
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[11px] text-gray-500">No obvious match among the {poolSize} candidates.</p>
      )}
      <button
        type="button"
        onClick={onOpenMatchUp}
        className="mt-1.5 text-[11px] text-blue-700 hover:underline"
      >
        Compare all {poolSize} in Match up ▸
      </button>
    </div>
  )
}

// Terminal step, reached by advancing past the last change. Without it the
// final Accept has nowhere to go and appears to do nothing.
function CompletionPane({
  counts,
  total,
  canApply,
  onPrev,
  onApply,
}: {
  counts: PlanCounts
  total: number
  canApply: boolean
  onPrev: () => void
  onApply: () => void
}) {
  const keeping = total - counts.staged - counts.blocked
  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="text-[11px] font-semibold text-gray-700">✓ ALL CHANGES REVIEWED</span>
        <span className="text-[11px] text-gray-400">{total} of {total}</span>
      </div>
      <div className="flex-1 min-h-0 overflow-auto flex flex-col items-center justify-center text-center px-4">
        <p className="text-sm font-semibold text-gray-900">
          You’ve been through all {total} change{total === 1 ? '' : 's'}.
        </p>
        <ul className="mt-3 space-y-1 text-xs text-gray-600">
          <li>
            <span className="text-green-700 font-medium">{counts.staged}</span> staged to apply
          </li>
          {keeping > 0 && (
            <li>
              <span className="font-medium">{keeping}</span> left as-is
            </li>
          )}
          {counts.blocked > 0 && (
            <li className="text-amber-700">
              <span className="font-medium">{counts.blocked}</span> can’t be applied
            </li>
          )}
        </ul>
        <p className="mt-3 text-[11px] text-gray-500 max-w-xs">
          Nothing has changed yet. Applying rewrites the menu in one step, and you can undo it
          afterwards.
        </p>
        <button
          type="button"
          onClick={onApply}
          disabled={!canApply}
          className="mt-4 px-4 py-1.5 text-xs rounded border border-green-500 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40 disabled:hover:bg-green-600"
        >
          Apply {counts.staged} change{counts.staged === 1 ? '' : 's'}
        </button>
        {counts.staged === 0 && (
          <p className="mt-2 text-[11px] text-gray-400">
            Nothing is staged — go back and accept a change, or cancel the review.
          </p>
        )}
      </div>
      <div className="mt-3 pt-2 border-t border-gray-100 flex items-center">
        <button
          type="button"
          onClick={onPrev}
          className="px-2 py-1 text-[11px] rounded border border-gray-200 text-gray-600 hover:bg-gray-50"
        >
          ◀ Back to last change
        </button>
      </div>
    </div>
  )
}

function DetailPane({
  change,
  index,
  total,
  decisions,
  siteParents,
  onChoose,
  onPrev,
  onNext,
  onSkip,
  pool,
  onPair,
  onUnpair,
  onOpenMatchUp,
}: {
  change: MergeChange | undefined
  index: number
  total: number
  decisions: Decisions
  siteParents: Map<string, SitemapNode | null>
  onChoose: (optionId: string) => void
  onPrev: () => void
  onNext: () => void
  onSkip: () => void
  pool: PairingPool
  onPair: (menuNodeId: string, siteHref: string) => void
  onUnpair: (menuNodeId: string, siteHref: string) => void
  onOpenMatchUp: () => void
}) {
  if (!change) {
    return (
      <div className="h-full flex items-center justify-center text-center p-6">
        <p className="text-sm text-gray-500">
          No differences to review — your menu already matches the site index.
        </p>
      </div>
    )
  }
  const chosen = decisionFor(change, decisions)
  const blocked = !!change.blockedReason
  const chosenOption = change.options.find(o => o.id === chosen)
  const chosenIsSkip = !!chosenOption?.isSkip

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-700">
          <span className="text-base leading-none">{KIND_GLYPH[change.kind]}</span>
          {KIND_TITLE[change.kind].toUpperCase()}
        </span>
        <span className="text-[11px] text-gray-400">
          {index + 1} of {total}
        </span>
      </div>

      <div className="flex-1 min-h-0 overflow-auto pr-1">
        <h3 className="text-sm font-semibold text-gray-900 break-words">{change.title}</h3>
        <p className="mt-1.5 text-xs text-gray-600 leading-relaxed">{change.detail}</p>

        {change.kind === 'url-rename' && (
          <>
            {/* A pair you made by hand is not a guess; a confidence rating on it
                would read as the tool second-guessing you. */}
            {!change.manual && (
              <div className="mt-2">
                <ConfidenceChip level={change.confidence} />
              </div>
            )}
            <BeforeAfter
              beforeLabel={change.menuNode.label}
              beforeHref={change.menuNode.href}
              afterLabel={change.siteLabel}
              afterHref={change.newHref}
            />
          </>
        )}
        {change.kind === 'promote' && (
          <BeforeAfter
            beforeLabel={change.menuNode.label}
            beforeHref=""
            afterLabel={change.menuNode.label}
            afterHref={change.newHref}
          />
        )}
        {change.kind === 'relabel' && (
          <BeforeAfter
            beforeLabel={change.menuNode.label}
            beforeHref={change.menuNode.href}
            afterLabel={change.siteLabel}
            afterHref={change.menuNode.href}
          />
        )}
        {change.kind === 'add-subtree' && change.descendantCount > 0 && (
          <div className="mt-3 rounded border border-green-200 bg-green-50/50 p-2">
            <div className="text-[10px] uppercase tracking-wide text-green-700 mb-1">
              Comes with {change.descendantCount} sub-page
              {change.descendantCount === 1 ? '' : 's'}
            </div>
            <SubtreeOutline node={change.siteNode} />
          </div>
        )}
        {change.kind === 'reorder' && (
          <ReorderContext
            labels={change.toOrderLabels}
            movedAt={new Set(change.movedIds.map(id => change.toOrderIds.indexOf(id)))}
            wasAfter={
              new Map(
                change.movedIds.map(id => {
                  const at = change.toOrderIds.indexOf(id)
                  return [at, change.wasAfterLabels[id] ?? null] as const
                }),
              )
            }
          />
        )}
        {change.absorbedCount > 2 && change.kind === 'promote' && (
          <p className="mt-2 text-[11px] text-gray-500">
            {change.absorbedCount - 1} “moved” entries hidden — they only existed because the
            heading had no address of its own.
          </p>
        )}

        {'siteNode' in change && <SiteContext siteNode={change.siteNode} siteParents={siteParents} />}

        {change.kind === 'url-rename' && (
          <div
            className={`mt-3 flex items-center gap-2 rounded border p-2 text-[11px] ${
              change.manual
                ? 'border-blue-200 bg-blue-50/40 text-blue-900'
                : 'border-gray-200 bg-gray-50 text-gray-700'
            }`}
          >
            <span className="flex-1">
              {change.manual ? 'You paired these by hand.' : 'Paired automatically. Not the same page?'}
            </span>
            {!change.manual && (
              <button
                type="button"
                onClick={onOpenMatchUp}
                className="shrink-0 text-blue-700 hover:underline"
              >
                Match up ▸
              </button>
            )}
            <button
              type="button"
              onClick={() => onUnpair(change.menuNode.id, normalizeHrefForMatch(change.newHref))}
              className="shrink-0 px-2 py-0.5 rounded border border-gray-300 bg-white text-gray-600 hover:bg-gray-50"
            >
              Unpair
            </button>
          </div>
        )}
        {change.kind === 'remove' && pool.added.length > 0 && (
          <PairSuggestions
            heading="Or is it one of the new pages, renamed?"
            poolSize={pool.added.length}
            onOpenMatchUp={onOpenMatchUp}
            rows={rankPairCandidates(change.menuNode, pool.added, a => a.siteNode, 'menu').map(
              ({ candidate: a, match }) => ({
                key: a.id,
                label: a.siteNode.label,
                href: a.siteNode.href,
                match,
                pair: () => onPair(change.menuNode.id, normalizeHrefForMatch(a.siteNode.href)),
              }),
            )}
          />
        )}
        {change.kind === 'add-subtree' &&
          change.siteNode.href.trim() !== '' &&
          pool.missing.length > 0 && (
            <PairSuggestions
              heading="Or is it one of your missing pages, renamed?"
              poolSize={pool.missing.length}
              onOpenMatchUp={onOpenMatchUp}
              rows={rankPairCandidates(change.siteNode, pool.missing, m => m.menuNode, 'site').map(
                ({ candidate: m, match }) => ({
                  key: m.id,
                  label: m.menuNode.label,
                  href: m.menuNode.href,
                  match,
                  pair: () => onPair(m.menuNode.id, normalizeHrefForMatch(change.siteNode.href)),
                }),
              )}
            />
          )}

        {blocked && (
          <div className="mt-3 rounded border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-800">
            <strong className="font-semibold">Can’t apply this one.</strong> {change.blockedReason}
          </div>
        )}

        {!blocked && (
          <fieldset className="mt-4">
            <legend className="text-[10px] uppercase tracking-wide text-gray-400 mb-1">
              What should happen
            </legend>
            <div className="space-y-1">
              {change.options.map(o => (
                <label
                  key={o.id}
                  className={`flex items-start gap-2 rounded border px-2 py-1.5 cursor-pointer ${
                    chosen === o.id
                      ? 'border-blue-300 bg-blue-50/60'
                      : 'border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <input
                    type="radio"
                    name={`opt-${change.id}`}
                    checked={chosen === o.id}
                    onChange={() => onChoose(o.id)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs text-gray-800">{o.label}</span>
                    {o.description && (
                      <span className="block text-[11px] text-gray-500">{o.description}</span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
      </div>

      {/* The radio group is the only thing that sets a decision. These buttons
          confirm what it already says and move on — a green "Accept" that
          silently overrode a deliberate keep-my-label default would be the same
          trap as a bulk "accept all renames". The label tells you which it is. */}
      <div className="mt-3 pt-2 border-t border-gray-100 flex items-center gap-2">
        <button
          type="button"
          onClick={onPrev}
          disabled={index === 0}
          className="px-2 py-1 text-[11px] rounded border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40"
        >
          ◀ Prev
        </button>
        <div className="flex-1" />
        {!blocked && !chosenIsSkip && (
          <button
            type="button"
            onClick={onSkip}
            className="px-2.5 py-1 text-[11px] rounded border border-gray-300 text-gray-600 hover:bg-gray-50"
          >
            Skip
          </button>
        )}
        <button
          type="button"
          onClick={onNext}
          className={`px-2.5 py-1 text-[11px] rounded border ${
            blocked || chosenIsSkip
              ? 'border-gray-300 text-gray-700 hover:bg-gray-50'
              : 'border-green-300 bg-green-50 text-green-800 hover:bg-green-100'
          }`}
        >
          {blocked ? 'Next ▶' : chosenIsSkip ? 'Keep as-is ▶' : 'Accept ▶'}
        </button>
      </div>
    </div>
  )
}

function BeforeAfter({
  beforeLabel,
  beforeHref,
  afterLabel,
  afterHref,
}: {
  beforeLabel: string
  beforeHref: string
  afterLabel: string
  afterHref: string
}) {
  return (
    <div className="mt-3 space-y-1">
      <div className="rounded border border-red-200 bg-red-50/50 px-2 py-1">
        <div className="text-[10px] uppercase tracking-wide text-red-700">Now</div>
        <div className="text-xs text-gray-800 break-words">{beforeLabel || '(no label)'}</div>
        <code className="block text-[10px] font-mono text-gray-500 break-all">
          {beforeHref || '(no link — heading only)'}
        </code>
      </div>
      <div className="rounded border border-green-200 bg-green-50/50 px-2 py-1">
        <div className="text-[10px] uppercase tracking-wide text-green-700">Site index</div>
        <div className="text-xs text-gray-800 break-words">{afterLabel || '(no label)'}</div>
        <code className="block text-[10px] font-mono text-gray-500 break-all">
          {afterHref || '(no link)'}
        </code>
      </div>
    </div>
  )
}

function SubtreeOutline({ node, depth = 0 }: { node: SitemapNode; depth?: number }) {
  if (depth > 2) return null
  return (
    <ul className={depth === 0 ? '' : 'ml-3'}>
      {node.children.map(c => (
        <li key={c.id}>
          <span className="text-[11px] text-gray-600 truncate block">{c.label}</span>
          {c.children.length > 0 && <SubtreeOutline node={c} depth={depth + 1} />}
        </li>
      ))}
    </ul>
  )
}

function ResultTree({
  nodes,
  markers,
  focus,
  depth = 0,
}: {
  nodes: SitemapNode[]
  markers: Map<string, Marker>
  focus: { ids: Set<string>; hrefs: Set<string> }
  depth?: number
}) {
  return (
    <ul className={depth === 0 ? 'space-y-0.5' : 'ml-3 space-y-0.5'}>
      {nodes.map(n => {
        const marker = markers.get(n.id) ?? null
        const isFocused = focus.ids.has(n.id) || focus.hrefs.has(lastPath(n.href))
        const glyph =
          marker === 'added' ? '+' : marker === 'changed' ? '~' : marker === 'moved' ? '⇅' : ' '
        const cls = !n.included
          ? 'text-gray-300 line-through'
          : marker === 'added'
            ? 'text-green-800'
            : marker === 'changed'
              ? 'text-amber-800'
              : marker === 'moved'
                ? 'text-blue-800'
                : n.href.trim() === ''
                  ? 'text-gray-400 italic'
                  : 'text-gray-600'
        return (
          <li key={n.id}>
            <div
              data-focused={isFocused ? 'true' : undefined}
              className={`flex items-start gap-1 text-[11px] rounded px-1 ${
                isFocused ? 'bg-blue-100 ring-1 ring-blue-300' : ''
              }`}
            >
              <span
                className={`shrink-0 w-2 font-mono ${
                  marker === 'added'
                    ? 'text-green-600'
                    : marker === 'changed'
                      ? 'text-amber-600'
                      : marker === 'moved'
                        ? 'text-blue-600'
                        : 'text-transparent'
                }`}
              >
                {glyph}
              </span>
              <span className={`min-w-0 truncate ${cls}`} title={n.href || n.label}>
                {n.label || '(no label)'}
              </span>
            </div>
            {n.children.length > 0 && (
              <ResultTree nodes={n.children} markers={markers} focus={focus} depth={depth + 1} />
            )}
          </li>
        )
      })}
    </ul>
  )
}

// ── ReviewMode ──────────────────────────────────────────────────────────────

export interface ReviewModeProps {
  menuForest: SitemapNode[]
  siteForest: SitemapNode[]
  rootId: string | null
  menuSiteUrl: string
  plan: MergePlan
  decisions: Decisions
  onSetDecision: (changeId: string, optionId: string) => void
  // Manual pairing. The pairs themselves live in App because they are an input
  // to buildMergePlan; this component only asks for them to change.
  onPair: (menuNodeId: string, siteHref: string) => void
  // Undo a pair, automatic or by hand: "these are not the same page".
  onUnpair: (menuNodeId: string, siteHref: string) => void
  // Review marks on automatic pairs, keyed by pairKey(). They change nothing
  // in the plan; they record that someone looked.
  confirmedPairs: ReadonlySet<string>
  onConfirmPairs: (keys: string[], on: boolean) => void
  onCancel: () => void
  onApply: (forest: SitemapNode[]) => void
  // Site-index URL + compare-scope controls, injected by App so this component
  // does not have to re-implement them.
  settings: ReactNode
  settingsSummary: string
}

export default function ReviewMode({
  menuForest,
  siteForest,
  rootId,
  menuSiteUrl,
  plan,
  decisions,
  onSetDecision,
  onPair,
  onUnpair,
  confirmedPairs,
  onConfirmPairs,
  onCancel,
  onApply,
  settings,
  settingsSummary,
}: ReviewModeProps) {
  const [cursorRaw, setCursor] = useState(0)
  const [showSettings, setShowSettings] = useState(false)
  const changes = plan.changes
  const total = changes.length

  const pool = useMemo(() => pairingPool(plan), [plan])
  // Match up is the first step whenever there is a pair to check, a suggestion
  // to decide, or something on both sides to match. It is never required —
  // "Continue" or any change row leaves it.
  // Same-name pages at a new address alone don't warrant it: nothing to judge.
  const [matchUpRaw, setMatchUp] = useState(() => needsMatchUp(pool))
  const matchUpOpen = matchUpRaw && hasPairingWork(pool)
  // Pairing or unpairing rebuilds the plan, so the change it produced has a
  // new index. Track it by id until the user navigates.
  const [followId, setFollowId] = useState<string | null>(null)
  const followIndex = followId ? changes.findIndex(c => c.id === followId) : -1
  // Clamp during render rather than in an effect: rebuilding the plan (a scope
  // change, a re-paste) can shorten the list underneath the cursor, and
  // correcting that with setState would cost an extra render pass.
  //
  // `cursor === total` is the terminal "all reviewed" step, so advancing past
  // the last change lands somewhere real instead of appearing to do nothing.
  const cursor = followIndex >= 0 ? followIndex : Math.min(cursorRaw, total)
  const atEnd = total > 0 && cursor >= total
  const change = changes[cursor]

  const counts = useMemo(() => planCounts(plan, decisions), [plan, decisions])

  const preview = useMemo(
    () => previewPlan(menuForest, plan, decisions, { rootId, menuSiteUrl }),
    [menuForest, plan, decisions, rootId, menuSiteUrl],
  )
  const previewForest = preview?.forest ?? menuForest
  const visibleBefore = useMemo(
    () => (rootId ? selectSubtree(menuForest, rootId) : menuForest),
    [menuForest, rootId],
  )
  const visibleAfter = useMemo(
    () => (rootId ? selectSubtree(previewForest, rootId) : previewForest),
    [previewForest, rootId],
  )
  const markers = useMemo(() => diffMarkers(visibleBefore, visibleAfter), [visibleBefore, visibleAfter])
  const focus = useMemo(() => focusTargets(change), [change])

  // Parent lookup for the site index, used by the detail pane's context slice.
  const siteParents = useMemo(() => {
    const map = new Map<string, SitemapNode | null>()
    function walk(nodes: SitemapNode[], parent: SitemapNode | null): void {
      for (const n of nodes) {
        map.set(n.id, parent)
        walk(n.children, n)
      }
    }
    walk(siteForest, null)
    return map
  }, [siteForest])

  const resultDupes = useMemo(
    () => findDuplicateLinks(visibleAfter).filter(g => g.severity === 'error'),
    [visibleAfter],
  )

  // Keep the focused row in view in the result tree.
  const treeRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    treeRef.current?.querySelector('[data-focused="true"]')?.scrollIntoView({ block: 'center' })
  }, [cursor])

  const go = (next: number) => {
    setFollowId(null)
    setMatchUp(false)
    setCursor(Math.max(0, Math.min(next, total)))
  }
  const pairFromDetail = (menuNodeId: string, siteHref: string) => {
    onPair(menuNodeId, siteHref)
    setFollowId(`rename-url:${menuNodeId}`)
  }
  const unpairFromDetail = (menuNodeId: string, siteHref: string) => {
    onUnpair(menuNodeId, siteHref)
    setFollowId(`remove:${menuNodeId}`)
  }

  const handleSkip = () => {
    if (!change) return
    const skipOption = change.options.find(o => o.isSkip)
    if (skipOption) onSetDecision(change.id, skipOption.id)
    go(cursor + 1)
  }

  const handleApply = () => {
    if (preview) onApply(preview.forest)
  }

  const blockedCount = preview ? preview.blocked.length : counts.blocked

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-gray-100">
        <h2 className="text-base font-semibold text-gray-800">Review changes against site index</h2>
        <span className="text-xs text-gray-500">
          {counts.staged} of {total} staged
          {blockedCount > 0 && <span className="text-amber-700"> · {blockedCount} blocked</span>}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => setShowSettings(s => !s)}
          aria-expanded={showSettings}
          className="text-[11px] px-2 py-1 rounded border border-gray-200 text-gray-500 hover:text-blue-700 hover:border-blue-300"
          title={settingsSummary}
        >
          ⚙ Compare settings
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="text-[11px] px-2 py-1 rounded border border-gray-200 text-gray-600 hover:bg-gray-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleApply}
          disabled={!preview || counts.staged === 0}
          className="text-[11px] px-3 py-1 rounded border border-green-500 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40 disabled:hover:bg-green-600"
        >
          Apply {counts.staged} change{counts.staged === 1 ? '' : 's'}
        </button>
      </div>

      {showSettings && (
        <div className="px-4 py-3 border-b border-gray-100 bg-gray-50/60">{settings}</div>
      )}

      {plan.suppressed.moveArtifacts +
        plan.suppressed.duplicateLinks +
        plan.suppressed.absorbedAdds >
        0 && (
        <p className="px-4 pt-2 text-[11px] text-gray-500">
          Consolidated automatically:{' '}
          {[
            plan.suppressed.moveArtifacts > 0 &&
              `${plan.suppressed.moveArtifacts} move${plan.suppressed.moveArtifacts === 1 ? '' : 's'} that only followed a parent page’s new address`,
            plan.suppressed.absorbedAdds > 0 &&
              `${plan.suppressed.absorbedAdds} sub-page${plan.suppressed.absorbedAdds === 1 ? '' : 's'} folded into their parent`,
            plan.suppressed.duplicateLinks > 0 &&
              `${plan.suppressed.duplicateLinks} duplicate link${plan.suppressed.duplicateLinks === 1 ? '' : 's'} in the site index ignored`,
          ]
            .filter(Boolean)
            .join(' · ')}
          .
        </p>
      )}

      {/* Three panes */}
      <div className="flex flex-col lg:flex-row gap-4 p-4">
        <div className="lg:w-64 lg:shrink-0 max-h-[70vh] overflow-auto border border-gray-200 rounded-lg p-2">
          <PlanPane
            plan={plan}
            decisions={decisions}
            cursor={matchUpOpen ? -1 : cursor}
            onFocus={go}
            pool={pool}
            matchUpActive={matchUpOpen}
            onOpenMatchUp={() => setMatchUp(true)}
          />
          {total > 0 && (
            <button
              type="button"
              onClick={() => go(total)}
              aria-current={atEnd && !matchUpOpen ? 'step' : undefined}
              className={`mt-3 w-full text-left px-1.5 py-1 rounded text-[11px] border ${
                atEnd && !matchUpOpen
                  ? 'bg-blue-50 border-blue-300 text-blue-900'
                  : 'border-transparent text-gray-500 hover:bg-gray-50'
              }`}
            >
              ✓ Finish &amp; apply
            </button>
          )}
        </div>

        <div className="flex-1 min-w-0 max-h-[70vh] border border-gray-200 rounded-lg p-3">
          {matchUpOpen ? (
            <MatchUpPane
              pool={pool}
              confirmed={confirmedPairs}
              onPair={onPair}
              onUnpair={onUnpair}
              onConfirm={onConfirmPairs}
              onContinue={() => go(0)}
            />
          ) : atEnd ? (
            <CompletionPane
              counts={counts}
              total={total}
              canApply={!!preview && counts.staged > 0}
              onPrev={() => go(total - 1)}
              onApply={handleApply}
            />
          ) : (
            <DetailPane
              change={change}
              index={cursor}
              total={total}
              decisions={decisions}
              siteParents={siteParents}
              onChoose={id => change && onSetDecision(change.id, id)}
              onPrev={() => go(cursor - 1)}
              onNext={() => go(cursor + 1)}
              onSkip={handleSkip}
              pool={pool}
              onPair={pairFromDetail}
              onUnpair={unpairFromDetail}
              onOpenMatchUp={() => setMatchUp(true)}
            />
          )}
        </div>

        <div className="lg:w-80 lg:shrink-0 flex flex-col min-w-0">
          <div className="flex items-baseline justify-between mb-1">
            <span className="text-[11px] font-semibold text-gray-700">MENU AFTER</span>
            <span className="text-[10px] text-gray-400">
              <span className="text-green-600">+</span> added{' '}
              <span className="text-amber-600">~</span> changed{' '}
              <span className="text-blue-600">⇅</span> moved
            </span>
          </div>
          {!preview && (
            <p className="mb-1 text-[11px] text-red-700">
              Could not build a preview for these decisions — nothing has been applied.
            </p>
          )}
          {resultDupes.length > 0 && (
            <p className="mb-1 text-[11px] text-red-700">
              {resultDupes.length} duplicate link{resultDupes.length === 1 ? '' : 's'} in the result.
            </p>
          )}
          <div
            ref={treeRef}
            className="flex-1 max-h-[70vh] overflow-auto border border-gray-200 rounded-lg p-2"
          >
            <ResultTree nodes={visibleAfter} markers={markers} focus={focus} />
          </div>
        </div>
      </div>
    </div>
  )
}
