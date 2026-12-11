import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { fromJsonSchema, type Type, type as ark } from "arktype"
import { type Attrs, type MarkType, NodeType, type Schema } from "prosemirror-model"

import {
  type AttrSpecs,
  attrSpecs,
  completeAttrs,
  deepEqual,
  own,
  refuseInvalidAttrs,
  refuseUnknownAttrs,
} from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

export type AttrSchema = StandardSchemaV1 & StandardJSONSchemaV1
export type AttrFormat = "text" | "json"

export interface AttrContract {
  readonly schema: AttrSchema
  readonly formats: { readonly [attr: string]: AttrFormat }
}

export type AttrContracts = ReadonlyMap<NodeType | MarkType, AttrContract>

export const ID_ATTRIBUTE = "id"

/** A block's `id` in the XML is its ElementId, so a block attr named `id` is neither shown nor read. */
function visibleSpecs(type: NodeType | MarkType): AttrSpecs {
  const specs = attrSpecs(type)
  if (!(type instanceof NodeType) || type.isInline) return specs
  return Object.fromEntries(Object.entries(specs).filter(([name]) => name !== ID_ATTRIBUTE))
}

function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(visibleSpecs(type))
      .filter(([, spec]) => Object.hasOwn(spec, "default"))
      .map(([name, spec]) => [name, spec.default]),
  )
}

const ARRAY_TYPE = ark("unknown[]")
const OBJECT_TYPE = ark.object.as<Record<string, unknown>>()
const TEXT_ATTR_TYPE = ark("string | null | undefined")
const JSON_VALUE = ark.keywords.string.json.parse

function deriveFormat(prop: Type, owner: string, name: string): AttrFormat {
  if (prop.equals(ark.never) || prop.equals(ark.undefined)) {
    throw new Error(`<${owner}>.${name} accepts no XML value (${prop.expression})`)
  }
  if (!prop.overlaps(ark.string)) return "json"
  if (prop.extends(TEXT_ATTR_TYPE)) return "text"
  throw new Error(`<${owner}>.${name} has ambiguous XML type: ${prop.expression}`)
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

    const attrSchema = own(attrSchemas, type.name)
    if (attrSchema === undefined) {
      throw new Error(`missing attrSchema for <${type.name}> (${names.join(", ")})`)
    }
    if (typeof attrSchema?.["~standard"]?.validate !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardSchemaV1`)
    }

    const parsed = fromJsonSchema(attrSchema)
    const objectType =
      !parsed.equals(ark.never) && !parsed.extends(ARRAY_TYPE)
        ? parsed.ifExtends(OBJECT_TYPE)
        : undefined
    if (!objectType) {
      throw new Error(
        `attrSchema for <${type.name}> must be an object schema (${parsed.expression})`,
      )
    }

    const formats: Record<string, AttrFormat> = {}
    for (const name of names) {
      formats[name] = deriveFormat(objectType.get(name), type.name, name)
    }
    contracts.set(type, { schema: attrSchema, formats })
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
  const specs = visibleSpecs(type)
  const parsed: Record<string, unknown> = {}
  const formats = contracts.get(type)?.formats

  for (const { name, value } of attributes) {
    refuseUnknownAttrs(type, [name], specs)
    if (formats?.[name] === "json") {
      const decoded = JSON_VALUE(value)
      if (decoded instanceof ark.errors) {
        throw new Refusal(`${type.name} ${name}: ${decoded.summary}`)
      }
      parsed[name] = decoded
    } else {
      parsed[name] = value
    }
  }

  return parsed
}

function issuePath(issue: StandardSchemaV1.Issue): string[] {
  return (issue.path ?? []).map((segment) =>
    String(typeof segment === "object" && segment !== null ? segment.key : segment),
  )
}

function formatIssue(type: NodeType | MarkType, issue: StandardSchemaV1.Issue): string {
  const path = issuePath(issue)
  return path.length > 0
    ? `${type.name} ${path.join(".")}: ${issue.message}`
    : `${type.name}: ${issue.message}`
}

function validateAttrs(
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  contract: AttrContract,
  onlyKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const result = contract.schema["~standard"].validate(candidate)
  if (result instanceof Promise) {
    throw new Error(`attrSchema for <${type.name}> must validate synchronously`)
  }
  if (result.issues) {
    const issue = onlyKeys
      ? result.issues.find((entry) => {
          const first = issuePath(entry)[0]
          return first === undefined || onlyKeys.has(first)
        })
      : result.issues[0]
    if (!issue) return undefined
    throw new Refusal(formatIssue(type, issue))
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
