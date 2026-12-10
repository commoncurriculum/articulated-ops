import type { MarkType, NodeType } from "prosemirror-model"

import { Refusal } from "./refusal"

export type AttrSpecs = { readonly [name: string]: { readonly default?: unknown } }

export function attrSpecs(type: NodeType | MarkType): AttrSpecs {
  return type.spec.attrs ?? {}
}

/** ProseMirror drops an attr its type doesn't have, so writing one would quietly do nothing. */
export function refuseUnknownAttrs(
  type: NodeType | MarkType,
  names: Iterable<string>,
  specs: AttrSpecs = attrSpecs(type),
): void {
  for (const name of names) {
    if (!Object.hasOwn(specs, name)) throw new Refusal(`<${type.name}> has no attribute "${name}"`)
  }
}
