import { REVIEW_DIRECTORY_NAME } from "../workspace/WorkspaceFileSystem"
import type { UnacceptedChange } from "./unacceptedChanges"

export const CURRENT_STATE_PATH = `${REVIEW_DIRECTORY_NAME}/current-state.json`

export function currentTextByPath(changes: readonly UnacceptedChange[]): ReadonlyMap<string, string> {
  const files = new Map<string, string>()
  for (const change of changes) files.set(change.path, change.content)
  return files
}

export function serializeCurrentState(files: ReadonlyMap<string, string>): string {
  const ordered: Record<string, string> = {}
  for (const path of [...files.keys()].sort()) {
    const text = files.get(path)
    if (text !== undefined) ordered[path] = text
  }
  return `${JSON.stringify({ files: ordered }, null, 2)}\n`
}
