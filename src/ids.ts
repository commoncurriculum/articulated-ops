import type { ElementId, IdList } from "articulated"
import type { Node as PMNode } from "prosemirror-model"

import { Refusal } from "./refusal"

export function formatElementId(id: ElementId): string {
  return `${id.bunchId}:${id.counter}`
}

export function parseElementId(id: string): ElementId {
  const colon = id.lastIndexOf(":")
  const counter = Number(id.slice(colon + 1))
  if (colon <= 0 || !Number.isSafeInteger(counter) || counter < 0) {
    throw new Refusal(`"${id}" is not a block id; copy ids exactly as the document shows them`)
  }
  return { bunchId: id.slice(0, colon), counter }
}

/** Each block's id: the ElementId of the position where it opens, in document order. */
export function blockIds(doc: PMNode, idList: IdList): string[] {
  const ids: string[] = []
  doc.descendants((node, pos) => {
    if (node.isInline) return false
    ids.push(formatElementId(idList.at(pos)))
    return true
  })
  return ids
}
