// A note on selected text (spec 3.6): a light highlight and a sticky note made in one
// batch (one undo step) and handled as one item. The file keeps two annotations, a
// Highlight and a Text note; the pair is found again by geometry: a note whose middle
// lies within the height of a highlight's last line, to the right of that line.
import type { MarkupInput } from '../../../../../../../pdf/src/shared/ipc'
import { quadToRect } from '../../../../../../../pdf/src/renderer/annotations'
import type { NoteThreadItem } from '../../../../../../../pdf/src/renderer/note-threads'
import type { Rgb } from '../../../../../../../pdf/src/renderer/selection-colors'
import type { Op } from '../../edit/types'
import { deleteMarkupOps, markupTypeOf, type MarkupMatch, type MarkupWorld } from './markupOps'
import { newNoteOp, noteDeleteOps } from './noteOps'
import { overlappingMarkups, uncoveredQuads } from './paintPlan'

/** The light highlight under a linked note (tunable). */
export const NOTE_LINK_HIGHLIGHT: Rgb = [1, 0.95, 0.6]

/** A saved note's size (noteOps `noteRect`). */
export const NOTE_WIDTH = 20
export const NOTE_HEIGHT = 18

/** Space between the line end and the note, and from the page edge (PDF units). Tunable. */
export const NOTE_GAP_PT = 4
export const NOTE_EDGE_INSET_PT = 2

/** How far outside the last line a note may sit and still be linked (PDF units). Tunable. */
export const NOTE_LINK_SLACK_PT = 6

/** The part of the page geometry the anchor needs (PC PageGeom: width and crop origin). */
export interface NotePageGeom {
  readonly pw: number
  readonly x0?: number
}

/** The last line of a markup: the lowest quad, the rightmost one on a tie. */
export function lastLineQuad(quads: readonly number[][]): number[] | null {
  let best: number[] | null = null
  let bestMid = Infinity
  let bestRight = -Infinity
  for (const q of quads) {
    const [, y1, x2, y2] = quadToRect([...q])
    const mid = (y1 + y2) / 2
    if (mid < bestMid - 0.5 || (Math.abs(mid - bestMid) <= 0.5 && x2 > bestRight)) {
      best = q
      bestMid = mid
      bestRight = x2
    }
  }
  return best
}

/**
 * Where a linked note goes (its top-left, PDF user space): just right of the last
 * line, vertically centered on it, so it does not cover the text; inside the page's
 * right edge when there is no room in the margin. The right edge is the unrotated
 * PDF-space edge (crop origin + width).
 */
export function noteAnchorFor(lastQuad: readonly number[], page: NotePageGeom): [number, number] {
  const [, y1, x2, y2] = quadToRect([...lastQuad])
  const right = (page.x0 ?? 0) + page.pw
  let x = x2 + NOTE_GAP_PT
  if (x + NOTE_WIDTH > right - NOTE_EDGE_INSET_PT) x = right - NOTE_EDGE_INSET_PT - NOTE_WIDTH
  return [x, (y1 + y2) / 2 + NOTE_HEIGHT / 2]
}

export interface LinkedNoteInput {
  readonly world: MarkupWorld
  readonly pageIndex: number
  /** The selected text's quads on the page. */
  readonly quads: readonly number[][]
  /** The pending note's id (the caller's `newEditId`). */
  readonly noteId: string
  readonly contents: string
  readonly author: string
  readonly now: number
  readonly page: NotePageGeom
  readonly highlightColor?: Rgb
  readonly noteColor?: Rgb
}

/**
 * The ops for one `services.dispatch` (one undo step): a light highlight on the
 * selected text no highlight covers yet (none when it is already highlighted, so no
 * second layer), then the note beside the last selected line.
 */
export function linkedNoteOps(input: LinkedNoteInput): Op[] {
  const last = lastLineQuad(input.quads)
  if (!last) return []
  const covering = overlappingMarkups(input.world, input.pageIndex, 'highlight', input.quads)
  const rest = uncoveredQuads(
    input.quads,
    covering.flatMap((m) => ('pending' in m ? m.pending.quads : m.saved.quads)),
  )
  const ops: Op[] = []
  if (rest.length > 0) {
    const markup: MarkupInput = {
      pageIndex: input.pageIndex,
      type: 'highlight',
      color: [...(input.highlightColor ?? NOTE_LINK_HIGHLIGHT)],
      quads: rest,
    }
    ops.push({ op: 'addMarkup', markup })
  }
  ops.push(
    newNoteOp({
      id: input.noteId,
      pageIndex: input.pageIndex,
      at: noteAnchorFor(last, input.page),
      contents: input.contents,
      author: input.author,
      now: input.now,
      ...(input.noteColor ? { color: input.noteColor } : {}),
    }),
  )
  return ops
}

export interface NoteLink {
  readonly markup: MarkupMatch
  /** The note thread's root (its replies belong to the pair too). */
  readonly note: NoteThreadItem
}

const quadsOfMatch = (m: MarkupMatch): number[][] =>
  'pending' in m ? m.pending.quads : m.saved.quads

/** How well a note sits beside a markup's last line; null when it does not. */
function linkFit(markup: MarkupMatch, note: NoteThreadItem, slack: number): number | null {
  const last = lastLineQuad(quadsOfMatch(markup))
  if (!last) return null
  const [x1, y1, x2, y2] = quadToRect([...last])
  const [left, top] = note.at
  const mid = top - NOTE_HEIGHT / 2
  if (mid < y1 - slack || mid > y2 + slack) return null
  if (left + NOTE_WIDTH < x2 - slack || left < x1) return null
  return Math.abs(left - x2) + Math.abs(mid - (y1 + y2) / 2)
}

/**
 * Highlight + note pairs of one page: each note root (a plain note, not a commented
 * markup) is paired with at most one highlight and the other way round, closest first.
 */
export function findNoteLinks(
  markups: readonly MarkupMatch[],
  roots: readonly NoteThreadItem[],
  slack = NOTE_LINK_SLACK_PT,
): NoteLink[] {
  const highlights = markups.filter((m) => markupTypeOf(m) === 'highlight')
  const notes = roots.filter((r) => !r.saved || r.saved.type === 'note')
  const candidates: { m: number; n: number; fit: number }[] = []
  highlights.forEach((markup, m) =>
    notes.forEach((note, n) => {
      const fit = linkFit(markup, note, slack)
      if (fit !== null) candidates.push({ m, n, fit })
    }),
  )
  candidates.sort((a, b) => a.fit - b.fit)
  const usedM = new Set<number>()
  const usedN = new Set<number>()
  const links: NoteLink[] = []
  for (const c of candidates) {
    if (usedM.has(c.m) || usedN.has(c.n)) continue
    usedM.add(c.m)
    usedN.add(c.n)
    links.push({ markup: highlights[c.m]!, note: notes[c.n]! })
  }
  return links
}

/**
 * Delete a pair as one: the highlight, and the note thread whole (noteOps
 * `noteDeleteOps` walks `threadSubtree`, so replies, saved or pending, go too).
 */
export function linkedDeleteOps(link: NoteLink): Op[] {
  return [...deleteMarkupOps(link.markup), ...noteDeleteOps(link.note)]
}
