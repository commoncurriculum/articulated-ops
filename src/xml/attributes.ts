import type { StandardSchemaV1 } from "@standard-schema/spec"
import { lineOf } from "arktype"
import { type Attrs, type MarkType, NodeType, type Schema } from "prosemirror-model"

import {
  type AttrSpecs,
  attrSpecs,
  completeAttrs,
  deepEqual,
  own,
  refuseInvalidAttrs,
} from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

export type AttrSchema =
  | StandardSchemaV1
  | {
      readonly schema: StandardSchemaV1
      /** Visible attribute names encoded as JSON in XML; all others are verbatim strings. */
      readonly json?: readonly string[]
    }

type DecodeMode = "string" | "json"

interface AttrContract {
  readonly fields: ReadonlyMap<string, DecodeMode>
  readonly validate: StandardSchemaV1["~standard"]["validate"]
  readonly vendor: string
}

export type AttrContracts = ReadonlyMap<NodeType | MarkType, AttrContract>

declare module "prosemirror-model" {
  interface NodeSpec {
    /** Block attributes owned by the host, omitted from XML and preserved on rewrite. */
    managedBlockAttrs?: readonly string[]
  }
}

export const ID_ATTRIBUTE = "id"

/** A block's `id` in the XML is its ElementId, so a block attr named `id` is neither shown nor read. */
function visibleSpecs(type: NodeType | MarkType): AttrSpecs {
  const specs = attrSpecs(type)
  if (!(type instanceof NodeType) || type.isInline) return specs
  return Object.fromEntries(
    Object.entries(specs).filter(
      ([name]) => name !== ID_ATTRIBUTE && !type.spec.managedBlockAttrs?.includes(name),
    ),
  )
}

function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(visibleSpecs(type))
      .filter(([, spec]) => Object.hasOwn(spec, "default"))
      .map(([name, spec]) => [name, spec.default]),
  )
}

