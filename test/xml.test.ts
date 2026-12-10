import { IdList } from "articulated"
import { type Node as PMNode, Schema } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import * as z from "zod"

import { edit } from "../src"
import { toXml, XmlReader } from "../src/xml"
import {
  docWithIds,
  idsOf,
  paragraph,
  parser,
  reader,
  refused,
  schema,
  section,
  text,
  title,
} from "./support"

const mention = schema.nodes.mention.create({ name: "Ada" })
const { doc, idList } = docWithIds(
  schema.nodes.section.create({ id: "Warm-up", color: "red", owner: { id: "o1", since: 3 } }, [
    schema.nodes.title.create({ level: 1 }, schema.text("Warm-up")),
    schema.nodes.paragraph.create({ tags: ["a", "b"] }, [
      text("Tom & "),
      mention,
      text(" <say> "),
      schema.text("hi", [
        schema.marks.highlight.create({ color: "blue" }),
        schema.marks.bold.create(),
      ]),
    ]),
    schema.nodes.note.create(null, paragraph(text("Inside."))),
    schema.nodes.divider.create(),
  ]),
)

describe("toXml", () => {
  it("writes each block with its id, attrs that aren't defaults as text or JSON, and marks around text", () => {
    expect(toXml(doc, idList)).toBe(
      [
        "<doc>",
        `  <section id="base:0" color="red" owner='{"id":"o1","since":3}'>`,
        '    <title id="base:1">Warm-up</title>',
        `    <paragraph id="base:10" tags='["a","b"]'>Tom &amp; <mention name="Ada"/> &lt;say> <bold><highlight color="blue">hi</highlight></bold></paragraph>`,
        '    <note id="base:28">',
        '      <paragraph id="base:29">Inside.</paragraph>',
        "    </note>",
        '    <divider id="base:39"/>',
        "  </section>",
        "</doc>",
      ].join("\n"),
    )
  })

  it("round-trips: the blocks read back from the XML are the doc's blocks", () => {
    const written = toXml(doc, idList)
      .replace(/ id="[^"]*"/g, "")
      .replace(/^<doc>|<\/doc>$/g, "")
    const [read] = reader.blocks(written)
    expect(read.toJSON()).toEqual({
      ...doc.child(0).toJSON(),
      attrs: { ...doc.child(0).attrs, id: "new" },
    })
  })
})

