import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { fromJsonSchema, lineOf, type Type, type as ark } from "arktype"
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

export type AttrSchema = StandardSchemaV1 & StandardJSONSchemaV1

interface AttrContract {
  readonly decode: Type<Record<string, unknown>>
  readonly validate: Type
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

// @ark-runtime
const ARRAY_TYPE = ark("unknown[]")
// @ark-runtime
const OBJECT_TYPE = ark.object.as<Record<string, unknown>>()
// @ark-runtime
const TEXT_ATTR_TYPE = ark("string | null | undefined")
// @ark-runtime
const JSON_VALUE = ark.keywords.string.json.parse
function attributeDecoder(fields: Record<string, unknown>): Type<Record<string, unknown>> {
  // @ark-runtime
  return ark.raw(fields).onUndeclaredKey("reject").as<Record<string, unknown>>()
}

const NO_ATTRS = attributeDecoder({})

// @ark-runtime
function xmlAttributeType(prop: Type, owner: string, name: string) {
  if (prop.equals(ark.never) || prop.equals(ark.undefined)) {
    throw new Error(`<${owner}>.${name} accepts no XML value (${prop.expression})`)
  }
  if (!prop.overlaps(ark.string)) return JSON_VALUE
  if (prop.extends(TEXT_ATTR_TYPE)) return ark.string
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

    // @ark-runtime
    const parsed = fromJsonSchema(attrSchema)
    // @ark-runtime
    const objectType =
      !parsed.equals(ark.never) && !parsed.extends(ARRAY_TYPE)
        ? parsed.ifExtends(OBJECT_TYPE)
        : undefined
    if (!objectType) {
      throw new Error(
        `attrSchema for <${type.name}> must be an object schema (${parsed.expression})`,
      )
    }

    // @ark-runtime
    contracts.set(type, {
      decode: attributeDecoder(
        Object.fromEntries(
          names.map((name) => [
            `${name}?`,
            xmlAttributeType(objectType.get(name), type.name, name),
          ]),
        ),
      ),
      validate: ark.raw(attrSchema),
    })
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

  let decode = contracts.get(type)?.decode
  if (!decode) {
    const names = Object.keys(visibleSpecs(type))
    decode = names.length
      ? // @ark-runtime
        attributeDecoder(Object.fromEntries(names.map((name) => [`${name}?`, ark.string])))
      : NO_ATTRS
  }
  const parsed = decode(input)
  if (parsed instanceof ark.errors) {
    throw new Refusal(`${type.name}: ${lineOf(parsed.issues[0]!)}`)
  }
  return { ...parsed }
}

function validateAttrs(
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  contract: AttrContract,
  onlyKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const result: unknown = contract.validate(candidate)
  if (result instanceof ark.errors) {
    const issue = onlyKeys
      ? result.issues.find(({ path }) => {
          const head: PropertyKey | undefined = path[0]
          return path.length === 0 || onlyKeys.has(String(head))
        })
      : result.issues[0]
    if (!issue) return undefined
    throw new Refusal(`${type.name}: ${lineOf(issue)}`)
  }
  return typeof result === "object" && result !== null && !Array.isArray(result)
    ? (result as Record<string, unknown>)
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
