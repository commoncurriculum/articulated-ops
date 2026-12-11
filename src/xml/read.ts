import { type as ark } from "arktype"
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
import { Transform } from "prosemirror-transform"

import { own } from "../attrs"
import { edit, replaceText, setBlocks } from "../edit"
import { locateBlock, type Located } from "../ids"
import { kindOf } from "../kind"
import { Refusal } from "../refusal"
import type { Keep, Rewrite } from "../rewrite"
import { textBlocksIn } from "../text"
import {
  type AttrContracts,
  type AttrSchema,
  compileAttrContracts,
  ID_ATTRIBUTE,
  readAttributes,
  readCompleteAttrs,
  readRewriteAttrs,
} from "./attributes"
import { toOp, xmlEditSchema } from "./edit"
import { trimXmlWhitespace } from "./escape"
import {
  childElements,
  createNode,
  type InlineContext,
  readInline,
  readInlinePlainText,
  refuseLeafContent,
} from "./inline"
import { parseXml, type XmlChild, type XmlElementNode } from "./parser"
import { blockToXml, toXml } from "./write"

export interface XmlOptions {
  schema: Schema
  /** Standard Schema contracts with JSON Schema metadata, keyed by node or mark name. */
  attrSchemas?: { readonly [type: string]: AttrSchema }
  /** Attrs a new block of a type gets where the XML doesn't write them, such as a fresh id. */
  newBlockAttrs?: (type: NodeType) => Attrs
}

const OUTSIDE_A_BLOCK = "outside a block; wrap it in a block"

/** Writes ProseMirror documents as XML and reads XML back into nodes, rewrites, marks, and attrs. */
export class Xml {
  private readonly schema: Schema
  private readonly contracts: AttrContracts
  private readonly parseEdit: ReturnType<typeof xmlEditSchema>
  private readonly newBlockAttrs: (type: NodeType) => Attrs
  private readonly inlineCtx: InlineContext

  constructor(options: XmlOptions) {
    this.schema = options.schema
    this.contracts = compileAttrContracts(this.schema, options.attrSchemas ?? {})
    this.parseEdit = xmlEditSchema(this.schema)
    this.newBlockAttrs = options.newBlockAttrs ?? (() => ({}))
    this.inlineCtx = {
      schema: this.schema,
      readCompleteAttrs: (attributes, type) => readCompleteAttrs(attributes, type, this.contracts),
    }
  }

  edit(doc: PMNode, idList: IdList, input: unknown): Transform {
    const parsed = this.parseEdit(input)
    if (parsed instanceof ark.errors) throw new Refusal(parsed.summary)
    if (parsed.op === "replace") {
      const { find, content } = parsed
      return replaceText(
        new Transform(doc),
        idList,
        { ...parsed, find: find === undefined ? undefined : this.find(find) },
        (node) =>
          this.inline(
            find === undefined && node.type.whitespace !== "pre"
              ? trimXmlWhitespace(content)
              : content,
            node,
          ),
      )
    }
    if (parsed.op === "set") {
      const { ids, type, attrs = [] } = parsed
      return setBlocks(
        new Transform(doc),
        idList,
        ids.map((id) => ({ id, type, attrs })),
        (entries, target, base, retype) =>
          retype
            ? readCompleteAttrs(entries, target, this.contracts, base)
            : readAttributes(entries, target, this.contracts, base),
      )
    }
    return edit(doc, idList, toOp(this, doc, idList, parsed))
  }

  write(doc: PMNode, idList: IdList): string {
    return toXml(doc, idList)
  }

  writeBlock(located: Located, idList: IdList): string {
    return blockToXml(located, idList)
  }

  /** Inline content to go into `within`, a text block or the text blocks inside it. */
  inline(source: string, within: PMNode): PMNode[] {
    const holders = new Set(textBlocksIn(within).map(({ block }) => block.type))
    return readInline(this.inlineCtx, parseXml(source), {
      trim: false,
      existing: within.content,
      holders: [...holders],
    })
  }

  blocks(source: string): PMNode[] {
    return childElements(parseXml(source), OUTSIDE_A_BLOCK).map((child) => this.blockFrom(child))
  }

  /** A container opening (with any prefix blocks) for `split`'s `into`, allowing unfilled content. */
  splitInto(source: string): PMNode {
    const elements = childElements(parseXml(source), OUTSIDE_A_BLOCK)
    if (elements.length === 0) throw new Refusal("split needs a block to split into")
    if (elements.length > 1) throw new Refusal("split takes one block to split into")
    const element = elements[0]!
    refuseNewId(element)
    const type = this.elementBlockType(element)
    if (kindOf(type) !== "container") {
      throw new Refusal(`<${type.name}> holds no blocks, so it can't be split into`)
    }
    const attrs = this.newBlockAttrsOf(element, type)
    const children = childElements(element.children, OUTSIDE_A_BLOCK).map((child) =>
      this.blockFrom(child),
    )
    const fragment = Fragment.from(children)
    if (!type.contentMatch.matchFragment(fragment)) {
      throw new Refusal(`<${type.name}> cannot hold that content`)
    }
    return type.create(attrs, fragment)
  }

