import { describe, expect, it } from "vitest"

import { changedWords } from "../src/word-diff"
import { schema } from "./support"

describe("changedWords", () => {
  const units = (value: string) => [...value].map((char) => schema.text(char))
  const changed = (old: string, next: string) =>
    changedWords(units(old), units(next), (a, b) => a.text === b.text)

  it("widens a change inside a word to the whole word", () => {
    expect(changed("the cat sat", "the cart sat")).toEqual({ prefix: 4, suffix: 4 })
  })

  it("keeps whole unchanged words around a changed one", () => {
    expect(changed("a red ball", "a blue ball")).toEqual({ prefix: 2, suffix: 5 })
  })

  it("treats each emoji as one unit", () => {
    expect(changed("hi 😀", "hi 😃")).toEqual({ prefix: 3, suffix: 0 })
  })
})
