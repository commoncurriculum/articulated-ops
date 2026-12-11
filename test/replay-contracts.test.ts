import { type as ark } from "arktype"
import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import { expect, it } from "vitest"

import { UpdateSchema } from "../src"
import { Xml, type AttrSchema } from "../src/xml"

const schema = new Schema({
  nodes: {
    doc: { content: "p+", attrs: { version: { default: 1 } } },
    p: { content: "text*", attrs: { id: { default: "valid" } } },
    text: {},
  },
})
const doc = schema.nodes.doc.create(null, schema.nodes.p.create(null, schema.text("x")))
const idList = IdList.new().insertAfter(null, { bunchId: "base", counter: 0 }, doc.content.size)
const xml = new Xml({
  schema,
  attrSchemas: { doc: ark({ version: "number.integer" }), p: ark({ id: "string" }) },
})

it("rejects a doc attribute outside its configured contract", () => {
  const update = UpdateSchema.assert({ type: "docAttr", attr: "version", value: "bad" })
  const result = xml.applyUpdatesAtomically([update], { doc, idList })
  expect(result.ok).toBe(false)
  const valid = xml.applyUpdatesAtomically([{ ...update, value: 2 }], { doc, idList })
  expect(valid.ok && valid.doc.attrs.version).toBe(2)
})
it("rejects an attribute on a node whose only attribute is hidden in XML", () => {
  const update = UpdateSchema.assert({
    type: "nodeAttr",
    elementId: idList.at(0),
    attr: "id",
    value: 42,
  })
  expect(xml.applyUpdatesAtomically([update], { doc, idList }).ok).toBe(false)
  const valid = xml.applyUpdatesAtomically([{ ...update, value: "new" }], { doc, idList })
  expect(valid.ok && valid.doc.firstChild?.attrs.id).toBe("new")
})
it("replays with a custom Standard Schema validator", () => {
  const custom: AttrSchema = {
    "~standard": {
      version: 1,
      vendor: "custom",
      validate(input) {
        const attrs = input as { label: string }
        return attrs.label.length >= 2
          ? { value: input }
          : { issues: [{ path: ["label"], message: "too short" }] }
      },
      jsonSchema: {
        input: () => ({ type: "object", properties: { label: { type: "string" } } }),
        output: () => ({ type: "object", properties: { label: { type: "string" } } }),
      },
    },
  }
  const s = new Schema({
    nodes: {
      doc: { content: "p+" },
      p: { content: "text*", attrs: { label: { default: "good" } } },
      text: {},
    },
  })
  const before = s.nodes.doc.create(null, s.nodes.p.create(null, s.text("x")))
  const reader = new Xml({ schema: s, attrSchemas: { p: custom } })
  const update = UpdateSchema.assert({
    type: "nodeAttr",
    elementId: idList.at(0),
    attr: "label",
    value: "x",
  })
  expect(() =>
    reader.edit(before, idList, {
      op: "set",
      ids: ["base:0"],
      attrs: [{ name: "label", value: "x" }],
    }),
  ).toThrow("too short")
  expect(reader.applyUpdatesAtomically([update], { doc: before, idList }).ok).toBe(false)
  const valid = reader.applyUpdatesAtomically([{ ...update, value: "valid" }], {
    doc: before,
    idList,
  })
  expect(valid.ok && valid.doc.firstChild?.attrs.label).toBe("valid")
})

it("rejects values that a runtime validator would normalize before storage", () => {
  const labelSchema = ark({ label: ark.string.pipe((value) => value.trim()) })
  const s = new Schema({
    nodes: {
      doc: { content: "p+" },
      p: { content: "text*", attrs: { label: { default: "old" } } },
      text: {},
    },
  })
  const before = s.nodes.doc.create(null, s.nodes.p.create(null, s.text("x")))
  const reader = new Xml({ schema: s, attrSchemas: { p: labelSchema } })
  const update = UpdateSchema.assert({
    type: "nodeAttr",
    elementId: idList.at(0),
    attr: "label",
    value: " padded ",
  })
  expect(reader.applyUpdatesAtomically([update], { doc: before, idList })).toMatchObject({
    ok: false,
    reason: "p: validation would change stored attributes",
  })
  const valid = reader.applyUpdatesAtomically([{ ...update, value: "padded" }], {
    doc: before,
    idList,
  })
  expect(valid.ok && valid.doc.firstChild?.attrs.label).toBe("padded")
})
