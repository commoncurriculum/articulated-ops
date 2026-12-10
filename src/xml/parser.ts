import { Refusal } from "../refusal"

export interface TextChunk {
  readonly text: string
  /** True when produced from a numeric character reference (`&#...;`) or CDATA, not raw text. */
  readonly escaped: boolean
}

export interface XmlTextNode {
  readonly kind: "text"
  readonly chunks: readonly TextChunk[]
}

export interface XmlAttribute {
  readonly name: string
  readonly value: string
}

export interface XmlElementNode {
  readonly kind: "element"
  readonly name: string
  readonly attributes: readonly XmlAttribute[]
  readonly children: readonly XmlChild[]
}

export type XmlChild = XmlElementNode | XmlTextNode

const NAME_START =
  "A-Za-z_:\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF" +
  "\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD" +
  "\\u{10000}-\\u{EFFFF}"
const NAME_CHAR = `${NAME_START}0-9\\-.\\u00B7\\u0300-\\u036F\\u203F-\\u2040`
const NAME_RE = new RegExp(`[${NAME_START}][${NAME_CHAR}]*`, "uy")

const NAMED_ENTITIES: { readonly [name: string]: string } = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

interface ParserTextNode {
  readonly kind: "text"
  readonly chunks: TextChunk[]
}

type ParserChild = XmlElementNode | ParserTextNode

interface Frame {
  readonly name: string
  readonly attributes: XmlAttribute[]
  readonly children: ParserChild[]
}

