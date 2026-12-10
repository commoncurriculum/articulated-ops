import { type Fragment, Mark, type Node as PMNode, type Schema } from "prosemirror-model"

import { deepEqual } from "./attrs"
import { GRAPHEMES } from "./text"

const WORD = /[\p{L}\p{N}_'\u2019]/u
const MAX_DIFF_DISTANCE = 256

export interface ReplaceHunk {
  from: number
  to: number
  middle: PMNode[]
  /** The units of `old` replaced. */
  replaced: PMNode[]
  /** The unit of `old` just before the replaced range, or else just after it. */
  beside: PMNode | undefined
}

export interface MarkSpan {
  from: number
  to: number
  mark: Mark
}

export interface InlineDiff {
  replaces: ReplaceHunk[]
  removes: MarkSpan[]
  adds: MarkSpan[]
}

type Token =
  | { kind: "word" | "sep"; from: number; to: number; text: string; nodes: PMNode[] }
  | { kind: "node"; from: number; to: number; node: PMNode; nodes: readonly [PMNode] }

interface MatchRun {
  oldStart: number
  oldEnd: number
  nextStart: number
  nextEnd: number
}

/**
 * Multi-hunk word-level inline diff with per-mark adds/removes on kept words and inline nodes;
 * returns null when nothing differs.
 */
export function diffInline(
  old: Fragment,
  next: Fragment,
  { compareMarks }: { compareMarks: boolean },
): InlineDiff | null {
  const oldTokens = tokenize(old)
  const nextTokens = tokenize(next)
  const matches = matchTokens(oldTokens, nextTokens, compareMarks)
  const runs = coalesceRuns(toRuns(matches), oldTokens, nextTokens.length)

  const replaces: ReplaceHunk[] = []
  const removes: MarkSpan[] = []
  const adds: MarkSpan[] = []

  let oldCursor = 0
  let nextCursor = 0

  const pushGap = (oldEnd: number, nextEnd: number) => {
    if (oldCursor === oldEnd && nextCursor === nextEnd) return
    const from = oldCursor < oldTokens.length ? oldTokens[oldCursor]!.from : old.size
    const to = oldCursor === oldEnd ? from : oldTokens[oldEnd - 1]!.to
    replaces.push({
      from,
      to,
      middle: nextTokens.slice(nextCursor, nextEnd).flatMap((token) => token.nodes),
      replaced: oldTokens.slice(oldCursor, oldEnd).flatMap((token) => token.nodes),
      beside: oldTokens[oldCursor - 1]?.nodes.at(-1) ?? oldTokens[oldEnd]?.nodes[0],
    })
  }

  for (const run of runs) {
    pushGap(run.oldStart, run.nextStart)
    if (compareMarks) {
      for (let i = 0; i < run.oldEnd - run.oldStart; i++) {
        diffTokenMarks(oldTokens[run.oldStart + i]!, nextTokens[run.nextStart + i]!, removes, adds)
      }
    }
    oldCursor = run.oldEnd
    nextCursor = run.nextEnd
  }
  pushGap(oldTokens.length, nextTokens.length)

  if (replaces.length === 0 && removes.length === 0 && adds.length === 0) {
    return null
  }
  return { replaces, removes, adds }
}

/** Words (including across mark splits), individual non-word graphemes, and inline nodes. */
function tokenize(content: Fragment): Token[] {
  const tokens: Token[] = []
  let wordFrom = 0
  let wordTo = 0
  let wordText = ""
  let wordRuns: { text: string; marks: readonly Mark[]; schema: Schema }[] = []

  const flushWord = () => {
    if (wordRuns.length === 0) return
    tokens.push({
      kind: "word",
      from: wordFrom,
      to: wordTo,
      text: wordText,
      nodes: wordRuns.map((run) => run.schema.text(run.text, run.marks)),
    })
    wordText = ""
    wordRuns = []
  }

  content.forEach((child, offset) => {
    if (!child.isText) {
      flushWord()
      tokens.push({
        kind: "node",
        from: offset,
        to: offset + child.nodeSize,
        node: child,
        nodes: [child],
      })
      return
    }
    const schema = child.type.schema
    for (const { index, segment } of GRAPHEMES.segment(child.text!)) {
      const from = offset + index
      const to = from + segment.length
      if (WORD.test(segment)) {
        if (wordRuns.length === 0) wordFrom = from
        wordTo = to
        wordText += segment
        const last = wordRuns.at(-1)
        if (last && Mark.sameSet(last.marks, child.marks)) {
          last.text += segment
        } else {
          wordRuns.push({ text: segment, marks: child.marks, schema })
        }
      } else {
        flushWord()
        tokens.push({
          kind: "sep",
          from,
          to,
          text: segment,
          nodes: [schema.text(segment, child.marks)],
        })
      }
    }
  })

  flushWord()
  return tokens
}

function sameContent(a: Token, b: Token): boolean {
  if (a.kind === "node" && b.kind === "node") {
    if (a.node.isLeaf && b.node.isLeaf) {
      return a.node.type === b.node.type && deepEqual(a.node.attrs, b.node.attrs)
    }
    return a.node.eq(b.node)
  }
  return a.kind !== "node" && b.kind !== "node" && a.kind === b.kind && a.text === b.text
}

function sameExact(a: Token, b: Token, compareMarks: boolean): boolean {
  if (!sameContent(a, b)) return false
  if (!compareMarks) return true
  return a.nodes.length === b.nodes.length && a.nodes.every((node, i) => node.eq(b.nodes[i]!))
}

function matchTokens(
  oldTokens: readonly Token[],
  nextTokens: readonly Token[],
  compareMarks: boolean,
): [number, number][] {
  let prefix = 0
  while (
    prefix < oldTokens.length &&
    prefix < nextTokens.length &&
    sameExact(oldTokens[prefix]!, nextTokens[prefix]!, compareMarks)
  ) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < oldTokens.length - prefix &&
    suffix < nextTokens.length - prefix &&
    sameExact(
      oldTokens[oldTokens.length - 1 - suffix]!,
      nextTokens[nextTokens.length - 1 - suffix]!,
      compareMarks,
    )
  ) {
    suffix++
  }

  const matches: [number, number][] = []
  for (let i = 0; i < prefix; i++) matches.push([i, i])

  const oldMid = oldTokens.slice(prefix, oldTokens.length - suffix)
  const nextMid = nextTokens.slice(prefix, nextTokens.length - suffix)
  if (oldMid.length > 0 && nextMid.length > 0) {
    for (const [oi, ni] of myersMatches(oldMid, nextMid)) {
      matches.push([prefix + oi, prefix + ni])
    }
  }

  for (let i = 0; i < suffix; i++) {
    matches.push([oldTokens.length - suffix + i, nextTokens.length - suffix + i])
  }
  return matches
}

