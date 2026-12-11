import { ElementIdGenerator, IdList, type ElementId } from "articulated"
import { Fragment, Schema, Slice, type Node as PMNode } from "prosemirror-model"
import { EditorState, type Transaction } from "prosemirror-state"
import {
  AddMarkStep,
  canJoin,
  findWrapping,
  liftTarget,
  ReplaceAroundStep,
  Step,
  StepMap,
  StepResult,
} from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import {
  generateUpdates,
  replayUpdates,
  UpdateIdCountError,
  UpdateSchema,
  type ReplaceRange,
} from "../src"

type Update = typeof UpdateSchema.infer

const schema = new Schema({
  nodes: {
    doc: { content: "block+", attrs: { version: { default: 0 } } },
    paragraph: { content: "inline*", group: "block", attrs: { align: { default: null } } },
    heading: { content: "inline*", group: "block", attrs: { level: { default: 1 } } },
    blockquote: { content: "block+", group: "block" },
    image: { inline: true, group: "inline", atom: true, attrs: { src: { default: "" } } },
    text: { group: "inline" },
  },
  marks: { bold: {} },
})

const doc = (...blocks: PMNode[]) => schema.nodes.doc.create(null, blocks)
const inline = (content: (string | PMNode)[]) =>
  content.map((c) => (typeof c === "string" ? schema.text(c) : c))
const p = (...content: (string | PMNode)[]) => schema.nodes.paragraph.create(null, inline(content))
const h = (level: number, ...content: (string | PMNode)[]) =>
  schema.nodes.heading.create({ level }, inline(content))
const bq = (...blocks: PMNode[]) => schema.nodes.blockquote.create(null, blocks)
const img = () => schema.nodes.image.create({ src: "x.png" })
const bold = (text: string) => schema.text(text, [schema.marks.bold.create()])

type Mode = "forwards" | "backwards"
type Build = (tr: Transaction) => void
type State = { doc: PMNode; idList: IdList }

// ----------
// Ids and labels
// ----------

/**
 * The initial list gives position i the id o<i>. A user's generator names its bunches
 * <user>, <user>b, <user>c, ..., so user A's ids read A0, A1, Ab0, ...
 */
function initial(d: PMNode): State {
  return { doc: d, idList: IdList.new().insertAfter(null, id("o0"), d.content.size) }
}

function idGen(user: string): ElementIdGenerator {
  let bunches = 0
  return new ElementIdGenerator(() => {
    const n = bunches++
    return n === 0 ? user : user + String.fromCharCode("a".charCodeAt(0) + n)
  })
}

function id(label: string): ElementId {
  const match = /^([a-zA-Z]+)(\d+)$/.exec(label)
  if (!match) throw new Error(`Bad label: ${label}`)
  return { bunchId: match[1], counter: Number(match[2]) }
}

function label(elementId: ElementId): string {
  return `${elementId.bunchId}${elementId.counter}`
}

function labels(idList: IdList): string[] {
  return [...idList].map(label)
}

/** Every known id, in order, with deleted ones in parentheses. */
function state(idList: IdList): string[] {
  return [...idList.valuesWithIsDeleted()].map(({ id, isDeleted }) =>
    isDeleted ? `(${label(id)})` : label(id),
  )
}

function o(from: number, to: number): string[] {
  return Array.from({ length: to - from }, (_, i) => `o${from + i}`)
}

function after(elementId: ElementId, k: number): ElementId {
  return { bunchId: elementId.bunchId, counter: elementId.counter + k }
}

// ----------
// Local edits and remote application
// ----------

function edit(s: State, user: string, build: Build) {
  const tr = EditorState.create({ doc: s.doc }).tr
  build(tr)
  const [idList, updates] = generateUpdates(tr, s.idList, idGen(user), () => ({}))
  return { tr, doc: tr.doc, idList, updates }
}

/** Round-trips through JSON and UpdateSchema, since updates travel over the wire. */
function wire(updates: Update[]): Update[] {
  const json = JSON.parse(JSON.stringify(updates)) as unknown[]
  return json.map((update) => UpdateSchema.assert(update))
}

function apply(updates: Update[], s: State) {
  const tr = EditorState.create({ doc: s.doc }).tr
  const errors: { update: Update; message: string }[] = []
  const idList = replayUpdates(wire(updates), tr, s.idList, {
    onError: (error, update) => errors.push({ update, message: String(error) }),
  })
  return { tr, doc: tr.doc, idList, errors }
}

function sliceOf(update: { slice?: object }): Slice {
  return update.slice ? Slice.fromJSON(schema, update.slice) : Slice.empty
}

/** The replacements in an update that create ids, with their mode and id count. */
function insertions(update: Update): { range: ReplaceRange; mode: Mode; count: number }[] {
  const all =
    update.type === "replace"
      ? [{ range: update.range, mode: "forwards" as const, count: sliceOf(update).size }]
      : update.type === "replaceAround"
        ? [
            { range: update.leftRange, mode: "forwards" as const, count: update.insert },
            {
              range: update.rightRange,
              mode: "backwards" as const,
              count: sliceOf(update).size - update.insert,
            },
          ]
        : []
  return all.filter(
    (item): item is typeof item & { range: ReplaceRange } =>
      item.range.type !== "empty" && item.range.type !== "delete",
  )
}

function newIdOf(range: ReplaceRange): ElementId {
  if (range.type === "delete") throw new Error("delete has no new ids")
  return range.newId
}

/**
 * Applies updates one at a time, checking after each that:
 * - no replay error was reported, and the IdList matches the doc's size;
 * - the update's new ids are known, directly beside the id they reference;
 * - if its step succeeded, the new ids are present, contiguous, and hold the slice's text;
 * - if its step failed, the new ids are tombstones and the present ids are unchanged.
 *
 * Returns whether each update's step succeeded (null for updates that may skip their step).
 */
