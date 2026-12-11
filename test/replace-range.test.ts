import { ElementIdGenerator, IdList, type ElementId } from "articulated"
import { describe, expect, it } from "vitest"

import {
  applyReplaceRange,
  findReplaceRange,
  generateReplaceRange,
  type ReplaceRange,
} from "../src"

type Mode = "forwards" | "backwards"
type RangeType = ReplaceRange["type"]

const MODES: Mode[] = ["forwards", "backwards"]
const TYPES: RangeType[] = ["insert", "delete", "replace"]

/** "a3" -> { bunchId: "a", counter: 3 }. Bunch ids may contain anything but a trailing digit run. */
function id(label: string): ElementId {
  const match = /^(.*?)(\d+)$/.exec(label)
  if (!match) throw new Error(`Bad label: ${label}`)
  return { bunchId: match[1], counter: Number(match[2]) }
}

function label(elementId: ElementId): string {
  return `${elementId.bunchId}${elementId.counter}`
}

/** a0 through a<n - 1>. */
function list(n: number): IdList {
  return IdList.new().insertAfter(null, id("a0"), n)
}

/** Present ids, in order. */
function labels(idList: IdList): string[] {
  return [...idList].map(label)
}

/** Every known id, in order, with deleted ones in parentheses. */
function state(idList: IdList): string[] {
  return [...idList.valuesWithIsDeleted()].map(({ id, isDeleted }) =>
    isDeleted ? `(${label(id)})` : label(id),
  )
}

/** Generated ids are n0, n1, ... (all generateReplaceRange calls make a fresh bunch). */
function newIdGen(): ElementIdGenerator {
  return new ElementIdGenerator(() => "n")
}

function news(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `n${i}`)
}

function typeOf(from: number, to: number, sliceSize: number): RangeType {
  if (from < to) return sliceSize > 0 ? "replace" : "delete"
  return "insert"
}

/**
 * known (a0) a1 (a2) a3 a4 (x0) x1 a5 a6 (a7): tombstones at both ends, in the middle,
 * and inside a second bunch.
 */
function tombstonedList(): IdList {
  return list(8)
    .insertAfter(id("a4"), id("x0"), 2)
    .delete(id("a0"))
    .delete(id("a2"))
    .delete(id("x0"))
    .delete(id("a7"))
}

function* allEdits(idList: IdList, type: RangeType) {
  const n = idList.length
  for (let from = 0; from <= n; from++) {
    for (let to = from; to <= n; to++) {
      for (const sliceSize of [0, 1, 3]) {
        if (from === to && sliceSize === 0) continue
        if (typeOf(from, to, sliceSize) !== type) continue
        yield { from, to, sliceSize }
      }
    }
  }
}

