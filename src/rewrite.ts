import type { IdList } from "articulated"
import { type Attrs, Fragment, type Node as PMNode, Slice } from "prosemirror-model"
import { ReplaceAroundStep, type Transform } from "prosemirror-transform"

import { locateBlock, type Located } from "./ids"
import { replaceInline } from "./inline"
import { kindOf } from "./kind"
import { Refusal } from "./refusal"
import { applyStep, locateEach, replaceRange, setChangedAttrs } from "./steps"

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

interface Gap {
  from: number
  to: number
  insert: PMNode[]
}

export function runRewrite(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  nodes: readonly Rewrite[],
): void {
  if (nodes.length === 0) throw new Refusal("rewrite holds no nodes")
  const targets = locateEach(doc, idList, nodes, "written twice in the same rewrite")
  for (const a of targets) {
    if (targets.some((b) => contains(b.located, a.located))) {
      throw new Refusal(`${a.item.id} is inside another node in the same rewrite`)
    }
  }
  for (const { item, located } of targets) rewriteNode(doc, idList, tr, item, located)
}

function rewriteNode(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
  rewrite: Rewrite,
  located: Located,
): void {
  const { node } = located
  if (rewrite.kind !== kindOf(node.type)) {
    throw new Refusal(`${rewrite.id} is a ${kindOf(node.type)} node, not a ${rewrite.kind} node`)
  }
  setChangedAttrs(tr, located, rewrite.attrs)
  if (rewrite.kind === "text") {
    replaceInline(tr, located, 0, node.content.size, rewrite.inline, false)
  } else if (rewrite.kind === "container") {
    rewriteChildren(doc, idList, tr, rewrite.id, rewrite.children, located)
  }
}

/**
 * Gaps between kept children run as separate steps unless only the two ends change around kept
 * children, which runs in one `ReplaceAroundStep` so fixed-arity containers stay valid mid-op.
 */
function rewriteChildren(
  doc: PMNode,
  idList: IdList,
  tr: Transform,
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
  const keptList: { item: Rewrite | Keep; existing: Located }[] = []
  const gaps: Gap[] = []

  for (const child of written) {
    if (child.kind === "new") {
      pending.push(child.node)
      continue
    }
    const existing = childAt.get(locateBlock(doc, idList, child.id).pos)
    if (!existing) {
      throw new Refusal(`${child.id} is not a child of ${id}; rewrite can't move nodes`)
    }
    if (kept.has(existing.pos)) throw new Refusal(`${child.id} is written twice in ${id}`)
    if (existing.pos < cursor) {
      throw new Refusal(`${child.id} is out of order; rewrite can't move nodes`)
    }
    gaps.push({ from: cursor, to: existing.pos, insert: pending })
    pending = []
    keptList.push({ item: child, existing })
    cursor = existing.pos + existing.node.nodeSize
    kept.add(existing.pos)
  }
  gaps.push({ from: cursor, to: pos + node.nodeSize - 1, insert: pending })

  const isActive = (gap: Gap) => gap.insert.length > 0 || gap.to > gap.from
  const firstGap = gaps[0]!
  const lastGap = gaps[keptList.length]!
  const interiorInactive = gaps.slice(1, -1).every((gap) => !isActive(gap))

  if (keptList.length > 0 && interiorInactive && isActive(firstGap) && isActive(lastGap)) {
    const before = Fragment.from(firstGap.insert)
    const after = Fragment.from(lastGap.insert)
    applyStep(
      tr,
      new ReplaceAroundStep(
        tr.mapping.map(firstGap.from, 1),
        tr.mapping.map(lastGap.to, -1),
        tr.mapping.map(firstGap.to, 1),
        tr.mapping.map(lastGap.from, -1),
        new Slice(before.append(after), 0, 0),
        before.size,
        false,
      ),
      `rewrite the children of ${id}`,
    )
    for (const { item, existing } of keptList) {
      if (item.kind !== "keep") rewriteNode(doc, idList, tr, item, existing)
    }
    return
  }

  const applyGap = (gap: Gap) => {
    if (isActive(gap)) {
      replaceRange(tr, gap.from, gap.to, Fragment.from(gap.insert), `rewrite the children of ${id}`)
    }
  }
  for (let i = 0; i < keptList.length; i++) {
    applyGap(gaps[i]!)
    const { item, existing } = keptList[i]!
    if (item.kind !== "keep") rewriteNode(doc, idList, tr, item, existing)
  }
  applyGap(lastGap)
}

function contains(outer: Located, inner: Located): boolean {
  return inner.pos > outer.pos && inner.pos < outer.pos + outer.node.nodeSize
}
