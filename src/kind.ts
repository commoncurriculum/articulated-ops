import type { NodeType } from "prosemirror-model"

type Kind = "text" | "container" | "leaf"

export function kindOf(type: NodeType): Kind {
  if (type.isLeaf) return "leaf"
  return type.inlineContent ? "text" : "container"
}
