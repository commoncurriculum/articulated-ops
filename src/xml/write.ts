import type { IdList } from "articulated"
import type { Mark, Node as PMNode } from "prosemirror-model"

import { formatElementId } from "../ids"
import { kindOf } from "../kind"
import { attributesXml, ID_ATTRIBUTE } from "./attributes"
import { escapeXml, escapeXmlAttribute } from "./escape"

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

function blockXml(node: PMNode, pos: number, idList: IdList, indent: string): string {
  const name = node.type.name
  const open = `${name} ${ID_ATTRIBUTE}="${escapeXmlAttribute(formatElementId(idList.at(pos)))}"${attributesXml(node.attrs, node.type.spec.attrs)}`
  const kind = kindOf(node.type)
  if (kind === "leaf") return `${indent}<${open}/>`
  if (kind === "text") return `${indent}<${open}>${inlineXml(node)}</${name}>`

  const children: string[] = []
  node.forEach((child, offset) =>
    children.push(blockXml(child, pos + 1 + offset, idList, indent + "  ")),
  )
  return `${indent}<${open}>\n${children.join("\n")}\n${indent}</${name}>`
}

function inlineXml(block: PMNode): string {
  let xml = ""
  block.forEach((child) => {
    const name = child.type.name
    const open = `${name}${attributesXml(child.attrs, child.type.spec.attrs)}`
    const inner = child.isText
      ? escapeXml(child.text!)
      : child.isLeaf
        ? `<${open}/>`
        : `<${open}>${inlineXml(child)}</${name}>`
    xml += child.marks.reduceRight((wrapped, mark) => markXml(mark, wrapped), inner)
  })
  return xml
}

function markXml(mark: Mark, inner: string): string {
  const name = mark.type.name
  return `<${name}${attributesXml(mark.attrs, mark.type.spec.attrs)}>${inner}</${name}>`
}
