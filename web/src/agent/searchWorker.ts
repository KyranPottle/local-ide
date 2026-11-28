import { WorkspaceFileSystem } from "../workspace/WorkspaceFileSystem"
import type { SearchRequest } from "./workspaceSearch"
import { runSearch } from "./workspaceSearch"

export type SearchWorkerMessage = {
  readonly root: FileSystemDirectoryHandle
  readonly request: SearchRequest
  readonly overlay: readonly (readonly [string, string])[]
}

self.onmessage = async (event: MessageEvent<SearchWorkerMessage>) => {
  const { root, request, overlay } = event.data
  self.postMessage(await runSearch(new WorkspaceFileSystem(root), request, new Map(overlay)))
}
