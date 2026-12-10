import { isEqual } from "lodash-es"
import type { Attrs, MarkType, NodeType } from "prosemirror-model"
import * as z from "zod"

import { refuseUnknownAttrs } from "../attrs"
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

/** An object key a path can hold; one that is also an INDEX would read back as an array's. */
const KEY = /^[\w-]+$/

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
 * XML attribute per leaf, named by its path (`standard.id`, `items.0.name`). An empty one, or
 * an object with a key a path can't hold, is written as JSON.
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
    if (keys.some((key) => !KEY.test(key) || INDEX.test(key))) {
      return [[path, JSON.stringify(value)]]
    }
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
    refuseUnknownAttrs(type, [name], [ID_ATTRIBUTE])
    const field = fields[name]
    const sample = Object.hasOwn(current, name) ? current[name] : specs[name].default
    attrs[name] = field
      ? castToField(field, written, owner, name)
      : readWritten(written, sampleShape(sample), owner, name)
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
  const parsed = field.safeParse(readWritten(written, fieldShape(field), owner, name))
  if (!parsed.success) {
    const guess = field.safeParse(readWritten(written, GUESS, owner, name))
    if (guess.success) return guess.data
    const issue = parsed.error.issues[0]
    const message = issue?.message ?? "invalid"
    if (typeof written === "string" && !issue?.path.length) {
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

/** What a leaf's text is read as; "text" keeps it as written, "unknown" guesses. */
type Hint = "text" | "number" | "boolean" | "array" | "object" | "unknown"

/** How the written value at a path is read, and at each key below it. */
interface Shape {
  hint: Hint
  nullable: boolean
  /** Refuse text that doesn't read as `hint`, where no zod field will report it. */
  strict: boolean
  at(key: string): Shape
}

const GUESS: Shape = { hint: "unknown", nullable: true, strict: false, at: () => GUESS }
const TEXT: Shape = { hint: "text", nullable: false, strict: false, at: () => TEXT }

/** A shape zod's classes don't say, such as a union or a pipe, is read as text, then guessed. */
function fieldShape(field: z.ZodType): Shape {
  const base = baseType(field)
  const hint: Hint =
    base instanceof z.ZodNumber
      ? "number"
      : base instanceof z.ZodBoolean
        ? "boolean"
        : base instanceof z.ZodArray
          ? "array"
          : base instanceof z.ZodObject || base instanceof z.ZodRecord
            ? "object"
            : "text"
  return {
    hint,
    nullable: field.safeParse(null).success,
    strict: false,
    at(key) {
      if (base instanceof z.ZodArray) return fieldShape(base.element as z.ZodType)
      if (base instanceof z.ZodRecord) return fieldShape(base.valueType as z.ZodType)
      const keys = base instanceof z.ZodObject ? (base.shape as Record<string, z.ZodType>) : {}
      return Object.hasOwn(keys, key) ? fieldShape(keys[key]) : TEXT
    },
  }
}

/** Typed like the attr's current value or default; with neither, guessed. */
function sampleShape(sample: unknown): Shape {
  if (sample === null || sample === undefined) return GUESS
  const type = typeof sample
  return {
    hint: Array.isArray(sample)
      ? "array"
      : type === "number" || type === "boolean" || type === "object"
        ? type
        : "text",
    nullable: true,
    strict: true,
    at(key) {
      if (Array.isArray(sample)) {
        return INDEX.test(key) ? sampleShape(sample[Number(key)] ?? sample[0]) : GUESS
      }
      const values = sample as Record<string, unknown>
      return type === "object" && Object.hasOwn(values, key) ? sampleShape(values[key]) : GUESS
    },
  }
}

function readWritten(written: Written, shape: Shape, owner: string, path: string): unknown {
  if (typeof written === "string") return readText(written, shape, owner, path)
  if (shape.strict && shape.hint !== "array" && shape.hint !== "object") {
    throw new Refusal(`${owner} ${path} is one attribute, not ${path}.<key> attributes`)
  }
  if (Array.isArray(written)) {
    return written.map((item, index) =>
      readWritten(item, shape.at(String(index)), owner, `${path}.${index}`),
    )
  }
  return Object.fromEntries(
    Object.entries(written).map(([key, value]) => [
      key,
      readWritten(value, shape.at(key), owner, `${path}.${key}`),
    ]),
  )
}

function readText(written: string, shape: Shape, owner: string, path: string): unknown {
  const value = readLeaf(written, shape.hint, shape.nullable)
  if (!shape.strict || value === null) return value
  if (shape.hint === "number" && typeof value !== "number") {
    throw new Refusal(`${owner} ${path} is a number, not "${written}"`)
  }
  if (shape.hint === "boolean" && typeof value !== "boolean") {
    throw new Refusal(`${owner} ${path} is true or false, not "${written}"`)
  }
  if ((shape.hint === "array" || shape.hint === "object") && typeof value === "string") {
    throw new Refusal(`${owner} ${path} is written as ${path}.<key> attributes`)
  }
  return value
}

/** The one rule for an attribute's text: `null`, JSON arrays and objects, booleans and numbers. */
function readLeaf(written: string, hint: Hint, nullable: boolean): unknown {
  const guess = hint === "unknown"
  if (written === "null" && nullable) return null
  if ((guess || hint === "array" || hint === "object") && /^[[{]/.test(written)) {
    const json = parsedJson(written)
    if (Array.isArray(json) ? hint !== "object" : isObject(json) && hint !== "array") return json
  }
  if ((written === "true" || written === "false") && (guess || hint === "boolean")) {
    return written === "true"
  }
  const number = Number(written)
  if ((guess || hint === "number") && written.trim() !== "" && !Number.isNaN(number)) return number
  return written
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
