import { useEffect, useRef } from 'react'
import { formatEstimateMinutes } from './domain/editaskText'
import type { SelectedWorkForecast } from './domain/selectedWorkForecast'

type Props = {
  forecast: SelectedWorkForecast
  onClose: () => void
}

export function SelectedWorkForecastDialog({ forecast, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const { tasks, totalMinutes, completion } = forecast

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  return (
    <dialog ref={dialogRef} className="export-dialog selected-forecast-dialog"
      aria-labelledby="selected-forecast-title" onClose={onClose}>
      <h2 id="selected-forecast-title">選択範囲の作業予測</h2>
      {tasks.length > 0 ? (
        <>
          <p>{tasks.length}件 · 合計{formatEstimateMinutes(totalMinutes)} · <strong>{completion}</strong> に終了予定</p>
          <ol className="selected-forecast-tasks" role="list" tabIndex={0} aria-label="タスクごとの完了予定">
            {tasks.map((task, index) => (
              <li key={index} className="selected-forecast-task">
                <strong className="selected-forecast-time">{task.completion}</strong>
                <small className={task.usesDefaultEstimate ? 'selected-forecast-default' : undefined}
                  title={task.usesDefaultEstimate ? '既定の見積もり' : undefined}>
                  （{task.duration}{task.usesDefaultEstimate && <span className="visually-hidden">・既定</span>}）
                </small>
                <span>{task.name}</span>
              </li>
            ))}
          </ol>
        </>
      ) : <p>選択範囲に未完了のタスクがありません。</p>}
      <div className="export-actions">
        <button type="button" onClick={() => dialogRef.current?.close()}>閉じる</button>
      </div>
    </dialog>
  )
}