describe("generateReplaceRange", () => {
  // Base list for every case: a0 a1 a2 a3 a4 a5.

  it("insert, forwards: anchors to the id before the insertion", () => {
    const [idList, range] = generateReplaceRange(2, 2, 2, "forwards", list(6), newIdGen())

    expect(range).toEqual({ type: "insert", anchorId: id("a1"), newId: id("n0") })
    expect(state(idList)).toEqual(["a0", "a1", "n0", "n1", "a2", "a3", "a4", "a5"])
  })

  it("insert, forwards, at the start: anchors to null", () => {
    const [idList, range] = generateReplaceRange(0, 0, 1, "forwards", list(3), newIdGen())

    expect(range).toEqual({ type: "insert", anchorId: null, newId: id("n0") })
    expect(state(idList)).toEqual(["n0", "a0", "a1", "a2"])
  })

  it("insert, backwards: anchors to the id after the insertion", () => {
    const [idList, range] = generateReplaceRange(2, 2, 2, "backwards", list(6), newIdGen())

    expect(range).toEqual({ type: "insert", anchorId: id("a2"), newId: id("n0") })
    expect(state(idList)).toEqual(["a0", "a1", "n0", "n1", "a2", "a3", "a4", "a5"])
  })

  it("insert, backwards, at the end: anchors to null", () => {
    const [idList, range] = generateReplaceRange(3, 3, 1, "backwards", list(3), newIdGen())

    expect(range).toEqual({ type: "insert", anchorId: null, newId: id("n0") })
    expect(state(idList)).toEqual(["a0", "a1", "a2", "n0"])
  })

  it("insert next to tombstones: forwards hugs the left id, backwards hugs the right id", () => {
    const base = list(4).delete(id("a1")).delete(id("a2"))

    const [fwd] = generateReplaceRange(1, 1, 1, "forwards", base, newIdGen())
    const [bwd] = generateReplaceRange(1, 1, 1, "backwards", base, newIdGen())

    expect(state(fwd)).toEqual(["a0", "n0", "(a1)", "(a2)", "a3"])
    expect(state(bwd)).toEqual(["a0", "(a1)", "(a2)", "n0", "a3"])
  })

  it("delete, forwards: anchor is the first deleted id, head the last", () => {
    const [idList, range] = generateReplaceRange(1, 4, 0, "forwards", list(6), newIdGen())

    expect(range).toEqual({ type: "delete", anchorId: id("a1"), headInclId: id("a3") })
    expect(state(idList)).toEqual(["a0", "(a1)", "(a2)", "(a3)", "a4", "a5"])
  })

  it("delete, backwards: anchor is the last deleted id, head the first", () => {
    const [idList, range] = generateReplaceRange(1, 4, 0, "backwards", list(6), newIdGen())

    expect(range).toEqual({ type: "delete", anchorId: id("a3"), headInclId: id("a1") })
    expect(state(idList)).toEqual(["a0", "(a1)", "(a2)", "(a3)", "a4", "a5"])
  })

  it.each(MODES)("delete, %s, single char: headInclId is anchorId", (mode) => {
    const [idList, range] = generateReplaceRange(2, 3, 0, mode, list(6), newIdGen())

    expect(range).toEqual({ type: "delete", anchorId: id("a2"), headInclId: id("a2") })
    expect(state(idList)).toEqual(["a0", "a1", "(a2)", "a3", "a4", "a5"])
  })

  it("replace, forwards: new ids go after the last deleted id", () => {
    const [idList, range] = generateReplaceRange(1, 4, 2, "forwards", list(6), newIdGen())

    expect(range).toEqual({
      type: "replace",
      anchorId: id("a1"),
      headInclId: id("a3"),
      newId: id("n0"),
    })
    expect(state(idList)).toEqual(["a0", "(a1)", "(a2)", "(a3)", "n0", "n1", "a4", "a5"])
  })

  it("replace, backwards: new ids go before the first deleted id", () => {
    const [idList, range] = generateReplaceRange(1, 4, 2, "backwards", list(6), newIdGen())

    expect(range).toEqual({
      type: "replace",
      anchorId: id("a3"),
      headInclId: id("a1"),
      newId: id("n0"),
    })
    expect(state(idList)).toEqual(["a0", "n0", "n1", "(a1)", "(a2)", "(a3)", "a4", "a5"])
  })

  it.each(MODES)("replace, %s, single char: headInclId equals anchorId", (mode) => {
    const [, range] = generateReplaceRange(2, 3, 1, mode, list(6), newIdGen())

    expect(range).toEqual({
      type: "replace",
      anchorId: id("a2"),
      headInclId: id("a2"),
      newId: id("n0"),
    })
  })

  it("forwards replace extends the generator's own bunch", () => {
    const idGen = newIdGen()
    const [afterFirst] = generateReplaceRange(1, 1, 2, "forwards", list(4), idGen)
    // Replace n1 (the last id of our own bunch).
    const [, range] = generateReplaceRange(2, 3, 1, "forwards", afterFirst, idGen)

    expect(range).toMatchObject({ type: "replace", headInclId: id("n1"), newId: id("n2") })
  })
})

