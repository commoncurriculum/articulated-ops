import type { Attrs, MarkType, NodeType } from "prosemirror-model"

import { Refusal } from "./refusal"

export type AttrSpecs = {
  readonly [name: string]: {
    readonly default?: unknown
    readonly validate?: string | ((value: unknown) => void)
  }
}

export function attrSpecs(type: NodeType | MarkType): AttrSpecs {
  return type.spec.attrs ?? {}
}

/** Refused here, as ProseMirror's own RangeError would read as a content error. */
export function refuseMissingAttrs(type: NodeType | MarkType, attrs: Attrs): void {
  for (const [name, spec] of Object.entries(attrSpecs(type))) {
    if (!Object.hasOwn(spec, "default") && attrs[name] === undefined) {
      throw new Refusal(`<${type.name}> needs the attribute "${name}"`)
    }
  }
}

/** As ProseMirror reads `validate`: type names joined by `|`, or a function that throws. */
export function passesValidate(validate: string | ((value: unknown) => void), value: unknown) {
  if (typeof validate === "string") {
    return validate.split("|").includes(value === null ? "null" : typeof value)
  }
  try {
    validate(value)
    return true
  } catch {
    return false
  }
}

/** Refused here, as ProseMirror's `create` would throw whatever the attr's `validate` throws. */
export function refuseInvalidAttrs(type: NodeType | MarkType, attrs: Attrs): void {
  const specs = attrSpecs(type)
  for (const [name, value] of Object.entries(attrs)) {
    const validate = Object.hasOwn(specs, name) ? specs[name]!.validate : undefined
    if (validate !== undefined && !passesValidate(validate, value)) {
      throw new Refusal(`<${type.name}> ${name} can't be ${JSON.stringify(value)}`)
    }
  }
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