  /**
   * Nodes of `doc`, whose ids are `idList`, written with their ids, for the rewrite op. An attr
   * the XML leaves out is its default, as `write` leaves out attrs at their default.
   */
  rewrite(source: string, doc: PMNode, idList: IdList): Rewrite[] {
    return childElements(
      parseXml(source),
      "outside a node; rewrite holds nodes written with their ids",
    ).map((element) => {
      if (element.name === "keep") {
        throw new Refusal("<keep> goes inside a node being rewritten, in place of a child")
      }
      const id = getAttr(element, ID_ATTRIBUTE)
      if (id === undefined) {
        throw new Refusal(
          `rewrite holds nodes written with their ids, but <${element.name}> has none`,
        )
      }
      return this.rewriteFrom(element, id, doc, idList)
    })
  }

  /** A find copied from the XML as its plain text; literal if it isn't XML or holds unknown tags. */
  find(source: string): string {
    let children: XmlChild[]
    try {
      children = parseXml(source)
    } catch (error) {
      if (error instanceof Refusal) return source
      throw error
    }
    if (this.hasUnknownTag(children)) return source
    return readInlinePlainText(this.inlineCtx, children)
  }

  /** A mark from its schema name and XML attributes. */
  mark(name: string, attributes: Iterable<{ name: string; value: string }> = []): Mark {
    const type = this.markType(name)
    if (!type) throw new Refusal(`<${name}> is not a mark`)
    return type.create(readCompleteAttrs(attributes, type, this.contracts))
  }

  markType(name: string): MarkType | undefined {
    return own(this.schema.marks, name)
  }

  /** A type a block can have: not inline, and not the doc. */
  blockType(name: string): NodeType | undefined {
    const type = own(this.schema.nodes, name)
    return type && !type.isInline && type !== this.schema.topNodeType ? type : undefined
  }

  attributes(
    attributes: Iterable<{ name: string; value: string }>,
    type: NodeType | MarkType,
    base?: Attrs,
  ): Attrs {
    return readAttributes(attributes, type, this.contracts, base)
  }

  private hasUnknownTag(children: readonly XmlChild[]): boolean {
    for (const child of children) {
      if (child.kind !== "element") continue
      const name = child.name
      const node = own(this.schema.nodes, name)
      if ((!node || node.isText) && !own(this.schema.marks, name)) return true
      if (this.hasUnknownTag(child.children)) return true
    }
    return false
  }

  private rewriteFrom(element: XmlElementNode, id: string, doc: PMNode, idList: IdList): Rewrite {
    const type = this.elementBlockType(element)
    const current = locateBlock(doc, idList, id).node
    if (current.type !== type) {
      throw new Refusal(
        `${id} is a <${current.type.name}>, not a <${type.name}>; change a type with set`,
      )
    }
    const written = element.attributes.filter(({ name }) => name !== ID_ATTRIBUTE)
    const attrs = readRewriteAttrs(written, type, this.contracts, current.attrs)
    const where = `inside ${id} but outside a block; wrap it in a block`
    const content = this.contentOf(element, type, current.content, where, (child) => {
      if (child.name === "keep") return keepFrom(child)
      const childId = getAttr(child, ID_ATTRIBUTE)
      return childId !== undefined
        ? this.rewriteFrom(child, childId, doc, idList)
        : ({ kind: "new", node: this.blockFrom(child) } as const)
    })
    return { ...content, id, attrs }
  }

  private elementBlockType(element: XmlElementNode): NodeType {
    const type = this.blockType(element.name)
    if (!type) throw new Refusal(`<${element.name}> is not a block`)
    return type
  }

  private contentOf<Child>(
    element: XmlElementNode,
    type: NodeType,
    existing: Fragment,
    where: string,
    child: (element: XmlElementNode) => Child,
  ):
    | { kind: "leaf" }
    | { kind: "text"; inline: PMNode[] }
    | { kind: "container"; children: Child[] } {
    switch (kindOf(type)) {
      case "leaf":
        refuseLeafContent(element)
        return { kind: "leaf" }
      case "text":
        return {
          kind: "text",
          inline: readInline(this.inlineCtx, element.children, {
            trim: type.whitespace !== "pre",
            existing,
            holders: [type],
          }),
        }
      case "container":
        return { kind: "container", children: childElements(element.children, where).map(child) }
    }
  }

  private newBlockAttrsOf(element: XmlElementNode, type: NodeType): Attrs {
    return readCompleteAttrs(element.attributes, type, this.contracts, this.newBlockAttrs(type))
  }

  private blockFrom(element: XmlElementNode): PMNode {
    refuseNewId(element)
    const type = this.elementBlockType(element)
    const attrs = this.newBlockAttrsOf(element, type)
    const content = this.contentOf(element, type, Fragment.empty, OUTSIDE_A_BLOCK, (child) =>
      this.blockFrom(child),
    )
    const nodes =
      content.kind === "leaf" ? [] : content.kind === "text" ? content.inline : content.children
    return createNode(type, attrs, nodes)
  }
}

function getAttr(element: XmlElementNode, name: string): string | undefined {
  return element.attributes.find((attr) => attr.name === name)?.value
}

function refuseNewId(element: XmlElementNode): void {
  if (getAttr(element, ID_ATTRIBUTE) !== undefined) {
    throw new Refusal(`new blocks are written without ids, but <${element.name}> has one`)
  }
}

function keepFrom(element: XmlElementNode): Keep {
  const kept = getAttr(element, ID_ATTRIBUTE)
  if (!kept) throw new Refusal("<keep> takes the id of the node it keeps")
  for (const { name } of element.attributes) {
    if (name !== ID_ATTRIBUTE) throw new Refusal(`<keep> has no attribute "${name}"`)
  }
  if (element.children.length > 0) {
    throw new Refusal(`<keep> holds no content; write it as <keep id="${kept}"/>`)
  }
  return { kind: "keep", id: kept }
}
