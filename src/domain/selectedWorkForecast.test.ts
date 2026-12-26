import { describe, expect, it } from 'vitest'
import { buildSelectedWorkForecast } from './selectedWorkForecast'

describe('buildSelectedWorkForecast', () => {
  it('accumulates each task in display order and labels JST midnight', () => {
    const forecast = buildSelectedWorkForecast([
      { body: '2026/12/25 金 メール返信', attributes: [] },
      { body: '2026/12/25 金 資料確認 m:10', attributes: ['m:20', 'rep:1'] },
      { body: '23:50 23:55 2026/12/25 金 完了済み', attributes: ['m:50'] },
      { body: '2026/12/25 金 -- 区切り', attributes: ['m:50'] },
      { body: '2026/12/25 金 ', attributes: [] },
      { body: 'メモ', attributes: [] },
    ], new Date('2026-12-25T14:58:00Z'))
    expect(forecast).toEqual({
      totalMinutes: 15,
      completion: '翌日 00:13',
      tasks: [
        { name: 'メール返信', completion: '翌日 00:03', duration: '5分', usesDefaultEstimate: true },
        { name: '資料確認', completion: '翌日 00:13', duration: '10分', usesDefaultEstimate: false },
      ],
    })
  })

  it('uses remaining time and prevents overruns from reducing the total', () => {
    const forecast = buildSelectedWorkForecast([
      { body: '2026/12/25 金 進行中', attributes: ['m:20'], timePrefix: '23:50       ' },
      { body: '2026/12/25 金 超過', attributes: ['m:5'], timePrefix: '23:40       ' },
      { body: '2026/12/25 金 入力途中 m:bad', attributes: [] },
    ], new Date('2026-12-25T14:58:00Z'))
    expect(forecast.totalMinutes).toBe(12)
    expect(forecast.tasks.map(({ completion, duration }) => [completion, duration])).toEqual([
      ['翌日 00:10', '残り12分'],
      ['翌日 00:10', '見込み超過'],
      ['翌日 00:10', '見積もり無効'],
    ])
  })
})
