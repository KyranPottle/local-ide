import { createSignal } from "solid-js"
import type { ClientFrame, ToolCall } from "../protocol"
import { WorkspaceFileError, type WorkspaceFileSystem } from "../workspace/WorkspaceFileSystem"
import { documentState, type OpenWorkspace } from "../workspace/workspaceStore"
import { CURRENT_STATE_PATH, currentTextByPath, serializeCurrentState } from "./currentState"
import { splitLines } from "./textLines"
import {
  isWorkspaceToolName,
  parseToolArguments,
  type EditArguments,
  type ReadArguments,
  type WriteArguments,
} from "./toolArguments"
import { failureFromError, toolFailure, toolSuccess, type ToolOutput } from "./toolOutput"
import {
  changesAfterDecline,
  changesThrough,
  isReviewPath,
  parseUnacceptedChanges,
  ReviewFileError,
  serializeUnacceptedChanges,
  UNACCEPTED_CHANGES_PATH,
  type EarlierContent,
  type UnacceptedChange,
} from "./unacceptedChanges"
import { workerSearch, type WorkspaceSearch } from "./workerSearch"

const JOURNAL_LIMIT = 200
export const JOURNAL_CHARACTER_LIMIT = 16_000_000

export type { EarlierContent, UnacceptedChange as FileChange }

export type ChangeApproval = "automatic" | "confirm"

export type RevertResult =
  | { readonly kind: "reverted" }
  | { readonly kind: "conflict" }
  | { readonly kind: "unknown_change" }
  | { readonly kind: "failed", readonly message: string }

export type AcceptResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "unknown_change" }
  | { readonly kind: "conflict", readonly message: string }
  | { readonly kind: "failed", readonly message: string }

export type DeclineResult =
  | { readonly kind: "declined" }
  | { readonly kind: "unknown_change" }
  | { readonly kind: "failed", readonly message: string }

export type ToolResultFrame = Extract<ClientFrame, { type: "tool_result" }>

type JournalRecord = { readonly change: UnacceptedChange, readonly workspace: OpenWorkspace }
type Waiter = { decide: (approved: boolean) => void, finished: Promise<AcceptResult | DeclineResult> }

export type ToolHostOptions = {
  readonly workspace: () => OpenWorkspace | undefined
  readonly approval: () => ChangeApproval
  readonly search?: WorkspaceSearch
  readonly journalCharacterLimit?: number
}

const unsavedChangesText = (path: string) =>
  `error: ${path} has unsaved changes in the editor. Ask the user to save or discard them.`

const diskChangedText = (path: string) =>
  `error: ${path} changed on disk during the approval. Call the tool again.`

const unacceptedChangesText = (path: string) =>
  `error: ${path} has unaccepted changes. Accept or decline them first.`

function hasUnsavedChanges(workspace: OpenWorkspace, path: string): boolean {
  return workspace.documents.some((document) => document.path === path && documentState(document) !== "saved")
}

async function diskContent(fileSystem: WorkspaceFileSystem, path: string): Promise<EarlierContent> {
  try {
    return { kind: "text", text: await fileSystem.readTextFile(path) }
  } catch (error) {
    if (error instanceof WorkspaceFileError && error.kind === "not_found") return { kind: "absent" }
    throw error
  }
}

function sameContent(a: EarlierContent, b: EarlierContent): boolean {
  if (a.kind === "absent" || b.kind === "absent") return a.kind === b.kind
  return a.text === b.text
}

function journalEntryCharacters(change: UnacceptedChange): number {
  const earlierCharacters = change.earlier.kind === "text" ? change.earlier.text.length : 0
  return earlierCharacters + change.content.length
}

function appendJournalRecord(
  records: readonly JournalRecord[],
  record: JournalRecord,
  entryLimit: number,
  characterLimit: number,
): readonly JournalRecord[] {
  if (journalEntryCharacters(record.change) > characterLimit) return records
  let next = [...records, record].slice(-entryLimit)
  let total = next.reduce((sum, entry) => sum + journalEntryCharacters(entry.change), 0)
  while (next.length > 0 && total > characterLimit) {
    const removed = next[0]
    if (!removed) break
    next = next.slice(1)
    total -= journalEntryCharacters(removed.change)
  }
  return next
}

