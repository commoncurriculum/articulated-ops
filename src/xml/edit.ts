import { type as ark } from "arktype"
import type { IdList } from "articulated"
import type { MarkType, Node as PMNode, NodeType, Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"

import { own } from "../attrs"
import { edit, replaceText, setBlocks } from "../edit"
import { isBlockType } from "../kind"
import { Refusal } from "../refusal"
import { EditTransform } from "../steps"
import { type AttrContracts, readAttributes, readCompleteAttrs } from "./attributes"
import type { Xml } from "./read"

const PositiveInt = ark("number.integer >= 1")
const OptPositiveInt = PositiveInt.or("undefined")
const AttrEntries = ark({ name: "string", value: "string" }).onUndeclaredKey("reject").array()
const OptionalAttrs = AttrEntries.or("undefined")
const NonEmptyIds = ark("string[] >= 1")

const XmlEditSchema = ark
  .or(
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
      mark: "string",
      "attrs?": OptionalAttrs,
      "nth?": OptPositiveInt,
    }).onUndeclaredKey("reject"),
    ark({
      op: "'mark'",
      in: "string",
      find: "string",
      action: "'remove'",
      mark: "string",
      "attrs?": "undefined",
      "nth?": OptPositiveInt,
    }).onUndeclaredKey("reject"),
    {
      op: "'set'",
      ids: NonEmptyIds,
      type: "string",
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
  .onUndeclaredKey("reject")

export type XmlEdit = typeof XmlEditSchema.infer

type AttrEntry = { readonly name: string; readonly value: string }

type ParsedXmlEdit =
  | {
      readonly op: "replace"
      readonly in: string
      readonly find?: string | undefined
      readonly content: string
      readonly nth?: number | undefined
    }
  | {
      readonly op: "mark"
      readonly in: string
      readonly find: string
      readonly action: "add"
      readonly mark: string
      readonly attrs?: readonly AttrEntry[] | undefined
      readonly nth?: number | undefined
    }
  | {
      readonly op: "mark"
      readonly in: string
      readonly find: string
      readonly action: "remove"
      readonly mark: MarkType
      readonly attrs?: undefined
      readonly nth?: number | undefined
    }
  | {
      readonly op: "set"
      readonly ids: readonly string[]
      readonly type?: NodeType | undefined
      readonly attrs?: readonly AttrEntry[] | undefined
    }
  | {
      readonly op: "insert"
      readonly at: "before" | "after" | "start" | "end"
      readonly id: string
      readonly content: string
    }
  | { readonly op: "delete"; readonly ids: readonly string[] }
  | { readonly op: "split"; readonly before: string; readonly into: string }
  | {
      readonly op: "join"
      readonly first: string
      readonly second: string
      readonly separator?: string | undefined
    }
  | { readonly op: "rewrite"; readonly content: string }

export function parseXmlEdit(schema: Schema, input: unknown): ParsedXmlEdit {
  const parsed = XmlEditSchema(input)
  if (parsed instanceof ark.errors) throw new Refusal(parsed.summary)

  if (parsed.op === "set" && parsed.type !== undefined) {
    const nodeType = own(schema.nodes, parsed.type)
    if (!nodeType || !isBlockType(nodeType)) {
      const allowed = Object.values(schema.nodes)
        .filter(isBlockType)
        .map((node) => `"${node.name}"`)
      throw new Refusal(
        allowed.length > 0
          ? `type must be ${allowed.join(" or ")} (was "${parsed.type}")`
          : `type must be a block type (was "${parsed.type}")`,
      )
    }
    return { ...parsed, type: nodeType }
  }

  if (parsed.op === "mark") {
    const markType = own(schema.marks, parsed.mark)
    if (!markType) {
      const allowed = Object.keys(schema.marks).map((name) => `"${name}"`)
      throw new Refusal(
        allowed.length > 0
          ? `mark must be ${allowed.join(" or ")} (was "${parsed.mark}")`
          : `mark must be a mark type (was "${parsed.mark}")`,
      )
    }
    if (parsed.action === "remove") {
      return { ...parsed, mark: markType }
    }
    return parsed
  }

  return parsed
}

export function applyXmlEdit(
  xml: Xml,
  contracts: AttrContracts,
  doc: PMNode,
  idList: IdList,
  input: ParsedXmlEdit,
): Transform {
  const { op } = input
  switch (op) {
    case "replace": {
      const { in: within, find, content, nth } = input
      return replaceText(
        new EditTransform(doc),
        idList,
        { in: within, find: find === undefined ? undefined : xml.find(find), nth },
        (node) => xml.inline(content, node, { trim: find === undefined }),
      )
    }
    case "set": {
      const { ids, type, attrs = [] } = input
      return setBlocks(
        new EditTransform(doc),
        idList,
        ids.map((id) => ({ id, type, attrs })),
        (entries, target, base, retype) =>
          retype
            ? readCompleteAttrs(entries, target, contracts, base)
            : readAttributes(entries, target, contracts, base),
      )
    }
    case "mark": {
      const { in: within, find, action, mark, attrs = [], nth } = input
      const found = { op, in: within, find: xml.find(find), nth } as const
      return edit(
        doc,
        idList,
        action === "remove"
          ? { ...found, action, type: mark }
          : { ...found, action, mark: xml.mark(mark, attrs) },
      )
    }
    case "insert": {
      const { at, id, content } = input
      return edit(doc, idList, { op, at, id, content: xml.blocks(content) })
    }
    case "split": {
      const { before, into } = input
      return edit(doc, idList, { op, before, into: xml.splitInto(into) })
    }
    case "rewrite":
      return edit(doc, idList, { op, nodes: xml.rewrite(input.content, doc, idList) })
    case "delete":
    case "join":
      return edit(doc, idList, input)
  }
}
