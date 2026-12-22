import { type as ark } from "arktype"
import { ElementIdGenerator, IdList } from "articulated"
import { Fragment, Slice, Schema, type Node } from "prosemirror-model"
import {
  AddMarkStep,
  AttrStep,
  DocAttrStep,
  ReplaceAroundStep,
  ReplaceStep,
  Transform,
} from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import {
  applyUpdatesAtomic,
  captureTargetIds,
  edit,
  generateUpdates,
  hasUpdateTargets,
  replayUpdates,
  UpdateSchema,
} from "../src"
import { Xml } from "../src/xml"
import {
  applyTransform,
  attrSchemas,
  docWithIds,
  idsOf,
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

function updatesFrom(tr: Transform, idList = before.idList) {
  let bunch = 0
  return generateUpdates(tr, idList, new ElementIdGenerator(() => "edit" + bunch++), () => ({}), {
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

describe("applyUpdatesAtomic", () => {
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
    const result = applyUpdatesAtomic(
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
    const result = applyUpdatesAtomic(updates, current, options)
    expect(result.ok && result.doc.child(0).child(1).textContent).toBe("pasta served")
  })

  it("inserts after a deleted block at the position of its former anchor", () => {
    const base = docWithIds(section("T", paragraph(text("A")), paragraph(text("B"))))
    const parent = base.doc.resolve(1)
    const start = parent.posAtIndex(1)
    const end = parent.posAtIndex(2)
    const tr = new Transform(base.doc).insert(end, paragraph(text("C")))
    const [editedIds, updates] = generateUpdates(
      tr,
      base.idList,
      new ElementIdGenerator(() => "edit"),
      () => ({}),
      { captureTargets: true },
    )
    const deleted = new Transform(base.doc).delete(start, end)
    const current = { doc: deleted.doc, idList: applyTransform(base.idList, deleted, "concurrent") }
    const result = applyUpdatesAtomic(updates, current, options)
    expect(result.ok && result.doc.firstChild?.children.map((node) => node.textContent)).toEqual([
      "T",
      "C",
      "B",
    ])
    expect(result.ok && result.idList.at(start)).toEqual(editedIds.at(end))
    expect(applyUpdatesAtomic(updates, current, { ...options, requireAnchor: true }).ok).toBe(false)
  })

  it("joins adjacent blocks with a separator and conflicts if another block intervened", () => {
    const base = docWithIds(section("T", paragraph(text("A")), paragraph(text("B"))))
    const [first, second] = idsOf(base.doc, base.idList, "paragraph")
    const tr = edit(base.doc, base.idList, { op: "join", first, second, separator: " / " })
    const updates = updatesFrom(tr, base.idList)
    const joined = applyUpdatesAtomic(updates, base, options)
    expect(joined.ok && joined.doc.child(0).child(1).textContent).toBe("A / B")

    const inserted = new Transform(base.doc).insert(
      base.doc.resolve(1).posAtIndex(2),
      paragraph(text("C")),
    )
    const current = {
      doc: inserted.doc,
      idList: applyTransform(base.idList, inserted, "concurrent"),
    }
    expect(applyUpdatesAtomic(updates, current, options)).toMatchObject({ ok: false })
  })

  it("preserves unchanged legacy node attributes during a text edit", () => {
    const heading = schema.nodes.heading.create({ level: "legacy" }, text("Old"))
    const base = docWithIds(section("T", heading))
    const tr = new Transform(base.doc).replaceWith(from, from + 3, text("New"))
    const result = applyUpdatesAtomic(updatesFrom(tr, base.idList), base, options)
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

it("round-trips a seeded sequence of text edits through the update wire format", () => {
  let state = before
  let seed = 173
  const next = (max: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed % max
  }
  let bunch = 0
  const generator = new ElementIdGenerator(() => "batch" + bunch++)
  const [id] = idsOf(state.doc, state.idList, "paragraph")
  for (let i = 0; i < 100; i++) {
    const content = Array.from({ length: next(24) }, () =>
      text(["a", " ", "ß", "🥧", "<"][next(5)]!),
    )
    const tr = edit(state.doc, state.idList, { op: "replace", in: id, content })
    const [ids, updates] = generateUpdates(tr, state.idList, generator, () => ({}), {
      captureTargets: true,
    })
    const parsed = UpdateSchema.array().assert(JSON.parse(JSON.stringify(updates)))
    const result = applyUpdatesAtomic(parsed, state, { ...options, requireAnchor: true })
    if (!result.ok) throw new Error(result.reason)
    expect(result.doc.eq(tr.doc)).toBe(true)
    expect(result.idList.saveCompact()).toEqual(ids.saveCompact())
    state = result
  }
})

it("checks the whole match even when the diff only inserts punctuation", () => {
  const [id] = idsOf(before.doc, before.idList, "paragraph")
  const tr = edit(before.doc, before.idList, {
    op: "replace",
    in: id,
    find: "pizza",
    content: [text("pizza!")],
  })
  const batch = UpdateSchema.array().assert(JSON.parse(JSON.stringify(updatesFrom(tr))))
  const unrelated = concurrent(
    new Transform(before.doc).replaceWith(to + 1, to + 4, text("served")),
  )
  const replay = applyUpdatesAtomic(batch, unrelated, options)
  expect(replay.ok && replay.doc.child(0).child(1).textContent).toBe("pizza! served")
  const changed = concurrent(new Transform(before.doc).replaceWith(from, from + 1, text("P")))
  expect(applyUpdatesAtomic(batch, changed, options).ok).toBe(false)
  expect(applyUpdatesAtomic(batch, { ...before, doc: changed.doc }, options).ok).toBe(false)
})

describe("managed attributes", () => {
  const owned = {
    group: "block",
    content: "text*",
    managedBlockAttrs: ["owner"],
    attrs: { owner: {} },
  }
  const local = new Schema({
    nodes: {
      doc: { content: "container+" },
      container: { content: "block*" },
      paragraph: owned,
      heading: owned,
      divider: { ...owned, content: "" },
      stamp: { ...owned, content: "" },
      text: {},
    },
  })
  const reader = new Xml({
    schema: local,
    attrSchemas: {},
    newBlockAttrs: () => ({ owner: "host" }),
  })
  const doc = local.node("doc", null, [
    local.node("container", null, [
      local.node("paragraph", { owner: "existing" }, local.text("abc")),
      local.node("divider", { owner: "existing" }),
    ]),
  ])
  const idList = IdList.new().insertAfter(null, { bunchId: "base", counter: 0 }, doc.content.size)
  const [id] = idsOf(doc, idList, "paragraph", reader)
  const policy = {
    attributeSchema: () => undefined,
    allowInitialAttribute: (node: Node) => node.attrs.owner === "host",
  }
  function batch(input: unknown) {
    const tr = reader.edit(doc, idList, input)
    return UpdateSchema.array().assert(JSON.parse(JSON.stringify(updatesFrom(tr, idList))))
  }
  it("allows host initialization and rejects forged initial values", () => {
    const updates = batch({ op: "insert", at: "after", id, content: "<paragraph>new</paragraph>" })
    const result = applyUpdatesAtomic(updates, { doc, idList }, policy)
    expect(result.ok && result.doc.firstChild?.child(1).attrs.owner).toBe("host")
    expect(
      applyUpdatesAtomic(
        updates,
        { doc, idList },
        { ...policy, allowInitialAttribute: () => false },
      ).ok,
    ).toBe(false)
  })
  it("distinguishes retyping a leaf from initializing its replacement", () => {
    const [divider] = idsOf(doc, idList, "divider", reader)
    const [container] = idsOf(doc, idList, "container", reader)
    const retyped = batch({ op: "set", ids: [divider], type: "stamp" })
    const replaced = batch({
      op: "rewrite",
      content: `<container id="${container}"><keep id="${id}"/><stamp/></container>`,
    })
    for (const [updates, owner] of [
      [retyped, "existing"],
      [replaced, "host"],
    ] as const) {
      const result = applyUpdatesAtomic(updates, { doc, idList }, policy)
      expect(result.ok && result.doc.firstChild?.lastChild?.attrs.owner).toBe(owner)
    }
  })
  it("preserves a nested block's owner through a retype without a host id", () => {
    const updates = batch({ op: "set", ids: [id], type: "heading" })
    const result = applyUpdatesAtomic(updates, { doc, idList }, policy)
    expect(result.ok && result.doc.nodeAt(1)?.attrs.owner).toBe("existing")
    const update = updates[0]!
    if (update.type !== "replaceAround" || !update.slice) throw new Error("expected retype")
    update.slice.content[0]!.attrs = { owner: "host" }
    expect(applyUpdatesAtomic(updates, { doc, idList }, policy).ok).toBe(false)
  })
})

describe("boxed nodeAttr expected and undefined attr values across JSON", () => {
  const local = new Schema({
    nodes: {
      doc: {
        content: "item+",
        attrs: { meta: { default: undefined } },
      },
      item: {
        content: "text*",
        attrs: {
          indent: { default: undefined },
          label: { default: null },
        },
      },
      text: {},
    },
  })
  const doc = local.node("doc", null, [local.node("item", null, local.text("alpha"))])
  const idList = IdList.new().insertAfter(null, { bunchId: "base", counter: 0 }, doc.content.size)
  const localOpts = { attributeSchema: () => undefined }
  const roundTrip = (updates: unknown) =>
    UpdateSchema.array().assert(JSON.parse(JSON.stringify(updates)))

  it("boxes undefined expected as {} across JSON and refuses concurrent changes", () => {
    const tr = new Transform(doc).step(new AttrStep(0, "indent", 2))
    const wire = roundTrip(updatesFrom(tr, idList))
    expect(wire).toEqual([
      {
        type: "nodeAttr",
        elementId: idList.at(0),
        expected: {},
        attr: "indent",
        value: 2,
      },
    ])
    expect(hasUpdateTargets(wire[0]!)).toBe(true)

    const applied = applyUpdatesAtomic(wire, { doc, idList }, localOpts)
    expect(applied.ok && applied.doc.firstChild?.attrs.indent).toBe(2)

    const concurrentDoc = local.node("doc", null, [
      local.node("item", { indent: 1 }, local.text("alpha")),
    ])
    expect(applyUpdatesAtomic(wire, { doc: concurrentDoc, idList }, localOpts)).toMatchObject({
      ok: false,
      reason: "attribute changed: indent",
    })
  })

  it("distinguishes expected { value: null } from expected {} (undefined)", () => {
    const tr = new Transform(doc).step(new AttrStep(0, "label", "x"))
    const wire = roundTrip(updatesFrom(tr, idList))
    expect(wire).toEqual([
      {
        type: "nodeAttr",
        elementId: idList.at(0),
        expected: { value: null },
        attr: "label",
        value: "x",
      },
    ])
    expect(hasUpdateTargets(wire[0]!)).toBe(true)

    const withNullIndent = local.node("doc", null, [
      local.node("item", { indent: null }, local.text("alpha")),
    ])
    const expectUndefined = roundTrip(
      updatesFrom(new Transform(doc).step(new AttrStep(0, "indent", 2)), idList),
    )
    expect(
      applyUpdatesAtomic(expectUndefined, { doc: withNullIndent, idList }, localOpts),
    ).toMatchObject({ ok: false, reason: "attribute changed: indent" })

    const expectNull = UpdateSchema.assert({
      type: "nodeAttr",
      elementId: idList.at(0),
      expected: { value: null },
      attr: "indent",
      value: 2,
    })
    expect(applyUpdatesAtomic([expectNull], { doc, idList }, localOpts)).toMatchObject({
      ok: false,
      reason: "attribute changed: indent",
    })
  })

  it("round-trips clearing nodeAttr and docAttr back to undefined via JSON, XML rewrite, and non-strict replay", () => {
    const indented = local.node("doc", { meta: "v1" }, [
      local.node("item", { indent: 2 }, local.text("alpha")),
    ])
    const tr = new Transform(indented)
      .step(new AttrStep(0, "indent", undefined))
      .step(new DocAttrStep("meta", undefined))
    const wire = roundTrip(updatesFrom(tr, idList))
    expect(wire).toEqual([
      {
        type: "nodeAttr",
        elementId: idList.at(0),
        expected: { value: 2 },
        attr: "indent",
      },
      {
        type: "docAttr",
        attr: "meta",
      },
    ])
    expect(hasUpdateTargets(wire[0]!)).toBe(true)
    const applied = applyUpdatesAtomic(wire, { doc: indented, idList }, localOpts)
    expect(applied.ok && applied.doc.firstChild?.attrs.indent).toBeUndefined()
    expect(applied.ok && applied.doc.attrs.meta).toBeUndefined()

    const nonStrictTr = new Transform(indented)
    replayUpdates(wire, nonStrictTr, idList, {
      onError: (err) => {
        throw err
      },
    })
    expect(nonStrictTr.doc.firstChild?.attrs.indent).toBeUndefined()
    expect(nonStrictTr.doc.attrs.meta).toBeUndefined()

    const reader = new Xml({
      schema: local,
      attrSchemas: {
        doc: ark({ "meta?": "string | undefined" }),
        item: ark({ "indent?": "number.integer >= 0 | undefined", label: "string | null" }),
      },
    })
    const [itemId] = idsOf(indented, idList, "item", reader)
    const rewriteTr = reader.edit(indented, idList, {
      op: "rewrite",
      content: `<item id="${itemId}">alpha</item>`,
    })
    const rewriteWire = roundTrip(updatesFrom(rewriteTr, idList))
    expect(rewriteWire).toEqual([
      {
        type: "nodeAttr",
        elementId: idList.at(0),
        expected: { value: 2 },
        attr: "indent",
      },
    ])
    const reapplied = applyUpdatesAtomic(rewriteWire, { doc: indented, idList }, localOpts)
    expect(reapplied.ok && reapplied.doc.firstChild?.attrs.indent).toBeUndefined()
  })

  it("omits expected when captureTargets is false and rejects unboxed expected in UpdateSchema", () => {
    const tr = new Transform(doc).step(new AttrStep(0, "indent", 2))
    const [, untargeted] = generateUpdates(
      tr,
      idList,
      new ElementIdGenerator(() => "edit0"),
      () => ({}),
    )
    const wire = roundTrip(untargeted)
    expect(wire).toEqual([
      {
        type: "nodeAttr",
        elementId: idList.at(0),
        attr: "indent",
        value: 2,
      },
    ])
    expect(hasUpdateTargets(wire[0]!)).toBe(false)

    for (const badExpected of [
      1,
      null,
      "x",
      undefined,
      [],
      ["a"],
      { foo: 1 },
      { value: 1, extra: 2 },
      new Date(),
      /a/,
      new Map(),
      () => {},
      new Number(1),
      JSON.parse('{"__proto__":{"a":1}}'),
    ]) {
      expect(() =>
        UpdateSchema.assert({
          type: "nodeAttr",
          elementId: idList.at(0),
          expected: badExpected,
          attr: "indent",
          value: 2,
        }),
      ).toThrow()
    }

    const foreignRealmProto = Object.create(null)
    for (const goodExpected of [
      {},
      { value: undefined },
      Object.create(null),
      Object.create(foreignRealmProto),
      Object.assign(Object.create(foreignRealmProto), { value: 2 }),
    ]) {
      expect(() =>
        UpdateSchema.assert({
          type: "nodeAttr",
          elementId: idList.at(0),
          expected: goodExpected,
          attr: "indent",
          value: 2,
        }),
      ).not.toThrow()
    }
  })

  it("refuses managedBlockAttrs mutations on docAttr in applyUpdatesAtomic", () => {
    const managedDocSchema = new Schema({
      nodes: {
        doc: {
          content: "item+",
          managedBlockAttrs: ["owner"],
          attrs: { owner: { default: "host" } },
        },
        item: { content: "text*" },
        text: {},
      },
    })
    const managedDoc = managedDocSchema.node("doc", { owner: "host" }, [
      managedDocSchema.node("item", null, [managedDocSchema.text("hello")]),
    ])
    const ids = IdList.new().insertAfter(
      null,
      { bunchId: "base.0", counter: 0 },
      managedDoc.content.size,
    )
    const update = { type: "docAttr", attr: "owner", value: "evil" } as const
    const result = applyUpdatesAtomic(
      [update],
      { doc: managedDoc, idList: ids },
      { attributeSchema: () => undefined },
    )
    expect(result).toEqual({
      ok: false,
      reason: "Cannot change managed attribute owner",
      update,
    })
  })
})
