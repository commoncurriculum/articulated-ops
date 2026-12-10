import type { IdList } from "articulated"
import { isEqual } from "lodash-es"
import {
  type Attrs,
  Fragment,
  type Mark,
  type MarkType,
  type Node as PMNode,
  type NodeType,
  Slice,
} from "prosemirror-model"
import { ReplaceStep, Transform } from "prosemirror-transform"

import { parseElementId } from "./ids"
import { Refusal } from "./refusal"
import { OBJECT_CHARACTER } from "./text"
import { changedWords, sameText, sameTextAndMarks, size, units } from "./word-diff"

/**
 * A text to look for. Given several, the first one found is used: a caller that can't tell
 * which of two readings was meant passes both, the likelier first.
 */
export type Find = string | readonly string[]

/**
 * A node to rewrite in place, by its id. An attr left out of `attrs` keeps its value;
 * `XmlReader.rewrite` gives every attr, since the XML leaves out attrs at their default.
 */
export type Rewrite =
  | { kind: "text"; id: string; type: NodeType; attrs: Attrs; inline: readonly PMNode[] }
  | {
      kind: "container"
      id: string
      type: NodeType
      attrs: Attrs
      /** New blocks, and its current children, rewritten or kept, in their order. */
      children: readonly (Rewrite | Keep | NewBlock)[]
    }
  | { kind: "leaf"; id: string; type: NodeType; attrs: Attrs }

/** A child of a container being rewritten, left as it is. */
export type Keep = { kind: "keep"; id: string }

/** A block put into a container being rewritten. */
export type NewBlock = { kind: "new"; node: PMNode }

export type Op =
  /**
   * The found text, or without `find` the text block's whole text, becomes `content`. Plain
   * text takes the marks of the text it replaces; content with marks or inline nodes is used as
   * written.
   */
  | { op: "replace"; in: string; find?: Find; nth?: number; content: readonly PMNode[] }
  /** Adds `mark` to the found text, or removes marks of its type. */
  | { op: "mark"; in: string; find: Find; nth?: number; action: "add" | "remove"; mark: Mark }
  /** Sets each block's attrs, and with `type` retypes it, keeping the attrs the new type has. */
  | { op: "set"; blocks: readonly { id: string; type?: NodeType; attrs: Attrs }[] }
  | {
      op: "insert"
      at: "before" | "after" | "start" | "end"
      id: string
      content: readonly PMNode[]
    }
  | { op: "delete"; ids: readonly string[] }
  /** Ends the block holding `before` there, and starts `into` with the blocks from `before` on. */
  | { op: "split"; before: string; into: PMNode }
  | { op: "join"; first: string; second: string; separator?: string }
  /** Each node keeps its id; only the text and attrs that differ change. Nodes can't move. */
  | { op: "rewrite"; nodes: readonly Rewrite[] }

/** One op on `doc`, whose ids are `idList`, as the steps that make it; throws a Refusal. */
export function edit(doc: PMNode, idList: IdList, op: Op): Transform {
  const editing = new Editing(doc, idList)
  editing.run(op)
  return editing.tr
}

export interface Located {
  node: PMNode
  pos: number
}

/** The block `id` names, or a Refusal saying why it names none. */
export function locateBlock(doc: PMNode, idList: IdList, id: string): Located {
  const elementId = parseElementId(id)
  if (!idList.has(elementId)) {
    throw new Refusal(
      `${id} is not in the document; it may have been deleted, so read the document again`,
    )
  }
  const pos = idList.indexOf(elementId)
  const node = doc.nodeAt(pos)
  if (!node || node.isInline) {
    throw new Refusal(`${id} is not a block id; copy ids from the id attributes in the document`)
  }
  return { node, pos }
}

interface Hit {
  block: Located
  start: number
  end: number
}

/**
 * Every position an op works out is in the starting doc, and is mapped through the steps
 * already taken only when its own step is made, so an op's steps can come in any order.
 */
class Editing {
  readonly tr: Transform

  constructor(
    private readonly doc: PMNode,
    private readonly idList: IdList,
  ) {
    this.tr = new Transform(doc)
  }

  run(op: Op): void {
    switch (op.op) {
      case "replace":
        return this.replaceOp(op)
      case "mark":
        return this.markOp(op)
      case "set":
        return this.setOp(op)
      case "insert":
        return this.insertOp(op)
      case "delete":
        return this.deleteOp(op)
      case "split":
        return this.splitOp(op)
      case "join":
        return this.joinOp(op)
      case "rewrite":
        return this.rewriteOp(op)
    }
  }

