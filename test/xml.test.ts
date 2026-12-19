import { type as ark } from "arktype"
import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import { describe, expect, it } from "vitest"

import { edit, locateBlock } from "../src"
import { blockToXml, toXml, trimXmlWhitespace, Xml } from "../src/xml"
import {
  attrSchemas,
  docWithIds,
  idsOf,
  paragraph,
  refused,
  schema,
  section,
  text,
  xml,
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

describe("Xml.write", () => {
  it("writes each block with its id, attrs that aren't defaults, and marks around text", () => {
    const expected = [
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
    ].join("\n")
    expect(xml.write(doc, idList)).toBe(expected)
    expect(toXml(doc, idList)).toBe(expected)
  })

  it("writes string attrs verbatim without double-quoting JSON-like text", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        paragraph(
          schema.nodes.mention.create({ id: "42", name: "null" }),
          schema.text("hi", [schema.marks.comment.create({ id: "7" })]),
        ),
      ),
    )
    const written = xml.write(one, ids)
    expect(written).toContain(`<mention id="42" name="null"/><comment id="7">hi</comment>`)
    const body = written.split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: xml.rewrite(body, one, ids) }).steps).toEqual([])
  })

  it("coalesces enclosing marks across adjacent inline children", () => {
    const bold = schema.marks.bold.create()
    const { doc: coalesced, idList: coalIds } = docWithIds(
      section(
        "Card",
        paragraph(
          text("a ", ["bold"]),
          text("b", ["bold", "highlight"]),
          text(" c ", ["bold"]),
          schema.nodes.mention.create({ name: "Ada" }, null, [bold]),
          text("!", ["bold"]),
        ),
      ),
    )
    expect(xml.write(coalesced, coalIds)).toContain(
      '<bold>a <highlight>b</highlight> c <mention name="Ada"/>!</bold>',
    )
  })

  it("formats an empty doc and empty containers without blank lines", () => {
    const emptySchema = new Schema({
      nodes: {
        doc: { content: "box*" },
        box: { content: "paragraph*" },
        paragraph: { content: "text*" },
        text: {},
      },
    })
    const emptyXml = new Xml({ schema: emptySchema })
    expect(emptyXml.write(emptySchema.nodes.doc.create(), IdList.new())).toBe("<doc></doc>")

    const oneEmpty = emptySchema.nodes.doc.create(null, emptySchema.nodes.box.create())
    const oneEmptyIds = IdList.new().insertAfter(
      null,
      { bunchId: "e", counter: 0 },
      oneEmpty.content.size,
    )
    expect(emptyXml.write(oneEmpty, oneEmptyIds)).toBe('<doc>\n  <box id="e:0"></box>\n</doc>')
  })

  it("writes a single block subtree via writeBlock", () => {
    const [noteId] = idsOf(doc, idList, "note")
    const located = locateBlock(doc, idList, noteId!)
    const noteXml = [
      '<note id="base:28">',
      '  <paragraph id="base:29">Inside.</paragraph>',
      "</note>",
    ].join("\n")
    expect(xml.writeBlock(located, idList)).toBe(noteXml)
    expect(blockToXml(located, idList)).toBe(noteXml)
  })

  it("writes non-string runtime attrs and non-default nulls as JSON via standalone toXml", () => {
    const custom = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "text*", attrs: { meta: { default: null }, caption: { default: "" } } },
        text: {},
      },
    })
    const one = custom.nodes.doc.create(
      null,
      custom.nodes.box.create({ meta: { a: 1 }, caption: null }),
    )
    const ids = IdList.new().insertAfter(null, { bunchId: "m", counter: 0 }, one.content.size)
    expect(toXml(one, ids)).toBe(
      `<doc>\n  <box id="m:0" caption="null" meta='{"a":1}'></box>\n</doc>`,
    )
  })

  it("round-trips: the blocks read back from the XML are the doc's blocks", () => {
    const written = xml
      .write(doc, idList)
      .replace(/ id="[^"]*"/g, "")
      .replace(/^<doc>|<\/doc>$/g, "")
    const [read] = xml.blocks(written)
    expect(read!.toJSON()).toEqual({
      ...doc.child(0).toJSON(),
      attrs: { ...doc.child(0).attrs, id: "new" },
    })
  })
})

