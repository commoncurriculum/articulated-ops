import { type as ark } from "arktype"
import type { IdList } from "articulated"
import type { Node as PMNode, Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"

import { edit, replaceText, setBlocks } from "../edit"
import { isBlockType } from "../kind"
import { EditTransform } from "../steps"
import { type AttrContracts, readAttributes, readCompleteAttrs } from "./attributes"
import type { Xml } from "./read"

// @ark-runtime
const PositiveInt = ark("number.integer >= 1")
// @ark-runtime
const OptPositiveInt = PositiveInt.or("undefined")
// @ark-runtime
const AttrEntries = ark({ name: "string", value: "string" }).onUndeclaredKey("reject").array()
// @ark-runtime
const OptionalAttrs = AttrEntries.or("undefined")
// @ark-runtime
const NonEmptyIds = ark("string[] >= 1")

export function xmlEditSchema(schema: Schema) {
  const blockTypeNames = Object.values(schema.nodes)
    .filter(isBlockType)
    .map((node) => node.name)
  const markNames = Object.keys(schema.marks)

  // @ark-runtime
  const BlockType = ark.enumerated(...blockTypeNames).pipe((name) => schema.nodes[name]!)
  // @ark-runtime
  const MarkName = ark.enumerated(...markNames)
  // @ark-runtime
  const MarkTypeFromName = MarkName.pipe((name) => schema.marks[name]!)

  // @ark-runtime
  return ark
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
    .onUndeclaredKey("reject")
}

export type XmlEdit = ReturnType<typeof xmlEditSchema>["inferIn"]
type ParsedXmlEdit = ReturnType<typeof xmlEditSchema>["infer"]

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
      const replaceInput: { readonly in: string } = input
      const { find, content, nth } = input
      return replaceText(
        new EditTransform(doc),
        idList,
        { in: replaceInput.in, find: find === undefined ? undefined : xml.find(find), nth },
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
      const markInput: { readonly in: string } = input
      const { find, action, mark, attrs = [], nth } = input
      const found = { op, in: markInput.in, find: xml.find(find), nth } as const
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
