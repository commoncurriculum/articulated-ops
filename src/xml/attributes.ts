import { isEqual } from "lodash-es"
import type { Attrs } from "prosemirror-model"

import { Refusal } from "../refusal"
import { escapeXmlAttribute } from "./escape"

export type AttributeSpecs = { readonly [name: string]: { default?: unknown } }

/** An attr as the XML writes it: text at each leaf, nested by the attribute names' paths. */
export type Written = string | Written[] | { [key: string]: Written }

/** The XML's `id` is the block's ElementId, so a node attr named `id` can't be shown or written. */
export const HIDDEN_ATTRIBUTES: ReadonlySet<string> = new Set(["id"])

/** An array index as JavaScript writes one: `0` or `12`, never `01`. */
const INDEX = /^(0|[1-9]\d*)$/

/** A name the XML can't write would break every later read. */
const XML_NAME_PATH = /^[A-Za-z_][\w-]*(\.[\w-]+)*$/

/** What an attribute left out of the XML means: its default. A null that isn't is written. */
export function visibleDefaults(specs: AttributeSpecs = {}): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(specs)
      .filter((name) => !HIDDEN_ATTRIBUTES.has(name) && "default" in specs[name])
      .map((name) => [name, specs[name].default]),
  )
}

/**
 * The attrs that differ from their default, as XML attributes. An object or array attr is one
 * XML attribute per leaf, named by its path (`standard.id`, `items.0.name`).
 */
export function attributesXml(attrs: Attrs, specs: AttributeSpecs = {}): string {
  const defaults = visibleDefaults(specs)
  return Object.keys(attrs)
    .sort()
    .filter(
      (name) =>
        !HIDDEN_ATTRIBUTES.has(name) && !(name in defaults && isEqual(defaults[name], attrs[name])),
    )
    .flatMap((name) => attributePaths(name, attrs[name]))
    .map(([path, text]) => ` ${path}="${escapeXmlAttribute(text)}"`)
    .join("")
}

function attributePaths(path: string, value: unknown): [string, string][] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => attributePaths(`${path}.${index}`, item))
  }
  if (value !== null && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .flatMap((key) => attributePaths(`${path}.${key}`, (value as Record<string, unknown>)[key]))
  }
  return [[path, typeof value === "string" ? value : String(value)]]
}

/**
 * Written attributes, nested back into one value per attr by their paths. Containers have no
 * prototype and keys are checked with hasOwn, so no path reaches Object.prototype.
 */
export function writtenAttributes(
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
