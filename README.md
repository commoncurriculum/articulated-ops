# articulated-ops

Edit a [ProseMirror](https://prosemirror.net) document by block id, where ids come from an
[articulated](https://github.com/mweidner037/articulated) `IdList`. An op names blocks by the id
of the position where they open, so an id read earlier still means the same block after other
edits. Each op becomes the ProseMirror steps that make it, or throws a `Refusal` whose message
says how to fix it. Refusals are written for an LLM that reads the document as XML (below), so
they name blocks by id and nodes as `<tags>`.

```ts
import { edit, Refusal } from "articulated-ops"

try {
  edit(doc, idList, { op: "delete", ids: ["d8f2a1b0c3.0:41"] }).steps
} catch (error) {
  if (error instanceof Refusal) return error.message
  throw error
}
```

The package ships TypeScript source, so the app's bundler compiles it. ProseMirror and
articulated are peer dependencies: the app's own copies are used, so nodes and steps stay one
type. `XmlReader` can check attrs with zod objects, or anything with a `shape` of `safeParse`
fields, without depending on zod.

Ops: `replace`, `mark`, `set`, `insert`, `delete`, `split`, `join`, `rewrite`. Their shapes are
the `Op` type in `src/edit.ts`. Retyping a block with `set` replaces its opening, so the block
gets a new id.

## XML

`articulated-ops/xml` writes a document as XML, which costs an LLM far fewer tokens than
ProseMirror JSON, and reads the nodes an op takes back from XML. The XML is the JSON one for one:
each element is a node named by its type, each block carries its id, attrs left at their default
are left out, and an attr that isn't text, or is text that would read as JSON, is written as its
JSON (`owner='{"id":"o1"}'`, `code='"42"'`), so each attr reads back as itself. Reading back,
an attr takes the first of its JSON and its text that its zod schema or ProseMirror `validate`
accepts, else the one with its current value's type, or for a new node or mark its default's, so
give such an attr a `validate` if its values aren't always its default's type. Text
in a block that isn't `whitespace: "pre"` may be pretty-printed: line breaks at its ends are
dropped when read, unless the block already has them there.

```ts
import { toXml, XmlReader } from "articulated-ops/xml"

const reader = new XmlReader({ schema, parser: new DOMParser() })
toXml(doc, idList)
edit(doc, idList, {
  op: "insert",
  at: "after",
  id,
  content: reader.blocks("<paragraph>New</paragraph>"),
})
```

## Development

`pnpm test` runs the tests against real ProseMirror and articulated. `pnpm lint` type checks,
lints and checks formatting.
