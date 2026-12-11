import type { Node } from "prosemirror-model"
import { ReplaceAroundStep, type ReplaceStep } from "prosemirror-transform"

import { deepEqual } from "./attrs"
import { Refusal } from "./refusal"

export type AllowInitialAttribute = (node: Node, name: string) => boolean

/** setNodeMarkup replaces a leaf or wraps the old node's entire content in a new opening and closing token. */
function retypedNode(doc: Node, step: ReplaceStep | ReplaceAroundStep): Node | null {
  const { from, to, slice } = step
  if (from === to || slice.openStart || slice.openEnd || slice.content.childCount !== 1) return null
  const original = doc.nodeAt(from)
  if (!original || from + original.nodeSize !== to) return null
  if (step instanceof ReplaceAroundStep) {
    return step.gapFrom === from + 1 && step.gapTo === to - 1 && step.insert === 1 ? original : null
  }
  return original.isLeaf && slice.content.firstChild?.isLeaf ? original : null
}

export function checkManagedAttrs(
  doc: Node,
  step: ReplaceStep | ReplaceAroundStep,
  allowInitial?: AllowInitialAttribute,
) {
  const original = retypedNode(doc, step)
  step.slice.content.descendants((node, pos) => {
    if (pos < step.slice.openStart) return
    for (const name of node.type.spec.managedBlockAttrs ?? []) {
      if (pos === 0 && original && Object.hasOwn(original.attrs, name)) {
        if (!deepEqual(node.attrs[name], original.attrs[name]))
          throw new Refusal("Cannot change managed attribute " + name)
      } else if (allowInitial && !allowInitial(node, name)) {
        throw new Refusal("Invalid initial managed attribute " + name)
      }
    }
  })
}