  private replaceOp({ in: within, find, nth, content }: Extract<Op, { op: "replace" }>) {
    const marks = content.every((node) => node.isText && node.marks.length === 0)
      ? "inherit"
      : "as-written"
    if (find !== undefined) {
      const { block, start, end } = this.find(within, find, nth)
      return this.replaceInline(block, start, end, content, marks)
    }

    const block = this.locate(within)
    if (!block.node.isTextblock) {
      throw new Refusal(
        `${within} is a <${block.node.type.name}>, not a text block; replace without find rewrites one text block`,
      )
    }
    this.replaceInline(block, 0, block.node.content.size, content, marks)
  }

  private markOp({ in: within, find, nth, action, mark }: Extract<Op, { op: "mark" }>) {
    const { block, start, end } = this.find(within, find, nth)
    this.setMark(
      block.pos + 1 + start,
      block.pos + 1 + end,
      mark.type,
      action === "add" ? mark : null,
    )
  }

  private setOp({ blocks }: Extract<Op, { op: "set" }>) {
    for (const { id, type, attrs } of blocks) {
      if (type === undefined && Object.keys(attrs).length === 0) {
        throw new Refusal("set takes a type, attributes, or both")
      }
      const located = this.locate(id)
      if (type === undefined || type === located.node.type) {
        for (const [name, value] of Object.entries(attrs)) this.setAttribute(located, name, value)
      } else {
        this.setType(located, type, { ...keptAttrs(located.node, type), ...attrs }, id)
      }
    }
  }

  private insertOp({ at, id, content }: Extract<Op, { op: "insert" }>) {
    if (content.length === 0) throw new Refusal("insert holds no blocks")
    const fragment = Fragment.from(content)
    const pos = this.placement(at, id, fragment)
    this.replace(pos, pos, fragment, "insert those blocks there")
  }

  private deleteOp({ ids }: Extract<Op, { op: "delete" }>) {
    const located = ids.map((id) => this.locate(id))
    const outermost = located.filter(
      (inner) => !located.some((outer) => outer !== inner && contains(outer, inner)),
    )
    for (const { node, pos } of outermost) {
      this.replace(pos, pos + node.nodeSize, Fragment.empty, `delete <${node.type.name}>`)
    }
  }

  private splitOp({ before, into }: Extract<Op, { op: "split" }>) {
    const { pos } = this.locate(before)
    const $pos = this.doc.resolve(pos)
    const parent = $pos.parent
    if (
      $pos.depth === 0 ||
      !$pos.node(-1).canReplaceWith($pos.index(-1), $pos.index(-1) + 1, into.type)
    ) {
      throw new Refusal(
        `${before} is inside a <${parent.type.name}>, which can't be split into a <${into.type.name}>`,
      )
    }
    const slice = new Slice(Fragment.from([parent.type.create(parent.attrs), into]), 1, 1)
    this.step(pos, pos, slice, `split the <${parent.type.name}> before ${before}`)
  }

  private joinOp({ first: firstId, second: secondId, separator }: Extract<Op, { op: "join" }>) {
    const first = this.locate(firstId)
    const second = this.locate(secondId)
    if (!first.node.isTextblock || !second.node.isTextblock) {
      throw new Refusal("join takes two text blocks")
    }
    if (second.pos !== first.pos + first.node.nodeSize) {
      throw new Refusal(`${secondId} does not come right after ${firstId}`)
    }
    const between = separator ? Fragment.from(this.doc.type.schema.text(separator)) : Fragment.empty
    this.replace(second.pos - 1, second.pos + 1, between, "join those blocks")
  }

  private rewriteOp({ nodes }: Extract<Op, { op: "rewrite" }>) {
    if (nodes.length === 0) throw new Refusal("rewrite holds no nodes")
    const targets = nodes.map((rewrite) => ({ rewrite, located: this.locate(rewrite.id) }))
    for (const a of targets) {
      if (targets.some((b) => b !== a && contains(b.located, a.located))) {
        throw new Refusal(`${a.rewrite.id} is inside another node in the same rewrite`)
      }
    }
    for (const { rewrite, located } of targets) this.rewriteNode(rewrite, located)
  }

