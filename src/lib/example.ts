// A placeholder menu for the empty Live preview, so someone who has never seen the
// au-sidenav can try it before pasting anything. Labels are deliberately generic
// (Parent / Child / Grandchild / Sibling) so nobody mistakes it for a real site.
// Preview only: it never reaches the copied output.
import type { SitemapNode } from './sitemap'

function page(id: string, label: string, href: string, children: SitemapNode[] = []): SitemapNode {
  return { id: `example-${id}`, href, defaultLabel: label, label, included: true, children }
}

const P = '/example/parent/'

export const EXAMPLE_FOREST: SitemapNode[] = [
  page('parent', 'Parent', P, [
    page('child-1', 'Child 1', `${P}child-1/`, [
      page('grandchild-1-1', 'Grandchild 1.1', `${P}child-1/grandchild-1/`),
      page('grandchild-1-2', 'Grandchild 1.2', `${P}child-1/grandchild-2/`),
    ]),
    page('child-2', 'Child 2', `${P}child-2/`, [
      page('grandchild-2-1', 'Grandchild 2.1', `${P}child-2/grandchild-1/`),
      page('grandchild-2-2', 'Grandchild 2.2', `${P}child-2/grandchild-2/`),
    ]),
    page('child-3', 'Child 3', `${P}child-3/`),
  ]),
  page('sibling-1', 'Sibling 1', '/example/sibling-1/'),
  page('sibling-2', 'Sibling 2', '/example/sibling-2/'),
]

/** The example opens on a grandchild so the "you are here" styling shows right away. */
export const EXAMPLE_CURRENT_PATH = `${P}child-1/grandchild-1/`
