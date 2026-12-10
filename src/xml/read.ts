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

import { completeAttrs } from "../attrs"
import type { Keep, Rewrite } from "../edit"
import { locateBlock } from "../ids"
import { kindOf } from "../kind"
import { Refusal } from "../refusal"
import { OBJECT_CHARACTER, plainText, textBlocksIn } from "../text"
import { type AttrSchema, ID_ATTRIBUTE, readAttributes, visibleDefaults } from "./attributes"

/** The part of a DOM node the reader uses, so a DOMParser or xmldom's both fit. */
export interface XmlNode {
  readonly nodeType: number
  readonly nodeName: string
  readonly textContent: string | null
}

export interface XmlElement extends XmlNode {
  readonly attributes: ArrayLike<{ readonly name: string; readonly value: string }>
  readonly childNodes: ArrayLike<XmlNode>
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  getElementsByTagName(name: string): { readonly length: number }
}

export interface XmlParser {
  parseFromString(source: string, type: "text/xml"): { documentElement: XmlElement | null }
}

export interface XmlReaderOptions {
  schema: Schema
  parser: XmlParser
  /** The schema, such as a zod object, each node or mark type's attrs are checked by. */
  attrSchemas?: { readonly [type: string]: AttrSchema }
  /** Attrs a new block of a type gets where the XML doesn't write them, such as a fresh id. */
  newBlockAttrs?: (type: NodeType) => Attrs
}

interface InlineOptions {
  /** Drop line breaks at the ends, with the spaces around them: pretty-printing, not text. */
  trim: boolean
  /** The content already there, whose own edge line breaks and `<tag>`-like text are kept. */
  existing: Fragment
  /** The text blocks the content goes into, whose marks and inline nodes it may hold. */
  holders: readonly NodeType[]
}

const OUTSIDE_A_BLOCK = "outside a block; wrap it in a block"
const LEADING_SPACE = /^[ \t\r\n]*/
// The lookbehind starts a run only at its first character, so a long run isn't retried at each.
const TRAILING_SPACE = /(?<![ \t\r\n])[ \t\r\n]*$/
const ELEMENT_NODE = 1
const TEXT_NODE = 3
const CDATA_SECTION_NODE = 4

/** Reads XML written by `toXml`, or by an AI copying it, into nodes, rewrites and attrs. */
export class XmlReader {
  private readonly schema: Schema
  private readonly parser: XmlParser
  private readonly attrSchemas: { readonly [type: string]: AttrSchema }
  private readonly newBlockAttrs: (type: NodeType) => Attrs

  constructor(options: XmlReaderOptions) {
    this.schema = options.schema
    this.parser = options.parser
    this.attrSchemas = options.attrSchemas ?? {}
    this.newBlockAttrs = options.newBlockAttrs ?? (() => ({}))
  }

  /** Inline content to go into `within`, a text block or the text blocks inside it. */
  inline(source: string, within: PMNode): PMNode[] {
    const holders = new Set(textBlocksIn(within).map(({ block }) => block.type))
    return this.inlineFrom(this.parse(source), {
      trim: false,
      existing: within.content,
      holders: [...holders],
    })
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
    let root: XmlElement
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
    const schema = Object.hasOwn(this.attrSchemas, type.name)
      ? this.attrSchemas[type.name]
      : undefined
    return readAttributes(attributes, type, schema?.shape ?? {}, current)
  }

  /** A type a block can have: not inline, and not the doc. */
  blockType(name: string): NodeType | undefined {
    const type = this.schema.nodes[name]
    return type && !type.isInline && type !== this.schema.topNodeType ? type : undefined
  }

  private parse(source: string): XmlElement {
    let root: XmlElement | null
    try {
      root = this.parser.parseFromString(`<root>${source}</root>`, "text/xml").documentElement
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Refusal(`content is not valid XML: ${message.split("\n", 1)[0]?.trim()}`)
    }
    if (!root || root.nodeName !== "root" || root.getElementsByTagName("parsererror").length > 0) {
      throw new Refusal("content is not valid XML")
    }
    return root
  }

