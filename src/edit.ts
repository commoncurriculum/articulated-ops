import type { IdList } from "articulated"
import { isEqual, sortBy } from "lodash-es"
import {
  type Attrs,
  Fragment,
  type Mark,
  type MarkType,
  type NodeType,
  type Node as PMNode,
  type ResolvedPos,
  Slice,
} from "prosemirror-model"
import {
  AttrStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
  Transform,
} from "prosemirror-transform"

import { attrSpecs, completeAttrs, refuseInvalidAttrs, refuseUnknownAttrs } from "./attrs"
import { locateBlock, type Located } from "./ids"
import { kindOf } from "./kind"
import { Refusal } from "./refusal"
import { graphemeBoundaries, inlineText, plainText, textBlocksIn } from "./text"
import { diffInline } from "./word-diff"

/** A node to rewrite in place, by its id; an attr left out of `attrs` keeps its value. */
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
  /** The found text, or the whole block's, becomes `content`; content all plain text keeps the marks there. */
  | { op: "replace"; in: string; find: string; nth?: number; content: readonly PMNode[] }
  | { op: "replace"; in: string; find?: undefined; nth?: undefined; content: readonly PMNode[] }
  /** Adds `mark` to the found text, or removes the marks of a type from it. */
  | { op: "mark"; in: string; find: string; nth?: number; action: "add"; mark: Mark }
  | { op: "mark"; in: string; find: string; nth?: number; action: "remove"; type: MarkType }
  /** Sets attrs, and with `type` retypes the block, which replaces its opening and so its id. */
  | { op: "set"; blocks: readonly { id: string; type?: NodeType; attrs: Attrs }[] }
  | {
      op: "insert"
      at: "before" | "after" | "start" | "end"
      id: string
      content: readonly PMNode[]
    }
  | { op: "delete"; ids: readonly string[] }
  /** Ends the block holding `before` there, and moves the blocks from `before` on to the end of `into`. */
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

