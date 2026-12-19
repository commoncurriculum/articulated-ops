import { type as ark } from "arktype"
import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import { describe, expect, it } from "vitest"

import { edit } from "../src"
import { type AttrSchema, Xml } from "../src/xml"
import {
  attrSchemas,
  docWithIds,
  idsOf,
  paragraph,
  refused,
  schema,
  section,
  title,
  xml,
} from "./support"

describe("attributes and Standard Schema contracts", () => {
  it("reads text attrs verbatim and json attrs as JSON from Standard Schema", () => {
    expect(
      xml.attributes([{ name: "owner", value: '{"id":"x","since":4}' }], schema.nodes.section),
    ).toEqual({ owner: { id: "x", since: 4 } })
    expect(xml.attributes([{ name: "level", value: "3" }], schema.nodes.heading)).toEqual({
      level: 3,
    })
    expect(xml.attributes([{ name: "owner", value: "null" }], schema.nodes.section)).toEqual({
      owner: null,
    })
    expect(xml.attributes([{ name: "id", value: "42" }], schema.nodes.mention)).toEqual({
      id: "42",
    })
    expect(xml.attributes([{ name: "name", value: "null" }], schema.nodes.mention)).toEqual({
      name: "null",
    })
    expect(xml.attributes([{ name: "color", value: "123" }], schema.nodes.section)).toEqual({
      color: "123",
    })
  })

  it("derives text and json formats across primitives, nullables, enums, literals, objects, and $refs", () => {
    const sharedObj = ark({ a: "string", n: "number" })
    const typed = new Schema({
      nodes: {
        doc: { content: "figure*" },
        figure: {
          content: "inline*",
          attrs: {
            meta: { default: null },
            secondary: { default: null },
            width: { default: null },
            tags: { default: [] },
            alt: {},
            kind: { default: "diagram" },
            caption: { default: "" },
            flag: { default: false },
            nothing: { default: null },
          },
        },
        text: { group: "inline" },
        mention: { group: "inline", inline: true, attrs: { name: { default: "" } } },
      },
    })
    const figureXml = new Xml({
      schema: typed,
      attrSchemas: {
        figure: ark({
          meta: sharedObj.or("null"),
          secondary: sharedObj.or("null"),
          width: "number.integer | null",
          tags: "string[]",
          alt: "string",
          kind: "'diagram' | 'photo'",
          caption: ark("''").or("string"),
          flag: "boolean",
          nothing: "null",
        }),
        mention: ark({ name: "string" }),
      },
    })

    const figure = typed.nodes.figure.create(
      {
        meta: { a: "b", n: 2 },
        secondary: { a: "c", n: 5 },
        width: 300,
        tags: ["007", "x"],
        alt: "42",
        kind: "photo",
        caption: "7",
        flag: true,
        nothing: null,
      },
      [typed.text("use <paragraph> & <figure> here "), typed.nodes.mention.create({ name: "a>b" })],
    )
    const one = typed.nodes.doc.create(null, figure)
    const ids = IdList.new().insertAfter(null, { bunchId: "p", counter: 0 }, one.content.size)
    const written = figureXml.write(one, ids)
    expect(written).toContain('alt="42"')
    expect(written).toContain('caption="7"')
    expect(written).toContain('width="300"')
    expect(written).toContain('flag="true"')

    const body = written.replace(/^<doc>|<\/doc>$/g, "")
    const nodes = figureXml.rewrite(body, one, ids)
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])

    const [made] = figureXml.blocks('<figure width="300" alt="42" caption="7">x</figure>')
    expect(made!.attrs).toMatchObject({ width: 300, alt: "42", caption: "7" })
  })

  it("fails fast at Xml construction when contracts are missing, invalid, or ambiguous", () => {
    const simple = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "text*", attrs: { id: { default: null }, count: { default: 0 } } },
        plain: { content: "text*", attrs: { id: { default: null } } },
        text: {},
      },
    })

    expect(() => new Xml({ schema: simple })).toThrow("missing attrSchema for <box> (count)")

    // Blocks whose only attribute is `id` do not need an attrSchema because `id` comes from ElementId.
    const idOnly = new Schema({
      nodes: {
        doc: { content: "plain+" },
        plain: { content: "text*", attrs: { id: { default: null } } },
        text: {},
      },
    })
    expect(() => new Xml({ schema: idOnly })).not.toThrow()

    expect(
      () => new Xml({ schema: simple, attrSchemas: { box: {} as unknown as AttrSchema } }),
    ).toThrow("attrSchema for <box> must implement StandardSchemaV1")

    expect(
      () =>
        new Xml({
          schema: simple,
          attrSchemas: { box: ark({}) as unknown as AttrSchema },
        }),
    ).toThrow('Key "count" does not exist')

    expect(
      () =>
        new Xml({
          schema: simple,
          attrSchemas: { box: ark({ count: "unknown" }) },
        }),
    ).toThrow("<box>.count has ambiguous XML type: unknown")

    expect(
      () =>
        new Xml({
          schema: simple,
          attrSchemas: { box: ark({ "count?": "never" }) },
        }),
    ).toThrow("<box>.count accepts no XML value (undefined)")

    expect(
      () =>
        new Xml({
          schema: simple,
          attrSchemas: { box: ark({ count: "never" }) },
        }),
    ).toThrow("<box>.count accepts no XML value (never)")

    for (const nonObject of [ark("string"), ark("string[]")]) {
      expect(
        () =>
          new Xml({
            schema: simple,
            attrSchemas: { box: nonObject as unknown as AttrSchema },
          }),
      ).toThrow("attrSchema for <box> must be an object schema")
    }

    expect(
      () =>
        new Xml({
          schema: simple,
          attrSchemas: { box: ark({ count: "string | number" }) },
        }),
    ).toThrow("<box>.count has ambiguous XML type:")
  })

  it("validates with Standard Schema constraints, error paths, and cross-field refinements", () => {
    const crossField = new Schema({
      nodes: {
        doc: { content: "range+" },
        range: {
          content: "text*",
          attrs: { start: { default: 0 }, end: { default: 10 } },
        },
        text: {},
      },
    })
    const rangeSchema = ark({ start: "number.integer", end: "number.integer" }).narrow(
      (attrs, ctx) =>
        attrs.start <= attrs.end || ctx.reject({ message: "start must not exceed end" }),
    )
    const rangeXml = new Xml({ schema: crossField, attrSchemas: { range: rangeSchema } })

    expect(refused(() => rangeXml.blocks('<range start="12" end="5">x</range>'))).toBe(
      "range: start must not exceed end",
    )
    expect(
      rangeXml.attributes([{ name: "end", value: "5" }], crossField.nodes.range, {
        start: 0,
        end: 10,
      }),
    ).toEqual({ end: 5 })
    expect(
      refused(() =>
        rangeXml.attributes([{ name: "end", value: "2" }], crossField.nodes.range, {
          start: 5,
          end: 10,
        }),
      ),
    ).toBe("range: start must not exceed end")

    const one = crossField.nodes.doc.create(
      null,
      crossField.nodes.range.create({ start: 2, end: 8 }, crossField.text("x")),
    )
    const ids = IdList.new().insertAfter(null, { bunchId: "r", counter: 0 }, one.content.size)
    const [rangeId] = idsOf(one, ids, "range", rangeXml)
    expect(
      refused(() =>
        rangeXml.rewrite(`<range id="${rangeId}" start="9" end="5">x</range>`, one, ids),
      ),
    ).toBe("range: start must not exceed end")

    const refusedAttrs = (attrs: [string, string][], type = schema.nodes.section) =>
      refused(() =>
        xml.attributes(
          attrs.map(([name, value]) => ({ name, value })),
          type,
        ),
      )

    expect(refusedAttrs([["id", "x"]])).toBe("section: id must be removed")
    expect(refusedAttrs([["__proto__", "x"]])).toBe("section: __proto__ must be removed")
    expect(refusedAttrs([["owner", '{"id":"x","since":"soon"}']])).toBe(
      "section: owner.since must be a number",
    )
    expect(refusedAttrs([["owner", "{bad"]])).toBe("section: owner must be a JSON string")
    expect(
      refusedAttrs([
        ["owner", "{bad"],
        ["owner", '{"id":"x"}'],
      ]),
    ).toBe('duplicate attribute "owner" on <section>')
    expect(refusedAttrs([["level", "high"]], schema.nodes.heading)).toBe(
      "heading: level must be a JSON string",
    )
    expect(refusedAttrs([["level", '"high"']], schema.nodes.heading)).toBe(
      "heading: level must be a number",
    )
    expect(refusedAttrs([["tags", "a"]], schema.nodes.paragraph)).toBe(
      "paragraph: tags must be a JSON string",
    )
  })

  it("ignores unwritten required fields during partial xml.attributes checks without base", () => {
    const strict = new Schema({
      nodes: {
        doc: { content: "item+" },
        item: {
          content: "text*",
          attrs: { id: { default: null }, label: { default: null }, priority: { default: 1 } },
        },
        text: {},
      },
    })
    const strictXml = new Xml({
      schema: strict,
      attrSchemas: {
        item: ark({
          id: "string",
          label: "string",
          priority: "number.integer",
        }),
      },
    })

    expect(strictXml.attributes([{ name: "priority", value: "3" }], strict.nodes.item)).toEqual({
      priority: 3,
    })
    expect(
      refused(() =>
        strictXml.attributes([{ name: "priority", value: "false" }], strict.nodes.item),
      ),
    ).toBe("item: priority must be a number")
  })

  it("supports custom Standard Schema objects and rejects async validators", () => {
    const customSchema: AttrSchema = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate(value) {
          const obj = value as { tag?: unknown; count?: unknown }
          if (typeof obj.tag !== "string" || obj.tag.length < 2) {
            return { issues: [{ message: "too short", path: [{ key: "tag" }] }] }
          }
          if (typeof obj.count !== "number" || obj.count < 0) {
            return { issues: [{ message: "must be non-negative", path: ["count"] }] }
          }
          return { value: obj }
        },
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: {
              tag: { type: "string" },
              count: { type: "integer" },
            },
          }),
          output: () => ({}),
        },
      },
    }

    const custom = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "text*", attrs: { tag: { default: "ok" }, count: { default: 0 } } },
        text: {},
      },
    })
    const customXml = new Xml({ schema: custom, attrSchemas: { box: customSchema } })

    const [built] = customXml.blocks('<box tag="math" count="4">x</box>')
    expect(built!.attrs).toEqual({ tag: "math", count: 4 })
    expect(refused(() => customXml.blocks('<box tag="a">x</box>'))).toBe("box: tag: too short")
    expect(refused(() => customXml.blocks('<box count="-1">x</box>'))).toBe(
      "box: count: must be non-negative",
    )

    const asyncSchema: AttrSchema = {
      "~standard": {
        version: 1,
        vendor: "async",
        validate: () => Promise.resolve({ value: {} }),
        jsonSchema: {
          input: () => ({ type: "object", properties: { tag: { type: "string" } } }),
          output: () => ({}),
        },
      },
    }
    const asyncOne = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "text*", attrs: { tag: { default: "" } } },
        text: {},
      },
    })
    const asyncXml = new Xml({ schema: asyncOne, attrSchemas: { box: asyncSchema } })
    expect(() => asyncXml.blocks("<box>x</box>")).toThrow(
      "Standard Schema definitions must validate synchronously",
    )
  })

  it("reports the schema constraint directly on text attrs even for JSON-like text", () => {
    const coded = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: { content: "text*", attrs: { code: { default: "" } } },
        text: {},
      },
    })
    const codeXml = new Xml({
      schema: coded,
      attrSchemas: { p: ark({ code: "string >= 5" }) },
    })
    expect(refused(() => codeXml.blocks('<p code="42">x</p>'))).toBe(
      "p: code must be at least 5 characters",
    )
  })

  it("reads an object attr when declared as an object schema and handles Object-method names", () => {
    const obj = { "a.b": 1, "c d": [2], "0": "x", q: `it's "quoted"` }
    const objXml = new Xml({
      schema,
      attrSchemas: {
        ...attrSchemas,
        section: ark({
          color: ark({ "[string]": "unknown" }).or("null"),
          owner: ark({ id: "string" }).or("null"),
        }),
      },
    })
    const { doc: one, idList: ids } = docWithIds(
      schema.nodes.section.create({ id: "s", color: obj }, [
        schema.nodes.title.create(),
        paragraph(),
      ]),
    )
    const body = objXml.write(one, ids).split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: objXml.rewrite(body, one, ids) }).steps).toEqual(
      [],
    )

    const named = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "text*", attrs: { constructor: { default: "" } } },
        text: {},
      },
    })
    const namedXml = new Xml({
      schema: named,
      attrSchemas: { paragraph: ark({ constructor: "string" }) },
    })
    expect(namedXml.blocks('<paragraph constructor="x">a</paragraph>')[0]!.attrs).toEqual({
      constructor: "x",
    })
    expect(namedXml.blocks("<paragraph>a</paragraph>")[0]!.attrs).toEqual({ constructor: "" })
  })

  it("omits block id schema attr, uses newBlockAttrs, and refuses missing required attrs", () => {
    const { doc: one, idList: ids } = docWithIds(section("Only"))
    expect(xml.write(one, ids)).not.toContain('Only"')
    expect(xml.blocks("<section><title>New</title></section>")[0]!.attrs.id).toBe("new")
    expect(xml.blocks("<stamp/>")[0]!.attrs).toEqual({ serial: "fresh" })
    expect(refused(() => xml.inline("<comment>hi</comment>", paragraph()))).toBe(
      '<comment> needs the attribute "id"',
    )
    expect(refused(() => xml.find("<link>hi</link>"))).toBe('<link> needs the attribute "href"')
  })

  it("refuses attrs a Standard Schema takes when ProseMirror validate disagrees", () => {
    const numeric = (value: unknown) => {
      if (value !== 1) throw new Error("must be 1")
    }
    const sized = new Schema({
      nodes: {
        doc: { content: "(p | q)+" },
        p: { content: "text*", attrs: { size: { default: 1, validate: numeric } } },
        q: { content: "text*", attrs: { size: { default: 1, validate: numeric } } },
        text: {},
      },
      marks: { link: { attrs: { href: { validate: "string" } } } },
    })
    const sizedXml = new Xml({
      schema: sized,
      attrSchemas: {
        p: ark({ size: "number" }),
        q: ark({ size: "number" }),
        link: ark({ href: "number" }),
      },
    })
    expect(refused(() => sizedXml.blocks('<p size="2">a</p>'))).toBe("<p> size can't be 2")
    expect(refused(() => sizedXml.blocks('<p><link href="5">a</link></p>'))).toBe(
      "<link> href can't be 5",
    )
    const one = sized.nodes.doc.create(null, sized.nodes.p.create(null, sized.text("a")))
    const ids = IdList.new().insertAfter(null, { bunchId: "s", counter: 0 }, one.content.size)
    const [pId] = idsOf(one, ids, "p", sizedXml)
    expect(refused(() => sizedXml.rewrite(`<p id="${pId}" size="2">a</p>`, one, ids))).toBe(
      "<p> size can't be 2",
    )
    expect(
      refused(() =>
        edit(one, ids, {
          op: "rewrite",
          nodes: [{ kind: "text", id: pId!, attrs: { size: 2 }, inline: [sized.text("a")] }],
        }),
      ),
    ).toBe("<p> size can't be 2")
    expect(
      refused(() =>
        edit(one, ids, {
          op: "set",
          blocks: [{ id: pId!, type: sized.nodes.q, attrs: { size: "big" } }],
        }),
      ),
    ).toBe('<q> size can\'t be "big"')
  })

  it("rewrites text beside a default its validate refuses, while refusing attr steps or invalid defaults on create/retype", () => {
    const sourced = new Schema({
      nodes: {
        doc: { content: "(p | q)+" },
        p: {
          content: "text*",
          attrs: { src: { default: null, validate: "string" }, w: { default: 1 } },
        },
        q: { content: "text*" },
        text: {},
      },
    })
    const sourcedXml = new Xml({
      schema: sourced,
      attrSchemas: { p: ark({ src: "string", w: "number" }) },
    })
    expect(refused(() => sourcedXml.blocks("<p>hi</p>"))).toBe("<p> src can't be null")

    const one = sourced.nodes.doc.create(null, sourced.nodes.p.create(null, sourced.text("hi")))
    const ids = IdList.new().insertAfter(null, { bunchId: "v", counter: 0 }, one.content.size)
    const [pId] = idsOf(one, ids, "p", sourcedXml)
    const nodes = sourcedXml.rewrite(`<p id="${pId}">hi there</p>`, one, ids)
    expect(edit(one, ids, { op: "rewrite", nodes }).doc.textContent).toBe("hi there")
    expect(
      refused(() => edit(one, ids, { op: "set", blocks: [{ id: pId!, attrs: { w: 2 } }] })),
    ).toBe("<p> src can't be null")

    const two = sourced.nodes.doc.create(null, sourced.nodes.q.create(null, sourced.text("a")))
    const twoIds = IdList.new().insertAfter(null, { bunchId: "q", counter: 0 }, two.content.size)
    const [qId] = idsOf(two, twoIds, "q", sourcedXml)
    expect(
      refused(() =>
        edit(two, twoIds, { op: "set", blocks: [{ id: qId!, type: sourced.nodes.p, attrs: {} }] }),
      ),
    ).toBe("<p> src can't be null")
  })

  it("skips undefined attrs in XML and keeps block hidden id on nullable rewrite", () => {
    const [block] = xml.blocks('<paragraph><link href="404" title="2024">x</link></paragraph>')
    expect(block!.firstChild!.marks[0]!.attrs).toEqual({ href: "404", title: "2024" })
    const [nulled] = xml.blocks('<paragraph><link href="[1]" title="null">x</link></paragraph>')
    expect(nulled!.firstChild!.marks[0]!.attrs).toEqual({ href: "[1]", title: "null" })

    const colored = schema.nodes.section.create({ id: "s", color: "red" }, title("T"))
    const { doc: secDoc, idList: secIds } = docWithIds(colored)
    const [secId] = idsOf(secDoc, secIds, "section")
    const [titleId] = idsOf(secDoc, secIds, "title")
    const rewritten = edit(secDoc, secIds, {
      op: "rewrite",
      nodes: xml.rewrite(
        `<section id="${secId}"><keep id="${titleId}"/></section>`,
        secDoc,
        secIds,
      ),
    }).doc.child(0)
    expect(rewritten.attrs).toEqual({ id: "s", color: null, owner: null })

    const withUndef = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: { content: "text*", attrs: { opt: { default: undefined } } },
        text: {},
      },
    })
    const undefXml = new Xml({
      schema: withUndef,
      attrSchemas: { p: ark({ "opt?": "string | undefined" }) },
    })
    const undefDoc = withUndef.nodes.doc.create(null, withUndef.nodes.p.create())
    const undefIds = IdList.new().insertAfter(
      null,
      { bunchId: "x", counter: 0 },
      undefDoc.content.size,
    )
    expect(undefXml.write(undefDoc, undefIds)).toBe('<doc>\n  <p id="x:0"></p>\n</doc>')
  })

  it("derives formats through allOf and recursive $ref JSON Schemas", () => {
    const refSchema: AttrSchema = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({
            $defs: {
              Tag: { type: "string" },
              LinkNode: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  next: { anyOf: [{ $ref: "#/$defs/LinkNode" }, { type: "null" }] },
                },
              },
            },
            type: "object",
            properties: {
              tag: { allOf: [{ $ref: "#/$defs/Tag" }, { minLength: 2 }] },
              chain: { $ref: "#/$defs/LinkNode" },
            },
          }),
          output: () => ({}),
        },
      },
    }
    const graph = new Schema({
      nodes: {
        doc: { content: "item+" },
        item: {
          content: "text*",
          attrs: { tag: { default: "" }, chain: { default: null } },
        },
        text: {},
      },
    })
    const graphXml = new Xml({ schema: graph, attrSchemas: { item: refSchema } })
    const [item] = graphXml.blocks(
      '<item tag="42" chain=\'{"label":"a","next":{"label":"b","next":null}}\'>x</item>',
    )
    expect(item!.attrs).toEqual({
      tag: "42",
      chain: { label: "a", next: { label: "b", next: null } },
    })
  })

  it("accepts ArkType object schemas directly and preserves transformed nulls on rewrite", () => {
    const arkDocSchema = new Schema({
      nodes: {
        doc: { content: "card+" },
        card: {
          content: "text*",
          attrs: {
            level: { default: 1 },
            color: { default: null },
            visible: { default: false },
            tags: { default: [] },
            range: { default: null },
          },
        },
        text: {},
      },
    })
    const cardContract = ark({
      level: "1 <= number.integer <= 4 = 1",
      color: "string | null",
      visible: "boolean",
      tags: "string[]",
      range: ark({ start: "number.integer", end: "number.integer" })
        .narrow((r) => r.start <= r.end)
        .or("null"),
    })
    const arkXml = new Xml({ schema: arkDocSchema, attrSchemas: { card: cardContract } })
    const card = arkDocSchema.nodes.card.create(
      {
        level: 3,
        color: "123",
        visible: true,
        tags: ["a", "b"],
        range: { start: 1, end: 4 },
      },
      arkDocSchema.text("body"),
    )
    const one = arkDocSchema.nodes.doc.create(null, card)
    const ids = IdList.new().insertAfter(null, { bunchId: "a", counter: 0 }, one.content.size)
    const written = arkXml.write(one, ids)
    expect(written).toContain('level="3"')
    expect(written).toContain('color="123"')
    expect(written).toContain('visible="true"')

    const body = written.replace(/^<doc>|<\/doc>$/g, "")
    expect(edit(one, ids, { op: "rewrite", nodes: arkXml.rewrite(body, one, ids) }).steps).toEqual(
      [],
    )

    expect(refused(() => arkXml.blocks('<card level="5">x</card>'))).toBe(
      "card: level must be at most 4",
    )
    expect(refused(() => arkXml.blocks('<card range=\'{"start":9,"end":2}\'>x</card>'))).toContain(
      "card: range",
    )

    const normalizingSchema = new Schema({
      nodes: {
        doc: { content: "card+" },
        card: { content: "text*", attrs: { tag: { default: null } } },
        text: {},
      },
    })
    const normalizingXml = new Xml({
      schema: normalizingSchema,
      attrSchemas: {
        card: ark({
          tag: ark("string | null").pipe((v) => (v === "" ? null : v)),
        }),
      },
    })
    const normDoc = normalizingSchema.nodes.doc.create(
      null,
      normalizingSchema.nodes.card.create({ tag: "old" }, normalizingSchema.text("body")),
    )
    const normIds = IdList.new().insertAfter(
      null,
      { bunchId: "n", counter: 0 },
      normDoc.content.size,
    )
    const [normId] = idsOf(normDoc, normIds, "card", normalizingXml)
    expect(
      normalizingXml.rewrite(`<card id="${normId}" tag="">body</card>`, normDoc, normIds),
    ).toMatchObject([{ attrs: { tag: null } }])
  })

  it("intersects allOf property constraints and keeps sibling properties alongside combinators", () => {
    const boxSchema = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "text*", attrs: { count: { default: 0 } } },
        text: {},
      },
    })

    const intersected: AttrSchema = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({
            type: "object",
            allOf: [
              {
                type: "object",
                properties: { count: { anyOf: [{ type: "string" }, { type: "number" }] } },
              },
              { type: "object", properties: { count: { type: "number" } } },
            ],
          }),
          output: () => ({}),
        },
      },
    }
    const intersectedXml = new Xml({ schema: boxSchema, attrSchemas: { box: intersected } })
    expect(intersectedXml.blocks('<box count="42">x</box>')[0]!.attrs).toEqual({ count: 42 })

    const withSibling: AttrSchema = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { count: { type: "number" } },
            allOf: [{ required: ["count"] }],
          }),
          output: () => ({}),
        },
      },
    }
    const siblingXml = new Xml({ schema: boxSchema, attrSchemas: { box: withSibling } })
    expect(siblingXml.blocks('<box count="7">x</box>')[0]!.attrs).toEqual({ count: 7 })
  })
})
