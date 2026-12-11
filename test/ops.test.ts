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
  schema,
  section,
  text,
  xml,
} from "./support"

const { doc, idList, warmUp, practice, draw, share, page, warmUpTitle } = lessonDoc()

const steps = (tr: Transform) => tr.steps.map((step) => step.toJSON())

describe("replace", () => {
  it("replaces only the word that changed, which takes the marks of what it replaces", () => {
    const tr = edit(doc, idList, {
      op: "replace",
      in: draw,
      find: "slices",
      content: [text("wedges")],
    })
    expect(tr.doc.child(0).child(1).toJSON()).toEqual(
      paragraph(text("Draw a pizza cut into 4 "), text("wedges", ["bold"]), text(".")).toJSON(),
    )
  })

  it("without find, rewrites a text block's whole text, stepping over the words that stay", () => {
    const tr = edit(doc, idList, {
      op: "replace",
      in: draw,
      content: [text("Draw a pizza cut into 8 slices.")],
    })
    expect(steps(tr)).toEqual([
      { stepType: "replace", from: 33, to: 34, slice: { content: [{ type: "text", text: "8" }] } },
    ])

    const multi = edit(doc, idList, {
      op: "replace",
      in: draw,
      content: [text("Bake a pizza sliced into 4 wedges.")],
    })
    expect(steps(multi)).toHaveLength(3)
    expect(multi.doc.child(0).child(1).toJSON()).toEqual(
      paragraph(text("Bake a pizza sliced into 4 "), text("wedges", ["bold"]), text(".")).toJSON(),
    )
  })

  it("gives new words the marks every inline node they replace has, inline nodes too", () => {
    const bold = schema.marks.bold.create()
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        paragraph(
          text("Hi ", ["bold"]),
          schema.nodes.mention.create({ name: "Ada" }, null, [bold]),
          text(" there", ["bold"]),
        ),
      ),
    )
    const [only] = idsOf(one, ids, "paragraph")
    const tr = edit(one, ids, {
      op: "replace",
      in: only,
      find: "Hi ￼ there",
      content: [text("Bye")],
    })
    expect(tr.doc.child(0).child(1).toJSON()).toEqual(paragraph(text("Bye", ["bold"])).toJSON())
  })

  it("uses content with marks as written", () => {
    const tr = edit(doc, idList, {
      op: "replace",
      in: share,
      find: "partner",
      content: [text("friend", ["highlight"])],
    })
    expect(tr.doc.child(0).child(2).toJSON()).toEqual(
      paragraph(text("Share with a "), text("friend", ["highlight"]), text(".")).toJSON(),
    )
  })

  it("refuses a block that isn't a text block without find", () => {
    expect(refusal(doc, idList, { op: "replace", in: warmUp, content: [text("Hi")] })).toContain(
      "not a text block",
    )
  })
})

describe("find", () => {
  it("searches the text blocks inside a container, and needs nth when the text repeats", () => {
    expect(
      refusal(doc, idList, {
        op: "mark",
        in: warmUp,
        find: "a",
        action: "add",
        mark: schema.marks.bold.create(),
      }),
    ).toContain("add nth")
    const tr = edit(doc, idList, {
      op: "mark",
      in: warmUp,
      find: "partner",
      action: "add",
      mark: schema.marks.bold.create(),
    })
    expect(tr.doc.child(0).child(2).toJSON()).toEqual(
      paragraph(text("Share with a "), text("partner", ["bold"]), text(".")).toJSON(),
    )
  })

  it("says what the block holds when the text isn't there, and refuses an empty find", () => {
    expect(refusal(doc, idList, { op: "replace", in: share, find: "pizza", content: [] })).toBe(
      `"pizza" is not in ${share}; its text is "Share with a partner."`,
    )
    expect(refusal(doc, idList, { op: "replace", in: share, find: "", content: [] })).toBe(
      "find is empty",
    )
  })

  it("refuses an nth past the last match", () => {
    expect(
      refusal(doc, idList, { op: "replace", in: draw, find: "a", nth: 9, content: [] }),
    ).toContain("so there is no match 9")
  })
})

