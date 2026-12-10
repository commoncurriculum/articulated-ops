import { isEqual } from "lodash-es"
import type { Attrs, MarkType, NodeType } from "prosemirror-model"
import * as z from "zod"

import { Refusal } from "../refusal"
import { escapeXmlAttribute } from "./escape"

export type AttributeSpecs = { readonly [name: string]: { default?: unknown } }

/** The zod field each attr is read and checked by, where it has one. */
export type AttributeFields = { readonly [name: string]: z.ZodType }

/** An attr as the XML writes it: text at each leaf, nested by the attribute names' paths. */
type Written = string | Written[] | { [key: string]: Written }

/** The XML's `id` is the block's ElementId, so a node attr named `id` can't be shown or written. */
export const ID_ATTRIBUTE = "id"

/** An array index as JavaScript writes one: `0` or `12`, never `01`. */
const INDEX = /^(0|[1-9]\d*)$/

/** A name the XML can't write would break every later read. */
const XML_NAME_PATH = /^[A-Za-z_][\w-]*(\.[\w-]+)*$/

/** What an attribute left out of the XML means: its default. A null that isn't is written. */
export function visibleDefaults(specs: AttributeSpecs = {}): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(specs)
      .filter((name) => name !== ID_ATTRIBUTE && "default" in specs[name])
      .map((name) => [name, specs[name].default]),
  )
}

/**
 * The attrs that differ from their default, as XML attributes. An object or array attr is one
 * XML attribute per leaf, named by its path (`standard.id`, `items.0.name`); an empty one is
 * written `[]` or `{}`.
 */
export function attributesXml(attrs: Attrs, specs: AttributeSpecs = {}): string {
  const defaults = visibleDefaults(specs)
  return Object.keys(attrs)
    .sort()
    .filter(
      (name) =>
        name !== ID_ATTRIBUTE && !(name in defaults && isEqual(defaults[name], attrs[name])),
    )
    .flatMap((name) => attributePaths(name, attrs[name]))
    .map(([path, text]) => ` ${path}="${escapeXmlAttribute(text)}"`)
    .join("")
}

function attributePaths(path: string, value: unknown): [string, string][] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [[path, "[]"]]
    return value.flatMap((item, index) => attributePaths(`${path}.${index}`, item))
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort()
    if (keys.length === 0) return [[path, "{}"]]
    return keys.flatMap((key) =>
      attributePaths(`${path}.${key}`, (value as Record<string, unknown>)[key]),
    )
  }
  return [[path, typeof value === "string" ? value : String(value)]]
}

/**
 * Written attributes as typed attrs. An attr with a zod field is read by the field's type and
 * checked against it. Any other is typed like its value in `current`, so an attr read back from
 * `toXml` keeps its type, or else like its default.
 */
export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  fields: AttributeFields,
  current: Attrs = {},
): Attrs {
  const specs: AttributeSpecs = type.spec.attrs ?? {}
  const owner = type.name
  const attrs: Record<string, unknown> = {}
  for (const [name, written] of writtenAttributes(attributes, owner)) {
    if (!Object.hasOwn(specs, name) || name === ID_ATTRIBUTE) {
      throw new Refusal(`<${owner}> has no attribute "${name}"`)
    }
    const field = fields[name]
    const sample = Object.hasOwn(current, name) ? current[name] : specs[name].default
    attrs[name] = field
      ? castToField(field, written, owner, name)
      : castToSample(sample, written, owner, name)
  }
  return attrs
}

/**
 * Written attributes, nested back into one value per attr by their paths. Containers have no
 * prototype and keys are checked with hasOwn, so no path reaches Object.prototype.
 */
function writtenAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  owner: string,
): Map<string, Written> {
  const root: { [key: string]: Written } = Object.create(null)
  for (const { name, value } of Array.from(attributes)) {
    if (!XML_NAME_PATH.test(name)) {
      throw new Refusal(
        `<${owner}> can't have an attribute named "${name}"; use letters, digits, _ and -, joined by dots`,
      )
    }
    const keys = name.split(".")
    let container: Written = root
    keys.forEach((key, index) => {
      if (typeof container === "string" || (Array.isArray(container) && !INDEX.test(key))) {
        throw new Refusal(`<${owner}> ${name} doesn't fit the other attributes`)
      }
      const slots = container as Record<string, Written>
      if (index === keys.length - 1) {
        if (Object.hasOwn(slots, key)) {
          throw new Refusal(`<${owner}> ${name} is written twice`)
        }
        slots[key] = value
      } else {
        if (!Object.hasOwn(slots, key)) {
          slots[key] = INDEX.test(keys[index + 1]) ? [] : Object.create(null)
        }
        container = slots[key]
      }
    })
  }
  for (const [name, written] of Object.entries(root)) refuseGaps(written, owner, name)
  return new Map(Object.entries(root))
}

/** `items.1` without `items.0` would leave a hole in the array. */
function refuseGaps(written: Written, owner: string, path: string): void {
  if (typeof written === "string") return
  if (Array.isArray(written) && Object.keys(written).some((key, index) => key !== String(index))) {
    throw new Refusal(`<${owner}> ${path} skips an index; number its items from 0`)
  }
  for (const [key, value] of Object.entries(written)) refuseGaps(value, owner, `${path}.${key}`)
}

