import { IdList } from "articulated"
import { describe, expect, it } from "vitest"

import { findMarkRange, findReplaceRange } from "../src"

const original = IdList.new().insertAfter(null, { bunchId: "original", counter: 0 }, 5)

describe("findMarkRange", () => {
  it("refuses to move a strict mark from deleted text onto its replacement", () => {
    const ids = original
      .deleteRange(1, 3)
      .insertAfter(original.at(2), { bunchId: "replacement", counter: 0 }, 1)

    expect(findMarkRange(ids, original.at(1), original.at(3), true)).toBeUndefined()
    expect(findMarkRange(ids, original.at(1), original.at(3))).toEqual([1, 2])
  })

  it("resolves the mark when the character just outside it was deleted", () => {
    const ids = original.deleteRange(3, 4)

    expect(findMarkRange(ids, original.at(1), original.at(3), true)).toEqual([1, 3])
  })
})

describe("findReplaceRange", () => {
  it("refuses a deleted endpoint in strict replay and shrinks in best-effort replay", () => {
    const ids = original.deleteRange(1, 2)
    const range = { type: "delete" as const, anchorId: original.at(3), headInclId: original.at(1) }

    expect(findReplaceRange(range, "backwards", ids, true)).toBeUndefined()
    expect(findReplaceRange(range, "backwards", ids)).toEqual([1, 3])
  })

  it("resolves an insertion even when its anchor was deleted", () => {
    const anchorId = original.at(1)
    const ids = original.deleteRange(1, 2)

    expect(findReplaceRange({ type: "insert", anchorId }, "forwards", ids, true)).toEqual([1, 1])
  })
})
