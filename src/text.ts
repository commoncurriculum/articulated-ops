import type { Fragment } from "prosemirror-model"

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