function myersMatches(oldMid: readonly Token[], nextMid: readonly Token[]): [number, number][] {
  const n = oldMid.length
  const m = nextMid.length
  const limit = Math.min(n + m, MAX_DIFF_DISTANCE)
  const offset = limit
  const v = new Int32Array(2 * limit + 1)
  v[1 + offset] = 0
  const trace: Int32Array[] = []

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)
          ? v[k + 1 + offset]!
          : v[k - 1 + offset]! + 1
      let y = x - k
      while (x < n && y < m && sameContent(oldMid[x]!, nextMid[y]!)) {
        x++
        y++
      }
      v[k + offset] = x
      if (x === n && y === m) return backtrackMyers(trace, d, n, m, offset)
    }
  }
  return []
}

function backtrackMyers(
  trace: readonly Int32Array[],
  distance: number,
  n: number,
  m: number,
  offset: number,
): [number, number][] {
  const reversed: [number, number][] = []
  let x = n
  let y = m
  for (let d = distance; d > 0; d--) {
    const prev = trace[d]!
    const k = x - y
    const prevK =
      k === -d || (k !== d && prev[k - 1 + offset]! < prev[k + 1 + offset]!) ? k + 1 : k - 1
    const prevX = prev[prevK + offset]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      reversed.push([x, y])
    }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    x--
    y--
    reversed.push([x, y])
  }
  return reversed.reverse()
}

function toRuns(matches: readonly [number, number][]): MatchRun[] {
  const runs: MatchRun[] = []
  for (const [oi, ni] of matches) {
    const last = runs.at(-1)
    if (last && oi === last.oldEnd && ni === last.nextEnd) {
      last.oldEnd++
      last.nextEnd++
    } else {
      runs.push({ oldStart: oi, oldEnd: oi + 1, nextStart: ni, nextEnd: ni + 1 })
    }
  }
  return runs
}

/** Drops separator-only runs strictly between two edits so nearby words replace as one hunk. */
function coalesceRuns(
  runs: readonly MatchRun[],
  oldTokens: readonly Token[],
  nextCount: number,
): MatchRun[] {
  return runs.filter((run) => {
    const interior =
      (run.oldStart > 0 || run.nextStart > 0) &&
      (run.oldEnd < oldTokens.length || run.nextEnd < nextCount)
    if (!interior) return true
    for (let i = run.oldStart; i < run.oldEnd; i++) {
      if (oldTokens[i]!.kind !== "sep") return true
    }
    return false
  })
}

function diffTokenMarks(
  oldToken: Token,
  nextToken: Token,
  removes: MarkSpan[],
  adds: MarkSpan[],
): void {
  let oi = 0
  let oOff = 0
  let ni = 0
  let nOff = 0
  let pos = oldToken.from
  while (oi < oldToken.nodes.length && ni < nextToken.nodes.length) {
    const oNode = oldToken.nodes[oi]!
    const nNode = nextToken.nodes[ni]!
    const step = Math.min(oNode.nodeSize - oOff, nNode.nodeSize - nOff)
    if (!Mark.sameSet(oNode.marks, nNode.marks)) {
      for (const mark of oNode.marks) {
        if (!mark.isInSet(nNode.marks)) pushMarkSpan(removes, pos, pos + step, mark)
      }
      for (const mark of nNode.marks) {
        if (!mark.isInSet(oNode.marks)) pushMarkSpan(adds, pos, pos + step, mark)
      }
    }
    pos += step
    oOff += step
    nOff += step
    if (oOff === oNode.nodeSize) {
      oi++
      oOff = 0
    }
    if (nOff === nNode.nodeSize) {
      ni++
      nOff = 0
    }
  }
}

function pushMarkSpan(spans: MarkSpan[], from: number, to: number, mark: Mark): void {
  const existing = spans.find((span) => span.to === from && span.mark.eq(mark))
  if (existing) existing.to = to
  else spans.push({ from, to, mark })
}
