import { Refusal } from "../refusal"

export function checkXmlCharacters(value: string): void {
  for (const char of value) {
    const n = char.codePointAt(0)!
    if (!isXmlChar(n)) {
      throw new Refusal(
        "XML 1.0 cannot represent U+" + n.toString(16).toUpperCase().padStart(4, "0"),
      )
    }
  }
}

export function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  )
}
