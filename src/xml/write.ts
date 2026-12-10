import type { IdList } from "articulated"
import type { Mark, Node as PMNode } from "prosemirror-model"

import { formatElementId, type Located } from "../ids"
import { kindOf } from "../kind"
import { type AttrFormats, attributesXml, ID_ATTRIBUTE } from "./attributes"
import { edgeSpace, xmlAttribute, xmlText } from "./escape"

/**
 * The doc as XML: one element per node, named by its type, with marks around its text, each
 * block's `id` its ElementId, and attrs written only where they differ from their default.
 */
export function toXml(doc: PMNode, idList: IdList, attrFormats: AttrFormats = {}): string {
  if (doc.childCount === 0) return `<${doc.type.name}></${doc.type.name}>`
  const blocks: string[] = []
  doc.forEach((node, offset) => blocks.push(blockXml(node, offset, idList, "  ", attrFormats)))
  return `<${doc.type.name}>\n${blocks.join("\n")}\n</${doc.type.name}>`
}

/** One block (and its descendants) as XML, with each block's real ElementId. */
export function blockToXml(
  { node, pos }: Located,
  idList: IdList,
  attrFormats: AttrFormats = {},
): string {
  return blockXml(node, pos, idList, "", attrFormats)
}

function blockXml(
  node: PMNode,
  pos: number,
  idList: IdList,
  indent: string,
  attrFormats: AttrFormats,
): string {
  const name = node.type.name
  const id = xmlAttribute(ID_ATTRIBUTE, formatElementId(idList.at(pos)))
  const open = `${name}${id}${attributesXml(node.attrs, node.type, attrFormats)}`
  const kind = kindOf(node.type)
  if (kind === "leaf") return `${indent}<${open}/>`
  if (kind === "text") return `${indent}<${open}>${inlineXml(node, attrFormats, true)}</${name}>`
  if (node.childCount === 0) return `${indent}<${open}></${name}>`

  const children: string[] = []
  node.forEach((child, offset) =>
    children.push(blockXml(child, pos + 1 + offset, idList, indent + "  ", attrFormats)),
  )
  return `${indent}<${open}>\n${children.join("\n")}\n${indent}</${name}>`
}

function inlineXml(block: PMNode, attrFormats: AttrFormats, escapeEdges: boolean): string {
  const { leadEnd, tailStart } =
    escapeEdges && block.type.whitespace !== "pre"
      ? edgeBounds(block)
      : { leadEnd: 0, tailStart: block.content.size }

  let xml = ""
  const open: Mark[] = []
  const closeTo = (depth: number) => {
    while (open.length > depth) xml += `</${open.pop()!.type.name}>`
  }

  block.forEach((child, offset) => {
    let common = 0
    while (
      common < open.length &&
      common < child.marks.length &&
      open[common]!.eq(child.marks[common]!)
    ) {
      common++
    }
    closeTo(common)
    for (let i = common; i < child.marks.length; i++) {
      const mark = child.marks[i]!
      xml += `<${mark.type.name}${attributesXml(mark.attrs, mark.type, attrFormats)}>`
      open.push(mark)
    }
    const name = child.type.name
    const attrs = `${name}${attributesXml(child.attrs, child.type, attrFormats)}`
    xml += child.isText
      ? writeText(child.text!, offset, leadEnd, tailStart)
      : child.isLeaf
        ? `<${attrs}/>`
        : `<${attrs}>${inlineXml(child, attrFormats, false)}</${name}>`
  })

  closeTo(0)
  return xml
}

function writeText(text: string, offset: number, leadEnd: number, tailStart: number): string {
  const a = Math.max(0, Math.min(text.length, leadEnd - offset))
  const b = Math.max(a, Math.min(text.length, tailStart - offset))
  return (
    (a > 0 ? xmlText(text.slice(0, a), true) : "") +
    (b > a ? xmlText(text.slice(a, b), false) : "") +
    (b < text.length ? xmlText(text.slice(b), true) : "")
  )
}

function edgeBounds(block: PMNode): { leadEnd: number; tailStart: number } {
  const size = block.content.size
  let leadEnd = 0
  for (let i = 0; i < block.childCount; i++) {
    const child = block.child(i)
    if (!child.isText) break
    const space = edgeSpace(child.text!, false).length
    leadEnd += space
    if (space < child.text!.length) break
  }
  let tailStart = size
  for (let i = block.childCount - 1; i >= 0; i--) {
    const child = block.child(i)
    if (!child.isText) break
    const space = edgeSpace(child.text!, true).length
    tailStart -= space
    if (space < child.text!.length) break
  }
  return { leadEnd, tailStart }
}
