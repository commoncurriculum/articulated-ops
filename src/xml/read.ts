import type { IdList } from "articulated"
import {
  type Attrs,
  Fragment,
  type Mark,
  type MarkType,
  type Node as PMNode,
  type NodeType,
  type Schema,
} from "prosemirror-model"
import type * as z from "zod"

import type { Keep, NewBlock, Rewrite } from "../edit"
import { locateBlock } from "../ids"
import { kindOf } from "../kind"
import { Refusal } from "../refusal"
import { plainText } from "../text"
import { type AttributeFields, ID_ATTRIBUTE, readAttributes, visibleDefaults } from "./attributes"

/** A DOMParser or xmldom's; `object`, as xmldom's types don't declare a DOM Element. */
export interface XmlParser {
  parseFromString(source: string, type: "text/xml"): { documentElement: object | null }
}

export interface XmlReaderOptions {
  schema: Schema
  parser: XmlParser
  /** The zod object each node or mark type's attrs are read and checked by, where it has one. */
  attrSchemas?: { readonly [type: string]: z.ZodObject }
  /** Attrs a new node of a type gets where the XML doesn't write them, such as a fresh id. */
  newAttrs?: (type: NodeType) => Attrs
}

export interface InlineOptions {
  /** Drop line breaks at the ends, with the spaces around them: pretty-printing, not text. */
  trim: boolean
  /** The text already there, whose own edge line breaks and `<tag>`-like text are kept. */
  existing?: string | undefined
}

