import { describe, expect, it } from 'vitest'
import { sameDocumentContent } from './documentComparison'
import { joinFilterParts, splitForFilter } from './filter'

describe('sameDocumentContent', () => {
  it('treats filtered and rejoined tasks as the same document', () => {
    const original = ['"""', 'memo', '', 'second line', '"""', 'task A', 'task B', 'task A', ''].join('\n')
    const parts = splitForFilter(original, 'B')
    expect(sameDocumentContent(joinFilterParts(parts.parkedText, parts.visibleText), original)).toBe(true)
    expect(sameDocumentContent('task A\ntask A', 'task A')).toBe(false)
  })

  it('preserves memo ordering and blank lines while ignoring line-ending differences', () => {
    expect(sameDocumentContent('"""\na\n\nb\n"""', '"""\r\na\r\n\r\nb\r\n"""')).toBe(true)
    expect(sameDocumentContent('"""\na\n\nb\n"""', '"""\na\nb\n"""')).toBe(false)
    expect(sameDocumentContent('"""\na\nb\n"""', '"""\nb\na\n"""')).toBe(false)
  })
})
