import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import { blockIds, edit, locateBlock } from "../src"
import {
  apply,
  docWithIds,
  idsOf,
  lessonDoc,
  paragraph,
  refusal,
  refused,
  schema,
  section,
  text,
  xml,
} from "./support"

const { doc, idList, warmUp, draw, share, page, warmUpTitle } = lessonDoc()
const steps = (tr: Transform) => tr.steps.map((step) => step.toJSON())

describe("rewrite", () => {
  it("swaps either child of a container that holds a set number of children, even while rewriting the kept child", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.pair.create(null, [paragraph(text("First.")), paragraph(text("Second."))]),
      ),
    )
    const [pair] = idsOf(one, ids, "pair")
    const [first, second] = idsOf(one, ids, "paragraph")
    const nodes = xml.rewrite(
      `<pair id="${pair}"><keep id="${first}"/><paragraph>New.</paragraph></pair>`,
      one,
      ids,
    )
    const tr = edit(one, ids, { op: "rewrite", nodes })
    expect(tr.doc.child(0).child(1).toJSON()).toEqual(
      schema.nodes.pair.create(null, [paragraph(text("First.")), paragraph(text("New."))]).toJSON(),
    )

    const leftReplaced = xml.rewrite(
      `<pair id="${pair}"><paragraph>New.</paragraph><keep id="${first}"/></pair>`,
      one,
      ids,
    )
    expect(
      edit(one, ids, { op: "rewrite", nodes: leftReplaced }).doc.child(0).child(1).toJSON(),
    ).toEqual(
      schema.nodes.pair.create(null, [paragraph(text("New.")), paragraph(text("First."))]).toJSON(),
    )

    const rightReplaced = xml.rewrite(
      `<pair id="${pair}"><keep id="${second}"/><paragraph>New.</paragraph></pair>`,
      one,
      ids,
    )
    expect(
      edit(one, ids, { op: "rewrite", nodes: rightReplaced }).doc.child(0).child(1).toJSON(),
    ).toEqual(
      schema.nodes.pair
        .create(null, [paragraph(text("Second.")), paragraph(text("New."))])
        .toJSON(),
    )

    const bothChanged = xml.rewrite(
      `<pair id="${pair}"><paragraph>New.</paragraph><paragraph id="${first}">Updated.</paragraph></pair>`,
      one,
      ids,
    )
    expect(
      edit(one, ids, { op: "rewrite", nodes: bothChanged }).doc.child(0).child(1).toJSON(),
    ).toEqual(
      schema.nodes.pair
        .create(null, [paragraph(text("New.")), paragraph(text("Updated."))])
        .toJSON(),
    )
  })

  it("returns zero steps when a rewrite matches what is already there", () => {
    const tr = edit(doc, idList, {
      op: "rewrite",
      nodes: xml.rewrite(
        `<paragraph id="${draw}">Draw a pizza cut into 4 <bold>slices</bold>.</paragraph>`,
        doc,
        idList,
      ),
    })
    expect(tr.steps).toEqual([])
    expect(tr.docChanged).toBe(false)
  })

  it("emits mark steps for mark-only changes and multi-hunk replace steps for distant words, and refuses disallowed marks", () => {
    const tr = edit(doc, idList, {
      op: "rewrite",
      nodes: xml.rewrite(
        `<paragraph id="${draw}">Draw a <highlight>pizza</highlight> cut into 4 slices.</paragraph>`,
        doc,
        idList,
      ),
    })
    expect(steps(tr)).toEqual([
      { stepType: "removeMark", from: 35, to: 41, mark: { type: "bold" } },
      {
        stepType: "addMark",
        from: 18,
        to: 23,
        mark: { type: "highlight", attrs: { color: "yellow" } },
      },
    ])

    const multi = edit(doc, idList, {
      op: "rewrite",
      nodes: xml.rewrite(
        `<paragraph id="${draw}">Bake a pizza sliced into 4 <bold>wedges</bold>.</paragraph>`,
        doc,
        idList,
      ),
    })
    expect(steps(multi)).toHaveLength(3)
    expect(multi.doc.child(0).child(1).toJSON()).toEqual(
      paragraph(text("Bake a pizza sliced into 4 "), text("wedges", ["bold"]), text(".")).toJSON(),
    )

    const { doc: coded, idList: codeIds } = docWithIds(
      section("Card", schema.nodes.code.create(null, schema.text("x = 1"))),
    )
    const [code] = idsOf(coded, codeIds, "code")
    expect(
      refusal(coded, codeIds, {
        op: "rewrite",
        nodes: [{ kind: "text", id: code!, attrs: {}, inline: [text("x = 1", ["bold"])] }],
      }),
    ).toBe("<code> can't hold <bold>")
  })

  it("diffs changed text, keeps <keep>, puts new blocks in and takes missing ones out", () => {
    const nodes = xml.rewrite(
      `<section id="${warmUp}">
        <keep id="${warmUpTitle}"/>
        <paragraph>Look at the picture.</paragraph>
        <paragraph id="${draw}">Draw a pizza cut into 8 <bold>slices</bold>.</paragraph>
      </section>`,
      doc,
      idList,
    )
    const tr = edit(doc, idList, { op: "rewrite", nodes })
    const card = tr.doc.child(0)
    expect(card.childCount).toBe(3)
    expect(card.child(1).textContent).toBe("Look at the picture.")
    expect(card.child(2).toJSON()).toEqual(
      paragraph(text("Draw a pizza cut into 8 "), text("slices", ["bold"]), text(".")).toJSON(),
    )
  })

  it("sets attrs that changed, and puts back defaults for attrs left out", () => {
    const colored = edit(doc, idList, {
      op: "set",
      blocks: [{ id: warmUp, attrs: { color: "red" } }],
    }).doc
    const nodes = xml.rewrite(
      `<section id="${warmUp}" owner='{"id":"o1"}'><keep id="${warmUpTitle}"/></section>`,
      colored,
      idList,
    )
    const card = edit(colored, idList, { op: "rewrite", nodes }).doc.child(0)
    expect(card.attrs).toEqual({ id: "Warm-up", color: null, owner: { id: "o1" } })
    expect(card.childCount).toBe(1)
  })

  it("refuses moves, children of other blocks, retypes and nesting", () => {
    const rewrite = (source: string) =>
      refused(() => edit(doc, idList, { op: "rewrite", nodes: xml.rewrite(source, doc, idList) }))
    expect(
      rewrite(
        `<section id="${warmUp}"><keep id="${warmUpTitle}"/><keep id="${share}"/><keep id="${draw}"/></section>`,
      ),
    ).toContain("out of order")
    expect(rewrite(`<section id="${warmUp}"><keep id="${page}"/></section>`)).toContain(
      `is not a child of ${warmUp}`,
    )
    expect(rewrite(`<heading id="${share}">Hi</heading>`)).toContain("change a type with set")
    expect(
      rewrite(
        `<section id="${warmUp}"><keep id="${warmUpTitle}"/></section><paragraph id="${share}">Hi</paragraph>`,
      ),
    ).toContain("is inside another node in the same rewrite")
    expect(
      rewrite(`<paragraph id="${share}">Hi</paragraph><paragraph id="${share}">Yo</paragraph>`),
    ).toBe(`${share} is written twice in the same rewrite`)
    expect(
      rewrite(
        `<section id="${warmUp}"><keep id="${warmUpTitle}"/><keep id="${warmUpTitle}"/></section>`,
      ),
    ).toBe(`${warmUpTitle} is written twice in ${warmUp}`)
    expect(refusal(doc, idList, { op: "rewrite", nodes: [] })).toBe("rewrite holds no nodes")
    expect(
      refusal(doc, idList, {
        op: "rewrite",
        nodes: [{ kind: "leaf", id: share, attrs: {} }],
      }),
    ).toBe(`${share} is a text node, not a leaf node`)
  })
})