function applyChecked(updates: Update[], s: State, context = "") {
  const tr = EditorState.create({ doc: s.doc }).tr
  let idList = s.idList
  const succeeded: (boolean | null)[] = []

  for (const [i, update] of wire(updates).entries()) {
    const ctx = `${context} update ${i}: ${JSON.stringify(update)}`
    const stepsBefore = tr.steps.length
    const presentBefore = labels(idList)
    const errors: { update: Update; message: string }[] = []
    idList = replayUpdates([update], tr, idList, {
      onError: (error, update) => errors.push({ update, message: String(error) }),
    })

    expect(
      errors.map((e) => e.message),
      ctx,
    ).toEqual([])
    expect(idList.length, ctx).toBe(tr.doc.content.size)

    if (update.type !== "replace" && update.type !== "replaceAround") {
      succeeded.push(null)
      continue
    }
    const success = tr.steps.length > stepsBefore
    succeeded.push(success)

    for (const { range, mode, count } of insertions(update)) {
      const newId = newIdOf(range)
      const ref =
        range.type === "insert"
          ? range.anchorId
          : range.type === "replace"
            ? range.headInclId
            : null
      const known = idList.knownIds
      if (mode === "forwards") {
        expect(known.indexOf(newId), `${ctx}: new ids follow their reference`).toBe(
          ref === null ? 0 : known.indexOf(ref) + 1,
        )
      } else {
        expect(known.indexOf(newId) + count, `${ctx}: new ids precede their reference`).toBe(
          ref === null ? known.length : known.indexOf(ref),
        )
      }

      for (let k = 0; k < count; k++) {
        expect(idList.isKnown(after(newId, k)), ctx).toBe(true)
        expect(idList.has(after(newId, k)), ctx).toBe(success)
      }
      if (success) {
        const pos = idList.indexOf(newId)
        for (let k = 1; k < count; k++) {
          expect(idList.indexOf(after(newId, k)), `${ctx}: contiguous`).toBe(pos + k)
        }
        if (update.type === "replace") {
          const slice = sliceOf(update)
          const expectedText = slice.content.textBetween(
            slice.openStart,
            slice.content.size - slice.openEnd,
            "|",
            "*",
          )
          expect(tr.doc.textBetween(pos, pos + count, "|", "*"), ctx).toBe(expectedText)
        }
      }
    }

    if (!success) {
      expect(labels(idList), `${ctx}: a failed step leaves the present ids alone`).toEqual(
        presentBefore,
      )
    }
  }

  return { tr, doc: tr.doc, idList, succeeded }
}

/**
 * Users A and B edit the same base concurrently; A's updates are then applied on top of B's
 * state, using the IdList that generateUpdates produced for B.
 */
function concurrent(base: PMNode, a: Build, b: Build) {
  const s0 = initial(base)
  const A = edit(s0, "A", a)
  const B = edit(s0, "B", b)
  const result = applyChecked(A.updates, B)
  return { A, B, ...result }
}

/** A step outside ProseMirror's built-ins that grows the doc, which generateUpdates can't track. */
class AppendParagraphStep extends Step {
  apply(d: PMNode): StepResult {
    return StepResult.ok(d.copy(d.content.append(Fragment.from(schema.nodes.paragraph.create()))))
  }
  getMap(): StepMap {
    return StepMap.empty
  }
  invert(): Step {
    return this
  }
  map(): Step {
    return this
  }
  toJSON() {
    return { stepType: "appendParagraph" }
  }
}

function catchError(fn: () => unknown): UpdateIdCountError {
  try {
    fn()
  } catch (error) {
    return error as UpdateIdCountError
  }
  throw new Error("expected an error")
}

const wrapIn = (from: number, to: number) => (tr: Transaction) => {
  const range = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))!
  tr.wrap(range, findWrapping(range, schema.nodes.blockquote)!)
}
const liftOut = (from: number, to: number) => (tr: Transaction) => {
  const range = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))!
  tr.lift(range, liftTarget(range)!)
}

// <p>abcdef</p>: 0 <p>, 1 a, 2 b, 3 c, 4 d, 5 e, 6 f, 7 </p>
const P = () => doc(p("abcdef"))
// <p>abc</p><p>def</p>: 0 <p>, 1 a, 2 b, 3 c, 4 </p>, 5 <p>, 6 d, 7 e, 8 f, 9 </p>
const P2 = () => doc(p("abc"), p("def"))
// <bq><p>ab</p></bq>: 0 <bq>, 1 <p>, 2 a, 3 b, 4 </p>, 5 </bq>
const BQ = () => doc(bq(p("ab")))

