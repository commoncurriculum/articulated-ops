import { IdList } from "articulated"
import { Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"
import { describe, expect, it } from "vitest"

import { blockIds, edit, Refusal } from "../src"
import {
  docWithIds,
  idsOf,
  paragraph,
  reader,
  refusal,
  refused,
  schema,
  section,
  text,
} from "./support"

const { doc, idList } = docWithIds(
  section(
    "Warm-up",
    paragraph(text("Draw a pizza cut into 4 "), text("slices", ["bold"]), text(".")),
    paragraph(text("Share with a partner.")),
  ),
  section("Practice", paragraph(text("Page 3."))),
)
const [warmUp, practice] = idsOf(doc, idList, "section")
const [draw, share, page] = idsOf(doc, idList, "paragraph")
const [warmUpTitle] = idsOf(doc, idList, "title")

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

  it("refuses a mark that would change nothing: not allowed there, already on, or not on", () => {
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
    expect(
      refusal(doc, idList, {
        op: "mark",
        in: draw,
        find: "slices",
        action: "add",
        mark: schema.marks.bold.create(),
      }),
    ).toBe('"slices" already has <bold>')
    expect(
      refusal(doc, idList, {
        op: "mark",
        in: share,
        find: "partner",
        action: "remove",
        type: schema.marks.bold,
      }),
    ).toBe('"partner" has no <bold>')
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

  it("refuses a set or replace that changes nothing", () => {
    expect(() =>
      edit(doc, idList, { op: "set", blocks: [{ id: warmUp, attrs: { color: null } }] }),
    ).toThrow(new Refusal(`${warmUp} already has that type and those attributes`))
    expect(() =>
      edit(doc, idList, {
        op: "set",
        blocks: [{ id: warmUp, type: schema.nodes.section, attrs: {} }],
      }),
    ).toThrow(new Refusal(`${warmUp} already has that type and those attributes`))
    expect(() =>
      edit(doc, idList, { op: "replace", in: share, find: "partner", content: [text("partner")] }),
    ).toThrow(new Refusal("the text already reads that"))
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

  const blocks = reader.blocks("<paragraph>New.</paragraph>")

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
})

describe("join", () => {
  it("joins two neighboring text blocks with the separator between", () => {
    const tr = edit(doc, idList, { op: "join", first: draw, second: share, separator: " " })
    expect(tr.doc.child(0).child(1).textContent).toBe(
      "Draw a pizza cut into 4 slices. Share with a partner.",
    )
  })

  it("refuses blocks that aren't neighbors, or aren't text blocks", () => {
    expect(refusal(doc, idList, { op: "join", first: draw, second: page })).toContain(
      "does not come right after",
    )
    expect(refusal(doc, idList, { op: "join", first: warmUp, second: practice })).toBe(
      "join takes two text blocks",
    )
  })
})

describe("rewrite", () => {
  it("swaps a child of a container that holds a set number of children", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.pair.create(null, [paragraph(text("First.")), paragraph(text("Second."))]),
      ),
    )
    const [pair] = idsOf(one, ids, "pair")
    const [first] = idsOf(one, ids, "paragraph")
    const nodes = reader.rewrite(
      `<pair id="${pair}"><keep id="${first}"/><paragraph>New.</paragraph></pair>`,
      one,
      ids,
    )
    const tr = edit(one, ids, { op: "rewrite", nodes })
    expect(tr.doc.child(0).child(1).toJSON()).toEqual(
      schema.nodes.pair.create(null, [paragraph(text("First.")), paragraph(text("New."))]).toJSON(),
    )
  })

  it("diffs changed text, keeps <keep>, puts new blocks in and takes missing ones out", () => {
    const nodes = reader.rewrite(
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
    const nodes = reader.rewrite(
      `<section id="${warmUp}" owner='{"id":"o1"}'><keep id="${warmUpTitle}"/></section>`,
      colored,
      idList,
    )
    const card = edit(colored, idList, { op: "rewrite", nodes }).doc.child(0)
    expect(card.attrs).toEqual({ id: "Warm-up", color: null, owner: { id: "o1" } })
    expect(card.childCount).toBe(1)
  })

  it("refuses moves, children of other blocks, retypes and nesting", () => {
    const rewrite = (xml: string) =>
      refused(() => edit(doc, idList, { op: "rewrite", nodes: reader.rewrite(xml, doc, idList) }))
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

describe("ids", () => {
  it("refuses ids that are gone, that aren't blocks, or aren't ids", () => {
    const op = (id: string) => ({ op: "delete" as const, ids: [id] })
    expect(refusal(doc, idList, op("other:3"))).toContain("is not in the document")
    expect(refusal(doc, idList, op("base:12"))).toContain("is not a block id")
    expect(refusal(doc, idList, op("not an id"))).toContain("is not a block id")
    for (const cut of ["base:", "base: 0", "base:0x0", "base:00"]) {
      expect(refusal(doc, idList, op(cut))).toContain("copy ids exactly")
    }
  })

  it("takes one block named twice once in a delete, and refuses it twice in a set or rewrite", () => {
    const tr = edit(doc, idList, { op: "delete", ids: [share, share] })
    expect(tr.doc.child(0).childCount).toBe(2)
    expect(
      refusal(doc, idList, {
        op: "rewrite",
        nodes: [
          { kind: "text", id: share, attrs: {}, inline: [] },
          { kind: "text", id: share, attrs: {}, inline: [] },
        ],
      }),
    ).toBe(`${share} is written twice in the same rewrite`)
  })

  it("names every block by the id of the position where it opens", () => {
    expect(blockIds(doc, idList)).toEqual([
      warmUp,
      warmUpTitle,
      draw,
      share,
      practice,
      idsOf(doc, idList, "title")[1],
      page,
    ])
  })
})
