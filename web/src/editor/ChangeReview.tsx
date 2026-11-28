import { unifiedMergeView } from "@codemirror/merge"
import { Compartment, EditorState } from "@codemirror/state"
import { EditorView, lineNumbers } from "@codemirror/view"
import { createEffect, onCleanup } from "solid-js"
import { reportFailure } from "../layout/failureNotice"
import { languageOf } from "./editorLanguages"
import { editorTheme } from "./editorTheme"

export default function ChangeReview(props: {
  path: string
  original: string
  modified: string
  onAccept: () => void
  onDecline: () => void
}) {
  const view = new EditorView()
  const language = new Compartment()
  let alive = true
  let shown = ""

  createEffect(() => {
    const { path, original, modified } = props
    const key = `${path}\0${original}\0${modified}`
    shown = key
    view.setState(EditorState.create({
      doc: modified,
      extensions: [
        lineNumbers(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        editorTheme,
        unifiedMergeView({ original, mergeControls: false, gutter: true }),
        language.of([]),
        modified.includes("\r\n") ? EditorState.lineSeparator.of("\r\n") : [],
      ],
    }))
    const loader = languageOf(path)
    if (!loader) return
    loader.load().then((extension) => {
      if (!alive || shown !== key) return
      view.dispatch({ effects: language.reconfigure(extension) })
    }).catch(reportFailure)
  })

  onCleanup(() => {
    alive = false
    view.destroy()
  })

  return (
    <div class="change-review">
      <div class="change-review-bar" role="group" aria-label={`Changes to ${props.path}`}>
        <span>Unaccepted changes</span>
        <button class="button button-small" type="button" onClick={() => props.onDecline()}>Decline</button>
        <button class="button button-small button-primary" type="button" onClick={() => props.onAccept()}>Accept</button>
      </div>
      <div class="change-review-editor" ref={(element) => element.append(view.dom)} />
    </div>
  )
}