async function readStoredChanges(workspace: OpenWorkspace): Promise<readonly UnacceptedChange[] | undefined> {
  try {
    return parseUnacceptedChanges(await workspace.fileSystem.readTextFile(UNACCEPTED_CHANGES_PATH))
  } catch (error) {
    if (error instanceof WorkspaceFileError && error.kind === "not_found") return undefined
    if (error instanceof ReviewFileError) throw error
    throw error
  }
}

async function removeStoredFile(workspace: OpenWorkspace, path: string): Promise<void> {
  try {
    await workspace.fileSystem.removeFile(path)
  } catch (error) {
    if (error instanceof WorkspaceFileError && error.kind === "not_found") return
    throw error
  }
}

async function writeReviewFiles(workspace: OpenWorkspace, changes: readonly UnacceptedChange[]): Promise<void> {
  if (changes.length === 0) {
    await removeStoredFile(workspace, UNACCEPTED_CHANGES_PATH)
    await removeStoredFile(workspace, CURRENT_STATE_PATH)
    return
  }
  await workspace.fileSystem.writeTextFile(UNACCEPTED_CHANGES_PATH, serializeUnacceptedChanges(changes))
  await workspace.fileSystem.writeTextFile(
    CURRENT_STATE_PATH,
    serializeCurrentState(currentTextByPath(changes)),
  )
}

async function revealChange(workspace: OpenWorkspace, change: UnacceptedChange): Promise<void> {
  try {
    await workspace.openFile(change.path)
  } catch (error) {
    // A new file has no accepted copy yet, so the editor opens the current text
    if (error instanceof WorkspaceFileError && error.kind === "not_found") {
      workspace.showFile(change.path, change.content)
    }
  }
}

