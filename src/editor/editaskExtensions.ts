import { RangeSetBuilder, StateField, type Text } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { isMemoDelimiter, type DocumentLineKind } from '../domain/documentStructure'
import {
  formatDateWithWeekday,
  isCompletedTaskLine,
  isSingleFileRef,
  isStartedTaskLine,
  isUrlRef,
  nextRecurringDate,
  parseEstimateMinutes,
  parseRecurrenceNumberList,
  parseRecurrenceWeekdays,
  taskAttributeTokens,
  taskDisplaySection,
  withTaskTimePrefix,
} from '../domain/editaskText'
import { findHttpUrls } from '../domain/httpUrls'
import { isSeparatorLine } from '../domain/separatorLine'
import { parseTaskMoveLine } from '../domain/taskMove'
import { matchesViewSelector, parseViewRef } from '../domain/viewRef'
import { taskAttributeIcons, type TaskAttributeDetails } from './taskAttributeIcons'
import { taskAttributeRows, type EditorTaskRow } from './taskAttributeState'

const attrMark = Decoration.mark({ class: 'cm-editask-attr' })
const invalidAttrMark = Decoration.mark({ class: 'cm-editask-invalid-attr' })
const overdueAttrMark = Decoration.mark({ class: 'cm-editask-overdue-attr' })
const criticalOverdueAttrMark = Decoration.mark({ class: 'cm-editask-overdue-critical-attr' })
const refMark = Decoration.mark({ class: 'cm-editask-ref' })
const fileRefPrefixMark = Decoration.mark({ class: 'cm-editask-file-ref-prefix' })
const refUrlMark = Decoration.mark({ class: 'cm-editask-ref-url' })
const missingRefMark = Decoration.mark({ class: 'cm-editask-missing-ref' })
const separatorLine = Decoration.line({ class: 'cm-editask-separator' })
const memoLine = Decoration.line({ class: 'cm-editask-memo' })
const completedLine = Decoration.line({ class: 'cm-editask-completed' })
const startedLine = Decoration.line({ class: 'cm-editask-started' })
const automaticSectionLine = Decoration.line({ class: 'cm-editask-auto-section' })

class RepPreviewWidget extends WidgetType {
  private readonly text: string

  constructor(text: string) {
    super()
    this.text = text
  }

  eq(other: RepPreviewWidget) {
    return this.text === other.text
  }

  toDOM() {
    const element = document.createElement('span')
    element.className = 'cm-editask-rep-preview'
    element.textContent = ` 次回: ${this.text}`
    return element
  }
}

const dateLineRe =
  /^\s*(?:(?:\d{2}:\d{2}|-)(?:\s+(?:\d{2}:\d{2}|-))?\s+)?\d{4}\/\d{1,2}\/\d{1,2}(?=\s|$)(?:\s+(?<dow>[月火水木金土日]))?/

type InlineDecoration = { from: number; to: number; decoration: Decoration }

function classifyDocumentLine(lineText: string, inMemo: boolean): { kind: DocumentLineKind; nextInMemo: boolean } {
  if (isMemoDelimiter(lineText)) {
    return { kind: 'memoDelimiter', nextInMemo: !inMemo }
  }
  return { kind: inMemo ? 'memoBody' : 'content', nextInMemo: inMemo }
}

function buildLineKinds(doc: Text, startLineNumber = 1, prefixKinds: DocumentLineKind[] = []): DocumentLineKind[] {
  const kinds = prefixKinds.slice()
  let inMemo = false
  for (const kind of prefixKinds) {
    if (kind === 'memoDelimiter') inMemo = !inMemo
  }

  for (let lineNumber = startLineNumber; lineNumber <= doc.lines; lineNumber += 1) {
    const classified = classifyDocumentLine(doc.line(lineNumber).text, inMemo)
    kinds[lineNumber - 1] = classified.kind
    inMemo = classified.nextInMemo
  }
  return kinds
}

const documentLineKindsField = StateField.define<DocumentLineKind[]>({
  create: (state) => buildLineKinds(state.doc),
  update: (value, transaction) => {
    if (!transaction.docChanged) return value

    let firstChangedLine = transaction.state.doc.lines
    transaction.changes.iterChanges((_fromA, _toA, fromB) => {
      firstChangedLine = Math.min(firstChangedLine, transaction.state.doc.lineAt(fromB).number)
    })

    const prefixKinds = value.slice(0, Math.max(0, firstChangedLine - 1))
    return buildLineKinds(transaction.state.doc, firstChangedLine, prefixKinds)
  },
})

