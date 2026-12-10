import { Fragment, type Mark, type Node as PMNode, type ResolvedPos } from "prosemirror-model"
import { AddMarkStep, RemoveMarkStep, type Transform } from "prosemirror-transform"

import type { Located } from "./ids"
import { Refusal } from "./refusal"
import { applyStep, replaceRange } from "./steps"
import { diffInline } from "./word-diff"

/** Changes only the words and marks that differ, so unchanged words keep their ids. */
export function replaceInline(
  tr: Transform,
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
  for (const { from, to, mark } of diff.removes) {
    applyStep(
      tr,
      new RemoveMarkStep(tr.mapping.map(at + from, 1), tr.mapping.map(at + to, -1), mark),
      `remove <${mark.type.name}> in <${block.node.type.name}>`,
    )
  }
  for (const { from, to, mark } of diff.adds) {
    if (!block.node.type.allowsMarkType(mark.type)) {
      throw new Refusal(`<${block.node.type.name}> can't hold <${mark.type.name}>`)
    }
    applyStep(
      tr,
      new AddMarkStep(tr.mapping.map(at + from, 1), tr.mapping.map(at + to, -1), mark),
      `add <${mark.type.name}> in <${block.node.type.name}>`,
    )
  }
  for (const hunk of diff.replaces) {
    let middle = hunk.middle
    if (inheritMarks) {
      const inherited =
        hunk.replaced.length > 0
          ? commonMarks(hunk.replaced)
          : insertedMarks(hunk.beside, block.node.resolve(start + hunk.from))
      middle = middle.map((unit) => unit.mark(inherited))
    }
    replaceRange(
      tr,
      at + hunk.from,
      at + hunk.to,
      Fragment.from(middle),
      `replace text in <${block.node.type.name}>`,
    )
  }
}

/** ProseMirror's addMark skips text holding a mark that excludes the new one, without a word. */
export function refuseExcludingMarks(block: PMNode, start: number, end: number, mark: Mark): void {
  block.nodesBetween(start, end, (node) => {
    const blocker = node.marks.find(
      (held) => held.type.excludes(mark.type) && !mark.type.excludes(held.type),
    )
    if (blocker) {
      throw new Refusal(`<${mark.type.name}> can't go on text that has <${blocker.type.name}>`)
    }
  })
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