  private rewriteFrom(element: XmlElement, doc: PMNode, idList: IdList): Rewrite {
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
    const where = `inside ${id} but outside a block; wrap it in a block`
    const content = this.contentOf(element, type, current.content, where, (child) => {
      if (child.nodeName === "keep") return keepFrom(child)
      return child.hasAttribute(ID_ATTRIBUTE)
        ? this.rewriteFrom(child, doc, idList)
        : ({ kind: "new", node: this.blockFrom(child) } as const)
    })
    return { ...content, id, attrs }
  }

  private elementBlockType(element: XmlElement): NodeType {
    const type = this.blockType(element.nodeName)
    if (!type) throw new Refusal(`<${element.nodeName}> is not a block`)
    return type
  }

  /** A block's content by its kind; `child` reads each child of a container. */
  private contentOf<Child>(
    element: XmlElement,
    type: NodeType,
    existing: Fragment,
    where: string,
    child: (element: XmlElement) => Child,
  ):
    | { kind: "leaf" }
    | { kind: "text"; inline: PMNode[] }
    | { kind: "container"; children: Child[] } {
    switch (kindOf(type)) {
      case "leaf":
        refuseLeafContent(element)
        return { kind: "leaf" }
      case "text": {
        const trim = type.whitespace !== "pre"
        return {
          kind: "text",
          inline: this.inlineFrom(element, { trim, existing, holders: [type] }),
        }
      }
      case "container":
        return { kind: "container", children: childElements(element, where).map(child) }
    }
  }

  private inlineFrom(parent: XmlElement, { trim, existing, holders }: InlineOptions): PMNode[] {
    const nodes = this.inlineChildren(parent, [])
    if (trim) this.trimLineBreaks(nodes, existing)
    const text = existing.textBetween(0, existing.size)
    const placeholder = nodes.some((node) => node.textContent.includes(OBJECT_CHARACTER))
    if (placeholder && !text.includes(OBJECT_CHARACTER)) {
      throw new Refusal(
        `${OBJECT_CHARACTER} stands for an inline node only in a find; write the node as its element`,
      )
    }
    this.refuseEscapedTags(nodes, text, holders)
    return nodes
  }

  private trimLineBreaks(nodes: PMNode[], existing: Fragment): void {
    // Keeps the block's own edge whitespace where it sits next to the text, under any indentation.
    const first = existing.firstChild?.isText ? existing.firstChild.text! : ""
    const last = existing.lastChild?.isText ? existing.lastChild.text! : ""
    const lead = LEADING_SPACE.exec(first)![0]
    const tail = TRAILING_SPACE.exec(last)![0]
    this.trimEnd(nodes, 0, LEADING_SPACE, (written) => (lead.startsWith(written) ? written : lead))
    this.trimEnd(nodes, nodes.length - 1, TRAILING_SPACE, (written) =>
      tail.endsWith(written) ? written : tail,
    )
  }

  private trimEnd(
    nodes: PMNode[],
    index: number,
    space: RegExp,
    kept: (written: string) => string,
  ): void {
    const node = nodes[index]
    if (!node?.isText) return
    const match = space.exec(node.text!)!
    const written = match[0]
    if (!written.includes("\n")) return
    const keep = kept(written)
    if (keep === written) return
    const text =
      node.text!.slice(0, match.index) + keep + node.text!.slice(match.index + written.length)
    if (text === "") nodes.splice(index, 1)
    else nodes[index] = this.schema.text(text, node.marks)
  }

