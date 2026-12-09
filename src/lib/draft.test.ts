import { describe, it, expect } from 'vitest'
import { coerceMenuDraft } from './draft'

const defaults = { headerText: 'In this section', accentColor: '#FFCC33' }

describe('coerceMenuDraft', () => {
  it('rejects non-drafts and drafts without pages', () => {
    expect(coerceMenuDraft(null, defaults)).toBeNull()
    expect(coerceMenuDraft({ forest: [] }, defaults)).toBeNull()
    expect(coerceMenuDraft({ forest: [{ label: 'no id' }] }, defaults)).toBeNull()
  })

  it('keeps a valid tree and defaults malformed settings', () => {
    const d = coerceMenuDraft(
      {
        forest: [{ id: 'a', href: '/a/', label: 'A', included: true, children: [{ id: 'b', label: 'B', external: true }, 'junk'] }],
        rootId: 'a',
        rootMode: 'weird',
        hrefMode: 'absolute',
        includeCss: 'yes',
        addedIds: ['b', 3],
        pageCount: -2,
      },
      defaults,
    )!
    expect(d.forest).toEqual([
      {
        id: 'a', href: '/a/', defaultLabel: 'A', label: 'A', included: true,
        children: [{ id: 'b', href: '', defaultLabel: 'B', label: 'B', included: true, children: [], external: true }],
      },
    ])
    expect(d.rootId).toBe('a')
    expect(d.rootMode).toBe('sibling')
    expect(d.hrefMode).toBe('absolute')
    expect(d.includeCss).toBe(true)
    expect(d.addedIds).toEqual(['b'])
    expect(d.pageCount).toBe(0)
    expect(d.headerText).toBe('In this section')
  })
})
