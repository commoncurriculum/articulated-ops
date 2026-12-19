import { type as ark } from "arktype"
import type { IdList } from "articulated"
import type { MarkType, NodeType, Node as PMNode, Schema } from "prosemirror-model"
import type { Transform } from "prosemirror-transform"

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

export type XmlEdit = typeof XmlEditSchema.inferIn

type StaticXmlEdit = typeof XmlEditSchema.infer
type MarkRemoveEdit = Extract<StaticXmlEdit, { op: "mark"; action: "remove" }>
type SetWithTypeEdit = Extract<StaticXmlEdit, { op: "set"; type: string }>

export type ParsedXmlEdit =
  | Exclude<StaticXmlEdit, MarkRemoveEdit | SetWithTypeEdit>
  | (Omit<MarkRemoveEdit, "mark"> & { mark: MarkType })
  | (Omit<SetWithTypeEdit, "type"> & { type: NodeType })

function formatChoices(names: readonly string[]): string {
  return names.length ? names.map((name) => `"${name}"`).join(" or ") : "never"
}

export function xmlEditParser(schema: Schema): (input: unknown) => ParsedXmlEdit {
  const blockTypes = new Map(
    Object.values(schema.nodes)
      .filter(isBlockType)
      .map((node) => [node.name, node] as const),
  )
  const markTypes = new Map(Object.entries(schema.marks))
  const blockChoices = formatChoices([...blockTypes.keys()])
  const markChoices = formatChoices([...markTypes.keys()])

  return (input: unknown): ParsedXmlEdit => {
    const parsed = XmlEditSchema(input)
    if (parsed instanceof ark.errors) throw new Refusal(parsed.summary)

    if (parsed.op === "set" && parsed.type !== undefined) {
      const nodeType = blockTypes.get(parsed.type)
      if (!nodeType) {
        throw new Refusal(`type must be ${blockChoices} (was "${parsed.type}")`)
      }
      return { ...parsed, type: nodeType }
    }

    if (parsed.op === "mark") {
      const markType = markTypes.get(parsed.mark)
      if (!markType) {
        throw new Refusal(`mark must be ${markChoices} (was "${parsed.mark}")`)
      }
      return parsed.action === "remove" ? { ...parsed, mark: markType } : parsed
    }

    return parsed
  }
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
