import { useEffect, useMemo, useRef, useState } from 'react'
import {
  addCalendarTask, calendarDates, calendarTasksByDay, calendarWeekdays, completeCalendarTask, readCalendarTasks, shiftCalendarMonth,
  type CalendarMonth, type CalendarTask,
} from './domain/calendarTasks'
import { compareDate, formatDate, todayJst, type DateOnly } from './domain/editaskText'
import { db } from './firebase/client'
import { readExistingFile, saveFilesWithRevision, subscribeFile, type EditaskFile } from './firebase/fileRepository'
import './CalendarView.css'

type DayProps = {
  date: DateOnly
  isToday: boolean
  outsideMonth: boolean
  tasks: CalendarTask[]
  draft?: string
  saving: boolean
  onDraft: (value?: string) => void
  onAdd: (date: DateOnly, title: string) => void
  onComplete: (task: CalendarTask) => void
}

function CalendarDay({ date, isToday, outsideMonth, tasks, draft, saving, onDraft, onAdd, onComplete }: DayProps) {
  const dayLabel = `${date.month}月${date.day}日`
  const dayClass = `calendar-day${outsideMonth ? ' calendar-day-outside-month' : ''}${isToday ? ' calendar-day-today' : ''}`
  return (
    <section className={dayClass} aria-label={dayLabel}>
      <header className="calendar-day-heading">
        <time dateTime={formatDate(date).replaceAll('/', '-')} aria-current={isToday ? 'date' : undefined}>
          {date.day}
        </time>
        {tasks.length > 0 && <span>{tasks.length}件</span>}
      </header>
      <ul className="calendar-day-tasks" aria-label={`${dayLabel}のタスク`} tabIndex={tasks.length ? 0 : undefined}>
        {tasks.map((task) => (
          <li
            key={task.key}
            className={`calendar-task${task.done ? ' calendar-task-done' : ''}${task.sourceLine === undefined ? ' calendar-task-forecast' : ''}`}
          >
            {task.recurring && (
              <span className="calendar-repeat" role="img" aria-label={task.sourceLine === undefined ? '繰り返しの予測' : '繰り返し'}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 2l3 3-3 3M2 11V9a4 4 0 0 1 4-4h16M5 22l-3-3 3-3m17-3v2a4 4 0 0 1-4 4H2" />
                </svg>
              </span>
            )}
            <span className="calendar-task-title" title={task.title}>{task.title}</span>
            {task.sourceLine !== undefined && (
              <input
                type="checkbox"
                checked={task.done}
                disabled={saving || task.done}
                aria-label={task.done ? `${task.title}は完了済み` : `${task.title}を完了する`}
                onChange={() => onComplete(task)}
              />
            )}
          </li>
        ))}
      </ul>
      <footer className="calendar-day-footer">
        {draft === undefined ? (
          <button type="button" className="calendar-add" aria-label={`${dayLabel}にタスクを追加`} disabled={saving} onClick={() => onDraft('')}>
            <span aria-hidden="true">＋</span> 追加
          </button>
        ) : (
          <input
            className="calendar-draft"
            value={draft}
            autoFocus
            readOnly={saving}
            placeholder="タスク名"
            aria-label={`${dayLabel}に追加するタスク名`}
            onChange={(event) => onDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || saving) return
              if (event.key === 'Enter') {
                event.preventDefault()
                onAdd(date, draft)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                onDraft()
              }
            }}
          />
        )}
      </footer>
    </section>
  )
}

