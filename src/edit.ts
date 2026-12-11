import type { IdList } from "articulated"
import {
  type Attrs,
  Fragment,
  type Mark,
  type MarkType,
  type NodeType,
  type Node as PMNode,
  Slice,
} from "prosemirror-model"
import { ReplaceAroundStep, ReplaceStep, Transform } from "prosemirror-transform"

import { attrSpecs, completeAttrs } from "./attrs"
import { findMatch, wholeTextBlock } from "./find"
import { locateBlock } from "./ids"
import { refuseExcludingMarks, replaceInline } from "./inline"
import { kindOf } from "./kind"
import { Refusal } from "./refusal"
import { type Keep, type NewBlock, type Rewrite, runRewrite } from "./rewrite"
import { EditTransform, applyStep, locateEach, replaceRange, setChangedAttrs } from "./steps"

export type { Keep, NewBlock, Rewrite }

type SetBlock<A> = { id: string; type?: NodeType | undefined; attrs: A }

export type Op =
  /** The found text, or the whole block's, becomes `content`; content all plain text keeps the marks there. */
  | {
      op: "replace"
      in: string
      find: string
      nth?: number | undefined
      content: readonly PMNode[]
    }
  | { op: "replace"; in: string; find?: undefined; nth?: undefined; content: readonly PMNode[] }
  /** Adds `mark` to the found text, or removes the marks of a type from it. */
  | { op: "mark"; in: string; find: string; nth?: number | undefined; action: "add"; mark: Mark }
  | {
      op: "mark"
      in: string
      find: string
      nth?: number | undefined
      action: "remove"
      type: MarkType
    }
  /** Sets attrs, and with `type` retypes the block, which replaces its opening and so its id. */
  | { op: "set"; blocks: readonly SetBlock<Attrs>[] }
  | {
      op: "insert"
      at: "before" | "after" | "start" | "end"
      id: string
      content: readonly PMNode[]
    }
  | { op: "delete"; ids: readonly string[] }
  /** Ends the block holding `before` there, and moves the blocks from `before` on to the end of `into`. */
  | { op: "split"; before: string; into: PMNode }
  /** Joins two adjacent text blocks (with `separator` between) or two adjacent containers. */
  | { op: "join"; first: string; second: string; separator?: string | undefined }
  /** Each node keeps its id; only the text and attrs that differ change. Nodes can't move. */
  | { op: "rewrite"; nodes: readonly Rewrite[] }

/** One op on `doc`, whose ids are `idList`, as the steps that make it; throws a Refusal. */
export function edit(doc: PMNode, idList: IdList, op: Op): Transform {
  const tr = new EditTransform(doc)
  switch (op.op) {
    case "replace":
      return replaceText(tr, idList, op, () => op.content)
    case "mark":
      markOp(doc, idList, tr, op)
      break
    case "set":
      return setBlocks(tr, idList, op.blocks, (attrs, type, base, retype) =>
        retype ? completeAttrs(type, { ...base, ...attrs }) : attrs,
      )
    case "insert":
      insertOp(doc, idList, tr, op)
      if (op.at === "before") tr.intent.set(tr.steps[0]!, "before")
      break
    case "delete":
      deleteOp(doc, idList, tr, op)
      break
    case "split":
      splitOp(doc, idList, tr, op)
      break
    case "join":
      joinOp(doc, idList, tr, op)
      break
    case "rewrite":
      runRewrite(doc, idList, tr, op.nodes)
      break
  }
  return tr
}

export function replaceText(
  tr: EditTransform,
  idList: IdList,
  { in: within, find, nth }: { in: string; find?: string | undefined; nth?: number | undefined },
  contentFor: (node: PMNode) => readonly PMNode[],
): Transform {
  const { block, start, end } =
    find !== undefined
      ? findMatch(tr.doc, idList, within, find, nth)
      : wholeTextBlock(tr.doc, idList, within)
  const content = contentFor(block.node)
  const inherit = content.every((node) => node.isText && node.marks.length === 0)
  const pos = block.pos
  tr.matches.push(
    find === undefined
      ? { from: pos, to: pos + block.node.nodeSize }
      : { from: pos + 1 + start, to: pos + 1 + end },
  )
  replaceInline(tr, block, start, end, content, inherit)
  return tr
}

function markOp(
  doc: PMNode,
  idList: IdList,
  tr: EditTransform,
  op: Extract<Op, { op: "mark" }>,
): void {
  const { block, start, end } = findMatch(doc, idList, op.in, op.find, op.nth)
  const from = block.pos + 1 + start
  const to = block.pos + 1 + end
  tr.matches.push({ from, to })
  const type = op.action === "add" ? op.mark.type : op.type
  if (!block.node.type.allowsMarkType(type)) {
    throw new Refusal(`<${block.node.type.name}> can't hold <${type.name}>`)
  }
  if (op.action === "add") {
    refuseExcludingMarks(block.node, start, end, op.mark)
    tr.addMark(from, to, op.mark)
  } else {
    tr.removeMark(from, to, type)
  }
}

export function setBlocks<A>(
  tr: EditTransform,
  idList: IdList,
  blocks: readonly SetBlock<A>[],
  attrsFor: (attrs: A, type: NodeType, base: Attrs, retype: boolean) => Attrs,
): Transform {
  if (blocks.length === 0) throw new Refusal("set names no blocks")
  const targets = locateEach(tr.doc, idList, blocks, "set twice in the same set").map(
    ({ item, located }) => {
      const type = item.type ?? located.node.type
      const retype = type !== located.node.type
      const base = retype ? keptAttrs(located.node, type) : located.node.attrs
      const attrs = attrsFor(item.attrs, type, base, retype)
      if (item.type === undefined && Object.keys(attrs).length === 0) {
        throw new Refusal("set takes a type, attributes, or both")
      }
      return { id: item.id, located, type, attrs, retype }
    },
  )
  for (const { id, located, type, attrs, retype } of targets) {
    if (retype) setType(tr, located.pos, type, attrs, id)
    else setChangedAttrs(tr, located, attrs)
  }
  return tr
}