function addLineDecorations(
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  lineText: string,
  kind: DocumentLineKind,
  automaticSectionStart: boolean,
) {
  if (kind !== 'content') {
    builder.add(lineFrom, lineFrom, memoLine)
  }

  if (kind === 'content' && isCompletedTaskLine(lineText)) {
    builder.add(lineFrom, lineFrom, completedLine)
  }

  if (kind === 'content' && isStartedTaskLine(lineText)) {
    builder.add(lineFrom, lineFrom, startedLine)
  }


  if (kind === 'content' && isSeparatorLine(lineText)) {
    builder.add(lineFrom, lineFrom, separatorLine)
  }

  if (automaticSectionStart) {
    builder.add(lineFrom, lineFrom, automaticSectionLine)
  }
}

function automaticSectionStarts(doc: Text, lineKinds: DocumentLineKind[], rows?: readonly EditorTaskRow[]): Set<number> {
  const starts = new Set<number>()
  let previousSection: ReturnType<typeof taskDisplaySection> | undefined
  for (let lineNumber = 1; lineNumber <= doc.lines; lineNumber += 1) {
    if (lineKinds[lineNumber - 1] !== 'content') {
      previousSection = undefined
      continue
    }
    const section = taskDisplaySection(withTaskTimePrefix(doc.line(lineNumber).text, rows?.[lineNumber - 1].timePrefix))
    if (!section) {
      previousSection = undefined
      continue
    }
    if (previousSection !== undefined && previousSection !== section) starts.add(lineNumber)
    previousSection = section
  }
  return starts
}

function normalizedSelector(value: string): string {
  return value.includes('*') ? value : value.replace(/\.txt$/i, '') || 'main'
}

function selectorExists(selector: string, fileNames: ReadonlySet<string>): boolean {
  return selector.endsWith('/*')
    ? [...fileNames].some((fileName) => matchesViewSelector(fileName, selector))
    : fileNames.has(selector)
}

function addRefDecoration(
  decorations: InlineDecoration[],
  from: number,
  to: number,
  selector: string,
  fileNames: ReadonlySet<string> | undefined,
) {
  decorations.push({ from, to, decoration: fileNames === undefined || selectorExists(selector, fileNames) ? refMark : missingRefMark })
}

function addFileRefDecorations(
  decorations: InlineDecoration[],
  from: number,
  key: string,
  value: string,
  fileNames: ReadonlySet<string> | undefined,
) {
  const valueFrom = from + key.length + 1
  if (isSingleFileRef(value)) {
    decorations.push({ from, to: valueFrom, decoration: fileRefPrefixMark })
    addRefDecoration(decorations, valueFrom, valueFrom + value.length, normalizedSelector(value), fileNames)
    return
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    decorations.push({ from, to: valueFrom, decoration: refMark })
    let offset = 1
    for (const part of value.slice(1, -1).split(',')) {
      const trimmed = part.trim()
      if (trimmed) {
        const start = valueFrom + offset + part.indexOf(trimmed)
        addRefDecoration(decorations, start, start + trimmed.length, normalizedSelector(trimmed), fileNames)
      }
      offset += part.length + 1
    }
    return
  }

  const selector = parseViewRef(value)?.[0] ?? normalizedSelector(value)
  addRefDecoration(decorations, from, valueFrom + value.length, selector, fileNames)
}

