import { type as ark } from "arktype"

export const ElementIdSchema = ark({
  bunchId: "string",
  counter: "number.integer >= 0",
})

const TargetIdsSchema = ElementIdSchema.merge({ count: "number.integer > 0" }).array()
export type TargetIds = typeof TargetIdsSchema.infer

const NodeJSONSchema = ark({ "[string]": "unknown" })

/** Slice.toJSON(); an empty slice is left out. */
const SliceJSONSchema = ark({
  content: NodeJSONSchema.array(),
  "openStart?": "number.integer >= 0 | undefined",
  "openEnd?": "number.integer >= 0 | undefined",
})

/**
 * headInclId is the head of the deleted range, inclusive, so that deletions are closed
 * intervals, which don't expand to include concurrently-inserted content at either end
 * of the interval (however, they do include concurrently-inserted content in the middle).
 */
export const ReplaceRangeSchema = ark.or(
  {
    type: "'insert'",
    /** null for the start (resp. end) of the list. */
    anchorId: ElementIdSchema.or("null"),
    newId: ElementIdSchema,
  },
  {
    type: "'delete'",
    anchorId: ElementIdSchema,
    headInclId: ElementIdSchema,
    "targetIds?": TargetIdsSchema,
    "expected?": SliceJSONSchema,
  },
  {
    type: "'replace'",
    anchorId: ElementIdSchema,
    headInclId: ElementIdSchema,
    "targetIds?": TargetIdsSchema,
    "expected?": SliceJSONSchema,
    newId: ElementIdSchema,
  },
)

export type ReplaceRange = typeof ReplaceRangeSchema.infer

const ReplaceAroundRangeSchema = ReplaceRangeSchema.or({
  type: "'empty'",
  anchorId: ElementIdSchema.or("null"),
})

export type ReplaceAroundRange = typeof ReplaceAroundRangeSchema.infer

/** Mark.toJSON(). */
const MarkJSONSchema = ark({
  type: "string",
  "attrs?": NodeJSONSchema.or("undefined"),
})

const MarkActionSchema = ark("'add' | 'remove'")

const MatchSchema = ark({ ids: TargetIdsSchema.atLeastLength(1), slice: SliceJSONSchema })

export const UpdateSchema = ark
  .or(
    /** ReplaceStep. range is forwards unless anchored before a block. */
    {
      type: "'replace'",
      range: ReplaceRangeSchema,
      "intent?": "'before' | 'retype'",
      "slice?": SliceJSONSchema.or("undefined"),
      "structure?": "boolean | undefined",
    },
    /**
     * ReplaceAroundStep, modeled as a combination of two replacements:
     *
     * Left: [from, gapFrom) -> slice.slice(0, insert), forwards mode
     * Right: [gapTo, to) -> slice.slice(insert), backwards mode
     *
     * Either replacement may be a delete-and-insert, delete, or insert.
     * The modes are chosen so that in the face of concurrent ReplaceAroundSteps
     * at the same positions, the final order applies them inside-out.
     */
    {
      type: "'replaceAround'",
      "intent?": "'retype'",
      leftRange: ReplaceAroundRangeSchema,
      rightRange: ReplaceAroundRangeSchema,
      "slice?": SliceJSONSchema.or("undefined"),
      insert: "number.integer >= 0",
      "structure?": "boolean | undefined",
    },
    /** AddMarkStep or RemoveMarkStep. toId is the exclusive end; null for the end of the doc. */
    {
      type: "'changeMark'",
      fromId: ElementIdSchema,
      toId: ElementIdSchema.or("null"),
      "targetIds?": TargetIdsSchema,
      mark: MarkJSONSchema,
      action: MarkActionSchema,
    },
    /** AddNodeMarkStep or RemoveNodeMarkStep. */
    {
      type: "'changeNodeMark'",
      elementId: ElementIdSchema,
      mark: MarkJSONSchema,
      action: MarkActionSchema,
    },
    /** AttrStep. */
    {
      type: "'nodeAttr'",
      elementId: ElementIdSchema,
      /** Boxed so an expected `undefined` survives JSON as `{}`. */
      "expected?": ark({ "+": "reject", "value?": "unknown" }).narrow((v, ctx) => {
        const proto = Object.getPrototypeOf(v)
        return (
          proto === null || Object.getPrototypeOf(proto) === null || ctx.mustBe("a plain object")
        )
      }),
      attr: "string",
      "value?": "unknown",
    },
    /** DocAttrStep. */
    {
      type: "'docAttr'",
      attr: "string",
      "value?": "unknown",
    },
  )
  .and(ark({ "matches?": MatchSchema.array() }))

export type Update = typeof UpdateSchema.infer
export type SliceJSON = typeof SliceJSONSchema.infer
export type MarkJSON = typeof MarkJSONSchema.infer

function hasReplacementTargets(range: ReplaceAroundRange): boolean {
  return (
    range.type === "empty" ||
    range.type === "insert" ||
    (!!range.targetIds?.length && !!range.expected)
  )
}

export function hasUpdateTargets(update: Update): boolean {
  switch (update.type) {
    case "nodeAttr":
      return update.expected !== undefined
    case "changeMark":
      return !!update.targetIds?.length
    case "replace":
      return hasReplacementTargets(update.range)
    case "replaceAround":
      return hasReplacementTargets(update.leftRange) && hasReplacementTargets(update.rightRange)
    default:
      return true
  }
}
