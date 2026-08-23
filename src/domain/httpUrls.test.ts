import { describe, expect, it } from 'vitest'
import { findHttpUrls } from './httpUrls'

describe('findHttpUrls', () => {
  it('finds http URLs and excludes sentence punctuation', () => {
    expect(findHttpUrls('see https://example.com/path. next')).toEqual([
      { from: 4, to: 28, url: 'https://example.com/path' },
    ])
  })

  it('keeps parentheses that are part of a URL and removes surrounding ones', () => {
    expect(findHttpUrls('(https://example.com/a_(b))')).toEqual([
      { from: 1, to: 26, url: 'https://example.com/a_(b)' },
    ])
  })
})
