import type { NodeType } from "prosemirror-model"

/** What a block holds: inline content, other blocks, or nothing. */
export type Kind = "text" | "container" | "leaf"

export function kindOf(type: NodeType): Kind {
  if (type.isLeaf) return "leaf"
  return type.inlineContent ? "text" : "container"
}
