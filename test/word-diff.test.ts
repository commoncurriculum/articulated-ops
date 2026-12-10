import { Fragment, Schema } from "prosemirror-model"
import { describe, expect, it } from "vitest"

import { diffInline } from "../src/word-diff"
import { schema, text } from "./support"

describe("diffInline", () => {
  const diff = (old: string, next: string) => {
    const result = diffInline(Fragment.from(schema.text(old)), Fragment.from(schema.text(next)), {
      compareMarks: true,
    })
    return (
      result && {
        replaces: result.replaces.map((hunk) => ({
          from: hunk.from,
          to: hunk.to,
          middle: hunk.middle.map((node) => node.text).join(""),
        })),
        removes: result.removes,
        adds: result.adds,
      }
    )
  }

  it("widens a change inside a word to the whole word", () => {
    expect(diff("the cat sat", "the cart sat")?.replaces).toEqual([
      { from: 4, to: 7, middle: "cart" },
    ])
  })

  it("keeps whole unchanged words around a changed one, including curly apostrophes", () => {
    expect(diff("a red ball", "a blue ball")?.replaces).toEqual([
      { from: 2, to: 5, middle: "blue" },
    ])
    expect(diff("don’t stop", "doesn’t stop")?.replaces).toEqual([
      { from: 0, to: 5, middle: "doesn’t" },
    ])
  })

  it("emits multiple hunks around unchanged words and coalesces interior separators", () => {
    expect(diff("the cat sat on the mat", "the dog sat on the rug")?.replaces).toEqual([
      { from: 4, to: 7, middle: "dog" },
      { from: 19, to: 22, middle: "rug" },
    ])
    expect(diff("the red car", "a blue truck")?.replaces).toEqual([
      { from: 0, to: 11, middle: "a blue truck" },
    ])
  })

  it("treats each emoji as one unit, even one made of several code points", () => {
    expect(diff("hi 😀", "hi 😃")?.replaces).toEqual([{ from: 3, to: 5, middle: "😃" }])
    expect(diff("hi 👍🏽!", "hi 👍🏿!")?.replaces).toEqual([{ from: 3, to: 7, middle: "👍🏿" }])
  })

  it("is null for the same text, and diffs marks in place when asked", () => {
    expect(diff("same", "same")).toBeNull()
    const plain = Fragment.from(schema.text("same"))
    const bold = Fragment.from(text("same", ["bold"]))
    expect(diffInline(plain, bold, { compareMarks: false })).toBeNull()
    const added = diffInline(plain, bold, { compareMarks: true })
    expect(added?.replaces).toEqual([])
    expect(added?.removes).toEqual([])
    expect(added?.adds).toMatchObject([{ from: 0, to: 4, mark: { type: schema.marks.bold } }])

    const oldMulti = Fragment.from([text("hi ", ["bold", "highlight"]), text("world", ["bold"])])
    const nextVerbatim = Fragment.from(text("hi world", ["verbatim"]))
    const swapped = diffInline(oldMulti, nextVerbatim, { compareMarks: true })
    expect(swapped?.replaces).toEqual([])
    expect(swapped?.removes).toMatchObject([
      { from: 0, to: 8, mark: { type: schema.marks.bold } },
      { from: 0, to: 3, mark: { type: schema.marks.highlight } },
    ])
    expect(swapped?.adds).toMatchObject([{ from: 0, to: 8, mark: { type: schema.marks.verbatim } }])
  })

  it("diffs mid-word mark changes in place without replacing text", () => {
    const partial = Fragment.from([text("fo", ["bold"]), text("o")])
    const full = Fragment.from(text("foo", ["bold"]))
    const result = diffInline(partial, full, { compareMarks: true })
    expect(result?.replaces).toEqual([])
    expect(result?.removes).toEqual([])
    expect(result?.adds).toMatchObject([{ from: 2, to: 3, mark: { type: schema.marks.bold } }])
  })

  it("combines word replaces with mark adds and removes on kept words", () => {
    const old = Fragment.from([
      text("The red cat "),
      text("sat", ["bold"]),
      text(" on the blue mat"),
    ])
    const next = Fragment.from([
      text("The big cat "),
      text("sat", ["highlight"]),
      text(" on the blue rug"),
    ])
    const result = diffInline(old, next, { compareMarks: true })
    expect(
      result?.replaces.map((h) => ({ from: h.from, to: h.to, text: h.middle[0]?.text })),
    ).toEqual([
      { from: 4, to: 7, text: "big" },
      { from: 28, to: 31, text: "rug" },
    ])
    expect(result?.removes).toMatchObject([{ from: 12, to: 15, mark: { type: schema.marks.bold } }])
    expect(result?.adds).toMatchObject([
      { from: 12, to: 15, mark: { type: schema.marks.highlight } },
    ])
  })

  it("replaces a mark when its attrs change, and removes only one of two coexisting marks", () => {
    const linkA = schema.marks.link.create({ href: "a" })
    const linkB = schema.marks.link.create({ href: "b" })
    const attrDiff = diffInline(
      Fragment.from(schema.text("docs", [linkA])),
      Fragment.from(schema.text("docs", [linkB])),
      { compareMarks: true },
    )
    expect(attrDiff?.replaces).toEqual([])
    expect(attrDiff?.removes).toMatchObject([{ from: 0, to: 4, mark: linkA }])
    expect(attrDiff?.adds).toMatchObject([{ from: 0, to: 4, mark: linkB }])

    const tagSchema = new Schema({
      nodes: { doc: { content: "p+" }, p: { content: "text*" }, text: {} },
      marks: { tag: { attrs: { name: {} }, excludes: "" } },
    })
    const t1 = tagSchema.marks.tag.create({ name: "a" })
    const t2 = tagSchema.marks.tag.create({ name: "b" })
    const coexisting = diffInline(
      Fragment.from(tagSchema.text("word", [t1, t2])),
      Fragment.from(tagSchema.text("word", [t1])),
      { compareMarks: true },
    )
    expect(coexisting?.replaces).toEqual([])
    expect(coexisting?.adds).toEqual([])
    expect(coexisting?.removes).toMatchObject([{ from: 0, to: 4, mark: t2 }])
  })

  it("diffs marks in place on inline leaves, and replaces inline containers when inner or outer marks change", () => {
    const mention = schema.nodes.mention.create({ name: "Ada" })
    const boldMention = schema.nodes.mention.create({ name: "Ada" }, null, [
      schema.marks.bold.create(),
    ])
    const leafDiff = diffInline(Fragment.from(mention), Fragment.from(boldMention), {
      compareMarks: true,
    })
    expect(leafDiff?.replaces).toEqual([])
    expect(leafDiff?.removes).toEqual([])
    expect(leafDiff?.adds).toMatchObject([{ from: 0, to: 1, mark: { type: schema.marks.bold } }])

    const note = schema.nodes.footnote.create(null, schema.text("note"))
    const boldInnerNote = schema.nodes.footnote.create(null, text("note", ["bold"]))
    const innerDiff = diffInline(Fragment.from(note), Fragment.from(boldInnerNote), {
      compareMarks: true,
    })
    expect(innerDiff?.adds).toEqual([])
    expect(innerDiff?.removes).toEqual([])
    expect(innerDiff?.replaces).toMatchObject([{ from: 0, to: note.nodeSize }])

    const boldOuterNote = schema.nodes.footnote.create(null, schema.text("note"), [
      schema.marks.bold.create(),
    ])
    const outerDiff = diffInline(Fragment.from(note), Fragment.from(boldOuterNote), {
      compareMarks: true,
    })
    expect(outerDiff?.adds).toEqual([])
    expect(outerDiff?.removes).toEqual([])
    expect(outerDiff?.replaces).toMatchObject([{ from: 0, to: note.nodeSize }])
  })

  it("reports pure insertion and pure deletion hunks with exact from === to and beside node", () => {
    const ins = diffInline(
      Fragment.from(text("hello world", ["bold"])),
      Fragment.from(text("hello brave world")),
      { compareMarks: false },
    )
    expect(ins?.replaces).toHaveLength(1)
    expect(ins?.replaces[0]).toMatchObject({ from: 6, to: 6, replaced: [] })
    expect(ins?.replaces[0]?.beside?.text).toBe(" ")
    expect(ins?.replaces[0]?.beside?.marks[0]?.type).toBe(schema.marks.bold)

    const del = diffInline(
      Fragment.from(text("hello brave world")),
      Fragment.from(text("hello world")),
      { compareMarks: false },
    )
    expect(del?.replaces).toHaveLength(1)
    expect(del?.replaces[0]).toMatchObject({ from: 6, to: 12, middle: [] })
  })

  it("falls back cleanly to one middle hunk when edits exceed MAX_DIFF_DISTANCE", () => {
    const oldWords = ["start", ...Array.from({ length: 300 }, (_, i) => `a${i}`), "end"].join(" ")
    const nextWords = ["start", ...Array.from({ length: 300 }, (_, i) => `b${i}`), "end"].join(" ")
    const startTime = performance.now()
    const huge = diff(oldWords, nextWords)
    expect(performance.now() - startTime).toBeLessThan(200)
    expect(huge?.replaces).toHaveLength(1)
    expect(huge?.replaces[0]?.from).toBe(6)
    expect(huge?.replaces[0]?.to).toBe(oldWords.length - 4)
  })
})
