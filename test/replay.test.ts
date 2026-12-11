import { ElementIdGenerator } from "articulated"
import { Slice } from "prosemirror-model"
import { AddMarkStep, ReplaceStep, Transform } from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import { applyUpdatesAtomic, captureTargetIds, generateUpdates, UpdateSchema } from "../src"
import {
  applyTransform,
  attrSchemas,
  docWithIds,
  paragraph,
  schema,
  section,
  text,
} from "./support"

const before = docWithIds(section("T", paragraph(text("pizza cut"))))
const from = before.doc.resolve(1).posAtIndex(1) + 1
const to = from + "pizza".length
const options = {
  attributeSchema: (type: { name: string }) => attrSchemas[type.name as keyof typeof attrSchemas],
}
const mark = UpdateSchema.assert({
  type: "changeMark",
  fromId: before.idList.at(from),
  toId: before.idList.at(to),
  targetIds: captureTargetIds(before.idList, from, to),
  mark: { type: "bold" },
  action: "add",
})

function concurrent(tr: Transform) {
  return { doc: tr.doc, idList: applyTransform(before.idList, tr, "concurrent") }
}

describe("generateUpdates", () => {
  it.each([0, from, before.doc.content.size])("omits an empty replacement at %i", (position) => {
    const tr = new Transform(before.doc).step(new ReplaceStep(position, position, Slice.empty))
    const idGen = new ElementIdGenerator(() => "noop")
    expect(generateUpdates(tr, before.idList, idGen, () => ({}), { captureTargets: true })).toEqual(
      [before.idList, []],
    )
  })
})

describe("applyUpdatesAtomic", () => {
  it("refuses changed text inside the original replacement boundaries", () => {
    const range = {
      type: "delete",
      anchorId: before.idList.at(from),
      headInclId: before.idList.at(to - 1),
      targetIds: captureTargetIds(before.idList, from, to),
    }
    const update = UpdateSchema.assert({ type: "replace", range })
    const current = concurrent(new Transform(before.doc).insert(from + 2, text("X")))
    expect(applyUpdatesAtomic([update], current, options)).toMatchObject({ ok: false, update })
    expect(current.doc.textContent).toBe("TpiXzza cut")
  })

  it("rejects an old mark when text within its target was replaced", () => {
    const current = concurrent(new Transform(before.doc).replaceWith(from + 1, to, text("ita")))
    expect(applyUpdatesAtomic([mark], current, options)).toMatchObject({ ok: false, update: mark })
  })

  it("does not mark new text just after the selection", () => {
    const current = concurrent(new Transform(before.doc).insert(to, text(" TODAY")))
    const result = applyUpdatesAtomic([mark], current, options)
    expect(result.ok && result.doc.nodeAt(from)?.text).toBe("pizza")
    expect(result.ok && result.doc.nodeAt(to)?.marks).toEqual([])
  })

  it("applies a mark when its former exclusive end was deleted", () => {
    const current = concurrent(new Transform(before.doc).delete(to, to + 1))
    const result = applyUpdatesAtomic([mark], current, options)
    expect(result.ok && result.doc.nodeAt(from)?.text).toBe("pizza")
    expect(result.ok && result.doc.nodeAt(from)?.marks[0]?.type.name).toBe("bold")
  })

  it("does not return a partially applied document when a changed attribute is invalid", () => {
    const update = UpdateSchema.assert({
      type: "nodeAttr",
      elementId: before.idList.at(from - 1),
      attr: "tags",
      value: "not an array",
    })
    expect(applyUpdatesAtomic([mark, update], before, options)).toEqual({
      ok: false,
      reason: "paragraph: tags must be an array",
    })
    expect(before.doc.nodeAt(from)?.marks).toEqual([])
  })

  it("rejects a deserialized slice with invalid nested content", () => {
    const update = UpdateSchema.assert({
      type: "replace",
      range: {
        type: "insert",
        anchorId: before.idList.at(from - 2),
        newId: { bunchId: "insert", counter: 0 },
      },
      slice: { content: [{ type: "note", content: [{ type: "divider" }] }] },
    })
    expect(applyUpdatesAtomic([update], before, options)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Invalid content for node note"),
    })
  })

  it("rejects an invalid legacy mark extended onto adjacent unmarked text", () => {
    const highlight = schema.marks.highlight.create({ color: 42 })
    const legacy = docWithIds(
      section("T", paragraph(schema.text("pizza", [highlight]), text(" cut"))),
    )
    const tr = new Transform(legacy.doc).step(new AddMarkStep(to, to + 4, highlight))
    const idGen = new ElementIdGenerator(() => "edit")
    const [, updates] = generateUpdates(tr, legacy.idList, idGen, () => ({}), {
      captureTargets: true,
    })
    expect(applyUpdatesAtomic(updates, legacy, options)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("highlight: color must be a string"),
    })
  })

  it("preserves a legacy mark on its original characters when the run shrinks", () => {
    const highlight = schema.marks.highlight.create({ color: 42 })
    const legacy = docWithIds(
      section("T", paragraph(schema.text("pizza", [highlight]), text(" cut"))),
    )
    const tr = new Transform(legacy.doc).delete(from, from + 1)
    const idGen = new ElementIdGenerator(() => "edit")
    const [, updates] = generateUpdates(tr, legacy.idList, idGen, () => ({}), {
      captureTargets: true,
    })
    const result = applyUpdatesAtomic(updates, legacy, options)
    expect(result.ok && result.doc.nodeAt(from)?.marks).toEqual([highlight])
  })
})
