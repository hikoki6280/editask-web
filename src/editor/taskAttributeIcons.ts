import { Facet, Prec, RangeSetBuilder, StateEffect, type StateField, type Line } from '@codemirror/state'
import { searchPanelOpen } from '@codemirror/search'
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, keymap, type ViewUpdate } from '@codemirror/view'
import type { DocumentLineKind } from '../domain/documentStructure'
import {
  addDays,
  formatDateWithWeekday,
  formatEstimateMinutes,
  nextRecurringDate,
  parseTaskLine,
  remainingTaskEstimateMinutes,
  taskDateOffset,
  todayJst,
} from '../domain/editaskText'
import { isSeparatorLine } from '../domain/separatorLine'
import { serializeTaskLine } from '../domain/taskAttributes'
import { taskAttributeRows } from './taskAttributeState'

export type TaskAttributeDetails = { title: string; text: string; id: number }
type Icon = TaskAttributeDetails & { symbol?: string; critical?: boolean }

function formatCompactMinutes(total: number): string {
  const hours = Math.floor(Math.abs(total) / 60)
  const minutes = Math.abs(total) % 60
  return `${total < 0 ? '-' : ''}${hours ? `${hours}h` : ''}${minutes || !hours ? `${minutes}m` : ''}`
}

class AttributeMarker extends GutterMarker {
  readonly icons: Icon[]
  private readonly onDetails: (details: TaskAttributeDetails) => void

  constructor(icons: Icon[], onDetails: (details: TaskAttributeDetails) => void) {
    super()
    this.icons = icons
    this.onDetails = onDetails
  }

  eq(other: AttributeMarker) {
    return this.icons.length === other.icons.length && this.icons.every((icon, index) => {
      const next = other.icons[index]
      return icon.symbol === next.symbol && icon.critical === next.critical && icon.text === next.text &&
        icon.title === next.title && icon.id === next.id
    })
  }

  toDOM(view: EditorView) {
    const group = view.dom.ownerDocument.createElement('span')
    group.className = 'cm-task-attribute-icons'
    for (const icon of this.icons) {
      const button = group.ownerDocument.createElement('button')
      button.type = 'button'
      button.className = icon.symbol ? 'cm-task-attribute-button' : 'cm-task-overdue-line'
      if (icon.critical) button.classList.add('cm-task-overdue-line-critical')
      button.textContent = icon.symbol ?? ''
      button.title = `${icon.title}\n${icon.text}`
      button.setAttribute('aria-label', icon.symbol ? `${icon.title}の詳細` : icon.text.split('\n')[0])
      button.setAttribute('aria-haspopup', 'dialog')
      button.addEventListener('click', () => this.onDetails(icon))
      group.append(button)
    }
    return group
  }
}

const hiddenAttribute = Decoration.replace({})
const compactTaskPrefixes = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) })

function compactDateStart(view: EditorView, line: Line): number {
  return view.state.facet(compactTaskPrefixes) && !searchPanelOpen(view.state) && parseTaskLine(line.text).date
    ? line.from + taskDateOffset(line.text)
    : line.from
}

export function isAtTaskLineStart(view: EditorView, line: Line, cursor: number): boolean {
  if (cursor === line.from) return true
  return cursor <= compactDateStart(view, line)
}

