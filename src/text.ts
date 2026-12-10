import type { Fragment } from "prosemirror-model"

/** How a block's plain text shows each inline node, so text offsets are positions. */
export const OBJECT_CHARACTER = "￼"

/** Inline content's text, with each inline node as one object character per position it takes. */
export function plainText(content: Fragment): string {
  let text = ""
  content.forEach((child) => {
    text += child.isText ? child.text! : OBJECT_CHARACTER.repeat(child.nodeSize)
  })
  return text
}