describe("mark", () => {
  it("refuses a mark that text it covers would turn away, and lets an excluding mark replace", () => {
    const { doc: one, idList: ids } = docWithIds(
      section("Card", paragraph(text("hello", ["verbatim"]), text(" world", ["bold"]))),
    )
    const [p] = idsOf(one, ids, "paragraph")
    const bold = schema.marks.bold.create()
    for (const find of ["hello", "hello world"]) {
      expect(refusal(one, ids, { op: "mark", in: p!, find, action: "add", mark: bold })).toBe(
        "<bold> can't go on text that has <verbatim>",
      )
    }
    const verbatim = schema.marks.verbatim.create()
    const tr = edit(one, ids, { op: "mark", in: p!, find: "world", action: "add", mark: verbatim })
    expect(tr.doc.child(0).child(1).toJSON()).toEqual(
      paragraph(
        text("hello", ["verbatim"]),
        text(" ", ["bold"]),
        text("world", ["verbatim"]),
      ).toJSON(),
    )
  })

  it("removes marks of a type from the found text", () => {
    const tr = edit(doc, idList, {
      op: "mark",
      in: draw,
      find: "slices",
      action: "remove",
      type: schema.marks.bold,
    })
    expect(tr.doc.child(0).child(1).textContent).toBe("Draw a pizza cut into 4 slices.")
    expect(tr.doc.child(0).child(1).childCount).toBe(1)
  })

  it("marks the nth match", () => {
    const tr = edit(doc, idList, {
      op: "mark",
      in: draw,
      find: "a",
      nth: 2,
      action: "add",
      mark: schema.marks.highlight.create(),
    })
    const marked = tr.doc.child(0).child(1).child(1)
    expect(marked.text).toBe("a")
    expect(marked.marks.map((mark) => mark.type.name)).toEqual(["highlight"])
  })

  it("names the text it didn't find", () => {
    expect(
      refusal(doc, idList, {
        op: "mark",
        in: share,
        find: "Tom & Jerry",
        action: "add",
        mark: schema.marks.bold.create(),
      }),
    ).toContain(`"Tom & Jerry" is not in ${share}`)
  })

  it("refuses disallowed marks, while returning zero steps for no-op mark add or remove", () => {
    const { doc: one, idList: ids } = docWithIds(
      section("Card", schema.nodes.code.create(null, schema.text("x = 1"))),
    )
    const [code] = idsOf(one, ids, "code")
    expect(
      refusal(one, ids, {
        op: "mark",
        in: code,
        find: "x",
        action: "add",
        mark: schema.marks.bold.create(),
      }),
    ).toBe("<code> can't hold <bold>")
    const alreadyMarked = edit(doc, idList, {
      op: "mark",
      in: draw,
      find: "slices",
      action: "add",
      mark: schema.marks.bold.create(),
    })
    expect(alreadyMarked.steps).toEqual([])
    expect(alreadyMarked.docChanged).toBe(false)

    const missingMark = edit(doc, idList, {
      op: "mark",
      in: share,
      find: "partner",
      action: "remove",
      type: schema.marks.bold,
    })
    expect(missingMark.steps).toEqual([])
    expect(missingMark.docChanged).toBe(false)
  })
})

