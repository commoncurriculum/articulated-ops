import type { ElementId, IdList } from "articulated"

type Range = [from: number, to: number]
type Direction = "forwards" | "backwards"
type Replacement =
  | { type: "insert"; anchorId: ElementId | null }
  | { type: "delete" | "replace"; anchorId: ElementId; headInclId: ElementId }

export function findMarkRange(
  idList: IdList,
  fromId: ElementId,
  toId: ElementId | null,
  requireLiveStart = false,
): Range | undefined {
  // The exclusive end can disappear in an edit just after the marked text.
  if (requireLiveStart && !idList.has(fromId)) return undefined
  const from = idList.indexOf(fromId, "right")
  const to = idList.cursorIndex(toId, "right")
  return from < to ? [from, to] : undefined
}

export function findReplaceRange(
  range: Replacement,
  mode: Direction,
  idList: IdList,
  requireLiveEndpoints?: false,
): Range
export function findReplaceRange(
  range: Replacement,
  mode: Direction,
  idList: IdList,
  requireLiveEndpoints: boolean,
): Range | undefined
export function findReplaceRange(
  range: Replacement,
  mode: Direction,
  idList: IdList,
  requireLiveEndpoints = false,
): Range | undefined {
  if (range.type === "insert") {
    const pos = idList.cursorIndex(range.anchorId, mode === "forwards" ? "left" : "right")
    return [pos, pos]
  }

  const { anchorId, headInclId } = range
  if (requireLiveEndpoints && (!idList.has(anchorId) || !idList.has(headInclId))) return undefined

  const [first, last] = mode === "forwards" ? [anchorId, headInclId] : [headInclId, anchorId]
  return [idList.indexOf(first, "right"), idList.indexOf(last, "left") + 1]
}
