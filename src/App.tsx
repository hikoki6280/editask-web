import { Annotation, Compartment, EditorSelection, EditorState, Prec, Transaction, type Extension } from '@codemirror/state'
import { Decoration, keymap, MatchDecorator, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { closeSearchPanel, findNext, findPrevious, openSearchPanel, search, selectNextOccurrence } from '@codemirror/search'
import { isolateHistory } from '@codemirror/commands'
import { basicSetup, EditorView } from 'codemirror'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'
import { classifyDocumentLines, isMemoDelimiter } from './domain/documentStructure'
import { sameDocumentContent } from './domain/documentComparison'
import { findHttpUrls } from './domain/httpUrls'
import { isSeparatorLine } from './domain/separatorLine'
import { appendMovedTasks, taskAppendIndex, taskMoveRoutes, type PendingTaskMove } from './domain/taskMove'
import {
  canonicalTaskText, matchTaskAttributeName, pushTaskLineAttributes, serializeDraftTaskLine, serializeTaskLineWithTimeColumns,
} from './domain/taskAttributes'
import {
  aggregateTaskLines,
  collectFileRefs,
  formatTaskLine,
  getRefValueFromLine,
  formatWorkForecast,
  isSingleFileRef,
  isUrlRef,
  normalizeDocumentText,
  parseTaskLine,
  replaceSourceTaskLine,
  replaceSourceTaskLines,
  shiftTaskDateLine,
  summarizeTodayTasks,
  todayJst,
  toggleTaskStartEndLineWithNext,
  type DateOnly,
  type SourcedTaskLine,
  type Task,
} from './domain/editaskText'
import { editaskHighlightExtensions } from './editor/editaskExtensions'
import type { TaskAttributeDetails } from './editor/taskAttributeIcons'
import {
  applyTaskRowEdit,
  compactPastedTaskTimes,
  createEditorTaskId,
  editTaskRow,
  editorTaskLines,
  editorTaskLineText,
  editorTaskRowsText,
  editorTaskText,
  parseEditorTaskLines,
  reconcileEditorTaskLines,
  replaceEditorTaskLines,
  replaceTaskText,
  selectedTaskLineNumbers,
  serializeEditorTaskLine,
  splitEditorTaskLine,
  taskAttributeHistory,
  taskAttributeRows,
  toggleSelectedTaskTimes,
  type EditorTaskLine,
} from './editor/taskAttributeState'
import {
  moveSelectedTasksTransaction, restoreMovedTaskRows, taskMoveEffect, taskMoveHistory,
  type RestoredTaskRow, type TaskMoveAction,
} from './editor/taskMoveHistory'
import {
  applyTaskOrder, mergeFilteredTaskRows, planTaskOrder, taskOrderEffect, taskOrderHistory,
  type TaskOrderAction,
} from './editor/taskOrder'
import { sourceGutter } from './editor/sourceGutter'
import { buildFileQuickSearchCandidates, quickSearchFiles } from './domain/fileQuickSearch'
import { db, firebaseEnabled } from './firebase/client'
import {
  ensureFileFromDefault,
  deleteFile,
  listFileIndex,
  loadFile,
  loadViewFiles,
  readExistingFile,
  renameFile,
  saveFile,
  saveFilesWithRevision,
  subscribeFile,
  type EditaskFile,
  type EditaskFileIndex,
} from './firebase/fileRepository'
import { useAuthUser } from './hooks/useAuthUser'
import { ExportDialog } from './ExportDialog'
import { CalendarView } from './CalendarView'
import { SelectedWorkForecastDialog } from './SelectedWorkForecastDialog'
import { buildSelectedWorkForecast, type SelectedWorkForecast } from './domain/selectedWorkForecast'
import { matchesViewSelector, parseViewRef } from './domain/viewRef'

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'

type CursorRestoreTarget = {
  lineText: string
  normalizedLineText: string
  trimmedText: string
  column: number
  trimmedColumn: number
  completed: boolean
  memoOffset?: number
}

type DiffPreview = {
  localOnly: string[]
  remoteOnly: string[]
  localOverflow: number
  remoteOverflow: number
}

type FileSort = 'updated' | 'name'
type FileDisplay = 'all' | 'refs'
type FileContextMenu = { file: EditaskFileIndex; x: number; y: number }
type ViewCursorTarget = { source: string; sourceLineNumber: number; column: number; id?: number }
type ViewTask = SourcedTaskLine & { id: number }
type RenderVirtualTasksOptions = {
  cursorTarget?: ViewCursorTarget
  refreshFilter?: boolean
  includeTaskIds?: number[]
}

const virtualDocumentChange = Annotation.define<boolean>()
const LINE_CLIPBOARD_MIME = 'application/x-editask-line'

function taskRowMatchesQuery(row: EditorTaskLine, query: string): boolean {
  return row.body.includes(query) || row.attributes.join(' ').includes(query) ||
    serializeEditorTaskLine(row).includes(query)
}

function partitionTaskRows(rows: EditorTaskLine[], query: string) {
  const visibleRows: EditorTaskLine[] = []
  const parkedRows: EditorTaskLine[] = []
  const kinds = classifyDocumentLines(rows.map((row) => row.body).join('\n'))
  rows.forEach((row, index) => {
    if (!query || (kinds[index] === 'content' && (
      isSeparatorLine(row.body) || taskRowMatchesQuery(row, query)
    ))) visibleRows.push(row)
    else parkedRows.push(row)
  })
  return { visibleRows, parkedRows }
}

type FileTreeNode = {
  label: string
  file?: EditaskFileIndex
  children: Map<string, FileTreeNode>
}

type FileTreeEntry =
  | { kind: 'folder'; label: string; path: string; file?: EditaskFileIndex; depth: number }
  | { kind: 'file'; file: EditaskFileIndex; depth: number }

function formatSavedAt(value: unknown): string {
  if (!value || typeof value !== 'object' || !('toDate' in value)) return '不明'
  const toDate = (value as { toDate?: unknown }).toDate
  if (typeof toDate !== 'function') return '不明'

  const date = toDate.call(value)
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '不明'
  return new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function updatedAtMillis(value: unknown): number {
  if (!value || typeof value !== 'object' || !('toMillis' in value)) return 0
  const toMillis = (value as { toMillis?: unknown }).toMillis
  return typeof toMillis === 'function' ? Number(toMillis.call(value)) || 0 : 0
}

function buildFileTree(files: EditaskFileIndex[], sort: FileSort): FileTreeEntry[] {
  const root = new Map<string, FileTreeNode>()
  for (const file of files) {
    const parts = file.name.split('/').filter(Boolean)
    if (parts.length === 0) continue

    let children = root
    for (const [index, label] of parts.entries()) {
      let node = children.get(label)
      if (!node) {
        node = { label, children: new Map() }
        children.set(label, node)
      }
      if (index === parts.length - 1) node.file = file
      children = node.children
    }
  }

  const newestIn = (node: FileTreeNode): number =>
    Math.max(updatedAtMillis(node.file?.updatedAt), ...[...node.children.values()].map(newestIn), 0)
  const compareNodes = (a: FileTreeNode, b: FileTreeNode): number =>
    sort === 'name'
      ? a.label.localeCompare(b.label, 'ja')
      : newestIn(b) - newestIn(a) || a.label.localeCompare(b.label, 'ja')
  const entries: FileTreeEntry[] = []
  const visit = (nodes: Map<string, FileTreeNode>, depth: number, parentPath = '') => {
    for (const node of [...nodes.values()].sort(compareNodes)) {
      if (node.children.size > 0) {
        const path = parentPath ? `${parentPath}/${node.label}` : node.label
        entries.push({ kind: 'folder', label: node.label, path, file: node.file, depth })
        visit(node.children, depth + 1, path)
      } else if (node.file) {
        entries.push({ kind: 'file', file: node.file, depth })
      }
    }
  }
  visit(root, 0)
  return entries
}

// basicSetup starts with lineNumbers() and highlightActiveLineGutter().
const editaskSetup = (basicSetup as unknown as Extension[]).slice(2)

function fileNameFromHash(): string {
  const match = /^#\/files\/(.+)$/.exec(window.location.hash)
  return match ? decodeURIComponent(match[1]) : 'main'
}

function fileNameForHash(fileName: string): string {
  // Keep directory separators readable in file URLs, while retaining normal
  // percent-encoding for every character that would be ambiguous in a hash.
  return encodeURIComponent(fileName).replaceAll('%2F', '/')
}

function fileUrl(fileName: string): string {
  return `${window.location.origin}${window.location.pathname}#/files/${fileNameForHash(fileName)}`
}

function calendarFileFromHash(): string | undefined {
  const match = /^#\/calendar\/(.+)$/.exec(window.location.hash)
  return match ? decodeURIComponent(match[1]) : undefined
}

function viewSpecFromHash(): string | undefined {
  const match = /^#\/views\/(.+)$/.exec(window.location.hash)
  return match ? decodeURIComponent(match[1]) : undefined
}

function updateHashFileName(fileName: string) {
  window.history.replaceState(null, '', `#/files/${fileNameForHash(fileName)}`)
}

function downloadText(fileName: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${fileName || 'editask'}.txt`
  anchor.click()
  URL.revokeObjectURL(url)
}

function findLinePosition(text: string, lineText: string, column: number): number | undefined {
  let offset = 0
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (line === lineText) {
      return offset + Math.min(column, line.length)
    }
    offset += line.length + 1
  }
  return undefined
}

function viewUrl(spec: string): string {
  return `${window.location.origin}${window.location.pathname}#/views/${encodeURIComponent(spec)}`
}

function sourceMapForTasks(tasks: SourcedTaskLine[]): Map<number, string> {
  return new Map(tasks.map((task, index) => [index + 1, task.source]))
}

function filterHighlights(query: string): Extension {
  if (!query) return []
  const matcher = new MatchDecorator({
    regexp: new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
    decoration: Decoration.mark({ class: 'cm-editask-filter-match' }),
  })
  return ViewPlugin.define((view) => ({
    decorations: matcher.createDeco(view),
    update(update) {
      this.decorations = matcher.updateDeco(update, this.decorations)
    },
  }), { decorations: (plugin) => plugin.decorations })
}

const filterHighlightTheme = EditorView.baseTheme({
  '.cm-editask-filter-match': { backgroundColor: '#ffe88a' },
})

function weekdayForDate(date: DateOnly): Exclude<Task['dow'], undefined> {
  const dayIndex = (Math.floor(Date.UTC(date.year, date.month - 1, date.day) / 86400000) + 4) % 7
  return ['日', '月', '火', '水', '木', '金', '土'][dayIndex] as Exclude<Task['dow'], undefined>
}

function newTaskPrefix(date: DateOnly, dow: Task['dow'], filterQuery: string, followingText = ''): string {
  const prefix = `${formatTaskLine({ date, dow, desc: '', attrs: {} }).trimStart()} `
  if (!filterQuery || `${prefix}${followingText}`.includes(filterQuery)) return prefix
  return `${prefix}${filterQuery} `
}

function writeLineClipboard(data: DataTransfer, lines: string[], sources: string[] = []) {
  data.setData('text/plain', lines.join('\n'))
  data.setData(LINE_CLIPBOARD_MIME, JSON.stringify(sources))
}

function readLineClipboardSources(data: DataTransfer): string[] {
  try {
    const sources: unknown = JSON.parse(data.getData(LINE_CLIPBOARD_MIME))
    return Array.isArray(sources) && sources.every((source) => typeof source === 'string') ? sources : []
  } catch {
    return []
  }
}

function summarizeViewFiles(files: Iterable<EditaskFile>) {
  let remaining = 0
  let completed = 0
  let estimatedMinutes = 0
  for (const file of files) {
    const summary = summarizeTodayTasks(file.content)
    remaining += summary.remaining
    completed += summary.completed
    estimatedMinutes += summary.estimatedMinutes
  }
  return { remaining, completed, estimatedMinutes }
}

function insertSourceTaskLine(
  content: string,
  referenceLineNumber: number,
  line: string,
  before: boolean,
): string {
  const newline = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n'
  const lines = content.split(/\r\n|\n|\r/)
  const index = before
    ? Math.max(0, Math.min(referenceLineNumber - 1, lines.length))
    : Math.max(0, Math.min(referenceLineNumber, lines.length))
  lines.splice(index, 0, line)
  return lines.join(newline)
}

function deleteSourceTaskLine(content: string, lineNumber: number): string {
  const newline = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n'
  const lines = content.split(/\r\n|\n|\r/)
  if (lineNumber < 1 || lineNumber > lines.length) return content
  lines.splice(lineNumber - 1, 1)
  return lines.join(newline)
}

function buildLineDiffPreview(localText: string, remoteText: string, maxLines = 8): DiffPreview {
  const localLines = localText.split(/\r?\n/).filter((line) => line.trim())
  const remoteLines = remoteText.split(/\r?\n/).filter((line) => line.trim())
  const remoteCounts = new Map<string, number>()
  const localCounts = new Map<string, number>()

  remoteLines.forEach((line) => remoteCounts.set(line, (remoteCounts.get(line) ?? 0) + 1))
  localLines.forEach((line) => localCounts.set(line, (localCounts.get(line) ?? 0) + 1))

  const localOnly: string[] = []
  for (const line of localLines) {
    const count = remoteCounts.get(line) ?? 0
    if (count > 0) {
      remoteCounts.set(line, count - 1)
    } else {
      localOnly.push(line)
    }
  }

  const remoteOnly: string[] = []
  for (const line of remoteLines) {
    const count = localCounts.get(line) ?? 0
    if (count > 0) {
      localCounts.set(line, count - 1)
    } else {
      remoteOnly.push(line)
    }
  }

  return {
    localOnly: localOnly.slice(0, maxLines),
    remoteOnly: remoteOnly.slice(0, maxLines),
    localOverflow: Math.max(0, localOnly.length - maxLines),
    remoteOverflow: Math.max(0, remoteOnly.length - maxLines),
  }
}

function firstNonEmptyLine(text: string): string | undefined {
  return text.split(/\r?\n/).find((line) => line.trim())
}

function normalizeRestoreLine(lineText: string): string {
  return firstNonEmptyLine(normalizeDocumentText(lineText)) ?? lineText
}

function isMemoLineAt(view: EditorView, position: number): boolean {
  const line = view.state.doc.lineAt(position)
  return classifyDocumentLines(view.state.doc.toString())[line.number - 1] !== 'content'
}

function findMemoRegion(text: string): { from: number; to: number } | undefined {
  const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []
  let offset = 0
  let from: number | undefined

  for (const line of lines) {
    if (isMemoDelimiter(line)) {
      if (from === undefined) from = offset
      else return { from, to: offset + line.length }
    }
    offset += line.length
  }

  return from === undefined ? undefined : { from, to: text.length }
}

function findRestorePosition(text: string, target: CursorRestoreTarget, fallback: number): number {
  const exactPosition = findLinePosition(text, target.lineText, target.column)
  if (exactPosition !== undefined) return exactPosition

  if (target.normalizedLineText && target.normalizedLineText !== target.lineText) {
    const normalizedPosition = findLinePosition(text, target.normalizedLineText, target.column)
    if (normalizedPosition !== undefined) return normalizedPosition
  }

  if (target.trimmedText) {
    let offset = 0
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      const index = line.indexOf(target.trimmedText)
      if (index >= 0) {
        return offset + index + Math.min(target.trimmedColumn, target.trimmedText.length)
      }
      offset += line.length + 1
    }
  }

  return Math.min(fallback, text.length)
}

function findSaveCursorPosition(text: string, target: CursorRestoreTarget, fallback: number): number {
  if (target.memoOffset !== undefined) {
    const memo = findMemoRegion(text)
    if (memo) return memo.from + Math.min(target.memoOffset, memo.to - memo.from)
  }
  if (target.completed) return Math.min(fallback, text.length)
  return findRestorePosition(text, target, fallback)
}

function cursorOffsetInScroller(view: EditorView, position: number): number | undefined {
  const cursorRect = view.coordsAtPos(position)
  if (!cursorRect) return undefined
  return cursorRect.top - view.scrollDOM.getBoundingClientRect().top
}

function restoreCursorOffsetInScroller(view: EditorView, position: number, targetOffset: number | undefined) {
  if (targetOffset === undefined) return
  window.requestAnimationFrame(() => {
    const currentOffset = cursorOffsetInScroller(view, position)
    if (currentOffset === undefined) return
    view.scrollDOM.scrollTop += currentOffset - targetOffset
  })
}

function MissingFirebaseScreen() {
  return (
    <main className="login-screen">
      <section className="login-panel">
        <h1>EdiTask</h1>
        <p>Firebase environment variables are missing. Check Web/.env.local.</p>
      </section>
    </main>
  )
}

function LoginScreen() {
  const { signIn, error } = useAuthUser()

  return (
    <main className="login-screen">
      <section className="login-panel">
        <h1>EdiTask</h1>
        <p>Sign in with your Google account to start editing.</p>
        <button type="button" className="primary-button" onClick={signIn}>
          Sign in with Google
        </button>
        {error && <p className="error-text">{error}</p>}
      </section>
    </main>
  )
}

function EditorApp() {
  const { user, signOutUser } = useAuthUser()
  const editorHost = useRef<HTMLDivElement | null>(null)
  const editorView = useRef<EditorView | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const filterComposingRef = useRef(false)
  const quickSearchInputRef = useRef<HTMLInputElement | null>(null)
  const shortcutHelpRef = useRef<HTMLDivElement | null>(null)
  const sessionMenuRef = useRef<HTMLDivElement | null>(null)
  const userRef = useRef(user)
  const fileNameRef = useRef(fileNameFromHash())
  const filterActiveRef = useRef(false)
  const filterOpenRef = useRef(false)
  const filterQueryRef = useRef('')
  const filterHighlightCompartment = useRef(new Compartment())
  const saveStateRef = useRef<SaveState>('idle')
  const syncedContentRef = useRef<string | undefined>(undefined)
  const parkedRowsRef = useRef<EditorTaskLine[]>([])
  const filterRowOrderRef = useRef<readonly number[]>([])
  const pendingRemoteFileRef = useRef<EditaskFile | null>(null)
  const pendingMovesRef = useRef<PendingTaskMove[]>([])
  const finishedMovesRef = useRef(new WeakSet<PendingTaskMove>())
  const sourceGutterCompartment = useRef(new Compartment())
  const readOnlyCompartment = useRef(new Compartment())
  const refHighlightCompartment = useRef(new Compartment())
  const viewTasksRef = useRef<ViewTask[]>([])
  const visibleViewTasksRef = useRef<ViewTask[]>([])
  const viewFilesRef = useRef(new Map<string, EditaskFile>())
  const viewBaseFilesRef = useRef(new Map<string, EditaskFile>())
  const fileIndexRequestedForUserRef = useRef<string | null>(null)
  const [viewSpec] = useState(viewSpecFromHash)
  const viewOnly = viewSpec !== undefined
  const viewOnlyRef = useRef(viewOnly)
  const [fileName, setFileName] = useState(fileNameFromHash)
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterInput, setFilterInput] = useState('')
  const [filterActive, setFilterActive] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [conflictModalOpen, setConflictModalOpen] = useState(false)
  const [pendingRemoteFile, setPendingRemoteFile] = useState<EditaskFile | null>(null)
  const [conflictLocalContent, setConflictLocalContent] = useState('')
  const [todayTaskSummary, setTodayTaskSummary] = useState(() => summarizeTodayTasks(''))
  const [lastSyncedUpdatedAt, setLastSyncedUpdatedAt] = useState<unknown>(undefined)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
  const [fileList, setFileList] = useState<EditaskFileIndex[] | null>(null)
  const [fileListLoading, setFileListLoading] = useState(false)
  const [fileListError, setFileListError] = useState(false)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set())
  const [fileDisplay, setFileDisplay] = useState<FileDisplay>('all')
  const [currentFileRefs, setCurrentFileRefs] = useState<Set<string>>(() => new Set())
  const [viewSources, setViewSources] = useState<Map<number, string>>(() => new Map())
  const [quickSearchQuery, setQuickSearchQuery] = useState('')
  const [quickSearchFocused, setQuickSearchFocused] = useState(false)
  const [quickSearchIndex, setQuickSearchIndex] = useState(0)
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
  const [moveRoutes, setMoveRoutes] = useState<Map<string, string>>(() => new Map())
  const [moveNotice, setMoveNotice] = useState('')
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false)
  const [sessionMenuCanResetOrder, setSessionMenuCanResetOrder] = useState(false)
  const [attributeDetails, setAttributeDetails] = useState<TaskAttributeDetails | null>(null)
  const [attributeInput, setAttributeInput] = useState('')
  const [attributeError, setAttributeError] = useState('')
  const attributeDialogRef = useRef<HTMLDialogElement>(null)
  const [exportSource, setExportSource] = useState<{ text: string; filtered: boolean; fileName: string } | null>(null)
  const [hasForecastSelection, setHasForecastSelection] = useState(false)
  const [selectedForecast, setSelectedForecast] = useState<SelectedWorkForecast | null>(null)
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenu | null>(null)
  const [fileSort, setFileSort] = useState<FileSort>(() =>
    window.localStorage.getItem('editask-file-sort') === 'name' ? 'name' : 'updated',
  )

  useEffect(() => {
    userRef.current = user
  }, [user])

  useEffect(() => {
    viewOnlyRef.current = viewOnly
  }, [viewOnly])

  useEffect(() => {
    if (!viewOnly) fileNameRef.current = fileName
    document.title = viewOnly ? `View: ${viewSpec}` : fileName || 'EdiTask'
  }, [fileName, viewOnly, viewSpec])

  useEffect(() => {
    window.localStorage.setItem('editask-file-sort', fileSort)
  }, [fileSort])

  useEffect(() => {
    filterActiveRef.current = filterActive
  }, [filterActive])

  useEffect(() => {
    filterOpenRef.current = filterOpen
  }, [filterOpen])

  useEffect(() => {
    saveStateRef.current = saveState
  }, [saveState])

  useEffect(() => {
    if (!shortcutHelpOpen) return undefined
    const closeShortcutHelp = (event: MouseEvent) => {
      if (event.target instanceof Node && !shortcutHelpRef.current?.contains(event.target)) {
        setShortcutHelpOpen(false)
      }
    }
    window.addEventListener('mousedown', closeShortcutHelp)
    return () => window.removeEventListener('mousedown', closeShortcutHelp)
  }, [shortcutHelpOpen])

  useEffect(() => {
    if (!sessionMenuOpen) return undefined
    const closeSessionMenu = (event: MouseEvent) => {
      if (event.target instanceof Node && !sessionMenuRef.current?.contains(event.target)) {
        setSessionMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', closeSessionMenu)
    return () => window.removeEventListener('mousedown', closeSessionMenu)
  }, [sessionMenuOpen])

  const statusLabel = useMemo(() => {
    if (viewOnly) {
      if (saveState === 'dirty') return 'Unsaved'
      if (saveState === 'saving') return 'Saving'
      if (saveState === 'saved') return 'Saved'
      if (saveState === 'error') return 'Error'
      return 'Execution view'
    }
    if (saveState === 'dirty') return 'Unsaved'
    if (saveState === 'saving') return 'Saving'
    if (saveState === 'saved') return 'Saved'
    if (saveState === 'error') return 'Error'
    if (saveState === 'conflict') return 'Conflict'
    return 'Idle'
  }, [saveState, viewOnly])

  const todayTaskTotal = todayTaskSummary.remaining + todayTaskSummary.completed
  const todayCompletionPercent =
    todayTaskTotal > 0 ? Math.round((todayTaskSummary.completed / todayTaskTotal) * 100) : 0

  const fullEditorTaskRows = useCallback((view: EditorView, visible = editorTaskLines(view.state)) => {
    return filterActiveRef.current
      ? mergeFilteredTaskRows(filterRowOrderRef.current, visible, parkedRowsRef.current)
      : visible
  }, [])

  const currentEditorFullText = useCallback((): string => {
    const view = editorView.current
    return view ? editorTaskRowsText(fullEditorTaskRows(view)) : ''
  }, [fullEditorTaskRows])

  const setFileSaveState = useCallback((state: SaveState) => {
    saveStateRef.current = state
    setSaveState(state)
  }, [])

  const updateFileSaveState = useCallback((content: string) => {
    const syncedContent = syncedContentRef.current
    setFileSaveState(
      pendingMovesRef.current.length === 0 && syncedContent !== undefined &&
        sameDocumentContent(content, syncedContent) ? 'saved' : 'dirty',
    )
  }, [setFileSaveState])

  const moveSelectedTasks = useCallback((view: EditorView, key: string): boolean => {
    if (viewOnlyRef.current) return false
    const destination = taskMoveRoutes(currentEditorFullText()).get(key)
    if (!destination) return false
    if (saveStateRef.current === 'saving' || saveStateRef.current === 'conflict') {
      setMoveNotice('保存または競合の解決が終わってから移動してください。')
      return true
    }
    if (destination === fileNameRef.current) {
      setMoveNotice('移動先に別のファイルを指定してください。')
      return true
    }
    const transaction = moveSelectedTasksTransaction(view.state, destination)
    if (!transaction) {
      setMoveNotice('移動するタスク行を選択するか、カーソルを置いてください。')
      return true
    }

    view.dispatch(transaction)
    return true
  }, [currentEditorFullText])

  const applyTaskMove = useCallback((view: EditorView, { entries, remove }: TaskMoveAction) => {
    const { state } = view
    const moves = entries.map(({ move }) => move)
    const annotations = Transaction.addToHistory.of(false)
    if (remove) {
      const ids = new Set(moves.map(({ id }) => id))
      const rows = editorTaskLines(state)
      const kinds = classifyDocumentLines(state.doc.toString())
      const isMovingRow = (row: EditorTaskLine, index: number) => kinds[index] === 'content' && ids.has(row.id)
      const remaining = rows.filter((row, index) => !isMovingRow(row, index))
      // A filter can hide restored rows before the user redoes the move.
      const parked = parkedRowsRef.current.filter(({ id }) => !ids.has(id))
      if (rows.length - remaining.length + parkedRowsRef.current.length - parked.length !== moves.length) {
        setMoveNotice('元に戻したタスク行が見つかりません。')
        return
      }
      parkedRowsRef.current = parked
      const unfinished = moves.filter((move) => !finishedMovesRef.current.has(move))
      const pending = new Set(pendingMovesRef.current)
      const newlyPending = unfinished.filter((move) => !pending.has(move))
      if (newlyPending.length) {
        pendingMovesRef.current = pendingMovesRef.current.concat(newlyPending)
      }
      const first = rows.findIndex(isMovingRow)
      if (first >= 0) {
        const edit = replaceEditorTaskLines(state, remaining)
        const anchor = state.changes(edit.changes).mapPos(state.doc.line(first + 1).from, 1)
        view.dispatch({
          ...edit,
          selection: { anchor },
          scrollIntoView: true,
          annotations,
        })
      }
      setMoveNotice(unfinished.length
        ? `「${unfinished[0].destination}」への移動を ${unfinished.length} 件保留しました。Ctrl+S で確定します。`
        : '移動元の行を再度削除しました。')
    } else {
      const restoring = new Set(moves)
      pendingMovesRef.current = pendingMovesRef.current.filter((move) => !restoring.has(move))
      const visible: RestoredTaskRow[] = []
      const hidden: EditorTaskLine[] = []
      for (const { move, ...position } of entries) {
        const row = { ...splitEditorTaskLine(move.line), id: move.id }
        if (filterActiveRef.current && !taskRowMatchesQuery(row, filterQueryRef.current)) hidden.push(row)
        else visible.push({ row, ...position })
      }
      if (hidden.length) {
        const parked = parkedRowsRef.current
        const index = taskAppendIndex(parked.map(({ body }) => body))
        parkedRowsRef.current = parked.slice(0, index).concat(hidden, parked.slice(index))
      }
      if (visible.length) view.dispatch({ ...restoreMovedTaskRows(state, visible), scrollIntoView: true, annotations })
      setMoveNotice(`${moves.length} 件のタスクを移動元に戻しました。`)
    }
    if (saveStateRef.current !== 'saving' && saveStateRef.current !== 'conflict') {
      updateFileSaveState(currentEditorFullText())
    }
  }, [currentEditorFullText, updateFileSaveState])

  const displayedFiles = useMemo(
    () =>
      fileDisplay === 'refs'
        ? (fileList ?? []).filter((file) =>
            [...currentFileRefs].some((selector) => matchesViewSelector(file.name, selector)),
          )
        : fileList ?? [],
    [currentFileRefs, fileDisplay, fileList],
  )
  const fileTree = useMemo(() => buildFileTree(displayedFiles, fileSort), [displayedFiles, fileSort])
  const indexedFileNames = useMemo(
    () => (fileList === null ? undefined : new Set(fileList.map((file) => file.name))),
    [fileList],
  )
  const quickSearchCandidates = useMemo(
    () => buildFileQuickSearchCandidates((fileList ?? []).map((file) => file.name)),
    [fileList],
  )
  const quickSearchResults = useMemo(
    () => quickSearchFiles(quickSearchCandidates, quickSearchQuery),
    [quickSearchCandidates, quickSearchQuery],
  )
  const quickSearchVisible = quickSearchFocused && quickSearchQuery.trim().length > 0
  const visibleFileTree = useMemo(
    () =>
      fileTree.filter((entry) => {
        const path = entry.kind === 'folder' ? entry.path : entry.file.name
        const parentParts = path.split('/').filter(Boolean)
        parentParts.pop()
        return !parentParts.some((_, index) => collapsedFolders.has(parentParts.slice(0, index + 1).join('/')))
      }),
    [collapsedFolders, fileTree],
  )

  const loadFileList = useCallback(async () => {
    if (!db || !user || fileListLoading) return
    setFileListLoading(true)
    setFileListError(false)
    try {
      setFileList(await listFileIndex(db, user.uid))
    } catch {
      setFileListError(true)
    } finally {
      setFileListLoading(false)
    }
  }, [fileListLoading, user])

  useEffect(() => {
    if (!user || fileIndexRequestedForUserRef.current === user.uid) return
    fileIndexRequestedForUserRef.current = user.uid
    void loadFileList()
  }, [loadFileList, user])

  const openFileInNewTab = useCallback((nextName: string) => {
    window.open(fileUrl(nextName), '_blank', 'noopener,noreferrer')
  }, [])

  const openCalendarInNewTab = () => {
    if (saveStateRef.current === 'saving') {
      window.alert('保存が完了してからカレンダーを開いてください。')
      return
    }
    if (saveStateRef.current !== 'saved') {
      window.alert('現在のファイルを保存してからカレンダーを開いてください。')
      return
    }
    setSessionMenuOpen(false)
    const url = `${window.location.origin}${window.location.pathname}#/calendar/${fileNameForHash(fileNameRef.current)}`
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const openFolderViewInNewTab = useCallback((path: string) => {
    window.open(viewUrl(`${path}/*`), '_blank', 'noopener,noreferrer')
  }, [])

  const openFileDrawer = useCallback((focusQuickSearch = false) => {
    setFileDrawerOpen(true)
    if (fileList === null) void loadFileList()
    if (focusQuickSearch) {
      window.setTimeout(() => {
        quickSearchInputRef.current?.focus({ preventScroll: true })
        quickSearchInputRef.current?.select()
      }, 0)
    }
  }, [fileList, loadFileList])

  const closeFileDrawer = useCallback((restoreEditorFocus = false) => {
    setFileDrawerOpen(false)
    if (restoreEditorFocus) {
      window.setTimeout(() => editorView.current?.focus(), 0)
    }
  }, [])

  const toggleFileDrawer = useCallback(() => {
    if (fileDrawerOpen) closeFileDrawer()
    else openFileDrawer()
  }, [closeFileDrawer, fileDrawerOpen, openFileDrawer])

  const openQuickSearchTarget = useCallback(
    (value: string) => {
      const target = value.trim().replace(/^(?:ref|r):/i, '')
      if (!target) return
      if (parseViewRef(target)) window.open(viewUrl(target), '_blank', 'noopener,noreferrer')
      else openFileInNewTab(target.replace(/\.txt$/i, '') || 'main')
      setQuickSearchQuery('')
      setQuickSearchIndex(0)
    },
    [openFileInNewTab],
  )

  const renameFromSidebar = useCallback(async () => {
    const selected = fileContextMenu?.file
    const currentUser = userRef.current
    if (!selected || !db || !currentUser) return
    if (!viewOnly && selected.name === fileName &&
      (saveState === 'dirty' || saveState === 'saving' || pendingMovesRef.current.length > 0)) {
      window.alert('未保存の変更があります。保存してから名前を変更してください。')
      return
    }

    const entered = window.prompt('新しいファイル名', selected.name)
    if (entered === null) return
    const nextName = entered.trim().replace(/\.txt$/i, '')
    if (!nextName) {
      window.alert('ファイル名を入力してください。')
      return
    }

    try {
      await renameFile(db, currentUser.uid, selected.name, nextName)
      if (!viewOnly && selected.name === fileName) {
        fileNameRef.current = nextName
        setFileName(nextName)
      }
      setFileContextMenu(null)
      await loadFileList()
    } catch (error) {
      window.alert(error instanceof Error && error.message.includes('already exists') ? '同名のファイルが既にあります。' : '名前を変更できませんでした。')
    }
  }, [fileContextMenu, fileName, loadFileList, saveState, viewOnly])

  const deleteFromSidebar = useCallback(async () => {
    const selected = fileContextMenu?.file
    const currentUser = userRef.current
    if (!selected || !db || !currentUser) return
    if (!viewOnly && selected.name === fileName) {
      window.alert('開いているファイルは削除できません。別のファイルを開いてから削除してください。')
      return
    }
    if (!window.confirm(`「${selected.name}」を削除しますか？\nこの操作は元に戻せません。`)) return

    try {
      await deleteFile(db, currentUser.uid, selected.name)
      setFileContextMenu(null)
      await loadFileList()
    } catch {
      window.alert('ファイルを削除できませんでした。')
    }
  }, [fileContextMenu, fileName, loadFileList, viewOnly])

  const conflictDiff = useMemo(() => {
    if (!conflictModalOpen || pendingRemoteFile === null) {
      return buildLineDiffPreview('', '')
    }
    return buildLineDiffPreview(conflictLocalContent, pendingRemoteFile.content)
  }, [conflictLocalContent, conflictModalOpen, pendingRemoteFile])

  const captureCursorRestoreTarget = useCallback((view: EditorView): CursorRestoreTarget => {
    const selectionHead = view.state.selection.main.head
    const line = view.state.doc.lineAt(selectionHead)
    const column = selectionHead - line.from
    const leadingSpaces = line.text.length - line.text.trimStart().length
    const row = { ...view.state.field(taskAttributeRows)[line.number - 1], body: line.text }
    const task = parseTaskLine(serializeEditorTaskLine(row))
    const memo = findMemoRegion(view.state.doc.toString())
    return {
      lineText: line.text,
      normalizedLineText: splitEditorTaskLine(normalizeRestoreLine(serializeEditorTaskLine(row, serializeDraftTaskLine))).body,
      trimmedText: line.text.trim(),
      column,
      trimmedColumn: Math.max(0, column - leadingSpaces),
      completed: task.raw === undefined && Boolean(task.end),
      memoOffset:
        memo && selectionHead >= memo.from && selectionHead <= memo.to ? selectionHead - memo.from : undefined,
    }
  }, [])

  const loadCurrentFile = useCallback(async () => {
    const currentUser = userRef.current
    const currentFileName = fileNameRef.current
    if (!db || !currentUser) return

    try {
      const loaded = await loadFile(db, currentUser.uid, currentFileName)
      if (fileNameRef.current !== currentFileName) return
      const normalizedContent = canonicalTaskText(normalizeDocumentText(loaded.content))
      syncedContentRef.current = canonicalTaskText(loaded.content)
      parkedRowsRef.current = []
      pendingRemoteFileRef.current = null
      setPendingRemoteFile(null)
      setConflictLocalContent('')
      setLastSyncedUpdatedAt(loaded.updatedAt)
      setConflictModalOpen(false)
      filterActiveRef.current = false
      filterOpenRef.current = false
      setFilterActive(false)
      setFilterOpen(false)
      filterQueryRef.current = ''
      const view = editorView.current
      if (view) view.dispatch(
        replaceEditorTaskLines(view.state, parseEditorTaskLines(normalizedContent)),
        { effects: filterHighlightCompartment.current.reconfigure([]), annotations: Transaction.addToHistory.of(false) },
      )
      setTodayTaskSummary(summarizeTodayTasks(normalizedContent))
      setCurrentFileRefs(collectFileRefs(normalizedContent))
      updateFileSaveState(normalizedContent)
    } catch {
      if (fileNameRef.current === currentFileName) setFileSaveState('error')
    }
  }, [setFileSaveState, updateFileSaveState])

  const createViewTasks = useCallback((tasks: SourcedTaskLine[]): ViewTask[] => {
    return tasks.map((task) => ({
      ...task,
      id: createEditorTaskId(),
    }))
  }, [])

  const renderVirtualTasks = useCallback((tasks: ViewTask[], options: RenderVirtualTasksOptions = {}) => {
    const { cursorTarget, refreshFilter = true, includeTaskIds = [] } = options
    viewTasksRef.current = tasks
    const visibleIds = new Set([
      ...visibleViewTasksRef.current.map((task) => task.id),
      ...includeTaskIds,
    ])
    const visible = !filterActiveRef.current ? tasks : refreshFilter
      ? tasks.filter((task) => task.line.includes(filterQueryRef.current) ||
        splitEditorTaskLine(task.line).body.includes(filterQueryRef.current))
      : tasks.filter((task) => visibleIds.has(task.id))
    visibleViewTasksRef.current = visible
    const rows = visible.map((task) => ({ id: task.id, ...splitEditorTaskLine(task.line) }))
    const targetIndex = cursorTarget
      ? visible.findIndex(
          (task) =>
            (cursorTarget.id !== undefined && task.id === cursorTarget.id) ||
            (cursorTarget.id === undefined &&
              task.source === cursorTarget.source &&
              task.sourceLineNumber === cursorTarget.sourceLineNumber),
        )
      : -1
    const selection =
      targetIndex >= 0
        ? {
            anchor:
              rows.slice(0, targetIndex).reduce((position, task) => position + task.body.length + 1, 0) +
              Math.min(cursorTarget?.column ?? 0, rows[targetIndex].body.length),
          }
        : undefined
    const view = editorView.current
    if (view) view.dispatch(replaceEditorTaskLines(view.state, rows), {
      sequential: true,
      annotations: [virtualDocumentChange.of(true), Transaction.addToHistory.of(false)],
      ...(selection ? { selection, scrollIntoView: true } : {}),
    })
    setViewSources(sourceMapForTasks(visible))
    setCurrentFileRefs(collectFileRefs(tasks.map((task) => task.line).join('\n')))
  }, [])

  const taskOrderRows = useCallback((view: EditorView, visible: EditorTaskLine[]) => {
    return viewOnlyRef.current
      ? viewTasksRef.current.map(({ id, line }) => ({ id, ...splitEditorTaskLine(line) }))
      : fullEditorTaskRows(view, visible)
  }, [fullEditorTaskRows])

  const applyTaskReorder = useCallback((view: EditorView, action: TaskOrderAction) => {
    const visible = editorTaskLines(view.state)
    const rows = applyTaskOrder(taskOrderRows(view, visible), action)
    if (!rows) return

    if (viewOnlyRef.current) {
      const oldTasks = new Map(viewTasksRef.current.map((task) => [task.id, task]))
      const changedIds = new Set(action.edits.map(({ id }) => id))
      const replacements = new Map<string, Map<number, string>>()
      const tasks = rows.map((row) => {
        const task = oldTasks.get(row.id)!
        if (!changedIds.has(row.id)) return task
        const line = serializeEditorTaskLine(row)
        const lines = replacements.get(task.source) ?? new Map<number, string>()
        lines.set(task.sourceLineNumber, line)
        replacements.set(task.source, lines)
        return { ...task, line }
      })
      const files = new Map(viewFilesRef.current)
      for (const [name, lines] of replacements) {
        const file = files.get(name)
        if (!file) return
        files.set(name, { ...file, content: replaceSourceTaskLines(file.content, lines) })
      }
      viewFilesRef.current = files
      const target = tasks.find(({ id }) => id === action.cursorId)
      renderVirtualTasks(tasks, {
        refreshFilter: false,
        cursorTarget: target ? { ...target, column: action.column } : undefined,
      })
      if (saveStateRef.current !== 'saving') {
        const changed = [...files.values()].some((file) => viewBaseFilesRef.current.get(file.name)?.content !== file.content)
        setFileSaveState(changed ? 'dirty' : 'saved')
      }
      return
    }

    const visibleIds = new Set(visible.map(({ id }) => id))
    const displayed = filterActiveRef.current ? rows.filter(({ id }) => visibleIds.has(id)) : rows
    if (filterActiveRef.current) {
      parkedRowsRef.current = rows.filter(({ id }) => !visibleIds.has(id))
      filterRowOrderRef.current = rows.map(({ id }) => id)
    }
    const index = displayed.findIndex(({ id }) => id === action.cursorId)
    const anchor = index < 0 ? undefined : displayed.slice(0, index).reduce((position, row) =>
      position + row.body.length + 1, Math.min(action.column, displayed[index].body.length))
    const edit = replaceEditorTaskLines(view.state, displayed)
    view.dispatch(edit, {
      sequential: true,
      annotations: Transaction.addToHistory.of(false),
      ...(anchor === undefined ? {} : { selection: { anchor }, scrollIntoView: true }),
    })
    if (!edit.changes && saveStateRef.current !== 'saving' && saveStateRef.current !== 'conflict') {
      updateFileSaveState(currentEditorFullText())
    }
  }, [currentEditorFullText, renderVirtualTasks, setFileSaveState, taskOrderRows, updateFileSaveState])

  const currentTaskOrderAction = useCallback((view: EditorView, direction: -1 | 1 | 'reset') => {
    const { state } = view
    const head = state.selection.main.head
    const line = state.doc.lineAt(head)
    const visible = editorTaskLines(state)
    return planTaskOrder(
      taskOrderRows(view, visible), new Set(visible.map(({ id }) => id)), visible[line.number - 1].id,
      head - line.from, direction,
    )
  }, [taskOrderRows])

  const reorderTaskInEditor = useCallback((view: EditorView, direction: -1 | 1 | 'reset'): boolean => {
    const action = currentTaskOrderAction(view, direction)
    if (!action) return false
    if (action.edits.length || action.positions) {
      view.dispatch({ effects: taskOrderEffect.of(action), annotations: isolateHistory.of('full') })
    }
    return true
  }, [currentTaskOrderAction])

  const loadVirtualView = useCallback(async () => {
    const currentUser = userRef.current
    const selectors = viewSpec ? parseViewRef(viewSpec) : undefined
    if (!db || !currentUser || !selectors) {
      setSaveState('error')
      return
    }

    try {
      const loadedFiles = await loadViewFiles(db, currentUser.uid, selectors)
      const files = loadedFiles.map((file) => {
        const original = canonicalTaskText(file.content)
        const normalized = canonicalTaskText(normalizeDocumentText(original))
        // The view sorts its own rows. Keep source line positions when
        // normalization only changes layout, including after renumbering.
        return { ...file, content: sameDocumentContent(original, normalized) ? original : normalized }
      })
      const tasks = createViewTasks(aggregateTaskLines(files))
      parkedRowsRef.current = []
      filterActiveRef.current = false
      filterOpenRef.current = false
      setFilterActive(false)
      setFilterOpen(false)
      filterQueryRef.current = ''
      editorView.current?.dispatch({ effects: filterHighlightCompartment.current.reconfigure([]) })
      viewFilesRef.current = new Map(files.map((file) => [file.name, { ...file }]))
      viewBaseFilesRef.current = new Map(loadedFiles.map((file) => [file.name, { ...file }]))
      renderVirtualTasks(tasks)
      setTodayTaskSummary(summarizeViewFiles(files))
      setFileSaveState(files.some((file, index) => file.content !== loadedFiles[index]?.content) ? 'dirty' : 'idle')
    } catch {
      setSaveState('error')
    }
  }, [createViewTasks, renderVirtualTasks, setFileSaveState, viewSpec])

  const saveVirtualView = useCallback(async () => {
    const currentUser = userRef.current
    if (!db || !currentUser || saveStateRef.current === 'saving') return

    const view = editorView.current
    const selectionLine = view?.state.doc.lineAt(view.state.selection.main.head)
    const selectedTask = selectionLine
      ? visibleViewTasksRef.current[selectionLine.number - 1]
      : undefined
    const cursorTarget =
      selectedTask && selectionLine
        ? {
            source: selectedTask.source,
            sourceLineNumber: selectedTask.sourceLineNumber,
            column: view!.state.selection.main.head - selectionLine.from,
          }
        : undefined

    const filesBeforeSave = viewFilesRef.current
    const draftLinesByFile = new Map<string, Map<number, string>>()
    for (const task of viewTasksRef.current) {
      const committed = serializeEditorTaskLine(splitEditorTaskLine(task.line), serializeDraftTaskLine)
      if (committed === task.line) continue
      const lines = draftLinesByFile.get(task.source) ?? new Map<number, string>()
      lines.set(task.sourceLineNumber, committed)
      draftLinesByFile.set(task.source, lines)
    }
    const filesToSave = [...filesBeforeSave.values()].map((file) => {
      const drafts = draftLinesByFile.get(file.name)
      const content = drafts ? replaceSourceTaskLines(file.content, drafts) : file.content
      return { ...file, content: canonicalTaskText(content) }
    })
    const changedFiles = filesToSave.filter(
      (file) => viewBaseFilesRef.current.get(file.name)?.content !== file.content,
    )
    if (changedFiles.length) setFileSaveState('saving')
    try {
      if (changedFiles.length) await saveFilesWithRevision(db, currentUser.uid, changedFiles)
      const changedNames = new Set(changedFiles.map((file) => file.name))
      filesToSave.forEach((file) => {
        const revision = file.revision + Number(changedNames.has(file.name))
        const current = viewFilesRef.current.get(file.name) ?? file
        const content = current.content === filesBeforeSave.get(file.name)?.content ? file.content : current.content
        viewFilesRef.current.set(file.name, { ...current, content, revision })
        viewBaseFilesRef.current.set(file.name, { ...file, revision })
      })
      const tasks = aggregateTaskLines(filesToSave)
      if ([...viewFilesRef.current.values()].some(
        (file) => canonicalTaskText(file.content) !== viewBaseFilesRef.current.get(file.name)?.content,
      )) {
        setFileSaveState('dirty')
        return
      }
      // Ctrl+Q only records start/end times.  Apply the usual task ordering
      // once for the batch when it is saved, rather than moving a row after
      // every individual completion.
      const ids = new Map(viewTasksRef.current.map((task) => [JSON.stringify([task.source, task.sourceLineNumber]), task.id]))
      renderVirtualTasks(tasks.map((task) => ({
        ...task,
        id: ids.get(JSON.stringify([task.source, task.sourceLineNumber])) ?? createEditorTaskId(),
      })), { cursorTarget })
      setTodayTaskSummary(summarizeViewFiles(viewFilesRef.current.values()))
      setFileSaveState(changedFiles.length ? 'saved' : 'idle')
    } catch {
      setFileSaveState('error')
    }
  }, [renderVirtualTasks, setFileSaveState])

  const saveCurrentFile = useCallback(async () => {
    const currentUser = userRef.current
    const currentFileName = fileNameRef.current
    const view = editorView.current
    const database = db
    if (viewOnly) {
      await saveVirtualView()
      return
    }
    if (!database || !currentUser || !view || saveStateRef.current === 'saving') return

    setFileSaveState('saving')
    const textToSave = currentEditorFullText()
    const rowsToSave = fullEditorTaskRows(view)
    const normalized = canonicalTaskText(normalizeDocumentText(editorTaskRowsText(rowsToSave, serializeDraftTaskLine)))
    const moves = pendingMovesRef.current
    let moveError = '移動を保存できませんでした。元のファイルにはまだ保存されています。'

    try {
      if (moves.length) {
        const source = await readExistingFile(database, currentUser.uid, currentFileName)
        if (editorView.current !== view || fileNameRef.current !== currentFileName) return
        if (!source) {
          moveError = '移動元のファイルが見つかりません。移動は保留中です。'
          throw new Error(moveError)
        }
        const acceptedContent = pendingRemoteFileRef.current?.content ?? syncedContentRef.current
        if (acceptedContent === undefined || !sameDocumentContent(canonicalTaskText(source.content), canonicalTaskText(acceptedContent))) {
          pendingRemoteFileRef.current = source
          setPendingRemoteFile(source)
          setConflictLocalContent(currentEditorFullText())
          setFileSaveState('conflict')
          setMoveNotice('移動元が別の画面で更新されています。移動は保留中です。')
          return
        }
        const destinations = await Promise.all([...new Set(moves.map((move) => move.destination))]
          .map(async (name) => {
            const file = await readExistingFile(database, currentUser.uid, name)
            if (!file) throw new Error(`移動先「${name}」が見つかりません。移動は保留中です。`)
            const lines = moves.filter((move) => move.destination === name).map((move) => move.line)
            return { ...file, content: appendMovedTasks(file.content, lines) }
          }))
        if (editorView.current !== view || fileNameRef.current !== currentFileName) return
        if (moves !== pendingMovesRef.current) {
          updateFileSaveState(currentEditorFullText())
          return
        }
        await saveFilesWithRevision(database, currentUser.uid, [{ ...source, content: normalized }, ...destinations])
      } else {
        await saveFile(database, currentUser.uid, currentFileName, normalized)
      }
      if (fileNameRef.current !== currentFileName || editorView.current !== view) return
      if (moves.length) {
        for (const move of moves) finishedMovesRef.current.add(move)
        pendingMovesRef.current = pendingMovesRef.current.filter((move) => !finishedMovesRef.current.has(move))
        setMoveNotice(`${moves.length} 件のタスクを移動しました。`)
      }
      syncedContentRef.current = normalized
      pendingRemoteFileRef.current = null
      setPendingRemoteFile(null)
      setConflictLocalContent('')
      setConflictModalOpen(false)
      setTodayTaskSummary(summarizeTodayTasks(normalized))
      // Keep later edits and use the current filter for the saved result.
      const currentContent = currentEditorFullText()
      if (!sameDocumentContent(currentContent, textToSave)) {
        updateFileSaveState(currentContent)
        return
      }
      const selectionHead = view.state.selection.main.head
      const restoreTarget = captureCursorRestoreTarget(view)
      const restoreOffset = cursorOffsetInScroller(view, selectionHead)
      const rows = reconcileEditorTaskLines(rowsToSave, normalized, (line) => canonicalTaskText(normalizeRestoreLine(line)))
      const { visibleRows, parkedRows } = partitionTaskRows(rows, filterQueryRef.current)
      parkedRowsRef.current = parkedRows
      filterRowOrderRef.current = rows.map(({ id }) => id)
      const nextSelection = findSaveCursorPosition(visibleRows.map((row) => row.body).join('\n'), restoreTarget, selectionHead)
      view.dispatch(replaceEditorTaskLines(view.state, visibleRows), {
        sequential: true,
        selection: { anchor: nextSelection },
        scrollIntoView: true,
        annotations: Transaction.addToHistory.of(false),
      })
      restoreCursorOffsetInScroller(view, nextSelection, restoreOffset)
      setFileSaveState('saved')
    } catch (error) {
      if (moves.length) {
        setMoveNotice(error instanceof Error && error.message.startsWith('移動先「') ? error.message : moveError)
      }
      if (fileNameRef.current === currentFileName) setFileSaveState('error')
    }
  }, [captureCursorRestoreTarget, currentEditorFullText, fullEditorTaskRows, saveVirtualView, setFileSaveState, updateFileSaveState, viewOnly])

  const applyFilter = useCallback(
    (input: string) => {
      const view = editorView.current
      if (!view) return
      const query = input.trim()
      if (query === filterQueryRef.current) return
      const fullRows = fullEditorTaskRows(view)
      const fullText = editorTaskRowsText(fullRows)
      const wasActive = filterActiveRef.current
      filterQueryRef.current = query
      filterActiveRef.current = Boolean(query)
      setFilterActive(Boolean(query))
      const highlights = filterHighlightCompartment.current.reconfigure(filterHighlights(query))
      if (viewOnly) {
        renderVirtualTasks(viewTasksRef.current)
        view.dispatch({ effects: highlights })
        return
      }
      // Apply the usual ordering when rebuilding a filtered document, as long
      // as normalization would only change its layout.
      const normalized = wasActive ? canonicalTaskText(normalizeDocumentText(fullText)) : fullText
      const rows = reconcileEditorTaskLines(
        fullRows,
        sameDocumentContent(fullText, normalized) ? normalized : fullText,
      )
      const { visibleRows, parkedRows } = partitionTaskRows(rows, query)
      const selectionHead = view.state.selection.main.head
      const restoreTarget = captureCursorRestoreTarget(view)
      const restoreOffset = cursorOffsetInScroller(view, selectionHead)
      const restorePosition = findSaveCursorPosition(visibleRows.map((row) => row.body).join('\n'), restoreTarget, selectionHead)
      parkedRowsRef.current = parkedRows
      filterRowOrderRef.current = rows.map(({ id }) => id)
      view.dispatch(replaceEditorTaskLines(view.state, visibleRows), {
        sequential: true,
        selection: { anchor: restorePosition },
        scrollIntoView: true,
        effects: highlights,
        annotations: Transaction.addToHistory.of(false),
      })
      restoreCursorOffsetInScroller(view, restorePosition, restoreOffset)
    },
    [captureCursorRestoreTarget, fullEditorTaskRows, renderVirtualTasks, viewOnly],
  )

  const closeFilter = useCallback(() => {
    applyFilter('')
    filterComposingRef.current = false
    filterOpenRef.current = false
    setFilterOpen(false)
    editorView.current?.focus()
  }, [applyFilter])

  const openFilter = useCallback((query = '') => {
    const view = editorView.current
    if (!view) return false
    closeSearchPanel(view)
    filterComposingRef.current = false
    filterOpenRef.current = true
    setFilterInput(query)
    setFilterOpen(true)
    applyFilter(query)
    filterInputRef.current?.focus()
    return true
  }, [applyFilter])

  const toggleFilter = useCallback(() => {
    if (filterOpenRef.current) {
      closeFilter()
    } else {
      openFilter()
    }
    return true
  }, [closeFilter, openFilter])

  useEffect(() => {
    if (filterOpen) filterInputRef.current?.focus()
  }, [filterOpen])

  const openFind = useCallback((view: EditorView) => {
    if (filterOpenRef.current) closeFilter()
    return openSearchPanel(view)
  }, [closeFilter])

  const openReplace = useCallback((view: EditorView) => {
    openFind(view)
    const input = view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]')
    input?.focus()
    input?.select()
    return true
  }, [openFind])

  const openSelectedForecast = useCallback((view: EditorView) => {
    const { doc, selection } = view.state
    const selectedLines = new Set<number>()
    for (const range of selection.ranges) {
      if (range.empty) continue
      const first = doc.lineAt(range.from).number
      const last = doc.lineAt(range.to - 1).number
      for (let number = first; number <= last; number++) selectedLines.add(number)
    }
    if (!selectedLines.size) return
    const kinds = classifyDocumentLines(doc.toString())
    const metadata = view.state.field(taskAttributeRows)
    const rows = [...selectedLines].sort((a, b) => a - b).flatMap((number) =>
      kinds[number - 1] === 'content'
        ? [{ ...metadata[number - 1], body: doc.line(number).text }]
        : [],
    )
    setSelectedForecast(buildSelectedWorkForecast(rows))
  }, [])

  useEffect(() => {
    const handleFilterShortcut = (event: KeyboardEvent) => {
      if (exportSource || attributeDetails || selectedForecast) return
      if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()
      if (event.shiftKey && key === 'f') {
        event.preventDefault()
        if (event.repeat) return
        const view = editorView.current
        const selection = view?.state.selection.main
        const query = view?.hasFocus && selection && !selection.empty
          ? firstNonEmptyLine(view.state.sliceDoc(selection.from, selection.to))?.trim()
          : undefined
        if (query) openFilter(query)
        else toggleFilter()
      } else if (!event.shiftKey && event.target === filterInputRef.current && (key === 'f' || key === 'h')) {
        const view = editorView.current
        if (!view) return
        event.preventDefault()
        if (key === 'h') openReplace(view)
        else openFind(view)
      }
    }
    window.addEventListener('keydown', handleFilterShortcut)
    return () => window.removeEventListener('keydown', handleFilterShortcut)
  }, [attributeDetails, exportSource, openFilter, openFind, openReplace, selectedForecast, toggleFilter])

  useEffect(() => {
    const handleGlobalSidebarShortcut = (event: KeyboardEvent) => {
      if (exportSource || attributeDetails || selectedForecast) return
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.key.toLowerCase() !== 'b') return
      if (event.defaultPrevented) return

      event.preventDefault()
      if (fileDrawerOpen) closeFileDrawer(true)
      else openFileDrawer(true)
    }

    window.addEventListener('keydown', handleGlobalSidebarShortcut)
    return () => window.removeEventListener('keydown', handleGlobalSidebarShortcut)
  }, [attributeDetails, closeFileDrawer, exportSource, fileDrawerOpen, openFileDrawer, selectedForecast])

  useEffect(() => {
    if (!fileContextMenu) return undefined
    const closeContextMenu = () => setFileContextMenu(null)
    window.addEventListener('click', closeContextMenu)
    return () => window.removeEventListener('click', closeContextMenu)
  }, [fileContextMenu])

  const selectedViewTasks = useCallback((view: EditorView): ViewTask[] => {
    const lineNumbers = new Set<number>()
    for (const range of view.state.selection.ranges) {
      if (range.empty) {
        lineNumbers.add(view.state.doc.lineAt(range.head).number)
        continue
      }
      const from = Math.min(range.from, range.to)
      const to = Math.max(range.from, range.to)
      const first = view.state.doc.lineAt(from).number
      const last = view.state.doc.lineAt(Math.max(from, to - 1)).number
      for (let lineNumber = first; lineNumber <= last; lineNumber += 1) lineNumbers.add(lineNumber)
    }
    return [...lineNumbers]
      .sort((a, b) => a - b)
      .map((lineNumber) => visibleViewTasksRef.current[lineNumber - 1])
      .filter((task): task is ViewTask => Boolean(task))
  }, [])

  const pasteDocumentLines = useCallback((view: EditorView, text: string) => {
    const currentLine = view.state.doc.lineAt(view.state.selection.main.head)
    const insert = `\n${text}`
    if (isMemoLineAt(view, currentLine.from)) {
      view.dispatch({
        changes: { from: currentLine.to, insert },
        selection: { anchor: currentLine.to + insert.length },
        userEvent: 'input.paste',
        scrollIntoView: true,
      })
      return true
    }
    const changes = replaceTaskText(view.state, [{ from: currentLine.to, insert }])
    view.dispatch(changes, {
      sequential: true,
      selection: { anchor: changes.changes.newLength - (view.state.doc.length - currentLine.to) },
      userEvent: 'input.paste',
      scrollIntoView: true,
    })
    return true
  }, [])

  const deleteViewTasks = useCallback((view: EditorView) => {
    const selectedTasks = selectedViewTasks(view)
    if (selectedTasks.length === 0) return true

    const selectedIds = new Set(selectedTasks.map((task) => task.id))
    const deletedLineNumbersBySource = new Map<string, number[]>()
    const files = new Map(viewFilesRef.current)
    for (const task of [...selectedTasks].sort(
      (a, b) => a.source.localeCompare(b.source, 'ja') || b.sourceLineNumber - a.sourceLineNumber,
    )) {
      const source = files.get(task.source)
        if (!source) continue
      files.set(task.source, {
        ...source,
        content: deleteSourceTaskLine(source.content, task.sourceLineNumber),
      })
      const deleted = deletedLineNumbersBySource.get(task.source) ?? []
      deleted.push(task.sourceLineNumber)
      deletedLineNumbersBySource.set(task.source, deleted)
    }

    const tasks = viewTasksRef.current
      .filter((task) => !selectedIds.has(task.id))
      .map((task) => ({
        ...task,
        sourceLineNumber:
          task.sourceLineNumber -
          (deletedLineNumbersBySource.get(task.source) ?? []).filter(
            (lineNumber) => lineNumber < task.sourceLineNumber,
          ).length,
      }))
    const remainingVisible = visibleViewTasksRef.current.filter((task) => !selectedIds.has(task.id))
    const mainLineNumber = view.state.doc.lineAt(view.state.selection.main.head).number
    const nextTask = remainingVisible[Math.min(mainLineNumber - 1, remainingVisible.length - 1)]
    viewFilesRef.current = files
    renderVirtualTasks(tasks, {
      refreshFilter: false,
      cursorTarget: nextTask
        ? {
            source: nextTask.source,
            sourceLineNumber: nextTask.sourceLineNumber,
            column: 0,
            id: nextTask.id,
          }
        : undefined,
    })
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
    return true
  }, [renderVirtualTasks, selectedViewTasks])

  const pasteViewTasks = useCallback((view: EditorView, lines: string[], sources: string[]) => {
    const files = new Map(viewFilesRef.current)
    const currentLine = view.state.doc.lineAt(view.state.selection.main.head)
    const currentTask = visibleViewTasksRef.current[currentLine.number - 1]
    const fallbackSource = currentTask?.source ?? viewTasksRef.current[0]?.source
    const pastedTasks: ViewTask[] = []
    for (const [index, line] of lines.entries()) {
      const copiedSource = sources.length === lines.length ? files.get(sources[index]) : undefined
      const source = copiedSource ?? (fallbackSource ? files.get(fallbackSource) : undefined)
      if (!source) continue
      const sourceLineNumber = source.content.split(/\r\n|\n|\r/).length + 1
      files.set(source.name, {
        ...source,
        content: insertSourceTaskLine(source.content, Number.MAX_SAFE_INTEGER, line, false),
      })
      pastedTasks.push({
        id: createEditorTaskId(),
        line,
        source: source.name,
        sourceLineNumber,
      })
    }
    if (pastedTasks.length === 0) return false

    const tasks = [...viewTasksRef.current]
    const currentFullIndex = currentTask ? tasks.findIndex((task) => task.id === currentTask.id) : tasks.length - 1
    tasks.splice(currentFullIndex + 1, 0, ...pastedTasks)
    viewFilesRef.current = files
    const lastPastedTask = pastedTasks.at(-1)!
    renderVirtualTasks(tasks, {
      refreshFilter: false,
      includeTaskIds: pastedTasks.map((task) => task.id),
      cursorTarget: {
        source: lastPastedTask.source,
        sourceLineNumber: lastPastedTask.sourceLineNumber,
        column: splitEditorTaskLine(lastPastedTask.line).body.length,
        id: lastPastedTask.id,
      },
    })
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
    return true
  }, [renderVirtualTasks])

  const replaceViewTextRange = useCallback((view: EditorView, insertedText: string) => {
    const selection = view.state.selection.main
    const from = Math.min(selection.from, selection.to)
    const to = Math.max(selection.from, selection.to)
    const fromLine = view.state.doc.lineAt(from)
    const toLine = view.state.doc.lineAt(to)
    const firstIndex = fromLine.number - 1
    const lastIndex = toLine.number - 1
    const affectedTasks = visibleViewTasksRef.current.slice(firstIndex, lastIndex + 1)
    if (affectedTasks.length === 0) return false

    const prefix = fromLine.text.slice(0, from - fromLine.from)
    const suffix = toLine.text.slice(to - toLine.from)
    const parts = insertedText.replace(/\r\n|\r/g, '\n').split('\n')
    const replacementLines =
      parts.length === 1
        ? [`${prefix}${parts[0]}${suffix}`]
        : [`${prefix}${parts[0]}`, ...parts.slice(1, -1), `${parts.at(-1) ?? ''}${suffix}`]
    const removesWholeLines =
      insertedText.length === 0 &&
      prefix.length === 0 &&
      suffix.length === 0 &&
      from === fromLine.from &&
      to === toLine.to
    const existingLineCount = removesWholeLines ? 0 : Math.min(replacementLines.length, affectedTasks.length)
    const lineForTask = (line: string, fallbackTask: ViewTask): string => {
      const parsed = parseTaskLine(line)
      if (parsed.raw === undefined && parsed.date) return line
      const fallback = parseTaskLine(fallbackTask.line)
      if (fallback.raw !== undefined || !fallback.date) return line
      return `${formatTaskLine({
        date: fallback.date,
        dow: fallback.dow,
        desc: line.trim(),
        attrs: {},
      }).trimStart()} `
    }

    const files = new Map(viewFilesRef.current)
    const updatedLines = new Map<number, string>()
    for (let index = 0; index < existingLineCount; index += 1) {
      const task = affectedTasks[index]
      const source = files.get(task.source)
      if (!source) continue
      const body = lineForTask(replacementLines[index], task)
      const line = serializeEditorTaskLine({ ...splitEditorTaskLine(task.line), body })
      files.set(task.source, {
        ...source,
        content: replaceSourceTaskLine(source.content, task.sourceLineNumber, line),
      })
      updatedLines.set(task.id, line)
    }

    const deletedTasks = affectedTasks.slice(existingLineCount)
    const deletedIds = new Set(deletedTasks.map((task) => task.id))
    const deletedLineNumbersBySource = new Map<string, number[]>()
    for (const task of [...deletedTasks].sort(
      (a, b) => a.source.localeCompare(b.source, 'ja') || b.sourceLineNumber - a.sourceLineNumber,
    )) {
      const source = files.get(task.source)
      if (!source) continue
      files.set(task.source, {
        ...source,
        content: deleteSourceTaskLine(source.content, task.sourceLineNumber),
      })
      const deletedLines = deletedLineNumbersBySource.get(task.source) ?? []
      deletedLines.push(task.sourceLineNumber)
      deletedLineNumbersBySource.set(task.source, deletedLines)
    }

    const newTasks: ViewTask[] = []
    let previousTask = existingLineCount > 0 ? affectedTasks[existingLineCount - 1] : undefined
    for (const rawLine of replacementLines.slice(existingLineCount)) {
      if (!previousTask) break
      const source = files.get(previousTask.source)
      if (!source) break
      const line = serializeTaskLineWithTimeColumns(lineForTask(rawLine, previousTask), [])
      const sourceLineNumber = source.content.split(/\r\n|\n|\r/).length + 1
      files.set(previousTask.source, {
        ...source,
        content: insertSourceTaskLine(source.content, Number.MAX_SAFE_INTEGER, line, false),
      })
      const task: ViewTask = {
        id: createEditorTaskId(),
        line,
        source: previousTask.source,
        sourceLineNumber,
      }
      newTasks.push(task)
      previousTask = task
    }

    const tasks = viewTasksRef.current
      .filter((task) => !deletedIds.has(task.id))
      .map((task) => ({
        ...task,
        line: updatedLines.get(task.id) ?? task.line,
        sourceLineNumber:
          task.sourceLineNumber -
          (deletedLineNumbersBySource.get(task.source) ?? []).filter(
            (lineNumber) => lineNumber < task.sourceLineNumber,
          ).length,
      }))
    const lastExistingTask = existingLineCount > 0 ? affectedTasks[existingLineCount - 1] : undefined
    const insertAfterId = lastExistingTask?.id
    const insertAt = insertAfterId ? tasks.findIndex((task) => task.id === insertAfterId) + 1 : firstIndex
    tasks.splice(Math.max(0, insertAt), 0, ...newTasks)
    viewFilesRef.current = files

    const cursorTask = newTasks.at(-1) ?? lastExistingTask
    const cursorLine = cursorTask ? splitEditorTaskLine(updatedLines.get(cursorTask.id) ?? cursorTask.line).body : ''
    const cursorColumn = Math.max(0, cursorLine.length - suffix.length)
    renderVirtualTasks(tasks, {
      refreshFilter: false,
      includeTaskIds: newTasks.map((task) => task.id),
      cursorTarget: cursorTask
        ? {
            source: cursorTask.source,
            sourceLineNumber: cursorTask.sourceLineNumber,
            column: cursorColumn,
            id: cursorTask.id,
          }
        : undefined,
    })
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
    return true
  }, [renderVirtualTasks])

  const insertViewTask = useCallback((view: EditorView, below = false) => {
    if (view.state.selection.ranges.some((range) => !range.empty)) return true

    const cursor = view.state.selection.main.head
    const currentLine = view.state.doc.lineAt(cursor)
    const currentIndex = currentLine.number - 1
    const visibleTask = visibleViewTasksRef.current[currentIndex]
    const firstUnfilteredTask = filterActiveRef.current ? viewTasksRef.current[0] : undefined
    const currentTask = visibleTask ?? firstUnfilteredTask
    if (!currentTask) return true
    const insertBeforeCurrent = !visibleTask || (!below && cursor === currentLine.from)
    // A new row normally belongs to the row directly above it. At the very
    // top there is no such row, so use the row immediately below instead.
    const referenceIndex = insertBeforeCurrent && currentIndex > 0 ? currentIndex - 1 : currentIndex
    const referenceTask = visibleViewTasksRef.current[referenceIndex] ?? currentTask

    const parsed = parseTaskLine(referenceTask.line)
    if (parsed.raw !== undefined || !parsed.date) return true
    const line = serializeTaskLineWithTimeColumns(newTaskPrefix(parsed.date, parsed.dow, filterQueryRef.current), [])
    const source = viewFilesRef.current.get(referenceTask.source)
    if (!source) return true

    const insertBeforeSource = insertBeforeCurrent && currentIndex === 0
    const newSourceLineNumber = insertBeforeSource
      ? referenceTask.sourceLineNumber
      : referenceTask.sourceLineNumber + 1
    const newTask: ViewTask = {
      id: createEditorTaskId(),
      line,
      source: referenceTask.source,
      sourceLineNumber: newSourceLineNumber,
    }
    const files = new Map(viewFilesRef.current)
    files.set(referenceTask.source, {
      ...source,
      content: insertSourceTaskLine(
        source.content,
        referenceTask.sourceLineNumber,
        line,
        insertBeforeSource,
      ),
    })
    viewFilesRef.current = files

    const tasks = viewTasksRef.current.map((task) => {
      if (task.source !== referenceTask.source) return task
      const shifted = insertBeforeSource
        ? task.sourceLineNumber >= referenceTask.sourceLineNumber
        : task.sourceLineNumber > referenceTask.sourceLineNumber
      return shifted ? { ...task, sourceLineNumber: task.sourceLineNumber + 1 } : task
    })
    const currentFullIndex = tasks.findIndex((task) => task.id === currentTask.id)
    if (currentFullIndex < 0) return true
    const insertAt = insertBeforeCurrent ? currentFullIndex : currentFullIndex + 1
    tasks.splice(insertAt, 0, newTask)
    renderVirtualTasks(tasks, {
      refreshFilter: false,
      includeTaskIds: [newTask.id],
      cursorTarget: {
        source: newTask.source,
        sourceLineNumber: newTask.sourceLineNumber,
        column: splitEditorTaskLine(newTask.line).body.length,
        id: newTask.id,
      },
    })
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
    return true
  }, [renderVirtualTasks])

  const insertDocumentTaskLine = useCallback((view: EditorView) => {
    if (view.state.selection.ranges.some((range) => !range.empty)) return false

    const cursor = view.state.selection.main.head
    if (isMemoLineAt(view, cursor)) {
      view.dispatch({ changes: { from: cursor, to: cursor, insert: '\n' }, selection: { anchor: cursor + 1 } })
      return true
    }
    const currentLine = view.state.doc.lineAt(cursor)
    const insertAtBeginning = cursor === currentLine.from
    // At a line's beginning, Enter creates a row above it, so inherit from
    // that new row's actual upper neighbor. Otherwise the current row is the
    // one immediately above the newly created row.
    const referenceLine =
      insertAtBeginning && currentLine.number > 1
        ? view.state.doc.line(currentLine.number - 1)
        : currentLine
    const referenceTask = parseTaskLine(referenceLine.text)
    const date = referenceTask.raw === undefined && referenceTask.date ? referenceTask.date : todayJst()
    const followingText = insertAtBeginning ? '' : currentLine.text.slice(cursor - currentLine.from)
    const prefix = newTaskPrefix(date, weekdayForDate(date), filterQueryRef.current, followingText)
    const insert = view.state.doc.length === 0 ? prefix : insertAtBeginning ? `${prefix}\n` : `\n${prefix}`
    const insertFrom = insertAtBeginning ? currentLine.from : cursor
    view.dispatch({
      changes: { from: insertFrom, to: insertFrom, insert },
      selection: { anchor: insertFrom + (insertAtBeginning ? prefix.length : insert.length) },
      scrollIntoView: true,
    })
    return true
  }, [])

  const insertDocumentTaskLineBelow = useCallback((view: EditorView) => {
    if (view.state.selection.ranges.some((range) => !range.empty)) return false

    const cursor = view.state.selection.main.head
    const currentLine = view.state.doc.lineAt(cursor)
    if (isMemoLineAt(view, cursor)) {
      view.dispatch({
        changes: { from: currentLine.to, to: currentLine.to, insert: '\n' },
        selection: { anchor: currentLine.to + 1 },
        scrollIntoView: true,
      })
      return true
    }
    const currentTask = parseTaskLine(currentLine.text)
    const date = currentTask.raw === undefined && currentTask.date ? currentTask.date : todayJst()
    const prefix = newTaskPrefix(date, weekdayForDate(date), filterQueryRef.current)
    const insert = view.state.doc.length === 0 ? prefix : `\n${prefix}`
    view.dispatch({
      changes: { from: currentLine.to, to: currentLine.to, insert },
      selection: { anchor: currentLine.to + insert.length },
      scrollIntoView: true,
    })
    return true
  }, [])

  const toggleViewTaskStartEnd = useCallback((view: EditorView) => {
    const lineNumbers = new Set<number>()
    if (view.state.selection.ranges.some((range) => !range.empty)) {
      view.state.selection.ranges.forEach((range) => {
        const from = Math.min(range.from, range.to)
        const to = Math.max(range.from, range.to)
        const first = view.state.doc.lineAt(from).number
        const last = view.state.doc.lineAt(Math.max(from, to - 1)).number
        for (let lineNumber = first; lineNumber <= last; lineNumber += 1) lineNumbers.add(lineNumber)
      })
    } else {
      lineNumbers.add(view.state.doc.lineAt(view.state.selection.main.head).number)
    }

    const mainLine = view.state.doc.lineAt(view.state.selection.main.head)
    const mainTask = visibleViewTasksRef.current[mainLine.number - 1]
    const cursorTarget = mainTask
      ? { source: mainTask.source, sourceLineNumber: mainTask.sourceLineNumber, column: view.state.selection.main.head - mainLine.from }
      : undefined
    let changed = false
    const files = new Map(viewFilesRef.current)
    const selectedTasks = [...lineNumbers]
      .map((lineNumber) => visibleViewTasksRef.current[lineNumber - 1])
      .filter((task): task is ViewTask => Boolean(task))
      .sort(
        (a, b) =>
          a.source.localeCompare(b.source, 'ja') || a.sourceLineNumber - b.sourceLineNumber,
      )
    const updatedLines = new Map<number, string>()
    const insertedTasks: ViewTask[] = []
    const insertedAfterBySource = new Map<string, number[]>()
    const sourceTaskKey = (task: Pick<ViewTask, 'id'>) => task.id

    for (const task of selectedTasks) {
      if (!task) continue
      const source = files.get(task.source)
      if (!source) continue
      const result = toggleTaskStartEndLineWithNext(task.line)
      if (result.line === task.line && !result.nextLine) continue
      const priorInsertions = insertedAfterBySource.get(task.source) ?? []
      const shiftedLineNumber = task.sourceLineNumber + priorInsertions.length
      files.set(task.source, {
        ...source,
        content: replaceSourceTaskLine(source.content, shiftedLineNumber, result.line, result.nextLine),
      })
      updatedLines.set(sourceTaskKey(task), result.line)
      if (result.nextLine) {
        priorInsertions.push(task.sourceLineNumber)
        insertedAfterBySource.set(task.source, priorInsertions)
        insertedTasks.push({
          line: result.nextLine,
          source: task.source,
          sourceLineNumber: shiftedLineNumber + 1,
          id: createEditorTaskId(),
        })
      }
      changed = true
    }

    if (!changed) return true
    viewFilesRef.current = files
    const shiftedLineNumber = (task: ViewTask) =>
      task.sourceLineNumber +
      (insertedAfterBySource.get(task.source) ?? []).filter((lineNumber) => lineNumber < task.sourceLineNumber)
        .length
    const tasks = viewTasksRef.current.map((task) => ({
      ...task,
      line: updatedLines.get(sourceTaskKey(task)) ?? task.line,
      sourceLineNumber: shiftedLineNumber(task),
    }))
    // Do not sort while recording a start/end time: this mirrors ordinary
    // editing, where Ctrl+Q changes only the line text until Ctrl+S.
    renderVirtualTasks([...tasks, ...insertedTasks], {
      refreshFilter: false,
      cursorTarget: cursorTarget && {
        ...cursorTarget,
        sourceLineNumber:
          cursorTarget.sourceLineNumber +
          (insertedAfterBySource.get(cursorTarget.source) ?? []).filter(
            (lineNumber) => lineNumber < cursorTarget.sourceLineNumber,
          ).length,
      },
    })
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
    return true
  }, [renderVirtualTasks])

  const toggleCurrentLineStartEnd = useCallback((view: EditorView) => {
    if (viewOnly) return toggleViewTaskStartEnd(view)
    const transaction = toggleSelectedTaskTimes(view.state)
    if (transaction) view.dispatch(transaction)
    return true
  }, [toggleViewTaskStartEnd, viewOnly])

  const shiftSelectedTaskDates = useCallback((view: EditorView, deltaDays: number) => {
    if (viewOnly) return true
    const selectionSnapshot = view.state.selection.ranges.map((range) => {
      const positionToLineColumn = (position: number) => {
        const line = view.state.doc.lineAt(position)
        return { lineNumber: line.number, column: position - line.from }
      }
      return {
        anchor: positionToLineColumn(range.anchor),
        head: positionToLineColumn(range.head),
      }
    })
    const changes = selectedTaskLineNumbers(view.state)
      .flatMap((lineNumber) => {
        const line = view.state.doc.line(lineNumber)
        if (isMemoLineAt(view, line.from)) return []
        const result = shiftTaskDateLine(editorTaskLineText(view.state, line), deltaDays)
        return result.changed ? [{ from: line.from, to: line.to, insert: result.line }] : []
      })

    if (changes.length === 0) return true

    const updatedLines = replaceTaskText(view.state, changes, true)
    const nextDoc = updatedLines.changes.apply(view.state.doc)
    const selection = EditorSelection.create(
      selectionSnapshot.map((range) => {
        const lineColumnToPosition = ({ lineNumber, column }: { lineNumber: number; column: number }) => {
          const line = nextDoc.line(lineNumber)
          return line.from + Math.min(column, line.length)
        }
        return EditorSelection.range(lineColumnToPosition(range.anchor), lineColumnToPosition(range.head))
      }),
      view.state.selection.mainIndex,
    )

    view.dispatch(updatedLines, { sequential: true, selection })
    return true
  }, [viewOnly])

  const syncVirtualTaskEdits = useCallback((update: ViewUpdate) => {
    const files = new Map(viewFilesRef.current)
    const updatedLines = new Map<number, string>()
    const rowEdits = new Map(update.transactions.flatMap((transaction) => transaction.effects.flatMap(
      (effect) => effect.is(editTaskRow) ? [[effect.value.id, effect.value] as const] : [],
    )))
    const numbers = new Map<number, number>()
    const visibleRows = update.state.field(taskAttributeRows)
    update.changes.iterChanges((_from, _to, from) => {
      const line = update.state.doc.lineAt(from)
      numbers.set(visibleRows[line.number - 1].id, line.number)
    })
    const visibleNumberById = new Map(visibleViewTasksRef.current.map((task, index) => [task.id, index + 1]))
    for (const id of rowEdits.keys()) {
      const number = visibleNumberById.get(id)
      if (number !== undefined) numbers.set(id, number)
    }
    const touched = new Set([...numbers.keys(), ...rowEdits.keys()])
    for (const task of viewTasksRef.current) {
      if (!touched.has(task.id)) continue
      const number = numbers.get(task.id)
      const edit = rowEdits.get(task.id)
      const source = files.get(task.source)
      if (!source) continue

      let line: string
      if (number !== undefined) {
        line = editorTaskLineText(update.state, update.state.doc.line(number))
      } else {
        if (!edit) continue
        line = serializeEditorTaskLine(applyTaskRowEdit({ id: task.id, ...splitEditorTaskLine(task.line) }, edit))
      }
      if (line === task.line) continue
      files.set(task.source, {
        ...source,
        content: replaceSourceTaskLine(source.content, task.sourceLineNumber, line),
      })
      updatedLines.set(task.id, line)
    }

    if (updatedLines.size === 0) return
    viewFilesRef.current = files
    const tasks = viewTasksRef.current.map((task) => ({
      ...task,
      line: updatedLines.get(task.id) ?? task.line,
    }))
    viewTasksRef.current = tasks
    // Keep the current Filter result as a task-ID snapshot while editing.
    // Re-evaluating it here could remove the edited row from the lookup while
    // it is still rendered, causing subsequent input to target another file.
    const displayedTaskIds = new Set(visibleViewTasksRef.current.map((task) => task.id))
    visibleViewTasksRef.current = tasks.filter((task) => displayedTaskIds.has(task.id))
    setCurrentFileRefs(collectFileRefs(tasks.map((task) => task.line).join('\n')))
    setTodayTaskSummary(summarizeViewFiles(files.values()))
    setSaveState('dirty')
  }, [])

  const openReference = useCallback(async (ref: string) => {
    if (isUrlRef(ref)) {
      window.open(ref, '_blank', 'noopener,noreferrer')
      return
    }

    if (parseViewRef(ref)) {
      window.open(viewUrl(ref), '_blank', 'noopener,noreferrer')
      return
    }

    const nextName = ref.replace(/\.txt$/i, '') || 'main'
    const currentUser = userRef.current
    if (db && currentUser) {
      try {
        await ensureFileFromDefault(db, currentUser.uid, nextName)
      } catch (err) {
        window.alert(err instanceof Error ? err.message : 'Failed to create ref file')
        return
      }
    }
    window.open(fileUrl(nextName), '_blank', 'noopener,noreferrer')
  }, [])

  const openRef = useCallback(async () => {
    const view = editorView.current
    if (!view) return

    const cursor = view.state.selection.main.head
    const line = view.state.doc.lineAt(cursor)
    const ref = getRefValueFromLine(line.text, cursor - line.from) ??
      getRefValueFromLine(editorTaskLineText(view.state, line))
    if (ref) await openReference(ref)
  }, [openReference])

  const openAttributeDetails = useCallback((details: TaskAttributeDetails) => {
    setAttributeInput('')
    setAttributeError('')
    setAttributeDetails(details)
  }, [])

  const editCurrentTaskAttributes = useCallback((view: EditorView) => {
    const line = view.state.doc.lineAt(view.state.selection.main.head)
    if (isMemoLineAt(view, line.from)) return false
    const row = view.state.field(taskAttributeRows)[line.number - 1]
    const { date, start, end } = parseTaskLine(serializeEditorTaskLine({ ...row, body: line.text }))
    if (!date) return false
    const attributes = row.attributes.filter((token) => !token.startsWith('order:'))
    const text = [start && `開始 ${start}`, end && `完了 ${end}`, attributes.join(' ')].filter(Boolean).join('\n')
    openAttributeDetails({ id: row.id, title: 'タスク属性', text })
    return true
  }, [openAttributeDetails])

  const applyAttributePush = () => {
    const view = editorView.current
    if (!view || !attributeDetails) return
    const rows = view.state.field(taskAttributeRows)
    const index = rows.findIndex(({ id }) => id === attributeDetails.id)
    if (index < 0) {
      setAttributeError('編集するタスクが見つかりません。')
      return
    }
    try {
      const line = view.state.doc.line(index + 1)
      const { id, attributes: before } = rows[index]
      const { body, attributes: after } = pushTaskLineAttributes(line.text, before, attributeInput)
      const names = new Set([...before, ...after].map(matchTaskAttributeName))
      const edits = [...names].map((name) => ({
        name,
        from: before.filter((token) => matchTaskAttributeName(token) === name),
        to: after.filter((token) => matchTaskAttributeName(token) === name),
      })).filter(({ from, to }) => from.length !== to.length || from.some((value, index) => value !== to[index]))
      const changes = body === line.text ? undefined : { from: line.from, to: line.to, insert: body }
      if (changes || edits.length) {
        view.dispatch({
          changes,
          effects: edits.length ? editTaskRow.of({ id, edits }) : undefined,
          annotations: isolateHistory.of('full'),
        })
      }
      attributeDialogRef.current?.close()
      view.focus()
    } catch (error) {
      setAttributeError(error instanceof Error ? error.message : String(error))
    }
  }

  const activeAttributeRef = attributeDetails?.title === '参照先'
    ? getRefValueFromLine(`2099/01/01 task ${attributeDetails.text.replaceAll('\n', ' ')}`)
    : undefined

  const openExport = useCallback(() => {
    const view = editorView.current
    if (!view) return
    setSessionMenuOpen(false)
    setExportSource({
      text: editorTaskText(view.state, serializeTaskLineWithTimeColumns),
      filtered: filterActiveRef.current,
      fileName: fileNameRef.current,
    })
  }, [])

  const doneCurrentLine = useCallback(() => {
    const view = editorView.current
    if (!view) return
    toggleCurrentLineStartEnd(view)
    view.focus()
  }, [toggleCurrentLineStartEnd])

  const openConflictResolver = useCallback(() => {
    if (pendingRemoteFileRef.current !== null) {
      setConflictModalOpen(true)
    }
  }, [])

  const resolveConflictWithLocal = useCallback(() => {
    setConflictModalOpen(false)
    void saveCurrentFile()
  }, [saveCurrentFile])

  const resolveConflictWithRemote = useCallback(() => {
    const view = editorView.current
    const remoteFile = pendingRemoteFileRef.current
    if (!view || remoteFile === null) return
    const remoteContent = canonicalTaskText(remoteFile.content)
    if (pendingMovesRef.current.length) {
      for (const move of pendingMovesRef.current) finishedMovesRef.current.add(move)
      pendingMovesRef.current = []
      setMoveNotice('リモートを読み込み、保留中の移動を取り消しました。')
    }

    syncedContentRef.current = remoteContent
      parkedRowsRef.current = []
    pendingRemoteFileRef.current = null
    setPendingRemoteFile(null)
    setConflictLocalContent('')
    filterActiveRef.current = false
    filterOpenRef.current = false
    setFilterActive(false)
    setFilterOpen(false)
    filterQueryRef.current = ''
    filterComposingRef.current = false
    setConflictModalOpen(false)
    const rows = parseEditorTaskLines(remoteContent)
    const body = rows.map((row) => row.body).join('\n')
    view.dispatch(replaceEditorTaskLines(view.state, rows), {
      sequential: true,
      effects: filterHighlightCompartment.current.reconfigure([]),
      selection: { anchor: Math.min(view.state.selection.main.head, body.length) },
      scrollIntoView: true,
      annotations: Transaction.addToHistory.of(false),
    })
    setTodayTaskSummary(summarizeTodayTasks(remoteContent))
    setCurrentFileRefs(collectFileRefs(remoteContent))
    setLastSyncedUpdatedAt(remoteFile.updatedAt)
    setFileSaveState('saved')
    view.focus()
  }, [setFileSaveState])

  useEffect(() => {
    if (!viewOnly) updateHashFileName(fileName)
  }, [fileName, viewOnly])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (viewOnly) void loadVirtualView()
      else void loadCurrentFile()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [fileName, loadCurrentFile, loadVirtualView, user, viewOnly])

  useEffect(() => {
    if (viewOnly || !db || !user) return undefined

    return subscribeFile(
      db,
      user.uid,
      fileName,
      (remoteFile) => {
        const view = editorView.current
        if (!view) return
        if (saveStateRef.current === 'saving') {
          setLastSyncedUpdatedAt(remoteFile.updatedAt)
          return
        }

        const currentContent = currentEditorFullText()
        const remoteContent = canonicalTaskText(remoteFile.content)
        if (!pendingMovesRef.current.length && sameDocumentContent(currentContent, remoteContent)) {
          syncedContentRef.current = remoteContent
          pendingRemoteFileRef.current = null
          setPendingRemoteFile(null)
          setConflictLocalContent('')
          setConflictModalOpen(false)
          setLastSyncedUpdatedAt(remoteFile.updatedAt)
          setFileSaveState('saved')
          return
        }

        const syncedContent = syncedContentRef.current
        if (saveStateRef.current !== 'conflict' && syncedContent !== undefined &&
          sameDocumentContent(syncedContent, remoteContent)) {
          setLastSyncedUpdatedAt(remoteFile.updatedAt)
          return
        }

        if (saveStateRef.current !== 'saved' || filterActiveRef.current) {
          pendingRemoteFileRef.current = remoteFile
          setPendingRemoteFile(remoteFile)
          setConflictLocalContent(currentContent)
          setFileSaveState('conflict')
          return
        }

        const rows = parseEditorTaskLines(remoteContent)
        const body = rows.map((row) => row.body).join('\n')
        const selectionHead = Math.min(view.state.selection.main.head, body.length)
        syncedContentRef.current = remoteContent
        view.dispatch(replaceEditorTaskLines(view.state, rows), {
          sequential: true,
          annotations: Transaction.addToHistory.of(false),
          selection: { anchor: selectionHead },
          scrollIntoView: true,
        })
        setTodayTaskSummary(summarizeTodayTasks(remoteFile.content))
        setCurrentFileRefs(collectFileRefs(remoteFile.content))
        setLastSyncedUpdatedAt(remoteFile.updatedAt)
        setFileSaveState('saved')
      },
      () => {
        if (saveStateRef.current === 'saved') setFileSaveState('error')
      },
    )
  }, [currentEditorFullText, fileName, setFileSaveState, user, viewOnly])

  useEffect(() => {
    if (!editorHost.current || editorView.current) return undefined

    editorView.current = new EditorView({
      parent: editorHost.current,
      doc: '',
      dispatchTransactions(transactions, view) {
        const effects = transactions.flatMap((transaction) => transaction.effects)
        view.update(transactions)
        for (const effect of effects) {
          if (effect.is(taskMoveEffect)) applyTaskMove(view, effect.value)
          if (effect.is(taskOrderEffect)) applyTaskReorder(view, effect.value)
        }
      },
      extensions: [
        editaskSetup,
        taskAttributeRows,
        taskAttributeHistory,
        compactPastedTaskTimes,
        taskMoveHistory,
        taskOrderHistory,
        search(),
        EditorState.phrases.of({
          'match case': '大文字と小文字を区別',
          regexp: '正規表現',
          'by word': '単語単位で検索',
        }),
        filterHighlightCompartment.current.of([]),
        filterHighlightTheme,
        sourceGutterCompartment.current.of([]),
        readOnlyCompartment.current.of([
          EditorState.readOnly.of(false),
          EditorView.editable.of(true),
        ]),
        EditorState.transactionFilter.of((transaction) => {
          if (
            !viewOnlyRef.current ||
            !transaction.docChanged ||
            transaction.annotation(virtualDocumentChange)
          ) {
            return transaction
          }

          let editsExistingLineOnly = true
          transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            if (
              transaction.startState.doc.lineAt(fromA).number !==
                transaction.startState.doc.lineAt(toA).number ||
              /[\r\n]/.test(inserted.toString())
            ) {
              editsExistingLineOnly = false
            }
          })
          return editsExistingLineOnly ? transaction : []
        }),
        refHighlightCompartment.current.of(editaskHighlightExtensions()),
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-f',
              run: openFind,
              preventDefault: true,
              scope: 'editor search-panel',
            },
            {
              key: 'Mod-h',
              run: openReplace,
              preventDefault: true,
              scope: 'editor search-panel',
            },
            ...['F3', 'Mod-g'].map((key) => ({
              key,
              run: (view: EditorView) => filterOpenRef.current ? openFind(view) : findNext(view),
              shift: (view: EditorView) => filterOpenRef.current ? openFind(view) : findPrevious(view),
              preventDefault: true,
              scope: 'editor search-panel',
            })),
            {
              key: 'Escape',
              run: () => {
                if (!filterOpenRef.current) return false
                closeFilter()
                return true
              },
            },
            {
              key: 'Mod-Shift-m',
              run: (view) => {
                openSelectedForecast(view)
                // Consume the shortcut even without a selection, ahead of the lint panel.
                return true
              },
            },
            {
              key: 'Mod-Shift-d',
              run: selectNextOccurrence,
              preventDefault: true,
            },
            {
              key: 'Enter',
              run: (view) => (viewOnly ? insertViewTask(view) : insertDocumentTaskLine(view)),
              preventDefault: true,
            },
            {
              key: 'Ctrl-Enter',
              run: (view) => (viewOnly ? insertViewTask(view, true) : insertDocumentTaskLineBelow(view)),
              preventDefault: true,
            },
            {
              key: 'Backspace',
              run: (view) => {
                if (!viewOnlyRef.current || !view.state.selection.ranges.some((range) => !range.empty)) {
                  return false
                }
                return replaceViewTextRange(view, '')
              },
            },
            {
              key: 'Delete',
              run: (view) => {
                if (!viewOnlyRef.current || !view.state.selection.ranges.some((range) => !range.empty)) {
                  return false
                }
                return replaceViewTextRange(view, '')
              },
            },
            {
              key: 'Mod-q',
              run: toggleCurrentLineStartEnd,
              preventDefault: true,
            },
            {
              key: 'Mod-ArrowUp',
              run: (view) => reorderTaskInEditor(view, -1),
              preventDefault: true,
            },
            {
              key: 'Mod-ArrowDown',
              run: (view) => reorderTaskInEditor(view, 1),
              preventDefault: true,
            },
            {
              key: 'Mod-Shift-ArrowUp',
              run: (view) => shiftSelectedTaskDates(view, -1),
              preventDefault: true,
            },
            {
              key: 'Mod-Shift-ArrowDown',
              run: (view) => shiftSelectedTaskDates(view, 1),
              preventDefault: true,
            },
          ]),
        ),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const hasSelection = update.state.selection.ranges.some((range) => !range.empty)
            const hadSelection = update.startState.selection.ranges.some((range) => !range.empty)
            if (hasSelection !== hadSelection) setHasForecastSelection(hasSelection)
          }
          const rowEdits = update.transactions.flatMap((transaction) => transaction.effects.flatMap(
            (effect) => effect.is(editTaskRow) ? [effect.value] : [],
          ))
          if (!viewOnlyRef.current && rowEdits.length) {
            const edits = new Map(rowEdits.map((edit) => [edit.id, edit]))
            parkedRowsRef.current = parkedRowsRef.current.map((row) =>
              edits.has(row.id) ? applyTaskRowEdit(row, edits.get(row.id)!) : row)
          }
          if (update.docChanged || rowEdits.length) {
            const isDirectVirtualEdit =
              viewOnlyRef.current &&
              update.transactions.some(
                (transaction) =>
                  (transaction.docChanged || rowEdits.length) && !transaction.annotation(virtualDocumentChange),
              )
            if (isDirectVirtualEdit) {
              syncVirtualTaskEdits(update)
              return
            }
            const currentText = currentEditorFullText()
            setCurrentFileRefs(collectFileRefs(currentText))
            if (!viewOnlyRef.current) setMoveRoutes(taskMoveRoutes(currentText))
            if (!viewOnlyRef.current && saveStateRef.current !== 'saving' && saveStateRef.current !== 'conflict') {
              updateFileSaveState(currentText)
            }
            if (!viewOnlyRef.current && rowEdits.length) setTodayTaskSummary(summarizeTodayTasks(currentText))
          }
        }),
        EditorView.domEventHandlers({
          mousedown(event, view) {
            if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false
            const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
            if (position === null) return false

            const line = view.state.doc.lineAt(position)
            const url = findHttpUrls(line.text).find(
              (candidate) => position >= line.from + candidate.from && position < line.from + candidate.to,
            )
            if (url) {
              event.preventDefault()
              window.open(url.url, '_blank', 'noopener,noreferrer')
              return true
            }

            const ref = getRefValueFromLine(line.text, position - line.from)
            if (ref && (isSingleFileRef(ref) || isMemoLineAt(view, position))) {
              event.preventDefault()
              void openReference(ref)
              return true
            }

            return false
          },
          keydown(event, view) {
            if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey &&
              !event.isComposing && !event.repeat) {
              // Shift changes event.key to a symbol on the main number row.
              const digit = /^(?:Digit|Numpad)([0-9])$/.exec(event.code)?.[1]
              if (digit && moveSelectedTasks(view, digit)) {
                event.preventDefault()
                return true
              }
            }
            const hasTextSelection = view.state.selection.ranges.some((range) => !range.empty)
            // A selection in an Execution view can cross source files, so a
            // native deletion would be rejected by the virtual-document
            // transaction guard. Treat Backspace/Delete as a cut without
            // putting anything on the clipboard instead.
            if (
              viewOnlyRef.current &&
              hasTextSelection &&
              (event.key === 'Backspace' || event.key === 'Delete')
            ) {
              event.preventDefault()
              return replaceViewTextRange(view, '')
            }
            if (event.ctrlKey && event.key.toLowerCase() === 's') {
              event.preventDefault()
              if (saveStateRef.current === 'conflict') openConflictResolver()
              else void saveCurrentFile()
              return true
            }
            if (event.ctrlKey && event.key.toLowerCase() === 'r') {
              event.preventDefault()
              void openRef()
              return true
            }
            if ((event.ctrlKey || event.metaKey) && event.altKey && event.key.toLowerCase() === 'a') {
              if (!editCurrentTaskAttributes(view)) return false
              event.preventDefault()
              return true
            }
            return false
          },
          copy(event, view) {
            const data = event.clipboardData
            if (!data || view.state.selection.ranges.some((range) => !range.empty)) return false
            if (viewOnlyRef.current) {
              const tasks = selectedViewTasks(view)
              if (tasks.length === 0) return false
              writeLineClipboard(data, tasks.map((task) => task.line), tasks.map((task) => task.source))
            } else {
              const line = view.state.doc.lineAt(view.state.selection.main.head)
              writeLineClipboard(data, [editorTaskLineText(view.state, line)])
            }
            event.preventDefault()
            return true
          },
          paste(event, view) {
            const data = event.clipboardData
            if (!data) return false
            const isLinePaste =
              !view.state.selection.ranges.some((range) => !range.empty) &&
              data.types.includes(LINE_CLIPBOARD_MIME)
            const text = data.getData('text/plain').replace(/\r\n?/g, '\n')
            if (isLinePaste) {
              const pasted = viewOnlyRef.current
                ? pasteViewTasks(view, text.split('\n'), readLineClipboardSources(data))
                : pasteDocumentLines(view, text)
              if (!pasted) return false
              event.preventDefault()
              return true
            }

            // In an Execution view each displayed row can belong to a
            // different file, so route ordinary text pastes through the
            // source mapping rather than letting the native edit be rejected.
            if (!viewOnlyRef.current || !data.types.includes('text/plain')) return false
            event.preventDefault()
            return replaceViewTextRange(view, text)
          },
          cut(event, view) {
            const data = event.clipboardData
            if (!viewOnlyRef.current || !data) return false
            if (view.state.selection.ranges.every((range) => range.empty)) {
              const tasks = selectedViewTasks(view)
              if (tasks.length === 0) return false
              writeLineClipboard(data, tasks.map((task) => task.line), tasks.map((task) => task.source))
              event.preventDefault()
              return deleteViewTasks(view)
            }
            const selection = view.state.selection.main
            data.setData('text/plain', view.state.sliceDoc(selection.from, selection.to))
            event.preventDefault()
            return replaceViewTextRange(view, '')
          },
        }),
      ],
    })

    return () => {
      editorView.current?.destroy()
      editorView.current = null
    }
  }, [
    applyTaskMove,
    applyTaskReorder,
    currentEditorFullText,
    editCurrentTaskAttributes,
    closeFilter,
    moveSelectedTasks,
    deleteViewTasks,
    pasteDocumentLines,
    pasteViewTasks,
    replaceViewTextRange,
    reorderTaskInEditor,
    openConflictResolver,
    openRef,
    openReference,
    openSelectedForecast,
    saveCurrentFile,
    selectedViewTasks,
    shiftSelectedTaskDates,
    syncVirtualTaskEdits,
    insertViewTask,
    insertDocumentTaskLine,
    insertDocumentTaskLineBelow,
    toggleCurrentLineStartEnd,
    openFind,
    openReplace,
    updateFileSaveState,
    viewOnly,
  ])

  useEffect(() => {
    const view = editorView.current
    if (!view) return
    view.dispatch({
      effects: [
        sourceGutterCompartment.current.reconfigure(viewOnly ? sourceGutter(viewSources, openFileInNewTab) : []),
        readOnlyCompartment.current.reconfigure([
          EditorState.readOnly.of(false),
          EditorView.editable.of(true),
        ]),
      ],
    })
  }, [filterActive, openFileInNewTab, viewOnly, viewSources])

  useEffect(() => {
    const view = editorView.current
    if (!view) return
    view.dispatch({
      effects: refHighlightCompartment.current.reconfigure(
        editaskHighlightExtensions(indexedFileNames, openAttributeDetails),
      ),
    })
  }, [indexedFileNames, openAttributeDetails])

  useEffect(() => {
    const dialog = attributeDialogRef.current
    if (attributeDetails && dialog && !dialog.open) dialog.showModal()
  }, [attributeDetails])

  return (
    <main className={`app-shell${fileDrawerOpen ? ' file-drawer-open' : ''}`}>
      {fileDrawerOpen && <div className="file-drawer-backdrop" onClick={() => closeFileDrawer()} />}
      <aside id="file-drawer" className="file-drawer" aria-label="Files">
        <form
          className="file-quick-search"
          onSubmit={(event) => {
            event.preventDefault()
            const selected = quickSearchResults[quickSearchIndex]
            openQuickSearchTarget(selected?.value ?? quickSearchQuery)
          }}
        >
          <input
            ref={quickSearchInputRef}
            value={quickSearchQuery}
            onChange={(event) => {
              setQuickSearchQuery(event.target.value)
              setQuickSearchIndex(0)
            }}
            onFocus={() => setQuickSearchFocused(true)}
            onBlur={() => setQuickSearchFocused(false)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && quickSearchResults.length > 0) {
                event.preventDefault()
                setQuickSearchIndex((index) => Math.min(index + 1, quickSearchResults.length - 1))
              } else if (event.key === 'ArrowUp' && quickSearchResults.length > 0) {
                event.preventDefault()
                setQuickSearchIndex((index) => Math.max(index - 1, 0))
              } else if (event.key === 'Escape') {
                setQuickSearchQuery('')
                setQuickSearchIndex(0)
                event.currentTarget.blur()
              }
            }}
            placeholder="ファイルまたはViewを開く"
            aria-label="ファイルまたは統合ビューを開く"
            aria-autocomplete="list"
            aria-controls="file-quick-search-results"
            aria-expanded={quickSearchVisible}
          />
          <button type="submit" disabled={!quickSearchQuery.trim()}>
            開く
          </button>
          <button
            type="button"
            className="file-drawer-icon-button"
            onClick={() => closeFileDrawer(true)}
            aria-label="閉じる"
            title="閉じる"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
          {quickSearchVisible && (
            <div id="file-quick-search-results" className="file-quick-search-results" role="listbox">
              {quickSearchResults.length > 0 ? (
                quickSearchResults.map((candidate, index) => (
                  <button
                    key={`${candidate.kind}:${candidate.value}`}
                    type="button"
                    role="option"
                    aria-selected={index === quickSearchIndex}
                    className={index === quickSearchIndex ? 'active' : ''}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => openQuickSearchTarget(candidate.value)}
                  >
                    <span>{candidate.label}</span>
                    <small>{candidate.kind === 'folder' ? '配下を統合表示' : '編集'}</small>
                  </button>
                ))
              ) : (
                <p>一致するファイルはありません。入力名で開けます。</p>
              )}
            </div>
          )}
        </form>
        <div className="file-drawer-controls">
          <label htmlFor="file-sort">ファイル並び順</label>
          <select
            id="file-sort"
            value={fileSort}
            onChange={(event) => setFileSort(event.target.value as FileSort)}
          >
            <option value="updated">新しい順</option>
            <option value="name">abc順</option>
          </select>
          <button
            type="button"
            className="file-drawer-refresh-button"
            onClick={() => void loadFileList()}
            disabled={fileListLoading}
          >
            更新
          </button>
        </div>
        <div className="file-drawer-filter" aria-label="ファイル表示">
          <span>表示</span>
          <button
            type="button"
            className={fileDisplay === 'all' ? 'active' : ''}
            aria-pressed={fileDisplay === 'all'}
            onClick={() => setFileDisplay('all')}
          >
            すべて
          </button>
          <button
            type="button"
            className={fileDisplay === 'refs' ? 'active' : ''}
            aria-pressed={fileDisplay === 'refs'}
            onClick={() => setFileDisplay('refs')}
          >
            参照先
          </button>
        </div>
        <nav className="file-tree" aria-label="File tree">
          {fileListLoading && fileList === null ? (
            <p>読み込み中…</p>
          ) : fileListError ? (
            <p>ファイル一覧を取得できませんでした。</p>
          ) : fileTree.length === 0 ? (
            <p>ファイルはありません。</p>
          ) : (
            visibleFileTree.map((entry) =>
              entry.kind === 'folder' ? (
                <div
                  className="file-tree-folder"
                  key={`folder:${entry.path}`}
                  style={{ paddingInlineStart: `${12 + entry.depth * 16}px` }}
                >
                  <button
                    type="button"
                    className="file-tree-chevron-button"
                    aria-label={`${entry.label}を${collapsedFolders.has(entry.path) ? '展開' : '折りたたみ'}`}
                    aria-expanded={!collapsedFolders.has(entry.path)}
                    onClick={() => {
                      setCollapsedFolders((folders) => {
                        const nextFolders = new Set(folders)
                        if (nextFolders.has(entry.path)) nextFolders.delete(entry.path)
                        else nextFolders.add(entry.path)
                        return nextFolders
                      })
                    }}
                  >
                    <span className="file-tree-chevron" aria-hidden="true">›</span>
                  </button>
                  {entry.file ? (
                    <button
                      type="button"
                      className="file-tree-folder-file"
                      aria-current={entry.file.name === fileName ? 'page' : undefined}
                      title={`${entry.file.name}\n保存: ${formatSavedAt(entry.file.updatedAt)}`}
                      onClick={() => {
                        openFileInNewTab(entry.file!.name)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setFileContextMenu({ file: entry.file!, x: event.clientX, y: event.clientY })
                      }}
                    >
                      <span>{entry.label}</span>
                      <small>{formatSavedAt(entry.file.updatedAt)}</small>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="file-tree-folder-label"
                      title={`${entry.path}/* を統合ビューで開く`}
                      onClick={() => {
                        openFolderViewInNewTab(entry.path)
                      }}
                    >
                      {entry.label}
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  className="file-tree-file"
                  key={`file:${entry.file.name}`}
                  aria-current={entry.file.name === fileName ? 'page' : undefined}
                  style={{ paddingInlineStart: `${32 + entry.depth * 16}px` }}
                  title={`${entry.file.name}\n保存: ${formatSavedAt(entry.file.updatedAt)}`}
                  onClick={() => {
                    openFileInNewTab(entry.file.name)
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setFileContextMenu({ file: entry.file, x: event.clientX, y: event.clientY })
                  }}
                >
                  <span>{entry.file.name.split('/').filter(Boolean).at(-1)}</span>
                  <small>{formatSavedAt(entry.file.updatedAt)}</small>
                </button>
              ),
            )
          )}
        </nav>
      </aside>
      {fileContextMenu && (
        <div
          className="file-context-menu"
          role="menu"
          aria-label={`${fileContextMenu.file.name} の操作`}
          style={{ left: fileContextMenu.x, top: fileContextMenu.y }}
        >
          <button type="button" role="menuitem" onClick={() => void renameFromSidebar()}>
            Rename
          </button>
          <button type="button" role="menuitem" className="danger" onClick={() => void deleteFromSidebar()}>
            削除
          </button>
        </div>
      )}
      <header className="topbar">
        <div className="file-controls">
          <button
            type="button"
            className="sidebar-toggle"
            onClick={toggleFileDrawer}
            aria-expanded={fileDrawerOpen}
            aria-controls="file-drawer"
            aria-label="ファイル一覧"
            title="ファイル一覧"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 5h16M4 12h16M4 19h16" />
            </svg>
          </button>
          <img
            className="app-icon"
            src={`${import.meta.env.BASE_URL}favicon-32x32.png`}
            alt=""
            aria-hidden="true"
          />
          {viewOnly ? (
            <span className="view-name-label">View: {viewSpec}</span>
          ) : (
            <span className="file-name-label" title={fileName}>{fileName}</span>
          )}
          {viewOnly && (
            <button type="button" onClick={toggleFilter} aria-pressed={filterOpen}>
              Filter
            </button>
          )}
        </div>
        <div className="session-controls">
          <button
            type="button"
            className={`save-state save-state-${saveState}`}
            onClick={() => {
              if (saveState === 'conflict') {
                openConflictResolver()
                return
              }
              if (saveState === 'dirty' || saveState === 'error') void saveCurrentFile()
            }}
            disabled={saveState !== 'dirty' && saveState !== 'error' && saveState !== 'conflict'}
            title="Save"
          >
            {statusLabel}
          </button>
          <button type="button" onClick={doneCurrentLine}>
            Done
          </button>
          <div className="session-overflow" ref={sessionMenuRef}>
            <button
              type="button"
              className="session-overflow-button"
              aria-label="その他の操作"
              aria-expanded={sessionMenuOpen}
              aria-controls="session-overflow-menu"
              onClick={() => {
                const view = editorView.current
                if (!sessionMenuOpen && view) setSessionMenuCanResetOrder(Boolean(currentTaskOrderAction(view, 'reset')))
                setSessionMenuOpen(!sessionMenuOpen)
              }}
            >
              …
            </button>
            {sessionMenuOpen && (
              <div id="session-overflow-menu" className="session-overflow-menu" role="menu">
                {(user?.displayName || user?.email) && (
                  <div className="session-account">ログイン中: {user.displayName || user.email}</div>
                )}
                <button type="button" role="menuitem" onClick={() => {
                  setSessionMenuOpen(false)
                  const view = editorView.current
                  if (view) editCurrentTaskAttributes(view)
                }}>
                  タスク属性を編集
                </button>
                {sessionMenuCanResetOrder && (
                  <button type="button" role="menuitem" onClick={() => {
                    const view = editorView.current
                    setSessionMenuOpen(false)
                    if (view) {
                      reorderTaskInEditor(view, 'reset')
                      view.focus()
                    }
                  }}>
                    この日を辞書順に戻す
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={openExport}
                >
                  Export
                </button>
                {!viewOnly && (
                  <button type="button" role="menuitem" onClick={openCalendarInNewTab}>
                    カレンダー
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="session-overflow-logout"
                  onClick={() => void signOutUser()}
                >
                  Logout
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {attributeDetails && (
        <dialog ref={attributeDialogRef} className="export-dialog" aria-labelledby="task-attribute-title"
          onClose={() => { setAttributeDetails(null); editorView.current?.focus() }}>
          <h2 id="task-attribute-title">{attributeDetails.title}</h2>
          {attributeDetails.text && <pre className="task-attribute-details">{attributeDetails.text}</pre>}
          <form onSubmit={(event) => { event.preventDefault(); applyAttributePush() }}>
            <label htmlFor="attribute-push">追加・変更する属性</label>
            <input id="attribute-push" value={attributeInput} onChange={(event) => setAttributeInput(event.target.value)}
              placeholder="ref:project m:30" aria-describedby="attribute-push-help" />
            <p id="attribute-push-help">値を空にして Push すると削除します。</p>
            {attributeError && <p className="error-text" role="alert">{attributeError}</p>}
            <div className="export-actions">
              {attributeDetails.title === '参照先' && activeAttributeRef && (
                <button type="button" onClick={() => void openReference(activeAttributeRef)}>参照先を開く</button>
              )}
              <button type="button" onClick={() => attributeDialogRef.current?.close()}>閉じる</button>
              <button type="submit" className="primary-button" disabled={!attributeInput.trim()}>Push</button>
            </div>
          </form>
        </dialog>
      )}

      {exportSource && (
        <ExportDialog
          text={exportSource.text}
          filtered={exportSource.filtered}
          onDownload={(text) => downloadText(exportSource.fileName, text)}
          onClose={() => {
            setExportSource(null)
            editorView.current?.focus()
          }}
        />
      )}

      {selectedForecast && (
        <SelectedWorkForecastDialog forecast={selectedForecast} onClose={() => {
          setSelectedForecast(null)
          editorView.current?.focus()
        }} />
      )}

      {conflictModalOpen && (
        <div className="modal-backdrop" role="presentation">
          <section className="conflict-dialog" role="dialog" aria-modal="true" aria-labelledby="conflict-title">
            <h2 id="conflict-title">Conflict</h2>
            <p>他のタブでこのファイルが更新されています。どちらを正として残すか選んでください。</p>
            <div className="conflict-diff">
              <section className="conflict-file-option">
                <h3>現在のファイル</h3>
                <p className="conflict-file-meta">未保存の編集あり（最後の同期: {formatSavedAt(lastSyncedUpdatedAt)}）</p>
                <pre>
                  {conflictDiff.localOnly.length > 0
                    ? conflictDiff.localOnly.map((line) => `- ${line}`).join('\n')
                    : '差分なし'}
                  {conflictDiff.localOverflow > 0 ? `\n...他 ${conflictDiff.localOverflow} 行` : ''}
                </pre>
                <button type="button" onClick={resolveConflictWithLocal}>
                  この内容で保存
                </button>
              </section>
              <section className="conflict-file-option">
                <h3>リモートのファイル</h3>
                <p className="conflict-file-meta">
                  保存: {formatSavedAt(pendingRemoteFile?.updatedAt)}
                </p>
                <pre>
                  {conflictDiff.remoteOnly.length > 0
                    ? conflictDiff.remoteOnly.map((line) => `+ ${line}`).join('\n')
                    : '差分なし'}
                  {conflictDiff.remoteOverflow > 0 ? `\n...他 ${conflictDiff.remoteOverflow} 行` : ''}
                </pre>
                <button type="button" className="primary-button" onClick={resolveConflictWithRemote}>
                  リモートを読み込む
                </button>
              </section>
            </div>
          </section>
        </div>
      )}

      <section className="workspace">
        <div className="editor-pane" ref={editorHost} />
      </section>

      {filterOpen && (
        <section className="filter-bar" aria-label="Filter">
          <label htmlFor="filter-input">Filter</label>
          <input
            id="filter-input"
            ref={filterInputRef}
            placeholder="指定した文字を含む行を表示"
            value={filterInput}
            onChange={(event) => {
              const value = event.currentTarget.value
              setFilterInput(value)
              if (!filterComposingRef.current) applyFilter(value)
            }}
            onCompositionStart={() => { filterComposingRef.current = true }}
            onCompositionEnd={(event) => {
              filterComposingRef.current = false
              if (filterOpenRef.current) applyFilter(event.currentTarget.value)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && !filterComposingRef.current) {
                event.preventDefault()
                closeFilter()
              }
            }}
          />
          <button type="button" onClick={closeFilter}>閉じる</button>
        </section>
      )}

      <footer className="statusbar">
        <div className="today-progress">
          {todayTaskTotal > 0 ? (
            <>
              <span
                className="today-progress-bar"
                role="progressbar"
                aria-label={`今日のタスク: 完了 ${todayTaskSummary.completed} 件、未完了 ${todayTaskSummary.remaining} 件`}
                aria-valuemin={0}
                aria-valuemax={todayTaskTotal}
                aria-valuenow={todayTaskSummary.completed}
                title={`完了 ${todayTaskSummary.completed} 件 / 未完了 ${todayTaskSummary.remaining} 件`}
              >
                <span className="today-progress-completed" style={{ width: `${todayCompletionPercent}%` }} />
              </span>
              <span>完了 {todayCompletionPercent}%</span>
            </>
          ) : (
            <span>今日のタスクなし</span>
          )}
          {hasForecastSelection ? (
            <button type="button" className="work-forecast selected-forecast-button"
              aria-haspopup="dialog" aria-keyshortcuts="Control+Shift+M"
              onClick={() => {
                const view = editorView.current
                if (view) openSelectedForecast(view)
              }}>
              選択範囲の作業予測
            </button>
          ) : (
            <span className="work-forecast">作業予測: {formatWorkForecast(todayTaskSummary.estimatedMinutes)}</span>
          )}
        </div>
        {moveNotice && (
          <div className="task-move-status" role="status">{moveNotice}</div>
        )}
        <div className="shortcut-help" ref={shortcutHelpRef}>
          <button
            type="button"
            className="shortcut-help-button"
            aria-label="ショートカット一覧"
            aria-expanded={shortcutHelpOpen}
            aria-controls="shortcut-help-popover"
            onClick={() => setShortcutHelpOpen((open) => !open)}
          >
            ?
          </button>
          {shortcutHelpOpen && (
            <section id="shortcut-help-popover" className="shortcut-help-popover" aria-label="ショートカット一覧">
              <dl>
                <div><dt>Ctrl+B</dt><dd>サイドバー</dd></div>
                <div><dt>Ctrl+Q</dt><dd>開始・完了</dd></div>
                <div><dt>Ctrl+F / Ctrl+H</dt><dd>検索 / 置換</dd></div>
                <div><dt>Ctrl+Shift+F</dt><dd>Filter を開閉</dd></div>
                <div><dt>Ctrl+Shift+M</dt><dd>選択範囲の作業予測</dd></div>
                <div><dt>Ctrl+↑/↓</dt><dd>同じ日の未完了タスクを並べ替え</dd></div>
                <div><dt>Ctrl+Shift+↑/↓</dt><dd>日付を移動</dd></div>
                <div><dt>Ctrl+R</dt><dd>ref を開く</dd></div>
                <div><dt>Ctrl+クリック</dt><dd>URL / ref を開く</dd></div>
                {[...moveRoutes].sort(([a], [b]) => a.localeCompare(b)).map(([key, destination]) => (
                  <div key={key}>
                    <dt>Ctrl+Shift+{key}</dt>
                    <dd>{destination} へ移動</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
        </div>
      </footer>
    </main>
  )
}

function App() {
  const authState = useAuthUser()

  if (!firebaseEnabled) return <MissingFirebaseScreen />
  if (authState.loading) return <main className="login-screen">Loading...</main>
  if (!authState.user) return <LoginScreen />
  const calendarFile = calendarFileFromHash()
  if (calendarFile) return <CalendarView key={`${authState.user.uid}/${calendarFile}`} fileName={calendarFile} uid={authState.user.uid} />
  return <EditorApp />
}

export default App