export function createToolHost(options: ToolHostOptions) {
  const search = options.search ?? workerSearch
  const journalCharacterLimit = options.journalCharacterLimit ?? JOURNAL_CHARACTER_LIMIT
  const [journalRecords, setJournalRecords] = createSignal<readonly JournalRecord[]>([])
  const [changes, setChanges] = createSignal<readonly UnacceptedChange[]>([])
  const waiters = new Map<string, Waiter>()
  let restoreTicket = 0
  let chain: Promise<unknown> = Promise.resolve()

  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = chain.then(action, action)
    chain = result.then(() => undefined, () => undefined)
    return result
  }

  function currentText(path: string): string | undefined {
    return currentTextByPath(changes()).get(path)
  }

  async function fileText(workspace: OpenWorkspace, path: string): Promise<string> {
    return currentText(path) ?? workspace.fileSystem.readTextFile(path)
  }

  async function readFile(workspace: OpenWorkspace, { path, offset, limit }: ReadArguments): Promise<ToolOutput> {
    if (isReviewPath(path)) return toolFailure("error: path outside workspace")
    const lines = splitLines(await fileText(workspace, path))
    if (offset > Math.max(lines.length, 1)) {
      return toolFailure(`error: offset ${offset} is past the end of ${path} (${lines.length} lines)`)
    }
    const end = limit === undefined ? lines.length : Math.min(lines.length, offset - 1 + limit)
    const shown = lines.slice(offset - 1, end)
    const last = offset - 1 + shown.length
    const output = shown.map((line, index) => `${offset + index}|${line}`)
    if (last < lines.length) {
      output.push(`[lines ${offset}-${last} of ${lines.length}. Call read with offset=${last + 1} for more.]`)
    }
    return toolSuccess(output.join("\n"))
  }

  async function stage(workspace: OpenWorkspace, change: UnacceptedChange): Promise<void> {
    const previous = changes()
    const next = [...previous, change]
    setChanges(next)
    try {
      await writeReviewFiles(workspace, next)
    } catch (error) {
      setChanges(previous)
      throw error
    }
    await revealChange(workspace, change)
  }

  function waitForDecision(callId: string): {
    approved: Promise<boolean>
    finish: (result: AcceptResult | DeclineResult) => void
  } {
    let decide!: (approved: boolean) => void
    let finish!: (result: AcceptResult | DeclineResult) => void
    const approved = new Promise<boolean>((resolve) => {
      decide = resolve
    })
    const finished = new Promise<AcceptResult | DeclineResult>((resolve) => {
      finish = resolve
    })
    waiters.set(callId, { decide, finished })
    void approved.finally(() => {
      if (waiters.get(callId)?.finished === finished) waiters.delete(callId)
    })
    return { approved, finish }
  }

  async function drop(callId: string): Promise<DeclineResult> {
    const current = changes()
    const target = current.find((change) => change.callId === callId)
    const workspace = options.workspace()
    if (!target) return { kind: "unknown_change" }
    if (!workspace) return { kind: "failed", message: "error: no workspace is open" }
    const next = changesAfterDecline(current, callId)
    if (!next) return { kind: "unknown_change" }
    const created = current.find((change) => change.path === target.path)?.earlier.kind === "absent"
    const pathRemains = next.some((change) => change.path === target.path)
    setChanges(next)
    try {
      await writeReviewFiles(workspace, next)
    } catch (error) {
      setChanges(current)
      return { kind: "failed", message: failureFromError(error).output }
    }
    if (!pathRemains && created) workspace.closeFile(target.path)
    return { kind: "declined" }
  }

  async function commit(callId: string): Promise<AcceptResult> {
    const current = changes()
    const split = changesThrough(current, callId)
    const workspace = options.workspace()
    if (!split) return { kind: "unknown_change" }
    if (!workspace) return { kind: "failed", message: "error: no workspace is open" }
    const first = split.accepted[0]
    const last = split.accepted[split.accepted.length - 1]
    if (!first || !last) return { kind: "unknown_change" }
    if (hasUnsavedChanges(workspace, first.path)) return { kind: "failed", message: unsavedChangesText(first.path) }
    const disk = await diskContent(workspace.fileSystem, first.path)
    if (!sameContent(disk, first.earlier)) return { kind: "conflict", message: diskChangedText(first.path) }
    try {
      await writeReviewFiles(workspace, split.remaining)
      await workspace.fileSystem.writeTextFile(first.path, last.content)
    } catch (error) {
      await writeReviewFiles(workspace, current).catch(() => undefined)
      return { kind: "failed", message: failureFromError(error).output }
    }
    setJournalRecords((records) => {
      let next = records
      for (const change of split.accepted) {
        next = appendJournalRecord(next, { change, workspace }, JOURNAL_LIMIT, journalCharacterLimit)
      }
      return next
    })
    setChanges(split.remaining)
    // The accepted file is already written, so a failed refresh does not undo the accept
    await workspace.reloadFile(first.path).catch(() => undefined)
    return { kind: "accepted" }
  }

  async function applyChange(workspace: OpenWorkspace, change: UnacceptedChange): Promise<ToolOutput | undefined> {
    if (hasUnsavedChanges(workspace, change.path)) return toolFailure(unsavedChangesText(change.path))
    await enqueue(() => stage(workspace, change))
    if (options.approval() !== "confirm") return undefined
    // The decision wait stays outside the file queue, or Accept cannot run
    const decision = waitForDecision(change.callId)
    if (!(await decision.approved)) {
      const declined = await enqueue(() => drop(change.callId))
      decision.finish(declined)
      return toolFailure("error: the user declined this change")
    }
    const accepted = await enqueue(() => commit(change.callId))
    decision.finish(accepted)
    if (accepted.kind === "accepted") return undefined
    return toolFailure(accepted.kind === "unknown_change" ? "error: unknown change" : accepted.message)
  }

  async function editFile(workspace: OpenWorkspace, callId: string, edit: EditArguments): Promise<ToolOutput> {
    if (isReviewPath(edit.path)) return toolFailure("error: path outside workspace")
    if (edit.old === "") return toolFailure("error: old text is empty")
    if (edit.old === edit.new) return toolFailure("error: old and new are the same")
    if (hasUnsavedChanges(workspace, edit.path)) return toolFailure(unsavedChangesText(edit.path))
    const text = await fileText(workspace, edit.path)
    const pieces = text.split(edit.old)
    const count = pieces.length - 1
    if (count === 0) return toolFailure(`error: old text not found in ${edit.path}`)
    if (count > 1 && !edit.all) {
      return toolFailure(`error: old text matches ${count} places in ${edit.path}. Add surrounding lines or set all=true.`)
    }
    const change = { callId, path: edit.path, earlier: { kind: "text" as const, text }, content: pieces.join(edit.new) }
    return (await applyChange(workspace, change)) ?? toolSuccess(`edited ${edit.path}: ${count} replacement(s)`)
  }

  async function writeFile(workspace: OpenWorkspace, callId: string, write: WriteArguments): Promise<ToolOutput> {
    if (isReviewPath(write.path)) return toolFailure("error: path outside workspace")
    if (hasUnsavedChanges(workspace, write.path)) return toolFailure(unsavedChangesText(write.path))
    const current = currentText(write.path)
    const earlier = current === undefined ? await diskContent(workspace.fileSystem, write.path) : { kind: "text" as const, text: current }
    const change = { callId, path: write.path, earlier, content: write.content }
    const lineCount = splitLines(write.content).length
    return (await applyChange(workspace, change)) ?? toolSuccess(`wrote ${write.path} (${lineCount} lines)`)
  }

  async function toolOutput(call: ToolCall): Promise<ToolOutput> {
    if (!isWorkspaceToolName(call.name)) return toolFailure(`error: unknown tool: ${call.name}`)
    const workspace = options.workspace()
    if (!workspace) return toolFailure("error: no workspace is open")
    const parsed = parseToolArguments(call.name, call.arguments)
    switch (parsed.tool) {
      case "read":
        return readFile(workspace, parsed.arguments)
      case "glob":
      case "grep":
        if (parsed.arguments.kind === "grep" && isReviewPath(parsed.arguments.path)) {
          return toolFailure("error: path outside workspace")
        }
        return search(workspace.directory, parsed.arguments, currentTextByPath(changes()))
      case "edit":
        return editFile(workspace, call.id, parsed.arguments)
      case "write":
        return writeFile(workspace, call.id, parsed.arguments)
      default: {
        const unhandled: never = parsed
        return unhandled
      }
    }
  }

  return {
    async execute(call: ToolCall): Promise<ToolResultFrame> {
      const output = await toolOutput(call).catch(failureFromError)
      return { type: "tool_result", call_id: call.id, ...output }
    },

    journal: () => journalRecords().map(({ change }) => change),
    pendingChanges: () => changes(),

    clear(): void {
      restoreTicket += 1
      setChanges([])
    },

    async restore(workspace: OpenWorkspace): Promise<void> {
      const ticket = ++restoreTicket
      const stored = await readStoredChanges(workspace)
      if (ticket !== restoreTicket || options.workspace() !== workspace) return
      const next = stored ?? []
      setChanges(next)
      if (stored) await writeReviewFiles(workspace, next)
    },

    accept(callId: string): Promise<AcceptResult> {
      const waiter = waiters.get(callId)
      if (waiter) {
        waiter.decide(true)
        return waiter.finished.then((result) => (
          result.kind === "declined" ? { kind: "unknown_change" } : result
        ))
      }
      return enqueue(() => commit(callId))
    },

    decline(callId: string): Promise<DeclineResult> {
      const waiter = waiters.get(callId)
      if (waiter) {
        waiter.decide(false)
        return waiter.finished.then((result) => (
          result.kind === "accepted" || result.kind === "conflict" ? { kind: "unknown_change" } : result
        ))
      }
      return enqueue(() => drop(callId))
    },

    declineAll(): void {
      for (const waiter of waiters.values()) waiter.decide(false)
    },

    async revert(callId: string): Promise<RevertResult> {
      const record = journalRecords().find(({ change }) => change.callId === callId)
      if (!record) return { kind: "unknown_change" }
      const { change, workspace } = record
      if (workspace !== options.workspace()) {
        return { kind: "failed", message: "error: the change belongs to a workspace that is not open" }
      }
      if (changes().some((entry) => entry.path === change.path)) {
        return { kind: "failed", message: unacceptedChangesText(change.path) }
      }
      try {
        if (hasUnsavedChanges(workspace, change.path)) {
          return { kind: "failed", message: unsavedChangesText(change.path) }
        }
        const current = await diskContent(workspace.fileSystem, change.path)
        if (!sameContent(current, { kind: "text", text: change.content })) return { kind: "conflict" }
        if (change.earlier.kind === "absent") await workspace.fileSystem.removeFile(change.path)
        else await workspace.fileSystem.writeTextFile(change.path, change.earlier.text)
        setJournalRecords((records) => records.filter((entry) => entry !== record))
        await workspace.reloadFile(change.path)
        return { kind: "reverted" }
      } catch (error) {
        return { kind: "failed", message: failureFromError(error).output }
      }
    },
  }
}

export type ToolHost = ReturnType<typeof createToolHost>