describe("set", () => {
  it("sets attrs", () => {
    const tr = edit(doc, idList, {
      op: "set",
      blocks: [
        { id: warmUp, attrs: { color: "red" } },
        { id: practice, attrs: { color: "blue" } },
      ],
    })
    expect(tr.doc.child(0).attrs.color).toBe("red")
    expect(tr.doc.child(1).attrs.color).toBe("blue")
  })

  it("returns zero steps on idempotent set or replace, while applying changed entries in mixed batches", () => {
    const sameAttr = edit(doc, idList, {
      op: "set",
      blocks: [{ id: warmUp, attrs: { color: null } }],
    })
    expect(sameAttr.steps).toEqual([])
    expect(sameAttr.docChanged).toBe(false)

    const sameType = edit(doc, idList, {
      op: "set",
      blocks: [{ id: warmUp, type: schema.nodes.section, attrs: {} }],
    })
    expect(sameType.steps).toEqual([])
    expect(sameType.docChanged).toBe(false)

    const allSame = edit(doc, idList, {
      op: "set",
      blocks: [
        { id: warmUp, attrs: { color: null } },
        { id: practice, attrs: { color: null } },
      ],
    })
    expect(allSame.steps).toEqual([])
    expect(allSame.docChanged).toBe(false)

    const mixed = edit(doc, idList, {
      op: "set",
      blocks: [
        { id: warmUp, attrs: { color: null } },
        { id: practice, attrs: { color: "blue" } },
      ],
    })
    expect(mixed.steps).toHaveLength(1)
    expect(mixed.doc.child(1).attrs.color).toBe("blue")

    const sameFindReplace = edit(doc, idList, {
      op: "replace",
      in: share,
      find: "partner",
      content: [text("partner")],
    })
    expect(sameFindReplace.steps).toEqual([])
    expect(sameFindReplace.docChanged).toBe(false)

    const sameWholeReplace = edit(doc, idList, {
      op: "replace",
      in: share,
      content: [text("Share with a partner.")],
    })
    expect(sameWholeReplace.steps).toEqual([])
    expect(sameWholeReplace.docChanged).toBe(false)
  })

  it("retypes a block, keeping the attrs its new type has", () => {
    const tr = edit(doc, idList, {
      op: "set",
      blocks: [{ id: share, type: schema.nodes.heading, attrs: { level: 3 } }],
    })
    expect(tr.doc.child(0).child(2).toJSON()).toEqual({
      type: "heading",
      attrs: { level: 3 },
      content: [{ type: "text", text: "Share with a partner." }],
    })
  })

  it("refuses a set with nothing to set, and a type the block can't become", () => {
    expect(refusal(doc, idList, { op: "set", blocks: [{ id: share, attrs: {} }] })).toBe(
      "set takes a type, attributes, or both",
    )
    expect(
      refusal(doc, idList, {
        op: "set",
        blocks: [{ id: share, type: schema.nodes.divider, attrs: {} }],
      }),
    ).toBe(`${share} can't become a <divider>, which can't hold its content`)
    const { doc: empty, idList: emptyIds } = docWithIds(section("Card", paragraph()))
    const [blank] = idsOf(empty, emptyIds, "paragraph")
    expect(
      refusal(empty, emptyIds, {
        op: "set",
        blocks: [{ id: blank!, type: schema.nodes.stamp, attrs: {} }],
      }),
    ).toBe('<stamp> needs the attribute "serial"')
    expect(
      refusal(doc, idList, {
        op: "set",
        blocks: [{ id: warmUpTitle, type: schema.nodes.heading, attrs: {} }],
      }),
    ).toBe(`${warmUpTitle} can't become a <heading> inside a <section>`)
  })

  it("refuses an attr the type doesn't have, and a block set twice", () => {
    expect(
      refusal(doc, idList, { op: "set", blocks: [{ id: warmUp, attrs: { colour: "red" } }] }),
    ).toBe('<section> has no attribute "colour"')
    expect(
      refusal(doc, idList, {
        op: "set",
        blocks: [{ id: share, type: schema.nodes.heading, attrs: { tags: [] } }],
      }),
    ).toBe('<heading> has no attribute "tags"')
    expect(
      refusal(doc, idList, {
        op: "set",
        blocks: [
          { id: warmUp, attrs: { color: "red" } },
          { id: warmUp, attrs: { color: "blue" } },
        ],
      }),
    ).toBe(`${warmUp} is set twice in the same set`)
  })
})

