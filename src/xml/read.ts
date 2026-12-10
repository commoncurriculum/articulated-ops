import type { Attrs, Mark, MarkType, Node as PMNode, NodeType, Schema } from "prosemirror-model"
import * as z from "zod"

import type { Find, Rewrite } from "../edit"
import { Refusal } from "../refusal"
import { OBJECT_CHARACTER } from "../text"
import { unescapeXml } from "./escape"
import { HIDDEN_ATTRIBUTES, visibleDefaults, type AttributeSpecs } from "./write"

/** A DOMParser, or on a server xmldom's, which throws on XML that isn't well-formed. */
export type XmlParser = Pick<globalThis.DOMParser, "parseFromString">

export interface XmlReaderOptions {
  schema: Schema
  parser: XmlParser
  /** The zod object each node or mark type's attrs are read and checked by, where it has one. */
  attrSchemas?: { readonly [type: string]: z.ZodObject }
  /** The attrs every new node of a type is created with, such as a fresh id of its own. */
  newAttrs?: (type: NodeType) => Attrs
}

/** Text copied from the XML, tags dropped and escapes undone. */
export function textFromXml(xml: string): string {
  return unescapeXml(xml.replace(/<[^>]*\/>/g, OBJECT_CHARACTER).replace(/<[^>]*>/g, ""))
}

/**
 * A find copied from the XML: its text with tags dropped and escapes undone, then as written,
 * so `&amp;` finds the `&` the XML shows that way.
 */
export function findFromXml(xml: string): Find {
  const plain = textFromXml(xml)
  return plain !== xml && plain !== "" ? [plain, xml] : xml
}

const ELEMENT_NODE = 1
const TEXT_NODE = 3
const CDATA_SECTION_NODE = 4

/** An array index as JavaScript writes one: `0` or `12`, never `01`. */
const INDEX = /^(0|[1-9]\d*)$/

/** A name the XML can't write would break every later read. */
const XML_NAME_PATH = /^[A-Za-z_][\w-]*(\.[\w-]+)*$/

type Written = string | Written[] | { [key: string]: Written }

/** Reads XML written by `toXml`, or by an AI copying it, into nodes, rewrites and attrs. */
export class XmlReader {
  private readonly schema: Schema
  private readonly parser: XmlParser
  private readonly attrSchemas: { readonly [type: string]: z.ZodObject }
  private readonly newAttrs: (type: NodeType) => Attrs

  constructor(options: XmlReaderOptions) {
    this.schema = options.schema
    this.parser = options.parser
    this.attrSchemas = options.attrSchemas ?? {}
    this.newAttrs = options.newAttrs ?? (() => ({}))
  }

  /**
   * Inline content: text, marks and inline nodes. Line breaks with the spaces around them become
   * one space. With `trim`, spaces at the ends are dropped; without it (replacing found words)
   * they are part of the new text.
   */
  inline(source: string, trim: boolean): PMNode[] {
    return this.inlineFrom(this.parse(source), trim)
  }

  /** Blocks written without ids. */
  blocks(source: string): PMNode[] {
    return this.blocksFrom(this.parse(source))
  }

  /** Nodes written with their ids, for the rewrite op. */
  rewrite(source: string): Rewrite[] {
    return childElements(
      this.parse(source),
      "outside a node; rewrite holds nodes written with their ids",
    ).map((element) => {
      if (!element.hasAttribute("id")) {
        throw new Refusal(
          `rewrite holds nodes written with their ids, but <${element.nodeName}> has none`,
        )
      }
      return this.rewriteFrom(element)
    })
  }

  /**
   * Written attributes as typed attrs. An object or array attr is written one XML attribute per
   * leaf, named by its path. An attribute with a zod field is read by the field's type and
   * checked against it; any other is typed like its default.
   */
  attributes(
    attributes: Iterable<{ name: string; value: string }>,
    type: NodeType | MarkType,
  ): Attrs {
    const specs: AttributeSpecs = type.spec.attrs ?? {}
    const owner = type.name
    const fields = this.attrSchemas[type.name]?.shape ?? {}
    const attrs: Record<string, unknown> = {}
    for (const [name, written] of nested(attributes, owner)) {
      if (!Object.hasOwn(specs, name) || HIDDEN_ATTRIBUTES.has(name)) {
        throw new Refusal(`<${owner}> has no attribute "${name}"`)
      }
      const field = fields[name] as z.ZodType | undefined
      attrs[name] = field
        ? castToField(field, written, owner, name)
        : castToDefault(specs[name].default, written, owner, name)
    }
    return attrs
  }

