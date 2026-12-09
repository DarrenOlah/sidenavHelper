// Node globals are not part of the app's lib set (it targets the browser), and
// TS 6 no longer auto-includes @types/node. This is the only file that touches
// the filesystem — it reads the checked-in golden fixtures under __fixtures__,
// and, when they happen to be present, the working pastes in example/.
/// <reference types="node" />
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import {
  applyPlan,
  buildMergePlan,
  defaultDecisions,
  isAcronymOf,
  longestIncreasingSubsequence,
  scoreRename,
  type Decisions,
  type MergeChange,
} from './plan'
import { findDuplicateLinks } from './duplicates'
import {
  applySiteUrl,
  detectSiteUrls,
  findNode,
  generateSidenavHtml,
  parseSitemapHtml,
  selectSubtree,
  type SitemapNode,
} from './sitemap'
import { detectMenuScope, detectSiblingModeRoot, filterSiteIndexByScope } from './diff'

function n(id: string, href: string, label: string, children: SitemapNode[] = []): SitemapNode {
  return { id, href, defaultLabel: label, label, included: true, children }
}
function cat(id: string, label: string, children: SitemapNode[]): SitemapNode {
  return { id, href: '', defaultLabel: label, label, included: true, children }
}
function ext(id: string, href: string, label: string): SitemapNode {
  return { ...n(id, href, label), external: true }
}

function kinds(changes: MergeChange[]): string[] {
  return changes.map(c => c.kind)
}
function byKind(changes: MergeChange[], kind: string): MergeChange[] {
  return changes.filter(c => c.kind === kind)
}
function nodeCount(roots: SitemapNode[]): number {
  return roots.reduce((sum, r) => sum + 1 + nodeCount(r.children), 0)
}

// ── Rename scoring ──────────────────────────────────────────────────────────

describe('scoreRename', () => {
  it('rates a slug that gained a suffix as high confidence', () => {
    const m = scoreRename(
      n('a', '/dsw/shadows-and-steel-2045/', 'Shadows and Steel 2045'),
      n('b', '/dsw/shadows-and-steel/', 'Shadows and Steel'),
    )
    expect(m.confidence).toBe('high')
  })

  it('rates an acronym slug as high confidence', () => {
    const m = scoreRename(
      n('a', '/dsw/wargame-designer-course-wdc/', 'Wargame Designer Course (WDC)'),
      n('b', '/dsw/wdc/', 'WDC'),
    )
    expect(m.confidence).toBe('high')
  })

  it('rates an abbreviated word as high confidence', () => {
    const m = scoreRename(
      n('a', '/futures/emerging-tech/', 'Emerging Tech'),
      n('b', '/futures/emerging-technology/', 'Emerging Technology'),
    )
    expect(m.confidence).toBe('high')
  })

  it('rates an appended word as high confidence', () => {
    const m = scoreRename(
      n('a', '/futures/strategic-competition/', 'Strategic Competition'),
      n('b', '/futures/strategic-competition-center/', 'Strategic Competition Center'),
    )
    expect(m.confidence).toBe('high')
  })

  it('rates a merely similar name as medium, not high', () => {
    // 'Mideast' → 'Middle East' has real bigram overlap but no structural
    // evidence. Claiming high confidence here would be overselling it.
    const m = scoreRename(
      n('a', '/global/mideast/', 'Mideast'),
      n('b', '/global/middle-east/', 'Middle East'),
    )
    expect(m.confidence).toBe('medium')
  })

  it('declines to pair unrelated pages', () => {
    const m = scoreRename(n('a', '/a/registrar/', 'Registrar'), n('b', '/a/library/', 'Library'))
    expect(m.confidence).toBeNull()
  })

  it('does not treat a shared word-prefix as an abbreviation', () => {
    // 'news' vs 'newsroom' are different pages, not a rename.
    const m = scoreRename(n('a', '/csl/news/', 'News'), n('b', '/csl/newsroom/', 'Newsroom'))
    expect(m.confidence).not.toBe('high')
  })
})

describe('isAcronymOf', () => {
  it('matches a parenthetical acronym', () => {
    expect(isAcronymOf('SRAD', 'Strategic Research and Assessment Department (SRAD)')).toBe(true)
  })
  it('matches plain initials', () => {
    expect(isAcronymOf('CSL', 'Center Strategic Leadership')).toBe(true)
  })
  it('rejects a transposed acronym', () => {
    expect(isAcronymOf('MFSP', 'Military Spouse and Family Studies Program (MSFP)')).toBe(false)
  })
})

// ── Rule A: promotion ───────────────────────────────────────────────────────

describe('buildMergePlan — a menu-only group becomes a real page', () => {
  const menu = () => [
    n('root', '/usawc/', 'USAWC Home', [
      cat('carlisle', 'Carlisle Experience', [
        n('rs', '/usawc/carlisle-experience/resident-student/', 'Resident Student', [
          n('rs1', '/usawc/carlisle-experience/resident-student/arrival/', 'Arrival'),
        ]),
        n('fam', '/usawc/carlisle-experience/families/', 'Families'),
        ext('dunham', 'https://dunham.tricare.mil/', 'Dunham Army Health Clinic'),
      ]),
    ]),
  ]
  const site = () => [
    n('s-root', '/usawc/', 'USAWC', [
      n('s-carlisle', '/usawc/carlisle-experience/', 'Carlisle Experience', [
        n('s-rs', '/usawc/carlisle-experience/resident-student/', 'Resident Student', [
          n('s-rs1', '/usawc/carlisle-experience/resident-student/arrival/', 'Arrival'),
        ]),
        n('s-fam', '/usawc/carlisle-experience/families/', 'Families'),
        ext('s-dunham', 'https://dunham.tricare.mil/', 'Dunham Army Health Clinic'),
      ]),
    ]),
  ]

  it('emits one promote instead of an add plus a move per descendant', () => {
    const plan = buildMergePlan(menu(), site(), { rootId: 'root' })
    expect(byKind(plan.changes, 'promote')).toHaveLength(1)
    expect(byKind(plan.changes, 'move')).toHaveLength(0)
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)
    // All four descendants gained a level: the three internal pages and the
    // external clinic link, which also hangs off the group.
    expect(plan.suppressed.moveArtifacts).toBe(4)
  })

  it('keeps the menu label, children and order when applied', () => {
    const menuForest = menu()
    const plan = buildMergePlan(menuForest, site(), { rootId: 'root' })
    const result = applyPlan(menuForest, plan, defaultDecisions(plan), {
      rootId: 'root',
      menuSiteUrl: '/',
    })
    const promoted = findNode(result.forest, 'carlisle')!
    expect(promoted.href).toBe('/usawc/carlisle-experience/')
    expect(promoted.label).toBe('Carlisle Experience')
    expect(promoted.children.map(c => c.id)).toEqual(['rs', 'fam', 'dunham'])
    expect(nodeCount(result.forest)).toBe(nodeCount(menuForest))
  })

  it('does not promote a group whose pages are not all under the new page', () => {
    const mixed = [
      n('root', '/usawc/', 'USAWC Home', [
        cat('audiences', 'Audiences', [
          n('cs', '/usawc/current-students/', 'Current Students'),
          n('al', '/usawc/alumni/', 'Alumni'),
        ]),
      ]),
    ]
    const withNewPage = [
      n('s-root', '/usawc/', 'USAWC', [
        n('s-aud', '/usawc/audiences/', 'Audiences'),
        n('s-cs', '/usawc/current-students/', 'Current Students'),
        n('s-al', '/usawc/alumni/', 'Alumni'),
      ]),
    ]
    const plan = buildMergePlan(mixed, withNewPage, { rootId: 'root' })
    expect(byKind(plan.changes, 'promote')).toHaveLength(0)
  })
})

// ── Rule B: url renames ─────────────────────────────────────────────────────

