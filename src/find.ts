import type { IdList } from "articulated"
import type { Node as PMNode } from "prosemirror-model"

import { locateBlock, type Located } from "./ids"
import { Refusal } from "./refusal"
import { graphemeBoundaries, inlineText, plainText, textBlocksIn } from "./text"

export interface Hit {
  block: Located
  start: number
  end: number
}

/** Finds text in the plain text of the block `within`, or of the text blocks inside it. */
export function findMatch(
  doc: PMNode,
  idList: IdList,
  within: string,
  text: string,
  nth?: number,
): Hit {
  if (text === "") throw new Refusal("find is empty")
  const scope = locateBlock(doc, idList, within)
  const hits = findAll(scope, text)
  if (hits.length === 0) {
    const shown = scope.node.isTextblock ? `; its text is "${plainText(scope.node.content)}"` : ""
    throw new Refusal(`"${text}" is not in ${within}${shown}`)
  }
  if (nth === undefined && hits.length > 1) {
    throw new Refusal(`"${text}" appears ${hits.length} times; add nth or a longer find`)
  }
  const hit = hits[(nth ?? 1) - 1]
  if (!hit) {
    const count = hits.length === 1 ? "1 time" : `${hits.length} times`
    throw new Refusal(`"${text}" appears ${count}, so there is no match ${nth}`)
  }
  return hit
}

export function wholeTextBlock(doc: PMNode, idList: IdList, within: string): Hit {
  const block = locateBlock(doc, idList, within)
  if (!block.node.isTextblock) {
    throw new Refusal(
      `${within} is a <${block.node.type.name}>, not a text block; replace without find rewrites one text block`,
    )
  }
  return { block, start: 0, end: block.node.content.size }
}

function findAll(scope: Located, text: string): Hit[] {
  const hits: Hit[] = []
  for (const { block: node, offset } of textBlocksIn(scope.node)) {
    const block = { node, pos: scope.pos + offset }
    const { text: plain, offsets } = inlineText(node.content)
    const boundaries = graphemeBoundaries(plain)
    for (let i = plain.indexOf(text); i >= 0; i = plain.indexOf(text, i + 1)) {
      if (!boundaries.has(i) || !boundaries.has(i + text.length)) continue
      hits.push({ block, start: offsets[i]!, end: offsets[i + text.length]! })
      i += text.length - 1
    }
  }
  return hits
}