describe("replace with plain text", () => {
  it("gives it the marks of the found text, wherever the new words land", () => {
    const { doc: two, idList: twoIds } = docWithIds(
      section("Card", paragraph(text("Cut 4 "), text("slices", ["bold"]), text("."))),
    )
    const [only] = idsOf(two, twoIds, "paragraph")
    for (const find of [undefined, "4 slices"]) {
      const content = find ? "4 wedges" : "Cut 4 wedges."
      const tr = edit(two, twoIds, { op: "replace", in: only!, find, content: [text(content)] })
      expect(tr.doc.child(0).child(1).child(1).toJSON()).toEqual(text("wedges", ["bold"]).toJSON())
    }
    for (const content of ["big slices", "slices too"]) {
      const tr = edit(two, twoIds, {
        op: "replace",
        in: only!,
        find: "slices",
        content: [text(content)],
      })
      expect(tr.doc.child(0).child(1).toJSON().content).toEqual([
        { type: "text", text: "Cut 4 " },
        { type: "text", text: content, marks: [{ type: "bold" }] },
        { type: "text", text: "." },
      ])
    }
  })

  it("extends a mark that isn't inclusive over new words only between two units holding it", () => {
    const link = schema.marks.link.create({ href: "x" })
    const { doc: two, idList: twoIds } = docWithIds(
      section("Card", paragraph(text("see "), schema.text("docs now", [link]), text("."))),
    )
    const [only] = idsOf(two, twoIds, "paragraph")
    const linked = (find: string | undefined, content: string) =>
      edit(two, twoIds, { op: "replace", in: only!, find, content: [text(content)] })
        .doc.child(0)
        .child(1)
        .toJSON()
        .content.filter((node: { marks?: unknown }) => node.marks)
        .map((node: { text: string }) => node.text)
    expect(linked(undefined, "see docs now and more.")).toEqual(["docs now"])
    expect(linked("docs now", "docs, now")).toEqual(["docs, now"])
    expect(linked("docs now", "docs now!")).toEqual(["docs now"])
    expect(linked("docs", "docs and")).toEqual(["docs and now"])
    expect(linked("now", "- now")).toEqual(["docs - now"])
  })

  it("finds only whole characters, so a find can't split an emoji", () => {
    const { doc: two, idList: twoIds } = docWithIds(section("Card", paragraph(text("ok 👍🏽 👍"))))
    const [only] = idsOf(two, twoIds, "paragraph")
    const tr = edit(two, twoIds, { op: "replace", in: only!, find: "👍", content: [text("✓")] })
    expect(tr.doc.child(0).child(1).textContent).toBe("ok 👍🏽 ✓")
  })
})

describe("insert", () => {
  it("puts blocks at the end before a required last child", () => {
    const boxed = new Schema({
      nodes: {
        doc: { content: "box" },
        box: { content: "paragraph* tail" },
        tail: { content: "text*" },
        paragraph: { content: "text*" },
        text: {},
      },
    })
    const box = boxed.nodes.box.create(null, boxed.nodes.tail.create(null, boxed.text("end")))
    const one = boxed.nodes.doc.create(null, box)
    const ids = IdList.new().insertAfter(null, { bunchId: "b", counter: 0 }, one.content.size)
    const [boxId] = blockIds(one, ids)
    const content = [boxed.nodes.paragraph.create(null, boxed.text("new"))]
    const tr = edit(one, ids, { op: "insert", at: "end", id: boxId!, content })
    expect(tr.doc.toString()).toBe('doc(box(paragraph("new"), tail("end")))')
  })

  const blocks = xml.blocks("<paragraph>New.</paragraph>")

  it("puts blocks before, after, at the end of, and at the first place they fit in a block", () => {
    const at = (where: "before" | "after" | "start" | "end", id: string) =>
      edit(doc, idList, { op: "insert", at: where, id, content: blocks }).doc
    expect(at("before", share).child(0).child(2).textContent).toBe("New.")
    expect(at("after", share).child(0).child(3).textContent).toBe("New.")
    expect(at("end", practice).child(1).lastChild!.textContent).toBe("New.")
    const start = at("start", practice).child(1)
    expect(start.child(0).type.name).toBe("title")
    expect(start.child(1).textContent).toBe("New.")
  })

  it("refuses nothing to insert, and start or end of a text block", () => {
    expect(refusal(doc, idList, { op: "insert", at: "after", id: share, content: [] })).toBe(
      "insert holds no blocks",
    )
    expect(refusal(doc, idList, { op: "insert", at: "end", id: share, content: blocks })).toContain(
      "holds no blocks; use before or after",
    )
  })
})

describe("delete", () => {
  it("deletes each block once, even when it's also inside another one being deleted", () => {
    const tr = edit(doc, idList, { op: "delete", ids: [share, warmUp, warmUp] })
    expect(tr.doc.childCount).toBe(1)
    expect(tr.doc.child(0).attrs.id).toBe("Practice")
  })

  it("deletes neighbours together, so a pair the content needs can go at once", () => {
    const paired = new Schema({
      nodes: {
        doc: { content: "list" },
        list: { content: "(term detail)+" },
        term: { content: "text*" },
        detail: { content: "text*" },
        text: {},
      },
    })
    const { term, detail } = paired.nodes
    const list = paired.nodes.list.create(null, [
      term.create(null, paired.text("a")),
      detail.create(null, paired.text("A")),
      term.create(null, paired.text("b")),
      detail.create(null, paired.text("B")),
    ])
    const one = paired.nodes.doc.create(null, list)
    const ids = IdList.new().insertAfter(null, { bunchId: "l", counter: 0 }, one.content.size)
    const [, , , secondTerm, secondDetail] = blockIds(one, ids)
    const tr = edit(one, ids, { op: "delete", ids: [secondDetail!, secondTerm!] })
    expect(tr.doc.toString()).toBe('doc(list(term("a"), detail("A")))')
  })

  it("refuses a delete of no blocks", () => {
    expect(refusal(doc, idList, { op: "delete", ids: [] })).toBe("delete names no blocks")
  })

  it("refuses a set of no blocks", () => {
    expect(refusal(doc, idList, { op: "set", blocks: [] })).toBe("set names no blocks")
  })

  it("refuses a delete that would leave a block invalid", () => {
    expect(refusal(doc, idList, { op: "delete", ids: [warmUpTitle] })).toContain("can't delete")
  })
})

