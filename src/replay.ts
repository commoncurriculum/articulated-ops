import { type as ark, type Type } from "arktype"
import type { IdList } from "articulated"
import { Mark, Slice, type Attrs, type MarkType, type Node, type NodeType } from "prosemirror-model"
import {
  AddMarkStep,
  AddNodeMarkStep,
  AttrStep,
  DocAttrStep,
  RemoveMarkStep,
  RemoveNodeMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  Transform,
} from "prosemirror-transform"

import { deepEqual } from "./attrs"
import { checkManagedAttrs, type AllowInitialAttribute } from "./managed-attrs"
import { Refusal } from "./refusal"
import type { ReplaceAroundRange, ReplaceRange, TargetIds, Update } from "./updates"

type Range = [from: number, to: number]
type Direction = "forwards" | "backwards"

export function captureTargetIds(idList: IdList, from: number, to: number): TargetIds {
  const runs: TargetIds = []
  for (let pos = from; pos < to; pos++) {
    const id = idList.at(pos)
    const run = runs.at(-1)
    if (run?.bunchId === id.bunchId && run.counter + run.count === id.counter) run.count++
    else runs.push({ ...id, count: 1 })
  }
  return runs
}

function targetEnd(idList: IdList, from: number, targets: TargetIds | undefined): number {
  if (!targets?.length || from < 0) throw new Refusal()
  let pos = from
  for (const { bunchId, counter, count } of targets) {
    if (pos + count > idList.length) throw new Refusal()
    for (let offset = 0; offset < count; offset++) {
      const id = idList.at(pos++)
      if (id.bunchId !== bunchId || id.counter !== counter + offset) throw new Refusal()
    }
  }
  return pos
}

type Replacement =
  | Pick<Extract<ReplaceRange, { type: "insert" }>, "type" | "anchorId">
  | Pick<Exclude<ReplaceRange, { type: "insert" }>, "type" | "anchorId" | "headInclId">

export function findReplaceRange(range: Replacement, mode: Direction, idList: IdList): Range {
  if (range.type === "insert") {
    const pos = idList.cursorIndex(range.anchorId, mode === "forwards" ? "left" : "right")
    return [pos, pos]
  }

  const { anchorId, headInclId } = range
  const [first, last] = mode === "forwards" ? [anchorId, headInclId] : [headInclId, anchorId]
  return [idList.indexOf(first, "right"), idList.indexOf(last, "left") + 1]
}

function replaceRange(
  range: ReplaceAroundRange,
  direction: Direction,
  ids: IdList,
  doc: Node,
  strict: boolean,
  requireAnchor = false,
): Range {
  if (
    strict &&
    requireAnchor &&
    (range.type === "insert" || range.type === "empty") &&
    range.anchorId &&
    !ids.has(range.anchorId)
  )
    throw new Refusal("insertion anchor no longer exists")
  if (range.type === "empty") {
    const pos = ids.cursorIndex(range.anchorId, direction === "forwards" ? "left" : "right")
    return [pos, pos]
  }
  const [from, to] = findReplaceRange(range, direction, ids)
  if (strict && range.type !== "insert") {
    if (targetEnd(ids, from, range.targetIds) !== to) throw new Refusal()
    if (range.expected && !doc.slice(from, to).eq(Slice.fromJSON(doc.type.schema, range.expected)))
      throw new Refusal("replacement content changed")
  }
  return [from, to]
}

export function applyReplaceRange(
  range: ReplaceAroundRange,
  from: number,
  to: number,
  sliceSize: number,
  mode: Direction,
  success: boolean,
  idList: IdList,
): IdList {
  if (range.type === "empty") return idList
  if (success) idList = idList.deleteRange(from, to)
  if (range.type === "delete") return idList

  const relativeId = range.type === "insert" ? range.anchorId : range.headInclId
  idList =
    mode === "forwards"
      ? idList.insertAfter(relativeId, range.newId, sliceSize)
      : idList.insertBefore(relativeId, range.newId, sliceSize)
  // A skipped browser update still makes its inserted ids known to later updates.
  return success ? idList : idList.delete(range.newId, sliceSize)
}

type ReplayOptions<U extends Update> = {
  allowInitialAttribute?: AllowInitialAttribute
  requireAnchor?: boolean
  allowReplace?: (update: U, doc: Node) => boolean
}

