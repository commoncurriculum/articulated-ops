import { describe, expect, it } from "vitest"

import { Refusal } from "../src"
import { parseXml } from "../src/xml/parser"
import { refused } from "./support"

describe("parseXml", () => {
  it("parses fragments with nested elements, self-closing tags, empty elements, and tag whitespace", () => {
    expect(parseXml("")).toEqual([])
    expect(parseXml("<a  x = '1' y\t=\n\"2\" /><b ></b >")).toEqual([
      {
        kind: "element",
        name: "a",
        attributes: [
          { name: "x", value: "1" },
          { name: "y", value: "2" },
        ],
        children: [],
      },
      { kind: "element", name: "b", attributes: [], children: [] },
    ])
    expect(parseXml("<p>a<bold>b</bold>c</p>")).toEqual([
      {
        kind: "element",
        name: "p",
        attributes: [],
        children: [
          { kind: "text", chunks: [{ text: "a", escaped: false }] },
          {
            kind: "element",
            name: "bold",
            attributes: [],
            children: [{ kind: "text", chunks: [{ text: "b", escaped: false }] }],
          },
          { kind: "text", chunks: [{ text: "c", escaped: false }] },
        ],
      },
    ])
  })

  it("decodes empty attrs, named entities, and numeric char refs including surrogate pairs", () => {
    expect(
      parseXml(`<el a="" b='' c="&amp;&lt;&gt;&quot;&apos;" d="&#65;&#x42;&#x1F600;"/>`),
    ).toEqual([
      {
        kind: "element",
        name: "el",
        attributes: [
          { name: "a", value: "" },
          { name: "b", value: "" },
          { name: "c", value: "&<>\"'" },
          { name: "d", value: "AB😀" },
        ],
        children: [],
      },
    ])
  })

  it("normalizes raw attribute whitespace to space while keeping &#9;, &#10;, and &#13; verbatim", () => {
    expect(parseXml('<el raw="a\tb\nc\rd\r\ne" ref="a&#9;b&#10;c&#13;d"/>')).toEqual([
      {
        kind: "element",
        name: "el",
        attributes: [
          { name: "raw", value: "a b c d e" },
          { name: "ref", value: "a\tb\nc\rd" },
        ],
        children: [],
      },
    ])
  })

  it("normalizes raw CRLF and CR to LF in text and CDATA while keeping &#13; as CR", () => {
    expect(parseXml("<p>a\r\nb\rc&#13;d<![CDATA[e\r\nf\rg]]></p>")).toEqual([
      {
        kind: "element",
        name: "p",
        attributes: [],
        children: [
          {
            kind: "text",
            chunks: [
              { text: "a\nb\nc", escaped: false },
              { text: "\r", escaped: true },
              { text: "d", escaped: false },
              { text: "e\nf\ng", escaped: true },
            ],
          },
        ],
      },
    ])
  })

  it("tracks escaped vs raw chunks, merges adjacent runs, and prevents comments from splitting text", () => {
    expect(parseXml("a &amp;<!-- comment --> b&#10;c&#32;<![CDATA[d]]>e")).toEqual([
      {
        kind: "text",
        chunks: [
          { text: "a & b", escaped: false },
          { text: "\n", escaped: true },
          { text: "c", escaped: false },
          { text: " d", escaped: true },
          { text: "e", escaped: false },
        ],
      },
    ])
  })

  it("handles empty comments, comments between elements, raw brackets, and CDATA containing ]] without >", () => {
    expect(parseXml("<!----><!-- before --><a/><!-- between --><b/><!-- after -->")).toEqual([
      { kind: "element", name: "a", attributes: [], children: [] },
      { kind: "element", name: "b", attributes: [], children: [] },
    ])
    expect(parseXml("<p>] ]] ]]&gt;<![CDATA[x]y]]z&<]]></p>")).toEqual([
      {
        kind: "element",
        name: "p",
        attributes: [],
        children: [
          {
            kind: "text",
            chunks: [
              { text: "] ]] ]]>", escaped: false },
              { text: "x]y]]z&<", escaped: true },
            ],
          },
        ],
      },
    ])
  })

  it("strictly rejects malformed XML constructs with Refusal", () => {
    const malformed = [
      "<p>",
      "<p",
      '<p id="x"',
      "<p></q>",
      "</p>",
      "</p >",
      '<p a="1" a="2"/>',
      "<p a=1/>",
      '<p a="1"b="2"/>',
      "<p a/>",
      '<p a="x<y"/>',
      '<p a="x>',
      "a & b",
      '<p a="x & y"/>',
      "&foo;",
      "&#;",
      "&#x;",
      "&#0;",
      "&#11;",
      "&#xD800;",
      "&#x110000;",
      "&#99999999;",
      "a]]>b",
      "<!-- a -- b -->",
      "<!--->",
      "<!-- a --->",
      "<!-- unclosed",
      "<![CDATA[unclosed",
      "<!DOCTYPE doc><p/>",
      '<?xml version="1.0"?><p/>',
      "<123/>",
      '<p 1a="x"/>',
    ]
    for (const source of malformed) {
      let caught: unknown
      try {
        parseXml(source)
      } catch (error) {
        caught = error
      }
      expect(caught, source).toBeInstanceOf(Refusal)
      expect((caught as Refusal).message, source).toContain("content is not valid XML:")
    }
    for (const bare of [
      "a & b",
      '<link href="a&b" title="c;d"/>',
      "a & b <bold>c;d</bold>",
      "a&b<bold>c;d</bold>",
    ]) {
      expect(
        refused(() => parseXml(bare)),
        bare,
      ).toBe("content is not valid XML: unterminated entity reference")
    }
  })

  it("parses long runs of spaces and newlines in linear time", () => {
    const start = performance.now()
    parseXml(`<p>a${" ".repeat(80000)}b</p>`)
    parseXml(`<p>a${" \n".repeat(40000)}b</p>`)
    parseXml(`<p>${" \n".repeat(40000)}b</p>`)
    expect(performance.now() - start).toBeLessThan(200)
  })
})