  private rewriteNode(rewrite: Rewrite, located: Located): void {
    const { node } = located
    if (rewrite.type !== node.type) {
      throw new Refusal(
        `${rewrite.id} is a <${node.type.name}>, not a <${rewrite.type.name}>; change a type with set`,
      )
    }
    if (rewrite.kind !== kindOf(node)) {
      throw new Refusal(`${rewrite.id} is a ${kindOf(node)} node, not a ${rewrite.kind} node`)
    }
    for (const [name, value] of Object.entries(rewrite.attrs)) {
      if (!isEqual(node.attrs[name], value)) this.setAttribute(located, name, value)
    }
    if (rewrite.kind === "text") {
      this.replaceInline(located, 0, node.content.size, rewrite.inline, "as-written")
    } else if (rewrite.kind === "container") {
      this.rewriteChildren(rewrite.id, rewrite.children, located)
    }
  }

  /**
   * New children go in, and children written with their ids are rewritten in place (or kept),
   * before children left out are deleted, so each step leaves a valid doc.
   */
  private rewriteChildren(
    id: string,
    written: readonly (Rewrite | Keep | NewBlock)[],
    { node, pos }: Located,
  ): void {
    const children: Located[] = []
    node.forEach((child, offset) => children.push({ node: child, pos: pos + 1 + offset }))
    const childAt = new Map(children.map((child) => [child.pos, child]))
    const kept = new Set<Located>()
    let cursor = pos + 1
    let pending: PMNode[] = []

    const flush = () => {
      if (pending.length === 0) return
      this.replace(cursor, cursor, Fragment.from(pending), `insert those blocks into ${id}`)
      pending = []
    }

    for (const child of written) {
      if (child.kind === "new") {
        pending.push(child.node)
        continue
      }
      const existing = childAt.get(this.locate(child.id).pos)
      if (!existing) {
        throw new Refusal(`${child.id} is not a child of ${id}; rewrite can't move nodes`)
      }
      if (existing.pos < cursor) {
        throw new Refusal(`${child.id} is out of order; rewrite can't move nodes`)
      }
      flush()
      kept.add(existing)
      if (child.kind !== "keep") this.rewriteNode(child, existing)
      cursor = existing.pos + existing.node.nodeSize
    }
    flush()

    for (const child of children.filter((c) => !kept.has(c))) {
      this.replace(
        child.pos,
        child.pos + child.node.nodeSize,
        Fragment.empty,
        `delete <${child.node.type.name}>`,
      )
    }
  }

  /**
   * Replaces the text from `start` to `end` of `block` with `inline`, changing only the whole
   * words that differ, so unchanged words keep their ids. With `marks: "inherit"`, text is
   * compared without marks, and the new words take the marks every character they replace had,
   * or with nothing replaced the marks of the character before.
   */
  private replaceInline(
    block: Located,
    start: number,
    end: number,
    inline: readonly PMNode[],
    marks: "inherit" | "as-written",
  ): void {
    const old = units(block.node.content.cut(start, end))
    const next = units(Fragment.from(inline))
    const same = marks === "inherit" ? sameText : sameTextAndMarks
    const { prefix, suffix } = changedWords(old, next, same)
    if (prefix === old.length && prefix === next.length) return

    const from = block.pos + 1 + start + size(old.slice(0, prefix))
    const to = block.pos + 1 + end - size(old.slice(old.length - suffix))
    let middle = next.slice(prefix, next.length - suffix)
    if (marks === "inherit") {
      const inherited = this.inheritedMarks(block, from, to)
      middle = middle.map((unit) => unit.mark(inherited))
    }
    this.replace(from, to, Fragment.from(middle), `replace text in <${block.node.type.name}>`)
  }

  private inheritedMarks(block: Located, from: number, to: number): readonly Mark[] {
    if (from === to) {
      return from > block.pos + 1 ? (this.doc.nodeAt(from - 1)?.marks ?? []) : []
    }
    let common: readonly Mark[] | null = null
    this.doc.nodesBetween(from, to, (node) => {
      if (!node.isInline) return true
      const marks = node.isText ? node.marks : []
      common = common === null ? marks : common.filter((mark) => mark.isInSet(marks))
      return false
    })
    return common ?? []
  }