export function CalendarView({ fileName, uid }: { fileName: string; uid: string }) {
  const [file, setFile] = useState<EditaskFile | null>()
  const [readError, setReadError] = useState(false)
  const [today, setToday] = useState(todayJst)
  const [month, setMonth] = useState<CalendarMonth>(() => ({ year: today.year, month: today.month }))
  const [showRoutineForecasts, setShowRoutineForecasts] = useState(true)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const saveInProgress = useRef(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()

  useEffect(() => {
    document.title = `${fileName} · カレンダー`
    if (!db) return
    return subscribeFile(db, uid, fileName,
      (next) => setFile((current) => current && current.revision > next.revision ? current : next),
      () => setReadError(true),
      () => setFile(null),
    )
  }, [fileName, uid])

  useEffect(() => {
    const updateToday = () => {
      const date = todayJst()
      setToday((current) => compareDate(current, date) === 0 ? current : date)
    }
    window.addEventListener('focus', updateToday)
    return () => window.removeEventListener('focus', updateToday)
  }, [])

  const content = file?.content ?? ''
  const storedTasks = useMemo(() => readCalendarTasks(content, today), [content, today])
  const dates = useMemo(() => calendarDates(month), [month])
  const tasksByDay = useMemo(() => calendarTasksByDay(storedTasks, dates, today, showRoutineForecasts),
    [storedTasks, dates, today, showRoutineForecasts])

  function updateDraft(key: string, value?: string) {
    setDrafts((current) => {
      if (value !== undefined) return { ...current, [key]: value }
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  async function saveContent(snapshot: EditaskFile, nextContent: string): Promise<boolean> {
    if (!db || saveInProgress.current) return false
    saveInProgress.current = true
    setSaving(true)
    setNotice(undefined)
    try {
      await saveFilesWithRevision(db, uid, [{ ...snapshot, content: nextContent }])
      setFile((current) => current?.revision === snapshot.revision
        ? { ...current, content: nextContent, revision: snapshot.revision + 1 }
        : current)
      return true
    } catch (error) {
      if (error instanceof Error && error.message === 'View source file changed') {
        const latest = await readExistingFile(db, uid, fileName).catch(() => undefined)
        if (latest !== undefined) {
          setFile((current) => latest && current && current.revision > latest.revision ? current : latest)
        }
        setNotice({ error: true, text: '別の画面で更新されました。最新のタスクを確認してから、もう一度操作してください。' })
      } else {
        setNotice({ error: true, text: '保存できませんでした。もう一度お試しください。' })
      }
      return false
    } finally {
      saveInProgress.current = false
      setSaving(false)
    }
  }

  async function addTask(date: DateOnly, title: string) {
    if (!file || saveInProgress.current) return
    const nextContent = addCalendarTask(file.content, date, title)
    if (nextContent === undefined) {
      setNotice({ error: true, text: '空欄や区切り行以外のタスク名を入力してください。' })
      return
    }
    if (await saveContent(file, nextContent)) {
      updateDraft(formatDate(date))
      setNotice({ text: `${date.month}月${date.day}日にタスクを追加しました。` })
    }
  }

  async function completeTask(task: CalendarTask) {
    if (!file || task.done || task.sourceLine === undefined || saveInProgress.current) return
    const now = new Date()
    const nextContent = completeCalendarTask(file.content, task.sourceLine, now)
    if (nextContent === undefined) return
    if (await saveContent(file, nextContent)) {
      const date = todayJst(now)
      setToday((current) => compareDate(current, date) < 0 ? date : current)
      setNotice({ text: `「${task.title}」を${date.month}月${date.day}日の完了に移動しました。` })
    }
  }

  function showToday() {
    const date = todayJst()
    setToday(date)
    setMonth({ year: date.year, month: date.month })
  }

  const yearMonth = `${month.year}年${month.month}月`
  return (
    <main className="calendar-shell" aria-label="タスクカレンダー">
      <header className="calendar-toolbar">
        <h1 title={fileName}>{fileName}</h1>
        <nav aria-label="表示する月">
          <button type="button" aria-label="前の月" disabled={month.year === 100 && month.month === 1}
            onClick={() => setMonth((current) => shiftCalendarMonth(current, -1))}>‹</button>
          <h2 aria-live="polite">{yearMonth}</h2>
          <button type="button" aria-label="次の月" disabled={month.year === 9999 && month.month === 12}
            onClick={() => setMonth((current) => shiftCalendarMonth(current, 1))}>›</button>
          <button type="button" className="calendar-today-button" onClick={showToday}>今日</button>
          <label className="calendar-routine-toggle" title="保存済みのルーチンに加えて、次回以降の予測を表示します">
            <input
              type="checkbox"
              checked={showRoutineForecasts}
              onChange={(event) => setShowRoutineForecasts(event.currentTarget.checked)}
            />
            ルーチンタスクを表示
          </label>
        </nav>
      </header>
      {file ? (
        <div className="calendar-scroll">
          <div className="calendar-board">
            <div className="calendar-weekdays">
              {calendarWeekdays.map((weekday) => <span key={weekday}>{weekday}</span>)}
            </div>
            <div className="calendar-grid" aria-label={yearMonth}>
              {dates.map((date, index) => {
                if (!date) return <div className="calendar-day calendar-day-empty" key={`empty:${index}`} aria-hidden="true" />
                const key = formatDate(date)
                return (
                  <CalendarDay
                    key={key}
                    date={date}
                    isToday={compareDate(date, today) === 0}
                    outsideMonth={date.month !== month.month}
                    tasks={tasksByDay.get(key) ?? []}
                    draft={drafts[key]}
                    saving={saving}
                    onDraft={(value) => updateDraft(key, value)}
                    onAdd={(day, title) => void addTask(day, title)}
                    onComplete={(task) => void completeTask(task)}
                  />
                )
              })}
            </div>
          </div>
        </div>
      ) : (
        <p className="calendar-load-message" role={readError ? 'alert' : 'status'}>
          {readError ? 'ファイルを読み込めませんでした。' : file === null ? 'エディタでファイルを保存してからカレンダーを開いてください。' : '読み込み中…'}
        </p>
      )}
      {file && (saving || notice || readError) && (
        <p className={`calendar-notice${notice?.error || readError ? ' calendar-error' : ''}`} role={notice?.error || readError ? 'alert' : 'status'}>
          {saving ? '保存中…' : notice?.text ?? 'ファイルの更新を取得できませんでした。'}
        </p>
      )}
    </main>
  )
}
