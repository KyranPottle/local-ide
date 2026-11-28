import { REVIEW_DIRECTORY_NAME } from "../workspace/WorkspaceFileSystem"

export const UNACCEPTED_CHANGES_PATH = `${REVIEW_DIRECTORY_NAME}/unaccepted-changes.json`

export type EarlierContent = { readonly kind: "absent" } | { readonly kind: "text", readonly text: string }

export type UnacceptedChange = {
  readonly callId: string
  readonly path: string
  readonly earlier: EarlierContent
  readonly content: string
}

export class ReviewFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ReviewFileError"
  }
}

export function isReviewPath(path: string): boolean {
  return path.split("/").includes(REVIEW_DIRECTORY_NAME)
}

function parseEarlier(value: unknown): EarlierContent {
  if (typeof value !== "object" || value === null) throw new ReviewFileError("the unaccepted changes file is unreadable")
  const record = value as Record<string, unknown>
  if (record.kind === "absent") return { kind: "absent" }
  if (record.kind === "text" && typeof record.text === "string") return { kind: "text", text: record.text }
  throw new ReviewFileError("the unaccepted changes file is unreadable")
}

function parseChange(value: unknown): UnacceptedChange {
  if (typeof value !== "object" || value === null) throw new ReviewFileError("the unaccepted changes file is unreadable")
  const record = value as Record<string, unknown>
  if (typeof record.callId !== "string" || typeof record.path !== "string" || typeof record.content !== "string") {
    throw new ReviewFileError("the unaccepted changes file is unreadable")
  }
  return { callId: record.callId, path: record.path, earlier: parseEarlier(record.earlier), content: record.content }
}

export function serializeUnacceptedChanges(changes: readonly UnacceptedChange[]): string {
  return `${JSON.stringify({ changes }, null, 2)}\n`
}

export function parseUnacceptedChanges(text: string): readonly UnacceptedChange[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ReviewFileError("the unaccepted changes file is unreadable")
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { changes?: unknown }).changes)) {
    throw new ReviewFileError("the unaccepted changes file is unreadable")
  }
  return (parsed as { changes: unknown[] }).changes.map(parseChange)
}

// Later edits on the same path were applied on top of this change
export function changesAfterDecline(
  changes: readonly UnacceptedChange[],
  callId: string,
): readonly UnacceptedChange[] | undefined {
  const target = changes.find((change) => change.callId === callId)
  if (!target) return undefined
  let dropping = false
  return changes.filter((change) => {
    if (change.callId === callId) dropping = true
    return change.path !== target.path || !dropping
  })
}

export function changesThrough(
  changes: readonly UnacceptedChange[],
  callId: string,
): { readonly accepted: readonly UnacceptedChange[], readonly remaining: readonly UnacceptedChange[] } | undefined {
  const target = changes.find((change) => change.callId === callId)
  if (!target) return undefined
  const accepted: UnacceptedChange[] = []
  const remaining: UnacceptedChange[] = []
  let seen = false
  for (const change of changes) {
    if (change.path !== target.path) {
      remaining.push(change)
      continue
    }
    if (seen) remaining.push(change)
    else accepted.push(change)
    if (change.callId === callId) seen = true
  }
  return { accepted, remaining }
}
