import type { ElementIdGenerator, IdList } from "articulated"
import { type Mark, type Node, Slice } from "prosemirror-model"
import {
  AddMarkStep,
  AddNodeMarkStep,
  AttrStep,
  DocAttrStep,
  RemoveMarkStep,
  RemoveNodeMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
  type Transform,
} from "prosemirror-transform"

import { captureTargetIds } from "./replay"
import { EditTransform } from "./steps"
import type { MarkJSON, ReplaceAroundRange, ReplaceRange, SliceJSON, Update } from "./updates"

export class UpdateIdCountError extends Error {
  constructor(
    message: string,
    readonly step?: Step,
  ) {
    super(message)
  }
}

export function generateUpdates<M extends object>(
  tr: Transform,
  idList: IdList,
  idGen: ElementIdGenerator,
  metadata: (step: Step, before: Node) => M,
  {
    captureTargets = false,
    onUnsupportedStep,
  }: {
    captureTargets?: boolean
    onUnsupportedStep?: (step: Step) => void
  } = {},
): [idList: IdList, updates: (Update & M)[]] {
  const startDoc = tr.steps.length === 0 ? tr.doc : tr.docs[0]!
  if (idList.length !== startDoc.content.size) {
    throw new UpdateIdCountError("IdList does not match the starting doc's length")
  }

  const originalIds = idList
  const updates: (Update & M)[] = []
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i]!
    if (step instanceof ReplaceStep && step.from === step.to && step.slice.size === 0) continue
    const doc = tr.docs[i]!
    const fields = metadata(step, doc)
    const intent = captureTargets && tr instanceof EditTransform ? tr.intent.get(step) : undefined

    if (step instanceof ReplaceStep) {
      const [newIdList, range] = generateReplaceRange(
        step.from,
        step.to,
        step.slice.size,
        intent === "before" ? "backwards" : "forwards",
        idList,
        idGen,
      )
      updates.push({
        ...fields,
        type: "replace",
        ...(intent && { intent }),
        range: captureTargets ? captureReplacement(range, doc, idList, step.from, step.to) : range,
        slice: sliceJSON(step.slice),
        // @ts-expect-error structure is missing from types
        structure: step.structure,
      })
      idList = newIdList
    } else if (step instanceof ReplaceAroundStep) {
      // Process the replacements in reverse order so we don't need to transform positions.
      const [newIdList1, rightRange] = generateReplaceAroundRange(
        step.gapTo,
        step.to,
        step.slice.size - step.insert,
        "backwards",
        idList,
        idGen,
      )
      const [newIdList2, leftRange] = generateReplaceAroundRange(
        step.from,
        step.gapFrom,
        step.insert,
        "forwards",
        newIdList1,
        idGen,
      )
      updates.push({
        ...fields,
        type: "replaceAround",
        ...(intent === "retype" && { intent }),
        leftRange: captureTargets
          ? captureReplacement(leftRange, doc, idList, step.from, step.gapFrom)
          : leftRange,
        rightRange: captureTargets
          ? captureReplacement(rightRange, doc, idList, step.gapTo, step.to)
          : rightRange,
        slice: sliceJSON(step.slice),
        insert: step.insert,
        // @ts-expect-error structure is missing from types
        structure: step.structure,
      })
      idList = newIdList2
    } else if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      const fromId = idList.at(step.from)
      const toId = step.to === idList.length ? null : idList.at(step.to)
      updates.push({
        ...fields,
        type: "changeMark",
        fromId,
        toId,
        ...(captureTargets && { targetIds: captureTargetIds(idList, step.from, step.to) }),
        mark: markJSON(step.mark),
        action: step instanceof AddMarkStep ? "add" : "remove",
      })
    } else if (step instanceof AddNodeMarkStep || step instanceof RemoveNodeMarkStep) {
      updates.push({
        ...fields,
        type: "changeNodeMark",
        elementId: idList.at(step.pos),
        mark: markJSON(step.mark),
        action: step instanceof AddNodeMarkStep ? "add" : "remove",
      })
    } else if (step instanceof AttrStep) {
      const expected = captureTargets
        ? (() => {
            const current = doc.nodeAt(step.pos)!.attrs[step.attr]
            return current === undefined ? {} : { value: current }
          })()
        : undefined
      updates.push({
        ...fields,
        type: "nodeAttr",
        elementId: idList.at(step.pos),
        ...(expected !== undefined && { expected }),
        attr: step.attr,
        ...(step.value !== undefined && { value: step.value }),
      })
    } else if (step instanceof DocAttrStep) {
      updates.push({
        ...fields,
        type: "docAttr",
        attr: step.attr,
        ...(step.value !== undefined && { value: step.value }),
      })
    } else {
      if (!onUnsupportedStep) throw new Error("Unsupported ProseMirror step")
      onUnsupportedStep(step)
    }

    const afterDoc = i === tr.steps.length - 1 ? tr.doc : tr.docs[i + 1]!
    if (idList.length !== afterDoc.content.size) {
      throw new UpdateIdCountError("IdList does not match the doc's length after step", step)
    }
  }

  if (captureTargets && updates[0] && tr instanceof EditTransform && tr.matches.length) {
    updates[0].matches = tr.matches.map(({ from, to }) => ({
      ids: captureTargetIds(originalIds, from, to),
      slice: sliceJSON(startDoc.slice(from, to))!,
    }))
  }
  return [idList, updates]
}