describe("generateUpdates", () => {
  describe("replace", () => {
    it("insert: anchors to the id before the insertion", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) => tr.insertText("XY", 3))

      expect(updates).toEqual([
        {
          type: "replace",
          range: { type: "insert", anchorId: id("o2"), newId: id("A0") },
          slice: { content: [{ type: "text", text: "XY" }] },
          structure: false,
        },
      ])
      expect(state(idList)).toEqual([...o(0, 3), "A0", "A1", ...o(3, 8)])
    })

    it("insert at the start of the doc: anchors to null", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) => tr.insert(0, p("X")))

      expect(updates).toEqual([
        expect.objectContaining({ range: { type: "insert", anchorId: null, newId: id("A0") } }),
      ])
      expect(state(idList)).toEqual(["A0", "A1", "A2", ...o(0, 8)])
    })

    it("delete: closed range from the first to the last deleted id, with no slice", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) => tr.delete(2, 5))

      expect(updates).toEqual([
        {
          type: "replace",
          range: { type: "delete", anchorId: id("o2"), headInclId: id("o4") },
          structure: false,
        },
      ])
      expect(updates[0]).not.toHaveProperty("slice", expect.anything())
      expect(state(idList)).toEqual(["o0", "o1", "(o2)", "(o3)", "(o4)", ...o(5, 8)])
    })

    it("single-char delete: headInclId is anchorId", () => {
      const { updates } = edit(initial(P()), "A", (tr) => tr.delete(2, 3))

      expect(updates).toEqual([
        expect.objectContaining({
          range: { type: "delete", anchorId: id("o2"), headInclId: id("o2") },
        }),
      ])
    })

    it("replace: new ids after the last deleted id", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) => tr.insertText("X", 2, 4))

      expect(updates).toEqual([
        {
          type: "replace",
          range: { type: "replace", anchorId: id("o2"), headInclId: id("o3"), newId: id("A0") },
          slice: { content: [{ type: "text", text: "X" }] },
          structure: false,
        },
      ])
      expect(state(idList)).toEqual(["o0", "o1", "(o2)", "(o3)", "A0", ...o(4, 8)])
    })

    it("split: an open slice with structure set", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) => tr.split(3))

      expect(updates).toEqual([
        {
          type: "replace",
          range: { type: "insert", anchorId: id("o2"), newId: id("A0") },
          slice: {
            content: [
              { type: "paragraph", attrs: { align: null } },
              { type: "paragraph", attrs: { align: null } },
            ],
            openStart: 1,
            openEnd: 1,
          },
          structure: true,
        },
      ])
      expect(state(idList)).toEqual([...o(0, 3), "A0", "A1", ...o(3, 8)])
    })

    it("join: deletes the boundary tokens, with structure set", () => {
      const { idList, updates } = edit(initial(P2()), "A", (tr) => tr.join(5))

      expect(updates).toEqual([
        {
          type: "replace",
          range: { type: "delete", anchorId: id("o4"), headInclId: id("o5") },
          structure: true,
        },
      ])
      expect(labels(idList)).toEqual([...o(0, 4), ...o(6, 10)])
    })
  })

  describe("replaceAround", () => {
    it("setBlockType: replaces both tokens; the right side is generated first", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) =>
        tr.setBlockType(1, 1, schema.nodes.heading, { level: 2 }),
      )

      expect(updates).toEqual([
        {
          type: "replaceAround",
          leftRange: {
            type: "replace",
            anchorId: id("o0"),
            headInclId: id("o0"),
            newId: id("Ab0"),
          },
          rightRange: {
            type: "replace",
            anchorId: id("o7"),
            headInclId: id("o7"),
            newId: id("A0"),
          },
          slice: { content: [{ type: "heading", attrs: { level: 2 } }] },
          insert: 1,
          structure: true,
        },
      ])
      // Inside-out: the new tokens sit between the old ones.
      expect(state(idList)).toEqual(["(o0)", "Ab0", ...o(1, 7), "A0", "(o7)"])
    })

    it("wrap at the doc's edges: inserts anchored to null on both sides", () => {
      const { idList, updates } = edit(initial(P()), "A", wrapIn(1, 7))

      expect(updates).toEqual([
        {
          type: "replaceAround",
          leftRange: { type: "insert", anchorId: null, newId: id("Ab0") },
          rightRange: { type: "insert", anchorId: null, newId: id("A0") },
          slice: { content: [{ type: "blockquote" }] },
          insert: 1,
          structure: true,
        },
      ])
      expect(state(idList)).toEqual(["Ab0", ...o(0, 8), "A0"])
    })

    it("wrap mid-doc: left anchors to the id before, right to the id after", () => {
      // <p>abc</p><p>def</p><p>g</p>: wrap the middle paragraph, 5..10
      const { updates } = edit(initial(doc(p("abc"), p("def"), p("g"))), "A", wrapIn(6, 9))

      expect(updates).toEqual([
        expect.objectContaining({
          leftRange: { type: "insert", anchorId: id("o4"), newId: id("Ab0") },
          rightRange: { type: "insert", anchorId: id("o10"), newId: id("A0") },
        }),
      ])
    })

    it("lift: single-id deletes on both sides, with no slice", () => {
      const { idList, updates } = edit(initial(BQ()), "A", liftOut(2, 4))

      expect(updates).toEqual([
        {
          type: "replaceAround",
          leftRange: { type: "delete", anchorId: id("o0"), headInclId: id("o0") },
          rightRange: { type: "delete", anchorId: id("o5"), headInclId: id("o5") },
          insert: 0,
          structure: true,
        },
      ])
      expect(state(idList)).toEqual(["(o0)", ...o(1, 5), "(o5)"])
    })

    it("a step that deletes on one side and inserts on the other", () => {
      // <bq><p>ab</p></bq> -> <p>ab</p><p></p>: drop <bq>, turn </bq> into an empty paragraph.
      const step = new ReplaceAroundStep(0, 6, 1, 5, new Slice(Fragment.from(p()), 0, 0), 0, true)
      const { tr, idList, updates } = edit(initial(BQ()), "A", (tr) => {
        tr.step(step)
      })

      expect(tr.doc.eq(doc(p("ab"), p()))).toBe(true)
      expect(updates).toEqual([
        expect.objectContaining({
          leftRange: { type: "delete", anchorId: id("o0"), headInclId: id("o0") },
          rightRange: {
            type: "replace",
            anchorId: id("o5"),
            headInclId: id("o5"),
            newId: id("A0"),
          },
          insert: 0,
        }),
      ])
      expect(state(idList)).toEqual(["(o0)", ...o(1, 5), "A0", "A1", "(o5)"])
    })
  })

  describe("steps that don't change positions", () => {
    it("AddMarkStep: [fromId, toId)", () => {
      const { idList, updates } = edit(initial(P()), "A", (tr) =>
        tr.addMark(2, 5, schema.marks.bold.create()),
      )

      expect(updates).toEqual([
        {
          type: "changeMark",
          fromId: id("o2"),
          toId: id("o5"),
          mark: { type: "bold" },
          action: "add",
        },
      ])
      expect(state(idList)).toEqual(o(0, 8))
    })

    it("AddMarkStep to the end of the doc: toId is null", () => {
      const { updates } = edit(initial(P()), "A", (tr) => {
        tr.step(new AddMarkStep(0, 8, schema.marks.bold.create()))
      })

      expect(updates).toEqual([expect.objectContaining({ fromId: id("o0"), toId: null })])
    })

    it("RemoveMarkStep", () => {
      const { updates } = edit(initial(doc(p(bold("abc")))), "A", (tr) =>
        tr.removeMark(1, 3, schema.marks.bold),
      )

      expect(updates).toEqual([
        {
          type: "changeMark",
          fromId: id("o1"),
          toId: id("o3"),
          mark: { type: "bold" },
          action: "remove",
        },
      ])
    })

    it("AddNodeMarkStep and RemoveNodeMarkStep", () => {
      // <p>a<img></p>: 2 <img>
      const { updates } = edit(initial(doc(p("a", img()))), "A", (tr) => {
        tr.addNodeMark(2, schema.marks.bold.create())
        tr.removeNodeMark(2, schema.marks.bold)
      })

      expect(updates).toEqual([
        { type: "changeNodeMark", elementId: id("o2"), mark: { type: "bold" }, action: "add" },
        { type: "changeNodeMark", elementId: id("o2"), mark: { type: "bold" }, action: "remove" },
      ])
    })

    it("AttrStep", () => {
      const { updates } = edit(initial(P2()), "A", (tr) =>
        tr.setNodeAttribute(5, "align", "center"),
      )

      expect(updates).toEqual([
        { type: "nodeAttr", elementId: id("o5"), attr: "align", value: "center" },
      ])
    })

    it("DocAttrStep", () => {
      const { updates } = edit(initial(P()), "A", (tr) => tr.setDocAttribute("version", 2))

      expect(updates).toEqual([{ type: "docAttr", attr: "version", value: 2 }])
    })
  })

  describe("several steps", () => {
    it("interprets each step's positions in the doc that step applies to", () => {
      const { updates, idList } = edit(initial(P()), "A", (tr) => {
        tr.insertText("X", 1)
        tr.insertText("Y", 2)
        tr.addMark(1, 3, schema.marks.bold.create())
      })

      // Y anchors to X, and continues X's bunch.
      expect(updates).toEqual([
        expect.objectContaining({ range: { type: "insert", anchorId: id("o0"), newId: id("A0") } }),
        expect.objectContaining({ range: { type: "insert", anchorId: id("A0"), newId: id("A1") } }),
        expect.objectContaining({ type: "changeMark", fromId: id("A0"), toId: id("o1") }),
      ])
      expect(labels(idList)).toEqual(["o0", "A0", "A1", ...o(1, 8)])
    })

    it("deletes ids that an earlier step inserted", () => {
      const { updates, idList } = edit(initial(P()), "A", (tr) => {
        tr.insertText("XYZ", 2)
        tr.delete(3, 6)
      })

      expect(updates[1]).toEqual(
        expect.objectContaining({
          range: { type: "delete", anchorId: id("A1"), headInclId: id("o2") },
        }),
      )
      expect(state(idList)).toEqual(["o0", "o1", "A0", "(A1)", "(A2)", "(o2)", ...o(3, 8)])
    })
  })

  describe("errors", () => {
    it("returns the input list and no updates for an empty transaction", () => {
      const s = initial(P())
      const tr = EditorState.create({ doc: s.doc }).tr

      expect(generateUpdates(tr, s.idList, idGen("A"), () => ({}))).toEqual([s.idList, []])
    })

    it("throws when the input list doesn't match the starting doc", () => {
      const tr = EditorState.create({ doc: P() }).tr.insertText("X", 1)

      const error = catchError(() =>
        generateUpdates(tr, initial(P2()).idList, idGen("A"), () => ({})),
      )

      expect(error).toBeInstanceOf(UpdateIdCountError)
      expect(error.step).toBeUndefined()
    })

    it("throws, naming the step, when an unknown step changes the doc's size", () => {
      const step = new AppendParagraphStep()
      const tr = EditorState.create({ doc: P() }).tr.insertText("X", 1).step(step)

      const error = catchError(() =>
        generateUpdates(tr, initial(P()).idList, idGen("A"), () => ({}), {
          onUnsupportedStep: () => {},
        }),
      )

      expect(error).toBeInstanceOf(UpdateIdCountError)
      expect(error.step).toBe(step)
    })
  })
})