  /** Text as written; `inlineFrom` decides what its line breaks mean. */
  private inlineChildren(parent: XmlElement, marks: readonly Mark[]): PMNode[] {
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
      if (!isElement(child)) continue
      flushText()
      const markType = this.schema.marks[child.nodeName]
      if (markType) {
        const attrs = this.attributes(Array.from(child.attributes), markType)
        const mark = markType.create(completeAttrs(markType, attrs))
        const clash = marks.find((outer) => !outer.eq(mark) && excludesEither(outer, mark))
        if (clash) throw new Refusal(`<${child.nodeName}> can't go inside <${clash.type.name}>`)
        nodes.push(...this.inlineChildren(child, mark.addToSet(marks)))
        continue
      }
      const nodeType = this.schema.nodes[child.nodeName]
      if (!nodeType?.isInline || nodeType.isText) {
        throw new Refusal(`<${child.nodeName}> is not a mark or an inline node`)
      }
      if (nodeType.isLeaf) refuseLeafContent(child)
      const content = nodeType.isLeaf ? [] : this.inlineChildren(child, [])
      const attrs = this.attributes(Array.from(child.attributes), nodeType)
      nodes.push(this.createNode(nodeType, attrs, content, marks))
    }
    flushText()
    return nodes
  }

  private blocksFrom(parent: XmlElement): PMNode[] {
    return childElements(parent, OUTSIDE_A_BLOCK).map((child) => this.blockFrom(child))
  }

  private blockFrom(element: XmlElement): PMNode {
    if (element.hasAttribute(ID_ATTRIBUTE)) {
      throw new Refusal(`new blocks are written without ids, but <${element.nodeName}> has one`)
    }
    const type = this.elementBlockType(element)
    const attrs = {
      ...this.newBlockAttrs(type),
      ...this.attributes(Array.from(element.attributes), type),
    }
    const content = this.contentOf(element, type, Fragment.empty, OUTSIDE_A_BLOCK, (child) =>
      this.blockFrom(child),
    )
    const nodes =
      content.kind === "leaf" ? [] : content.kind === "text" ? content.inline : content.children
    return this.createNode(type, attrs, nodes)
  }

  private createNode(
    type: NodeType,
    attrs: Attrs,
    content: PMNode[],
    marks: readonly Mark[] = [],
  ): PMNode {
    const complete = completeAttrs(type, attrs)
    const fragment = Fragment.from(content)
    if (!type.validContent(fragment)) {
      throw new Refusal(`<${type.name}> cannot hold that content`)
    }
    return type.create(complete, fragment, marks)
  }

  /**
   * Text read as `<bold>`, a tag the holders could hold, was escaped by mistake, unless the text
   * already there holds it too.
   */
  private refuseEscapedTags(nodes: PMNode[], existing: string, holders: readonly NodeType[]): void {
    const held = (name: string) => {
      const mark = this.schema.marks[name]
      const node = this.schema.nodes[name]
      return holders.some((holder) =>
        mark
          ? holder.allowsMarkType(mark)
          : !!node && node.isInline && !node.isText && !!holder.contentMatch.matchType(node),
      )
    }
    const refuse = (text: string) => {
      for (const [tag, name] of text.matchAll(/<\/?([A-Za-z_][\w-]*)[\s/>]/g)) {
        if (name !== undefined && held(name) && !existing.includes(tag)) {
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
  }
}

function isText(node: XmlNode): boolean {
  return node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE
}

function isElement(node: XmlNode): node is XmlElement {
  return node.nodeType === ELEMENT_NODE
}

/** The child elements of `parent`, refusing text between them; `where` says where it would be. */
function childElements(parent: XmlElement, where: string): XmlElement[] {
  const elements: XmlElement[] = []
  for (const child of Array.from(parent.childNodes)) {
    if (isText(child)) {
      const text = (child.textContent ?? "").trim()
      if (text !== "") throw new Refusal(`text "${text}" is ${where}`)
    } else if (isElement(child)) {
      elements.push(child)
    }
  }
  return elements
}

function keepFrom(element: XmlElement): Keep {
  const kept = element.getAttribute(ID_ATTRIBUTE)
  if (!kept) throw new Refusal("<keep> takes the id of the node it keeps")
  for (const { name } of Array.from(element.attributes)) {
    if (name !== ID_ATTRIBUTE) throw new Refusal(`<keep> has no attribute "${name}"`)
  }
  if (element.childNodes.length > 0) {
    throw new Refusal(`<keep> holds no content; write it as <keep id="${kept}"/>`)
  }
  return { kind: "keep", id: kept }
}

/** A leaf node is written self-closing: content inside it would be dropped. */
function refuseLeafContent(element: XmlElement): void {
  const name = element.nodeName
  const rule = `holds no content; write it as <${name} .../>`
  if (childElements(element, `inside <${name}>, which ${rule}`).length > 0) {
    throw new Refusal(`<${name}> ${rule}`)
  }
}

function excludesEither(a: Mark, b: Mark): boolean {
  return a.type.excludes(b.type) || b.type.excludes(a.type)
}
