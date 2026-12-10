import { isEqual } from "lodash-es"
import { type Attrs, type MarkType, NodeType } from "prosemirror-model"

import { type AttrSpecs, attrSpecs, refuseUnknownAttrs } from "../attrs"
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

/**
 * The attrs that differ from their default, as XML attributes: text as it is, unless it would read
 * as JSON, and anything else as its JSON, so each value reads back as itself.
 */
export function attributesXml(attrs: Attrs, type: NodeType | MarkType): string {
  const specs = visibleSpecs(type)
  return Object.keys(attrs)
    .sort()
    .filter((name) => {
      if (!Object.hasOwn(specs, name)) return false
      const spec = specs[name]!
      return !(Object.hasOwn(spec, "default") && isEqual(spec.default, attrs[name]))
    })
    .map((name) => {
      const value = attrs[name]
      const asText = typeof value === "string" && parsedJson(value).length === 0
      return xmlAttribute(name, asText ? value : JSON.stringify(value))
    })
    .join("")
}

/** Text that reads as JSON is that JSON, else the text; a zod field, or the attr's type, can pick the text. */
export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  fields: AttributeFields,
  current?: Attrs,
): Attrs {
  const specs = visibleSpecs(type)
  const attrs: Record<string, unknown> = {}
  for (const { name, value } of attributes) {
    refuseUnknownAttrs(type, [name], specs)
    const spec = specs[name]!
    const sample = current && Object.hasOwn(current, name) ? current[name] : spec.default
    const readings = [...parsedJson(value), value]
    const field = Object.hasOwn(fields, name) ? fields[name] : undefined
    if (field) attrs[name] = checked(field, readings, type.name, name, value)
    else if (spec.validate !== undefined) {
      attrs[name] = validated(spec.validate, readings, type.name, name, value)
    } else attrs[name] = typedLike(sample, readings, type.name, name, value)
  }
  return attrs
}

/** The first reading ProseMirror's `validate` takes, as a zod field picks one. */
function validated(
  validate: string | ((value: unknown) => void),
  readings: unknown[],
  owner: string,
  name: string,
  written: string,
): unknown {
  const passes = (value: unknown) => {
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
  const reading = readings.find(passes)
  if (reading === undefined) throw new Refusal(`${owner} ${name} can't be "${written}"`)
  return reading
}

/** The value as JSON, if it is JSON, in a list so a reading that isn't one is left out. */
function parsedJson(text: string): unknown[] {
  try {
    return [JSON.parse(text)]
  } catch {
    return []
  }
}

function checked(
  field: AttrField,
  readings: unknown[],
  owner: string,
  name: string,
  written: string,
): unknown {
  const results = readings.map((reading) => field.safeParse(reading))
  for (const result of results) if (result.success) return result.data
  const first = results[0]
  const issue = first && !first.success ? first.error.issues[0] : undefined
  const message = issue?.message ?? "invalid"
  if (issue?.path.length) {
    throw new Refusal(
      `${owner} ${[name, ...issue.path].map(String).join(".")} is invalid: ${message}`,
    )
  }
  throw new Refusal(`${owner} ${name} can't be "${written}": ${message}`)
}

/** Without a zod field, the first reading with its current value's or default's type, or null. */
function typedLike(
  sample: unknown,
  readings: unknown[],
  owner: string,
  name: string,
  written: string,
): unknown {
  if (sample === null || sample === undefined) return readings[0]
  const expected = Array.isArray(sample) ? "array" : typeof sample
  const typed = readings.find(
    (value) => expected === (Array.isArray(value) ? "array" : typeof value),
  )
  if (typed !== undefined) return typed
  if (readings.includes(null)) return null
  if (expected === "number") throw new Refusal(`${owner} ${name} is a number, not "${written}"`)
  if (expected === "boolean") {
    throw new Refusal(`${owner} ${name} is true or false, not "${written}"`)
  }
  throw new Refusal(
    `${owner} ${name} is ${expected === "array" ? "an array" : "an object"}, written as JSON`,
  )
}
