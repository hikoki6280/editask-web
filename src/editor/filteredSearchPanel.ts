import { type ViewUpdate } from '@codemirror/view'
import {
  closeSearchPanel,
  getSearchQuery,
  replaceAll,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search'
import type { EditorView, Panel } from '@codemirror/view'

type SearchPanelOptions = {
  onClose: () => void
}

/**
 * The stock CodeMirror search panel, tailored for filtering. Search navigation
 * is deliberately omitted, while its query options and replace controls remain.
 */
export function createFilteredSearchPanel(options: SearchPanelOptions) {
  return (view: EditorView): Panel => new FilteredSearchPanel(view, options.onClose)
}

class FilteredSearchPanel implements Panel {
  dom: HTMLElement
  private query: SearchQuery
  private readonly searchField: HTMLInputElement
  private readonly replaceField: HTMLInputElement
  private readonly caseField: HTMLInputElement
  private readonly regexpField: HTMLInputElement
  private readonly wordField: HTMLInputElement
  private composing = false
  private readonly view: EditorView
  private readonly onClose: () => void

  constructor(view: EditorView, onClose: () => void) {
    this.view = view
    this.onClose = onClose
    this.query = getSearchQuery(view.state)
    this.searchField = this.input('Find', 'search')
    this.replaceField = this.input('Replace', 'replace')
    this.caseField = this.checkbox('case', this.query.caseSensitive)
    this.regexpField = this.checkbox('re', this.query.regexp)
    this.wordField = this.checkbox('word', this.query.wholeWord)

    this.searchField.value = this.query.search
    this.replaceField.value = this.query.replace
    this.searchField.setAttribute('main-field', 'true')

    const close = document.createElement('button')
    close.type = 'button'
    close.name = 'close'
    close.setAttribute('aria-label', 'close')
    close.textContent = '×'
    close.onclick = () => {
      closeSearchPanel(this.view)
      this.onClose()
    }

    const replace = this.button('replace', 'replace', () => replaceNext(this.view))
    const replaceAllButton = this.button('replaceAll', 'replace all', () => replaceAll(this.view))
    this.dom = document.createElement('div')
    this.dom.className = 'cm-search'
    this.dom.append(
      this.searchField,
      this.label(this.caseField, '大文字と小文字を区別'),
      this.label(this.regexpField, '正規表現'),
      this.label(this.wordField, '単語単位で検索'),
      document.createElement('br'),
      this.replaceField,
      replace,
      replaceAllButton,
      close,
    )
    this.dom.onkeydown = (event) => {
      if (event.key === 'Enter' && event.target === this.replaceField) {
        event.preventDefault()
        replaceNext(this.view)
      }
    }
  }

  update(update: ViewUpdate) {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value)
      }
    }
  }

  mount() {
    this.searchField.select()
  }

  get pos() {
    return 80
  }

  get top() {
    return false
  }

  private input(placeholder: string, name: string) {
    const input = document.createElement('input')
    input.className = 'cm-textfield'
    input.name = name
    input.placeholder = placeholder
    input.setAttribute('aria-label', placeholder)
    input.addEventListener('compositionstart', () => {
      this.composing = true
    })
    input.addEventListener('compositionend', () => {
      this.composing = false
      this.commit()
    })
    input.addEventListener('input', () => {
      if (!this.composing) this.commit()
    })
    return input
  }

  private checkbox(name: string, checked: boolean) {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.name = name
    input.checked = checked
    input.addEventListener('change', () => this.commit())
    return input
  }

  private label(input: HTMLInputElement, text: string) {
    const label = document.createElement('label')
    label.append(input, text)
    return label
  }

  private button(name: string, text: string, onclick: () => void) {
    const button = document.createElement('button')
    button.className = 'cm-button'
    button.name = name
    button.type = 'button'
    button.textContent = text
    button.onclick = onclick
    return button
  }

  private commit() {
    const query = new SearchQuery({
      search: this.searchField.value,
      caseSensitive: this.caseField.checked,
      regexp: this.regexpField.checked,
      wholeWord: this.wordField.checked,
      replace: this.replaceField.value,
    })
    if (!query.eq(this.query)) {
      this.query = query
      this.view.dispatch({ effects: setSearchQuery.of(query) })
    }
  }

  private setQuery(query: SearchQuery) {
    this.query = query
    this.searchField.value = query.search
    this.replaceField.value = query.replace
    this.caseField.checked = query.caseSensitive
    this.regexpField.checked = query.regexp
    this.wordField.checked = query.wholeWord
  }
}