describe("XmlReader", () => {
  it("reads attrs as JSON where they are, checked by their zod field, or typed like their default", () => {
    expect(
      reader.attributes([{ name: "owner", value: '{"id":"x","since":4}' }], schema.nodes.section),
    ).toEqual({ owner: { id: "x", since: 4 } })
    expect(reader.attributes([{ name: "level", value: "3" }], schema.nodes.heading)).toEqual({
      level: 3,
    })
    expect(reader.attributes([{ name: "owner", value: "null" }], schema.nodes.section)).toEqual({
      owner: null,
    })
  })

  it("refuses attrs that don't fit", () => {
    const refusedAttrs = (attrs: [string, string][], type = schema.nodes.section) =>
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
    expect(refusedAttrs([["level", "high"]], schema.nodes.heading)).toBe(
      'heading level is a number, not "high"',
    )
    expect(refusedAttrs([["tags", "a"]], schema.nodes.paragraph)).toBe(
      "paragraph tags is an array, written as JSON",
    )
  })

  it("reads its own XML back unchanged, with no zod fields to type the attrs", () => {
    const plain = new Schema({
      nodes: {
        doc: { content: "figure*" },
        figure: {
          content: "inline*",
          attrs: {
            meta: { default: null },
            width: { default: null },
            tags: { default: [] },
            alt: {},
            list: { default: null },
            caption: { default: "" },
          },
        },
        text: { group: "inline" },
        mention: { group: "inline", inline: true, attrs: { name: { default: "" } } },
      },
    })
    const figure = plain.nodes.figure.create(
      {
        meta: { a: "b", n: 2 },
        width: 300,
        tags: ["007", "x"],
        alt: "42",
        list: [],
        caption: "a\tb  c",
      },
      [plain.text("use <paragraph> & <figure> here "), plain.nodes.mention.create({ name: "a>b" })],
    )
    const doc = plain.nodes.doc.create(null, figure)
    const idList = IdList.new().insertAfter(null, { bunchId: "p", counter: 0 }, doc.content.size)
    const written = toXml(doc, idList).replace(/^<doc>|<\/doc>$/g, "")
    const plainReader = new XmlReader({ schema: plain, parser })
    const nodes = plainReader.rewrite(written, doc, idList)
    expect(edit(doc, idList, { op: "rewrite", nodes }).steps).toEqual([])
    expect(nodes[0]).toMatchObject({
      attrs: { meta: { a: "b", n: 2 }, width: 300, tags: ["007", "x"], alt: "42", list: [] },
    })
    const [made] = plainReader.blocks('<figure width="300" alt="42" caption="7">x</figure>')
    expect(made.attrs).toMatchObject({ width: 300, alt: 42, caption: "7" })
    const named = plain.nodes.mention.create({ name: "null" })
    expect(
      plainReader.attributes([{ name: "name", value: "null" }], plain.nodes.mention, named.attrs),
    ).toEqual({ name: "null" })
  })

  it("reads a zod field as JSON first, then as text", () => {
    const unionReader = new XmlReader({
      schema,
      parser,
      attrSchemas: { heading: z.object({ level: z.union([z.number(), z.null()]) }) },
    })
    expect(unionReader.attributes([{ name: "level", value: "3" }], schema.nodes.heading)).toEqual({
      level: 3,
    })
  })

  it("reads inline text as written, and a block's without the line breaks at its ends", () => {
    const inline = reader.inline(' a\n   <bold>b</bold> <mention name="Ada"/> ', paragraph())
    expect(inline.map((node) => node.toJSON())).toEqual([
      { type: "text", text: " a\n   " },
      { type: "text", text: "b", marks: [{ type: "bold" }] },
      { type: "text", text: " " },
      { type: "mention", attrs: { id: null, name: "Ada" } },
      { type: "text", text: " " },
    ])
    const blockText = (xml: string) =>
      reader.blocks(`<paragraph>${xml}</paragraph>`)[0]!.textContent
    expect(blockText("\n  a \n")).toBe("a")
    expect(blockText(" a ")).toBe(" a ")
    const nbsp = String.fromCharCode(0xa0)
    expect(blockText(`\n${nbsp}a${nbsp}\n`)).toBe(`${nbsp}a${nbsp}`)
  })

  it("reads a doc's own XML back as no change: spaces, line breaks and pre text included", () => {
    const pre = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { content: "text*", group: "block" },
        code: { content: "text*", group: "block", code: true, whitespace: "pre" },
        text: {},
      },
    })
    const preReader = new XmlReader({ schema: pre, parser })
    const one = pre.nodes.doc.create(null, [
      pre.nodes.paragraph.create(null, pre.text(" hi there ")),
      pre.nodes.paragraph.create(null, pre.text("a\nb")),
      pre.nodes.paragraph.create(null, pre.text("hi\n")),
      pre.nodes.paragraph.create(null, pre.text("\nlead")),
      pre.nodes.paragraph.create(null, pre.text("a\rb")),
      pre.nodes.paragraph.create(null, pre.text(String.fromCharCode(0x2028, 97, 0x85, 98, 0x2029))),
      pre.nodes.code.create(null, pre.text("\nif (x) {\n  y()\n}\n")),
    ])
    const ids = IdList.new().insertAfter(null, { bunchId: "b", counter: 0 }, one.content.size)
    const body = toXml(one, ids).split("\n").slice(1, -1).join("\n")
    const tr = edit(one, ids, { op: "rewrite", nodes: preReader.rewrite(body, one, ids) })
    expect(tr.steps).toEqual([])
    const code = toXml(one, ids).match(/<code id="([^"]+)"/)![1]
    const found = edit(one, ids, {
      op: "replace",
      in: code,
      find: preReader.find("{\n  y()"),
      content: [pre.text("{\n  z()")],
    })
    expect(found.doc.child(6).textContent).toBe("\nif (x) {\n  z()\n}\n")
    expect(preReader.blocks("<paragraph>\n  hi\n</paragraph>")[0]!.textContent).toBe("hi")
  })

  it("writes an object attr with any keys as JSON, and an id on an inline node or mark, and reads them back", () => {
    const owner = { "a.b": 1, "c d": [2], "0": "x", q: `it's "quoted"` }
    const { doc: one, idList: ids } = docWithIds(
      schema.nodes.section.create({ id: "s", color: owner }, [
        schema.nodes.title.create(),
        paragraph(
          schema.text("hi", [schema.marks.comment.create({ id: "c1" })]),
          schema.nodes.mention.create({ id: "u1", name: "Ada" }),
        ),
      ]),
    )
    const xml = toXml(one, ids)
    expect(xml).toContain(`<comment id="c1">hi</comment><mention id="u1" name="Ada"/>`)
    const body = xml.split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: reader.rewrite(body, one, ids) }).steps).toEqual(
      [],
    )
  })

  it("gives new nodes their new attrs", () => {
    const [made] = reader.blocks("<section><title>New</title></section>")
    expect(made.attrs.id).toBe("new")
  })

  it("reads a rewrite: ids, kept nodes, new blocks, and defaults for attrs left out", () => {
    const [rewrite] = reader.rewrite(
      '<section id="base:0"><keep id="base:1"/><paragraph>New</paragraph></section>',
      doc,
      idList,
    )
    expect(rewrite).toMatchObject({
      kind: "container",
      id: "base:0",
      attrs: { color: null, owner: null },
      children: [{ kind: "keep", id: "base:1" }, { kind: "new" }],
    })
  })

  it("refuses XML it can't read into the doc", () => {
    expect(refused(() => reader.blocks("<paragraph>"))).toContain("content is not valid XML")
    expect(refused(() => reader.blocks("loose text"))).toContain("is outside a block")
    expect(refused(() => reader.blocks('<paragraph id="base:3">Hi</paragraph>'))).toContain(
      "new blocks are written without ids",
    )
    expect(refused(() => reader.blocks("<mention/>"))).toBe("<mention> is not a block")
    expect(refused(() => reader.blocks("<divider><paragraph/></divider>"))).toBe(
      "<divider> holds no content; write it as <divider .../>",
    )
    expect(refused(() => reader.inline("<paragraph>x</paragraph>", paragraph()))).toBe(
      "<paragraph> is not a mark or an inline node",
    )
    expect(refused(() => reader.inline("&lt;bold&gt;x", paragraph()))).toContain(
      "escaped <bold> tag",
    )
    expect(refused(() => reader.blocks("<note><divider/></note>"))).toContain(
      "<note> cannot hold that content",
    )
    const rewrite = (xml: string) => refused(() => reader.rewrite(xml, doc, idList))
    expect(rewrite("<paragraph>x</paragraph>")).toContain("but <paragraph> has none")
    expect(rewrite('<section id="base:0"><keep/></section>')).toBe(
      "<keep> takes the id of the node it keeps",
    )
    expect(rewrite('<section id="base:0"><keep id="base:1">x</keep></section>')).toBe(
      '<keep> holds no content; write it as <keep id="base:1"/>',
    )
    expect(rewrite('<section id="base:0"><keep id="base:1" at="2"/></section>')).toBe(
      '<keep> has no attribute "at"',
    )
    expect(rewrite('<keep id="base:1"/>')).toBe(
      "<keep> goes inside a node being rewritten, in place of a child",
    )
    expect(rewrite('<paragraph id="base:10">&lt;bold&gt;x</paragraph>')).toContain(
      "escaped <bold> tag",
    )
    expect(refused(() => reader.inline("<footnote>&lt;bold>x</footnote>", paragraph()))).toContain(
      "escaped <bold> tag",
    )
    expect(reader.inline("&lt;bold> y", paragraph(text("a <bold> x")))[0]!.text).toBe("<bold> y")
    expect(reader.inline("use &lt;text> and &lt;title>", paragraph())[0]!.text).toBe(
      "use <text> and <title>",
    )
    expect(reader.blocks("<code>&lt;bold>Page&lt;/bold></code>")[0]!.textContent).toBe(
      "<bold>Page</bold>",
    )
  })

  it("rewrites inline nodes and marks with their own XML as no change", () => {
    const fresh = new XmlReader({
      schema,
      parser,
      newBlockAttrs: (type) => (type.name === "section" ? { id: "fresh" } : {}),
    })
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        paragraph(
          schema.nodes.mention.create({ id: "42", name: "Ada" }),
          schema.nodes.mention.create({ name: "null" }),
          schema.text("hi", [schema.marks.comment.create({ id: "7" })]),
        ),
      ),
    )
    const body = toXml(one, ids).split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: fresh.rewrite(body, one, ids) }).steps).toEqual(
      [],
    )
    expect(fresh.blocks("<section><title>New</title></section>")[0]!.attrs.id).toBe("fresh")
    expect(toXml(one, ids)).toContain(`<mention id='"42"' name="Ada"/>`)
    const numbery = schema.nodes.section.create({ color: "123" }, title("T"))
    const { doc: two, idList: twoIds } = docWithIds(numbery)
    const written = toXml(two, twoIds)
      .split("\n")[1]!
      .replace(/ id="[^"]+"/g, "")
    expect(reader.blocks(`${written}<title>T</title></section>`)[0]!.attrs.color).toBe("123")
  })
})

