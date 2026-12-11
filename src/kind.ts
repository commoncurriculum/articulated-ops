import type { NodeType } from "prosemirror-model"

type Kind = "text" | "container" | "leaf"

export function isBlockType(type: NodeType): boolean {
  return !type.isInline && type !== type.schema.topNodeType
}

export function kindOf(type: NodeType): Kind {
  if (type.isLeaf) return "leaf"
  return type.inlineContent ? "text" : "container"
}
