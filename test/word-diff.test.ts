import { Fragment } from "prosemirror-model"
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
        from: result.from,
        to: result.to,
        middle: result.middle.map((node) => node.text).join(""),
      }
    )
  }

  it("widens a change inside a word to the whole word", () => {
    expect(diff("the cat sat", "the cart sat")).toEqual({ from: 4, to: 7, middle: "cart" })
  })

  it("keeps whole unchanged words around a changed one", () => {
    expect(diff("a red ball", "a blue ball")).toEqual({ from: 2, to: 5, middle: "blue" })
  })

  it("treats each emoji as one unit, even one made of several code points", () => {
    expect(diff("hi 😀", "hi 😃")).toEqual({ from: 3, to: 5, middle: "😃" })
    expect(diff("hi 👍🏽!", "hi 👍🏿!")).toEqual({ from: 3, to: 7, middle: "👍🏿" })
  })

  it("is null for the same text, and ignores marks unless asked to compare them", () => {
    expect(diff("same", "same")).toBeNull()
    const plain = Fragment.from(schema.text("same"))
    const bold = Fragment.from(text("same", ["bold"]))
    expect(diffInline(plain, bold, { compareMarks: false })).toBeNull()
    expect(diffInline(plain, bold, { compareMarks: true })).toMatchObject({ from: 0, to: 4 })
  })
})