describe("split", () => {
  it("ends the block before the id and starts the new one with the rest", () => {
    const into = schema.nodes.section.create({ id: "new" }, schema.nodes.title.create())
    const tr = edit(doc, idList, { op: "split", before: share, into })
    expect(tr.doc.childCount).toBe(3)
    expect(tr.doc.child(0).childCount).toBe(2)
    expect(tr.doc.child(1).attrs.id).toBe("new")
    expect(tr.doc.child(1).child(1).textContent).toBe("Share with a partner.")
  })

  it("refuses a split the doc can't hold, or of a block with no parent block", () => {
    const note = schema.nodes.note.create(null, paragraph())
    expect(refusal(doc, idList, { op: "split", before: share, into: note })).toContain(
      "can't split the <section> into a <note> there",
    )
    for (const leaf of [paragraph(), schema.nodes.divider.create(), text("x")]) {
      expect(refusal(doc, idList, { op: "split", before: share, into: leaf })).toBe(
        `<${leaf.type.name}> holds no blocks, so it can't take the blocks from ${share} on`,
      )
    }
    const into = schema.nodes.section.create({ id: "new" }, schema.nodes.title.create())
    expect(refusal(doc, idList, { op: "split", before: warmUp, into })).toBe(
      `${warmUp} is not inside a block to split`,
    )
  })

  it("splits a block into one that can only come after it", () => {
    const boxed = new Schema({
      nodes: {
        doc: { content: "box tail?" },
        box: { content: "paragraph+" },
        tail: { content: "paragraph+" },
        paragraph: { content: "text*" },
        text: {},
      },
    })
    const p = (value: string) => boxed.nodes.paragraph.create(null, boxed.text(value))
    const two = boxed.nodes.doc.create(null, boxed.nodes.box.create(null, [p("a"), p("b")]))
    const ids = IdList.new().insertAfter(null, { bunchId: "b", counter: 0 }, two.content.size)
    const [, , second] = blockIds(two, ids)
    const tr = edit(two, ids, { op: "split", before: second!, into: boxed.nodes.tail.create() })
    expect(tr.doc.toString()).toBe('doc(box(paragraph("a")), tail(paragraph("b")))')
  })

  it("splits into a block whose content can't start the way the parent's does", () => {
    const titled = new Schema({
      nodes: {
        doc: { content: "section+ appendix?" },
        section: { content: "title paragraph*" },
        appendix: { content: "paragraph+" },
        title: { content: "text*" },
        paragraph: { content: "text*" },
        text: {},
      },
    })
    const { title, paragraph: para, section: sec } = titled.nodes
    const one = titled.nodes.doc.create(
      null,
      sec.create(null, [
        title.create(null, titled.text("T")),
        para.create(null, titled.text("a")),
        para.create(null, titled.text("b")),
      ]),
    )
    const ids = IdList.new().insertAfter(null, { bunchId: "t", counter: 0 }, one.content.size)
    const [, , , b] = blockIds(one, ids)
    const into = titled.nodes.appendix.create()
    const tr = edit(one, ids, { op: "split", before: b!, into })
    expect(tr.doc.toString()).toBe(
      'doc(section(title("T"), paragraph("a")), appendix(paragraph("b")))',
    )
  })
  it("splits using Xml.splitInto for empty required-child containers and prefixed sections", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.note.create(null, [paragraph(text("a")), paragraph(text("b"))]),
        paragraph(text("tail")),
      ),
    )
    const [, second, tail] = idsOf(one, ids, "paragraph")
    const splitNote = edit(one, ids, {
      op: "split",
      before: second!,
      into: xml.splitInto("<note/>"),
    })
    expect(splitNote.doc.child(0).child(1).toJSON()).toEqual(
      schema.nodes.note.create(null, [paragraph(text("a"))]).toJSON(),
    )
    expect(splitNote.doc.child(0).child(2).toJSON()).toEqual(
      schema.nodes.note.create(null, [paragraph(text("b"))]).toJSON(),
    )

    const splitSection = edit(one, ids, {
      op: "split",
      before: tail!,
      into: xml.splitInto("<section><title>Part 2</title></section>"),
    })
    expect(splitSection.doc.childCount).toBe(2)
    expect(splitSection.doc.child(1).child(0).textContent).toBe("Part 2")
    expect(splitSection.doc.child(1).child(1).textContent).toBe("tail")
  })
})

