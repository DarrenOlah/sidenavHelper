import { describe, it, expect } from 'vitest'
import { EXAMPLE_FOREST, EXAMPLE_CURRENT_PATH } from './example'
import { generateSidenavHtml } from './sitemap'
import { findDuplicateLinks } from './duplicates'
import { buildMobilePreviewDoc } from './mobilePreview'

function flatten(nodes: typeof EXAMPLE_FOREST): typeof EXAMPLE_FOREST {
  return nodes.flatMap(n => [n, ...flatten(n.children)])
}

describe('EXAMPLE_FOREST', () => {
  it('uses obvious placeholder labels only', () => {
    for (const n of flatten(EXAMPLE_FOREST)) {
      expect(n.label).toMatch(/^(Parent|Child \d|Grandchild \d\.\d|Sibling \d)$/)
    }
  })

  it('has no duplicate links (which would break the current-page marker)', () => {
    expect(findDuplicateLinks(EXAMPLE_FOREST)).toEqual([])
  })

  it('opens on a page that exists in the example', () => {
    expect(flatten(EXAMPLE_FOREST).some(n => n.href === EXAMPLE_CURRENT_PATH)).toBe(true)
  })

  it('renders three levels deep through the real generator', () => {
    const html = generateSidenavHtml(EXAMPLE_FOREST)
    expect(html).toContain('Parent')
    expect(html).toContain('Grandchild 2.2')
    expect(html).toContain('Sibling 2')
  })
})

describe('buildMobilePreviewDoc', () => {
  const navHtml = '<nav class="au-sidenav" aria-label="In this section">\n</nav>'

  it('sets the simulated current path on the nav, escaped', () => {
    const doc = buildMobilePreviewDoc({ navHtml, css: '', js: '', currentPath: '/a/"b"/' })
    expect(doc).toContain('<nav class="au-sidenav" data-au-current-path="/a/&quot;b&quot;/" aria-label')
  })

  it('leaves the nav alone without a current path', () => {
    const doc = buildMobilePreviewDoc({ navHtml, css: '', js: '', currentPath: null })
    expect(doc).toContain('<nav class="au-sidenav" aria-label')
    expect(doc).not.toContain('data-au-current-path')
  })

  it('keeps inlined CSS and JS from closing their elements early', () => {
    const doc = buildMobilePreviewDoc({ navHtml, css: 'a{}</style><b>', js: 'x="</script>"', currentPath: null })
    expect(doc).toContain('a{}<\\/style><b>')
    expect(doc).toContain('x="<\\/script>"')
  })
})
