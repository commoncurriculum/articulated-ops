import type { Node } from "prosemirror-model"
import type { ReplaceAroundStep, ReplaceStep } from "prosemirror-transform"

import { deepEqual } from "./attrs"
import { Refusal } from "./refusal"

export type AllowInitialAttribute = (node: Node, name: string) => boolean

export function checkManagedAttrs(
  doc: Node,
  step: ReplaceStep | ReplaceAroundStep,
  retype: boolean,
  allowInitial?: AllowInitialAttribute,
) {
  const original = retype ? doc.nodeAt(step.from) : null
  if (
    retype &&
    (!original ||
      step.from + original.nodeSize !== step.to ||
      step.slice.content.childCount !== 1 ||
      step.slice.openStart ||
      step.slice.openEnd)
  ) {
    throw new Refusal("A retype must replace one block")
  }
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