describe("find text copied from the XML", () => {
  it("reads the text with each inline node as one character, or as written if it isn't XML", () => {
    expect(reader.find('Tom &amp; <mention name="a>b"/> <bold>hi</bold>')).toBe("Tom & ￼ hi")
    expect(reader.find("plain")).toBe("plain")
    expect(reader.find("Tom & Ada")).toBe("Tom & Ada")
  })

  it("refuses a find that is XML but not inline content", () => {
    expect(refused(() => reader.find("<paragraph>hi</paragraph>"))).toBe(
      "<paragraph> is not a mark or an inline node",
    )
  })
})

describe("inline nodes with content", () => {
  const { doc: one, idList: ids } = docWithIds(
    section(
      "Card",
      paragraph(
        text("a "),
        schema.nodes.footnote.create(null, schema.text("note", [schema.marks.bold.create()])),
        text(" target here"),
      ),
    ),
  )
  const xml = "<footnote><bold>note</bold></footnote>"

  it("writes and reads their content", () => {
    expect(toXml(one, ids)).toContain(`>a ${xml} target here</paragraph>`)
    const [read] = reader.inline(`a ${xml} target here`, paragraph()).slice(1, 2)
    expect(read.toJSON()).toEqual(one.child(0).child(1).child(1).toJSON())
  })

  it("counts one as one character, so a find can't land inside it", () => {
    const [only] = idsOf(one, ids, "paragraph")
    expect(
      edit(one, ids, { op: "replace", in: only, find: "a ￼ t", content: [text("b t")] })
        .doc.child(0)
        .child(1).textContent,
    ).toBe("b target here")
    expect(
      refused(() => edit(one, ids, { op: "replace", in: only, find: "￼", nth: 2, content: [] })),
    ).toBe('"￼" appears 1 times, so there is no match 2')
  })

  it("finds text after them, and finds them as copied from the XML", () => {
    const [only] = [...toXml(one, ids).matchAll(/<paragraph id="([^"]+)"/g)].map((m) => m[1])
    const tr = edit(one, ids, {
      op: "mark",
      in: only,
      find: "target",
      action: "add",
      mark: schema.marks.highlight.create(),
    })
    const marked = tr.doc.child(0).child(1).child(3)
    expect(marked.text).toBe("target")
    expect(marked.marks.map((mark) => mark.type.name)).toEqual(["highlight"])
    const replaced = edit(one, ids, {
      op: "replace",
      in: only,
      find: reader.find(`a ${xml}`),
      content: [text("b")],
    })
    expect(replaced.doc.child(0).child(1).textContent).toBe("b target here")
  })
})