  /** Finds text in the plain text of the block `within`, or of the text blocks inside it. */
  private find(within: string, find: Find, nth?: number): Hit {
    const texts = [...new Set(typeof find === "string" ? [find] : find)].filter((t) => t !== "")
    if (texts.length === 0) throw new Refusal("find is empty")
    const scope = this.locate(within)
    let searched = texts[0]
    let hits: Hit[] = []
    for (const text of texts) {
      searched = text
      hits = this.findAll(scope, text)
      if (hits.length > 0) break
    }

    if (hits.length === 0) {
      const shown = scope.node.isTextblock ? `; its text is "${plainText(scope.node)}"` : ""
      throw new Refusal(`"${searched}" is not in ${within}${shown}`)
    }
    if (nth !== undefined) {
      const hit = hits[nth - 1]
      if (!hit) {
        throw new Refusal(`"${searched}" appears ${hits.length} times, so there is no match ${nth}`)
      }
      return hit
    }
    if (hits.length > 1) {
      throw new Refusal(`"${searched}" appears ${hits.length} times; add nth or a longer find`)
    }
    return hits[0]
  }

  private findAll(scope: Located, text: string): Hit[] {
    const blocks: Located[] = []
    if (scope.node.isTextblock) blocks.push(scope)
    else {
      scope.node.descendants((node, offset) => {
        if (node.isTextblock) blocks.push({ node, pos: scope.pos + 1 + offset })
        return !node.isTextblock
      })
    }

    const hits: Hit[] = []
    for (const block of blocks) {
      const plain = plainText(block.node)
      for (let i = plain.indexOf(text); i >= 0; i = plain.indexOf(text, i + 1)) {
        hits.push({ block, start: i, end: i + text.length })
      }
    }
    return hits
  }

  private locate(id: string): Located {
    return locateBlock(this.doc, this.idList, id)
  }

  private placement(at: Extract<Op, { op: "insert" }>["at"], id: string, nodes: Fragment): number {
    const { node, pos } = this.locate(id)
    if (at === "before") return pos
    if (at === "after") return pos + node.nodeSize
    if (node.isLeaf || node.isTextblock)
      throw new Refusal(`${id} holds no blocks; use before or after`)
    if (at === "end") return pos + node.nodeSize - 1
    // The first place the blocks fit, so a container's required first child stays first.
    let offset = 0
    for (let index = 0; index < node.childCount; index++) {
      if (node.canReplace(index, index, nodes)) return pos + 1 + offset
      offset += node.child(index).nodeSize
    }
    return pos + 1 + offset
  }

  /** One AttrStep per attr, so a concurrent edit to another attr of the node still applies. */
  private setAttribute({ pos }: Located, name: string, value: unknown): void {
    this.tr.setNodeAttribute(this.tr.mapping.map(pos, 1), name, value)
  }

  private setType({ pos }: Located, type: NodeType, attrs: Attrs, id: string): void {
    try {
      this.tr.setNodeMarkup(this.tr.mapping.map(pos, 1), type, attrs)
    } catch (error) {
      throw new Refusal(`${id} can't become a <${type.name}>: ${(error as Error).message}`)
    }
  }

  /** Adds `mark`, or with null removes marks of `type`. */
  private setMark(from: number, to: number, type: MarkType, mark: Mark | null): void {
    const mappedFrom = this.tr.mapping.map(from, 1)
    const mappedTo = this.tr.mapping.map(to, -1)
    if (mark) this.tr.addMark(mappedFrom, mappedTo, mark)
    else this.tr.removeMark(mappedFrom, mappedTo, type)
  }

  private replace(from: number, to: number, content: Fragment, what: string): void {
    this.step(from, to, new Slice(content, 0, 0), what)
  }

  /** An insert (`from` = `to`) lands before content earlier steps put at the same place. */
  private step(from: number, to: number, slice: Slice, what: string): void {
    const mappedFrom = this.tr.mapping.map(from, from === to ? -1 : 1)
    const mappedTo = from === to ? mappedFrom : this.tr.mapping.map(to, -1)
    const result = this.tr.maybeStep(new ReplaceStep(mappedFrom, mappedTo, slice))
    if (result.failed) throw new Refusal(`can't ${what}: ${result.failed}`)
  }
}

/** A text block's text, with each inline node as one object character, so indexes are offsets. */
function plainText(block: PMNode): string {
  let text = ""
  block.forEach((child) => {
    text += child.isText ? child.text! : OBJECT_CHARACTER
  })
  return text
}

function kindOf(node: PMNode): Rewrite["kind"] {
  if (node.isTextblock) return "text"
  return node.isLeaf ? "leaf" : "container"
}

function contains(outer: Located, inner: Located): boolean {
  return inner.pos > outer.pos && inner.pos < outer.pos + outer.node.nodeSize
}

function keptAttrs(node: PMNode, type: NodeType): Record<string, unknown> {
  const specs = type.spec.attrs ?? {}
  return Object.fromEntries(Object.entries(node.attrs).filter(([name]) => name in specs))
}
