import { type as ark } from "arktype"
import type { IdList } from "articulated"
import type { Node as PMNode, Schema } from "prosemirror-model"

import type { Op } from "../edit"
import { locateBlock } from "../ids"
import { trimXmlWhitespace } from "./escape"
import type { Xml } from "./read"

const PositiveInt = ark("number.integer >= 1")
const OptPositiveInt = PositiveInt.or("undefined")
const AttrEntries = ark({ name: "string", value: "string" }).array()
const OptionalAttrs = AttrEntries.or("undefined")
const NonEmptyIds = ark("string[] >= 1")

export function xmlEditSchema(schema: Schema) {
  const blockTypeNames = Object.values(schema.nodes)
    .filter((node) => !node.isInline && node !== schema.topNodeType)
    .map((node) => node.name)
  const markNames = Object.keys(schema.marks)

  const BlockType = ark.enumerated(...blockTypeNames).pipe((name) => schema.nodes[name]!)
  const MarkName = ark.enumerated(...markNames)
  const MarkTypeFromName = MarkName.pipe((name) => schema.marks[name]!)

  return ark.or(
    {
      op: "'replace'",
      in: "string",
      find: "string",
      content: "string",
      "nth?": OptPositiveInt,
    },
    {
      op: "'replace'",
      in: "string",
      "find?": "undefined",
      content: "string",
      "nth?": "undefined",
    },
    ark({
      op: "'mark'",
      in: "string",
      find: "string",
      action: "'add'",
      mark: MarkName,
      "attrs?": OptionalAttrs,
      "nth?": OptPositiveInt,
    }).onUndeclaredKey("reject"),
    ark({
      op: "'mark'",
      in: "string",
      find: "string",
      action: "'remove'",
      mark: MarkTypeFromName,
      "attrs?": "undefined",
      "nth?": OptPositiveInt,
    }).onUndeclaredKey("reject"),
    {
      op: "'set'",
      ids: NonEmptyIds,
      type: BlockType,
      "attrs?": OptionalAttrs,
    },
    {
      op: "'set'",
      ids: NonEmptyIds,
      "type?": "undefined",
      attrs: AttrEntries.atLeastLength(1),
    },
    {
      op: "'insert'",
      at: "'before' | 'after' | 'start' | 'end'",
      id: "string",
      content: "string",
    },
    { op: "'delete'", ids: NonEmptyIds },
    ark({ op: "'split'", before: "string", into: "string" }).onUndeclaredKey("reject"),
    { op: "'join'", first: "string", second: "string", "separator?": "string | undefined" },
    { op: "'rewrite'", content: "string" },
  )
}

export type XmlEdit = ReturnType<typeof xmlEditSchema>["inferIn"]
type ParsedXmlEdit = ReturnType<typeof xmlEditSchema>["infer"]

export function toOp(xml: Xml, doc: PMNode, idList: IdList, input: ParsedXmlEdit): Op {
  const { op } = input
  switch (op) {
    case "replace": {
      const { in: within, find, content, nth } = input
      const { node } = locateBlock(doc, idList, within)
      if (find === undefined) {
        return {
          op,
          in: within,
          content: xml.inline(
            node.type.whitespace === "pre" ? content : trimXmlWhitespace(content),
            node,
          ),
        }
      }
      const inline = xml.inline(content, node)
      return { op, in: within, find: xml.find(find), nth, content: inline }
    }
    case "mark": {
      const { in: within, find, action, mark, attrs = [], nth } = input
      const found = { op, in: within, find: xml.find(find), nth } as const
      return action === "remove"
        ? { ...found, action, type: mark }
        : { ...found, action, mark: xml.mark(mark, attrs) }
    }
    case "set": {
      const { ids, type, attrs = [] } = input
      return {
        op,
        blocks: ids.map((id) => {
          const { node } = locateBlock(doc, idList, id)
          const target = type ?? node.type
          const base = target === node.type ? node.attrs : undefined
          return { id, type, attrs: xml.attributes(attrs, target, base) }
        }),
      }
    }
    case "insert": {
      const { at, id, content } = input
      return { op, at, id, content: xml.blocks(content) }
    }
    case "split": {
      const { before, into } = input
      return { op, before, into: xml.splitInto(into) }
    }
    case "rewrite":
      return { op, nodes: xml.rewrite(input.content, doc, idList) }
    case "delete":
    case "join":
      return input
  }
}
