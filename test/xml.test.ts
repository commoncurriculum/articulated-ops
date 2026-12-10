import { describe, expect, it } from "vitest"

import { findFromXml, textFromXml, toXml } from "../src/xml"
import { docWithIds, paragraph, reader, schema, section, text } from "./schema"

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
  it("writes each block with its id, attrs that aren't defaults as dotted paths, and marks around text", () => {
    expect(toXml(doc, idList)).toBe(
      [
        "<doc>",
        '  <section id="base:0" color="red" owner.id="o1" owner.since="3">',
        '    <title id="base:1">Warm-up</title>',
        '    <paragraph id="base:10" tags.0="a" tags.1="b">Tom &amp; <mention name="Ada"/> &lt;say&gt; <bold><highlight color="blue">hi</highlight></bold></paragraph>',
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
  it("reads attrs by their zod field, or typed like their default", () => {
    expect(
      reader.attributes(
        [
          { name: "owner.since", value: "4" },
          { name: "owner.id", value: "x" },
        ],
        schema.nodes.section,
      ),
    ).toEqual({
      owner: { id: "x", since: 4 },
    })
    expect(reader.attributes([{ name: "level", value: "3" }], schema.nodes.heading)).toEqual({
      level: 3,
    })
    expect(reader.attributes([{ name: "owner", value: "null" }], schema.nodes.section)).toEqual({
      owner: null,
    })
  })

  it("refuses attrs that don't fit", () => {
    const refused = (attrs: [string, string][], type = schema.nodes.section) => {
      try {
        reader.attributes(
          attrs.map(([name, value]) => ({ name, value })),
          type,
        )
      } catch (error) {
        return (error as Error).message
      }
      throw new Error("expected a refusal")
    }
    expect(refused([["id", "x"]])).toBe('<section> has no attribute "id"')
    expect(refused([["__proto__.polluted", "x"]])).toContain('has no attribute "__proto__"')
    expect(
      refused([
        ["owner.since", "soon"],
        ["owner.id", "x"],
      ]),
    ).toContain("section owner.since is invalid")
    expect(refused([["level", "high"]], schema.nodes.heading)).toBe(
      'heading level is a number, not "high"',
    )
    expect(refused([["tags.1", "a"]], schema.nodes.paragraph)).toBe(
      "<paragraph> tags skips an index; number its items from 0",
    )
    expect(
      refused(
        [
          ["tags.0", "a"],
          ["tags.x", "b"],
        ],
        schema.nodes.paragraph,
      ),
    ).toContain("doesn't fit the other attributes")
    expect(
      refused([
        ["color", "a"],
        ["color", "b"],
      ]),
    ).toBe("<section> color is written twice")
    expect(refused([["my color", "a"]])).toContain(`can't have an attribute named "my color"`)
  })

  it("reads inline content, joining line breaks into spaces and trimming the ends only when asked", () => {
    const inline = reader.inline(' a\n   <bold>b</bold> <mention name="Ada"/> ', false)
    expect(inline.map((node) => node.toJSON())).toEqual([
      { type: "text", text: " a " },
      { type: "text", text: "b", marks: [{ type: "bold" }] },
      { type: "text", text: " " },
      { type: "mention", attrs: { name: "Ada" } },
      { type: "text", text: " " },
    ])
    expect(reader.inline(" a ", true).map((node) => node.text)).toEqual(["a"])
  })

  it("gives new nodes their new attrs", () => {
    const [made] = reader.blocks("<section><title>New</title></section>")
    expect(made.attrs.id).toBe("new")
  })

  it("reads a rewrite: ids, kept nodes, new blocks, and defaults for attrs left out", () => {
    const [rewrite] = reader.rewrite(
      '<section id="base:0"><keep id="base:1"/><paragraph>New</paragraph></section>',
    )
    expect(rewrite).toMatchObject({
      id: "base:0",
      type: schema.nodes.section,
      attrs: { color: null, owner: null },
      children: [{ id: "base:1", keep: true }, expect.anything()],
    })
  })

  it("refuses XML it can't read into the doc", () => {
    const refused = (read: () => unknown) => {
      try {
        read()
      } catch (error) {
        return (error as Error).message
      }
      throw new Error("expected a refusal")
    }
    expect(refused(() => reader.blocks("<paragraph>"))).toContain("content is not valid XML")
    expect(refused(() => reader.blocks("loose text"))).toContain("is outside a block")
    expect(refused(() => reader.blocks('<paragraph id="base:3">Hi</paragraph>'))).toContain(
      "new blocks are written without ids",
    )
    expect(refused(() => reader.blocks("<mention/>"))).toBe("<mention> is not a block")
    expect(refused(() => reader.blocks("<divider><paragraph/></divider>"))).toBe(
      "<divider> holds no content; write it as <divider .../>",
    )
    expect(refused(() => reader.inline("<paragraph>x</paragraph>", true))).toBe(
      "<paragraph> is not a mark or an inline node",
    )
    expect(refused(() => reader.inline("&lt;bold&gt;x", true))).toContain("escaped <bold> tag")
    expect(refused(() => reader.blocks("<note><divider/></note>"))).toContain(
      "<note> cannot hold that content",
    )
    expect(refused(() => reader.rewrite("<paragraph>x</paragraph>"))).toContain(
      "but <paragraph> has none",
    )
    expect(refused(() => reader.rewrite('<section id="base:0"><keep/></section>'))).toBe(
      "<keep> takes the id of the node it keeps",
    )
  })
})

describe("find text copied from the XML", () => {
  it("drops tags and undoes escapes, then falls back to the text as written", () => {
    expect(textFromXml('Tom &amp; <mention name="Ada"/> <bold>hi</bold>')).toBe("Tom & ￼ hi")
    expect(findFromXml("Tom &amp; Ada")).toEqual(["Tom & Ada", "Tom &amp; Ada"])
    expect(findFromXml("plain")).toBe("plain")
  })
})

it("leaves out a section's own id attr, which the XML's id stands in for", () => {
  const { doc: one, idList: ids } = docWithIds(section("Only"))
  expect(toXml(one, ids)).not.toContain('Only"')
})
