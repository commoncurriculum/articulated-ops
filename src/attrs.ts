import type { MarkType, NodeType } from "prosemirror-model"

import { Refusal } from "./refusal"

/** ProseMirror drops an attr its type doesn't have, so writing one would quietly do nothing. */
export function refuseUnknownAttrs(
  type: NodeType | MarkType,
  names: Iterable<string>,
  hidden: readonly string[] = [],
): void {
  const specs = type.spec.attrs ?? {}
  for (const name of names) {
    if (!Object.hasOwn(specs, name) || hidden.includes(name)) {
      throw new Refusal(`<${type.name}> has no attribute "${name}"`)
    }
  }
}
