import type { IdList } from "articulated"
import { isEqual } from "lodash-es"
import type { Attrs, Mark, Node as PMNode } from "prosemirror-model"

import { formatElementId } from "../ids"
import { escapeXml, escapeXmlAttribute } from "./escape"

export type AttributeSpecs = { readonly [name: string]: { default?: unknown } }

/** The XML's `id` is the block's ElementId, so a node attr named `id` can't be shown or written. */
export const HIDDEN_ATTRIBUTES: ReadonlySet<string> = new Set(["id"])

/**
 * The doc as XML: one element per node, named by its type, with its marks as elements around
 * its text. Every block carries `id`, the ElementId of the position where it opens. Only
 * attributes that differ from the schema's default are written; an object or array attribute is
 * one XML attribute per leaf, named by its path (`standard.id`, `items.0.name`).
 */
export function toXml(doc: PMNode, idList: IdList): string {
  const blocks: string[] = []
  doc.forEach((node, offset) => blocks.push(blockXml(node, offset, idList, "  ")))
  return `<${doc.type.name}>\n${blocks.join("\n")}\n</${doc.type.name}>`
}

/** What an attribute left out of the XML means: its default. A null that isn't is written. */
export function visibleDefaults(specs: AttributeSpecs = {}): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(specs)
      .filter((name) => !HIDDEN_ATTRIBUTES.has(name) && "default" in specs[name])
      .map((name) => [name, specs[name].default]),
  )
}

function blockXml(node: PMNode, pos: number, idList: IdList, indent: string): string {
  const name = node.type.name
  const open = `${name} id="${escapeXmlAttribute(formatElementId(idList.at(pos)))}"${attributesXml(node.attrs, node.type.spec.attrs)}`
  if (node.isLeaf) return `${indent}<${open}/>`
  if (node.isTextblock) return `${indent}<${open}>${inlineXml(node)}</${name}>`

  const children: string[] = []
  node.forEach((child, offset) =>
    children.push(blockXml(child, pos + 1 + offset, idList, indent + "  ")),
  )
  return `${indent}<${open}>\n${children.join("\n")}\n${indent}</${name}>`
}

function inlineXml(block: PMNode): string {
  let xml = ""
  block.forEach((child) => {
    const inner = child.isText
      ? escapeXml(child.text!)
      : `<${child.type.name}${attributesXml(child.attrs, child.type.spec.attrs)}/>`
    xml += child.marks.reduceRight((wrapped, mark) => markXml(mark, wrapped), inner)
  })
  return xml
}

function markXml(mark: Mark, inner: string): string {
  const name = mark.type.name
  return `<${name}${attributesXml(mark.attrs, mark.type.spec.attrs)}>${inner}</${name}>`
}

function attributesXml(attrs: Attrs, specs: AttributeSpecs = {}): string {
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
