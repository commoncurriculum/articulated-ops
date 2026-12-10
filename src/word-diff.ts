import { type Fragment, Mark, type Node as PMNode } from "prosemirror-model"

const WORD = /[\p{L}\p{N}_']/u

/** Each character (code point) of text as its own node, and each inline node. */
export function units(content: Fragment): PMNode[] {
  const out: PMNode[] = []
  content.forEach((node) => {
    if (!node.isText) return void out.push(node)
    for (const char of node.text!) out.push(node.type.schema.text(char, node.marks))
  })
  return out
}

export function size(nodes: PMNode[]): number {
  return nodes.reduce((total, node) => total + node.nodeSize, 0)
}

export function sameText(a: PMNode, b: PMNode): boolean {
  return a.isText && b.isText ? a.text === b.text : a.eq(b)
}

export function sameTextAndMarks(a: PMNode, b: PMNode): boolean {
  return a.isText && b.isText ? a.text === b.text && Mark.sameSet(a.marks, b.marks) : a.eq(b)
}

/**
 * How many units at the start and at the end are the same, shrunk to whole words, so a changed
 * word is replaced whole rather than patched letter by letter.
 */
export function changedWords(
  old: PMNode[],
  next: PMNode[],
  same: (a: PMNode, b: PMNode) => boolean,
): { prefix: number; suffix: number } {
  let prefix = 0
  while (prefix < old.length && prefix < next.length && same(old[prefix], next[prefix])) prefix++
  while (prefix > 0 && isWord(next[prefix - 1]) && (isWord(next[prefix]) || isWord(old[prefix])))
    prefix--
  let suffix = 0
  while (
    suffix < old.length - prefix &&
    suffix < next.length - prefix &&
    same(old[old.length - 1 - suffix], next[next.length - 1 - suffix])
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