function captureReplacement<R extends ReplaceAroundRange>(
  range: R,
  doc: Node,
  ids: IdList,
  from: number,
  to: number,
): R {
  return range.type === "insert" || range.type === "empty"
    ? range
    : {
        ...range,
        expected: sliceJSON(doc.slice(from, to)),
        targetIds: captureTargetIds(ids, from, to),
      }
}

function generateReplaceAroundRange(
  from: number,
  to: number,
  sliceSize: number,
  mode: "forwards" | "backwards",
  idList: IdList,
  idGen: ElementIdGenerator,
): [IdList, ReplaceAroundRange] {
  if (from === to && sliceSize === 0) {
    return [
      idList,
      { type: "empty", anchorId: idList.cursorAt(from, mode === "forwards" ? "left" : "right") },
    ]
  }
  return generateReplaceRange(from, to, sliceSize, mode, idList, idGen)
}

function sliceJSON(slice: Slice): SliceJSON | undefined {
  return Slice.empty.eq(slice) ? undefined : (slice.toJSON() as SliceJSON)
}

function markJSON(mark: Mark): MarkJSON {
  return mark.toJSON() as MarkJSON
}

/**
 * Describes the range of a replacement (insert, delete, or delete+insert)
 * in terms of character ids.
 *
 * The replacement can be in either "forwards" or "backwards" mode depending on its context.
 * In forwards (resp. backwards) mode:
 * - "insert": The new ids are inserted after (resp. before) anchorId.
 * - "delete": anchorId <= headInclId (resp., headInclId <= anchorId).
 * - "replace": anchorId <= headInclId (resp., headInclId <= anchorId), and the new ids
 * are inserted after (resp. before) headInclId, which is the last (resp. first) deleted id.
 * (The insertion point relative to the deleted ids is arbitrary; we make this
 * choice so that in the more common forwards mode, we might get to reuse the
 * deleted content's bunchId.)
 *
 * Regardless of mode, the inserted content (if any) is given in forwards order,
 * and newId is its first (leftmost) id.
 */
/**
 * Generates a new ReplacedRange corresponding to the given local replacement.
 *
 * Also returns the resulting IdList.
 */
export function generateReplaceRange(
  from: number,
  to: number,
  sliceSize: number,
  mode: "forwards" | "backwards",
  idList: IdList,
  idGen: ElementIdGenerator,
): [idList: IdList, range: ReplaceRange] {
  const deletes = from < to
  const inserts = sliceSize > 0

  if (inserts && deletes) {
    if (mode === "forwards") {
      const anchorId = idList.at(from)
      const headInclId = idList.at(to - 1)
      const newId = idGen.generateAfter(headInclId, sliceSize)

      return [
        idList.deleteRange(from, to).insertAfter(headInclId, newId, sliceSize),
        {
          type: "replace",
          anchorId,
          headInclId,
          newId,
        },
      ]
    } else {
      const anchorId = idList.at(to - 1)
      const headInclId = idList.at(from)
      const newId = idGen.generateAfter(null, sliceSize)

      return [
        idList.deleteRange(from, to).insertBefore(headInclId, newId, sliceSize),
        {
          type: "replace",
          anchorId,
          headInclId,
          newId,
        },
      ]
    }
  } else if (inserts) {
    if (mode === "forwards") {
      const anchorId = from === 0 ? null : idList.at(from - 1)
      const newId = idGen.generateAfter(anchorId, sliceSize)

      return [
        idList.insertAfter(anchorId, newId, sliceSize),
        {
          type: "insert",
          anchorId,
          newId,
        },
      ]
    } else {
      const anchorId = to === idList.length ? null : idList.at(to)
      const newId = idGen.generateAfter(null, sliceSize)

      return [
        idList.insertBefore(anchorId, newId, sliceSize),
        {
          type: "insert",
          anchorId,
          newId,
        },
      ]
    }
  } else {
    // Delete only.
    if (mode === "forwards") {
      const anchorId = idList.at(from)
      const headInclId = idList.at(to - 1)

      return [idList.deleteRange(from, to), { type: "delete", anchorId, headInclId }]
    } else {
      const anchorId = idList.at(to - 1)
      const headInclId = idList.at(from)

      return [idList.deleteRange(from, to), { type: "delete", anchorId, headInclId }]
    }
  }
}