const ELEMENT_NODE = 1
const TEXT_NODE = 3
const CDATA_SECTION_NODE = 4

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

  inline(source: string, options: InlineOptions): PMNode[] {
    return this.inlineFrom(this.parse(source), options)
  }

  blocks(source: string): PMNode[] {
    return this.blocksFrom(this.parse(source))
  }

  /**
   * Nodes of `doc`, whose ids are `idList`, written with their ids, for the rewrite op. An attr
   * the XML leaves out is its default, as `toXml` leaves out attrs at their default.
   */
  rewrite(source: string, doc: PMNode, idList: IdList): Rewrite[] {
    return childElements(
      this.parse(source),
      "outside a node; rewrite holds nodes written with their ids",
    ).map((element) => {
      if (element.nodeName === "keep") {
        throw new Refusal("<keep> goes inside a node being rewritten, in place of a child")
      }
      if (!element.hasAttribute(ID_ATTRIBUTE)) {
        throw new Refusal(
          `rewrite holds nodes written with their ids, but <${element.nodeName}> has none`,
        )
      }
      return this.rewriteFrom(element, doc, idList)
    })
  }

  /** A find copied from the XML as its plain text; one that isn't XML, such as `a & b`, as written. */
  find(xml: string): string {
    let root: Element
    try {
      root = this.parse(xml)
    } catch (error) {
      if (error instanceof Refusal) return xml
      throw error
    }
    return plainText(Fragment.from(this.inlineChildren(root, [])))
  }

  /** Written attributes as typed attrs, typed like their value in `current`, or their default. */
  attributes(
    attributes: Iterable<{ name: string; value: string }>,
    type: NodeType | MarkType,
    current?: Attrs,
  ): Attrs {
    const fields = (this.attrSchemas[type.name]?.shape ?? {}) as AttributeFields
    return readAttributes(attributes, type, fields, current)
  }

  /** A type a block can have: not inline, and not the doc. */
  blockType(name: string): NodeType | undefined {
    const type = this.schema.nodes[name]
    return type && !type.isInline && type !== this.schema.topNodeType ? type : undefined
  }

  private parse(source: string): Element {
    let root: Element | null
    try {
      root = this.parser.parseFromString(`<root>${source}</root>`, "text/xml")
        .documentElement as Element | null
    } catch (error) {
      throw new Refusal(
        `content is not valid XML: ${(error as Error).message.split("\n", 1)[0]?.trim()}`,
      )
    }
    if (!root || root.nodeName !== "root" || root.getElementsByTagName("parsererror").length > 0) {
      throw new Refusal("content is not valid XML")
    }
    return root
  }

  private rewriteFrom(element: Element, doc: PMNode, idList: IdList): Rewrite {
    const id = element.getAttribute(ID_ATTRIBUTE)!
    const type = this.elementBlockType(element)
    const current = locateBlock(doc, idList, id).node
    if (current.type !== type) {
      throw new Refusal(
        `${id} is a <${current.type.name}>, not a <${type.name}>; change a type with set`,
      )
    }
    const written = Array.from(element.attributes).filter(({ name }) => name !== ID_ATTRIBUTE)
    const attrs = {
      ...visibleDefaults(type),
      ...this.attributes(written, type, current.attrs),
    }
    const kind = kindOf(type)
    switch (kind) {
      case "leaf":
        refuseLeafContent(element)
        return { kind, id, attrs }
      case "text":
        return { kind, id, attrs, inline: this.textBlockContent(element, type, current) }
      case "container": {
        const where = `inside ${id} but outside a block; wrap it in a block`
        const children = childElements(element, where).map((child): Rewrite | Keep | NewBlock => {
          if (child.nodeName === "keep") {
            const kept = child.getAttribute(ID_ATTRIBUTE)
            if (!kept) throw new Refusal("<keep> takes the id of the node it keeps")
            return { kind: "keep", id: kept }
          }
          return child.hasAttribute(ID_ATTRIBUTE)
            ? this.rewriteFrom(child, doc, idList)
            : { kind: "new", node: this.blockFrom(child) }
        })
        return { kind, id, attrs, children }
      }
    }
  }

  private elementBlockType(element: Element): NodeType {
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    return type
  }

  private textBlockContent(element: Element, type: NodeType, current?: PMNode): PMNode[] {
    return this.inlineFrom(element, {
      trim: type.whitespace !== "pre",
      existing: current?.textContent,
    })
  }

  private inlineFrom(parent: Element, { trim, existing = "" }: InlineOptions): PMNode[] {
    const nodes = this.inlineChildren(parent, [])
    if (trim) this.trimLineBreaks(nodes, existing)
    return this.refuseEscapedTags(nodes, existing)
  }

  private trimLineBreaks(nodes: PMNode[], existing: string): void {
    const first = nodes[0]
    const lead = first?.isText ? /^\s*\n\s*/.exec(first.text!)?.[0] : undefined
    if (first && lead && !existing.startsWith(lead)) {
      const text = first.text!.slice(lead.length)
      if (text === "") nodes.shift()
      else nodes[0] = this.schema.text(text, first.marks)
    }
    const last = nodes.at(-1)
    const tail = last?.isText ? /\s*\n\s*$/.exec(last.text!)?.[0] : undefined
    if (last && tail && !existing.endsWith(tail)) {
      const text = last.text!.slice(0, -tail.length)
      if (text === "") nodes.pop()
      else nodes[nodes.length - 1] = this.schema.text(text, last.marks)
    }
  }

  /** Text as written; `inlineFrom` decides what its line breaks mean. */
  private inlineChildren(parent: Element, marks: readonly Mark[]): PMNode[] {
    const nodes: PMNode[] = []
    // Some DOM implementations split text at each entity, so join a run of text nodes first.
    let pending = ""
    const flushText = () => {
      const text = pending
      pending = ""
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
        if (nodeType.isLeaf) refuseLeafContent(element)
        const content = nodeType.isLeaf ? [] : this.inlineChildren(element, [])
        nodes.push(
          this.createNode(nodeType, this.attributes(element.attributes, nodeType), content, marks),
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
    if (element.hasAttribute(ID_ATTRIBUTE)) {
      throw new Refusal(`new blocks are written without ids, but <${element.nodeName}> has one`)
    }
    const type = this.elementBlockType(element)
    const content = (): PMNode[] => {
      switch (kindOf(type)) {
        case "leaf":
          refuseLeafContent(element)
          return []
        case "text":
          return this.textBlockContent(element, type)
        case "container":
          return this.blocksFrom(element)
      }
    }
    return this.createNode(type, this.attributes(element.attributes, type), content())
  }

  private createNode(
    type: NodeType,
    attrs: Attrs,
    content: PMNode[],
    marks: readonly Mark[] = [],
  ): PMNode {
    try {
      return type.createChecked({ ...this.newAttrs(type), ...attrs }, content, marks)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw new Refusal(`<${type.name}> cannot hold that content: ${error.message}`)
    }
  }

  /** Text read as `<bold>` was escaped by mistake, unless the text already there holds it too. */
  private refuseEscapedTags(nodes: PMNode[], existing: string): PMNode[] {
    const refuse = (text: string) => {
      for (const [tag, name] of text.matchAll(/<\/?([A-Za-z_][\w-]*)[\s/>]/g)) {
        const known = name !== undefined && (this.schema.marks[name] || this.schema.nodes[name])
        if (known && !existing.includes(tag)) {
          throw new Refusal(
            `the text holds an escaped <${name}> tag; write tags as XML, not escaped (&lt;)`,
          )
        }
      }
    }
    for (const node of nodes) {
      if (node.isText) refuse(node.text!)
      else node.descendants((child) => void (child.isText && refuse(child.text!)))
    }
    return nodes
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
