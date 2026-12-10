import { type Attrs, type MarkType, NodeType } from "prosemirror-model"

import {
  type AttrSpecs,
  attrSpecs,
  deepEqual,
  own,
  refuseInvalidAttrs,
  refuseUnknownAttrs,
} from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

/** What the reader uses of a zod field, so zod itself isn't needed. */
export interface AttrField {
  safeParse(value: unknown):
    | { success: true; data: unknown }
    | {
        success: false
        error: { issues: readonly { message: string; path: readonly PropertyKey[] }[] }
      }
}

type AttributeFields = { readonly [name: string]: AttrField }

export interface AttrSchema {
  readonly shape: AttributeFields
}

export type AttrFormat = "text" | "json"
export type AttrFormats = { readonly [type: string]: { readonly [attr: string]: AttrFormat } }

type WireFormat =
  | { readonly format: "text" }
  | { readonly format: "json"; readonly sample?: unknown }

export const ID_ATTRIBUTE = "id"

/** A block's `id` in the XML is its ElementId, so a block attr named `id` is neither shown nor read. */
function visibleSpecs(type: NodeType | MarkType): AttrSpecs {
  const specs = attrSpecs(type)
  if (!(type instanceof NodeType) || type.isInline) return specs
  return Object.fromEntries(Object.entries(specs).filter(([name]) => name !== ID_ATTRIBUTE))
}

/** What an attribute left out of the XML means: its default. */
export function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  const specs = visibleSpecs(type)
  return Object.fromEntries(
    Object.entries(specs)
      .filter(([, spec]) => Object.hasOwn(spec, "default"))
      .map(([name, spec]) => [name, spec.default]),
  )
}

function resolveFormat(
  type: NodeType | MarkType,
  name: string,
  spec: AttrSpecs[string],
  formats: AttrFormats,
): WireFormat {
  const typeFormats = own(formats, type.name)
  const format = typeFormats && own(typeFormats, name)
  if (format) return { format }
  if (Object.hasOwn(spec, "default") && spec.default !== null && spec.default !== undefined) {
    return typeof spec.default === "string"
      ? { format: "text" }
      : { format: "json", sample: spec.default }
  }
  if (typeof spec.validate === "string") {
    const nonNull = spec.validate.split("|").filter((part) => part !== "null")
    if (nonNull.length > 0 && nonNull.every((part) => part === "string")) {
      return { format: "text" }
    }
    if (nonNull.length > 0 && !nonNull.includes("string")) {
      return { format: "json" }
    }
  }
  return { format: "text" }
}

/** Attrs that differ from their default, encoded as verbatim text or JSON per `resolveFormat`. */
export function attributesXml(
  attrs: Attrs,
  type: NodeType | MarkType,
  formats: AttrFormats = {},
): string {
  const specs = visibleSpecs(type)
  return Object.keys(attrs)
    .sort()
    .filter((name) => {
      if (!Object.hasOwn(specs, name)) return false
      const value = attrs[name]
      if (value === undefined) return false
      const spec = specs[name]!
      return !(Object.hasOwn(spec, "default") && deepEqual(spec.default, value))
    })
    .map((name) => {
      const value = attrs[name]
      if (resolveFormat(type, name, specs[name]!, formats).format === "json") {
        return xmlAttribute(name, JSON.stringify(value))
      }
      if (typeof value !== "string") {
        throw new Error(
          `<${type.name}>.${name} is not a string (${typeof value}); declare it as "json" in attrFormats`,
        )
      }
      return xmlAttribute(name, value)
    })
    .join("")
}

/** Reads XML attributes according to each attr's declared or inferred wire format. */
export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  fields: AttributeFields,
  formats: AttrFormats = {},
): Attrs {
  const specs = visibleSpecs(type)
  const attrs: Record<string, unknown> = {}
  for (const { name, value } of attributes) {
    refuseUnknownAttrs(type, [name], specs)
    const spec = specs[name]!
    const wire = resolveFormat(type, name, spec, formats)
    const parsed =
      wire.format === "json" ? parseJsonAttr(value, wire.sample, type.name, name) : value
    const field = own(fields, name)
    if (field) {
      attrs[name] = checked(field, parsed, type.name, name, value)
    } else {
      if (wire.format === "json" && wire.sample !== undefined && parsed !== null) {
        refuseTypeMismatch(wire.sample, parsed, type.name, name, value)
      }
      attrs[name] = parsed
    }
  }
  refuseInvalidAttrs(type, attrs)
  return attrs
}

function parseJsonAttr(written: string, sample: unknown, owner: string, name: string): unknown {
  try {
    return JSON.parse(written)
  } catch {
    throw typeHintRefusal(sample, owner, name, written)
  }
}

function refuseTypeMismatch(
  sample: unknown,
  parsed: unknown,
  owner: string,
  name: string,
  written: string,
): void {
  const expected = Array.isArray(sample) ? "array" : typeof sample
  const actual = Array.isArray(parsed) ? "array" : typeof parsed
  if (expected !== actual) throw typeHintRefusal(sample, owner, name, written)
}

function typeHintRefusal(sample: unknown, owner: string, name: string, written: string): Refusal {
  const shown = JSON.stringify(written)
  if (Array.isArray(sample)) return new Refusal(`${owner} ${name} is an array, written as JSON`)
  switch (typeof sample) {
    case "number":
      return new Refusal(`${owner} ${name} is a number, not ${shown}`)
    case "boolean":
      return new Refusal(`${owner} ${name} is true or false, not ${shown}`)
    case "object":
      if (sample !== null) return new Refusal(`${owner} ${name} is an object, written as JSON`)
  }
  return new Refusal(`${owner} ${name} must be valid JSON, not ${shown}`)
}

function checked(
  field: AttrField,
  value: unknown,
  owner: string,
  name: string,
  written: string,
): unknown {
  const result = field.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const message = issue?.message ?? "invalid"
  if (issue?.path.length) {
    throw new Refusal(
      `${owner} ${[name, ...issue.path].map(String).join(".")} is invalid: ${message}`,
    )
  }
  throw new Refusal(`${owner} ${name} can't be ${JSON.stringify(written)}: ${message}`)
}
