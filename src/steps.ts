import type { IdList } from "articulated"
import { type Attrs, type Fragment, type Node as PMNode, Slice } from "prosemirror-model"
import { AttrStep, ReplaceStep, type Step, Transform } from "prosemirror-transform"

import { deepEqual, refuseInvalidAttrs, refuseUnknownAttrs } from "./attrs"
import { locateBlock, type Located } from "./ids"
import { Refusal } from "./refusal"

export class EditTransform extends Transform {
  readonly intent = new Map<Step, "before" | "retype">()
  readonly matches: { from: number; to: number }[] = []
}

export function applyStep(tr: Transform, step: Step, what: string): void {
  const { failed } = tr.maybeStep(step)
  if (failed) throw new Refusal(`can't ${what}: ${failed}`)
}

/** An insert (`from` = `to`) lands before content earlier steps put at the same place. */
export function replaceRange(
  tr: Transform,
  from: number,
  to: number,
  content: Fragment,
  what: string,
): void {
  const mappedFrom = tr.mapping.map(from, from === to ? -1 : 1)
  const mappedTo = from === to ? mappedFrom : tr.mapping.map(to, -1)
  applyStep(tr, new ReplaceStep(mappedFrom, mappedTo, new Slice(content, 0, 0)), what)
}

/** One AttrStep per changed attr, so a concurrent edit to another attr still applies. */
export function setChangedAttrs(tr: Transform, { node, pos }: Located, attrs: Attrs): void {
  refuseUnknownAttrs(node.type, Object.keys(attrs))
  const changed = Object.entries(attrs).filter(
    ([name, value]) => !deepEqual(node.attrs[name], value),
  )
  if (changed.length === 0) return
  // Each AttrStep re-creates the node, so ProseMirror checks every attr, not only the changed one.
  refuseInvalidAttrs(node.type, { ...node.attrs, ...Object.fromEntries(changed) })
  for (const [name, value] of changed) {
    applyStep(
      tr,
      new AttrStep(tr.mapping.map(pos, 1), name, value),
      `set ${name} on <${node.type.name}>`,
    )
  }
}

/** Each id's block, refusing one block named twice. */
export function locateEach<T extends { id: string }>(
  doc: PMNode,
  idList: IdList,
  items: readonly T[],
  twice: string,
): { item: T; located: Located }[] {
  const seen = new Set<number>()
  return items.map((item) => {
    const located = locateBlock(doc, idList, item.id)
    if (seen.has(located.pos)) throw new Refusal(`${item.id} is ${twice}`)
    seen.add(located.pos)
    return { item, located }
  })
}
