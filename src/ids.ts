import type { ElementId, IdList } from "articulated"
import type { Node as PMNode } from "prosemirror-model"

import { Refusal } from "./refusal"

/** As `formatElementId` writes it, so an id cut short or retyped can't name another block. */
const COUNTER = /^(0|[1-9]\d*)$/

export function formatElementId(id: ElementId): string {
  return `${id.bunchId}:${id.counter}`
}

export function parseElementId(id: string): ElementId {
  const colon = id.lastIndexOf(":")
  const digits = id.slice(colon + 1)
  const counter = Number(digits)
  if (colon <= 0 || !COUNTER.test(digits) || !Number.isSafeInteger(counter)) {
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

export interface Located {
  node: PMNode
  pos: number
}

/** The block `id` names, or a Refusal saying why it names none. */
export function locateBlock(doc: PMNode, idList: IdList, id: string): Located {
  const elementId = parseElementId(id)
  if (!idList.has(elementId)) {
    throw new Refusal(
      `${id} is not in the document; it may have been deleted, so read the document again`,
    )
  }
  const pos = idList.indexOf(elementId)
  const node = doc.nodeAt(pos)
  if (!node || node.isInline) {
    throw new Refusal(`${id} is not a block id; copy ids from the id attributes in the document`)
  }
  return { node, pos }
}