function addInlineDecorations(
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  lineText: string,
  kind: DocumentLineKind,
  fileNames: ReadonlySet<string> | undefined,
) {
  const move = kind === 'memoBody' ? parseTaskMoveLine(lineText) : undefined
  if (move) {
    const mark = fileNames && !fileNames.has(move.destination) ? missingRefMark : attrMark
    builder.add(lineFrom + move.from, lineFrom + move.from + move.length, mark)
    return
  }

  const decorations: InlineDecoration[] = []
  const dateMatch = dateLineRe.exec(lineText)
  const dow = dateMatch?.groups?.dow
  if (dow && dateMatch?.index !== undefined) {
    const dowStart = lineText.indexOf(dow, dateMatch.index)
    decorations.push({
      from: dowStart,
      to: dowStart + dow.length,
      decoration: Decoration.mark({ class: `cm-dow-${dow}` }),
    })
  }

  const refUrlRanges: Array<{ from: number; to: number }> = []
  for (const { name: key, value: val, from, to, escapes, text } of taskAttributeTokens(lineText)) {
    if (escapes) continue
    if (
      (key === 'days' && !parseRecurrenceWeekdays(val) && !parseRecurrenceNumberList(val, 31)) ||
      (key === 'months' && !parseRecurrenceNumberList(val, 12)) ||
      (key === 'hold' && !/^\d+$|^[月火水木金土日]$/.test(val)) ||
      (key === 'm' && parseEstimateMinutes(val) === undefined)
    ) {
      decorations.push({ from, to, decoration: invalidAttrMark })
    } else if (key === 'ref') {
      const refKey = text.startsWith('r:') ? 'r' : 'ref'
      if (isUrlRef(val)) {
        decorations.push({ from, to, decoration: refUrlMark })
        refUrlRanges.push({ from: from + refKey.length + 1, to })
      } else addFileRefDecorations(decorations, from, refKey, val, fileNames)
    } else if (key === 'overdue' && /^\d+$/.test(val) && Number(val) >= 3) {
      decorations.push({ from, to, decoration: criticalOverdueAttrMark })
    } else if (key === 'overdue' && /^\d+$/.test(val) && Number(val) >= 1) {
      decorations.push({ from, to, decoration: overdueAttrMark })
    } else {
      decorations.push({ from, to, decoration: attrMark })
    }
  }

  for (const url of findHttpUrls(lineText)) {
    if (!refUrlRanges.some((range) => url.from >= range.from && url.to <= range.to)) {
      decorations.push({ from: url.from, to: url.to, decoration: refUrlMark })
    }
  }

  decorations
    .sort((a, b) => a.from - b.from || a.to - b.to)
    .forEach((decoration) => builder.add(lineFrom + decoration.from, lineFrom + decoration.to, decoration.decoration))
}

function buildDecorations(view: EditorView, fileNames: ReadonlySet<string> | undefined): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const lineKinds = view.state.field(documentLineKindsField)
  const rows = view.state.field(taskAttributeRows, false)
  const sectionStarts = automaticSectionStarts(view.state.doc, lineKinds, rows)

  for (const range of view.visibleRanges) {
    let line = view.state.doc.lineAt(range.from)
    while (line.from <= range.to) {
      const lineText = line.text
      const kind = lineKinds[line.number - 1] ?? 'content'
      const taskText = kind === 'content' ? withTaskTimePrefix(lineText, rows?.[line.number - 1].timePrefix) : lineText
      addLineDecorations(builder, line.from, taskText, kind, sectionStarts.has(line.number))
      addInlineDecorations(builder, line.from, lineText, kind, fileNames)

      if (line.to >= range.to || line.number >= view.state.doc.lines) break
      line = view.state.doc.line(line.number + 1)
    }
  }

  return builder.finish()
}

function buildRepPreview(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const cursor = view.state.selection.main.head
  const line = view.state.doc.lineAt(cursor)
  const match = /\brep:(\S+)/.exec(line.text)
  if (!match || match.index === undefined) return builder.finish()

  const from = line.from + match.index
  const to = from + match[0].length
  if (cursor < from || cursor > to) return builder.finish()
  const nextDate = nextRecurringDate(line.text)
  if (nextDate) {
    builder.add(to, to, Decoration.widget({ widget: new RepPreviewWidget(formatDateWithWeekday(nextDate)), side: 1 }))
  }
  return builder.finish()
}

function createEditaskHighlight(fileNames: ReadonlySet<string> | undefined, compact: boolean) {
  const syntaxHighlight = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, fileNames)
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged ||
          update.startState.field(taskAttributeRows, false) !== update.state.field(taskAttributeRows, false)) {
          this.decorations = buildDecorations(update.view, fileNames)
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  )

  const repPreview = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = buildRepPreview(view)
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildRepPreview(update.view)
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  )

  return compact ? syntaxHighlight : [syntaxHighlight, repPreview]
}

export function editaskHighlightExtensions(
  fileNames?: ReadonlySet<string>,
  compactDetails?: (details: TaskAttributeDetails) => void,
) {
  return [
    documentLineKindsField,
    createEditaskHighlight(fileNames, Boolean(compactDetails)),
    compactDetails ? taskAttributeIcons(documentLineKindsField, compactDetails) : [],
  ]
}