  /** A type a block can have: not inline, and not the doc. */
  blockType(name: string): NodeType | undefined {
    const type = this.schema.nodes[name]
    return type && !type.isInline && type !== this.schema.topNodeType ? type : undefined
  }

  private parse(source: string): Element {
    let root: Element | null
    try {
      root = this.parser.parseFromString(`<root>${source}</root>`, "text/xml").documentElement
    } catch (error) {
      throw new Refusal(
        `content is not valid XML: ${(error as Error).message.split("\n")[0].trim()}`,
      )
    }
    if (!root || root.nodeName !== "root" || root.getElementsByTagName("parsererror").length > 0) {
      throw new Refusal("content is not valid XML")
    }
    return root
  }

  private rewriteFrom(element: Element): Rewrite {
    const id = element.getAttribute("id")!
    if (element.nodeName === "keep") return { id, keep: true }
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    const written = Array.from(element.attributes).filter(({ name }) => name !== "id")
    const attrs = { ...visibleDefaults(type.spec.attrs), ...this.attributes(written, type) }
    if (type.isLeaf) {
      refuseLeafContent(element)
      return { id, type, attrs }
    }
    if (type.inlineContent) return { id, type, attrs, inline: this.inlineFrom(element, true) }
    const children = childElements(
      element,
      `inside ${id} but outside a block; wrap it in a block`,
    ).map((child): PMNode | Rewrite => {
      if (child.hasAttribute("id")) return this.rewriteFrom(child)
      if (child.nodeName === "keep") throw new Refusal("<keep> takes the id of the node it keeps")
      return this.blockFrom(child)
    })
    return { id, type, attrs, children }
  }

  private inlineFrom(parent: Element, trim: boolean): PMNode[] {
    const nodes = this.inlineChildren(parent, [])
    if (!trim) return nodes
    const trimmed: (PMNode | null)[] = [...nodes]
    const first = nodes[0]
    if (first?.isText) trimmed[0] = this.withText(first, first.text!.trimStart())
    const last = trimmed.at(-1)
    if (last?.isText) trimmed[trimmed.length - 1] = this.withText(last, last.text!.trimEnd())
    return trimmed.filter((node) => node !== null)
  }

  private withText(node: PMNode, text: string): PMNode | null {
    return text === "" ? null : this.schema.text(text, node.marks)
  }

  private inlineChildren(parent: Element, marks: readonly Mark[]): PMNode[] {
    const nodes: PMNode[] = []
    // Some DOM implementations split text at each entity, so join a run of text nodes first.
    let pending = ""
    const flushText = () => {
      const text = pending.replace(/\s*\n\s*/g, " ")
      pending = ""
      this.refuseEscapedTags(text)
      if (text !== "") nodes.push(this.schema.text(text, marks))
    }
    for (const child of Array.from(parent.childNodes)) {
      if (isText(child)) {
        pending += child.textContent ?? ""
        continue
      }
      flushText()
      if (child.nodeType === ELEMENT_NODE) {
        const element = child as Element
        const markType = this.schema.marks[element.nodeName]
        if (markType) {
          const attrs = this.attributes(element.attributes, markType)
          nodes.push(...this.inlineChildren(element, markType.create(attrs).addToSet(marks)))
          continue
        }
        const nodeType = this.schema.nodes[element.nodeName]
        if (!nodeType?.isInline) {
          throw new Refusal(`<${element.nodeName}> is not a mark or an inline node`)
        }
        nodes.push(
          this.createNode(nodeType, this.attributes(element.attributes, nodeType), [], marks),
        )
      }
    }
    flushText()
    return nodes
  }

  private blocksFrom(parent: Element): PMNode[] {
    return childElements(parent, "outside a block; wrap it in a block").map((child) =>
      this.blockFrom(child),
    )
  }

  private blockFrom(element: Element): PMNode {
    if (element.hasAttribute("id")) {
      throw new Refusal(`new blocks are written without ids, but <${element.nodeName}> has one`)
    }
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    return this.createNode(
      type,
      this.attributes(element.attributes, type),
      this.blockContent(element, type),
    )
  }

