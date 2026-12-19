import { type as ark } from "arktype"
import { IdList } from "articulated"
import { type Node as PMNode, Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"

import { edit, type Op, Refusal } from "../src"
import { Xml } from "../src/xml"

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

export const attrSchemas = {
  section: {
    schema: ark({
      color: "string | null = null",
      owner: ark({ id: "string", "since?": "number" }).or("null").default(null),
    }),
    json: ["owner"],
  },
  title: { schema: ark({ level: "number.integer" }), json: ["level"] },
  paragraph: { schema: ark({ tags: "string[]" }), json: ["tags"] },
  heading: { schema: ark({ level: "number.integer" }), json: ["level"] },
  stamp: ark({ serial: "string" }),
  mention: ark({ id: "string | null", name: "string" }),
  highlight: ark({ color: "string" }),
  comment: ark({ id: "string" }),
  link: ark({ href: "string", title: "string | null = null" }),
}

export const xml = new Xml({
  schema,
  attrSchemas,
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

export function lessonDoc() {
  const { doc, idList } = docWithIds(
    section(
      "Warm-up",
      paragraph(text("Draw a pizza cut into 4 "), text("slices", ["bold"]), text(".")),
      paragraph(text("Share with a partner.")),
    ),
    section("Practice", paragraph(text("Page 3."))),
  )
  const [warmUp = "", practice = ""] = idsOf(doc, idList, "section")
  const [draw = "", share = "", page = ""] = idsOf(doc, idList, "paragraph")
  const [warmUpTitle = ""] = idsOf(doc, idList, "title")
  return { doc, idList, warmUp, practice, draw, share, page, warmUpTitle }
}

/** The ids `xml.write` shows for each element named `tag`, in order. */
export function idsOf(doc: PMNode, idList: IdList, tag: string, reader = xml): string[] {
  return [...reader.write(doc, idList).matchAll(new RegExp(`<${tag} id="([^"]+)"`, "g"))].map(
    (m) => m[1],
  )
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

/** Advances `idList` through every ProseMirror step in `tr` so surviving positions keep their ids. */
export function applyTransform(idList: IdList, tr: Transform, bunchId = "edit"): IdList {
  let ids = idList
  let counter = (ids.maxCounter(bunchId) ?? -1) + 1
  for (const map of tr.mapping.maps) {
    map.forEach((oldStart, oldEnd, newStart, newEnd) => {
      const deleted = oldEnd - oldStart
      const inserted = newEnd - newStart
      if (deleted > 0) ids = ids.deleteRange(newStart, newStart + deleted)
      if (inserted > 0) {
        const after = newStart === 0 ? null : ids.at(newStart - 1)
        ids = ids.insertAfter(after, { bunchId, counter }, inserted)
        counter += inserted
      }
    })
  }
  return ids
}

export function apply(
  state: { doc: PMNode; idList: IdList },
  op: Op,
  bunchId = "edit",
): { doc: PMNode; idList: IdList; tr: Transform } {
  const tr = edit(state.doc, state.idList, op)
  const idList = applyTransform(state.idList, tr, bunchId)
  if (idList.length !== tr.doc.content.size) {
    throw new Error(`IdList length ${idList.length} != doc size ${tr.doc.content.size}`)
  }
  return { doc: tr.doc, idList, tr }
}
