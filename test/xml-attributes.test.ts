import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import * as z from "zod"

import { edit } from "../src"
import { toXml, Xml } from "../src/xml"
import { docWithIds, idsOf, paragraph, refused, schema, section, title, xml } from "./support"

describe("attributes and Option B formats", () => {
  it("reads text attrs verbatim and json attrs as JSON, checked by attrSchemas", () => {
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

  it("infers json/text from defaults and validate, and honors attrFormats", () => {
    const typed = new Schema({
      nodes: {
        doc: { content: "figure*" },
        figure: {
          content: "inline*",
          attrs: {
            meta: { default: null },
            width: { default: null, validate: "number|null" },
            tags: { default: [] },
            alt: {},
            list: { default: null },
            caption: { default: "" },
            flag: { default: false },
          },
        },
        text: { group: "inline" },
        mention: { group: "inline", inline: true, attrs: { name: { default: "" } } },
      },
    })
    const figureXml = new Xml({
      schema: typed,
      attrFormats: { figure: { meta: "json", list: "json" } },
    })
    const figure = typed.nodes.figure.create(
      {
        meta: { a: "b", n: 2 },
        width: 300,
        tags: ["007", "x"],
        alt: "42",
        list: [],
        caption: "7",
        flag: true,
      },
      [typed.text("use <paragraph> & <figure> here "), typed.nodes.mention.create({ name: "a>b" })],
    )
    const one = typed.nodes.doc.create(null, figure)
    const ids = IdList.new().insertAfter(null, { bunchId: "p", counter: 0 }, one.content.size)
    const body = figureXml.write(one, ids).replace(/^<doc>|<\/doc>$/g, "")
    const nodes = figureXml.rewrite(body, one, ids)
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])

    const [made] = figureXml.blocks('<figure width="300" alt="42" caption="7">x</figure>')
    expect(made!.attrs).toMatchObject({ width: 300, alt: "42", caption: "7" })
  })

  it("lets attrFormats override inferred defaults and reads null on non-null json attrs", () => {
    const custom = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: {
          content: "text*",
          attrs: {
            code: { default: 2 },
            payload: { default: "" },
          },
        },
        text: {},
      },
    })
    const customXml = new Xml({
      schema: custom,
      attrFormats: { box: { code: "text", payload: "json" } },
    })
    expect(
      customXml.attributes(
        [
          { name: "code", value: "2" },
          { name: "payload", value: '{"k":1}' },
        ],
        custom.nodes.box,
      ),
    ).toEqual({ code: "2", payload: { k: 1 } })
    expect(
      refused(() => customXml.attributes([{ name: "payload", value: "{bad" }], custom.nodes.box)),
    ).toBe('box payload must be valid JSON, not "{bad"')

    expect(xml.attributes([{ name: "level", value: "null" }], schema.nodes.heading)).toEqual({
      level: null,
    })
    expect(xml.attributes([{ name: "tags", value: "null" }], schema.nodes.paragraph)).toEqual({
      tags: null,
    })
  })

  it("refuses unknown, invalid, or type-mismatched attrs across number, boolean, array, and object types", () => {
    const typed = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: {
          content: "text*",
          attrs: { flag: { default: false }, meta: { default: {} } },
        },
        text: {},
      },
    })
    const typedXml = new Xml({ schema: typed })
    const refusedAttrs = (attrs: [string, string][], type = schema.nodes.section, reader = xml) =>
      refused(() =>
        reader.attributes(
          attrs.map(([name, value]) => ({ name, value })),
          type,
        ),
      )

    expect(refusedAttrs([["id", "x"]])).toBe('<section> has no attribute "id"')
    expect(refusedAttrs([["__proto__", "x"]])).toBe('<section> has no attribute "__proto__"')
    expect(refusedAttrs([["owner", '{"id":"x","since":"soon"}']])).toBe(
      "section owner.since is invalid: Invalid input: expected number, received string",
    )
    expect(refusedAttrs([["owner", "{bad"]])).toBe('section owner must be valid JSON, not "{bad"')
    expect(refusedAttrs([["level", "high"]], schema.nodes.heading)).toBe(
      'heading level is a number, not "high"',
    )
    expect(refusedAttrs([["level", '"high"']], schema.nodes.heading)).toBe(
      'heading level is a number, not "\\"high\\""',
    )
    expect(refusedAttrs([["tags", "a"]], schema.nodes.paragraph)).toBe(
      "paragraph tags is an array, written as JSON",
    )
    expect(refusedAttrs([["flag", "maybe"]], typed.nodes.box, typedXml)).toBe(
      'box flag is true or false, not "maybe"',
    )
    expect(refusedAttrs([["flag", "123"]], typed.nodes.box, typedXml)).toBe(
      'box flag is true or false, not "123"',
    )
    expect(refusedAttrs([["meta", "bad"]], typed.nodes.box, typedXml)).toBe(
      "box meta is an object, written as JSON",
    )
    expect(refusedAttrs([["meta", "123"]], typed.nodes.box, typedXml)).toBe(
      "box meta is an object, written as JSON",
    )
  })

  it("runs ProseMirror validate directly in attributes when no zod schema is configured", () => {
    const validated = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: {
          content: "text*",
          attrs: {
            even: {
              default: 2,
              validate: (value: unknown) => {
                if (typeof value !== "number" || value % 2 !== 0) throw new Error("odd")
              },
            },
          },
        },
        text: {},
      },
    })
    const valXml = new Xml({ schema: validated })
    expect(
      refused(() => valXml.attributes([{ name: "even", value: "3" }], validated.nodes.p)),
    ).toBe("<p> even can't be 3")
  })

  it("reports the zod constraint issue directly on text attrs even for JSON-like text", () => {
    const coded = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: { content: "text*", attrs: { code: { default: "" } } },
        text: {},
      },
    })
    const codeXml = new Xml({
      schema: coded,
      attrSchemas: { p: z.object({ code: z.string().min(5) }) },
    })
    expect(refused(() => codeXml.blocks('<p code="42">x</p>'))).toBe(
      'p code can\'t be "42": Too small: expected string to have >=5 characters',
    )
  })

  it("supports nullable string attrs explicitly declared as json", () => {
    const nullableXml = new Xml({
      schema,
      attrFormats: { section: { color: "json", owner: "json" } },
    })
    const colored = schema.nodes.section.create({ id: "s", color: "red" }, title("T"))
    const { doc: one, idList: ids } = docWithIds(colored)
    const [secId] = idsOf(one, ids, "section")
    const [titleId] = idsOf(one, ids, "title")
    expect(
      edit(one, ids, {
        op: "rewrite",
        nodes: nullableXml.rewrite(
          `<section id="${secId}" color="null"><keep id="${titleId}"/></section>`,
          one,
          ids,
        ),
      }).doc.child(0).attrs.color,
    ).toBeNull()
    expect(
      nullableXml.attributes([{ name: "color", value: '"null"' }], schema.nodes.section),
    ).toEqual({ color: "null" })
  })

  it("writes an object attr with arbitrary keys as JSON, and reads Object-method attr names", () => {
    const obj = { "a.b": 1, "c d": [2], "0": "x", q: `it's "quoted"` }
    const objXml = new Xml({
      schema,
      attrFormats: { section: { color: "json", owner: "json" } },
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
    const namedXml = new Xml({ schema: named })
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

  it("refuses attrs a zod schema takes when ProseMirror validate disagrees", () => {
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
    const loose = z.union([z.number(), z.string()])
    const sizedXml = new Xml({
      schema: sized,
      attrSchemas: { p: z.object({ size: loose }), link: z.object({ href: loose }) },
      attrFormats: { link: { href: "json" } },
    })
    expect(refused(() => sizedXml.blocks('<p size="2">a</p>'))).toBe("<p> size can't be 2")
    expect(refused(() => sizedXml.blocks('<p><link href="5">a</link></p>'))).toBe(
      "<link> href can't be 5",
    )
    const one = sized.nodes.doc.create(null, sized.nodes.p.create(null, sized.text("a")))
    const ids = IdList.new().insertAfter(null, { bunchId: "s", counter: 0 }, one.content.size)
    const [pId] = idsOf(one, ids, "p")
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
    const sourcedXml = new Xml({ schema: sourced })
    expect(refused(() => sourcedXml.blocks("<p>hi</p>"))).toBe("<p> src can't be null")

    const one = sourced.nodes.doc.create(null, sourced.nodes.p.create(null, sourced.text("hi")))
    const ids = IdList.new().insertAfter(null, { bunchId: "v", counter: 0 }, one.content.size)
    const [pId] = idsOf(one, ids, "p")
    const nodes = sourcedXml.rewrite(`<p id="${pId}">hi there</p>`, one, ids)
    expect(edit(one, ids, { op: "rewrite", nodes }).doc.textContent).toBe("hi there")
    expect(
      refused(() => edit(one, ids, { op: "set", blocks: [{ id: pId!, attrs: { w: 2 } }] })),
    ).toBe("<p> src can't be null")

    const two = sourced.nodes.doc.create(null, sourced.nodes.q.create(null, sourced.text("a")))
    const twoIds = IdList.new().insertAfter(null, { bunchId: "q", counter: 0 }, two.content.size)
    const [qId] = idsOf(two, twoIds, "q")
    expect(
      refused(() =>
        edit(two, twoIds, { op: "set", blocks: [{ id: qId!, type: sourced.nodes.p, attrs: {} }] }),
      ),
    ).toBe("<p> src can't be null")
  })

  it("skips undefined attrs in XML and reads string|null validate attrs cleanly", () => {
    const [block] = xml.blocks('<paragraph><link href="404" title="2024">x</link></paragraph>')
    expect(block!.firstChild!.marks[0]!.attrs).toEqual({ href: "404", title: "2024" })
    const [nulled] = xml.blocks('<paragraph><link href="[1]" title="null">x</link></paragraph>')
    expect(nulled!.firstChild!.marks[0]!.attrs).toEqual({ href: "[1]", title: "null" })

    const withUndef = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: { content: "text*", attrs: { opt: { default: undefined } } },
        text: {},
      },
    })
    const undefDoc = withUndef.nodes.doc.create(null, withUndef.nodes.p.create())
    const undefIds = IdList.new().insertAfter(
      null,
      { bunchId: "x", counter: 0 },
      undefDoc.content.size,
    )
    expect(toXml(undefDoc, undefIds)).toBe('<doc>\n  <p id="x:0"></p>\n</doc>')
  })
})
