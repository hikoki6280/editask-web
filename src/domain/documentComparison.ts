import { splitDocumentRegions } from './documentStructure'

/** Compare task lines without their transient order or empty lines, while
 * preserving memo contents and duplicate task counts. */
export function sameDocumentContent(left: string, right: string): boolean {
  if (left === right) return true

  const comparable = (text: string) => {
    const tasks: string[] = []
    const memos: string[] = []
    for (const region of splitDocumentRegions(text.replace(/\r\n?/g, '\n'))) {
      if (region.kind === 'memo') {
        // A region's final newline separates it from the following region.
        memos.push(region.text.replace(/\n$/, ''))
      } else {
        tasks.push(...region.text.split('\n').filter((line) => line.trim() !== ''))
      }
    }
    tasks.sort()
    return JSON.stringify({ tasks, memos })
  }
  return comparable(left) === comparable(right)
}
