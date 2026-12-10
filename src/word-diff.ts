import { type Fragment, Mark, type Node as PMNode } from "prosemirror-model"

const WORD = /[\p{L}\p{N}_']/u

export interface InlineDiff {
  from: number
  to: number
  middle: PMNode[]
  /** The marks shared by the units replaced, or for an insertion, those of the unit beside it. */
  replacedMarks: readonly Mark[]
}

/** The range of `old` to replace by whole words, and its replacement; null when nothing differs. */
export function diffInline(
  old: Fragment,
  next: Fragment,
  { compareMarks }: { compareMarks: boolean },
): InlineDiff | null {
  const oldUnits = units(old)
  const nextUnits = units(next)
  const same = compareMarks ? sameTextAndMarks : sameText
  const { prefix, suffix } = changedWords(oldUnits, nextUnits, same)
  if (prefix === oldUnits.length && prefix === nextUnits.length) return null
  const replaced = oldUnits.slice(prefix, oldUnits.length - suffix)
  const beside = oldUnits[prefix - 1] ?? oldUnits[prefix]
  return {
    from: size(oldUnits.slice(0, prefix)),
    to: old.size - size(oldUnits.slice(oldUnits.length - suffix)),
    middle: nextUnits.slice(prefix, nextUnits.length - suffix),
    replacedMarks:
      replaced.length > 0
        ? replaced.reduce<readonly Mark[]>(
            (common, unit) => common.filter((mark) => mark.isInSet(unit.marks)),
            replaced[0]!.marks,
          )
        : (beside?.marks ?? []),
  }
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Each character (grapheme) of text as its own node, and each inline node. */
function units(content: Fragment): PMNode[] {
  const out: PMNode[] = []
  content.forEach((node) => {
    if (!node.isText) return void out.push(node)
    for (const { segment } of GRAPHEMES.segment(node.text!)) {
      out.push(node.type.schema.text(segment, node.marks))
    }
  })
  return out
}

function size(nodes: PMNode[]): number {
  return nodes.reduce((total, node) => total + node.nodeSize, 0)
}

function sameText(a: PMNode, b: PMNode): boolean {
  return a.isText && b.isText ? a.text === b.text : a.eq(b)
}

function sameTextAndMarks(a: PMNode, b: PMNode): boolean {
  return a.isText && b.isText ? a.text === b.text && Mark.sameSet(a.marks, b.marks) : a.eq(b)
}

/**
 * How many units at the start and at the end are the same, shrunk to whole words, so a changed
 * word is replaced whole rather than patched letter by letter.
 */
function changedWords(
  old: PMNode[],
  next: PMNode[],
  same: (a: PMNode, b: PMNode) => boolean,
): { prefix: number; suffix: number } {
  let prefix = 0
  while (prefix < old.length && prefix < next.length && same(old[prefix]!, next[prefix]!)) prefix++
  while (prefix > 0 && isWord(next[prefix - 1]) && (isWord(next[prefix]) || isWord(old[prefix])))
    prefix--
  let suffix = 0
  while (
    suffix < old.length - prefix &&
    suffix < next.length - prefix &&
    same(old[old.length - 1 - suffix]!, next[next.length - 1 - suffix]!)
  ) {
    suffix++
  }
  while (
    suffix > 0 &&
    isWord(next[next.length - suffix]) &&
    (isWord(next[next.length - suffix - 1]) || isWord(old[old.length - suffix - 1]))
  ) {
    suffix--
  }
  return { prefix, suffix }
}

function isWord(unit: PMNode | undefined): boolean {
  return unit?.isText === true && WORD.test(unit.text!)
}
