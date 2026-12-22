import { useEffect, useRef, useState } from 'react'
import { buildExportText, type ExportOptions } from './domain/exportText'

type Props = {
  text: string
  filtered: boolean
  onDownload: (text: string) => void
  onClose: () => void
}

export function ExportDialog({ text, filtered, onDownload, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [options, setOptions] = useState<ExportOptions>({
    omitAttributes: false,
    namesOnly: false,
    todayOnly: false,
    doneOnly: false,
  })
  const output = buildExportText(text, options)
  const canDownload = Boolean(output.trim())

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  return (
    <dialog ref={dialogRef} className="export-dialog" aria-labelledby="export-title" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault()
        if (canDownload) {
          onDownload(output)
          dialogRef.current?.close()
        }
      }}>
        <h2 id="export-title">Export</h2>
        {filtered && <p>Filter で表示中の行をエクスポートします。</p>}
        <fieldset>
          <legend>出力形式</legend>
          <label>
            <input
              type="checkbox"
              checked={options.omitAttributes || options.namesOnly}
              disabled={options.namesOnly}
              onChange={(event) => setOptions({ ...options, omitAttributes: event.target.checked })}
            />
            属性を除く
          </label>
          <label>
            <input
              type="checkbox"
              checked={options.namesOnly}
              onChange={(event) => setOptions({ ...options, namesOnly: event.target.checked })}
            />
            タスク名のみ
          </label>
        </fieldset>
        <fieldset>
          <legend>絞り込み</legend>
          <label>
            <input
              type="checkbox"
              checked={options.todayOnly}
              onChange={(event) => setOptions({ ...options, todayOnly: event.target.checked })}
            />
            今日のみ
          </label>
          <label>
            <input
              type="checkbox"
              checked={options.doneOnly}
              onChange={(event) => setOptions({ ...options, doneOnly: event.target.checked })}
            />
            Done のみ
          </label>
        </fieldset>
        {!canDownload && <p role="status">エクスポート対象がありません。</p>}
        <div className="export-actions">
          <button type="button" onClick={() => dialogRef.current?.close()}>キャンセル</button>
          <button type="submit" className="primary-button" disabled={!canDownload}>ダウンロード</button>
        </div>
      </form>
    </dialog>
  )
}