/** Parses an XML 1.0 fragment strictly, keeping raw text distinct from `&#...;` and CDATA. */
export function parseXml(source: string): XmlChild[] {
  const len = source.length
  const root: Frame = { name: "", attributes: [], children: [] }
  const stack: Frame[] = [root]
  let top: Frame = root
  let pos = 0

  const fail = (reason: string): never => {
    throw new Refusal(`content is not valid XML: ${reason}`)
  }

  const skipSpace = (): boolean => {
    const start = pos
    while (pos < len && isXmlSpace(source.charCodeAt(pos))) pos++
    return pos > start
  }

  const readName = (): string => {
    NAME_RE.lastIndex = pos
    const match = NAME_RE.exec(source)
    if (!match) return fail("invalid name")
    pos = NAME_RE.lastIndex
    return match[0]
  }

  const readReference = (stopCode = -1): TextChunk => {
    let semi = pos + 1
    while (semi < len) {
      const code = source.charCodeAt(semi)
      if (code === 59) break
      if (code === stopCode || code === 38 || code === 60 || isXmlSpace(code)) {
        fail("unterminated entity reference")
      }
      semi++
    }
    if (semi >= len || semi === pos + 1) fail("unterminated entity reference")
    const ref = source.slice(pos + 1, semi)
    pos = semi + 1
    if (Object.hasOwn(NAMED_ENTITIES, ref)) {
      return { text: NAMED_ENTITIES[ref]!, escaped: false }
    }
    if (ref.startsWith("#")) {
      const hex = ref.startsWith("#x")
      const digits = ref.slice(hex ? 2 : 1)
      if (!(hex ? /^[0-9A-Fa-f]+$/ : /^[0-9]+$/).test(digits)) {
        fail(`invalid character reference "&${ref};"`)
      }
      const code = Number.parseInt(digits, hex ? 16 : 10)
      if (!isXmlChar(code)) fail(`invalid XML character "&${ref};"`)
      return { text: String.fromCodePoint(code), escaped: true }
    }
    return fail(`unknown entity "&${ref};"`)
  }

  const readAttrValue = (attrName: string): string => {
    const quote = source.charCodeAt(pos)
    if (quote !== 34 && quote !== 39) fail(`attribute "${attrName}" must be quoted`)
    pos++
    let value = ""
    let start = pos
    while (pos < len) {
      const code = source.charCodeAt(pos)
      if (code === quote) {
        value += source.slice(start, pos)
        pos++
        return value
      }
      if (code === 60) fail("'<' is not allowed in attribute values")
      if (code === 38) {
        value += source.slice(start, pos) + readReference(quote).text
        start = pos
        continue
      }
      if (code === 13 || code === 10 || code === 9) {
        value += source.slice(start, pos) + " "
        if (code === 13 && source.charCodeAt(pos + 1) === 10) pos++
        pos++
        start = pos
        continue
      }
      pos++
    }
    return fail(`unclosed attribute "${attrName}"`)
  }

  const readOpenTag = () => {
    pos++
    const name = readName()
    const attributes: XmlAttribute[] = []
    const seen = new Set<string>()
    while (pos < len) {
      const hadSpace = skipSpace()
      if (source.startsWith("/>", pos)) {
        pos += 2
        top.children.push({ kind: "element", name, attributes, children: [] })
        return
      }
      if (source.charCodeAt(pos) === 62) {
        pos++
        const frame: Frame = { name, attributes, children: [] }
        stack.push(frame)
        top = frame
        return
      }
      if (!hadSpace) fail(`expected whitespace before attribute in <${name}>`)
      const attrName = readName()
      if (seen.has(attrName)) fail(`duplicate attribute "${attrName}" on <${name}>`)
      seen.add(attrName)
      skipSpace()
      if (source.charCodeAt(pos) !== 61) fail(`expected '=' after attribute "${attrName}"`)
      pos++
      skipSpace()
      attributes.push({ name: attrName, value: readAttrValue(attrName) })
    }
    fail(`unclosed tag <${name}>`)
  }

  const readCloseTag = () => {
    pos += 2
    const name = readName()
    skipSpace()
    if (source.charCodeAt(pos) !== 62) fail(`expected '>' to close </${name}>`)
    pos++
    if (stack.length <= 1) fail(`unexpected closing tag </${name}>`)
    const frame = stack.pop()!
    if (frame.name !== name) fail(`mismatched closing tag </${name}>, expected </${frame.name}>`)
    top = stack[stack.length - 1]!
    top.children.push({
      kind: "element",
      name: frame.name,
      attributes: frame.attributes,
      children: frame.children,
    })
  }

  const readText = () => {
    const nextLt = source.indexOf("<", pos)
    const textEnd = nextLt < 0 ? len : nextLt
    let start = pos
    while (start < textEnd) {
      const amp = source.indexOf("&", start)
      const rawEnd = amp >= 0 && amp < textEnd ? amp : textEnd
      if (rawEnd > start) {
        const slice = source.slice(start, rawEnd)
        if (slice.includes("]]>")) fail("']]>' is not allowed in text")
        appendText(top.children, normalizeLineEndings(slice), false)
      }
      if (rawEnd === textEnd) break
      pos = rawEnd
      const ref = readReference()
      appendText(top.children, ref.text, ref.escaped)
      start = pos
    }
    pos = textEnd
  }

  while (pos < len) {
    if (source.charCodeAt(pos) !== 60) {
      readText()
      continue
    }
    const next = source.charCodeAt(pos + 1)
    if (next === 47) {
      readCloseTag()
    } else if (next === 33) {
      if (source.startsWith("<!--", pos)) {
        pos += 4
        const end = source.indexOf("-->", pos)
        if (end < 0) fail("unclosed comment")
        const dbl = source.indexOf("--", pos)
        if (dbl !== -1 && dbl < end) fail("'--' is not allowed inside a comment")
        pos = end + 3
      } else if (source.startsWith("<![CDATA[", pos)) {
        pos += 9
        const end = source.indexOf("]]>", pos)
        if (end < 0) fail("unclosed CDATA section")
        appendText(top.children, normalizeLineEndings(source.slice(pos, end)), true)
        pos = end + 3
      } else {
        fail("unsupported declaration")
      }
    } else if (next === 63) {
      fail("processing instructions are not allowed")
    } else {
      readOpenTag()
    }
  }

  if (stack.length > 1) fail(`unclosed <${top.name}>`)
  return root.children
}

function normalizeLineEndings(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text
}

function appendText(children: ParserChild[], text: string, escaped: boolean): void {
  if (text === "") return
  let last = children.at(-1)
  if (!last || last.kind !== "text") {
    last = { kind: "text", chunks: [] }
    children.push(last)
  }
  const chunks = last.chunks
  const prev = chunks.at(-1)
  if (prev && prev.escaped === escaped) {
    chunks[chunks.length - 1] = { text: prev.text + text, escaped }
  } else {
    chunks.push({ text, escaped })
  }
}

function isXmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  )
}