describe("on the same state", () => {
  const bases = { fresh: () => list(5), tombstoned: tombstonedList }

  describe.each(MODES)("%s", (mode) => {
    describe.each(TYPES)("%s", (type) => {
      it.each(Object.keys(bases) as (keyof typeof bases)[])(
        "findReplaceRange inverts generateReplaceRange (%s list)",
        (baseName) => {
          const base = bases[baseName]()
          for (const { from, to, sliceSize } of allEdits(base, type)) {
            const [, range] = generateReplaceRange(from, to, sliceSize, mode, base, newIdGen())

            expect(range.type).toBe(type)
            expect(
              findReplaceRange(range, mode, base),
              JSON.stringify({ from, to, sliceSize }),
            ).toEqual([from, to])
          }
        },
      )

      it.each(Object.keys(bases) as (keyof typeof bases)[])(
        "applyReplaceRange matches generateReplaceRange (%s list)",
        (baseName) => {
          const base = bases[baseName]()
          for (const { from, to, sliceSize } of allEdits(base, type)) {
            const [generated, range] = generateReplaceRange(
              from,
              to,
              sliceSize,
              mode,
              base,
              newIdGen(),
            )
            const applied = applyReplaceRange(range, from, to, sliceSize, mode, true, base)

            expect(state(applied), JSON.stringify({ from, to, sliceSize })).toEqual(
              state(generated),
            )
          }
        },
      )

      it.each(Object.keys(bases) as (keyof typeof bases)[])(
        "unsuccessful applyReplaceRange keeps the range, and knows the new ids as tombstones (%s list)",
        (baseName) => {
          const base = bases[baseName]()
          for (const { from, to, sliceSize } of allEdits(base, type)) {
            const [generated, range] = generateReplaceRange(
              from,
              to,
              sliceSize,
              mode,
              base,
              newIdGen(),
            )
            const applied = applyReplaceRange(range, from, to, sliceSize, mode, false, base)

            // The same known ids as on success, but only the base's ids are present.
            const present = new Set(labels(base))
            const expected = state(generated).map((l) => {
              const bare = l.replace(/[()]/g, "")
              return present.has(bare) ? bare : `(${bare})`
            })
            expect(state(applied), JSON.stringify({ from, to, sliceSize })).toEqual(expected)
          }
        },
      )
    })
  })
})

