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

export interface InlineOptions {
  /** Drop line breaks at the ends, and the spaces around them; replacing found words doesn't. */
  trim: boolean
  /** The block's `whitespace`: in "pre", text is kept exactly as written. */
  whitespace?: "pre" | "normal"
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

  /** Inline content: text, marks and inline nodes. */
  inline(source: string, options: InlineOptions): PMNode[] {
    return this.refuseEscapedTags(this.inlineFrom(this.parse(source), options), "")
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
      if (!element.hasAttribute(ID_ATTRIBUTE)) {
        throw new Refusal(
          `rewrite holds nodes written with their ids, but <${element.nodeName}> has none`,
        )
      }
      return this.rewriteFrom(element, doc, idList)
    })
  }

  /**
   * A find copied from the XML, as the text it reads to, with each inline node as one object
   * character. A find that isn't well-formed XML, such as a bare `&`, is the text as written.
   */
  find(xml: string): string {
    let root: Element
    try {
      root = this.parse(xml)
    } catch (error) {
      if (error instanceof Refusal) return xml
      throw error
    }
    return plainText(Fragment.from(this.inlineFrom(root, { trim: false })))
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

  private rewriteFrom(element: Element, doc: PMNode, idList: IdList): Rewrite {
    const id = element.getAttribute(ID_ATTRIBUTE)!
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    const current = locateBlock(doc, idList, id).node
    if (current.type !== type) {
      throw new Refusal(
        `${id} is a <${current.type.name}>, not a <${type.name}>; change a type with set`,
      )
    }
    const written = Array.from(element.attributes).filter(({ name }) => name !== ID_ATTRIBUTE)
    const attrs = {
      ...visibleDefaults(type.spec.attrs),
      ...this.attributes(written, type, current.attrs),
    }
    const kind = kindOf(type)
    if (kind === "leaf") {
      refuseLeafContent(element)
      return { kind, id, attrs }
    }
    if (kind === "text") {
      const inline = this.refuseEscapedTags(
        this.inlineFrom(element, { trim: true, whitespace: type.whitespace }),
        current.textContent,
      )
      return { kind, id, attrs, inline }
    }
    const children = childElements(
      element,
      `inside ${id} but outside a block; wrap it in a block`,
    ).map((child): Rewrite | Keep | NewBlock => {
      if (child.nodeName === "keep") {
        const kept = child.getAttribute(ID_ATTRIBUTE)
        if (!kept) throw new Refusal("<keep> takes the id of the node it keeps")
        return { kind: "keep", id: kept }
      }
      return child.hasAttribute(ID_ATTRIBUTE)
        ? this.rewriteFrom(child, doc, idList)
        : { kind: "new", node: this.blockFrom(child) }
    })
    return { kind: "container", id, attrs, children }
  }

  /**
   * Line breaks at the ends are pretty-printing. Elsewhere a line break with the spaces around it
   * is one space, as ProseMirror reads HTML, unless `whitespace` is "pre".
   */
  private inlineFrom(parent: Element, { trim, whitespace }: InlineOptions): PMNode[] {
    const pre = whitespace === "pre"
    const nodes = this.inlineChildren(parent, [])
    if (pre) return nodes
    if (trim) this.trimLineBreaks(nodes)
    return this.collapseLineBreaks(nodes)
  }

  private collapseLineBreaks(nodes: PMNode[]): PMNode[] {
    return nodes.map((node) =>
      node.isText ? this.schema.text(node.text!.replace(/\s*\n\s*/g, " "), node.marks) : node,
    )
  }

  private trimLineBreaks(nodes: PMNode[]): void {
    const first = nodes[0]
    if (first?.isText) {
      const text = first.text!.replace(/^\s*\n\s*/, "")
      if (text === "") nodes.shift()
      else nodes[0] = this.schema.text(text, first.marks)
    }
    const last = nodes.at(-1)
    if (last?.isText) {
      const text = last.text!.replace(/\s*\n\s*$/, "")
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
        const content = nodeType.isLeaf
          ? []
          : this.inlineFrom(element, { trim: false, whitespace: nodeType.whitespace })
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
        return this.refuseEscapedTags(
          this.inlineFrom(element, { trim: true, whitespace: type.whitespace }),
          "",
        )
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