function applyOne<U extends Update>(
  update: U,
  tr: Transform,
  ids: IdList,
  strict: boolean,
  options: ReplayOptions<U>,
): IdList {
  const schema = tr.doc.type.schema
  switch (update.type) {
    case "replace":
    case "replaceAround": {
      const slice = update.slice ? Slice.fromJSON(schema, update.slice) : Slice.empty
      const allowed = options.allowReplace?.(update, tr.doc) ?? true
      if (strict && !allowed) throw new Refusal()
      const resolve = (range: ReplaceAroundRange, direction: Direction) =>
        replaceRange(range, direction, ids, tr.doc, strict, options.requireAnchor)
      const apply = (step: ReplaceStep | ReplaceAroundStep) => {
        if (strict)
          checkManagedAttrs(tr.doc, step, update.intent === "retype", options.allowInitialAttribute)
        return allowed && applyStep(tr, step, strict)
      }
      if (update.type === "replace") {
        const direction = update.intent === "before" ? "backwards" : "forwards"
        const [from, to] = resolve(update.range, direction)
        const applied = apply(new ReplaceStep(from, to, slice, update.structure))
        return applyReplaceRange(update.range, from, to, slice.size, direction, applied, ids)
      }
      const [gapTo, to] = resolve(update.rightRange, "backwards")
      const [from, gapFrom] = resolve(update.leftRange, "forwards")
      const applied = apply(
        new ReplaceAroundStep(from, to, gapFrom, gapTo, slice, update.insert, update.structure),
      )
      ids = applyReplaceRange(
        update.rightRange,
        gapTo,
        to,
        slice.size - update.insert,
        "backwards",
        applied,
        ids,
      )
      return applyReplaceRange(
        update.leftRange,
        from,
        gapFrom,
        update.insert,
        "forwards",
        applied,
        ids,
      )
    }
    case "changeMark": {
      const from = ids.indexOf(update.fromId, strict ? "none" : "right")
      const to = strict
        ? targetEnd(ids, from, update.targetIds)
        : ids.cursorIndex(update.toId, "right")
      if (from < to) {
        const mark = Mark.fromJSON(schema, update.mark)
        applyStep(
          tr,
          update.action === "add"
            ? new AddMarkStep(from, to, mark)
            : new RemoveMarkStep(from, to, mark),
          strict,
        )
      }
      return ids
    }
    case "changeNodeMark":
    case "nodeAttr": {
      const pos = ids.indexOf(update.elementId)
      if (pos === -1) {
        if (strict) throw new Refusal()
        return ids
      }
      if (update.type === "nodeAttr") {
        if (strict) {
          const node = tr.doc.nodeAt(pos)
          assertDeclaredAttr(node, update.attr)
          if (update.expectedAbsent && Object.hasOwn(update, "expected"))
            throw new Refusal("conflicting expected attribute: " + update.attr)
          if (update.expectedAbsent) {
            if (node?.attrs[update.attr] !== undefined)
              throw new Refusal("attribute changed: " + update.attr)
          } else if (
            Object.hasOwn(update, "expected") &&
            !deepEqual(node?.attrs[update.attr], update.expected)
          )
            throw new Refusal("attribute changed: " + update.attr)
          if (node?.type.spec.managedBlockAttrs?.includes(update.attr))
            throw new Refusal("Cannot change managed attribute " + update.attr)
        }
        applyStep(tr, new AttrStep(pos, update.attr, update.value), strict)
      } else {
        const mark = Mark.fromJSON(schema, update.mark)
        applyStep(
          tr,
          update.action === "add"
            ? new AddNodeMarkStep(pos, mark)
            : new RemoveNodeMarkStep(pos, mark),
          strict,
        )
      }
      return ids
    }
    case "docAttr":
      if (strict) assertDeclaredAttr(tr.doc, update.attr)
      applyStep(tr, new DocAttrStep(update.attr, update.value), strict)
      return ids
  }
}

function assertDeclaredAttr(node: Node | null, attr: string): void {
  if (!node) throw new Refusal()
  if (!Object.hasOwn(node.type.spec.attrs ?? {}, attr)) {
    throw new Refusal(`<${node.type.name}> has no attribute "${attr}"`)
  }
}