/** Positions are worked out in the starting doc and mapped through earlier steps when used. */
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
    const inherit = content.every((node) => node.isText && node.marks.length === 0)
    const { block, start, end } =
      find !== undefined ? this.find(within, find, nth) : this.whole(within)
    this.mustChange("the text already reads that", () =>
      this.replaceInline(block, start, end, content, inherit),
    )
  }

  private whole(within: string): Hit {
    const block = this.locate(within)
    if (!block.node.isTextblock) {
      throw new Refusal(
        `${within} is a <${block.node.type.name}>, not a text block; replace without find rewrites one text block`,
      )
    }
    return { block, start: 0, end: block.node.content.size }
  }

  private markOp(op: Extract<Op, { op: "mark" }>) {
    const { block, start, end } = this.find(op.in, op.find, op.nth)
    const from = block.pos + 1 + start
    const to = block.pos + 1 + end
    const type = op.action === "add" ? op.mark.type : op.type
    if (!block.node.type.allowsMarkType(type)) {
      throw new Refusal(`<${block.node.type.name}> can't hold <${type.name}>`)
    }
    if (op.action === "add") this.refuseExcludingMarks(block.node, start, end, op.mark)
    const unchanged = `"${op.find}" ${op.action === "add" ? "already has" : "has no"} <${type.name}>`
    this.mustChange(unchanged, () => {
      if (op.action === "add") this.tr.addMark(from, to, op.mark)
      else this.tr.removeMark(from, to, type)
    })
  }

  private setOp({ blocks }: Extract<Op, { op: "set" }>) {
    if (blocks.length === 0) throw new Refusal("set names no blocks")
    for (const { item, located } of this.locateEach(blocks, "set twice in the same set")) {
      const { id, type, attrs } = item
      if (type === undefined && Object.keys(attrs).length === 0) {
        throw new Refusal("set takes a type, attributes, or both")
      }
      this.mustChange(`${id} already has that type and those attributes`, () => {
        if (type === undefined || type === located.node.type) {
          this.setChangedAttrs(located, attrs)
        } else {
          this.setType(located.pos, type, { ...keptAttrs(located.node, type), ...attrs }, id)
        }
      })
    }
  }

  private insertOp({ at, id, content }: Extract<Op, { op: "insert" }>) {
    if (content.length === 0) throw new Refusal("insert holds no blocks")
    const fragment = Fragment.from(content)
    const pos = this.placement(at, id, fragment)
    this.replace(pos, pos, fragment, "insert those blocks there")
  }

  private deleteOp({ ids }: Extract<Op, { op: "delete" }>) {
    if (ids.length === 0) throw new Refusal("delete names no blocks")
    // A run of neighbours goes in one step, as the content between steps may not be valid; a block
    // inside one already going, or named twice, starts before the run's end.
    const runs: { from: number; to: number; first: PMNode; count: number }[] = []
    for (const { node, pos } of sortBy(
      ids.map((id) => this.locate(id)),
      "pos",
    )) {
      const run = runs.at(-1)
      if (run && pos < run.to) continue
      if (run && pos === run.to) {
        run.to += node.nodeSize
        run.count++
      } else runs.push({ from: pos, to: pos + node.nodeSize, first: node, count: 1 })
    }
    for (const { from, to, first, count } of runs) {
      const what = count === 1 ? `<${first.type.name}>` : "those blocks"
      this.replace(from, to, Fragment.empty, `delete ${what}`)
    }
  }

  private splitOp({ before, into }: Extract<Op, { op: "split" }>) {
    const { pos } = this.locate(before)
    const $pos = this.doc.resolve(pos)
    const parent = $pos.parent
    if (parent === this.doc) throw new Refusal(`${before} is not inside a block to split`)
    if (kindOf(into.type) !== "container") {
      throw new Refusal(
        `<${into.type.name}> holds no blocks, so it can't take the blocks from ${before} on`,
      )
    }
    // Wraps the blocks from `before` on rather than joining them into `into`, as ProseMirror only
    // joins types whose content can start the same way.
    const end = $pos.end()
    const slice = new Slice(Fragment.from([parent.copy(), into]), 1, 0)
    this.apply(
      new ReplaceAroundStep(pos, end + 1, pos, end, slice, 2 + into.content.size, true),
      `split the <${parent.type.name}> into a <${into.type.name}> there`,
    )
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
    const targets = this.locateEach(nodes, "written twice in the same rewrite")
    for (const a of targets) {
      if (targets.some((b) => contains(b.located, a.located))) {
        throw new Refusal(`${a.item.id} is inside another node in the same rewrite`)
      }
    }
    for (const { item, located } of targets) this.rewriteNode(item, located)
  }

  private rewriteNode(rewrite: Rewrite, located: Located): void {
    const { node } = located
    if (rewrite.kind !== kindOf(node.type)) {
      throw new Refusal(`${rewrite.id} is a ${kindOf(node.type)} node, not a ${rewrite.kind} node`)
    }
    this.setChangedAttrs(located, rewrite.attrs)
    if (rewrite.kind === "text") {
      this.replaceInline(located, 0, node.content.size, rewrite.inline, false)
    } else if (rewrite.kind === "container") {
      this.rewriteChildren(rewrite.id, rewrite.children, located)
    }
  }

  /**
   * Each run of new blocks takes the place of the children left out between the same two kept
   * children, in one step, so a container that holds a set number of children can swap one. Changes
   * in two different gaps are two steps, so each must leave the container valid on its own.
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
    inheritMarks: boolean,
  ): void {
    const diff = diffInline(block.node.content.cut(start, end), Fragment.from(inline), {
      compareMarks: !inheritMarks,
    })
    if (!diff) return

    const at = block.pos + 1 + start
    let middle = diff.middle
    if (inheritMarks) {
      const inherited =
        diff.replaced.length > 0
          ? commonMarks(diff.replaced)
          : insertedMarks(diff.beside, block.node.resolve(start + diff.from))
      middle = middle.map((unit) => unit.mark(inherited))
    }
    this.replace(
      at + diff.from,
      at + diff.to,
      Fragment.from(middle),
      `replace text in <${block.node.type.name}>`,
    )
  }

  /** Finds text in the plain text of the block `within`, or of the text blocks inside it. */
  private find(within: string, text: string, nth?: number): Hit {
    if (text === "") throw new Refusal("find is empty")
    const scope = this.locate(within)
    const hits = this.findAll(scope, text)
    if (hits.length === 0) {
      const shown = scope.node.isTextblock ? `; its text is "${plainText(scope.node.content)}"` : ""
      throw new Refusal(`"${text}" is not in ${within}${shown}`)
    }
    if (nth === undefined && hits.length > 1) {
      throw new Refusal(`"${text}" appears ${hits.length} times; add nth or a longer find`)
    }
    const hit = hits[(nth ?? 1) - 1]
    if (!hit) {
      throw new Refusal(`"${text}" appears ${hits.length} times, so there is no match ${nth}`)
    }
    return hit
  }

  private findAll(scope: Located, text: string): Hit[] {
    const hits: Hit[] = []
    for (const { block: node, offset } of textBlocksIn(scope.node)) {
      const block = { node, pos: scope.pos + offset }
      const { text: plain, offsets } = inlineText(node.content)
      const boundaries = graphemeBoundaries(plain)
      for (let i = plain.indexOf(text); i >= 0; i = plain.indexOf(text, i + 1)) {
        if (!boundaries.has(i) || !boundaries.has(i + text.length)) continue
        hits.push({ block, start: offsets[i]!, end: offsets[i + text.length]! })
        i += text.length - 1
      }
    }
    return hits
  }

  private locate(id: string): Located {
    return locateBlock(this.doc, this.idList, id)
  }

  /** Each id's block, refusing one block named twice, however its ids are spelled. */
  private locateEach<T extends { id: string }>(
    items: readonly T[],
    twice: string,
  ): { item: T; located: Located }[] {
    const each = items.map((item) => ({ item, located: this.locate(item.id) }))
    each.forEach(({ item, located }, index) => {
      if (each.findIndex((other) => other.located.pos === located.pos) !== index) {
        throw new Refusal(`${item.id} is ${twice}`)
      }
    })
    return each
  }

  private placement(at: Extract<Op, { op: "insert" }>["at"], id: string, nodes: Fragment): number {
    const { node, pos } = this.locate(id)
    if (at === "before") return pos
    if (at === "after") return pos + node.nodeSize
    if (kindOf(node.type) !== "container") {
      throw new Refusal(`${id} holds no blocks; use before or after`)
    }
    // The first place from that end where the blocks fit, so a required first or last child stays put.
    const inside = this.doc.resolve(pos + 1)
    for (let step = 0; step <= node.childCount; step++) {
      const index = at === "end" ? node.childCount - step : step
      if (node.canReplace(index, index, nodes)) return inside.posAtIndex(index)
    }
    return inside.posAtIndex(at === "end" ? node.childCount : 0)
  }

  /** One AttrStep per changed attr, so a concurrent edit to another attr still applies. */
  private setChangedAttrs({ node, pos }: Located, attrs: Attrs): void {
    refuseUnknownAttrs(node.type, Object.keys(attrs))
    const changed = Object.entries(attrs).filter(
      ([name, value]) => !isEqual(node.attrs[name], value),
    )
    if (changed.length === 0) return
    // Each AttrStep re-creates the node, so ProseMirror checks every attr, not only the changed one.
    refuseInvalidAttrs(node.type, { ...node.attrs, ...Object.fromEntries(changed) })
    for (const [name, value] of changed) {
      this.apply(
        new AttrStep(this.tr.mapping.map(pos, 1), name, value),
        `set ${name} on <${node.type.name}>`,
      )
    }
  }

  /** Checked first in the doc as earlier steps left it, as `setNodeMarkup` throws past them. */
  private setType(pos: number, type: NodeType, attrs: Attrs, id: string): void {
    const mapped = this.tr.mapping.map(pos, 1)
    const $pos = this.tr.doc.resolve(mapped)
    const node = $pos.nodeAfter!
    if (!$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)) {
      throw new Refusal(`${id} can't become a <${type.name}> inside a <${$pos.parent.type.name}>`)
    }
    if (!type.validContent(node.content)) {
      throw new Refusal(`${id} can't become a <${type.name}>, which can't hold its content`)
    }
    this.tr.setNodeMarkup(mapped, type, completeAttrs(type, attrs))
  }

  /** An insert (`from` = `to`) lands before content earlier steps put at the same place. */
  private replace(from: number, to: number, content: Fragment, what: string): void {
    const mappedFrom = this.tr.mapping.map(from, from === to ? -1 : 1)
    const mappedTo = from === to ? mappedFrom : this.tr.mapping.map(to, -1)
    this.apply(new ReplaceStep(mappedFrom, mappedTo, new Slice(content, 0, 0)), what)
  }

  private apply(step: Step, what: string): void {
    const { failed } = this.tr.maybeStep(step)
    if (failed) throw new Refusal(`can't ${what}: ${failed}`)
  }

  /** ProseMirror's addMark skips text holding a mark that excludes the new one, without a word. */
  private refuseExcludingMarks(block: PMNode, start: number, end: number, mark: Mark): void {
    block.nodesBetween(start, end, (node) => {
      const blocker = node.marks.find(
        (held) => held.type.excludes(mark.type) && !mark.type.excludes(held.type),
      )
      if (blocker) {
        throw new Refusal(`<${mark.type.name}> can't go on text that has <${blocker.type.name}>`)
      }
    })
  }

  private mustChange(unchanged: string, make: () => void): void {
    const before = this.tr.doc
    make()
    if (this.tr.doc.eq(before)) throw new Refusal(unchanged)
  }
}

/** As ProseMirror continues marks: a mark that isn't inclusive only between two units holding it. */
function insertedMarks(source: PMNode | undefined, $at: ResolvedPos): readonly Mark[] {
  const sides = [$at.nodeBefore?.marks, $at.nodeAfter?.marks]
  return (source?.marks ?? []).filter(
    (mark) =>
      mark.type.spec.inclusive !== false || sides.every((marks) => marks && mark.isInSet(marks)),
  )
}

function commonMarks(nodes: readonly PMNode[]): readonly Mark[] {
  const [first, ...rest] = nodes
  return (first?.marks ?? []).filter((mark) => rest.every((node) => mark.isInSet(node.marks)))
}

function contains(outer: Located, inner: Located): boolean {
  return inner.pos > outer.pos && inner.pos < outer.pos + outer.node.nodeSize
}

function keptAttrs(node: PMNode, type: NodeType): Record<string, unknown> {
  const specs = attrSpecs(type)
  return Object.fromEntries(
    Object.entries(node.attrs).filter(([name]) => Object.hasOwn(specs, name)),
  )
}