function insertOp(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  { at, id, content }: Extract<Op, { op: "insert" }>,
): void {
  if (content.length === 0) throw new Refusal("insert holds no blocks")
  const fragment = Fragment.from(content)
  const pos = placement(doc, idList, at, id, fragment)
  replaceRange(tr, pos, pos, fragment, "insert those blocks there")
}

function deleteOp(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  { ids }: Extract<Op, { op: "delete" }>,
): void {
  if (ids.length === 0) throw new Refusal("delete names no blocks")
  // A run of neighbours goes in one step, as the content between steps may not be valid; a block
  // inside one already going, or named twice, starts before the run's end.
  const runs: { from: number; to: number; first: PMNode; count: number }[] = []
  const located = ids.map((id) => locateBlock(doc, idList, id)).sort((a, b) => a.pos - b.pos)
  for (const { node, pos } of located) {
    const run = runs.at(-1)
    if (run && pos < run.to) continue
    if (run && pos === run.to) {
      run.to += node.nodeSize
      run.count++
    } else runs.push({ from: pos, to: pos + node.nodeSize, first: node, count: 1 })
  }
  for (const { from, to, first, count } of runs) {
    const what = count === 1 ? `<${first.type.name}>` : "those blocks"
    replaceRange(tr, from, to, Fragment.empty, `delete ${what}`)
  }
}

function splitOp(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  { before, into }: Extract<Op, { op: "split" }>,
): void {
  const { pos } = locateBlock(doc, idList, before)
  const $pos = doc.resolve(pos)
  const parent = $pos.parent
  if (parent === doc) throw new Refusal(`${before} is not inside a block to split`)
  if (kindOf(into.type) !== "container") {
    throw new Refusal(
      `<${into.type.name}> holds no blocks, so it can't take the blocks from ${before} on`,
    )
  }
  // Wraps the blocks from `before` on rather than joining them into `into`, as ProseMirror only
  // joins types whose content can start the same way.
  const end = $pos.end()
  const slice = new Slice(Fragment.from([parent.copy(), into]), 1, 0)
  applyStep(
    tr,
    new ReplaceAroundStep(pos, end + 1, pos, end, slice, 2 + into.content.size, true),
    `split the <${parent.type.name}> into a <${into.type.name}> there`,
  )
}

function joinOp(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  { first: firstId, second: secondId, separator }: Extract<Op, { op: "join" }>,
): void {
  const first = locateBlock(doc, idList, firstId)
  const second = locateBlock(doc, idList, secondId)
  const firstKind = kindOf(first.node.type)
  const secondKind = kindOf(second.node.type)
  if (firstKind === "leaf" || secondKind === "leaf" || firstKind !== secondKind) {
    throw new Refusal("join takes two text blocks or two containers")
  }
  if (firstKind === "container" && separator !== undefined && separator !== "") {
    throw new Refusal("separator only applies when joining text blocks")
  }
  if (second.pos !== first.pos + first.node.nodeSize) {
    throw new Refusal(`${secondId} does not come right after ${firstId}`)
  }
  const between =
    firstKind === "text" && separator
      ? Fragment.from(doc.type.schema.text(separator))
      : Fragment.empty
  applyStep(
    tr,
    new ReplaceStep(second.pos - 1, second.pos + 1, new Slice(between, 0, 0), true),
    "join those blocks",
  )
}

function placement(
  doc: PMNode,
  idList: IdList,
  at: Extract<Op, { op: "insert" }>["at"],
  id: string,
  nodes: Fragment,
): number {
  const { node, pos } = locateBlock(doc, idList, id)
  if (at === "before") return pos
  if (at === "after") return pos + node.nodeSize
  if (kindOf(node.type) !== "container") {
    throw new Refusal(`${id} holds no blocks; use before or after`)
  }
  // The first place from that end where the blocks fit, so a required first or last child stays put.
  const inside = doc.resolve(pos + 1)
  for (let step = 0; step <= node.childCount; step++) {
    const index = at === "end" ? node.childCount - step : step
    if (node.canReplace(index, index, nodes)) return inside.posAtIndex(index)
  }
  return inside.posAtIndex(at === "end" ? node.childCount : 0)
}

/** Checked first in the doc as earlier steps left it, as `setNodeMarkup` throws past them. */
function setType(tr: EditTransform, pos: number, type: NodeType, attrs: Attrs, id: string): void {
  const mapped = tr.mapping.map(pos, 1)
  const $pos = tr.doc.resolve(mapped)
  const node = $pos.nodeAfter!
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)) {
    throw new Refusal(`${id} can't become a <${type.name}> inside a <${$pos.parent.type.name}>`)
  }
  if (!type.validContent(node.content)) {
    throw new Refusal(`${id} can't become a <${type.name}>, which can't hold its content`)
  }
  tr.setNodeMarkup(mapped, type, attrs)
  tr.intent.set(tr.steps.at(-1)!, "retype")
}

function keptAttrs(node: PMNode, type: NodeType): Record<string, unknown> {
  const specs = attrSpecs(type)
  return Object.fromEntries(
    Object.entries(node.attrs).filter(([name]) => Object.hasOwn(specs, name)),
  )
}
