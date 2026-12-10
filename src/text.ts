import type { Node as PMNode } from "prosemirror-model"

/** How a block's plain text shows each inline node, so text offsets are positions. */
export const OBJECT_CHARACTER = "￼"

/** A text block's text, with each inline node as one object character. */
export function plainText(block: PMNode): string {
  let text = ""
  block.forEach((child) => {
    text += child.isText ? child.text! : OBJECT_CHARACTER
  })
  return text
}