  private blockContent(element: Element, type: NodeType): PMNode[] {
    if (type.isLeaf) {
      refuseLeafContent(element)
      return []
    }
    return type.inlineContent ? this.inlineFrom(element, true) : this.blocksFrom(element)
  }

  private createNode(
    type: NodeType,
    attrs: Attrs,
    content: PMNode[],
    marks: readonly Mark[] = [],
  ): PMNode {
    try {
      return type.createChecked({ ...attrs, ...this.newAttrs(type) }, content, marks)
    } catch (error) {
      throw new Refusal(`<${type.name}> cannot hold that content: ${(error as Error).message}`)
    }
  }

  /** Escaped tags (`&lt;bold&gt;`) would land in the doc as literal text. */
  private refuseEscapedTags(text: string): void {
    for (const [, name] of text.matchAll(/<\/?([A-Za-z]+)[\s/>]/g)) {
      if (this.schema.marks[name] || this.schema.nodes[name]) {
        throw new Refusal(
          `the text holds an escaped <${name}> tag; write tags as XML, not escaped (&lt;)`,
        )
      }
    }
  }
}

function isText(node: Node): boolean {
  return node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE
}

/** The child elements of `parent`, refusing text between them; `where` says where it would be. */
function childElements(parent: Element, where: string): Element[] {
  const elements: Element[] = []
  for (const child of Array.from(parent.childNodes)) {
    if (isText(child)) {
      const text = (child.textContent ?? "").trim()
      if (text !== "") throw new Refusal(`text "${text}" is ${where}`)
    } else if (child.nodeType === ELEMENT_NODE) {
      elements.push(child as Element)
    }
  }
  return elements
}

/** A leaf node is written self-closing: content inside it would be dropped. */
function refuseLeafContent(element: Element): void {
  const name = element.nodeName
  const rule = `holds no content; write it as <${name} .../>`
  if (childElements(element, `inside <${name}>, which ${rule}`).length > 0) {
    throw new Refusal(`<${name}> ${rule}`)
  }
}

/** Containers have no prototype, and keys are checked with hasOwn, so no path reaches Object.prototype. */
function nested(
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

function castToField(field: z.ZodType, written: Written, owner: string, name: string): unknown {
  const parsed = field.safeParse(rawFieldValue(field, written))
  if (!parsed.success) {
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
  let current = field
  while ((current as unknown as { _def?: { innerType?: z.ZodType } })._def?.innerType) {
    current = (current as unknown as { _def: { innerType: z.ZodType } })._def.innerType
  }
  return current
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
  if (base instanceof z.ZodBoolean) {
    if (written === "true") return true
    if (written === "false") return false
  }
  if (base instanceof z.ZodNumber && written.trim() !== "") return Number(written)
  return written
}

function castToDefault(sample: unknown, written: Written, owner: string, name: string): unknown {
  if (typeof written !== "string") {
    if (sample === undefined || (sample !== null && typeof sample === "object")) {
      return untyped(written)
    }
    throw new Refusal(`${owner} ${name} is one attribute, not ${name}.<key> attributes`)
  }
  if (written === "null" && sample === null) return null
  if (typeof sample === "number") {
    const number = Number(written)
    if (written.trim() === "" || Number.isNaN(number)) {
      throw new Refusal(`${owner} ${name} is a number, not "${written}"`)
    }
    return number
  }
  if (typeof sample === "boolean") {
    if (written !== "true" && written !== "false") {
      throw new Refusal(`${owner} ${name} is true or false, not "${written}"`)
    }
    return written === "true"
  }
  if (sample !== null && typeof sample === "object") {
    throw new Refusal(`${owner} ${name} is written as ${name}.<key> attributes`)
  }
  return sample === undefined ? untyped(written) : written
}

/** Text with no field or default to type it. */
function untyped(written: Written): unknown {
  if (Array.isArray(written)) return written.map(untyped)
  if (typeof written === "object") {
    return Object.fromEntries(Object.entries(written).map(([key, value]) => [key, untyped(value)]))
  }
  if (written === "null") return null
  if (written === "true" || written === "false") return written === "true"
  const number = Number(written)
  return written.trim() !== "" && !Number.isNaN(number) ? number : written
}