export function compileAttrContracts(
  schema: Schema,
  attrSchemas: { readonly [type: string]: AttrSchema },
): AttrContracts {
  const contracts = new Map<NodeType | MarkType, AttrContract>()
  const types: (NodeType | MarkType)[] = [
    ...Object.values(schema.nodes).filter((node) => node !== schema.topNodeType),
    ...Object.values(schema.marks),
  ]

  for (const type of types) {
    const names = Object.keys(visibleSpecs(type))
    if (names.length === 0) continue

    const entry = own(attrSchemas, type.name)
    if (entry === undefined) {
      throw new Error(`missing attrSchema for <${type.name}> (${names.join(", ")})`)
    }
    const schemaObj = "schema" in entry ? entry.schema : entry
    const jsonNames = "schema" in entry ? (entry.json ?? []) : []
    const standard = schemaObj?.["~standard"]
    if (typeof standard?.validate !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardSchemaV1`)
    }

    const allSpecs = attrSpecs(type)
    const jsonSet = new Set<string>()
    for (const name of jsonNames) {
      if (!Object.hasOwn(allSpecs, name)) {
        throw new Error(`unknown json attr "${name}" for <${type.name}>`)
      }
      jsonSet.add(name)
    }

    const fields = new Map<string, DecodeMode>(
      names.map((name) => [name, jsonSet.has(name) ? "json" : "string"]),
    )
    contracts.set(type, { fields, validate: standard.validate, vendor: standard.vendor })
  }

  return contracts
}

/** Attrs that differ from their default, encoded as verbatim text or JSON. */
export function attributesXml(attrs: Attrs, type: NodeType | MarkType): string {
  const specs = visibleSpecs(type)
  return Object.keys(attrs)
    .sort()
    .filter((name) => {
      if (!Object.hasOwn(specs, name)) return false
      const value = attrs[name]
      if (value === undefined) return false
      const spec = specs[name]!
      return !(Object.hasOwn(spec, "default") && deepEqual(spec.default, value))
    })
    .map((name) => {
      const value = attrs[name]
      return xmlAttribute(name, typeof value === "string" ? value : JSON.stringify(value))
    })
    .join("")
}

function parseAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
): Record<string, unknown> {
  const input: Record<string, string> = Object.create(null)
  for (const { name, value } of attributes) {
    if (Object.hasOwn(input, name)) {
      throw new Refusal(`duplicate attribute "${name}" on <${type.name}>`)
    }
    input[name] = value
  }

  const fields = contracts.get(type)?.fields
  const visible = fields ? undefined : visibleSpecs(type)
  const parsed: Record<string, unknown> = {}

  for (const [name, value] of Object.entries(input)) {
    const mode: DecodeMode | undefined = fields
      ? fields.get(name)
      : Object.hasOwn(visible!, name)
        ? "string"
        : undefined
    if (!mode) {
      throw new Refusal(`${type.name}: ${name} must be removed`)
    }
    if (mode === "json") {
      try {
        parsed[name] = JSON.parse(value)
      } catch {
        throw new Refusal(`${type.name}: ${name} must be a JSON string`)
      }
    } else {
      parsed[name] = value
    }
  }

  return parsed
}

function issuePathKeys(
  path: readonly (PropertyKey | StandardSchemaV1.PathSegment)[] | undefined,
): PropertyKey[] {
  if (!path) return []
  return path.map((segment) =>
    typeof segment === "object" && segment !== null ? segment.key : segment,
  )
}

function formatIssue(issue: StandardSchemaV1.Issue, vendor: string): string {
  if (vendor === "arktype") return lineOf(issue as Parameters<typeof lineOf>[0])
  const keys = issuePathKeys(issue.path)
  if (keys.length === 0) return issue.message
  const prefix = keys.map(String).join(".")
  if (issue.message.startsWith(prefix)) return issue.message
  return `${prefix}: ${issue.message}`
}

function validateAttrs(
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  contract: AttrContract,
  onlyKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const result = contract.validate(candidate)
  if (result instanceof Promise) {
    throw new Error("Standard Schema definitions must validate synchronously")
  }
  if (result.issues) {
    const issue = onlyKeys
      ? result.issues.find((entry) => {
          const keys = issuePathKeys(entry.path)
          return keys.length === 0 || onlyKeys.has(String(keys[0]))
        })
      : result.issues[0]
    if (!issue) return undefined
    throw new Refusal(`${type.name}: ${formatIssue(issue, contract.vendor)}`)
  }
  const value = result.value
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  base?: Attrs,
): Attrs {
  const parsed = parseAttributes(attributes, type, contracts)
  const contract = contracts.get(type)
  const keys = Object.keys(parsed)
  if (contract && (keys.length > 0 || base !== undefined)) {
    const candidate = { ...visibleDefaults(type), ...base, ...parsed }
    const validated = validateAttrs(
      candidate,
      type,
      contract,
      base === undefined ? new Set(keys) : undefined,
    )
    if (validated) {
      for (const key of keys) {
        if (Object.hasOwn(validated, key)) parsed[key] = validated[key]
      }
    }
  }
  refuseInvalidAttrs(type, parsed)
  return parsed
}

export function readCompleteAttrs(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  base: Attrs = {},
): Attrs {
  const complete = completeAttrs(type, { ...base, ...parseAttributes(attributes, type, contracts) })
  const contract = contracts.get(type)
  if (!contract) return complete
  const validated = validateAttrs(complete, type, contract)
  // Preserve attrs the schema omitted (such as block id) alongside schema-validated values.
  const merged = validated ? { ...complete, ...validated } : complete
  refuseInvalidAttrs(type, merged)
  return merged
}

export function readRewriteAttrs(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  currentAttrs: Attrs,
): Attrs {
  const visible = { ...visibleDefaults(type), ...parseAttributes(attributes, type, contracts) }
  const keys = Object.keys(visible)
  const contract = contracts.get(type)
  if (!contract || keys.every((key) => deepEqual(currentAttrs[key], visible[key]))) return visible
  const validated = validateAttrs({ ...currentAttrs, ...visible }, type, contract)
  const next = validated
    ? Object.fromEntries(
        keys.map((key) => [key, Object.hasOwn(validated, key) ? validated[key] : visible[key]]),
      )
    : visible
  refuseInvalidAttrs(type, next)
  return next
}
