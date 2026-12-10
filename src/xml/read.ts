import type { IdList } from "articulated"
import type { Attrs, Mark, MarkType, Node as PMNode, NodeType, Schema } from "prosemirror-model"
import type * as z from "zod"

import type { Find, Keep, NewBlock, Rewrite } from "../edit"
import { locateBlock } from "../ids"
import { kindOf } from "../kind"
import { Refusal } from "../refusal"
import { OBJECT_CHARACTER } from "../text"
import { type AttributeFields, readAttributes, visibleDefaults } from "./attributes"

/**
 * A DOMParser, or on a server xmldom's, which throws on XML that isn't well-formed. Its document
 * element is read through the DOM Element API, which xmldom's types don't declare as such.
 */
export interface XmlParser {
  parseFromString(source: string, type: "text/xml"): { documentElement: object | null }
}

export interface XmlReaderOptions {
  schema: Schema
  parser: XmlParser
  /** The zod object each node or mark type's attrs are read and checked by, where it has one. */
  attrSchemas?: { readonly [type: string]: z.ZodObject }
  /** The attrs every new node of a type is created with, such as a fresh id of its own. */
  newAttrs?: (type: NodeType) => Attrs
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

  /**
   * Inline content: text, marks and inline nodes. Line breaks with the spaces around them become
   * one space. With `trim`, spaces at the ends are dropped; without it (replacing found words)
   * they are part of the new text.
   */
  inline(source: string, { trim }: { trim: boolean }): PMNode[] {
    return this.refuseEscapedTags(this.inlineFrom(this.parse(source), trim), "")
  }

  /** Blocks written without ids. */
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
      if (!element.hasAttribute("id")) {
        throw new Refusal(
          `rewrite holds nodes written with their ids, but <${element.nodeName}> has none`,
        )
      }
      return this.rewriteFrom(element, doc, idList)
    })
  }

  /**
   * A find copied from the XML: its text, with each inline node as one object character, then
   * as written, so `&amp;` finds the `&` the XML shows that way. A find that isn't well-formed
   * XML, such as a bare `&`, is only as written.
   */
  find(xml: string): Find {
    let plain: string
    try {
      plain = this.textOf(this.parse(xml))
    } catch (error) {
      if (error instanceof Refusal) return xml
      throw error
    }
    return plain !== xml && plain !== "" ? [plain, xml] : xml
  }

  /**
   * Written attributes as typed attrs. An attr with a zod field is read by it; any other is
   * typed like its value in `current`, or else like its default.
   */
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
        `content is not valid XML: ${(error as Error).message.split("\n")[0].trim()}`,
      )
    }
    if (!root || root.nodeName !== "root" || root.getElementsByTagName("parsererror").length > 0) {
      throw new Refusal("content is not valid XML")
    }
    return root
  }

  /** `plainText`'s rule, over XML not yet read into nodes. */
  private textOf(parent: Element): string {
    let text = ""
    for (const child of Array.from(parent.childNodes)) {
      if (isText(child)) text += child.textContent ?? ""
      else if (child.nodeType === ELEMENT_NODE) {
        const node = this.schema.nodes[child.nodeName]
        text += node?.isInline && !node.isText ? OBJECT_CHARACTER : this.textOf(child as Element)
      }
    }
    return text
  }

  private rewriteFrom(element: Element, doc: PMNode, idList: IdList): Rewrite {
    const id = element.getAttribute("id")!
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    const current = locateBlock(doc, idList, id).node
    const written = Array.from(element.attributes).filter(({ name }) => name !== "id")
    const attrs = {
      ...visibleDefaults(type.spec.attrs),
      ...this.attributes(written, type, current.attrs),
    }
    const kind = kindOf(type)
    if (kind === "leaf") {
      refuseLeafContent(element)
      return { kind, id, type, attrs }
    }
    if (kind === "text") {
      const inline = this.refuseEscapedTags(this.inlineFrom(element, true), current.textContent)
      return { kind, id, type, attrs, inline }
    }
    const children = childElements(
      element,
      `inside ${id} but outside a block; wrap it in a block`,
    ).map((child): Rewrite | Keep | NewBlock => {
      if (child.nodeName === "keep") {
        const kept = child.getAttribute("id")
        if (!kept) throw new Refusal("<keep> takes the id of the node it keeps")
        return { kind: "keep", id: kept }
      }
      return child.hasAttribute("id")
        ? this.rewriteFrom(child, doc, idList)
        : { kind: "new", node: this.blockFrom(child) }
    })
    return { kind: "container", id, type, attrs, children }
  }

  private inlineFrom(parent: Element, trim: boolean): PMNode[] {
    const nodes = this.inlineChildren(parent, [])
    if (!trim) return nodes
    const first = nodes[0]
    if (first?.isText) {
      const text = first.text!.trimStart()
      if (text === "") nodes.shift()
      else nodes[0] = this.schema.text(text, first.marks)
    }
    const last = nodes.at(-1)
    if (last?.isText) {
      const text = last.text!.trimEnd()
      if (text === "") nodes.pop()
      else nodes[nodes.length - 1] = this.schema.text(text, last.marks)
    }
    return nodes
  }

  private inlineChildren(parent: Element, marks: readonly Mark[]): PMNode[] {
    const nodes: PMNode[] = []
    // Some DOM implementations split text at each entity, so join a run of text nodes first.
    let pending = ""
    const flushText = () => {
      const text = pending.replace(/\s*\n\s*/g, " ")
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
    switch (kindOf(type)) {
      case "leaf":
        refuseLeafContent(element)
        return []
      case "text":
        return this.refuseEscapedTags(this.inlineFrom(element, true), "")
      case "container":
        return this.blocksFrom(element)
    }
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
      if (!(error instanceof RangeError)) throw error
      throw new Refusal(`<${type.name}> cannot hold that content: ${error.message}`)
    }
  }

  /**
   * Text read as `&lt;bold&gt;` is a tag escaped by mistake, unless `existing`, the text already
   * in the doc, holds it too.
   */
  private refuseEscapedTags(nodes: PMNode[], existing: string): PMNode[] {
    for (const node of nodes) {
      for (const [tag, name] of (node.text ?? "").matchAll(/<\/?([A-Za-z_][\w-]*)[\s/>]/g)) {
        if ((this.schema.marks[name] || this.schema.nodes[name]) && !existing.includes(tag)) {
          throw new Refusal(
            `the text holds an escaped <${name}> tag; write tags as XML, not escaped (&lt;)`,
          )
        }
      }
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
