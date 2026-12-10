import type { IdList } from "articulated"
import { isEqual, uniqBy } from "lodash-es"
import {
  type Attrs,
  Fragment,
  type Mark,
  type MarkType,
  type NodeType,
  type Node as PMNode,
  Slice,
} from "prosemirror-model"
import { ReplaceStep, Transform } from "prosemirror-transform"

import { refuseUnknownAttrs } from "./attrs"
import { locateBlock, type Located } from "./ids"
import { kindOf } from "./kind"
import { Refusal } from "./refusal"
import { inlineText, plainText } from "./text"
import { diffInline } from "./word-diff"

/**
 * A node to rewrite in place, by its id, keeping its type. An attr left out of `attrs` keeps
 * its value.
 */
export type Rewrite =
  | { kind: "text"; id: string; attrs: Attrs; inline: readonly PMNode[] }
  | {
      kind: "container"
      id: string
      attrs: Attrs
      /** New blocks, and its current children, rewritten or kept, in their order. */
      children: readonly (Rewrite | Keep | NewBlock)[]
    }
  | { kind: "leaf"; id: string; attrs: Attrs }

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
  | { op: "replace"; in: string; find: string; nth?: number; content: readonly PMNode[] }
  | { op: "replace"; in: string; find?: undefined; nth?: undefined; content: readonly PMNode[] }
  /** Adds `mark` to the found text, or removes the marks of a type from it. */
  | { op: "mark"; in: string; find: string; nth?: number; action: "add"; mark: Mark }
  | { op: "mark"; in: string; find: string; nth?: number; action: "remove"; mark: MarkType }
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
    if (!holdsText(block)) {
      throw new Refusal(
        `${within} is a <${block.node.type.name}>, not a text block; replace without find rewrites one text block`,
      )
    }
    this.replaceInline(block, 0, block.node.content.size, content, marks)
  }

  private markOp(op: Extract<Op, { op: "mark" }>) {
    const { block, start, end } = this.find(op.in, op.find, op.nth)
    const from = block.pos + 1 + start
    const to = block.pos + 1 + end
    const type = op.action === "add" ? op.mark.type : op.mark
    if (!block.node.type.allowsMarkType(type)) {
      throw new Refusal(`<${block.node.type.name}> can't hold <${type.name}>`)
    }
    const before = this.tr.steps.length
    this.change(`${op.action} <${type.name}>`, () =>
      op.action === "add" ? this.tr.addMark(from, to, op.mark) : this.tr.removeMark(from, to, type),
    )
    if (this.tr.steps.length === before) {
      throw new Refusal(
        `"${op.find}" ${op.action === "add" ? "already has" : "has no"} <${type.name}>`,
      )
    }
  }

  private setOp({ blocks }: Extract<Op, { op: "set" }>) {
    const each = this.locateEach(
      blocks.map(({ id }) => id),
      "set twice in the same set",
    )
    blocks.forEach(({ id, type, attrs }, index) => {
      if (type === undefined && Object.keys(attrs).length === 0) {
        throw new Refusal("set takes a type, attributes, or both")
      }
      const located = each[index]
      if (type === undefined || type === located.node.type) {
        this.setChangedAttrs(located, attrs)
      } else {
        this.setType(located, type, { ...keptAttrs(located.node, type), ...attrs }, id)
      }
    })
  }

  private insertOp({ at, id, content }: Extract<Op, { op: "insert" }>) {
    if (content.length === 0) throw new Refusal("insert holds no blocks")
    const fragment = Fragment.from(content)
    const pos = this.placement(at, id, fragment)
    this.replace(pos, pos, fragment, "insert those blocks there")
  }

  private deleteOp({ ids }: Extract<Op, { op: "delete" }>) {
    const located = uniqBy(
      ids.map((id) => this.locate(id)),
      "pos",
    )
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
    const slice = new Slice(Fragment.from([parent.copy(), into]), 1, 1)
    this.step(pos, pos, slice, `split the <${parent.type.name}> before ${before}`)
  }

  private joinOp({ first: firstId, second: secondId, separator }: Extract<Op, { op: "join" }>) {
    const first = this.locate(firstId)
    const second = this.locate(secondId)
    if (!holdsText(first) || !holdsText(second)) {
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
    const each = this.locateEach(
      nodes.map(({ id }) => id),
      "written twice in the same rewrite",
    )
    const targets = nodes.map((rewrite, index) => ({ rewrite, located: each[index] }))
    for (const a of targets) {
      if (targets.some((b) => contains(b.located, a.located))) {
        throw new Refusal(`${a.rewrite.id} is inside another node in the same rewrite`)
      }
    }
    for (const { rewrite, located } of targets) this.rewriteNode(rewrite, located)
  }

  private rewriteNode(rewrite: Rewrite, located: Located): void {
    const { node } = located
    if (rewrite.kind !== kindOf(node.type)) {
      throw new Refusal(`${rewrite.id} is a ${kindOf(node.type)} node, not a ${rewrite.kind} node`)
    }
    this.setChangedAttrs(located, rewrite.attrs)
    if (rewrite.kind === "text") {
      this.replaceInline(located, 0, node.content.size, rewrite.inline, "as-written")
    } else if (rewrite.kind === "container") {
      this.rewriteChildren(rewrite.id, rewrite.children, located)
    }
  }

  /**
   * Each run of new blocks takes the place of the children left out between the same two kept
   * children, in one step, so a container that holds a set number of children can swap one.
   */
  private rewriteChildren(
    id: string,
    written: readonly (Rewrite | Keep | NewBlock)[],
    { node, pos }: Located,
  ): void {
    const childAt = new Map<number, Located>()
    node.forEach((child, offset) =>
      childAt.set(pos + 1 + offset, { node: child, pos: pos + 1 + offset }),
    )
    let cursor = pos + 1
    const kept = new Set<number>()
    let pending: PMNode[] = []

    const fillTo = (end: number) => {
      if (pending.length > 0 || end > cursor) {
        this.replace(cursor, end, Fragment.from(pending), `rewrite the children of ${id}`)
      }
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
      if (kept.has(existing.pos)) throw new Refusal(`${child.id} is written twice in ${id}`)
      if (existing.pos < cursor) {
        throw new Refusal(`${child.id} is out of order; rewrite can't move nodes`)
      }
      fillTo(existing.pos)
      if (child.kind !== "keep") this.rewriteNode(child, existing)
      cursor = existing.pos + existing.node.nodeSize
      kept.add(existing.pos)
    }
    fillTo(pos + node.nodeSize - 1)
  }

  /** Changes only the whole words that differ, so unchanged words keep their ids. */
  private replaceInline(
    block: Located,
    start: number,
    end: number,
    inline: readonly PMNode[],
    marks: "inherit" | "as-written",
  ): void {
    const diff = diffInline(block.node.content.cut(start, end), Fragment.from(inline), {
      compareMarks: marks === "as-written",
    })
    if (!diff) return

    const from = block.pos + 1 + start + diff.from
    const to = block.pos + 1 + start + diff.to
    let middle = diff.middle
    if (marks === "inherit") {
      const inherited = this.inheritedMarks(block, from, to)
      middle = middle.map((unit) => unit.mark(inherited))
    }
    this.replace(from, to, Fragment.from(middle), `replace text in <${block.node.type.name}>`)
  }

  private inheritedMarks(block: Located, from: number, to: number): readonly Mark[] {
    if (from === to) {
      return from > block.pos + 1 ? (this.doc.resolve(from).nodeBefore?.marks ?? []) : []
    }
    let common: readonly Mark[] | null = null
    this.doc.nodesBetween(from, to, (node) => {
      if (!node.isInline) return true
      const marks = node.marks
      common = common === null ? marks : common.filter((mark) => mark.isInSet(marks))
      return false
    })
    return common ?? []
  }

  /** Finds text in the plain text of the block `within`, or of the text blocks inside it. */
  private find(within: string, text: string, nth?: number): Hit {
    if (text === "") throw new Refusal("find is empty")
    const scope = this.locate(within)
    const hits = this.findAll(scope, text)
    if (hits.length === 0) {
      const shown = holdsText(scope) ? `; its text is "${plainText(scope.node.content)}"` : ""
      throw new Refusal(`"${text}" is not in ${within}${shown}`)
    }
    if (nth !== undefined) {
      const hit = hits[nth - 1]
      if (!hit) {
        throw new Refusal(`"${text}" appears ${hits.length} times, so there is no match ${nth}`)
      }
      return hit
    }
    if (hits.length > 1) {
      throw new Refusal(`"${text}" appears ${hits.length} times; add nth or a longer find`)
    }
    return hits[0]
  }

  private findAll(scope: Located, text: string): Hit[] {
    const blocks: Located[] = []
    if (holdsText(scope)) blocks.push(scope)
    else {
      scope.node.descendants((node, offset) => {
        const block = { node, pos: scope.pos + 1 + offset }
        if (holdsText(block)) blocks.push(block)
        return !holdsText(block)
      })
    }

    const hits: Hit[] = []
    for (const block of blocks) {
      const { text: plain, offsets } = inlineText(block.node.content)
      for (let i = plain.indexOf(text); i >= 0; i = plain.indexOf(text, i + 1)) {
        hits.push({ block, start: offsets[i], end: offsets[i + text.length] })
      }
    }
    return hits
  }

  private locate(id: string): Located {
    return locateBlock(this.doc, this.idList, id)
  }

  /** Each id's block, refusing one block named twice, however its ids are spelled. */
  private locateEach(ids: readonly string[], twice: string): Located[] {
    const located = ids.map((id) => this.locate(id))
    located.forEach((block, index) => {
      if (located.findIndex(({ pos }) => pos === block.pos) !== index) {
        throw new Refusal(`${ids[index]} is ${twice}`)
      }
    })
    return located
  }

  private placement(at: Extract<Op, { op: "insert" }>["at"], id: string, nodes: Fragment): number {
    const { node, pos } = this.locate(id)
    if (at === "before") return pos
    if (at === "after") return pos + node.nodeSize
    if (kindOf(node.type) !== "container") {
      throw new Refusal(`${id} holds no blocks; use before or after`)
    }
    if (at === "end") return pos + node.nodeSize - 1
    // The first place the blocks fit, so a container's required first child stays first.
    let offset = 0
    for (let index = 0; index < node.childCount; index++) {
      if (node.canReplace(index, index, nodes)) return pos + 1 + offset
      offset += node.child(index).nodeSize
    }
    return pos + 1 + offset
  }

  /** One AttrStep per changed attr, so a concurrent edit to another attr still applies. */
  private setChangedAttrs({ node, pos }: Located, attrs: Attrs): void {
    refuseUnknownAttrs(node.type, Object.keys(attrs))
    for (const [name, value] of Object.entries(attrs)) {
      if (!isEqual(node.attrs[name], value)) {
        this.change(`set ${name} on <${node.type.name}>`, () =>
          this.tr.setNodeAttribute(this.tr.mapping.map(pos, 1), name, value),
        )
      }
    }
  }

  /** Checked first in the doc as earlier steps left it, as `setNodeMarkup` throws past them. */
  private setType({ pos }: Located, type: NodeType, attrs: Attrs, id: string): void {
    refuseUnknownAttrs(type, Object.keys(attrs))
    const mapped = this.tr.mapping.map(pos, 1)
    const $pos = this.tr.doc.resolve(mapped)
    const node = this.tr.doc.nodeAt(mapped)!
    if (!$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)) {
      throw new Refusal(`${id} can't become a <${type.name}> inside a <${$pos.parent.type.name}>`)
    }
    if (!type.validContent(node.content)) {
      throw new Refusal(`${id} can't become a <${type.name}>, which can't hold its content`)
    }
    this.change(`make ${id} a <${type.name}>`, () => this.tr.setNodeMarkup(mapped, type, attrs))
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

  /** ProseMirror throws a RangeError for a change it can't make. */
  private change(what: string, make: () => unknown): void {
    try {
      make()
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw new Refusal(`can't ${what}: ${error.message}`)
    }
  }
}

function holdsText({ node }: Located): boolean {
  return kindOf(node.type) === "text"
}

function contains(outer: Located, inner: Located): boolean {
  return inner.pos > outer.pos && inner.pos < outer.pos + outer.node.nodeSize
}

function keptAttrs(node: PMNode, type: NodeType): Record<string, unknown> {
  const specs = type.spec.attrs ?? {}
  return Object.fromEntries(Object.entries(node.attrs).filter(([name]) => name in specs))
}