describe("whitespace and round-tripping", () => {
  it("trims XML whitespace and preserves non-breaking spaces and character references", () => {
    expect(trimXmlWhitespace(" \t\r\n")).toBe("")
    expect(trimXmlWhitespace("\r\n\t\u00a0text&#32; \n")).toBe("\u00a0text&#32;")
  })

  it("reads inline text verbatim, and trims raw edge pretty-print newlines on non-pre blocks", () => {
    const inline = xml.inline(' a\n   <bold>b</bold> <mention name="Ada"/> ', paragraph())
    expect(inline.map((node) => node.toJSON())).toEqual([
      { type: "text", text: " a\n   " },
      { type: "text", text: "b", marks: [{ type: "bold" }] },
      { type: "text", text: " " },
      { type: "mention", attrs: { id: null, name: "Ada" } },
      { type: "text", text: " " },
    ])
    const blockText = (inner: string) =>
      xml.blocks(`<paragraph>${inner}</paragraph>`)[0]!.textContent
    expect(blockText("\n  a \n")).toBe("a")
    expect(blockText("\n  a\n")).toBe("a")
    expect(blockText(" a ")).toBe(" a ")
    expect(blockText("  ")).toBe("  ")
    expect(blockText("\n  \n")).toBe("")
    expect(blockText("&#10;")).toBe("\n")
    expect(blockText("\n  &#10;lead\n")).toBe("\nlead")
    expect(blockText("\n  foo&#10;\n")).toBe("foo\n")
    const nbsp = String.fromCharCode(0xa0)
    expect(blockText(`\n${nbsp}a${nbsp}\n`)).toBe(`${nbsp}a${nbsp}`)
  })

  it("preserves single-line marked whitespace and strips pretty-printing inside marks", () => {
    const bold = (source: string) => xml.blocks(source)[0]!.firstChild!.toJSON()
    const x = text("x", ["bold"]).toJSON()
    expect(bold("<paragraph><bold>x\n</bold>\n</paragraph>")).toEqual(x)
    expect(bold("<paragraph>\n  <bold>\n    x\n  </bold>\n</paragraph>")).toEqual(x)

    expect(xml.blocks("<paragraph>\n  <bold>  </bold>\n</paragraph>")[0]!.toJSON()).toEqual(
      paragraph(text("  ", ["bold"])).toJSON(),
    )
    expect(xml.blocks("<paragraph>\n  <bold>  </bold>foo\n</paragraph>")[0]!.toJSON()).toEqual(
      paragraph(text("  ", ["bold"]), text("foo")).toJSON(),
    )
    expect(
      xml
        .blocks("<paragraph>\n  <bold> </bold><highlight> </highlight>\n</paragraph>")[0]!
        .toJSON(),
    ).toEqual(paragraph(text(" ", ["bold"]), text(" ", ["highlight"])).toJSON())
  })

  it("round-trips edge newlines, marked whitespace, special chars, and pre blocks even under pretty-printed indentation", () => {
    const pre = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { content: "inline*", group: "block" },
        code: { content: "text*", group: "block", code: true, whitespace: "pre" },
        mention: { group: "inline", inline: true, attrs: { name: { default: "" } } },
        text: { group: "inline" },
      },
      marks: { bold: {}, highlight: {} },
    })
    const preXml = new Xml({
      schema: pre,
      attrSchemas: { mention: ark({ name: "string" }) },
    })
    const b = pre.marks.bold.create()
    const h = pre.marks.highlight.create()
    const one = pre.nodes.doc.create(null, [
      pre.nodes.paragraph.create(null, pre.text(" hi there ")),
      pre.nodes.paragraph.create(null, pre.text("a\nb")),
      pre.nodes.paragraph.create(null, pre.text("hi\n")),
      pre.nodes.paragraph.create(null, pre.text("\nlead")),
      pre.nodes.paragraph.create(null, pre.text("a\rb")),
      pre.nodes.paragraph.create(null, pre.text(String.fromCharCode(0x2028, 97, 0x85, 98, 0x2029))),
      pre.nodes.paragraph.create(null, [pre.text("\n"), pre.text(" x", [b])]),
      pre.nodes.paragraph.create(null, [pre.text("x"), pre.text(" ", [b]), pre.text("\n")]),
      pre.nodes.paragraph.create(null, [pre.text(" "), pre.text("\nx", [b])]),
      pre.nodes.paragraph.create(null, [pre.text("  ", [b])]),
      pre.nodes.paragraph.create(null, [pre.text("\n", [b])]),
      pre.nodes.paragraph.create(null, [pre.text(" ", [b]), pre.text(" ", [h])]),
      pre.nodes.paragraph.create(null, [
        pre.text("foo\n"),
        pre.nodes.mention.create({ name: "Ada" }),
      ]),
      pre.nodes.code.create(null, pre.text("\nif (x) {\n  y()\n}\n")),
    ])
    const ids = IdList.new().insertAfter(null, { bunchId: "b", counter: 0 }, one.content.size)
    const written = preXml.write(one, ids)
    const body = written.split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: preXml.rewrite(body, one, ids) }).steps).toEqual(
      [],
    )

    // Pretty-printing non-pre blocks keeps &#10; edge newlines and marked whitespace lossless.
    const prettyDoc = pre.nodes.doc.create(null, [
      pre.nodes.paragraph.create(null, pre.text("a\nb")),
      pre.nodes.paragraph.create(null, pre.text("hi\n")),
      pre.nodes.paragraph.create(null, pre.text("\nlead")),
      pre.nodes.paragraph.create(null, pre.text("a\rb")),
      pre.nodes.paragraph.create(null, pre.text(String.fromCharCode(0x2028, 97, 0x85, 98, 0x2029))),
      pre.nodes.paragraph.create(null, [pre.text("\n"), pre.text(" x", [b])]),
      pre.nodes.paragraph.create(null, [pre.text("x"), pre.text(" ", [b]), pre.text("\n")]),
      pre.nodes.paragraph.create(null, [pre.text("  ", [b])]),
      pre.nodes.paragraph.create(null, [pre.text("\n", [b])]),
      pre.nodes.paragraph.create(null, [pre.text(" ", [b]), pre.text(" ", [h])]),
      pre.nodes.paragraph.create(null, [
        pre.text("foo\n"),
        pre.nodes.mention.create({ name: "Ada" }),
      ]),
    ])
    const prettyIds = IdList.new().insertAfter(
      null,
      { bunchId: "q", counter: 0 },
      prettyDoc.content.size,
    )
    const prettyBody = preXml
      .write(prettyDoc, prettyIds)
      .split("\n")
      .slice(1, -1)
      .map((line) =>
        line.replace(
          /^(\s*<paragraph\b[^>]*>)(.*)(<\/paragraph>)$/,
          (_, open: string, inner: string, close: string) =>
            `${open}\n      ${inner}\n    ${close}`,
        ),
      )
      .join("\n")
    expect(
      edit(prettyDoc, prettyIds, {
        op: "rewrite",
        nodes: preXml.rewrite(prettyBody, prettyDoc, prettyIds),
      }).steps,
    ).toEqual([])

    const codeId = written.match(/<code id="([^"]+)"/)![1]!
    const found = edit(one, ids, {
      op: "replace",
      in: codeId,
      find: preXml.find("{\n  y()"),
      content: [pre.text("{\n  z()")],
    })
    expect(found.doc.lastChild!.textContent).toBe("\nif (x) {\n  z()\n}\n")
  })

  it("round-trips ]]> in text and attributes containing tabs, newlines, and mixed quotes", () => {
    const specialAttr = 'line1\nline2\tcr\rit\'s "quoted"'
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        paragraph(schema.nodes.mention.create({ name: specialAttr }), text("end]]>here")),
      ),
    )
    const body = xml.write(one, ids).split("\n").slice(1, -1).join("\n")
    expect(edit(one, ids, { op: "rewrite", nodes: xml.rewrite(body, one, ids) }).steps).toEqual([])
  })

  it("rejects malformed XML as Refusal and ignores comments between text", () => {
    expect(refused(() => xml.blocks("<paragraph>"))).toContain("content is not valid XML")
    expect(xml.blocks("<paragraph>\n<!-- c -->\n  a</paragraph>")[0]!.textContent).toBe("a")
  })
})

