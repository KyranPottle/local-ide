import { describe, expect, test } from "vitest"
import { currentTextByPath, serializeCurrentState } from "./currentState"
import {
  changesAfterDecline,
  changesThrough,
  parseUnacceptedChanges,
  serializeUnacceptedChanges,
  type UnacceptedChange,
} from "./unacceptedChanges"

const change = (
  callId: string,
  path: string,
  earlier: string,
  content: string,
): UnacceptedChange => ({ callId, path, earlier: { kind: "text", text: earlier }, content })

const chain = [
  change("a1", "a.txt", "a", "b"),
  change("b1", "b.txt", "x", "y"),
  change("a2", "a.txt", "b", "c"),
]

describe("unaccepted changes", () => {
  test("drops a change and later changes on the same path", () => {
    expect(changesAfterDecline(chain, "a1")?.map((entry) => entry.callId)).toEqual(["b1"])
    expect(changesAfterDecline(chain, "a2")?.map((entry) => entry.callId)).toEqual(["a1", "b1"])
    expect(changesAfterDecline(chain, "missing")).toBeUndefined()
  })

  test("accepts the chain through the chosen change", () => {
    expect(changesThrough(chain, "a1")).toEqual({
      accepted: [chain[0]],
      remaining: [chain[1], chain[2]],
    })
    expect(changesThrough(chain, "a2")).toEqual({
      accepted: [chain[0], chain[2]],
      remaining: [chain[1]],
    })
  })

  test("round-trips the stored file", () => {
    const text = serializeUnacceptedChanges(chain)
    expect(parseUnacceptedChanges(text)).toEqual(chain)
  })
})

describe("current state", () => {
  test("keeps the latest text of each path", () => {
    expect(serializeCurrentState(currentTextByPath(chain))).toBe(
      `${JSON.stringify({ files: { "a.txt": "c", "b.txt": "y" } }, null, 2)}\n`,
    )
  })
})