describe("replayUpdates on the original state", () => {
  const cases: [name: string, base: () => PMNode, build: Build][] = [
    ["insert text", P, (tr) => tr.insertText("XY", 3)],
    ["insert a block at the start", P, (tr) => tr.insert(0, p("X"))],
    ["insert a block at the end", P, (tr) => tr.insert(8, p("X"))],
    ["delete text", P, (tr) => tr.delete(2, 5)],
    ["delete one char", P, (tr) => tr.delete(2, 3)],
    ["replace text", P, (tr) => tr.insertText("XYZ", 2, 4)],
    ["replace the whole doc", P2, (tr) => tr.replaceWith(0, 10, p("X"))],
    ["split", P, (tr) => tr.split(3)],
    ["join", P2, (tr) => tr.join(5)],
    ["delete across paragraphs", P2, (tr) => tr.delete(2, 7)],
    [
      "replace across paragraphs with an open slice",
      P2,
      (tr) => tr.replace(2, 7, doc(p("XY"), p("ZW")).slice(2, 6)),
    ],
    ["setBlockType", P, (tr) => tr.setBlockType(1, 1, schema.nodes.heading, { level: 2 })],
    ["setBlockType on several blocks", P2, (tr) => tr.setBlockType(1, 9, schema.nodes.heading)],
    ["wrap", P, wrapIn(1, 7)],
    ["wrap mid-doc", () => doc(p("abc"), p("def"), p("g")), wrapIn(6, 9)],
    ["lift", BQ, liftOut(2, 4)],
    [
      "ReplaceAroundStep deleting on one side and inserting on the other",
      BQ,
      (tr) => {
        tr.step(new ReplaceAroundStep(0, 6, 1, 5, new Slice(Fragment.from(p()), 0, 0), 0, true))
      },
    ],
    ["add a mark", P, (tr) => tr.addMark(2, 5, schema.marks.bold.create())],
    [
      "add a mark to the end of the doc",
      P,
      (tr) => {
        tr.step(new AddMarkStep(0, 8, schema.marks.bold.create()))
      },
    ],
    [
      "remove a mark",
      () => doc(p("a", bold("bcd"), "e")),
      (tr) => tr.removeMark(3, 5, schema.marks.bold),
    ],
    [
      "add a node mark",
      () => doc(p("a", img())),
      (tr) => tr.addNodeMark(2, schema.marks.bold.create()),
    ],
    ["set a node attribute", P2, (tr) => tr.setNodeAttribute(5, "align", "center")],
    ["set a doc attribute", P, (tr) => tr.setDocAttribute("version", 3)],
    [
      "type, then delete part of what was typed",
      P,
      (tr) => {
        tr.insertText("XYZ", 2)
        tr.delete(3, 6)
      },
    ],
    [
      "edits at several ranges, back to front",
      P,
      (tr) => {
        tr.insertText("XY", 5, 6)
        tr.delete(3, 4)
        tr.insertText("Z", 1, 2)
      },
    ],
    [
      "wrap, type inside the wrapper, and lift back out",
      () => doc(p("ab")),
      (tr) => {
        wrapIn(1, 3)(tr)
        tr.insertText("X", 3)
        liftOut(2, 5)(tr)
      },
    ],
    [
      "mixed steps",
      P2,
      (tr) => {
        tr.addMark(1, 4, schema.marks.bold.create())
        tr.insertText("X", 2)
        tr.setNodeAttribute(6, "align", "center")
        tr.split(8)
        tr.setBlockType(1, 1, schema.nodes.heading)
        tr.setDocAttribute("version", 1)
      },
    ],
  ]

  it.each(cases)("%s", (_, base, build) => {
    const s0 = initial(base())
    const local = edit(s0, "A", build)
    expect(local.updates).toHaveLength(local.tr.steps.length)

    const remote = apply(local.updates, s0)

    expect(remote.errors).toEqual([])
    expect(remote.tr.steps).toHaveLength(local.updates.length)
    expect(remote.doc.toJSON()).toEqual(local.doc.toJSON())
    expect(state(remote.idList)).toEqual(state(local.idList))
  })
})

