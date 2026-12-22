import { describe, expect, it } from 'vitest'
import { buildExportText, type ExportOptions } from './exportText'

const defaults: ExportOptions = {
  omitAttributes: false,
  namesOnly: false,
  todayOnly: false,
  doneOnly: false,
}
const today = { year: 2026, month: 12, day: 22 }
const visibleText = [
  '"""',
  '2026/12/22 memo m:5',
  '"""',
  '2026/12/22 -- section r:work',
  '09:00 10:00 2026/12/22 火 Review m : 30 rep:7 months:1,3 days:1,3 ref:work overdue:2',
  '2026/12/22 Read https://example.com/r:guide r:work',
  '09:00 10:00 2026/12/21 月 Yesterday',
  '2026/12/23 Tomorrow',
].join('\n')

describe('buildExportText', () => {
  it('exports the supplied editor text verbatim by default', () => {
    expect(buildExportText(visibleText, defaults, today)).toBe(visibleText)
  })

  it('removes task attributes while preserving date columns, memo text, and ordinary links', () => {
    const output = buildExportText(visibleText, { ...defaults, omitAttributes: true }, today)
    expect(output).toContain('09:00 10:00 2026/12/22 火 Review\n')
    expect(output).toContain('2026/12/22 Read https://example.com/r:guide\n')
    expect(output).toContain('2026/12/22 memo m:5\n')
    expect(output).not.toContain('r:work')
  })

  it('exports only task names and combines the date and completion filters', () => {
    expect(buildExportText(visibleText, { ...defaults, namesOnly: true, todayOnly: true }, today))
      .toBe('Review\nRead https://example.com/r:guide')
    expect(buildExportText(visibleText, { ...defaults, namesOnly: true, doneOnly: true }, today))
      .toBe('Review\nYesterday')
    expect(buildExportText(visibleText, { ...defaults, namesOnly: true, todayOnly: true, doneOnly: true }, today))
      .toBe('Review')
  })
})