function applyStep(
  tr: Transform,
  step: Parameters<Transform["maybeStep"]>[0],
  strict: boolean,
): boolean {
  // A rebased step may throw instead of returning a failure.
  if (strict) {
    if (tr.maybeStep(step).failed) throw new Refusal()
    return true
  }
  try {
    return !tr.maybeStep(step).failed
  } catch {
    return false
  }
}

export function replayUpdates<U extends Update>(
  updates: readonly U[],
  tr: Transform,
  ids: IdList,
  options: ReplayOptions<U> & { onError: (error: unknown, update: U) => void },
): IdList {
  for (const update of updates) {
    try {
      ids = applyOne(update, tr, ids, false, options)
      checkIdCount(tr.doc, ids)
    } catch (error) {
      options.onError(error, update)
    }
  }
  return ids
}

type AttributeSchema = (type: NodeType | MarkType) => Type | undefined
type Snapshot = { doc: Node; idList: IdList }
type ReplayResult<U extends Update> =
  | ({ ok: true } & Snapshot)
  | { ok: false; update: U; reason: string }
  | { ok: false; update?: undefined; reason: string }

export function applyUpdatesAtomic<U extends Update>(
  updates: readonly U[],
  before: Snapshot,
  options: ReplayOptions<U> & { attributeSchema: AttributeSchema },
): ReplayResult<U> {
  const tr = new Transform(before.doc)
  let { idList } = before
  checkIdCount(tr.doc, idList)
  for (const update of updates) {
    try {
      for (const match of update.matches ?? []) {
        const from = idList.indexOf(match.ids[0]!, "none")
        const to = targetEnd(idList, from, match.ids)
        if (!tr.doc.slice(from, to).eq(Slice.fromJSON(tr.doc.type.schema, match.slice))) {
          throw new Refusal("matched content changed")
        }
      }
      idList = applyOne(update, tr, idList, true, options)
      checkIdCount(tr.doc, idList)
    } catch (error) {
      return { ok: false, update, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  const after = { doc: tr.doc, idList }
  if (before.doc !== after.doc) {
    try {
      after.doc.check()
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  const error = changedAttrError(before, after, options.attributeSchema)
  return error === undefined ? { ok: true, ...after } : { ok: false, reason: error }
}

function checkIdCount(doc: Node, ids: IdList): void {
  if (ids.length !== doc.content.size) {
    throw new Error("IdList does not match the doc's length after CollabUpdate")
  }
}

function changedAttrError(
  before: Snapshot,
  after: Snapshot,
  schema: AttributeSchema,
): string | undefined {
  if (before.doc === after.doc) return undefined
  let error = before.doc.hasMarkup(after.doc.type, after.doc.attrs, after.doc.marks)
    ? undefined
    : attrError(after.doc.type, after.doc.attrs, schema)
  after.doc.descendants((node, pos) => {
    if (error !== undefined) return false
    const id = after.idList.at(pos)
    const previous = before.idList.has(id) ? before.doc.nodeAt(before.idList.indexOf(id)) : null
    if (previous === node) return false

    // A text edit can recreate a node that still has its legacy attrs.
    if (!previous || !node.hasMarkup(previous.type, previous.attrs, node.marks)) {
      error = attrError(node.type, node.attrs, schema)
      if (error !== undefined) return false
    }
    for (const mark of node.marks) {
      const failure = attrError(mark.type, mark.attrs, schema)
      if (failure === undefined) continue
      // A merged text node may extend a legacy mark onto previously unmarked characters.
      const end = pos + (node.isText ? node.nodeSize : 1)
      for (let offset = pos; offset < end; offset++) {
        const id = after.idList.at(offset)
        const oldNode = before.idList.has(id) ? before.doc.nodeAt(before.idList.indexOf(id)) : null
        if (oldNode && mark.isInSet(oldNode.marks)) continue
        error = failure
        return false
      }
    }
  })
  return error
}

function attrError(
  type: NodeType | MarkType,
  attrs: Attrs,
  schema: AttributeSchema,
): string | undefined {
  const validator = schema(type)
  if (!validator) return undefined
  const result: unknown = validator(attrs)
  if (!(result instanceof ark.errors)) return undefined
  const summary: string = result.summary
  return `${type.name}: ${summary}`
}