describe("replayUpdates on future states", () => {
  /** Runs `concurrent` and checks the final doc and that A's step(s) succeeded as expected. */
  function expectConcurrent(
    base: PMNode,
    a: Build,
    b: Build,
    expected: PMNode,
    succeeded: boolean = true,
  ) {
    const result = concurrent(base, a, b)
    expect(result.doc.toString()).toBe(expected.toString())
    expect(result.succeeded.filter((s) => s !== null)).toEqual(
      result.succeeded.filter((s) => s !== null).map(() => succeeded),
    )
    return result
  }

  describe("insert (A types X between b and c, anchored to b)", () => {
    const a: Build = (tr) => tr.insertText("X", 3)
    const cases: [string, Build, PMNode][] = [
      ["no concurrent edit", () => {}, doc(p("abXcdef"))],
      [
        "B types at the same spot: A's text goes first",
        (tr) => tr.insertText("Y", 3),
        doc(p("abXYcdef")),
      ],
      ["B types before b", (tr) => tr.insertText("Y", 2), doc(p("aYbXcdef"))],
      ["B types after c", (tr) => tr.insertText("Y", 4), doc(p("abXcYdef"))],
      ["B types at the paragraph's start", (tr) => tr.insertText("Y", 1), doc(p("YabXcdef"))],
      ["B deletes the anchor b", (tr) => tr.delete(2, 3), doc(p("aXcdef"))],
      ["B deletes c, right of the insertion", (tr) => tr.delete(3, 4), doc(p("abXdef"))],
      ["B deletes both neighbors", (tr) => tr.delete(2, 4), doc(p("aXdef"))],
      ["B deletes all the text", (tr) => tr.delete(1, 7), doc(p("X"))],
      [
        "B splits at the same spot: A's text stays left",
        (tr) => tr.split(3),
        doc(p("abX"), p("cdef")),
      ],
      ["B wraps the paragraph", wrapIn(1, 7), doc(bq(p("abXcdef")))],
      [
        "B changes the block type",
        (tr) => tr.setBlockType(1, 1, schema.nodes.heading),
        doc(h(1, "abXcdef")),
      ],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })

    it("fails, keeping its ids as tombstones, when B replaced the whole paragraph", () => {
      const { idList } = expectConcurrent(
        P(),
        a,
        (tr) => tr.replaceWith(0, 8, p("Z")),
        doc(p("Z")),
        false,
      )
      expect(state(idList)).toEqual([
        ...o(0, 3).map((l) => `(${l})`),
        "(A0)",
        ...o(3, 8).map((l) => `(${l})`),
        "B0",
        "B1",
        "B2",
      ])
    })
  })

  it("typing at a block's start is dropped when B concurrently changed that block's type", () => {
    // A anchors after <p>, which B replaced; the anchor's left side now sits outside the heading.
    const { idList } = expectConcurrent(
      P(),
      (tr) => tr.insertText("X", 1),
      (tr) => tr.setBlockType(1, 1, schema.nodes.heading),
      doc(h(1, "abcdef")),
      false,
    )
    expect(state(idList).slice(0, 3)).toEqual(["(o0)", "(A0)", "Bb0"])
  })

  it("typing at a block's end survives B changing that block's type", () => {
    expectConcurrent(
      P(),
      (tr) => tr.insertText("X", 7),
      (tr) => tr.setBlockType(1, 1, schema.nodes.heading),
      doc(h(1, "abcdefX")),
    )
  })

  describe("delete (A deletes bcd: the closed range [b, d])", () => {
    const a: Build = (tr) => tr.delete(2, 5)
    const cases: [string, Build, PMNode][] = [
      ["no concurrent edit", () => {}, doc(p("aef"))],
      ["B types in the middle: deleted too", (tr) => tr.insertText("Y", 3), doc(p("aef"))],
      ["B types just before b: kept", (tr) => tr.insertText("Y", 2), doc(p("aYef"))],
      ["B types just after d: kept", (tr) => tr.insertText("Y", 5), doc(p("aYef"))],
      ["B deletes the start b", (tr) => tr.delete(2, 3), doc(p("aef"))],
      ["B deletes the end d", (tr) => tr.delete(4, 5), doc(p("aef"))],
      ["B deletes an overlapping range", (tr) => tr.delete(4, 6), doc(p("af"))],
      ["B deletes the same range", (tr) => tr.delete(2, 5), doc(p("aef"))],
      ["B deletes everything", (tr) => tr.delete(1, 7), doc(p())],
      ["B splits inside the range: the split is deleted too", (tr) => tr.split(3), doc(p("aef"))],
      ["B splits just before b", (tr) => tr.split(2), doc(p("a"), p("ef"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })
  })

  describe("replace (A types XY over bc)", () => {
    const a: Build = (tr) => tr.insertText("XY", 2, 4)
    const cases: [string, Build, PMNode][] = [
      ["no concurrent edit", () => {}, doc(p("aXYdef"))],
      [
        "B types just after c: A's text goes first",
        (tr) => tr.insertText("Z", 4),
        doc(p("aXYZdef")),
      ],
      ["B types just before b", (tr) => tr.insertText("Z", 2), doc(p("aZXYdef"))],
      ["B types between b and c: deleted", (tr) => tr.insertText("Z", 3), doc(p("aXYdef"))],
      ["B deletes bc", (tr) => tr.delete(2, 4), doc(p("aXYdef"))],
      ["B deletes c and d", (tr) => tr.delete(3, 5), doc(p("aXYef"))],
      ["B replaces bc", (tr) => tr.insertText("Z", 2, 4), doc(p("aXYZdef"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })
  })

  describe("split (A splits between b and c)", () => {
    const a: Build = (tr) => tr.split(3)
    const cases: [string, Build, PMNode][] = [
      [
        "B types at the same spot: B's text moves right",
        (tr) => tr.insertText("Y", 3),
        doc(p("ab"), p("Ycdef")),
      ],
      ["B splits elsewhere", (tr) => tr.split(5), doc(p("ab"), p("cd"), p("ef"))],
      [
        "B splits at the same spot: an empty paragraph between",
        (tr) => tr.split(3),
        doc(p("ab"), p(), p("cdef")),
      ],
      ["B wraps the paragraph", wrapIn(1, 7), doc(bq(p("ab"), p("cdef")))],
      ["B deletes b and c", (tr) => tr.delete(2, 4), doc(p("a"), p("def"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })

    it("inside a block B turned into a heading, splits off a paragraph", () => {
      expectConcurrent(
        P(),
        a,
        (tr) => tr.setBlockType(1, 1, schema.nodes.heading),
        doc(h(1, "ab"), p("cdef")),
      )
    })
  })

  describe("join (A joins <p>abc</p><p>def</p>)", () => {
    const a: Build = (tr) => tr.join(5)
    const cases: [string, Build, PMNode][] = [
      [
        "B types at the end of the first paragraph",
        (tr) => tr.insertText("Y", 4),
        doc(p("abcYdef")),
      ],
      [
        "B types at the start of the second paragraph",
        (tr) => tr.insertText("Y", 6),
        doc(p("abcYdef")),
      ],
      ["B joins too", (tr) => tr.join(5), doc(p("abcdef"))],
      ["B deletes across the boundary", (tr) => tr.delete(3, 7), doc(p("abef"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P2(), a, b, expected)
    })

    it("fails when B inserted a paragraph between the two", () => {
      const { idList } = expectConcurrent(
        P2(),
        a,
        (tr) => tr.insert(5, p("Z")),
        doc(p("abc"), p("Z"), p("def")),
        false,
      )
      expect(labels(idList)).toEqual([...o(0, 5), "B0", "B1", "B2", ...o(5, 10)])
    })
  })

  describe("setBlockType (A turns the paragraph into an h2)", () => {
    const a: Build = (tr) => tr.setBlockType(1, 1, schema.nodes.heading, { level: 2 })
    const cases: [string, Build, PMNode][] = [
      ["B types in the middle", (tr) => tr.insertText("Y", 3), doc(h(2, "abYcdef"))],
      ["B types at the start", (tr) => tr.insertText("Y", 1), doc(h(2, "Yabcdef"))],
      ["B types at the end", (tr) => tr.insertText("Y", 7), doc(h(2, "abcdefY"))],
      ["B deletes all the text", (tr) => tr.delete(1, 7), doc(h(2))],
      ["B wraps the paragraph", wrapIn(1, 7), doc(bq(h(2, "abcdef")))],
      ["B inserts a paragraph before", (tr) => tr.insert(0, p("Z")), doc(p("Z"), h(2, "abcdef"))],
      ["B inserts a paragraph after", (tr) => tr.insert(8, p("Z")), doc(h(2, "abcdef"), p("Z"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })

    it("fails when B changed the type too (overlapping ReplaceAroundSteps); ids nest inside-out", () => {
      const { idList } = expectConcurrent(
        P(),
        a,
        (tr) => tr.setBlockType(1, 1, schema.nodes.heading, { level: 3 }),
        doc(h(3, "abcdef")),
        false,
      )
      // A's tokens wrap B's, as if A's heading were applied around B's.
      expect(state(idList)).toEqual(["(o0)", "(Ab0)", "Bb0", ...o(1, 7), "B0", "(A0)", "(o7)"])
    })

    it("fails when B split the paragraph; its ids still land beside the old tokens", () => {
      const { idList } = expectConcurrent(
        P(),
        a,
        (tr) => tr.split(3),
        doc(p("ab"), p("cdef")),
        false,
      )
      expect(state(idList)).toEqual([
        "o0",
        "(Ab0)",
        ...o(1, 3),
        "B0",
        "B1",
        ...o(3, 7),
        "(A0)",
        "o7",
      ])
    })
  })

  describe("wrap (A wraps the paragraph in a blockquote)", () => {
    const a = wrapIn(1, 7)
    const cases: [string, Build, PMNode][] = [
      ["B types inside", (tr) => tr.insertText("Y", 3), doc(bq(p("abYcdef")))],
      ["B wraps too: A's wrapper goes outside", wrapIn(1, 7), doc(bq(bq(p("abcdef"))))],
      ["B splits the paragraph", (tr) => tr.split(3), doc(bq(p("ab"), p("cdef")))],
      [
        "B appends a paragraph: it lands inside the wrapper",
        (tr) => tr.insert(8, p("Z")),
        doc(bq(p("abcdef"), p("Z"))),
      ],
      [
        "B prepends a paragraph: it lands inside the wrapper",
        (tr) => tr.insert(0, p("Z")),
        doc(bq(p("Z"), p("abcdef"))),
      ],
      [
        "B changes the block type",
        (tr) => tr.setBlockType(1, 1, schema.nodes.heading),
        doc(bq(h(1, "abcdef"))),
      ],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })

    it("mid-doc: blocks B adds right beside the wrapped one land inside the wrapper", () => {
      // <p>abc</p><p>def</p><p>g</p>: A wraps the middle paragraph; B adds a paragraph on each side of it.
      expectConcurrent(
        doc(p("abc"), p("def"), p("g")),
        wrapIn(6, 9),
        (tr) => {
          tr.insert(10, p("Y"))
          tr.insert(5, p("X"))
        },
        doc(p("abc"), bq(p("X"), p("def"), p("Y")), p("g")),
      )
    })
  })

  describe("lift (A lifts <p>ab</p> out of the blockquote)", () => {
    const a = liftOut(2, 4)
    const cases: [string, Build, PMNode][] = [
      ["B types inside", (tr) => tr.insertText("X", 3), doc(p("aXb"))],
      ["B lifts too", liftOut(2, 4), doc(p("ab"))],
      [
        "B adds a paragraph inside the blockquote: lifted too",
        (tr) => tr.insert(4, p("Z")),
        doc(p("ab"), p("Z")),
      ],
      [
        "B adds a paragraph after the blockquote",
        (tr) => tr.insert(6, p("Z")),
        doc(p("ab"), p("Z")),
      ],
      ["B wraps in another blockquote: A lifts the inner one", wrapIn(2, 4), doc(bq(p("ab")))],
      ["B splits the paragraph", (tr) => tr.split(3), doc(p("a"), p("b"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(BQ(), a, b, expected)
    })
  })

  it("wrap inside a blockquote that B concurrently lifted wraps at the top level", () => {
    // A wraps <p>ab</p> in a second blockquote, inside the first; B lifts it out of the first.
    expectConcurrent(BQ(), wrapIn(2, 4), liftOut(2, 4), doc(bq(p("ab"))))
  })

  describe("changeMark (A bolds bcd: [b, e))", () => {
    const a: Build = (tr) => tr.addMark(2, 5, schema.marks.bold.create())
    const cases: [string, Build, PMNode][] = [
      ["B types inside: bolded", (tr) => tr.insertText("Y", 3), doc(p("a", bold("bYcd"), "ef"))],
      [
        "B types just before b: not bolded",
        (tr) => tr.insertText("Y", 2),
        doc(p("aY", bold("bcd"), "ef")),
      ],
      [
        "B types just after d: bolded, since the range ends before e",
        (tr) => tr.insertText("Y", 5),
        doc(p("a", bold("bcdY"), "ef")),
      ],
      ["B deletes b", (tr) => tr.delete(2, 3), doc(p("a", bold("cd"), "ef"))],
      ["B deletes e, the exclusive end", (tr) => tr.delete(5, 6), doc(p("a", bold("bcd"), "f"))],
      ["B splits inside", (tr) => tr.split(3), doc(p("a", bold("b")), p(bold("cd"), "ef"))],
    ]
    it.each(cases)("%s", (_, b, expected) => {
      expectConcurrent(P(), a, b, expected)
    })

    it("skips the step when B deleted the whole range", () => {
      const { tr, doc: result } = concurrent(P(), a, (tr) => tr.delete(1, 7))
      expect(tr.steps).toHaveLength(0)
      expect(result.toString()).toBe(doc(p()).toString())
    })

    it("removes a mark over a range B grew", () => {
      const { doc: result } = concurrent(
        doc(p(bold("abcd"))),
        (tr) => tr.removeMark(2, 4, schema.marks.bold),
        (tr) => tr.insertText("Y", 3),
        // B's Y inherits bold, and sits inside A's range.
      )
      expect(result.toString()).toBe(doc(p(bold("a"), "bYc", bold("d"))).toString())
    })
  })

  describe("node updates", () => {
    it("nodeAttr follows its node when B shifts it", () => {
      const { doc: result } = concurrent(
        P2(),
        (tr) => tr.setNodeAttribute(5, "align", "center"),
        (tr) => tr.insert(0, p("Z")),
      )
      expect(result.child(2).attrs.align).toBe("center")
      expect(result.child(1).attrs.align).toBe(null)
    })

    it("nodeAttr is skipped when B deleted the node", () => {
      const { tr } = concurrent(
        P2(),
        (tr) => tr.setNodeAttribute(5, "align", "center"),
        (tr) => tr.delete(4, 10),
      )
      expect(tr.steps).toHaveLength(0)
    })

    it("changeNodeMark follows its node when B shifts it", () => {
      const { doc: result } = concurrent(
        doc(p("a", img())),
        (tr) => tr.addNodeMark(2, schema.marks.bold.create()),
        (tr) => tr.insertText("YY", 1),
      )
      expect(
        result
          .child(0)
          .child(1)
          .marks.map((m) => m.type.name),
      ).toEqual(["bold"])
    })

    it("changeNodeMark is skipped when B deleted the node", () => {
      const { tr } = concurrent(
        doc(p("a", img())),
        (tr) => tr.addNodeMark(2, schema.marks.bold.create()),
        (tr) => tr.delete(2, 3),
      )
      expect(tr.steps).toHaveLength(0)
    })

    it("docAttr applies regardless", () => {
      const { doc: result } = concurrent(
        P(),
        (tr) => tr.setDocAttribute("version", 7),
        (tr) => tr.replaceWith(0, 8, p("Z")),
      )
      expect(result.attrs.version).toBe(7)
    })
  })

  describe("A's several steps on a future state", () => {
    it("types a word, then bolds it", () => {
      expectConcurrent(
        P(),
        (tr) => {
          tr.insertText("XY", 3)
          tr.addMark(3, 5, schema.marks.bold.create())
        },
        (tr) => tr.insertText("Z", 1),
        doc(p("Zab", bold("XY"), "cdef")),
      )
    })

    it("wraps, types inside, and lifts back out while B edits around it", () => {
      expectConcurrent(
        doc(p("ab")),
        (tr) => {
          wrapIn(1, 3)(tr)
          tr.insertText("X", 3)
          liftOut(2, 5)(tr)
        },
        (tr) => {
          tr.insertText("Y", 1)
          tr.insert(4, p("Z"))
        },
        doc(p("YaXb"), p("Z")),
      )
    })
  })

  it("skips and reports a replace anchored to an unknown id, then applies the rest", () => {
    const s0 = initial(P())
    const { updates } = edit(s0, "A", (tr) => {
      tr.insertText("X", 3)
      tr.insertText("Y", 1)
    })
    const bad = { ...updates[0], range: { type: "insert", anchorId: id("Z0"), newId: id("A0") } }
    expect(bad.type).toBe("replace")

    const result = apply([bad as Update, updates[1]], s0)

    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].update).toEqual(bad)
    expect(result.tr.steps).toHaveLength(1)
    expect(result.doc.toString()).toBe(doc(p("Yabcdef")).toString())
    expect(result.idList.isKnown(id("A0"))).toBe(false)
    expect(result.idList.length).toBe(result.doc.content.size)
  })
})

describe("replayUpdates against every single-token edit by B", () => {
  // <p>ab</p><h1>cd</h1><bq><p>e</p></bq>: 0 <p>, 4 <h1>, 8 <bq>, 9 <p>, 10 e, 12 </bq>
  const base = () => doc(p("ab"), h(1, "cd"), bq(p("e")))

  function textPositions(d: PMNode): number[] {
    const positions: number[] = []
    d.descendants((node, pos) => {
      if (node.isTextblock) {
        for (let i = 0; i <= node.content.size; i++) positions.push(pos + 1 + i)
      }
    })
    return positions
  }

  const aEdits: [string, Build][] = [
    [
      "A types in each block",
      (tr) => {
        tr.insertText("X", 10)
        tr.insertText("X", 6)
        tr.insertText("X", 2)
      },
    ],
    ["A deletes across blocks", (tr) => tr.delete(2, 7)],
    ["A replaces across blocks", (tr) => tr.insertText("X", 2, 7)],
    ["A splits the heading", (tr) => tr.split(6)],
    ["A joins the first two blocks", (tr) => tr.join(4)],
    ["A changes the heading's type", (tr) => tr.setBlockType(5, 5, schema.nodes.paragraph)],
    ["A wraps the first two blocks", wrapIn(1, 7)],
    ["A lifts out of the blockquote", liftOut(10, 11)],
    ["A bolds across blocks", (tr) => tr.addMark(2, 7, schema.marks.bold.create())],
  ]

  const s0 = initial(base())
  const bEdits: [string, Build][] = [
    ...textPositions(s0.doc).map((pos): [string, Build] => [
      `B types at ${pos}`,
      (tr) => tr.insertText("Y", pos),
    ]),
    ...textPositions(s0.doc)
      .filter((pos) => s0.doc.resolve(pos).nodeAfter?.isText)
      .map((pos): [string, Build] => [`B deletes ${pos}`, (tr) => tr.delete(pos, pos + 1)]),
    ...textPositions(s0.doc).map((pos): [string, Build] => [
      `B splits at ${pos}`,
      (tr) => tr.split(pos),
    ]),
  ]

  it.each(aEdits)("%s", (_, a) => {
    for (const [bName, b] of bEdits) {
      const result = concurrent(base(), a, b)
      // Text-only edits by B never break A's steps.
      if (!bName.includes("splits")) {
        expect(result.succeeded.includes(false), bName).toBe(false)
      }
    }
  })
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

  function randomBase(rand: () => number): PMNode {
    const text = () => "abcdefgh".slice(0, 1 + Math.floor(rand() * 4))
    const block = (): PMNode => {
      const r = rand()
      if (r < 0.5) return p(text())
      if (r < 0.75) return h(1, text())
      return bq(p(text()), ...(rand() < 0.5 ? [p(text())] : []))
    }
    return doc(...Array.from({ length: 1 + Math.floor(rand() * 3) }, block))
  }

  /** One random edit, added to tr. Attempts that throw or don't apply are skipped. */
  function randomEdit(real: Transaction, rand: () => number) {
    const int = (n: number) => Math.floor(rand() * n)
    const tr = EditorState.create({ doc: real.doc }).tr
    const size = tr.doc.content.size
    const textPositions: number[] = []
    tr.doc.descendants((node, pos) => {
      if (node.isTextblock) {
        for (let i = 0; i <= node.content.size; i++) textPositions.push(pos + 1 + i)
      }
    })
    const pick = () => textPositions[int(textPositions.length)]
    const range = () => {
      const [x, y] = [pick(), pick()]
      return [Math.min(x, y), Math.max(x, y)] as const
    }
    const ops: (() => void)[] = [
      () => tr.insertText("XYZ".slice(0, 1 + int(3)), pick()),
      () => tr.insertText("XYZ".slice(0, 1 + int(3)), ...range()),
      () => tr.delete(...range()),
      () => {
        const [x, y] = [int(size + 1), int(size + 1)]
        tr.delete(Math.min(x, y), Math.max(x, y))
      },
      () => tr.split(pick()),
      () => {
        const pos = int(size + 1)
        if (canJoin(tr.doc, pos)) tr.join(pos)
      },
      () => {
        const type = rand() < 0.5 ? schema.nodes.heading : schema.nodes.paragraph
        tr.setBlockType(...range(), type, { level: 1 + int(3) })
      },
      () => {
        const [from, to] = range()
        const blockRange = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))
        const wrapping = blockRange && findWrapping(blockRange, schema.nodes.blockquote)
        if (wrapping) tr.wrap(blockRange, wrapping)
      },
      () => {
        const [from, to] = range()
        const blockRange = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))
        const target = blockRange && liftTarget(blockRange)
        if (target !== null && target !== undefined) tr.lift(blockRange!, target)
      },
      () => tr.addMark(...range(), schema.marks.bold.create()),
      () => tr.insert(int(2) === 0 ? 0 : size, p("N")),
    ]
    try {
      ops[int(ops.length)]()
      for (const step of tr.steps) real.step(step)
    } catch {
      // Invalid random edit; skip it.
    }
  }

  function randomEdits(rand: () => number, count: number): Build {
    return (tr) => {
      for (let i = 0; i < count; i++) randomEdit(tr, rand)
    }
  }

  it("on the original state, matches the local transform", () => {
    const rand = rng(1)
    for (let trial = 0; trial < 500; trial++) {
      const s0 = initial(randomBase(rand))
      const local = edit(s0, "A", randomEdits(rand, 1 + Math.floor(rand() * 3)))
      const remote = apply(local.updates, s0)
      const ctx = `trial ${trial}: ${s0.doc.toString()} -> ${local.doc.toString()}`

      expect(remote.errors, ctx).toEqual([])
      expect(remote.doc.toJSON(), ctx).toEqual(local.doc.toJSON())
      expect(state(remote.idList), ctx).toEqual(state(local.idList))
    }
  })

  it("on future states, keeps the IdList in sync and places every new id beside its reference", () => {
    const rand = rng(2)
    let failures = 0
    let steps = 0
    for (let trial = 0; trial < 1000; trial++) {
      const base = randomBase(rand)
      const a = randomEdits(rand, 1 + Math.floor(rand() * 2))
      const b = randomEdits(rand, 1 + Math.floor(rand() * 3))
      const result = concurrent(base, a, b)
      failures += result.succeeded.filter((s) => s === false).length
      steps += result.succeeded.filter((s) => s !== null).length
    }
    // Most concurrent steps still apply; the rest exercise the tombstone path.
    expect(failures).toBeGreaterThan(0)
    expect(failures / steps).toBeLessThan(0.25)
  })
})
