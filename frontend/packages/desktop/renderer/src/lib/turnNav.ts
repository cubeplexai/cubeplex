import { getTextContent, type Message } from '@cubeplex/core'

export const TURN_TICK_REST_WIDTH_PX = 6
export const TURN_TICK_REST_OPACITY = 0.4
export const TURN_TICK_HOVER_WIDTH_PX = 16
export const TURN_TICK_HOVER_OPACITY = 1
export const TURN_TICK_NEAR_WIDTH_PX = 11
export const TURN_TICK_NEAR_OPACITY = 0.4

export const TURN_TICK_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
export const TURN_TICK_TRANSITION = `width 0.2s ${TURN_TICK_EASING}, opacity 0.2s ${TURN_TICK_EASING}`

export const TURN_PREVIEW_SHOW_DELAY_MS = 90
export const TURN_PREVIEW_HIDE_DELAY_MS = 80
export const TURN_PREVIEW_FADE_MS = 200
export const TURN_PREVIEW_CHARS = 80

export interface TurnNavItem {
  id: string
  userText: string
  assistantText: string
  messageIds: readonly string[]
}

export interface TickPresentation {
  width: number
  opacity: number
}

export function tickPresentation(distance: number | null): TickPresentation {
  if (distance === 0) {
    return { width: TURN_TICK_HOVER_WIDTH_PX, opacity: TURN_TICK_HOVER_OPACITY }
  }
  if (distance === 1) {
    return { width: TURN_TICK_NEAR_WIDTH_PX, opacity: TURN_TICK_NEAR_OPACITY }
  }
  return { width: TURN_TICK_REST_WIDTH_PX, opacity: TURN_TICK_REST_OPACITY }
}

export function previewSnippet(text: string, limit = TURN_PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  const chars = Array.from(flat)
  if (chars.length <= limit) return flat
  return `${chars.slice(0, limit).join('')}...`
}

export function buildTurnNavItems(messages: readonly Message[]): TurnNavItem[] {
  const turns: TurnNavItem[] = []
  let current: {
    id: string
    userText: string
    assistantParts: string[]
    messageIds: string[]
  } | null = null

  const flush = (): void => {
    if (!current) return
    turns.push({
      id: current.id,
      userText: current.userText,
      assistantText: current.assistantParts.join('\n\n'),
      messageIds: current.messageIds,
    })
    current = null
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (msg.metadata?.synthetic === true) continue
      if (msg.metadata?.source === 'background_task') continue
      flush()
      current = {
        id: msg.id,
        userText: getTextContent(msg),
        assistantParts: [],
        messageIds: [msg.id],
      }
      continue
    }
    if (!current) continue
    current.messageIds.push(msg.id)
    if (msg.role === 'assistant') {
      const text = getTextContent(msg).trim()
      if (text) current.assistantParts.push(text)
    }
  }
  flush()

  return turns
}

export function indexTurnMessages(turns: readonly TurnNavItem[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  for (const turn of turns) {
    for (const messageId of turn.messageIds) map.set(messageId, turn.id)
  }
  return map
}

export function scrollDeltaForTurn(args: {
  firstTop: number
  lastBottom: number
  viewTop: number
  viewHeight: number
}): number {
  const turnHeight = args.lastBottom - args.firstTop
  if (turnHeight <= args.viewHeight) {
    const turnMid = (args.firstTop + args.lastBottom) / 2
    const viewMid = args.viewTop + args.viewHeight / 2
    return turnMid - viewMid
  }
  return args.firstTop - args.viewTop - args.viewHeight * 0.2
}
