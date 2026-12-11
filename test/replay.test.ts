import { type as ark } from "arktype"
import { ElementIdGenerator } from "articulated"
import { Fragment, Slice } from "prosemirror-model"
import { AddMarkStep, ReplaceAroundStep, ReplaceStep, Transform } from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import {
  applyUpdatesAtomically,
  captureTargetIds,
  edit,
  generateUpdates,
  hasUpdateTargets,
  UpdateSchema,
} from "../src"
import type { XmlEdit } from "../src/xml"
import {
  applyTransform,
  attrSchemas,
  docWithIds,
  idsOf,
  paragraph,
  schema,
  section,
  text,
  xml,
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

function editIdGenerator() {
  let next = 0
  return new ElementIdGenerator(() => `edit-${next++}`)
}

function updatesFrom(tr: Transform, idList = before.idList) {
  return generateUpdates(tr, idList, editIdGenerator(), () => ({}), {
    captureTargets: true,
  })[1]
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

describe("XML edits replay after serialization", () => {
  const base = docWithIds(section("T", paragraph(text("pizza cut")), paragraph(text("serve"))))
  const [container] = idsOf(base.doc, base.idList, "section")
  const [title] = idsOf(base.doc, base.idList, "title")
  const [first, second] = idsOf(base.doc, base.idList, "paragraph")
  const edits: [string, XmlEdit][] = [
    ["replace", { op: "replace", in: first, find: "pizza", content: "<bold>pasta</bold>" }],
    ["mark", { op: "mark", in: first, find: "pizza", action: "add", mark: "bold" }],
    [
      "set attributes",
      { op: "set", ids: [container], attrs: [{ name: "owner", value: '{"id":"abc"}' }] },
    ],
    ["retype", { op: "set", ids: [first], type: "heading" }],
    [
      "insert",
      { op: "insert", id: container, at: "start", content: "<paragraph>Prepare.</paragraph>" },
    ],
    ["delete", { op: "delete", ids: [second] }],
    ["split", { op: "split", before: second, into: "<section><title>Next</title></section>" }],
    ["join", { op: "join", first, second, separator: " / " }],
    [
      "rewrite",
      {
        op: "rewrite",
        content: `<section id="${container}"><keep id="${title}"/><paragraph id="${first}"><bold>pizza</bold> baked</paragraph><paragraph>Enjoy.</paragraph></section>`,
      },
    ],
  ]

  it.each(edits)("%s preserves the locally edited document and ID state", (_, request) => {
    const tr = xml.edit(base.doc, base.idList, request)
    const [ids, updates] = generateUpdates(tr, base.idList, editIdGenerator(), () => ({}), {
      captureTargets: true,
    })
    const wire = UpdateSchema.array().assert(JSON.parse(JSON.stringify(updates)))
    expect(wire.length).toBeGreaterThan(0)
    expect(wire.every(hasUpdateTargets)).toBe(true)

    const result = xml.applyUpdatesAtomically(wire, base)
    if (!result.ok) throw new Error(result.reason || "update conflict")
    expect(result.doc.toJSON()).toEqual(tr.doc.toJSON())
    expect(result.idList.saveCompact()).toEqual(ids.saveCompact())
  })
})

describe("applyUpdatesAtomically", () => {
  it.each([0, 1])("replays a ReplaceAroundStep with an empty leg at insert=%i", (insert) => {
    const start = from + 1
    const end = to - 1
    const splice = new Slice(Fragment.from(text("!")), 0, 0)
    const tr = new Transform(before.doc).step(
      new ReplaceAroundStep(start, end, start, end, splice, insert),
    )
    const [update] = updatesFrom(tr)
    expect(update.type).toBe("replaceAround")
    if (update.type !== "replaceAround") throw new Error("expected a ReplaceAroundStep update")
    const empty = insert === 0 ? update.leftRange : update.rightRange
    expect(empty.type).toBe("empty")
    const result = applyUpdatesAtomically(
      [UpdateSchema.assert(JSON.parse(JSON.stringify(update)))],
      before,
      options,
    )
    expect(result.ok && result.doc.eq(tr.doc)).toBe(true)
    expect(result.ok && result.idList.length).toBe(tr.doc.content.size)
  })

  it("merges disjoint replacements against the same original document", () => {
    const current = concurrent(new Transform(before.doc).replaceWith(from, to, text("pasta")))
    const updates = updatesFrom(
      new Transform(before.doc).replaceWith(to + 1, to + 4, text("served")),
    )
    const result = applyUpdatesAtomically(updates, current, options)
    expect(result.ok && result.doc.child(0).child(1).textContent).toBe("pasta served")
  })

  it("inserts after a deleted block at the position of its former anchor", () => {
    const base = docWithIds(section("T", paragraph(text("A")), paragraph(text("B"))))
    const parent = base.doc.resolve(1)
    const start = parent.posAtIndex(1)
    const end = parent.posAtIndex(2)
    const tr = new Transform(base.doc).insert(end, paragraph(text("C")))
    const [editedIds, updates] = generateUpdates(tr, base.idList, editIdGenerator(), () => ({}), {
      captureTargets: true,
    })
    const deleted = new Transform(base.doc).delete(start, end)
    const current = { doc: deleted.doc, idList: applyTransform(base.idList, deleted, "concurrent") }
    const result = applyUpdatesAtomically(updates, current, options)
    expect(result.ok && result.doc.firstChild?.children.map((node) => node.textContent)).toEqual([
      "T",
      "C",
      "B",
    ])
    expect(result.ok && result.idList.at(start)).toEqual(editedIds.at(end))
  })

  it("joins adjacent blocks with a separator and conflicts if another block intervened", () => {
    const base = docWithIds(section("T", paragraph(text("A")), paragraph(text("B"))))
    const [first, second] = idsOf(base.doc, base.idList, "paragraph")
    const tr = edit(base.doc, base.idList, { op: "join", first, second, separator: " / " })
    const updates = updatesFrom(tr, base.idList)
    const joined = applyUpdatesAtomically(updates, base, options)
    expect(joined.ok && joined.doc.child(0).child(1).textContent).toBe("A / B")

    const inserted = new Transform(base.doc).insert(
      base.doc.resolve(1).posAtIndex(2),
      paragraph(text("C")),
    )
    const current = {
      doc: inserted.doc,
      idList: applyTransform(base.idList, inserted, "concurrent"),
    }
    expect(applyUpdatesAtomically(updates, current, options)).toMatchObject({ ok: false })
  })

  it("preserves unchanged legacy node attributes during a text edit", () => {
    const heading = schema.nodes.heading.create({ level: "legacy" }, text("Old"))
    const base = docWithIds(section("T", heading))
    const tr = new Transform(base.doc).replaceWith(from, from + 3, text("New"))
    const result = applyUpdatesAtomically(updatesFrom(tr, base.idList), base, options)
    expect(result.ok && result.doc.child(0).child(1).toJSON()).toEqual({
      type: "heading",
      attrs: { level: "legacy" },
      content: [{ type: "text", text: "New" }],
    })
  })

  it("refuses changed text inside the original replacement boundaries", () => {
    const range = {
      type: "delete",
      anchorId: before.idList.at(from),
      headInclId: before.idList.at(to - 1),
      targetIds: captureTargetIds(before.idList, from, to),
    }
    const update = UpdateSchema.assert({ type: "replace", range })
    const current = concurrent(new Transform(before.doc).insert(from + 2, text("X")))
    expect(applyUpdatesAtomically([update], current, options)).toMatchObject({ ok: false, update })
    expect(current.doc.textContent).toBe("TpiXzza cut")
  })

  it("rejects an old mark when text within its target was replaced", () => {
    const current = concurrent(new Transform(before.doc).replaceWith(from + 1, to, text("ita")))
    expect(applyUpdatesAtomically([mark], current, options)).toMatchObject({
      ok: false,
      update: mark,
    })
  })

  it("does not mark new text just after the selection", () => {
    const current = concurrent(new Transform(before.doc).insert(to, text(" TODAY")))
    const result = applyUpdatesAtomically([mark], current, options)
    expect(result.ok && result.doc.nodeAt(from)?.text).toBe("pizza")
    expect(result.ok && result.doc.nodeAt(to)?.marks).toEqual([])
  })

  it("applies a mark when its former exclusive end was deleted", () => {
    const current = concurrent(new Transform(before.doc).delete(to, to + 1))
    const result = applyUpdatesAtomically([mark], current, options)
    expect(result.ok && result.doc.nodeAt(from)?.text).toBe("pizza")
    expect(result.ok && result.doc.nodeAt(from)?.marks[0]?.type.name).toBe("bold")
  })

  it("rejects undeclared attributes but permits a declared no-op", () => {
    const nodeAttr = { type: "nodeAttr", elementId: before.idList.at(from - 1), value: [] }
    const updates = [
      UpdateSchema.assert({ ...nodeAttr, attr: "missing" }),
      UpdateSchema.assert({ type: "docAttr", attr: "missing", value: false }),
    ]
    for (const update of updates) {
      expect(applyUpdatesAtomically([update], before, options)).toMatchObject({
        ok: false,
        update,
        reason: expect.stringContaining('has no attribute "missing"'),
      })
    }
    const noOp = UpdateSchema.assert({ ...nodeAttr, attr: "tags" })
    const result = applyUpdatesAtomically([noOp], before, options)
    expect(result.ok && result.doc.eq(before.doc)).toBe(true)
    expect(result.ok && result.idList).toBe(before.idList)
  })

  it.each([
    ["replace", { op: "replace", find: "pizza", content: "pasta" }],
    ["retype", { op: "set", type: "heading" }],
  ] as const)("rejects %s after the target block was deleted", (_, request) => {
    const [block] = idsOf(before.doc, before.idList, "paragraph")
    const tr = xml.edit(before.doc, before.idList, { ...request, ids: [block], in: block })
    const pos = from - 1
    const current = concurrent(
      new Transform(before.doc).delete(pos, pos + before.doc.nodeAt(pos)!.nodeSize),
    )
    expect(applyUpdatesAtomically(updatesFrom(tr), current, options)).toMatchObject({ ok: false })
  })

  it("does not return a partially applied document when a changed attribute is invalid", () => {
    const update = UpdateSchema.assert({
      type: "nodeAttr",
      elementId: before.idList.at(from - 1),
      attr: "tags",
      value: "not an array",
    })
    expect(applyUpdatesAtomically([mark, update], before, options)).toEqual({
      ok: false,
      reason: "paragraph: tags must be an array",
    })
    expect(before.doc.nodeAt(from)?.marks).toEqual([])
  })

  it("rejects stored attribute values that only pass after filling in defaults", () => {
    const update = UpdateSchema.assert({
      type: "nodeAttr",
      elementId: before.idList.at(0),
      attr: "owner",
      value: { id: "abc" },
    })
    const sectionAttrs = ark({ owner: { id: "string", label: "string = ''" } })
    const result = applyUpdatesAtomically([update], before, {
      attributeSchema: (type) => (type.name === "section" ? sectionAttrs : undefined),
    })
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("owner.label must be a string"),
    })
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
    expect(applyUpdatesAtomically([update], before, options)).toMatchObject({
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
    const idGen = editIdGenerator()
    const [, updates] = generateUpdates(tr, legacy.idList, idGen, () => ({}), {
      captureTargets: true,
    })
    expect(applyUpdatesAtomically(updates, legacy, options)).toMatchObject({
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
    const idGen = editIdGenerator()
    const [, updates] = generateUpdates(tr, legacy.idList, idGen, () => ({}), {
      captureTargets: true,
    })
    const result = applyUpdatesAtomically(updates, legacy, options)
    expect(result.ok && result.doc.nodeAt(from)?.marks).toEqual([highlight])
  })
})