describe("on future states", () => {
  /**
   * Generates a replacement on a0..a5, applies `future` to the original list (standing in
   * for later edits, local or remote), then locates and applies the replacement there.
   */
  function replay(
    edit: { from: number; to: number; sliceSize: number; mode: Mode },
    future: (base: IdList) => IdList,
  ) {
    const { from, to, sliceSize, mode } = edit
    const base = list(6)
    const [, range] = generateReplaceRange(from, to, sliceSize, mode, base, newIdGen())
    const futureList = future(base)
    const found = findReplaceRange(range, mode, futureList)
    const result = applyReplaceRange(range, ...found, sliceSize, mode, true, futureList)

    // The ProseMirror step [from, to) -> slice must agree with the IdList update.
    const spliced = labels(futureList)
    spliced.splice(found[0], found[1] - found[0], ...news(sliceSize))
    expect(labels(result), "IdList agrees with the spliced positions").toEqual(spliced)

    return { found, labels: labels(result) }
  }

  const insertAfter =
    (before: string | null, x = "x0") =>
    (l: IdList) =>
      l.insertAfter(before === null ? null : id(before), id(x))
  const insertBefore =
    (after: string | null, x = "x0") =>
    (l: IdList) =>
      l.insertBefore(after === null ? null : id(after), id(x))
  const del =
    (...ids: string[]) =>
    (l: IdList) =>
      ids.reduce((acc, i) => acc.delete(id(i)), l)
  const seq =
    (...fs: ((l: IdList) => IdList)[]) =>
    (l: IdList) =>
      fs.reduce((acc, f) => f(acc), l)

  type Case = [name: string, future: (l: IdList) => IdList, found: [number, number], result: string]

  describe("insert, forwards (a1 | a2, anchor a1)", () => {
    const edit = { from: 2, to: 2, sliceSize: 2, mode: "forwards" as const }
    const cases: Case[] = [
      ["no change", (l) => l, [2, 2], "a0 a1 n0 n1 a2 a3 a4 a5"],
      ["insertion before the anchor", insertAfter("a0"), [3, 3], "a0 x0 a1 n0 n1 a2 a3 a4 a5"],
      ["insertion right after the anchor", insertAfter("a1"), [2, 2], "a0 a1 n0 n1 x0 a2 a3 a4 a5"],
      [
        "insertion after the right neighbor",
        insertAfter("a2"),
        [2, 2],
        "a0 a1 n0 n1 a2 x0 a3 a4 a5",
      ],
      ["anchor deleted", del("a1"), [1, 1], "a0 n0 n1 a2 a3 a4 a5"],
      ["right neighbor deleted", del("a2"), [2, 2], "a0 a1 n0 n1 a3 a4 a5"],
      ["both neighbors deleted", del("a1", "a2"), [1, 1], "a0 n0 n1 a3 a4 a5"],
      [
        "anchor deleted, with an insertion right after it",
        seq(insertAfter("a1"), del("a1")),
        [1, 1],
        "a0 n0 n1 x0 a2 a3 a4 a5",
      ],
      ["everything before deleted", del("a0", "a1"), [0, 0], "n0 n1 a2 a3 a4 a5"],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })

    it.each<Case>([
      ["no change", (l) => l, [0, 0], "n0 n1 a0 a1"],
      ["insertion at the start", insertAfter(null), [0, 0], "n0 n1 x0 a0 a1"],
      ["first id deleted", del("a0"), [0, 0], "n0 n1 a1"],
    ])("at the start (null anchor): %s", (_, future, found, result) => {
      const r = replay({ ...edit, from: 0, to: 0 }, future)
      expect(r).toEqual({ found, labels: result.split(" ").concat("a2 a3 a4 a5".split(" ")) })
    })
  })

  describe("insert, backwards (a1 | a2, anchor a2)", () => {
    const edit = { from: 2, to: 2, sliceSize: 2, mode: "backwards" as const }
    const cases: Case[] = [
      ["no change", (l) => l, [2, 2], "a0 a1 n0 n1 a2 a3 a4 a5"],
      [
        "insertion right before the anchor",
        insertBefore("a2"),
        [3, 3],
        "a0 a1 x0 n0 n1 a2 a3 a4 a5",
      ],
      ["insertion after the anchor", insertAfter("a2"), [2, 2], "a0 a1 n0 n1 a2 x0 a3 a4 a5"],
      [
        "insertion before the left neighbor",
        insertBefore("a1"),
        [3, 3],
        "a0 x0 a1 n0 n1 a2 a3 a4 a5",
      ],
      ["anchor deleted", del("a2"), [2, 2], "a0 a1 n0 n1 a3 a4 a5"],
      ["left neighbor deleted", del("a1"), [1, 1], "a0 n0 n1 a2 a3 a4 a5"],
      ["both neighbors deleted", del("a1", "a2"), [1, 1], "a0 n0 n1 a3 a4 a5"],
      [
        "anchor deleted, with an insertion right before it",
        seq(insertBefore("a2"), del("a2")),
        [3, 3],
        "a0 a1 x0 n0 n1 a3 a4 a5",
      ],
      ["everything after deleted", del("a2", "a3", "a4", "a5"), [2, 2], "a0 a1 n0 n1"],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })

    it.each<Case>([
      ["no change", (l) => l, [6, 6], "a5 n0 n1"],
      ["insertion at the end", insertBefore(null), [7, 7], "a5 x0 n0 n1"],
      ["last id deleted", del("a5"), [5, 5], "n0 n1"],
    ])("at the end (null anchor): %s", (_, future, found, result) => {
      const r = replay({ ...edit, from: 6, to: 6 }, future)
      expect(r.found).toEqual(found)
      expect(r.labels.slice(-result.split(" ").length)).toEqual(result.split(" "))
    })
  })

  // Closed-interval semantics are the same in both modes: the range is [a1, a3] in id order.
  describe.each(MODES)("delete, %s (a1..a3)", (mode) => {
    const edit = { from: 1, to: 4, sliceSize: 0, mode }
    const cases: Case[] = [
      ["no change", (l) => l, [1, 4], "a0 a4 a5"],
      ["insertion just outside the start", insertBefore("a1"), [2, 5], "a0 x0 a4 a5"],
      ["insertion just inside the start", insertAfter("a1"), [1, 5], "a0 a4 a5"],
      ["insertion in the middle", insertAfter("a2"), [1, 5], "a0 a4 a5"],
      ["insertion just inside the end", insertBefore("a3"), [1, 5], "a0 a4 a5"],
      ["insertion just outside the end", insertAfter("a3"), [1, 4], "a0 x0 a4 a5"],
      ["start deleted", del("a1"), [1, 3], "a0 a4 a5"],
      ["end deleted", del("a3"), [1, 3], "a0 a4 a5"],
      ["middle deleted", del("a2"), [1, 3], "a0 a4 a5"],
      ["outside neighbors deleted", del("a0", "a4"), [0, 3], "a5"],
      ["whole range already deleted", del("a1", "a2", "a3"), [1, 1], "a0 a4 a5"],
      [
        "whole range already deleted, with an insertion in the middle",
        seq(insertAfter("a2"), del("a1", "a2", "a3")),
        [1, 2],
        "a0 a4 a5",
      ],
      [
        "whole range already deleted, with insertions just outside",
        seq(insertBefore("a1", "x0"), insertAfter("a3", "y0"), del("a1", "a2", "a3")),
        [2, 2],
        "a0 x0 y0 a4 a5",
      ],
      [
        "start deleted, with an insertion just inside it",
        seq(insertAfter("a1"), del("a1")),
        [1, 4],
        "a0 a4 a5",
      ],
      [
        "start deleted, with an insertion just outside it",
        seq(insertBefore("a1"), del("a1")),
        [2, 4],
        "a0 x0 a4 a5",
      ],
      [
        "end deleted, with an insertion just outside it",
        seq(insertAfter("a3"), del("a3")),
        [1, 3],
        "a0 x0 a4 a5",
      ],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })
  })

  describe.each(MODES)("delete, %s, single char (a2)", (mode) => {
    const edit = { from: 2, to: 3, sliceSize: 0, mode }
    const cases: Case[] = [
      ["no change", (l) => l, [2, 3], "a0 a1 a3 a4 a5"],
      ["insertion just before", insertBefore("a2"), [3, 4], "a0 a1 x0 a3 a4 a5"],
      ["insertion just after", insertAfter("a2"), [2, 3], "a0 a1 x0 a3 a4 a5"],
      ["already deleted", del("a2"), [2, 2], "a0 a1 a3 a4 a5"],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })
  })

  describe("replace, forwards (a1..a3, new ids after a3)", () => {
    const edit = { from: 1, to: 4, sliceSize: 2, mode: "forwards" as const }
    const cases: Case[] = [
      ["no change", (l) => l, [1, 4], "a0 n0 n1 a4 a5"],
      ["insertion just outside the start", insertBefore("a1"), [2, 5], "a0 x0 n0 n1 a4 a5"],
      ["insertion just inside the start", insertAfter("a1"), [1, 5], "a0 n0 n1 a4 a5"],
      ["insertion just inside the end", insertBefore("a3"), [1, 5], "a0 n0 n1 a4 a5"],
      ["insertion just outside the end", insertAfter("a3"), [1, 4], "a0 n0 n1 x0 a4 a5"],
      ["start deleted", del("a1"), [1, 3], "a0 n0 n1 a4 a5"],
      ["end deleted", del("a3"), [1, 3], "a0 n0 n1 a4 a5"],
      ["outside neighbors deleted", del("a0", "a4"), [0, 3], "n0 n1 a5"],
      ["whole range already deleted", del("a1", "a2", "a3"), [1, 1], "a0 n0 n1 a4 a5"],
      [
        "whole range already deleted, with an insertion just outside the start",
        seq(insertBefore("a1"), del("a1", "a2", "a3")),
        [2, 2],
        "a0 x0 n0 n1 a4 a5",
      ],
      [
        "whole range already deleted, with an insertion just outside the end",
        seq(insertAfter("a3"), del("a1", "a2", "a3")),
        [1, 1],
        "a0 n0 n1 x0 a4 a5",
      ],
      [
        "end deleted, with an insertion just outside it",
        seq(insertAfter("a3"), del("a3")),
        [1, 3],
        "a0 n0 n1 x0 a4 a5",
      ],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })
  })

  describe("replace, backwards (a1..a3, new ids before a1)", () => {
    const edit = { from: 1, to: 4, sliceSize: 2, mode: "backwards" as const }
    const cases: Case[] = [
      ["no change", (l) => l, [1, 4], "a0 n0 n1 a4 a5"],
      ["insertion just outside the start", insertBefore("a1"), [2, 5], "a0 x0 n0 n1 a4 a5"],
      ["insertion just inside the start", insertAfter("a1"), [1, 5], "a0 n0 n1 a4 a5"],
      ["insertion just inside the end", insertBefore("a3"), [1, 5], "a0 n0 n1 a4 a5"],
      ["insertion just outside the end", insertAfter("a3"), [1, 4], "a0 n0 n1 x0 a4 a5"],
      ["start deleted", del("a1"), [1, 3], "a0 n0 n1 a4 a5"],
      ["end deleted", del("a3"), [1, 3], "a0 n0 n1 a4 a5"],
      ["outside neighbors deleted", del("a0", "a4"), [0, 3], "n0 n1 a5"],
      ["whole range already deleted", del("a1", "a2", "a3"), [1, 1], "a0 n0 n1 a4 a5"],
      [
        "whole range already deleted, with an insertion just outside the start",
        seq(insertBefore("a1"), del("a1", "a2", "a3")),
        [2, 2],
        "a0 x0 n0 n1 a4 a5",
      ],
      [
        "whole range already deleted, with an insertion just outside the end",
        seq(insertAfter("a3"), del("a1", "a2", "a3")),
        [1, 1],
        "a0 n0 n1 x0 a4 a5",
      ],
      [
        "start deleted, with an insertion just outside it",
        seq(insertBefore("a1"), del("a1")),
        [2, 4],
        "a0 x0 n0 n1 a4 a5",
      ],
    ]
    it.each(cases)("%s", (_, future, found, result) => {
      expect(replay(edit, future)).toEqual({ found, labels: result.split(" ") })
    })
  })

  it.each(MODES)("unsuccessful replace, %s: keeps the range and tombstones the new ids", (mode) => {
    const base = list(6)
    const [, range] = generateReplaceRange(1, 4, 2, mode, base, newIdGen())
    const future = base.insertAfter(id("a2"), id("x0")).delete(id("a1"))
    const [from, to] = findReplaceRange(range, mode, future)
    const result = applyReplaceRange(range, from, to, 2, mode, false, future)

    expect(labels(result)).toEqual(labels(future))
    expect(result.isKnown(id("n0")) && result.isKnown(id("n1"))).toBe(true)
  })

  describe("randomized", () => {
    /** mulberry32 */
    function rng(seed: number) {
      return () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    /** Random inserts (next to any known id, including tombstones) and deletes. */
    function randomEdits(l: IdList, rand: () => number, count: number, bunchPrefix: string) {
      const int = (n: number) => Math.floor(rand() * n)
      for (let i = 0; i < count; i++) {
        if (l.length > 0 && rand() < 0.4) {
          const from = int(l.length)
          l = l.deleteRange(from, from + 1 + int(Math.min(3, l.length - from)))
        } else {
          const known = l.knownIds.length
          const refIndex = int(known + 1)
          const ref = refIndex === known ? null : l.knownIds.at(refIndex)
          const newId = { bunchId: `${bunchPrefix}${i}.`, counter: 0 }
          const n = 1 + int(3)
          l = rand() < 0.5 ? l.insertAfter(ref, newId, n) : l.insertBefore(ref, newId, n)
        }
      }
      return l
    }

    function knownIndex(l: IdList, elementId: ElementId) {
      return l.knownIds.indexOf(elementId)
    }

    it.each(MODES)("%s: the IdList update agrees with the spliced positions", (mode) => {
      const rand = rng(mode === "forwards" ? 1 : 2)
      const int = (n: number) => Math.floor(rand() * n)

      for (let trial = 0; trial < 3000; trial++) {
        const base = randomEdits(list(8), rand, int(6), "b")
        const n = base.length
        const from = int(n + 1)
        const to = from + int(n - from + 1)
        const sliceSize = from === to ? 1 + int(3) : int(3)
        const ctx = JSON.stringify({ trial, from, to, sliceSize, base: state(base) })

        const [, range] = generateReplaceRange(from, to, sliceSize, mode, base, newIdGen())
        const future = randomEdits(base, rand, 1 + int(6), "f")
        const [f, t] = findReplaceRange(range, mode, future)
        const result = applyReplaceRange(range, f, t, sliceSize, mode, true, future)

        // Splice agreement.
        const spliced = labels(future)
        spliced.splice(f, t - f, ...news(sliceSize))
        expect(labels(result), ctx).toEqual(spliced)

        // Deleted exactly the present ids within the closed interval [anchor, head], in id order.
        if (range.type !== "insert") {
          const ends = [range.anchorId, range.headInclId].map((e) => knownIndex(future, e))
          const lo = Math.min(...ends)
          const hi = Math.max(...ends)
          const expectedDeleted = [...future]
            .filter((e) => {
              const k = knownIndex(future, e)
              return lo <= k && k <= hi
            })
            .map(label)
          expect(labels(future).slice(f, t), ctx).toEqual(expectedDeleted)
        }

        // New ids sit directly beside their reference id in id order.
        if (range.type !== "delete") {
          const ref = range.type === "insert" ? range.anchorId : range.headInclId
          const newIndex = knownIndex(result, range.newId)
          if (mode === "forwards") {
            expect(newIndex, ctx).toBe(ref === null ? 0 : knownIndex(result, ref) + 1)
          } else {
            expect(newIndex + sliceSize, ctx).toBe(
              ref === null ? result.knownIds.length : knownIndex(result, ref),
            )
          }
        }
      }
    })
  })
})
