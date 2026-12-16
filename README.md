# articulated-ops

Edit a [ProseMirror](https://prosemirror.net) document by block id, where ids come from an
[articulated](https://github.com/mweidner037/articulated) `IdList` aligned with `doc`
(`idList.length === doc.content.size`, one `ElementId` per ProseMirror position). An op names
blocks by the id of the position where they open, so an id read earlier still means the same block
after other edits. Each op becomes the ProseMirror steps that make it (zero steps when the target
already matches), or throws a `Refusal` whose message says how to fix it. Refusals are written for an
LLM that reads the document as XML (below), so they name blocks by id and nodes as `<tags>`.

```ts
import { edit, Refusal } from "articulated-ops"

try {
  edit(doc, idList, { op: "delete", ids: ["d8f2a1b0c3.0:41"] }).steps
} catch (error) {
  if (error instanceof Refusal) return error.message
  throw error
}
```

ProseMirror, articulated and arktype are peer dependencies so nodes, steps and validation errors stay one runtime type.

Ops: `replace`, `mark`, `set`, `insert`, `delete`, `split`, `join`, `rewrite`. Their shapes are
the `Op` type in `src/edit.ts`. Retyping a block with `set` replaces its opening, so the block
gets a new id. `join` merges two adjacent text blocks (with optional `separator`) or two adjacent
containers. `rewrite` diffs inline words and marks in place, and keeps unchanged children written as
`<keep id="..."/>`.

## XML

`articulated-ops/xml` provides `Xml` to serialize a document or block as XML and accept an XML
edit as an `XmlEdit` request. Its strict XML 1.0 fragment parser can also read blocks, inline
content, rewrites, `split` targets (`splitInto`), marks, and finds separately.

Each element is named by its node type, each block carries its `ElementId` as `id` (so a block
schema's own `id` attr is omitted from XML and given for new blocks via `newBlockAttrs`), and
attrs left at their default are omitted.

Every node and mark with visible attributes requires an entry in `attrSchemas` implementing
Standard Schema with JSON Schema support (`StandardSchemaV1 & StandardJSONSchemaV1`, such as a
`z.object(...)` in Zod v4 or `type(...)` in ArkType). `new Xml(...)` compiles each schema via
ArkType's `fromJsonSchema` upfront and derives each attribute's XML wire format (`"text"` verbatim
or `"json"` via JSON parsing). Standalone `toXml` and `blockToXml` are also exported.

Whitespace inside `whitespace: "pre"` blocks and single-line text (`<paragraph>  </paragraph>`) is
kept verbatim. In non-`pre` blocks, raw pretty-print newlines at the block's edges (and spaces
around them) are dropped when read, while real edge newlines are written as `&#10;` so round-trips
stay lossless.

```ts
import { Xml } from "articulated-ops/xml"

const xml = new Xml({ schema, attrSchemas, newBlockAttrs })
xml.write(doc, idList)
xml.edit(doc, idList, {
  op: "insert",
  at: "after",
  id,
  content: "<paragraph>New</paragraph>",
})
```

`xml.edit` validates input against the configured schema and returns a ProseMirror transform or
throws a `Refusal`, just like `edit`.

Edit requests reject unknown fields, including extra keys in attribute entries.
Set `NodeSpec.managedBlockAttrs` to the names of host-owned block attributes.
XML omits these fields, rejects attempts to supply them, and preserves them on
rewrite. Supply required values for new blocks through `newBlockAttrs`.

Use `requireAnchor: true` with `applyUpdatesAtomic` to reject insertions
whose anchor was deleted. With `captureTargets: true`, updates generated from
replace and mark edits carry the original matched range and its content on
the first step. Atomic replay checks these before applying the diff. Edits
outside the match can still replay. Keep each batch intact and bind it to
its originating document.

For batches received from storage or another process, use `hasUpdateTargets`
after parsing and supply `allowInitialAttribute(node, name)` to check the
host's initial managed values. Without a policy the host trusts initial values.
Retypes preserve existing managed attributes. Captured replacements compare
the removed slice, including marks, and attribute changes compare only the
field being written. A before insertion uses the following block as its anchor.

## Development

`pnpm test` runs the tests against real ProseMirror and articulated. `pnpm lint` type checks,
lints and checks formatting.
