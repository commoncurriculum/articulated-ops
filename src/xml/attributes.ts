import { isEqual } from "lodash-es"
import { type Attrs, type MarkType, NodeType } from "prosemirror-model"
import type * as z from "zod"

import { refuseUnknownAttrs } from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

/** The zod field each attr is checked by, where it has one. */
export type AttributeFields = { readonly [name: string]: z.ZodType }

/** A block's `id` in the XML is its ElementId, so a block attr named `id` can't be shown or written. */
export const ID_ATTRIBUTE = "id"

function hidesId(type: NodeType | MarkType): boolean {
  return type instanceof NodeType && !type.isInline
}

/** What an attribute left out of the XML means: its default. */
export function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  const specs: { [name: string]: { default?: unknown } } = type.spec.attrs ?? {}
  return Object.fromEntries(
    Object.keys(specs)
      .filter((name) => !(hidesId(type) && name === ID_ATTRIBUTE) && "default" in specs[name])
      .map((name) => [name, specs[name].default]),
  )
}

/** The attrs that differ from their default, as XML attributes: text as it is, anything else as JSON. */
export function attributesXml(attrs: Attrs, type: NodeType | MarkType): string {
  const defaults = visibleDefaults(type)
  return Object.keys(attrs)
    .sort()
    .filter((name) => !(hidesId(type) && name === ID_ATTRIBUTE))
    .filter((name) => !(name in defaults && isEqual(defaults[name], attrs[name])))
    .map((name) => {
      const value = attrs[name]
      return xmlAttribute(name, typeof value === "string" ? value : JSON.stringify(value))
    })
    .join("")
}

/**
 * Written attributes as typed attrs. Text is JSON where that fits the attr: its current value or
 * default says which to try first, and its zod field, if it has one, has the last word.
 */
export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  fields: AttributeFields,
  current: Attrs = {},
): Attrs {
  const specs: { [name: string]: { default?: unknown } } = type.spec.attrs ?? {}
  const attrs: Record<string, unknown> = {}
  for (const { name, value } of Array.from(attributes)) {
    if (hidesId(type) && name === ID_ATTRIBUTE) {
      throw new Refusal(`<${type.name}> has no attribute "${name}"`)
    }
    refuseUnknownAttrs(type, [name])
    const sample = Object.hasOwn(current, name) ? current[name] : specs[name].default
    const json = parsedJson(value)
    const readings =
      typeof sample === "string" ? [value, ...json] : json.length > 0 ? [...json, value] : [value]
    attrs[name] = fields[name]
      ? checked(fields[name], readings, type.name, name, value)
      : typedLike(sample, readings[0], type.name, name, value)
  }
  return attrs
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
  field: z.ZodType,
  readings: unknown[],
  owner: string,
  name: string,
  written: string,
): unknown {
  const results = readings.map((reading) => field.safeParse(reading))
  const passed = results.find((result) => result.success)
  if (passed) return passed.data
  const issue = results[0].error?.issues[0]
  const message = issue?.message ?? "invalid"
  if (issue?.path.length) {
    throw new Refusal(`${owner} ${[name, ...issue.path].join(".")} is invalid: ${message}`)
  }
  throw new Refusal(`${owner} ${name} can't be "${written}": ${message}`)
}

/** Without a zod field, the value must have its current value's or default's type, or be null. */
function typedLike(
  sample: unknown,
  value: unknown,
  owner: string,
  name: string,
  written: string,
): unknown {
  if (sample === null || sample === undefined || value === null) return value
  const expected = Array.isArray(sample) ? "array" : typeof sample
  const actual = Array.isArray(value) ? "array" : typeof value
  if (expected === actual) return value
  if (expected === "number") throw new Refusal(`${owner} ${name} is a number, not "${written}"`)
  if (expected === "boolean") {
    throw new Refusal(`${owner} ${name} is true or false, not "${written}"`)
  }
  throw new Refusal(
    `${owner} ${name} is ${expected === "array" ? "an array" : "an object"}, written as JSON`,
  )
}