export function taskAttributeIcons(
  lineKinds: StateField<DocumentLineKind[]>,
  onDetails: (details: TaskAttributeDetails) => void,
) {
  function build(view: EditorView, now = new Date()) {
    const decorations = new RangeSetBuilder<Decoration>()
    const markers = new RangeSetBuilder<GutterMarker>()
    const overdueLines = new RangeSetBuilder<GutterMarker>()
    const { state } = view
    const kinds = state.field(lineKinds)
    const rows = state.field(taskAttributeRows)
    const today = todayJst()
    const revealText = searchPanelOpen(state)
    let hasCountdown = false
    let lastLine = 0
    for (const range of view.visibleRanges) {
      const first = Math.max(lastLine + 1, state.doc.lineAt(range.from).number)
      const last = state.doc.lineAt(range.to).number
      for (let number = first; number <= last; number++) {
        const line = state.doc.line(number)
        if (kinds[number - 1] !== 'content') continue
        const { id, attributes } = rows[number - 1]
        const fullLine = serializeTaskLine(line.text, attributes)
        const task = parseTaskLine(fullLine)
        if (!task.date) continue
        const dateOffset = taskDateOffset(line.text)
        const dateFrom = line.from + dateOffset
        if (!revealText && dateFrom > line.from) {
          decorations.add(line.from, dateFrom, hiddenAttribute)
        }
        if (isSeparatorLine(line.text)) {
          if (attributes.length) markers.add(line.from, line.from, new AttributeMarker([
            { symbol: '📅', title: '日付指定', text: attributes.join(' '), id },
          ], onDetails))
          continue
        }
        const isRunning = task.start && !task.end
        // The insertion order here is the display order for every task.
        const icons: Icon[] = []
        if (isRunning) {
          const remaining = remainingTaskEstimateMinutes(task, now)
          const countdown = remaining === undefined ? '' : `残り${formatCompactMinutes(remaining)}`
          if (countdown) hasCountdown = true
          icons.push({
            symbol: countdown ? `⏳${countdown}` : '⏳', title: '進行中', id,
            text: [`開始 ${task.start}`, countdown].filter(Boolean).join('\n'),
          })
        }

        const estimate = task.attrs.estimateMinutes
        if (!isRunning && estimate !== undefined) {
          const estimates = attributes.filter((token) => /^m\s*:/.test(token))
          icons.push({
            symbol: `⏱️${formatCompactMinutes(estimate)}`,
            title: '見込み時間', id,
            text: `${formatEstimateMinutes(estimate)}\n${estimates.join('\n')}`,
          })
        }
        const refs = attributes.filter((token) => /^(r|ref):/.test(token))
        if (refs.length) icons.push({ symbol: '🔗', title: '参照先', id, text: refs.join('\n') })
        const repeat = attributes.filter((token) => /^(rep|days|months):/.test(token))
        if (!isRunning && repeat.length) {
          const next = nextRecurringDate(fullLine)
          icons.push({
            symbol: '🔄', title: '繰り返し', id,
            text: repeat.join(' ') + (next ? `\n次回 ${formatDateWithWeekday(next)}` : ''),
          })
        }
        const holds = attributes.filter((token) => token.startsWith('hold:'))
        if (!isRunning && holds.length) icons.push({ symbol: '📅', title: '日付指定', id, text: holds.join(' ') })
        if (icons.length) markers.add(line.from, line.from, new AttributeMarker(icons, onDetails))

        const overdue = task.attrs.overdue
        if (!isRunning && overdue) {
          const prior = addDays(today, -overdue)
          overdueLines.add(line.from, line.from, new AttributeMarker([{
            title: '期限超過', id,
            critical: overdue >= 3,
            text: `${overdue} 日超過` + (Number.isFinite(prior.year)
              ? `\n今日から逆算した日付 ${formatDateWithWeekday(prior)}` : ''),
          }], onDetails))
        }
      }
      lastLine = last
    }
    return {
      decorations: decorations.finish(),
      markers: markers.finish(),
      overdueLines: overdueLines.finish(),
      hasCountdown,
    }
  }

  const refreshCountdown = StateEffect.define<null>()
  const plugin = ViewPlugin.fromClass(class {
    ranges: ReturnType<typeof build>
    private timer: number | undefined
    private readonly view: EditorView

    constructor(view: EditorView) {
      this.view = view
      this.ranges = build(view)
      this.scheduleCountdown()
    }

    private scheduleCountdown() {
      const win = this.view.dom.ownerDocument.defaultView
      if (!this.ranges.hasCountdown || this.timer !== undefined || !win) return
      this.timer = win.setTimeout(() => {
        this.timer = undefined
        this.view.dispatch({ effects: refreshCountdown.of(null) })
      }, 60_000 - Date.now() % 60_000)
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged ||
        update.startState.field(taskAttributeRows) !== update.state.field(taskAttributeRows) ||
        searchPanelOpen(update.startState) !== searchPanelOpen(update.state) ||
        update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshCountdown)))) {
        this.ranges = build(update.view)
        this.scheduleCountdown()
      }
    }

    destroy() {
      this.view.dom.ownerDocument.defaultView?.clearTimeout(this.timer)
    }
  }, { decorations: (value) => value.ranges.decorations })

  // CodeMirror hides its gutters from assistive technology by default.
  // This gutter contains focusable buttons, so expose the containing gutter.
  const accessibleGutter = ViewPlugin.define((view) => {
    const expose = () => view.dom.querySelector('.cm-task-attribute-gutter')?.parentElement?.removeAttribute('aria-hidden')
    queueMicrotask(expose)
    return { update: expose }
  })

  function protectTimePrefix(view: EditorView, backward: boolean): boolean {
    const { main, ranges } = view.state.selection
    if (ranges.length !== 1 || !main.empty) return false
    const line = view.state.doc.lineAt(main.head)
    if (view.state.field(lineKinds)[line.number - 1] !== 'content') return false
    const dateFrom = compactDateStart(view, line)
    // Deleting at the compact start can erase the prefix or join it to the preceding task.
    return dateFrom > line.from && (backward ? main.head <= dateFrom : main.head < dateFrom)
  }

  return [
    compactTaskPrefixes.of(true),
    plugin,
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.ranges.decorations ?? Decoration.none),
    Prec.highest(keymap.of([
      { key: 'Backspace', run: (view) => protectTimePrefix(view, true) },
      { key: 'Delete', run: (view) => protectTimePrefix(view, false) },
    ])),
    Prec.high(gutter({ class: 'cm-task-overdue-gutter', markers: (view) => view.plugin(plugin)?.ranges.overdueLines ?? [] })),
    gutter({ class: 'cm-task-attribute-gutter', markers: (view) => view.plugin(plugin)?.ranges.markers ?? [] }),
    accessibleGutter,
  ]
}