describe("Xml.edit", () => {
  it("keeps a paragraph with non-breaking spaces unchanged when its XML is copied back", () => {
    const { doc, idList } = docWithIds(section("T", paragraph(text("\u00a0Text\u00a0"))))
    const [id] = idsOf(doc, idList, "paragraph")
    const opening = `<paragraph id="${id}">`
    const content = xml.write(doc, idList).split(opening)[1]!.split("</paragraph>")[0]
    expect(xml.edit(doc, idList, { op: "replace", in: id, content }).steps).toEqual([])
  })

  it("refuses nth without a find string", () => {
    const [id] = idsOf(doc, idList, "paragraph")
    expect(
      refused(() => xml.edit(doc, idList, { op: "replace", in: id, content: "x", nth: 2 })),
    ).toContain("find must be a string")
  })

  it("refuses set without a type or non-empty attributes", () => {
    const ids = idsOf(doc, idList, "paragraph").slice(0, 1)
    expect(refused(() => xml.edit(doc, idList, { op: "set", ids, attrs: [] }))).toContain(
      "attrs must be non-empty",
    )
    expect(refused(() => xml.edit(doc, idList, { op: "set", ids }))).toContain("type")
  })

  it("refuses unknown marks and attributes on mark removal", () => {
    const [id] = idsOf(doc, idList, "paragraph")
    const target = { op: "mark", in: id, find: "hi" }
    for (const action of ["add", "remove"]) {
      expect(refused(() => xml.edit(doc, idList, { ...target, action, mark: "bogus" }))).toContain(
        "mark must be",
      )
    }
    expect(
      refused(() =>
        xml.edit(doc, idList, {
          ...target,
          action: "remove",
          mark: "highlight",
          attrs: [{ name: "color", value: "blue" }],
        }),
      ),
    ).toContain("attrs must be undefined")
  })

  it("preserves single-line spaces and trims pretty-print edges in whole-block replacements", () => {
    const [id] = idsOf(doc, idList, "paragraph")
    const replace = (content: string) =>
      xml.edit(doc, idList, { op: "replace", in: id, content }).doc.child(0).child(1).textContent

    expect(replace("  hello  ")).toBe("  hello  ")
    expect(replace("   ")).toBe("   ")
    expect(replace("\n  hello  \n")).toBe("hello")
    expect(replace("\n  &#32;hello&#32;  \n")).toBe(" hello ")
  })

  it("refuses to edit a document from a different schema", () => {
    const foreignDoc = new Schema(schema.spec).nodeFromJSON(doc.toJSON())
    const [id] = idsOf(doc, idList, "paragraph")
    expect(refused(() => xml.edit(foreignDoc, idList, { op: "delete", ids: [id] }))).toContain(
      "document schema",
    )
  })

  it("decodes a replacement in the block that matched a container search", () => {
    const code = schema.nodes.code.create(null, schema.text("original"))
    const { doc, idList } = docWithIds(section("Card", code, paragraph(text("ordinary prose"))))
    const tr = xml.edit(doc, idList, {
      op: "replace",
      in: "base:0",
      find: "original",
      content: "&lt;bold>",
    })
    expect(tr.doc.firstChild!.child(1).textContent).toBe("<bold>")
  })

  it("validates inherited attributes when retyping a block", () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", attrs: { theme: { default: "legacy" } } },
        heading: { group: "block", attrs: { theme: { default: "current" } } },
        text: {},
      },
    })
    const doc = schema.nodes.doc.create(null, schema.nodes.paragraph.create())
    const idList = IdList.new().insertAfter(
      null,
      { bunchId: "theme", counter: 0 },
      doc.content.size,
    )
    const xml = new Xml({
      schema,
      attrSchemas: { paragraph: ark({ theme: "string" }), heading: ark({ theme: "'current'" }) },
    })
    const edit = { op: "set", ids: ["theme:0"], type: "heading" }

    expect(refused(() => xml.edit(doc, idList, edit))).toContain("heading: theme")
    const tr = xml.edit(doc, idList, { ...edit, attrs: [{ name: "theme", value: "current" }] })
    expect(tr.doc.firstChild!.toJSON()).toEqual({ type: "heading", attrs: { theme: "current" } })
  })

  it("decodes the XML edit and applies it to the named block", () => {
    const [id] = idsOf(doc, idList, "paragraph")
    const tr = xml.edit(doc, idList, {
      op: "replace",
      in: id,
      find: '<mention name="Ada"/> &lt;say>',
      content: "<bold>Ada speaks</bold>",
    })
    expect(tr.doc.child(0).child(1).textContent).toBe("Tom & Ada speaks hi")
    expect(tr.doc.child(0).child(1).child(1).marks).toEqual([schema.marks.bold.create()])
    expect(
      refused(() => xml.edit(doc, idList, { op: "set", ids: [id], type: "mention" })),
    ).toContain("type must be")
  })

  it("keeps whole-block replacement whitespace in preformatted nodes", () => {
    const pre = new Schema({
      nodes: {
        doc: { content: "code" },
        code: { content: "text*", code: true },
        text: {},
      },
    })
    const block = pre.nodes.code.create(null, pre.text("original"))
    const codeDoc = pre.nodes.doc.create(null, block)
    const ids = IdList.new().insertAfter(null, { bunchId: "pre", counter: 0 }, codeDoc.content.size)
    const tr = new Xml({ schema: pre }).edit(codeDoc, ids, {
      op: "replace",
      in: "pre:0",
      content: "  indented\n",
    })
    expect(tr.doc.textContent).toBe("  indented\n")
  })
})

