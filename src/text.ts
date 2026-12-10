import type { Fragment, Node as PMNode } from "prosemirror-model"

/** `node` if it is a text block, else the text blocks inside it, each with its offset from `node`. */
export function textBlocksIn(node: PMNode): { block: PMNode; offset: number }[] {
  if (node.isTextblock) return [{ block: node, offset: 0 }]
  const blocks: { block: PMNode; offset: number }[] = []
  node.descendants((child, offset) => {
    if (child.isTextblock) blocks.push({ block: child, offset: 1 + offset })
    return !child.isTextblock
  })
  return blocks
}

export const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** The indexes in `text` where a grapheme starts, and its end. */
export function graphemeBoundaries(text: string): Set<number> {
  const boundaries = new Set([text.length])
  for (const { index } of GRAPHEMES.segment(text)) boundaries.add(index)
  return boundaries
}

/** How plain text shows an inline node. */
export const OBJECT_CHARACTER = "￼"

/**
 * Inline content's text, with each inline node as one object character, and the offset into the
 * content where each character starts, then the content's end.
 */
export function inlineText(content: Fragment): { text: string; offsets: number[] } {
  let text = ""
  const offsets: number[] = []
  content.forEach((child, offset) => {
    if (child.isText) {
      text += child.text!
      for (let i = 0; i < child.text!.length; i++) offsets.push(offset + i)
    } else {
      text += OBJECT_CHARACTER
      offsets.push(offset)
    }
  })
  offsets.push(content.size)
  return { text, offsets }
}

export function plainText(content: Fragment): string {
  return inlineText(content).text
}