/**
 * The written text as the field's type where its shape says it; for a shape it doesn't (a
 * union, a pipe), as guessed.
 */
function castToField(field: z.ZodType, written: Written, owner: string, name: string): unknown {
  const parsed = field.safeParse(rawFieldValue(field, written))
  if (!parsed.success) {
    const guess = field.safeParse(guessedAll(written))
    if (guess.success) return guess.data
    const issue = parsed.error.issues[0]
    const message = issue?.message ?? "invalid"
    if (typeof written === "string") {
      throw new Refusal(`${owner} ${name} can't be "${written}": ${message}`)
    }
    const path = [name, ...(issue?.path ?? [])].join(".")
    throw new Refusal(`${owner} ${path} is invalid: ${message}`)
  }
  return parsed.data
}

/** The type a field holds once its optional, default and similar wrappers are taken off. */
function baseType(field: z.ZodType): z.ZodType {
  if (
    field instanceof z.ZodOptional ||
    field instanceof z.ZodNullable ||
    field instanceof z.ZodDefault ||
    field instanceof z.ZodPrefault ||
    field instanceof z.ZodCatch ||
    field instanceof z.ZodReadonly ||
    field instanceof z.ZodNonOptional
  ) {
    return baseType(field.unwrap() as z.ZodType)
  }
  return field
}

/** The written text as the value the field parses; zod reports anything that doesn't fit. */
function rawFieldValue(field: z.ZodType, written: Written): unknown {
  const base = baseType(field)
  if (Array.isArray(written)) {
    return base instanceof z.ZodArray
      ? written.map((item) => rawFieldValue(base.element as z.ZodType, item))
      : written
  }
  if (typeof written === "object") {
    if (base instanceof z.ZodObject) {
      const shape = base.shape as Record<string, z.ZodType>
      return Object.fromEntries(
        Object.entries(written).map(([key, value]) => [
          key,
          shape[key] ? rawFieldValue(shape[key], value) : value,
        ]),
      )
    }
    if (base instanceof z.ZodRecord) {
      const values = base.valueType as z.ZodType
      return Object.fromEntries(
        Object.entries(written).map(([key, value]) => [key, rawFieldValue(values, value)]),
      )
    }
    return written
  }
  if (written === "null" && field.safeParse(null).success) return null
  if (written === "[]" && base instanceof z.ZodArray) return []
  if (written === "{}" && (base instanceof z.ZodObject || base instanceof z.ZodRecord)) return {}
  if (base instanceof z.ZodBoolean) {
    if (written === "true") return true
    if (written === "false") return false
  }
  if (base instanceof z.ZodNumber && written.trim() !== "") return Number(written)
  return written
}

/** The written text typed like `sample`, the attr's current value or default; with none, guessed. */
function castToSample(sample: unknown, written: Written, owner: string, path: string): unknown {
  if (typeof written !== "string") {
    if (sample !== null && sample !== undefined && typeof sample !== "object") {
      throw new Refusal(`${owner} ${path} is one attribute, not ${path}.<key> attributes`)
    }
    if (Array.isArray(written)) {
      const items: unknown[] = Array.isArray(sample) ? sample : []
      return written.map((item, index) =>
        castToSample(items[index] ?? items[0], item, owner, `${path}.${index}`),
      )
    }
    const values = (sample !== null && !Array.isArray(sample) ? sample : undefined) as
      | Record<string, unknown>
      | undefined
    return Object.fromEntries(
      Object.entries(written).map(([key, value]) => [
        key,
        castToSample(
          values && Object.hasOwn(values, key) ? values[key] : undefined,
          value,
          owner,
          `${path}.${key}`,
        ),
      ]),
    )
  }
  if (sample === undefined || sample === null) return guessed(written)
  if (typeof sample === "string") return written
  if (written === "null") return null
  if (typeof sample === "number") {
    const number = Number(written)
    if (written.trim() === "" || Number.isNaN(number)) {
      throw new Refusal(`${owner} ${path} is a number, not "${written}"`)
    }
    return number
  }
  if (typeof sample === "boolean") {
    if (written !== "true" && written !== "false") {
      throw new Refusal(`${owner} ${path} is true or false, not "${written}"`)
    }
    return written === "true"
  }
  if (written === (Array.isArray(sample) ? "[]" : "{}")) return Array.isArray(sample) ? [] : {}
  throw new Refusal(`${owner} ${path} is written as ${path}.<key> attributes`)
}

function guessedAll(written: Written): unknown {
  if (typeof written === "string") return guessed(written)
  if (Array.isArray(written)) return written.map(guessedAll)
  return Object.fromEntries(Object.entries(written).map(([key, value]) => [key, guessedAll(value)]))
}

/** Text with no current value or default to type it. */
function guessed(written: string): unknown {
  if (written === "null") return null
  if (written === "[]") return []
  if (written === "{}") return {}
  if (written === "true" || written === "false") return written === "true"
  const number = Number(written)
  return written.trim() !== "" && !Number.isNaN(number) ? number : written
}
