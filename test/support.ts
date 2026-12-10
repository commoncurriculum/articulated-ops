import { DOMParser as XmlDomParser } from "@xmldom/xmldom"
import { IdList } from "articulated"
import { type Node as PMNode, Schema } from "prosemirror-model"
import * as z from "zod"

import { edit, type Op, Refusal } from "../src"
import { toXml, XmlReader, type XmlParser } from "../src/xml"

/**
 * Sections that must open with a title, like a card, notes that hold only paragraphs, pairs that
 * hold exactly two, and footnotes: inline nodes with text inside.
 */
export const schema = new Schema({
  nodes: {
    doc: { content: "section+" },
    section: {
      content: "title block*",
      attrs: { id: { default: null }, color: { default: null }, owner: { default: null } },
    },
    title: { content: "text*", attrs: { level: { default: 1 } } },
    paragraph: { content: "inline*", group: "block", attrs: { tags: { default: [] } } },
    heading: { content: "inline*", group: "block", attrs: { level: { default: 2 } } },
    note: { content: "paragraph+", group: "block" },
    pair: { content: "paragraph paragraph", group: "block" },
    code: { content: "text*", marks: "", group: "block" },
    divider: { group: "block" },
    stamp: { group: "block", attrs: { serial: {} } },
    text: { group: "inline" },
    mention: {
      group: "inline",
      inline: true,
      attrs: { id: { default: null }, name: { default: "" } },
    },
    footnote: { group: "inline", inline: true, content: "text*" },
  },
  marks: {
    bold: {},
    verbatim: { excludes: "_" },
    highlight: { attrs: { color: { default: "yellow" } } },
    comment: { attrs: { id: {} } },
    link: {
      attrs: { href: { validate: "string" }, title: { default: null, validate: "string|null" } },
      inclusive: false,
    },
  },
})

export const OwnerSchema = z.object({
  owner: z.object({ id: z.string(), since: z.number().optional() }).nullable().default(null),
})

export const parser = new XmlDomParser({
  onError: (level: string, message: string) => {
    if (level !== "warning") throw new Error(message)
  },
}) satisfies XmlParser

export const reader = new XmlReader({
  schema,
  parser,
  attrSchemas: { section: OwnerSchema },
  newBlockAttrs: (type) =>
    type.name === "section" ? { id: "new" } : type.name === "stamp" ? { serial: "fresh" } : {},
})

export const text = (value: string, marks: string[] = []) =>
  schema.text(
    value,
    marks.map((name) => schema.marks[name].create()),
  )
export const paragraph = (...content: PMNode[]) => schema.nodes.paragraph.create(null, content)
export const title = (value: string) =>
  schema.nodes.title.create(null, value ? schema.text(value) : null)
export const section = (name: string, ...blocks: PMNode[]) =>
  schema.nodes.section.create({ id: name }, [title(name), ...blocks])

/** A doc whose positions have ids `base:0`, `base:1`, … */
export function docWithIds(...sections: PMNode[]): { doc: PMNode; idList: IdList } {
  const doc = schema.nodes.doc.create(null, sections)
  const idList = IdList.new().insertAfter(null, { bunchId: "base", counter: 0 }, doc.content.size)
  return { doc, idList }
}

/** The ids `toXml` shows for each element named `tag`, in order. */
export function idsOf(doc: PMNode, idList: IdList, tag: string): string[] {
  return [...toXml(doc, idList).matchAll(new RegExp(`<${tag} id="([^"]+)"`, "g"))].map((m) => m[1])
}

/** The message of the Refusal `run` throws. */
export function refused(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof Refusal) return error.message
    throw error
  }
  throw new Error("expected a refusal")
}

export function refusal(doc: PMNode, idList: IdList, op: Op): string {
  return refused(() => edit(doc, idList, op))
}