describe("join", () => {
  it("joins two neighboring text blocks with the separator between", () => {
    const tr = edit(doc, idList, { op: "join", first: draw, second: share, separator: " " })
    expect(tr.steps[0]!.toJSON()).toMatchObject({ structure: true })
    expect(tr.doc.child(0).child(1).textContent).toBe(
      "Draw a pizza cut into 4 slices. Share with a partner.",
    )
  })

  it("joins two neighboring containers and inverts split with live IdList tracking", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.note.create(null, [paragraph(text("a"))]),
        schema.nodes.note.create(null, [paragraph(text("b"))]),
      ),
    )
    const [n1, n2] = idsOf(one, ids, "note")
    const joined = edit(one, ids, { op: "join", first: n1!, second: n2! })
    expect(joined.doc.child(0).childCount).toBe(2)
    expect(joined.doc.child(0).child(1).toJSON()).toEqual(
      schema.nodes.note.create(null, [paragraph(text("a")), paragraph(text("b"))]).toJSON(),
    )

    const boxed = new Schema({
      nodes: {
        doc: { content: "box+" },
        box: { content: "paragraph+" },
        paragraph: { content: "text*" },
        text: {},
      },
    })
    const p = (value: string) => boxed.nodes.paragraph.create(null, boxed.text(value))
    const two = boxed.nodes.doc.create(null, boxed.nodes.box.create(null, [p("a"), p("b")]))
    const twoIds = IdList.new().insertAfter(null, { bunchId: "b", counter: 0 }, two.content.size)
    const [, pAId, pBId] = blockIds(two, twoIds)
    const splitState = apply(
      { doc: two, idList: twoIds },
      { op: "split", before: pBId!, into: boxed.nodes.box.create() },
      "split",
    )
    const [b1, , b2] = blockIds(splitState.doc, splitState.idList)
    expect(locateBlock(splitState.doc, splitState.idList, pBId!).node.textContent).toBe("b")
    const joinedState = apply(splitState, { op: "join", first: b1!, second: b2! }, "join")
    expect(joinedState.doc.toString()).toBe('doc(box(paragraph("a"), paragraph("b")))')
    expect(locateBlock(joinedState.doc, joinedState.idList, pAId!).node.textContent).toBe("a")
    expect(locateBlock(joinedState.doc, joinedState.idList, pBId!).node.textContent).toBe("b")
  })

  it("refuses blocks that aren't neighbors, invalid container joins, mixed kinds, or separator on containers", () => {
    expect(refusal(doc, idList, { op: "join", first: draw, second: page })).toContain(
      "does not come right after",
    )
    expect(refusal(doc, idList, { op: "join", first: warmUp, second: practice })).toContain(
      "can't join those blocks",
    )
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.note.create(null, [paragraph(text("a"))]),
        schema.nodes.note.create(null, [paragraph(text("b"))]),
        schema.nodes.divider.create(),
      ),
    )
    const [n1, n2] = idsOf(one, ids, "note")
    const [div] = idsOf(one, ids, "divider")
    expect(refusal(one, ids, { op: "join", first: n1!, second: n2!, separator: " " })).toBe(
      "separator only applies when joining text blocks",
    )
    expect(refusal(one, ids, { op: "join", first: n2!, second: div! })).toBe(
      "join takes two text blocks or two containers",
    )
    expect(refusal(doc, idList, { op: "join", first: warmUpTitle, second: share })).toBe(
      `${share} does not come right after ${warmUpTitle}`,
    )
  })
})
