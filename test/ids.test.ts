import { describe, expect, it } from "vitest"

import { blockIds, edit, locateBlock, Refusal } from "../src"
import {
  apply,
  docWithIds,
  idsOf,
  lessonDoc,
  paragraph,
  refusal,
  refused,
  schema,
  section,
  text,
  xml,
} from "./support"

const { doc, idList, warmUp, practice, draw, share, page, warmUpTitle } = lessonDoc()

describe("ids", () => {
  it("refuses ids that are gone, that aren't blocks, or aren't ids", () => {
    const op = (id: string) => ({ op: "delete" as const, ids: [id] })
    expect(refusal(doc, idList, op("other:3"))).toContain("is not in the document")
    expect(refusal(doc, idList, op("base:12"))).toContain("is not a block id")
    expect(refusal(doc, idList, op("not an id"))).toContain("is not a block id")
    for (const cut of ["base:", "base: 0", "base:0x0", "base:00"]) {
      expect(refusal(doc, idList, op(cut))).toContain("copy ids exactly")
    }
    try {
      edit(doc, idList, op("other:3"))
      throw new Error("expected a refusal")
    } catch (error) {
      expect(error).toBeInstanceOf(Refusal)
      expect((error as Refusal).name).toBe("Refusal")
    }
  })

  it("takes one block named twice once in a delete, and refuses it twice in a set or rewrite", () => {
    const tr = edit(doc, idList, { op: "delete", ids: [share, share] })
    expect(tr.doc.child(0).childCount).toBe(2)
    expect(
      refusal(doc, idList, {
        op: "rewrite",
        nodes: [
          { kind: "text", id: share, attrs: {}, inline: [] },
          { kind: "text", id: share, attrs: {}, inline: [] },
        ],
      }),
    ).toBe(`${share} is written twice in the same rewrite`)
  })

  it("names every block by the id of the position where it opens", () => {
    expect(blockIds(doc, idList)).toEqual([
      warmUp,
      warmUpTitle,
      draw,
      share,
      practice,
      idsOf(doc, idList, "title")[1],
      page,
    ])
  })
})

