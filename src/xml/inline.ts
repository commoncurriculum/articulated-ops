import {
  type Attrs,
  Fragment,
  Mark,
  type MarkType,
  type Node as PMNode,
  type NodeType,
  type Schema,
} from "prosemirror-model"

import { completeAttrs, own } from "../attrs"
import { Refusal } from "../refusal"
import { OBJECT_CHARACTER, plainText } from "../text"
import { edgeSpace } from "./escape"
import type { XmlAttribute, XmlChild, XmlElementNode } from "./parser"

export interface InlineContext {
  readonly schema: Schema
  readAttrs(attributes: readonly XmlAttribute[], type: NodeType | MarkType): Attrs
}

export interface InlineOptions {
  trim: boolean
  existing: Fragment
  holders: readonly NodeType[]
}

interface InlineRun {
  readonly raw: boolean
  readonly node: PMNode
}

/** Decodes XML children into ProseMirror inline nodes, trimming raw pretty-print edges when asked. */
export function readInline(
  ctx: InlineContext,
  children: readonly XmlChild[],
  { trim, existing, holders }: InlineOptions,
): PMNode[] {
  const runs = readInlineRuns(ctx, children, [])
  const nodes = mergeInlineRuns(trim ? trimRawEdge(trimRawEdge(runs, false), true) : runs)
  const text = existing.textBetween(0, existing.size, "\n")
  const placeholder = nodes.some((node) => node.textContent.includes(OBJECT_CHARACTER))
  if (placeholder && !text.includes(OBJECT_CHARACTER)) {
    throw new Refusal(
      `${OBJECT_CHARACTER} stands for an inline node only in a find; write the node as its element`,
    )
  }
  refuseEscapedTags(ctx.schema, nodes, text, holders)
  return nodes
}

export function readInlinePlainText(ctx: InlineContext, children: readonly XmlChild[]): string {
  return plainText(Fragment.from(mergeInlineRuns(readInlineRuns(ctx, children, []))))
}

function readInlineRuns(
  ctx: InlineContext,
  children: readonly XmlChild[],
  marks: readonly Mark[],
): InlineRun[] {
  const runs: InlineRun[] = []
  for (const child of children) {
    if (child.kind === "text") {
      for (const chunk of child.chunks) {
        if (chunk.text !== "") {
          runs.push({ raw: !chunk.escaped, node: ctx.schema.text(chunk.text, marks) })
        }
      }
      continue
    }
    const markType = own(ctx.schema.marks, child.name)
    if (markType) {
      const mark = markType.create(
        completeAttrs(markType, ctx.readAttrs(child.attributes, markType)),
      )
      const clash = marks.find((outer) => !outer.eq(mark) && excludesEither(outer, mark))
      if (clash) throw new Refusal(`<${child.name}> can't go inside <${clash.type.name}>`)
      const inner = readInlineRuns(ctx, child.children, mark.addToSet(marks))
      if (inner.length === 0) {
        throw new Refusal(`<${child.name}> wraps content; put text or inline nodes inside it`)
      }
      runs.push(...inner)
      continue
    }
    const nodeType = own(ctx.schema.nodes, child.name)
    if (!nodeType?.isInline || nodeType.isText) {
      throw new Refusal(`<${child.name}> is not a mark or an inline node`)
    }
    if (nodeType.isLeaf) refuseLeafContent(child)
    const content = nodeType.isLeaf ? [] : mergeInlineRuns(readInlineRuns(ctx, child.children, []))
    const attrs = ctx.readAttrs(child.attributes, nodeType)
    runs.push({ raw: false, node: createNode(nodeType, attrs, content, marks) })
  }
  return runs
}

function mergeInlineRuns(runs: readonly InlineRun[]): PMNode[] {
  const out: PMNode[] = []
  for (const { node } of runs) {
    const prev = out.at(-1)
    if (prev?.isText && node.isText && Mark.sameSet(prev.marks, node.marks)) {
      out[out.length - 1] = prev.type.schema.text(prev.text! + node.text!, prev.marks)
    } else {
      out.push(node)
    }
  }
  return out
}

export function createNode(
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

/** The child elements of `children`, refusing text between them; `where` says where it would be. */
export function childElements(children: readonly XmlChild[], where: string): XmlElementNode[] {
  const elements: XmlElementNode[] = []
  for (const child of children) {
    if (child.kind === "text") {
      const text = child.chunks
        .map((chunk) => chunk.text)
        .join("")
        .trim()
      if (text !== "") throw new Refusal(`text "${text}" is ${where}`)
    } else {
      elements.push(child)
    }
  }
  return elements
}

/** A leaf node is written self-closing: content inside it would be dropped. */
export function refuseLeafContent(element: XmlElementNode): void {
  const name = element.name
  const rule = `holds no content; write it as <${name} .../>`
  if (childElements(element.children, `inside <${name}>, which ${rule}`).length > 0) {
    throw new Refusal(`<${name}> ${rule}`)
  }
}

function trimRawEdge(runs: readonly InlineRun[], atEnd: boolean): InlineRun[] {
  const out = runs.slice()
  while (out.length > 0) {
    const index = atEnd ? out.length - 1 : 0
    const run = out[index]!
    if (!run.raw || !run.node.isText) break
    const text = run.node.text!
    const edge = edgeSpace(text, atEnd)
    if (!edge.includes("\n")) break
    const trimmed = atEnd ? text.slice(0, text.length - edge.length) : text.slice(edge.length)
    if (trimmed !== "") {
      out[index] = { raw: true, node: run.node.type.schema.text(trimmed, run.node.marks) }
      break
    }
    out.splice(index, 1)
  }
  return out
}

/**
 * Text read as `<bold>`, a tag the holders could hold, was escaped by mistake, unless the text
 * already there holds it too.
 */
function refuseEscapedTags(
  schema: Schema,
  nodes: PMNode[],
  existing: string,
  holders: readonly NodeType[],
): void {
  const held = (name: string) => {
    const mark = own(schema.marks, name)
    const node = own(schema.nodes, name)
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

function excludesEither(a: Mark, b: Mark): boolean {
  return a.type.excludes(b.type) || b.type.excludes(a.type)
}