describe('buildMergePlan — URL renames', () => {
  it('pairs a same-parent remove and add into one change', () => {
    const menu = [
      n('p', '/futures/', 'Futures', [n('old', '/futures/emerging-tech/', 'Emerging Tech')]),
    ]
    const site = [
      n('sp', '/futures/', 'Futures', [
        n('new', '/futures/emerging-technology/', 'Emerging Technology'),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    expect(kinds(plan.changes)).toEqual(['url-rename'])
    expect(byKind(plan.changes, 'remove')).toHaveLength(0)
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)
  })

  it('keeps the menu label by default and adopts the new URL', () => {
    const menu = [
      n('p', '/csl/', 'CSL', [
        n('old', '/csl/srad/', 'Strategic Research and Assessment Department (SRAD)', [
          n('kid', '/csl/srad/futures/', 'Futures'),
        ]),
      ]),
    ]
    const site = [
      n('sp', '/csl/', 'CSL', [
        n('new', '/csl/srad-dept/', 'SRAD', [n('skid', '/csl/srad/futures/', 'Futures')]),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const rename = byKind(plan.changes, 'url-rename')[0]
    expect(rename.defaultOptionId).toBe('keep-label')
    const result = applyPlan(menu, plan, defaultDecisions(plan))
    const node = findNode(result.forest, 'old')!
    expect(node.href).toBe('/csl/srad-dept/')
    expect(node.label).toBe('Strategic Research and Assessment Department (SRAD)')
    // The child came along because the node itself was never removed.
    expect(node.children.map(c => c.id)).toEqual(['kid'])
  })

  it('adopts the site label when asked to', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/mideast/', 'Mideast')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/middle-east/', 'Middle East')])]
    const plan = buildMergePlan(menu, site)
    const rename = byKind(plan.changes, 'url-rename')[0]
    const decisions: Decisions = { [rename.id]: 'take-label' }
    const result = applyPlan(menu, plan, decisions)
    expect(findNode(result.forest, 'old')!.label).toBe('Middle East')
  })

  it('offers no "not the same page" option — that is Unpair, in the review', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/mideast/', 'Mideast')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/middle-east/', 'Middle East')])]
    const rename = byKind(buildMergePlan(menu, site).changes, 'url-rename')[0]
    expect(rename.options.map(o => o.id)).toEqual(['keep-label', 'take-label', 'skip'])
  })

  it('suggests, but does not connect, the only leftover removal and addition', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/xyzzy/', 'Xyzzy')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/quux/', 'Quux')])]
    const plan = buildMergePlan(menu, site)
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(kinds(plan.changes).sort()).toEqual(['add-subtree', 'remove'])
    expect(plan.suggestedPairs).toHaveLength(1)
    expect(plan.suggestedPairs[0].menuNode.id).toBe('old')
    expect(plan.suggestedPairs[0].siteNode.id).toBe('new')
    expect(plan.suggestedPairs[0].match.confidence).toBe('low')
  })

  it('connects it once the user pairs the suggestion', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/xyzzy/', 'Xyzzy')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/quux/', 'Quux')])]
    const plan = buildMergePlan(menu, site, { manualPairs: [{ menuNodeId: 'old', siteHref: '/f/quux' }] })
    expect(plan.changes.map(c => c.id)).toEqual(['rename-url:old'])
    expect(plan.suggestedPairs).toEqual([])
  })

  it('does NOT pair across different parents', () => {
    const menu = [
      n('p1', '/a/', 'A', [n('old', '/a/emerging-tech/', 'Emerging Tech')]),
      n('p2', '/b/', 'B'),
    ]
    const site = [
      n('sp1', '/a/', 'A'),
      n('sp2', '/b/', 'B', [n('new', '/b/emerging-technology/', 'Emerging Technology')]),
    ]
    const plan = buildMergePlan(menu, site)
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(byKind(plan.changes, 'remove')).toHaveLength(1)
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(1)
  })

  it('assigns the best pairing when a parent has two of each', () => {
    const menu = [
      n('p', '/dsw/', 'DSW', [
        n('r1', '/dsw/shadows-and-steel-2045/', 'Shadows and Steel 2045'),
        n('r2', '/dsw/wargame-designer-course-wdc/', 'Wargame Designer Course (WDC)'),
      ]),
    ]
    const site = [
      n('sp', '/dsw/', 'DSW', [
        n('a1', '/dsw/shadows-and-steel/', 'Shadows and Steel'),
        n('a2', '/dsw/wdc/', 'WDC'),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const renames = byKind(plan.changes, 'url-rename')
    expect(renames).toHaveLength(2)
    const mapping = new Map(
      renames.map(c => [
        c.kind === 'url-rename' ? c.menuNode.id : '',
        c.kind === 'url-rename' ? c.siteNode.id : '',
      ]),
    )
    expect(mapping.get('r1')).toBe('a1')
    expect(mapping.get('r2')).toBe('a2')
  })
})

// ── Rule A2 ─────────────────────────────────────────────────────────────────

// A page whose NAME and SLOT are unchanged but whose address moved. diffForests
// pairs these via its label fallback and emits no entry at all — the href
// difference lives only on DiffResult.matched. These used to vanish from the
// review entirely, leaving a dead link in the merged menu.
describe('buildMergePlan — a matched page at a new address', () => {
  // The real shape this was found with: menu "Parameters" sits directly under
  // SRAD but its href still carries the old /Research-and-Commentary/ level.
  const parametersMenu = () => [
    n('srad', '/csl/srad/', 'SRAD', [
      n('rc', '/csl/srad/research-and-commentary/', 'Research and Commentary'),
      n('param', '/csl/srad/research-and-commentary/parameters/', 'Parameters'),
    ]),
  ]
  const parametersSite = () => [
    n('s-srad', '/csl/srad/', 'SRAD', [
      n('s-rc', '/csl/srad/research-and-commentary/', 'Research and Commentary'),
      n('s-param', '/csl/srad/parameters/', 'Parameters'),
    ]),
  ]

  it('emits a url-rename when a label-matched pair has different hrefs', () => {
    const plan = buildMergePlan(parametersMenu(), parametersSite())
    const renames = byKind(plan.changes, 'url-rename')
    expect(renames).toHaveLength(1)
    const r = renames[0]
    expect(r.kind === 'url-rename' && r.menuNode.id).toBe('param')
    expect(r.kind === 'url-rename' && r.newHref).toBe('/csl/srad/parameters/')
    expect(r.phase).toBe('identity')
    // Nothing spurious alongside it.
    expect(byKind(plan.changes, 'remove')).toHaveLength(0)
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)
    expect(byKind(plan.changes, 'move')).toHaveLength(0)
  })

  it('rates an unchanged tree position as high confidence', () => {
    const plan = buildMergePlan(parametersMenu(), parametersSite())
    const r = byKind(plan.changes, 'url-rename')[0]
    expect(r.kind === 'url-rename' && r.confidence).toBe('high')
  })

  it('rates a page that also moved as medium, and still reports the move', () => {
    const menu = [
      n('root', '/hq/', 'HQ', [
        n('a', '/hq/research/', 'Research', [n('polar', '/hq/research/polar/', 'Polar')]),
        n('b', '/hq/library/', 'Library'),
      ]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-a', '/hq/research/', 'Research'),
        n('s-b', '/hq/library/', 'Library', [n('s-polar', '/hq/library/polar/', 'Polar')]),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const r = byKind(plan.changes, 'url-rename')[0]
    expect(r.kind === 'url-rename' && r.confidence).toBe('medium')
    // The two changes are complementary, not duplicates: identity fixes the
    // address, structure re-parents.
    const moves = byKind(plan.changes, 'move')
    expect(moves).toHaveLength(1)
    expect(moves[0].kind === 'move' && moves[0].menuNode.id).toBe('polar')
  })

  it('offers a plain accept when the labels are identical', () => {
    const plan = buildMergePlan(parametersMenu(), parametersSite())
    const r = byKind(plan.changes, 'url-rename')[0]
    // "keep my label" vs "take theirs" is a distinction without a difference
    // when the labels match, so it is not offered.
    expect(r.defaultOptionId).toBe('accept')
    expect(r.options.map(o => o.id)).toEqual(['accept', 'skip'])
    expect(r.title).toBe('Parameters has a new address')
  })

  it('adopts the new URL by default and keeps children, order and include state', () => {
    const menu = [
      n('srad', '/csl/srad/', 'SRAD', [
        n('rc', '/csl/srad/research-and-commentary/', 'Research and Commentary'),
        {
          ...n('param', '/csl/srad/research-and-commentary/parameters/', 'Parameters', [
            n('kid', '/csl/srad/research-and-commentary/parameters/archive/', 'Archive'),
          ]),
          included: false,
        },
      ]),
    ]
    const plan = buildMergePlan(menu, parametersSite())
    const result = applyPlan(menu, plan, defaultDecisions(plan))
    const node = findNode(result.forest, 'param')!
    expect(node.href).toBe('/csl/srad/parameters/')
    expect(node.label).toBe('Parameters')
    expect(node.included).toBe(false)
    expect(node.children.map(c => c.id)).toEqual(['kid'])
    // Still the second child of SRAD — the node was never removed.
    expect(findNode(result.forest, 'srad')!.children.map(c => c.id)).toEqual(['rc', 'param'])
  })

  it('becomes a removal plus an addition once unpaired', () => {
    const menu = parametersMenu()
    const plan = buildMergePlan(menu, parametersSite(), {
      rejectedPairs: [{ menuNodeId: 'param', siteHref: '/csl/srad/parameters' }],
    })
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(kinds(plan.changes).sort()).toEqual(['add-subtree', 'remove'])
  })

  it('emits nothing when the hrefs already agree', () => {
    const menu = [n('srad', '/csl/srad/', 'SRAD', [n('param', '/csl/srad/parameters/', 'Parameters')])]
    const site = [n('s', '/csl/srad/', 'SRAD', [n('sp', '/csl/srad/parameters/', 'Parameters')])]
    const plan = buildMergePlan(menu, site)
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(plan.changes).toHaveLength(0)
  })

  it('keeps an external page absolute and flagged when its address changes', () => {
    const menu = [
      n('root', '/hq/', 'HQ', [ext('press', 'https://press.example.mil/old/', 'Press')]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [ext('s-press', 'https://press.example.mil/new/', 'Press')]),
    ]
    const plan = buildMergePlan(menu, site)
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(1)
    // menuSiteUrl '/' means the menu uses root-relative hrefs. rebaseHref would
    // strip the host off an off-site URL and leave a broken '/new/' link.
    const result = applyPlan(menu, plan, defaultDecisions(plan), { menuSiteUrl: '/' })
    const node = findNode(result.forest, 'press')!
    expect(node.href).toBe('https://press.example.mil/new/')
    expect(node.external).toBe(true)
  })

  it('still resolves a child added under the renamed page', () => {
    // The real knock-on: site PACOM gained an "Affiliates" child while its own
    // address moved. The add must land under the existing menu node.
    const menu = [
      n('srad', '/csl/srad/', 'SRAD', [
        n('global', '/csl/srad/global/', 'Global', [
          n('pacom', '/csl/srad/research-and-commentary/pacom/', 'PACOM'),
        ]),
      ]),
    ]
    const site = [
      n('s-srad', '/csl/srad/', 'SRAD', [
        n('s-global', '/csl/srad/global/', 'Global', [
          n('s-pacom', '/csl/srad/global/pacom/', 'PACOM', [
            n('s-aff', '/csl/srad/global/pacom/affiliates/', 'Affiliates'),
          ]),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const add = byKind(plan.changes, 'add-subtree')[0]
    expect(add.kind === 'add-subtree' && add.parentMenuNodeId).toBe('pacom')
    expect(add.blockedReason).toBeUndefined()
    // The add is deliberately NOT gated on the rename: the parent node exists
    // either way, so skipping the URL fix must not block adding the child.
    expect(add.dependsOn).toEqual([])

    const result = applyPlan(menu, plan, defaultDecisions(plan))
    expect(result.blocked).toEqual([])
    const pacom = findNode(result.forest, 'pacom')!
    expect(pacom.href).toBe('/csl/srad/global/pacom/')
    expect(pacom.children.map(c => c.label)).toEqual(['Affiliates'])
  })
})

// ── Sibling reorders ────────────────────────────────────────────────────────

describe('longestIncreasingSubsequence', () => {
  it('returns the indices of a longest strictly increasing run', () => {
    expect(longestIncreasingSubsequence([3, 4, 0, 1, 2])).toEqual([2, 3, 4])
    expect(longestIncreasingSubsequence([0, 1, 2, 3, 4, 6, 7, 5])).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('handles the degenerate inputs', () => {
    expect(longestIncreasingSubsequence([])).toEqual([])
    expect(longestIncreasingSubsequence([7])).toEqual([0])
    expect(longestIncreasingSubsequence([4, 3, 2, 1])).toHaveLength(1)
  })
})

describe('buildMergePlan — siblings in a different order', () => {
  // The shape found under "Research and Commentary": two entries the editor had
  // pulled to the top are last in the index. Site order is [c, d, e, a, b], so
  // the menu sequence reads [3, 4, 0, 1, 2].
  const shuffledMenu = () => [
    n('root', '/hq/', 'HQ', [
      n('a', '/hq/a/', 'A'),
      n('b', '/hq/b/', 'B'),
      n('c', '/hq/c/', 'C'),
      n('d', '/hq/d/', 'D'),
      n('e', '/hq/e/', 'E'),
    ]),
  ]
  const shuffledSite = () => [
    n('s-root', '/hq/', 'HQ', [
      n('s-c', '/hq/c/', 'C'),
      n('s-d', '/hq/d/', 'D'),
      n('s-e', '/hq/e/', 'E'),
      n('s-a', '/hq/a/', 'A'),
      n('s-b', '/hq/b/', 'B'),
    ]),
  ]

  it('emits one change per parent, not one per displaced sibling', () => {
    const plan = buildMergePlan(shuffledMenu(), shuffledSite(), { rootId: 'root' })
    const reorders = byKind(plan.changes, 'reorder')
    expect(reorders).toHaveLength(1)
    expect(reorders[0].phase).toBe('structure')
    expect(reorders[0].kind === 'reorder' && reorders[0].parentMenuNodeId).toBe('root')
  })

  it('names only the minimum set that has to move', () => {
    // Three of the five keep their relative order, so reporting all five as
    // "moved" would be true but useless. The LIS complement is A and B.
    const plan = buildMergePlan(shuffledMenu(), shuffledSite(), { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    expect(r.kind === 'reorder' && r.movedIds).toEqual(['a', 'b'])
    expect(r.kind === 'reorder' && r.toOrderIds).toEqual(['c', 'd', 'e', 'a', 'b'])
    expect(r.absorbedCount).toBe(2)
  })

  it('records where each mover currently sits', () => {
    const plan = buildMergePlan(shuffledMenu(), shuffledSite(), { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    expect(r.kind === 'reorder' && r.wasAfterLabels).toEqual({ a: null, b: 'A' })
  })

  it('keeps your order by default', () => {
    const plan = buildMergePlan(shuffledMenu(), shuffledSite(), { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    expect(r.defaultOptionId).toBe('keep-order')
    expect(r.options.find(o => o.id === r.defaultOptionId)?.isSkip).toBe(true)
    const kept = applyPlan(shuffledMenu(), plan, defaultDecisions(plan), { rootId: 'root' })
    expect(findNode(kept.forest, 'root')!.children.map(c => c.id)).toEqual([
      'a', 'b', 'c', 'd', 'e',
    ])
  })

  it('applies the site order when accepted', () => {
    const menu = shuffledMenu()
    const plan = buildMergePlan(menu, shuffledSite(), { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    const result = applyPlan(menu, plan, { ...defaultDecisions(plan), [r.id]: 'take-order' }, {
      rootId: 'root',
    })
    expect(result.blocked).toHaveLength(0)
    expect(findNode(result.forest, 'root')!.children.map(c => c.id)).toEqual([
      'c', 'd', 'e', 'a', 'b',
    ])
  })

  it('says nothing when the orders already agree', () => {
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-a', '/hq/a/', 'A'),
        n('s-b', '/hq/b/', 'B'),
        n('s-c', '/hq/c/', 'C'),
        n('s-d', '/hq/d/', 'D'),
        n('s-e', '/hq/e/', 'E'),
      ]),
    ]
    const plan = buildMergePlan(shuffledMenu(), site, { rootId: 'root' })
    expect(byKind(plan.changes, 'reorder')).toHaveLength(0)
  })

  // ── The two false positives a naive index comparison produces ─────────────

  it('says nothing about an href-less group with no counterpart in the index', () => {
    // "Audiences": a grouping the editor invented. Its children sit directly
    // under HQ in the index, which is exactly the tolerance UrlPath already
    // encodes — there is no site sequence to compare its children against.
    const menu = [
      n('root', '/hq/', 'HQ', [
        cat('aud', 'Audiences', [
          n('stu', '/hq/students/', 'Students'),
          n('alu', '/hq/alumni/', 'Alumni'),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-alu', '/hq/alumni/', 'Alumni'),
        n('s-stu', '/hq/students/', 'Students'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'reorder')).toHaveLength(0)
    expect(byKind(plan.changes, 'move')).toHaveLength(0)
  })

  it('says nothing about children that are not siblings on the site side', () => {
    // Mirror image: the index groups A under an href-less category. A and B are
    // siblings in the menu but not in the index, so their positions are not
    // comparable and there is no reorder to report.
    const menu = [
      n('root', '/hq/', 'HQ', [n('a', '/hq/a/', 'A'), n('b', '/hq/b/', 'B')]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-b', '/hq/b/', 'B'),
        cat('s-cat', 'Category', [n('s-a', '/hq/a/', 'A')]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'reorder')).toHaveLength(0)
  })

  // ── Composition with the rest of the plan ─────────────────────────────────

  it('leaves out a child that is being re-parented', () => {
    // C's position under the root is moot once the move lands it under B.
    const menu = [
      n('root', '/hq/', 'HQ', [
        n('a', '/hq/a/', 'A'),
        n('b', '/hq/b/', 'B'),
        n('c', '/hq/c/', 'C'),
      ]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-b', '/hq/b/', 'B', [n('s-c', '/hq/c/', 'C')]),
        n('s-a', '/hq/a/', 'A'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'move')).toHaveLength(1)
    const r = plan.changes.find(c => c.kind === 'reorder')!
    expect(r.kind === 'reorder' && r.toOrderIds).toEqual(['b', 'a'])
  })

  // The reason the change carries no dependsOn edges: the apply primitive only
  // shuffles the slots its own participants occupy, so whatever else the plan
  // does under this parent survives it either way.
  it('composes with an accepted addition under the same parent', () => {
    const menu = [
      n('root', '/hq/', 'HQ', [n('a', '/hq/a/', 'A'), n('b', '/hq/b/', 'B')]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-b', '/hq/b/', 'B'),
        n('s-new', '/hq/new/', 'New Page'),
        n('s-a', '/hq/a/', 'A'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    const add = plan.changes.find(c => c.kind === 'add-subtree')!
    const result = applyPlan(
      menu,
      plan,
      { ...defaultDecisions(plan), [r.id]: 'take-order', [add.id]: 'accept' },
      { rootId: 'root' },
    )
    expect(result.blocked).toHaveLength(0)
    const kids = findNode(result.forest, 'root')!.children
    // The index's exact sequence, which takes both changes cooperating: the
    // reorder runs first (see kindRank in orderChanges), so insertAtSitePosition
    // anchors "New Page" against an already-resequenced B. Apply them the other
    // way round and it lands last instead.
    expect(kids.map(c => c.label)).toEqual(['B', 'New Page', 'A'])
  })

  it('sequences the reorder ahead of an add under the same parent', () => {
    // Both changes derive their docOrder from the same parent, so the tie is
    // what decides the outcome above. Pin it rather than leaving it to the
    // order buildMergePlan happens to push them in.
    const menu = [
      n('root', '/hq/', 'HQ', [n('a', '/hq/a/', 'A'), n('b', '/hq/b/', 'B')]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-b', '/hq/b/', 'B'),
        n('s-new', '/hq/new/', 'New Page'),
        n('s-a', '/hq/a/', 'A'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const structure = plan.changes.filter(c => c.phase === 'structure').map(c => c.kind)
    expect(structure.indexOf('reorder')).toBeLessThan(structure.indexOf('add-subtree'))
  })

  it('composes with an accepted addition when the order is kept', () => {
    const menu = [
      n('root', '/hq/', 'HQ', [n('a', '/hq/a/', 'A'), n('b', '/hq/b/', 'B')]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-b', '/hq/b/', 'B'),
        n('s-new', '/hq/new/', 'New Page'),
        n('s-a', '/hq/a/', 'A'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const add = plan.changes.find(c => c.kind === 'add-subtree')!
    const result = applyPlan(menu, plan, { ...defaultDecisions(plan), [add.id]: 'accept' }, {
      rootId: 'root',
    })
    expect(result.blocked).toHaveLength(0)
    expect(findNode(result.forest, 'root')!.children.map(c => c.label)).toContain('New Page')
    const labels = findNode(result.forest, 'root')!.children.map(c => c.label)
    expect(labels.indexOf('A')).toBeLessThan(labels.indexOf('B'))
  })

  it('refuses the change when its section is gone', () => {
    const menu = [
      n('root', '/hq/', 'HQ', [
        n('grp', '/hq/grp/', 'Group', [
          n('a', '/hq/grp/a/', 'A'),
          n('b', '/hq/grp/b/', 'B'),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/hq/', 'HQ', [
        n('s-grp', '/hq/grp/', 'Group', [
          n('s-b', '/hq/grp/b/', 'B'),
          n('s-a', '/hq/grp/a/', 'A'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const r = plan.changes.find(c => c.kind === 'reorder')!
    // Simulate the section having been deleted by hand between review and apply.
    const without = [n('root', '/hq/', 'HQ', [])]
    const result = applyPlan(without, plan, { ...defaultDecisions(plan), [r.id]: 'take-order' }, {
      rootId: 'root',
    })
    expect(result.blocked.map(b => b.id)).toContain(r.id)
  })
})

// ── Rule C / D / E ──────────────────────────────────────────────────────────

describe('buildMergePlan — absorption and suppression', () => {
  it('folds descendant additions into their ancestor', () => {
    const menu = [n('p', '/dde/', 'DDE')]
    const site = [
      n('sp', '/dde/', 'DDE', [
        n('nss', '/dde/nss/', 'National Security Seminar', [
          n('o', '/dde/nss/objectives/', 'Objectives'),
          n('r', '/dde/nss/recent/', 'Most Recent Seminar'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const adds = byKind(plan.changes, 'add-subtree')
    expect(adds).toHaveLength(1)
    expect(adds[0].kind === 'add-subtree' && adds[0].descendantCount).toBe(2)
    expect(plan.suppressed.absorbedAdds).toBe(2)
  })

  it('never proposes adding a page the index merely links twice', () => {
    const menu = [
      n('root', '/usawc/', 'USAWC', [
        n('carlisle', '/usawc/carlisle/', 'Carlisle Experience'),
        n('dde', '/usawc/dde/', 'Department of Distance Education (DDE)'),
      ]),
    ]
    const site = [
      n('s-root', '/usawc/', 'USAWC', [
        n('s-carlisle', '/usawc/carlisle/', 'Carlisle Experience', [
          n('s-shortcut', '/usawc/dde/', 'DDE'),
        ]),
        n('s-dde', '/usawc/dde/', 'DDE'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)
    expect(byKind(plan.changes, 'move')).toHaveLength(0)
    expect(plan.suppressed.duplicateLinks).toBe(1)
  })

  it('suppresses the tool\'s own " Home" suffix on the picked root', () => {
    const menu = [n('root', '/usawc/', 'USAWC Home')]
    const site = [n('s', '/usawc/', 'USAWC')]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'relabel')).toHaveLength(0)
    expect(plan.suppressed.autoHomeRelabels).toBe(1)
  })

  it('still reports a genuine relabel on the root', () => {
    const menu = [n('root', '/usawc/', 'Army War College')]
    const site = [n('s', '/usawc/', 'USAWC')]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    expect(byKind(plan.changes, 'relabel')).toHaveLength(1)
  })
})

// ── Labels and removals ─────────────────────────────────────────────────────

describe('buildMergePlan — defaults', () => {
  it('keeps the menu label by default and flags the expansion', () => {
    const menu = [n('a', '/csl/', 'Center for Strategic Leadership (CSL)')]
    const site = [n('s', '/csl/', 'CSL')]
    const plan = buildMergePlan(menu, site)
    const relabel = byKind(plan.changes, 'relabel')[0]
    expect(relabel.phase).toBe('labels')
    expect(relabel.defaultOptionId).toBe('keep')
    expect(relabel.kind === 'relabel' && relabel.menuLabelExpandsSite).toBe(true)
    const result = applyPlan(menu, plan, defaultDecisions(plan))
    expect(findNode(result.forest, 'a')!.label).toBe('Center for Strategic Leadership (CSL)')
  })

  it('never stages a removal by default', () => {
    const menu = [n('root', '/a/', 'A', [n('gone', '/a/gone/', 'Gone', [n('k', '/a/gone/k/', 'K')])])]
    const site = [n('s', '/a/', 'A')]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const remove = byKind(plan.changes, 'remove')[0]
    expect(remove.defaultOptionId).toBe('skip')
    expect(remove.kind === 'remove' && remove.childCount).toBe(1)
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'root' })
    expect(findNode(result.forest, 'gone')).not.toBeNull()
  })

  it('removes when explicitly accepted', () => {
    const menu = [n('root', '/a/', 'A', [n('gone', '/a/gone/', 'Gone')])]
    const site = [n('s', '/a/', 'A')]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const remove = byKind(plan.changes, 'remove')[0]
    const result = applyPlan(menu, plan, { [remove.id]: 'accept' }, { rootId: 'root' })
    expect(findNode(result.forest, 'gone')).toBeNull()
  })
})

// ── Ordering ────────────────────────────────────────────────────────────────

describe('buildMergePlan — ordering', () => {
  it('orders identity before structure before labels', () => {
    const menu = [
      n('root', '/u/', 'U', [
        cat('grp', 'Group', [n('kid', '/u/grp/kid/', 'Kid')]),
        n('lbl', '/u/lbl/', 'Long Name (LN)'),
      ]),
    ]
    const site = [
      n('s-root', '/u/', 'U', [
        n('s-grp', '/u/grp/', 'Group', [
          n('s-kid', '/u/grp/kid/', 'Kid'),
          n('s-new', '/u/grp/new/', 'New Page'),
        ]),
        n('s-lbl', '/u/lbl/', 'LN'),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const phases = plan.changes.map(c => c.phase)
    expect(phases).toEqual([...phases].sort((a, b) => {
      const rank = { identity: 0, structure: 1, labels: 2 } as const
      return rank[a] - rank[b]
    }))
  })

  it('puts a promotion before the page added underneath it', () => {
    const menu = [n('root', '/u/', 'U', [cat('grp', 'Group', [n('kid', '/u/grp/kid/', 'Kid')])])]
    const site = [
      n('s-root', '/u/', 'U', [
        n('s-grp', '/u/grp/', 'Group', [
          n('s-kid', '/u/grp/kid/', 'Kid'),
          n('s-new', '/u/grp/new/', 'New Page'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const promoteIdx = plan.changes.findIndex(c => c.kind === 'promote')
    const addIdx = plan.changes.findIndex(c => c.kind === 'add-subtree')
    expect(promoteIdx).toBeGreaterThanOrEqual(0)
    expect(addIdx).toBeGreaterThan(promoteIdx)
    const add = plan.changes[addIdx]
    expect(add.dependsOn).toContain(plan.changes[promoteIdx].id)
  })

  it('blocks a dependent change when its dependency is skipped', () => {
    const menu = [n('root', '/u/', 'U', [cat('grp', 'Group', [n('kid', '/u/grp/kid/', 'Kid')])])]
    const site = [
      n('s-root', '/u/', 'U', [
        n('s-grp', '/u/grp/', 'Group', [
          n('s-kid', '/u/grp/kid/', 'Kid'),
          n('s-new', '/u/grp/new/', 'New Page'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const promote = plan.changes.find(c => c.kind === 'promote')!
    const add = plan.changes.find(c => c.kind === 'add-subtree')!
    const result = applyPlan(menu, plan, { ...defaultDecisions(plan), [promote.id]: 'skip' }, {
      rootId: 'root',
    })
    expect(result.blocked.map(b => b.id)).toContain(add.id)
    expect(result.forest).toEqual(menu)
  })
})

// ── applyPlan invariants ────────────────────────────────────────────────────

describe('applyPlan — no orphans', () => {
  it('inserts a top-level page inside the picked root, not beside it', () => {
    // The forest is [root] and rootId is set, so anything appended to the
    // forest would be discarded by selectSubtree — invisible in the editor and
    // absent from the generated HTML.
    const menu = [n('root', '/usawc/', 'USAWC Home', [n('a', '/usawc/about/', 'About')])]
    const site = [n('s-root', '/usawc/', 'USAWC', [
      n('s-a', '/usawc/about/', 'About'),
      n('s-news', '/usawc/news/', 'News'),
    ])]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'root', menuSiteUrl: '/' })
    expect(result.forest).toHaveLength(1)
    const visible = selectSubtree(result.forest, 'root')
    expect(nodeCount(visible)).toBe(3)
    expect(findNode(visible, 'root')!.children.map(c => c.label)).toEqual(['About', 'News'])
  })

  it('blocks rather than guesses when the target parent is missing', () => {
    const menu = [n('root', '/u/', 'U')]
    const site = [
      n('s-root', '/u/', 'U', [
        n('s-mid', '/u/mid/', 'Mid', [n('s-leaf', '/u/mid/leaf/', 'Leaf')]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    // Mid is added with Leaf absorbed, so nothing is orphaned here.
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'root' })
    expect(result.blocked).toEqual([])
    expect(nodeCount(selectSubtree(result.forest, 'root'))).toBe(3)
  })

  it('refuses a change that would put the same link in the menu twice', () => {
    // A hand-built plan that tries to add a page the menu already has.
    const menu = [n('root', '/u/', 'U', [n('dde', '/u/dde/', 'DDE')])]
    const site = [n('s-root', '/u/', 'U', [n('s-dde', '/u/dde/', 'DDE')])]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const forced: typeof plan = {
      ...plan,
      changes: [
        {
          id: 'add:forced',
          kind: 'add-subtree',
          phase: 'structure',
          title: 'Add DDE again',
          detail: '',
          dependsOn: [],
          defaultOptionId: 'accept',
          options: [{ id: 'accept', label: 'Accept', description: '' }],
          absorbedCount: 1,
          siteNode: n('s-dupe', '/u/dde/', 'DDE'),
          parentMenuNodeId: 'root',
          parentLabel: 'U',
          descendantCount: 0,
          siteSiblingHrefs: [],
          siteSiblingIndex: 0,
        },
      ],
    }
    const result = applyPlan(menu, forced, defaultDecisions(forced), { rootId: 'root' })
    expect(result.applied).toEqual([])
    expect(result.blocked).toHaveLength(1)
    expect(result.blocked[0].reason).toMatch(/same link in the menu twice/)
    expect(findDuplicateLinks(result.forest)).toEqual([])
  })

  it('refuses to move a page inside itself', () => {
    const menu = [n('root', '/u/', 'U', [n('a', '/u/a/', 'A', [n('b', '/u/a/b/', 'B')])])]
    const plan = {
      changes: [
        {
          id: 'move:a',
          kind: 'move' as const,
          phase: 'structure' as const,
          title: 'Move A',
          detail: '',
          dependsOn: [],
          defaultOptionId: 'accept',
          options: [{ id: 'accept', label: 'Accept', description: '' }],
          absorbedCount: 1,
          menuNode: findNode(menu, 'a')!,
          toMenuParentId: 'b',
          toMenuParentLabel: 'B',
        },
      ],
      suppressed: { moveArtifacts: 0, duplicateLinks: 0, absorbedAdds: 0, autoHomeRelabels: 0 },
      suggestedPairs: [],
    }
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'root' })
    expect(result.blocked).toHaveLength(1)
    expect(result.forest).toEqual(menu)
  })
})

// ── Golden test ─────────────────────────────────────────────────────────────

// Reproduces exactly what App.tsx does between the two pastes and the plan.
// Paths are relative to the project root, which is where vitest runs.
function pipeline(menuPath: string, sitePath: string) {
  const menuParse = parseSitemapHtml(readFileSync(menuPath, 'utf8'))
  const siteParse = parseSitemapHtml(readFileSync(sitePath, 'utf8'))

  let menuForest = applySiteUrl(menuParse.forest, detectSiteUrls(menuParse.forest)[0] ?? '')
  let rootId: string | null = null
  if (menuParse.isAuSidenavOutput) {
    const sibling = detectSiblingModeRoot(menuForest)
    if (sibling) {
      const root = menuForest[sibling.rootIndex]
      const rest = menuForest.filter((_, i) => i !== sibling.rootIndex)
      menuForest = [{ ...root, children: rest }]
      rootId = root.id
    }
  }
  const siteForest = applySiteUrl(siteParse.forest, detectSiteUrls(siteParse.forest)[0] ?? '')
  const scope = detectMenuScope(menuForest)
  const scoped = filterSiteIndexByScope(siteForest, scope, menuForest)
  return { menuForest, scoped, rootId, plan: buildMergePlan(menuForest, scoped, { rootId }) }
}

// A hand-authored pair, checked in so this actually runs in CI. Every node in
// it exists to exercise one rule — see the comments in the fixtures themselves.
//
// Covered here (end-to-end, through the parser and scope detection):
//   sibling-mode rooting + " Home" suffix suppression
//   promote, and the descendant "moves" it makes evaporate
//   an add that depends on that promote
//   url-rename from a remove + add pair          (high and medium confidence)
//   url-rename from a LABEL match — Rule A2      (high and medium confidence)
//   add-subtree with descendants folded in
//   a duplicate link in the index, suppressed
//   an href-less menu group with no site counterpart, NOT read as a move
//   a sibling reorder, and the same group's children NOT read as reordered
//   a removal, never staged by default
//   relabel, both the acronym-expanding and the plain kind
//   an external link surviving intact
//   a site branch outside the menu's scope, dropped entirely
//
// Deliberately NOT here, because a focused unit test says it better:
// the no-orphan insert, the duplicate-link refusal, the blocked-parent add,
// and the unique-residual rename pairing.
const GOLDEN_MENU = 'src/lib/__fixtures__/golden-menu.html'
const GOLDEN_SITE = 'src/lib/__fixtures__/golden-site-index.html'
const golden = () => pipeline(GOLDEN_MENU, GOLDEN_SITE)

describe('golden: a customized menu vs a fresh site index', () => {
  it('consolidates the raw diff into thirteen decisions', () => {
    const { plan } = golden()
    expect(plan.changes.filter(c => c.phase === 'identity')).toHaveLength(5)
    expect(plan.changes.filter(c => c.phase === 'structure')).toHaveLength(6)
    expect(plan.changes.filter(c => c.phase === 'labels')).toHaveLength(2)

    expect(plan.suppressed).toEqual({
      // Alpha and Bravo only looked "moved" because Programs had no URL.
      moveArtifacts: 2,
      // The index links /HQ/News/ twice.
      duplicateLinks: 1,
      // Maps and Rare Books ride along with Special Collections.
      absorbedAdds: 2,
      // "HQ Home" vs the index's "HQ" is this tool's own suffix.
      autoHomeRelabels: 1,
    })
  })

  it('promotes the href-less group instead of adding a second copy', () => {
    const { plan } = golden()
    const promotes = byKind(plan.changes, 'promote')
    expect(promotes).toHaveLength(1)
    expect(promotes[0].kind === 'promote' && promotes[0].menuNode.label).toBe('Programs')
    expect(promotes[0].kind === 'promote' && promotes[0].newHref).toBe(
      'https://example.mil/HQ/Programs/',
    )
    // And the page the index added under it waits on that decision.
    const charlie = byKind(plan.changes, 'add-subtree').find(
      c => c.kind === 'add-subtree' && c.siteNode.label === 'Charlie',
    )!
    expect(charlie.dependsOn).toEqual([promotes[0].id])
  })

  it('reports every URL change, whether or not the page was also renamed', () => {
    const { plan } = golden()
    const renames = byKind(plan.changes, 'url-rename')
    const summary = renames
      .map(c =>
        c.kind === 'url-rename'
          ? `${c.menuNode.label}|${c.confidence}|${c.newHref.replace('https://example.mil', '')}`
          : '',
      )
      .sort()
    expect(summary).toEqual([
      // Paired from a leftover remove + add (Rule B).
      'Emerging Tech|high|/HQ/Research/Emerging-Technology/',
      'Mideast|medium|/HQ/Research/Middle-East/',
      // Matched by label, so the raw diff emitted no entry at all (Rule A2).
      // These are the ones that used to disappear from the review.
      'Parameters|high|/HQ/Research/Parameters/',
      'Polar|medium|/HQ/Library/Polar/',
    ])
  })

  it('offers no label choice on a rename where the label did not change', () => {
    const { plan } = golden()
    const byLabel = new Map(
      byKind(plan.changes, 'url-rename').map(c => [c.kind === 'url-rename' ? c.menuNode.label : '', c]),
    )
    // Same name on both sides — "keep mine" and "take theirs" are the same act.
    expect(byLabel.get('Parameters')!.options.map(o => o.id)).toEqual(['accept', 'skip'])
    expect(byLabel.get('Parameters')!.title).toBe('Parameters has a new address')
    // Genuinely renamed, so the choice is real and defaults to the menu's name.
    expect(byLabel.get('Mideast')!.options.map(o => o.id)).toEqual(['keep-label', 'take-label', 'skip'])
    expect(byLabel.get('Mideast')!.defaultOptionId).toBe('keep-label')
  })

  it('separates a page that moved from a page that merely changed address', () => {
    const { plan } = golden()
    const moves = byKind(plan.changes, 'move')
    // Polar changed BOTH: identity fixes the address, structure re-parents it.
    expect(moves).toHaveLength(1)
    expect(moves[0].kind === 'move' && moves[0].menuNode.label).toBe('Polar')
    expect(moves[0].kind === 'move' && moves[0].toMenuParentLabel).toBe('Library')
    // Students and Alumni sit under an href-less "Audiences" heading in the
    // menu and directly under HQ in the index. That is not a move.
    expect(moves.some(c => c.kind === 'move' && c.menuNode.label === 'Students')).toBe(false)
  })

  it('reports the one section whose siblings are in a different order', () => {
    const { plan } = golden()
    const reorders = byKind(plan.changes, 'reorder')
    expect(reorders).toHaveLength(1)
    const r = reorders[0]
    expect(r.kind === 'reorder' && r.parentLabel).toBe('Library')
    expect(r.kind === 'reorder' && r.movedLabels).toEqual(['Archives'])
    // Polar is arriving here by a move and Special Collections by an add, so
    // neither is a participant — only the two pages already sitting here are.
    expect(r.kind === 'reorder' && r.toOrderLabels).toEqual(['Journals', 'Archives'])
    // "Audiences" has no counterpart in the index, so its children are never
    // compared. This is the false positive a raw index comparison produces.
    expect(reorders.some(c => c.kind === 'reorder' && c.parentLabel === 'Audiences')).toBe(false)
    expect(reorders.some(c => c.kind === 'reorder' && c.parentMenuNodeId === null)).toBe(false)
  })

  it('leaves the order alone unless the reorder is accepted', () => {
    const { menuForest, rootId, plan } = golden()
    const libraryLabels = (forest: SitemapNode[]) =>
      forest[0].children.find(c => c.label === 'Library')!.children.map(c => c.label)

    // Everything else in the plan accepted, the reorder left at its default.
    // Your order stands, and what arrives anchors inside it — the index has
    // Polar, then Special Collections, after Archives, so that is where they go.
    const kept = libraryLabels(applyPlan(menuForest, plan, defaultDecisions(plan), { rootId }).forest)
    expect(kept).toEqual(['Archives', 'Polar', 'Special Collections', 'Journals'])

    const r = plan.changes.find(c => c.kind === 'reorder')!
    const result = applyPlan(menuForest, plan, { ...defaultDecisions(plan), [r.id]: 'take-order' }, {
      rootId,
    })
    expect(result.blocked).toHaveLength(0)
    // The index's order exactly. A page arriving by a move is placed the way
    // an added page is, so nothing is left for a second paste to reorder.
    expect(libraryLabels(result.forest)).toEqual([
      'Journals',
      'Archives',
      'Polar',
      'Special Collections',
    ])
  })

  it('adds only the genuinely new branches, never a second link to a known page', () => {
    const { plan } = golden()
    const summary = byKind(plan.changes, 'add-subtree')
      .map(c => (c.kind === 'add-subtree' ? `${c.siteNode.label}+${c.descendantCount}` : ''))
      .sort()
    expect(summary).toEqual(['Charlie+0', 'Directory+0', 'Special Collections+2'])
    // The index's second /HQ/News/ link never becomes an add, and the whole
    // out-of-scope "Other Division" branch is filtered out before diffing.
    expect(summary.some(s => s.startsWith('News'))).toBe(false)
    expect(summary.some(s => s.startsWith('Staff') || s.startsWith('Contact'))).toBe(false)
  })

  it('never stages a removal, and keeps the menu label on every relabel', () => {
    const { plan } = golden()
    const removes = byKind(plan.changes, 'remove')
    expect(removes).toHaveLength(1)
    expect(removes[0].kind === 'remove' && removes[0].menuNode.label).toBe('Legacy Report Archive')
    expect(removes[0].defaultOptionId).toBe('skip')

    const labels = byKind(plan.changes, 'relabel')
    expect(labels.every(c => c.defaultOptionId === 'keep')).toBe(true)
    const expanding = new Map(
      labels.map(c => [
        c.kind === 'relabel' ? c.menuNode.label : '',
        c.kind === 'relabel' ? c.menuLabelExpandsSite : false,
      ]),
    )
    expect(expanding.get('Research and Analysis Directorate (RAD)')).toBe(true)
    expect(expanding.get('Journals')).toBe(false)
    // "HQ Home" → "HQ" is the tool's own suffix and must never be offered.
    expect(labels.some(c => c.kind === 'relabel' && c.menuNode.label === 'HQ Home')).toBe(false)
  })

  it('applies the defaults cleanly and loses nothing', () => {
    const { menuForest, rootId, plan } = golden()
    const before = selectSubtree(menuForest, rootId!)
    const result = applyPlan(menuForest, plan, defaultDecisions(plan), {
      rootId,
      menuSiteUrl: '/',
    })
    expect(result.blocked).toEqual([])
    const after = selectSubtree(result.forest, rootId!)

    // The four URL changes landed, rebased to the menu's root-relative form,
    // and every page kept the name the user gave it.
    const parameters = findNodeByLabel(after, 'Parameters')!
    expect(parameters.href).toBe('/HQ/Research/Parameters/')
    expect(findNodeByHref(after, '/HQ/Research/Reports/Parameters/')).toBeNull()
    expect(findNodeByLabel(after, 'Mideast')!.href).toBe('/HQ/Research/Middle-East/')
    expect(findNodeByLabel(after, 'Emerging Tech')!.href).toBe(
      '/HQ/Research/Emerging-Technology/',
    )

    // Polar took both changes: new address AND a new parent.
    const library = findNodeByLabel(after, 'Library')!
    const polar = library.children.find(c => c.label === 'Polar')!
    expect(polar.href).toBe('/HQ/Library/Polar/')

    // Promote kept the heading's own children rather than replacing them.
    const programs = findNodeByLabel(after, 'Programs')!
    expect(programs.href).toBe('/HQ/Programs/')
    expect(programs.children.map(c => c.label)).toEqual(['Alpha', 'Bravo', 'Charlie'])

    // The off-site link keeps its host — rebasing would have broken it.
    const partner = findNodeByLabel(after, 'Partner Site')!
    expect(partner.href).toBe('https://partner.example.org/')
    expect(partner.external).toBe(true)

    // Nothing was dropped, and the removal was not staged. Exactly five nodes
    // arrive: Charlie, Directory, Special Collections and its two children.
    // Polar was re-used in place, not removed and re-added.
    expect(findNodeByLabel(after, 'Legacy Report Archive')).not.toBeNull()
    expect(nodeCount(before)).toBe(18)
    expect(nodeCount(after)).toBe(23)

    // And the result cannot break "you are here".
    expect(findDuplicateLinks(after).filter(g => g.severity === 'error')).toEqual([])
  })

  it('round-trips through the generator without structural loss', () => {
    const { menuForest, rootId, plan } = golden()
    const result = applyPlan(menuForest, plan, defaultDecisions(plan), {
      rootId,
      menuSiteUrl: '/',
    })
    const applied = selectSubtree(result.forest, rootId!)
    const html = generateSidenavHtml(applied, { rootMode: 'sibling' })
    const reparsed = parseSitemapHtml(html)
    expect(reparsed.pageCount).toBe(nodeCount(applied))
  })
})

// ── Invariant smoke test over whatever is in example/ ───────────────────────

// example/ holds real pastes the maintainer is working with, not engineered
// fixtures — its contents change without notice, so asserting on counts or
// labels here would only produce false failures. What IS worth checking is
// that applyPlan's invariants survive contact with real-world markup.
const REAL_MENU = 'example/old menu.html'
const REAL_SITE = 'example/site index.html'
const haveRealFixtures = existsSync(REAL_MENU) && existsSync(REAL_SITE)

describe.skipIf(!haveRealFixtures)('invariants against the working example files', () => {
  it('builds and applies a plan without losing a node or duplicating a link', () => {
    const { menuForest, rootId, plan } = pipeline(REAL_MENU, REAL_SITE)
    expect(plan.changes.length).toBeGreaterThan(0)

    const before = selectSubtree(menuForest, rootId!)
    const errorsBefore = findDuplicateLinks(before).filter(g => g.severity === 'error').length

    // applyPlan throws if a node vanishes that no accepted change removed.
    const result = applyPlan(menuForest, plan, defaultDecisions(plan), {
      rootId,
      menuSiteUrl: '/',
    })
    const after = selectSubtree(result.forest, rootId!)

    // No removal is staged by default, so nothing may shrink.
    expect(nodeCount(after)).toBeGreaterThanOrEqual(nodeCount(before))
    expect(findDuplicateLinks(after).filter(g => g.severity === 'error').length).toBeLessThanOrEqual(
      errorsBefore,
    )
    // Whatever the plan refused, it refused with a reason rather than guessing.
    for (const b of result.blocked) expect(b.reason).toBeTruthy()
  })

  // Reorders are off by default, so the run above never exercises one. Turning
  // them all on is the interesting case: it is the only change kind that
  // rewrites sibling arrays wholesale.
  it('survives accepting every reorder', () => {
    const { menuForest, rootId, plan } = pipeline(REAL_MENU, REAL_SITE)
    const decisions: Decisions = { ...defaultDecisions(plan) }
    for (const c of plan.changes) if (c.kind === 'reorder') decisions[c.id] = 'take-order'

    const before = selectSubtree(menuForest, rootId!)
    const result = applyPlan(menuForest, plan, decisions, { rootId, menuSiteUrl: '/' })
    const after = selectSubtree(result.forest, rootId!)

    // A reorder is a permutation, so it can neither lose a node nor create a
    // second link to a page that was only linked once.
    expect(nodeCount(after)).toBeGreaterThanOrEqual(nodeCount(before))
    expect(findDuplicateLinks(after).filter(g => g.severity === 'error')).toHaveLength(0)
    for (const b of result.blocked) expect(b.reason).toBeTruthy()
  })
})


function findNodeByLabel(roots: SitemapNode[], label: string): SitemapNode | null {
  for (const r of roots) {
    if (r.label === label) return r
    const hit = findNodeByLabel(r.children, label)
    if (hit) return hit
  }
  return null
}

function findNodeByHref(roots: SitemapNode[], href: string): SitemapNode | null {
  for (const r of roots) {
    if (r.href === href) return r
    const hit = findNodeByHref(r.children, href)
    if (hit) return hit
  }
  return null
}

// ── Disabled pages (DNN renders them as href="javascript:void()") ───────────

describe('disabled items in the site index', () => {
  const site = () => [
    n('s-root', '/usancoa/', 'USANCOA', [
      cat('s-dept', 'Departments', [
        n('s-d1', '/usancoa/departments/a/', 'Dept A', [n('s-d1a', '/usancoa/departments/a/x/', 'X')]),
        n('s-d2', '/usancoa/departments/b/', 'Dept B'),
      ]),
      n('s-about', '/usancoa/about/', 'About'),
    ]),
  ]

  it('parses a javascript:void() parent as an href-less node that keeps its children', () => {
    const { forest } = parseSitemapHtml(
      '<ul><li><a href="javascript:void()">Departments</a><ul><li><a href="/a/">A</a></li></ul></li></ul>',
    )
    expect(forest[0].href).toBe('')
    expect(forest[0].label).toBe('Departments')
    expect(forest[0].children.map(c => c.label)).toEqual(['A'])
  })

  it('a menu page that became disabled is one demote, not a remove plus descendant moves', () => {
    const menu = [
      n('m-root', '/usancoa/', 'USANCOA', [
        n('m-dept', '/usancoa/departments/', 'Departments', [
          n('m-d1', '/usancoa/departments/a/', 'Dept A', [n('m-d1a', '/usancoa/departments/a/x/', 'X')]),
          n('m-d2', '/usancoa/departments/b/', 'Dept B'),
        ]),
        n('m-about', '/usancoa/about/', 'About'),
      ]),
    ]
    const plan = buildMergePlan(menu, site(), { rootId: 'm-root' })
    expect(kinds(plan.changes)).toEqual(['demote'])
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'm-root' })
    expect(result.blocked).toEqual([])
    const dept = findNode(result.forest, 'm-dept')!
    expect(dept.href).toBe('')
    expect(dept.children.map(c => c.id)).toEqual(['m-d1', 'm-d2'])
  })

  it('a menu that already has the disabled item as a heading reports nothing', () => {
    const menu = [
      n('m-root', '/usancoa/', 'USANCOA', [
        cat('m-dept', 'Departments', [
          n('m-d1', '/usancoa/departments/a/', 'Dept A', [n('m-d1a', '/usancoa/departments/a/x/', 'X')]),
          n('m-d2', '/usancoa/departments/b/', 'Dept B'),
        ]),
        n('m-about', '/usancoa/about/', 'About'),
      ]),
    ]
    expect(buildMergePlan(menu, site(), { rootId: 'm-root' }).changes).toEqual([])
  })

  it('a missing disabled item is added as a heading with its pages, not flattened', () => {
    const menu = [n('m-root', '/usancoa/', 'USANCOA', [n('m-about', '/usancoa/about/', 'About')])]
    const plan = buildMergePlan(menu, site(), { rootId: 'm-root' })
    const adds = byKind(plan.changes, 'add-subtree')
    expect(adds).toHaveLength(1)
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'm-root' })
    expect(result.blocked).toEqual([])
    const root = findNode(result.forest, 'm-root')!
    expect(root.children.map(c => c.label)).toEqual(['Departments', 'About'])
    expect(root.children[0].href).toBe('')
    expect(root.children[0].children.map(c => c.label)).toEqual(['Dept A', 'Dept B'])
  })

  const acadSite = (smcHref: string, smcLabel: string) => [
    n('s-root', '/usancoa/', 'USANCOA', [
      cat('s-acad', 'Academics', [
        n('s-dir', '/usancoa/academics/directory/', 'Directory'),
        n('s-smc', smcHref, smcLabel, [n('s-rs', smcHref + 'resident-students/', 'Resident Students')]),
      ]),
      n('s-about', '/usancoa/about/', 'About'),
    ]),
  ]

  it('a renamed page under a shared disabled heading stays under it', () => {
    const menu = [
      n('m-root', '/usancoa/', 'USANCOA', [
        cat('m-acad', 'Academics', [
          n('m-dir', '/usancoa/academics/directory/', 'Directory'),
          n('m-smc', '/usancoa/academics/smc-old/', 'Sergeants Major Course (SMC)', [
            n('m-rs', '/usancoa/academics/smc-old/resident-students/', 'Resident Students'),
          ]),
        ]),
        n('m-about', '/usancoa/about/', 'About'),
      ]),
    ]
    const plan = buildMergePlan(menu, acadSite('/usancoa/academics/smc/', 'Sergeants Major Course'), { rootId: 'm-root' })
    expect(byKind(plan.changes, 'add-subtree')).toEqual([])
    expect(byKind(plan.changes, 'remove')).toEqual([])
    expect(byKind(plan.changes, 'move')).toEqual([])
    const renames = byKind(plan.changes, 'url-rename') as Array<MergeChange & { kind: 'url-rename' }>
    expect(renames.map(c => c.menuNode.id).sort()).toEqual(['m-rs', 'm-smc'])
    // The child moved only because its parent's URL did.
    expect(renames.find(c => c.menuNode.id === 'm-rs')!.confidence).toBe('high')
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'm-root' })
    expect(result.blocked).toEqual([])
    expect(findNode(result.forest, 'm-acad')!.children.map(c => c.id)).toEqual(['m-dir', 'm-smc'])
  })

  it('a page sitting outside a disabled heading the index puts it in is moved back', () => {
    const menu = [
      n('m-root', '/usancoa/', 'USANCOA', [
        cat('m-acad', 'Academics', [n('m-dir', '/usancoa/academics/directory/', 'Directory')]),
        n('m-about', '/usancoa/about/', 'About'),
        n('m-smc', '/usancoa/academics/smc/', 'Sergeants Major Course', [
          n('m-rs', '/usancoa/academics/smc/resident-students/', 'Resident Students'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, acadSite('/usancoa/academics/smc/', 'Sergeants Major Course'), { rootId: 'm-root' })
    expect(kinds(plan.changes)).toEqual(['move'])
    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'm-root' })
    expect(result.blocked).toEqual([])
    expect(findNode(result.forest, 'm-acad')!.children.map(c => c.id)).toEqual(['m-dir', 'm-smc'])
  })

  it('a missing page under a shared disabled heading is added inside it', () => {
    const menu = [
      n('m-root', '/usancoa/', 'USANCOA', [
        cat('m-acad', 'Academics', [n('m-dir', '/usancoa/academics/directory/', 'Directory')]),
        n('m-about', '/usancoa/about/', 'About'),
      ]),
    ]
    const plan = buildMergePlan(menu, acadSite('/usancoa/academics/smc/', 'Sergeants Major Course'), { rootId: 'm-root' })
    const adds = byKind(plan.changes, 'add-subtree') as Array<MergeChange & { kind: 'add-subtree' }>
    expect(adds.map(a => a.parentMenuNodeId)).toEqual(['m-acad'])
  })
})

// ── Renames under menu-only and renamed headings ────────────────────────────

// USANCOA, Dec 2026: the href-less "Departments" heading became "Directorates",
// every page under it moved from /departments/ to /directorates/, and two of
// them were renamed as well. Rule B compared a removal's LITERAL parent (the
// menu-only heading) against an add's RESOLVED parent (the linked page above
// it), so those two could never pair — leaving blocked moves for their
// children, an add refused for duplicate links, and the old URLs in the menu.
describe('buildMergePlan — renames under a heading', () => {
  const menu = () => [
    n('root', '/u/', 'U Home', [
      cat('dept', 'Departments', [
        n('dte', '/u/departments/department-of-training/', 'Department of Training', [
          n('fac', '/u/departments/department-of-training/faculty/', 'Faculty'),
          n('dc', '/u/departments/department-of-training/contact/', 'Contact Us'),
        ]),
        n('res', '/u/departments/reserve-office/', 'Reserve Office'),
        n('imso', '/u/departments/imso/', 'IMSO'),
        n('qa', '/u/departments/the-u-quality-office/', 'The U Quality Office'),
      ]),
    ]),
  ]
  const site = (heading = 'Directorates') => [
    n('sroot', '/u/', 'U', [
      cat('sdir', heading, [
        n('sdte', '/u/directorates/directorate-of-training/', 'Directorate of Training', [
          n('sfac', '/u/directorates/directorate-of-training/faculty/', 'Faculty'),
          n('sdc', '/u/directorates/directorate-of-training/contact/', 'Contact Us'),
        ]),
        n('sres', '/u/directorates/reserve-office/', 'Reserve Office'),
        n('simso', '/u/directorates/imso/', 'IMSO'),
        n('sqa', '/u/directorates/quality-office/', 'Quality Office'),
      ]),
    ]),
  ]
  const renamePairs = (changes: MergeChange[]) =>
    new Map(
      byKind(changes, 'url-rename').map(c =>
        c.kind === 'url-rename' ? [c.menuNode.id, c.siteNode.id] : ['', ''],
      ),
    )

  it('pairs pages renamed under a heading that was renamed too', () => {
    const plan = buildMergePlan(menu(), site(), { rootId: 'root' })
    const pairs = renamePairs(plan.changes)
    expect(pairs.get('dte')).toBe('sdte')
    expect(pairs.get('qa')).toBe('sqa')
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)
    expect(byKind(plan.changes, 'remove')).toHaveLength(0)
    expect(byKind(plan.changes, 'move')).toHaveLength(0)
    expect(plan.changes.filter(c => c.blockedReason)).toHaveLength(0)
  })

  it('offers the heading rename as a relabel that keeps your name by default', () => {
    const plan = buildMergePlan(menu(), site(), { rootId: 'root' })
    const relabel = plan.changes.find(c => c.id === 'relabel-heading:dept')!
    expect(relabel.kind).toBe('relabel')
    expect(relabel.title).toBe('Departments → Directorates')
    expect(relabel.defaultOptionId).toBe('keep')
    const taken = applyPlan(menu(), plan, { ...defaultDecisions(plan), [relabel.id]: 'take' }, { rootId: 'root' })
    expect(findNode(taken.forest, 'dept')!.label).toBe('Directorates')
  })

  it('applies cleanly: every page keeps its slot and gets its new address', () => {
    const plan = buildMergePlan(menu(), site(), { rootId: 'root' })
    const result = applyPlan(menu(), plan, defaultDecisions(plan), { rootId: 'root' })
    expect(result.blocked).toEqual([])
    const dept = findNode(result.forest, 'dept')!
    expect(dept.children.map(c => c.id)).toEqual(['dte', 'res', 'imso', 'qa'])
    expect(findNode(result.forest, 'dte')!.href).toBe('/u/directorates/directorate-of-training/')
    expect(findNode(result.forest, 'dte')!.label).toBe('Department of Training')
    expect(findNode(result.forest, 'fac')!.href).toBe('/u/directorates/directorate-of-training/faculty/')
    expect(findNode(result.forest, 'qa')!.href).toBe('/u/directorates/quality-office/')
    expect(findDuplicateLinks(result.forest)).toEqual([])
  })

  it('pairs them when the heading kept its name', () => {
    const plan = buildMergePlan(menu(), site('Departments'), { rootId: 'root' })
    expect(renamePairs(plan.changes).get('dte')).toBe('sdte')
    expect(plan.changes.some(c => c.id.startsWith('relabel-heading:'))).toBe(false)
  })

  it('pairs them when the heading is only in the menu', () => {
    const flat = site()
    flat[0].children = flat[0].children[0].children
    const plan = buildMergePlan(menu(), flat, { rootId: 'root' })
    const pairs = renamePairs(plan.changes)
    expect(pairs.get('dte')).toBe('sdte')
    expect(pairs.get('qa')).toBe('sqa')
    expect(plan.changes.filter(c => c.blockedReason)).toHaveLength(0)
  })

  it('does not pair a heading on a single shared page', () => {
    const m = [n('root', '/u/', 'U', [cat('h', 'Offices', [n('a', '/u/a/', 'A'), n('b', '/u/b/', 'B')])])]
    const s = [n('sroot', '/u/', 'U', [cat('sh', 'Units', [n('sa', '/u/a/', 'A')]), n('sb', '/u/b/', 'B')])]
    const plan = buildMergePlan(m, s, { rootId: 'root' })
    expect(plan.changes.some(c => c.id.startsWith('relabel-heading:'))).toBe(false)
  })
})

describe('buildMergePlan — sub-pages as rename evidence', () => {
  it('pairs a page renamed beyond recognition and moved, by its sub-pages', () => {
    const menu = [
      n('root', '/r/', 'R', [
        n('a', '/r/a/', 'A', [
          n('old', '/r/a/dept-tne/', 'Dept. of T&E', [
            n('k1', '/r/a/dept-tne/one/', 'One'),
            n('k2', '/r/a/dept-tne/two/', 'Two'),
          ]),
        ]),
        n('b', '/r/b/', 'B'),
      ]),
    ]
    const site = [
      n('sroot', '/r/', 'R', [
        n('sa', '/r/a/', 'A'),
        n('sb', '/r/b/', 'B', [
          n('new', '/r/b/academic-operations/', 'Academic Operations', [
            n('s1', '/r/b/academic-operations/one/', 'One'),
            n('s2', '/r/b/academic-operations/two/', 'Two'),
          ]),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'root' })
    const rename = plan.changes.find(c => c.id === 'rename-url:old')!
    expect(rename.kind === 'url-rename' && rename.siteNode.id).toBe('new')
    expect(rename.kind === 'url-rename' && rename.confidence).toBe('medium')
    const move = plan.changes.find(c => c.id === 'move:old')!
    expect(move.kind === 'move' && move.toMenuParentId).toBe('b')
    expect(move.dependsOn).toContain('rename-url:old')
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(0)

    const result = applyPlan(menu, plan, defaultDecisions(plan), { rootId: 'root' })
    expect(result.blocked).toEqual([])
    expect(findNode(result.forest, 'b')!.children.map(c => c.id)).toEqual(['old'])
    expect(findNode(result.forest, 'k1')!.href).toBe('/r/b/academic-operations/one/')
  })

  it('lets sub-pages decide between two same-parent candidates', () => {
    const menu = [
      n('p', '/p/', 'P', [
        n('r1', '/p/x1/', 'Alpha', [n('k1', '/p/x1/one/', 'One'), n('k2', '/p/x1/two/', 'Two')]),
        n('r2', '/p/x2/', 'Beta'),
      ]),
    ]
    const site = [
      n('sp', '/p/', 'P', [
        n('a1', '/p/y1/', 'Alphabet'),
        n('a2', '/p/y2/', 'Gamma', [n('s1', '/p/y2/one/', 'One'), n('s2', '/p/y2/two/', 'Two')]),
      ]),
    ]
    const plan = buildMergePlan(menu, site)
    const r1 = plan.changes.find(c => c.id === 'rename-url:r1')!
    expect(r1.kind === 'url-rename' && r1.siteNode.id).toBe('a2')
  })

  it('resolves a new child of a renamed page under that page', () => {
    const menu = [n('p', '/p/', 'P', [n('old', '/p/old-name/', 'Old Name')])]
    const site = [
      n('sp', '/p/', 'P', [n('new', '/p/old-name-v2/', 'Old Name V2', [n('kid', '/p/old-name-v2/kid/', 'Kid')])]),
    ]
    const plan = buildMergePlan(menu, site)
    const add = byKind(plan.changes, 'add-subtree')[0]
    expect(add.kind === 'add-subtree' && add.parentMenuNodeId).toBe('old')
    expect(add.dependsOn).toEqual(['rename-url:old'])
    expect(add.blockedReason).toBeUndefined()
  })
})

describe('buildMergePlan — manual pairs', () => {
  const menu = () => [
    n('root', '/r/', 'R', [
      n('a', '/r/a/', 'A', [n('old', '/r/a/xyzzy/', 'Xyzzy'), n('old2', '/r/a/plugh/', 'Plugh')]),
      n('b', '/r/b/', 'B'),
    ]),
  ]
  const site = () => [
    n('sroot', '/r/', 'R', [
      n('sa', '/r/a/', 'A', [n('sq', '/r/a/quux/', 'Quux'), n('sf', '/r/a/frob/', 'Frob')]),
      n('sb', '/r/b/', 'B', [n('new', '/r/b/totally-different/', 'Totally Different')]),
    ]),
  ]

  it('leaves unrelated pages unpaired without a manual pair', () => {
    const plan = buildMergePlan(menu(), site(), { rootId: 'root' })
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(byKind(plan.changes, 'remove')).toHaveLength(2)
    expect(byKind(plan.changes, 'add-subtree')).toHaveLength(3)
  })

  it('turns a manual pair into a rename, plus a move when the parent differs', () => {
    const plan = buildMergePlan(menu(), site(), {
      rootId: 'root',
      manualPairs: [{ menuNodeId: 'old', siteHref: '/r/b/totally-different' }],
    })
    const rename = plan.changes.find(c => c.id === 'rename-url:old')!
    expect(rename.kind === 'url-rename' && rename.manual).toBe(true)
    expect(rename.options.map(o => o.id)).not.toContain('split')
    const move = plan.changes.find(c => c.id === 'move:old')!
    expect(move.kind === 'move' && move.toMenuParentId).toBe('b')

    const result = applyPlan(menu(), plan, defaultDecisions(plan), { rootId: 'root' })
    expect(result.blocked).toEqual([])
    const moved = findNode(result.forest, 'old')!
    expect(moved.href).toBe('/r/b/totally-different/')
    expect(moved.label).toBe('Xyzzy')
    expect(findNode(result.forest, 'b')!.children.map(c => c.id)).toEqual(['old'])
  })

  it('takes precedence over automatic pairing', () => {
    const plan = buildMergePlan(menu(), site(), {
      rootId: 'root',
      manualPairs: [{ menuNodeId: 'old', siteHref: '/r/a/frob' }],
    })
    const rename = plan.changes.find(c => c.id === 'rename-url:old')!
    expect(rename.kind === 'url-rename' && rename.siteNode.id).toBe('sf')
    // The leftover one-and-one under A is offered, not connected: nothing
    // about "Plugh" and "Quux" says they are the same page.
    expect(plan.changes.find(c => c.id === 'rename-url:old2')).toBeUndefined()
    expect(plan.suggestedPairs.map(p => `${p.menuNode.id}>${p.siteNode.id}`)).toEqual(['old2>sq'])
  })

  it('ignores a pair whose pages are no longer in the plan', () => {
    const plan = buildMergePlan(menu(), site(), {
      rootId: 'root',
      manualPairs: [{ menuNodeId: 'gone', siteHref: '/r/b/totally-different' }],
    })
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
  })
})

describe('buildMergePlan — rejected pairs', () => {
  it('splits a same-name pair the user said is two different pages', () => {
    const menu = [n('r', '/r/', 'R', [n('a', '/r/a/', 'A', [n('x', '/r/a/contact/', 'Contact')])])]
    const site = [n('sr', '/r/', 'R', [n('sa', '/r/a/', 'A', [n('sx', '/r/a/contact-us/', 'Contact')])])]
    const auto = buildMergePlan(menu, site, { rootId: 'r' })
    expect(auto.changes.map(c => c.id)).toEqual(['rename-url:x'])

    const plan = buildMergePlan(menu, site, {
      rootId: 'r',
      rejectedPairs: [{ menuNodeId: 'x', siteHref: '/r/a/contact-us' }],
    })
    expect(kinds(plan.changes).sort()).toEqual(['add-subtree', 'remove'])
    expect(plan.suggestedPairs).toEqual([])
  })

  it('stops a name match from pairing, and stops suggesting it', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/mideast/', 'Mideast')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/middle-east/', 'Middle East')])]
    expect(byKind(buildMergePlan(menu, site).changes, 'url-rename')).toHaveLength(1)
    const plan = buildMergePlan(menu, site, {
      rejectedPairs: [{ menuNodeId: 'old', siteHref: '/f/middle-east' }],
    })
    expect(byKind(plan.changes, 'url-rename')).toHaveLength(0)
    expect(plan.suggestedPairs).toEqual([])
  })

  it('still lets the user pair it by hand', () => {
    const menu = [n('p', '/f/', 'F', [n('old', '/f/mideast/', 'Mideast')])]
    const site = [n('sp', '/f/', 'F', [n('new', '/f/middle-east/', 'Middle East')])]
    const pair = { menuNodeId: 'old', siteHref: '/f/middle-east' }
    const plan = buildMergePlan(menu, site, { rejectedPairs: [pair], manualPairs: [pair] })
    expect(plan.changes.map(c => c.id)).toEqual(['rename-url:old'])
  })
})

// ── One paste is enough ─────────────────────────────────────────────────────
//
// Each case here once needed the site index pasted a second time before the
// menu caught up: the first pass left changes blocked, applied them against
// the wrong parent, or missed them. The check is the same throughout — accept
// everything, apply, plan again, and nothing structural is left.

function takeAll(plan: ReturnType<typeof buildMergePlan>): Decisions {
  const d: Decisions = {}
  for (const c of plan.changes) {
    const pick =
      ['take', 'take-order', 'accept'].map(id => c.options.find(o => o.id === id)).find(Boolean) ??
      c.options.find(o => !o.isSkip) ??
      c.options[0]
    d[c.id] = pick.id
  }
  return d
}
function onePass(menu: SitemapNode[], site: SitemapNode[], rootId = 'm-root') {
  const plan = buildMergePlan(menu, site, { rootId })
  const result = applyPlan(menu, plan, takeAll(plan), { rootId })
  const again = buildMergePlan(result.forest, site, { rootId })
  return { plan, result, again: again.changes.filter(c => c.kind !== 'relabel') }
}
function childLabels(forest: SitemapNode[], label: string): string[] {
  const find = (ns: SitemapNode[]): SitemapNode | undefined => {
    for (const x of ns) {
      if (x.label === label) return x
      const r = find(x.children)
      if (r) return r
    }
  }
  return find(forest)?.children.map(c => c.label) ?? []
}

describe('one paste is enough', () => {
  it('inserts a new page above pages the menu already has, and moves them under it', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        n('m-k', '/r/kilo/', 'Kilo', [
          n('m-b', '/r/kilo/bravo/', 'Bravo'),
          n('m-i', '/r/kilo/india/', 'India', [n('m-g', '/r/kilo/india/golf/', 'Golf')]),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        n('s-k', '/r/kilo/', 'Kilo', [
          n('s-m', '/r/kilo/mike/', 'Mike', [
            n('s-b', '/r/kilo/mike/bravo/', 'Bravo'),
            n('s-i', '/r/kilo/mike/india/', 'India', [n('s-g', '/r/kilo/mike/india/golf/', 'Golf')]),
            n('s-n', '/r/kilo/mike/new/', 'New'),
          ]),
        ]),
      ]),
    ]
    const { plan, result, again } = onePass(menu, site)
    const add = plan.changes.find(c => c.kind === 'add-subtree')!
    expect(add.kind === 'add-subtree' && add.descendantCount).toBe(1) // only "New" is copied
    expect(add.kind === 'add-subtree' && add.adoptedCount).toBe(2)
    expect(add.blockedReason).toBeUndefined()
    const moves = byKind(plan.changes, 'move')
    expect(moves.map(m => m.kind === 'move' && m.menuNode.label).sort()).toEqual(['Bravo', 'India'])
    expect(moves.every(m => m.dependsOn.includes(add.id) && !m.blockedReason)).toBe(true)

    expect(result.blocked).toEqual([])
    expect(childLabels(result.forest, 'Kilo')).toEqual(['Mike'])
    expect(childLabels(result.forest, 'Mike')).toEqual(['Bravo', 'India', 'New'])
    expect(childLabels(result.forest, 'India')).toEqual(['Golf'])
    expect(findDuplicateLinks(result.forest)).toEqual([])
    expect(again).toEqual([])
  })

  it('moves a grouping of yours whole when every page in it goes to one place', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        n('m-k', '/r/kilo/', 'Kilo', [
          cat('m-l', 'My Group', [
            n('m-b', '/r/kilo/bravo/', 'Bravo'),
            n('m-i', '/r/kilo/india/', 'India'),
          ]),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        n('s-k', '/r/kilo/', 'Kilo', [
          n('s-m', '/r/kilo/mike/', 'Mike', [
            n('s-b', '/r/kilo/mike/bravo/', 'Bravo'),
            n('s-i', '/r/kilo/mike/india/', 'India'),
          ]),
        ]),
      ]),
    ]
    const { plan, result, again } = onePass(menu, site)
    const moves = byKind(plan.changes, 'move')
    expect(moves.map(m => m.kind === 'move' && m.menuNode.label)).toEqual(['My Group'])
    expect(childLabels(result.forest, 'Mike')).toEqual(['My Group'])
    expect(childLabels(result.forest, 'My Group')).toEqual(['Bravo', 'India'])
    expect(again).toEqual([])
  })

  it('promotes the heading the new page is, not a heading nested inside it', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        cat('m-a', 'Alpha', [
          n('m-u', '/r/alpha/uniform/', 'Uniform'),
          cat('m-z', 'Zulu', [
            n('m-w', '/r/alpha/zulu/whiskey/', 'Whiskey'),
            n('m-x', '/r/alpha/zulu/xray/', 'Xray'),
          ]),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        n('s-a', '/r/alpha/', 'Alpha', [
          n('s-u', '/r/alpha/uniform/', 'Uniform'),
          cat('s-z', 'Zulu', [
            n('s-w', '/r/alpha/zulu/whiskey/', 'Whiskey'),
            n('s-x', '/r/alpha/zulu/xray/', 'Xray'),
          ]),
        ]),
      ]),
    ]
    const { plan, result, again } = onePass(menu, site)
    expect(plan.changes.map(c => c.id)).toEqual(['promote:m-a'])
    expect(childLabels(result.forest, 'Zulu')).toEqual(['Whiskey', 'Xray'])
    expect(again).toEqual([])
  })

  it('moves a page into a disabled heading both trees have', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        cat('m-a', 'Archive', []),
        n('m-p', '/r/papa/', 'Papa', [
          n('m-f', '/r/papa/foxtrot/', 'Foxtrot', [n('m-c', '/r/papa/foxtrot/charlie/', 'Charlie')]),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        cat('s-a', 'Archive', [
          n('s-f', '/r/archive/foxtrot/', 'Foxtrot', [n('s-c', '/r/archive/foxtrot/charlie/', 'Charlie')]),
        ]),
        n('s-p', '/r/papa/', 'Papa'),
      ]),
    ]
    const { result, again } = onePass(menu, site)
    expect(childLabels(result.forest, 'Archive')).toEqual(['Foxtrot'])
    expect(childLabels(result.forest, 'Papa')).toEqual([])
    expect(again).toEqual([])
  })

  it('reads a page that was disabled and renamed at once as a demote, not a removal', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        n('m-k', '/r/kilo/', 'Kilo', [
          n('m-a', '/r/kilo/alpha/', 'Alpha'),
          n('m-b', '/r/kilo/bravo/', 'Bravo'),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        cat('s-k', 'Kilo Office', [
          n('s-a', '/r/kilo/alpha/', 'Alpha'),
          n('s-b', '/r/kilo/bravo/', 'Bravo'),
        ]),
      ]),
    ]
    const plan = buildMergePlan(menu, site, { rootId: 'm-root' })
    expect(plan.changes.map(c => c.id).sort()).toEqual(['demote:m-k', 'relabel-heading:m-k'])
    const relabel = plan.changes.find(c => c.id === 'relabel-heading:m-k')!
    expect(relabel.defaultOptionId).toBe('keep')
  })

  it('applies removals last, so a page moving out of a removed page survives', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        n('m-a', '/r/alpha/', 'Alpha'),
        n('m-s', '/r/sierra/', 'Sierra', [n('m-j', '/r/sierra/juliet/', 'Juliet')]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        n('s-a', '/r/alpha/', 'Alpha', [n('s-j', '/r/alpha/juliet/', 'Juliet')]),
      ]),
    ]
    const { plan, result, again } = onePass(menu, site)
    // Plan order is unchanged: the review still reads top to bottom.
    expect(plan.changes.findIndex(c => c.kind === 'remove')).toBeLessThan(
      plan.changes.findIndex(c => c.kind === 'move'),
    )
    expect(result.blocked).toEqual([])
    expect(childLabels(result.forest, 'Alpha')).toEqual(['Juliet'])
    expect(childLabels(result.forest, 'R')).toEqual(['Alpha'])
    expect(again).toEqual([])
  })

  it('counts a renamed page as a sibling when checking order', () => {
    const menu = [
      n('m-root', '/r/', 'R', [
        n('m-k', '/r/kilo/', 'Kilo', [
          n('m-a', '/r/kilo/alpha/', 'Alpha'),
          n('m-b', '/r/kilo/bravo/', 'Bravo'),
          n('m-e', '/r/kilo/echo/', 'Echo'),
        ]),
      ]),
    ]
    const site = [
      n('s-root', '/r/', 'R', [
        n('s-k', '/r/kilo/', 'Kilo', [
          n('s-a', '/r/kilo/alpha/', 'Alpha'),
          n('s-e', '/r/kilo/echo/', 'Echo'),
          n('s-b', '/r/kilo/bravo-center/', 'Bravo Center'),
        ]),
      ]),
    ]
    const { plan, result, again } = onePass(menu, site)
    expect(plan.changes.find(c => c.kind === 'url-rename')?.menuNode).toMatchObject({ id: 'm-b' })
    expect(byKind(plan.changes, 'reorder')).toHaveLength(1)
    expect(childLabels(result.forest, 'Kilo')).toEqual(['Alpha', 'Echo', 'Bravo'])
    expect(again).toEqual([])
  })
})