describe("IdList survival across edits", () => {
  it("keeps existing block ids valid across insert, delete, replace, and set attrs, while retype gets a new block id", () => {
    let state = { doc, idList }
    const shareTitleCharId = state.idList.at(locateBlock(state.doc, state.idList, share).pos + 1)

    state = apply(
      state,
      {
        op: "insert",
        at: "before",
        id: share,
        content: xml.blocks("<paragraph>Lead.</paragraph>"),
      },
      "ins",
    )
    expect(locateBlock(state.doc, state.idList, share).node.textContent).toBe(
      "Share with a partner.",
    )
    expect(locateBlock(state.doc, state.idList, practice).node.attrs.id).toBe("Practice")

    state = apply(state, { op: "delete", ids: [draw] }, "del")
    expect(locateBlock(state.doc, state.idList, share).node.textContent).toBe(
      "Share with a partner.",
    )

    state = apply(state, { op: "set", blocks: [{ id: share, attrs: { tags: ["x"] } }] }, "attr")
    expect(locateBlock(state.doc, state.idList, share).node.attrs.tags).toEqual(["x"])

    state = apply(
      state,
      { op: "set", blocks: [{ id: share, type: schema.nodes.heading, attrs: { level: 3 } }] },
      "retype",
    )
    expect(refused(() => locateBlock(state.doc, state.idList, share))).toContain(
      "is not in the document",
    )
    const headingLoc = locateBlock(
      state.doc,
      state.idList,
      idsOf(state.doc, state.idList, "heading")[0]!,
    )
    expect(state.idList.indexOf(shareTitleCharId)).toBe(headingLoc.pos + 1)
  })

  it("keeps unchanged middle-word and kept-child ElementIds across multi-hunk replace, mark-only rewrite, and pair ReplaceAroundStep", () => {
    let state = { doc, idList }
    const drawLoc = locateBlock(state.doc, state.idList, draw)
    const pizzaCharId = state.idList.at(drawLoc.pos + 1 + "Draw a ".length)
    const intoCharId = state.idList.at(drawLoc.pos + 1 + "Draw a pizza cut ".length)

    state = apply(
      state,
      {
        op: "rewrite",
        nodes: xml.rewrite(
          `<paragraph id="${draw}">Bake a pizza sliced into 4 <bold>wedges</bold>.</paragraph>`,
          state.doc,
          state.idList,
        ),
      },
      "multi",
    )
    const updatedDraw = locateBlock(state.doc, state.idList, draw)
    expect(state.idList.indexOf(pizzaCharId)).toBe(updatedDraw.pos + 1 + "Bake a ".length)
    expect(state.idList.indexOf(intoCharId)).toBe(
      updatedDraw.pos + 1 + "Bake a pizza sliced ".length,
    )

    state = apply(
      state,
      {
        op: "rewrite",
        nodes: xml.rewrite(
          `<paragraph id="${draw}">Bake a <highlight>pizza</highlight> sliced into 4 wedges.</paragraph>`,
          state.doc,
          state.idList,
        ),
      },
      "marks",
    )
    expect(state.idList.indexOf(pizzaCharId)).toBe(
      locateBlock(state.doc, state.idList, draw).pos + 1 + "Bake a ".length,
    )

    const pairedDoc = docWithIds(
      section(
        "Card",
        schema.nodes.pair.create(null, [paragraph(text("First.")), paragraph(text("Second."))]),
      ),
    )
    const [pairId] = idsOf(pairedDoc.doc, pairedDoc.idList, "pair")
    const [firstId, secondId] = idsOf(pairedDoc.doc, pairedDoc.idList, "paragraph")
    const firstCharId = pairedDoc.idList.at(
      locateBlock(pairedDoc.doc, pairedDoc.idList, firstId!).pos + 1,
    )

    const leftSwapped = apply(
      pairedDoc,
      {
        op: "rewrite",
        nodes: xml.rewrite(
          `<pair id="${pairId}"><paragraph>New.</paragraph><paragraph id="${firstId}">Updated.</paragraph></pair>`,
          pairedDoc.doc,
          pairedDoc.idList,
        ),
      },
      "pair-left",
    )
    expect(refused(() => locateBlock(leftSwapped.doc, leftSwapped.idList, secondId!))).toContain(
      "is not in the document",
    )
    const keptFirst = locateBlock(leftSwapped.doc, leftSwapped.idList, firstId!)
    expect(keptFirst.node.textContent).toBe("Updated.")
    expect(keptFirst.pos).toBeGreaterThan(
      locateBlock(leftSwapped.doc, leftSwapped.idList, pairId!).pos,
    )
    expect(leftSwapped.idList.has(firstCharId)).toBe(false)

    const rightKeep = apply(
      pairedDoc,
      {
        op: "rewrite",
        nodes: xml.rewrite(
          `<pair id="${pairId}"><keep id="${secondId}"/><paragraph>New.</paragraph></pair>`,
          pairedDoc.doc,
          pairedDoc.idList,
        ),
      },
      "pair-right",
    )
    expect(locateBlock(rightKeep.doc, rightKeep.idList, secondId!).node.textContent).toBe("Second.")
    expect(
      rightKeep.idList.indexOf(
        pairedDoc.idList.at(locateBlock(pairedDoc.doc, pairedDoc.idList, secondId!).pos + 1),
      ),
    ).toBe(locateBlock(rightKeep.doc, rightKeep.idList, secondId!).pos + 1)
  })

  it("preserves character and child block ElementIds across text and container join", () => {
    const { doc: one, idList: ids } = docWithIds(
      section(
        "Card",
        schema.nodes.note.create(null, [paragraph(text("alpha"))]),
        schema.nodes.note.create(null, [paragraph(text("beta"))]),
      ),
    )
    const [n1, n2] = idsOf(one, ids, "note")
    const [, pBetaId] = idsOf(one, ids, "paragraph")
    const betaCharId = ids.at(locateBlock(one, ids, pBetaId!).pos + 1)

    const afterContainerJoin = apply(
      { doc: one, idList: ids },
      { op: "join", first: n1!, second: n2! },
      "cjoin",
    )
    const pBetaAfter = locateBlock(afterContainerJoin.doc, afterContainerJoin.idList, pBetaId!)
    expect(pBetaAfter.node.textContent).toBe("beta")
    expect(afterContainerJoin.idList.indexOf(betaCharId)).toBe(pBetaAfter.pos + 1)

    const [pAlphaId] = idsOf(afterContainerJoin.doc, afterContainerJoin.idList, "paragraph")
    const afterTextJoin = apply(
      afterContainerJoin,
      { op: "join", first: pAlphaId!, second: pBetaId!, separator: " " },
      "tjoin",
    )
    const mergedP = locateBlock(afterTextJoin.doc, afterTextJoin.idList, pAlphaId!)
    expect(mergedP.node.textContent).toBe("alpha beta")
    expect(afterTextJoin.idList.indexOf(betaCharId)).toBe(mergedP.pos + 1 + "alpha ".length)
  })
})