describe("rewrite and replace mark edge cases", () => {
  it("handles combined word edits, mark swaps, mark attr updates, and excluding marks in one rewrite", () => {
    const linkA = schema.marks.link.create({ href: "a" })
    const linkB = schema.marks.link.create({ href: "b" })
    const tagSchema = new Schema({
      nodes: {
        doc: { content: "section+" },
        section: { content: "title block*", attrs: { id: { default: null } } },
        title: { content: "text*" },
        paragraph: { content: "inline*", group: "block" },
        footnote: { group: "inline", inline: true, content: "text*" },
        text: { group: "inline" },
      },
      marks: {
        bold: {},
        verbatim: { excludes: "_" },
        link: { attrs: { href: {} } },
        tag: { attrs: { name: {} }, excludes: "" },
      },
    })
    const { title: tNode, paragraph: pNode, section: sNode, footnote } = tagSchema.nodes
    const t1 = tagSchema.marks.tag.create({ name: "a" })
    const t2 = tagSchema.marks.tag.create({ name: "b" })
    const one = tagSchema.nodes.doc.create(
      null,
      sNode.create({ id: "s" }, [
        tNode.create(null, tagSchema.text("T")),
        pNode.create(null, [
          tagSchema.text("See "),
          tagSchema.text("old", [tagSchema.marks.verbatim.create()]),
          tagSchema.text(" "),
          tagSchema.text("docs", [tagSchema.marks.link.create({ href: "a" })]),
          tagSchema.text(" "),
          tagSchema.text("tagged", [t1, t2]),
          tagSchema.text(" "),
          footnote.create(null, tagSchema.text("note")),
          tagSchema.text(" end."),
        ]),
      ]),
    )
    const ids = IdList.new().insertAfter(null, { bunchId: "e", counter: 0 }, one.content.size)
    const pLoc = locateBlock(one, ids, blockIds(one, ids)[2]!)
    const docsPos = pLoc.pos + 1 + "See old ".length
    const keptCharId = ids.at(docsPos)

    const nextInline = [
      tagSchema.text("View "),
      tagSchema.text("old", [tagSchema.marks.bold.create()]),
      tagSchema.text(" "),
      tagSchema.text("docs", [tagSchema.marks.link.create({ href: "b" })]),
      tagSchema.text(" "),
      tagSchema.text("tagged", [t1]),
      tagSchema.text(" "),
      footnote.create(null, tagSchema.text("note"), [tagSchema.marks.bold.create()]),
      tagSchema.text(" finish."),
    ]
    const nextState = apply(
      { doc: one, idList: ids },
      {
        op: "rewrite",
        nodes: [{ kind: "text", id: blockIds(one, ids)[2]!, attrs: {}, inline: nextInline }],
      },
    )
    expect(nextState.tr.steps.some((s) => s.toJSON().stepType === "removeMark")).toBe(true)
    expect(nextState.tr.steps.some((s) => s.toJSON().stepType === "addMark")).toBe(true)
    expect(nextState.doc.child(0).child(1).toJSON()).toEqual(
      pNode.create(null, nextInline).toJSON(),
    )
    expect(nextState.idList.indexOf(keptCharId)).toBe(pLoc.pos + 1 + "View old ".length)
    const movedFootnote = nextState.doc.child(0).child(1).child(7)
    expect(movedFootnote.type.name).toBe("footnote")
    expect(movedFootnote.marks.map((m) => m.type.name)).toEqual(["bold"])
    expect(movedFootnote.firstChild!.marks).toEqual([])
    expect(linkA.eq(linkB)).toBe(false)
  })

  it("inherits marks cleanly across multi-hunk plain-text replace with pure insertion and word swap", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        paragraph(
          text("a ", ["bold"]),
          text("cat"),
          text(" sat on the "),
          text("mat", ["highlight"]),
        ),
      ),
    )
    const [pId] = idsOf(one, ids, "paragraph")
    const result = apply(
      { doc: one, idList: ids },
      {
        op: "replace",
        in: pId!,
        content: [text("a big cat sat on the rug")],
      },
    )
    expect(result.doc.child(0).child(1).toJSON()).toEqual(
      paragraph(
        text("a big ", ["bold"]),
        text("cat sat on the "),
        text("rug", ["highlight"]),
      ).toJSON(),
    )
  })
})