describe("find, rewrite, splitInto, mark, and refusals", () => {
  it("reads find XML with inline nodes as ￼, or literal text for non-XML / unknown tags", () => {
    expect(xml.find('Tom &amp; <mention name="a>b"/> <bold>hi</bold>')).toBe("Tom & ￼ hi")
    expect(xml.find("plain")).toBe("plain")
    expect(xml.find("Tom & Ada")).toBe("Tom & Ada")
    expect(xml.find("a < b")).toBe("a < b")
    expect(xml.find("<div>hello</div>")).toBe("<div>hello</div>")
    expect(xml.find("<text>hi</text>")).toBe("<text>hi</text>")
    expect(xml.find("<bold><div>hello</div></bold>")).toBe("<bold><div>hello</div></bold>")
    expect(refused(() => xml.find("<paragraph>hi</paragraph>"))).toBe(
      "<paragraph> is not a mark or an inline node",
    )
  })

  it("writes, reads, and searches inline nodes with content", () => {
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
    const fnXml = "<footnote><bold>note</bold></footnote>"
    expect(xml.write(one, ids)).toContain(`>a ${fnXml} target here</paragraph>`)
    const [read] = xml.inline(`a ${fnXml} target here`, paragraph()).slice(1, 2)
    expect(read!.toJSON()).toEqual(one.child(0).child(1).child(1).toJSON())

    const [only] = idsOf(one, ids, "paragraph")
    expect(
      edit(one, ids, { op: "replace", in: only!, find: "a ￼ t", content: [text("b t")] })
        .doc.child(0)
        .child(1).textContent,
    ).toBe("b target here")
    expect(
      refused(() => edit(one, ids, { op: "replace", in: only!, find: "￼", nth: 2, content: [] })),
    ).toBe('"￼" appears 1 time, so there is no match 2')

    const tr = edit(one, ids, {
      op: "mark",
      in: only!,
      find: "target",
      action: "add",
      mark: schema.marks.highlight.create(),
    })
    expect(
      tr.doc
        .child(0)
        .child(1)
        .child(3)
        .marks.map((m) => m.type.name),
    ).toEqual(["highlight"])
    const replaced = edit(one, ids, {
      op: "replace",
      in: only!,
      find: xml.find(`a ${fnXml}`),
      content: [text("b")],
    })
    expect(replaced.doc.child(0).child(1).textContent).toBe("b target here")
  })

  it("reads rewrite nodes with <keep>, new blocks, and defaults for omitted attrs", () => {
    const [rewrite] = xml.rewrite(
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

  it("refuses loose text, new blocks with ids, non-block tags, and invalid container content", () => {
    expect(refused(() => xml.blocks("loose text"))).toContain("is outside a block")
    expect(refused(() => xml.blocks('<paragraph id="base:3">Hi</paragraph>'))).toContain(
      "new blocks are written without ids",
    )
    expect(refused(() => xml.blocks("<mention/>"))).toBe("<mention> is not a block")
    expect(refused(() => xml.blocks("<note><divider/></note>"))).toContain(
      "<note> cannot hold that content",
    )
  })

  it("refuses leaf content and non-inline tags inside inline XML", () => {
    expect(refused(() => xml.blocks("<divider><paragraph/></divider>"))).toBe(
      "<divider> holds no content; write it as <divider .../>",
    )
    expect(refused(() => xml.inline("<paragraph>x</paragraph>", paragraph()))).toBe(
      "<paragraph> is not a mark or an inline node",
    )
    expect(refused(() => xml.inline("a<text/>b", paragraph()))).toBe(
      "<text> is not a mark or an inline node",
    )
  })

  it("refuses escaped schema tags unless already in text or inside a no-mark block", () => {
    expect(refused(() => xml.inline("&lt;bold&gt;x", paragraph()))).toContain("escaped <bold> tag")
    const splitEscapedContainer = section("Card", paragraph(text("<bold")), paragraph(text(">")))
    expect(refused(() => xml.inline("&lt;bold&gt;x", splitEscapedContainer))).toContain(
      "escaped <bold> tag",
    )
    expect(refused(() => xml.inline("<footnote>&lt;bold>x</footnote>", paragraph()))).toContain(
      "escaped <bold> tag",
    )
    expect(
      refused(() => xml.rewrite('<paragraph id="base:10">&lt;bold&gt;x</paragraph>', doc, idList)),
    ).toContain("escaped <bold> tag")
    expect(xml.inline("&lt;bold> y", paragraph(text("a <bold> x")))[0]!.text).toBe("<bold> y")
    expect(xml.inline("use &lt;text> and &lt;title>", paragraph())[0]!.text).toBe(
      "use <text> and <title>",
    )
    expect(xml.blocks("<code>&lt;bold>Page&lt;/bold></code>")[0]!.textContent).toBe(
      "<bold>Page</bold>",
    )
  })

  it("refuses the inline node placeholder in text unless the text already holds it", () => {
    const placeholder = String.fromCharCode(0xfffc)
    expect(refused(() => xml.inline(`Hi ${placeholder} there`, paragraph()))).toBe(
      `${placeholder} stands for an inline node only in a find; write the node as its element`,
    )
    expect(refused(() => xml.inline(`<footnote>x${placeholder}</footnote>`, paragraph()))).toBe(
      `${placeholder} stands for an inline node only in a find; write the node as its element`,
    )
    expect(xml.inline(`b ${placeholder}`, paragraph(text(`a ${placeholder}`)))[0]!.text).toBe(
      `b ${placeholder}`,
    )
  })

  it("refuses empty mark tags and mutually excluding nested marks, while collapsing duplicate marks", () => {
    expect(refused(() => xml.inline("<bold/>", paragraph()))).toBe(
      "<bold> wraps content; put text or inline nodes inside it",
    )
    expect(refused(() => xml.inline('<link href="x"></link>', paragraph()))).toBe(
      "<link> wraps content; put text or inline nodes inside it",
    )
    expect(
      refused(() => xml.inline('<link href="a"><link href="b">x</link></link>', paragraph())),
    ).toBe("<link> can't go inside <link>")
    expect(refused(() => xml.inline("<verbatim><bold>x</bold></verbatim>", paragraph()))).toBe(
      "<bold> can't go inside <verbatim>",
    )
    expect(refused(() => xml.inline("<bold><verbatim>x</verbatim></bold>", paragraph()))).toBe(
      "<verbatim> can't go inside <bold>",
    )
    expect(xml.inline("<bold><bold>x</bold></bold>", paragraph())[0]!.marks).toHaveLength(1)
  })

  it("refuses malformed <keep> elements and missing ids in rewrite", () => {
    const rewriteErr = (source: string) => refused(() => xml.rewrite(source, doc, idList))
    expect(rewriteErr("<paragraph>x</paragraph>")).toContain("but <paragraph> has none")
    expect(rewriteErr('<section id="base:0"><keep/></section>')).toBe(
      "<keep> takes the id of the node it keeps",
    )
    expect(rewriteErr('<section id="base:0"><keep id="base:1">x</keep></section>')).toBe(
      '<keep> holds no content; write it as <keep id="base:1"/>',
    )
    expect(rewriteErr('<section id="base:0"><keep id="base:1" at="2"/></section>')).toBe(
      '<keep> has no attribute "at"',
    )
    expect(rewriteErr('<keep id="base:1"/>')).toBe(
      "<keep> goes inside a node being rewritten, in place of a child",
    )
  })

  it("reads splitInto containers without requiring children and refuses invalid ones", () => {
    const emptyNote = xml.splitInto("<note/>")
    expect(emptyNote.type.name).toBe("note")
    expect(emptyNote.childCount).toBe(0)

    const titled = xml.splitInto("<section><title>Part 2</title></section>")
    expect(titled.attrs.id).toBe("new")
    expect(titled.child(0).textContent).toBe("Part 2")

    expect(refused(() => xml.splitInto(""))).toBe("split needs a block to split into")
    expect(refused(() => xml.splitInto("<note/><note/>"))).toBe(
      "split takes one block to split into",
    )
    expect(refused(() => xml.splitInto('<note id="b:0"/>'))).toBe(
      "new blocks are written without ids, but <note> has one",
    )
    expect(refused(() => xml.splitInto("<paragraph/>"))).toBe(
      "<paragraph> holds no blocks, so it can't be split into",
    )
    expect(refused(() => xml.splitInto("<note><divider/></note>"))).toBe(
      "<note> cannot hold that content",
    )
    expect(refused(() => xml.splitInto("<section><paragraph>x</paragraph></section>"))).toBe(
      "<section> cannot hold that content",
    )
  })

  it("builds and validates marks via mark and markType", () => {
    expect(xml.markType("bold")).toBe(schema.marks.bold)
    expect(xml.markType("paragraph")).toBeUndefined()
    expect(xml.mark("link", [{ name: "href", value: "https://example.com" }]).attrs).toEqual({
      href: "https://example.com",
      title: null,
    })
    expect(refused(() => xml.mark("link"))).toBe('<link> needs the attribute "href"')
    expect(refused(() => xml.mark("paragraph"))).toBe("<paragraph> is not a mark")

    const numericLinkXml = new Xml({
      schema,
      attrSchemas: {
        ...attrSchemas,
        link: { schema: ark({ href: "number", title: "string | null = null" }), json: ["href"] },
      },
    })
    expect(refused(() => numericLinkXml.mark("link", [{ name: "href", value: "5" }]))).toBe(
      "<link> href can't be 5",
    )
  })

  it("ignores Object.prototype property names as tag or type names", () => {
    expect(xml.blockType("toString")).toBeUndefined()
    expect(xml.blockType("constructor")).toBeUndefined()
    expect(xml.markType("toString")).toBeUndefined()
    expect(refused(() => xml.mark("toString"))).toBe("<toString> is not a mark")
    expect(refused(() => xml.blocks("<toString>x</toString>"))).toBe("<toString> is not a block")
    expect(refused(() => xml.inline("<valueOf>x</valueOf>", paragraph()))).toBe(
      "<valueOf> is not a mark or an inline node",
    )
    expect(xml.inline("&lt;toString&gt; &lt;constructor&gt;", paragraph())[0]!.text).toBe(
      "<toString> <constructor>",
    )
    expect(xml.find("<toString>x</toString>")).toBe("<toString>x</toString>")
  })
})

it("refuses undeclared edit and attribute fields", () => {
  const [id] = idsOf(doc, idList, "paragraph")
  expect(() =>
    xml.edit(doc, idList, { op: "replace", in: id, findText: "Tom", content: "Pat" }),
  ).toThrow(/findText/)
  expect(() =>
    xml.edit(doc, idList, {
      op: "set",
      ids: [id],
      attrs: [{ name: "tags", value: "[]", extra: true }],
    }),
  ).toThrow(/extra/)
})

it("rejects characters forbidden in XML 1.0 on read and write", () => {
  for (const value of ["\u000b", "\ud800", "\uffff"]) {
    const bad = docWithIds(section("T", paragraph(text(value))))
    expect(() => xml.write(bad.doc, bad.idList)).toThrow(/XML 1.0/)
    expect(() => xml.blocks("<paragraph>" + value + "</paragraph>")).toThrow(/XML 1.0/)
  }
})

it("preserves managed attributes while rewriting visible attributes", () => {
  const local = new Schema({
    nodes: schema.spec.nodes.update("section", {
      ...schema.nodes.section.spec,
      managedBlockAttrs: ["owner"],
    }),
    marks: schema.spec.marks,
  })
  const reader = new Xml({ schema: local, attrSchemas })
  const copy = local.nodeFromJSON(doc.toJSON())
  const output = reader.write(copy, idList)
  expect(output).not.toContain("owner=")
  expect(() => reader.attributes([{ name: "owner", value: "null" }], local.nodes.section)).toThrow()
  const content = output.slice(5, -6).replace('color="red"', 'color="blue"')
  const updated = reader.edit(copy, idList, { op: "rewrite", content }).doc
  expect(updated.firstChild?.attrs).toMatchObject({ color: "blue", owner: { id: "o1", since: 3 } })
})

it("rejects extra keys on every operation", () => {
  const [id] = idsOf(doc, idList, "paragraph")
  for (const request of [
    { op: "replace", in: id, find: "Tom", content: "Pat" },
    { op: "mark", in: id, find: "Tom", action: "add", mark: "bold" },
    { op: "set", ids: [id], type: "paragraph" },
    { op: "insert", at: "after", id, content: "<paragraph/>" },
    { op: "delete", ids: [id] },
    { op: "split", before: id, into: "<section/>" },
    { op: "join", first: id, second: id },
    { op: "rewrite", content: "" },
  ])
    expect(() => xml.edit(doc, idList, { ...request, unexpected: true })).toThrow(/unexpected/)
})