describe("attrs", () => {
  it("reads null as null for an attr that isn't text, as toXml writes it", () => {
    expect(reader.attributes([{ name: "name", value: "null" }], schema.nodes.mention)).toEqual({
      name: "null",
    })
    expect(reader.attributes([{ name: "level", value: "null" }], schema.nodes.heading)).toEqual({
      level: null,
    })
  })

  it("leaves out a section's own id attr, which the XML's id stands in for", () => {
    const { doc: one, idList: ids } = docWithIds(section("Only"))
    expect(toXml(one, ids)).not.toContain('Only"')
  })

  it("refuses a new mark or node without an attr it needs", () => {
    expect(refused(() => reader.inline("<comment>hi</comment>", paragraph()))).toBe(
      '<comment> needs the attribute "id"',
    )
    expect(refused(() => reader.find("<link>hi</link>"))).toBe('<link> needs the attribute "href"')
  })

  it("reads an attr named like an Object method, such as constructor", () => {
    const named = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "text*", attrs: { constructor: { default: "" } } },
        text: {},
      },
    })
    const namedReader = new XmlReader({ schema: named, parser })
    const [block] = namedReader.blocks('<paragraph constructor="x">a</paragraph>')
    expect(block!.attrs).toEqual({ constructor: "x" })
    const [plain] = namedReader.blocks("<paragraph>a</paragraph>")
    expect(plain!.attrs).toEqual({ constructor: "" })
  })

  it("refuses an attr a zod field takes but its validate doesn't, whatever validate throws", () => {
    const numeric = (value: unknown) => {
      if (typeof value !== "number") throw new Error("not a number")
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
    const sizedReader = new XmlReader({
      schema: sized,
      parser,
      attrSchemas: { p: z.object({ size: loose }), link: z.object({ href: loose }) },
    })
    expect(refused(() => sizedReader.blocks('<p size="big">a</p>'))).toBe(
      '<p> size can\'t be "big"',
    )
    expect(refused(() => sizedReader.blocks('<p><link href="5">a</link></p>'))).toBe(
      "<link> href can't be 5",
    )
    const one = sized.nodes.doc.create(null, sized.nodes.p.create(null, sized.text("a")))
    const ids = IdList.new().insertAfter(null, { bunchId: "s", counter: 0 }, one.content.size)
    const id = toXml(one, ids).match(/<p id="([^"]+)"/)![1]!
    const nodes = sizedReader.rewrite(`<p id="${id}" size="big">a</p>`, one, ids)
    expect(refused(() => edit(one, ids, { op: "rewrite", nodes }))).toBe('<p> size can\'t be "big"')
    const retype = { id, type: sized.nodes.q, attrs: { size: "big" } }
    expect(refused(() => edit(one, ids, { op: "set", blocks: [retype] }))).toBe(
      '<q> size can\'t be "big"',
    )
  })

  it("rewrites text beside a default its validate refuses, but refuses an attr step over it", () => {
    const sourced = new Schema({
      nodes: {
        doc: { content: "p+" },
        p: {
          content: "text*",
          attrs: { src: { default: null, validate: "string" }, w: { default: 1 } },
        },
        text: {},
      },
    })
    const sourcedReader = new XmlReader({ schema: sourced, parser })
    const one = sourced.nodes.doc.create(null, sourced.nodes.p.create(null, sourced.text("hi")))
    const ids = IdList.new().insertAfter(null, { bunchId: "v", counter: 0 }, one.content.size)
    const id = toXml(one, ids).match(/<p id="([^"]+)"/)![1]!
    const nodes = sourcedReader.rewrite(`<p id="${id}">hi there</p>`, one, ids)
    expect(edit(one, ids, { op: "rewrite", nodes }).doc.textContent).toBe("hi there")
    expect(refused(() => edit(one, ids, { op: "set", blocks: [{ id, attrs: { w: 2 } }] }))).toBe(
      "<p> src can't be null",
    )
  })

  it("refuses the inline node placeholder written as text, unless the text already holds it", () => {
    const placeholder = String.fromCharCode(0xfffc)
    expect(refused(() => reader.inline(`Hi ${placeholder} there`, paragraph()))).toBe(
      `${placeholder} stands for an inline node only in a find; write the node as its element`,
    )
    expect(refused(() => reader.inline(`<footnote>x${placeholder}</footnote>`, paragraph()))).toBe(
      `${placeholder} stands for an inline node only in a find; write the node as its element`,
    )
    const holding = paragraph(text(`a ${placeholder}`))
    expect(reader.inline(`b ${placeholder}`, holding)[0]!.text).toBe(`b ${placeholder}`)
  })

  it("keeps a block's own edge line breaks under pretty-printed indentation", () => {
    const { doc: one, idList: ids } = docWithIds(
      section("Card", paragraph(text("foo\n")), paragraph(text("\nbar"))),
    )
    const [tail, lead] = idsOf(one, ids, "paragraph")
    const nodes = reader.rewrite(
      `<paragraph id="${tail}">foo\n\n  </paragraph><paragraph id="${lead}">\n    \nbar\n  </paragraph>`,
      one,
      ids,
    )
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])
  })

  it("doesn't take a line break beside an inline node for the block's edge", () => {
    const mention = schema.nodes.mention.create({ name: "Ada" })
    const { doc: one, idList: ids } = docWithIds(
      section("Card", paragraph(text("foo\n"), mention), paragraph(mention, text("\nbar"))),
    )
    const [tail, lead] = idsOf(one, ids, "paragraph")
    const nodes = reader.rewrite(
      `<paragraph id="${tail}">\n  foo\n<mention name="Ada"/>\n  </paragraph>` +
        `<paragraph id="${lead}">\n<mention name="Ada"/>\nbar\n</paragraph>`,
      one,
      ids,
    )
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])
  })

  it("keeps edge whitespace split across marks under pretty-printed indentation", () => {
    const steps = (...content: Parameters<typeof paragraph>) => {
      const { doc: one, idList: ids } = docWithIds(section("Card", paragraph(...content)))
      const [id] = idsOf(one, ids, "paragraph")
      const xml = toXml(one, ids)
      const open = `<paragraph id="${id}">`
      const inner = xml.slice(xml.indexOf(open) + open.length, xml.lastIndexOf("</paragraph>"))
      const nodes = reader.rewrite(`${open}\n      ${inner}\n    </paragraph>`, one, ids)
      return edit(one, ids, { op: "rewrite", nodes }).steps
    }
    expect(steps(text("\n"), text(" x", ["bold"]))).toEqual([])
    expect(steps(text("x"), text(" ", ["bold"]), text("\n"))).toEqual([])
    expect(steps(text(" "), text("\nx", ["bold"]))).toEqual([])
  })

  it("keeps a block's own edge line breaks when the writer indents past them", () => {
    const { doc: one, idList: ids } = docWithIds(
      section("Card", paragraph(text("\nfoo")), paragraph(text("foo\n")), paragraph(text("\n"))),
    )
    const [lead, tail, only] = idsOf(one, ids, "paragraph")
    const nodes = reader.rewrite(
      `<paragraph id="${lead}">\n      foo\n    </paragraph>` +
        `<paragraph id="${tail}">\n      foo\n\n    </paragraph>` +
        `<paragraph id="${only}">\n      \n    </paragraph>`,
      one,
      ids,
    )
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])
  })

  it("refuses a mark written inside a mark it would replace", () => {
    expect(
      refused(() => reader.inline('<link href="a"><link href="b">x</link></link>', paragraph())),
    ).toBe("<link> can't go inside <link>")
    expect(refused(() => reader.inline("<verbatim><bold>x</bold></verbatim>", paragraph()))).toBe(
      "<bold> can't go inside <verbatim>",
    )
    expect(refused(() => reader.inline("<bold><verbatim>x</verbatim></bold>", paragraph()))).toBe(
      "<verbatim> can't go inside <bold>",
    )
    expect(reader.inline("<bold><bold>x</bold></bold>", paragraph())[0]!.marks).toHaveLength(1)
  })

  it("drops pretty-printing that runs into a mark", () => {
    const bold = (xml: string) => reader.blocks(xml)[0]!.firstChild!.toJSON()
    const x = text("x", ["bold"]).toJSON()
    expect(bold("<paragraph><bold>x\n</bold>\n</paragraph>")).toEqual(x)
    expect(bold("<paragraph>\n  <bold>\n    x\n  </bold>\n</paragraph>")).toEqual(x)
    const { doc: one, idList: ids } = docWithIds(section("Card", paragraph(text("x", ["bold"]))))
    const [id] = idsOf(one, ids, "paragraph")
    const nodes = reader.rewrite(
      `<paragraph id="${id}">\n      <bold>\n        x\n      </bold>\n    </paragraph>`,
      one,
      ids,
    )
    expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])
  })

  it("keeps the marks of a block that is all whitespace under pretty-printing", () => {
    const blocks = [
      [text("  ", ["bold"])],
      [text("\n", ["bold"])],
      [text(" ", ["bold"]), text(" ", ["highlight"])],
      [text(" ", ["bold"]), text(" ")],
      [text(" "), text(" ", ["bold"])],
    ]
    for (const content of blocks) {
      const { doc: one, idList: ids } = docWithIds(section("Card", paragraph(...content)))
      const [id] = idsOf(one, ids, "paragraph")
      const xml = toXml(one, ids)
      const open = `<paragraph id="${id}">`
      const inner = xml.slice(xml.indexOf(open) + open.length, xml.lastIndexOf("</paragraph>"))
      const nodes = reader.rewrite(`${open}\n      ${inner}\n    </paragraph>`, one, ids)
      expect(edit(one, ids, { op: "rewrite", nodes }).steps).toEqual([])
    }
  })

  it("reads the marks written on a block that is all whitespace under pretty-printing", () => {
    const changes = [
      [[text("  ")], [text("  ", ["bold"])]],
      [[text("  ", ["bold"])], [text("  ", ["highlight"])]],
    ]
    for (const [from, to] of changes) {
      const { doc: one, idList: ids } = docWithIds(section("Card", paragraph(...from!)))
      const [id] = idsOf(one, ids, "paragraph")
      const target = docWithIds(section("Card", paragraph(...to!)))
      const xml = toXml(target.doc, target.idList)
      const open = xml.slice(
        xml.indexOf("<paragraph"),
        xml.indexOf(">", xml.indexOf("<paragraph")) + 1,
      )
      const inner = xml.slice(xml.indexOf(open) + open.length, xml.lastIndexOf("</paragraph>"))
      const [node] = reader.rewrite(
        `<paragraph id="${id}">\n      ${inner}\n    </paragraph>`,
        one,
        ids,
      )
      const tr = edit(one, ids, { op: "rewrite", nodes: [node!] })
      expect(tr.doc.child(0).child(1).toJSON()).toEqual(paragraph(...to!).toJSON())
    }
  })

  it("puts a block's own edge whitespace back once, with its own marks", () => {
    const cases: [PMNode[], string, PMNode][] = [
      [[text("  ")], "\n      new text\n    ", paragraph(text("new text"))],
      [[text("\n")], "\n  x\n  ", paragraph(text("x"))],
      [[text(" "), text(" ", ["bold"])], "\n      x\n    ", paragraph(text("x"))],
      [[text("  ")], "\n<bold>x</bold>\n", paragraph(text("x", ["bold"]))],
      [
        [text("  "), text("foo", ["bold"])],
        "\n<bold>foo</bold>\n",
        paragraph(text("  "), text("foo", ["bold"])),
      ],
      [[text("  ", ["bold"]), text("foo")], "\nfoo", paragraph(text("  ", ["bold"]), text("foo"))],
      [[text("foo"), text("  ", ["bold"])], "foo\n", paragraph(text("foo"), text("  ", ["bold"]))],
    ]
    for (const [content, written, expected] of cases) {
      const { doc: one, idList: ids } = docWithIds(section("Card", paragraph(...content)))
      const [id] = idsOf(one, ids, "paragraph")
      const nodes = reader.rewrite(`<paragraph id="${id}">${written}</paragraph>`, one, ids)
      const tr = edit(one, ids, { op: "rewrite", nodes })
      expect(tr.doc.child(0).child(1).toJSON()).toEqual(expected.toJSON())
    }
  })

  it("doesn't let a comment split text", () => {
    expect(reader.blocks("<paragraph>\n<!-- c -->\n  a</paragraph>")[0]!.textContent).toBe("a")
  })

  it("reads a long run of spaces in linear time", () => {
    const start = performance.now()
    reader.blocks(`<paragraph>a${" ".repeat(80000)}b</paragraph>`)
    reader.blocks(`<paragraph>a${" \n".repeat(40000)}b</paragraph>`)
    reader.blocks(`<paragraph>${" \n".repeat(40000)}b</paragraph>`)
    expect(performance.now() - start).toBeLessThan(200)
  })

  it("refuses <text>, which is written as text", () => {
    expect(refused(() => reader.inline("a<text/>b", paragraph()))).toBe(
      "<text> is not a mark or an inline node",
    )
  })

  it("takes a needed attr from newBlockAttrs", () => {
    expect(reader.blocks("<stamp/>")[0]!.attrs).toEqual({ serial: "fresh" })
  })

  it("reads an attr with a validate spec as the first reading it takes", () => {
    const [block] = reader.blocks('<paragraph><link href="404" title="2024">x</link></paragraph>')
    expect(block!.firstChild!.marks[0]!.attrs).toEqual({ href: "404", title: "2024" })
    const [nulled] = reader.blocks('<paragraph><link href="[1]" title="null">x</link></paragraph>')
    expect(nulled!.firstChild!.marks[0]!.attrs).toEqual({ href: "[1]", title: null })
  })
})
