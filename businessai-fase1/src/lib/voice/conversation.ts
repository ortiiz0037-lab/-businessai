/**
 * Conversational voice ("hands-free") for the assistant: the pure state machine, no browser APIs (tested in
 * tests/voice-conversation.test.ts; driven by useConversation in src/components/assistant/voice.tsx).
 *
 *   off ──start──▶ listening ──heard(text)──▶ sending ──answer──▶ speaking ──spoken──▶ listening …
 *                      ▲                                            │
 *                      └──────────── barge (voice or tap) ──────────┘
 *
 * Privacy and safety rules, enforced here:
 *   - it starts only from an explicit tap and stops by itself after MAX_MISSES listens without speech or
 *     IDLE_MS without activity; saying "para" / "stop" ends it; the microphone is released when off;
 *   - a spoken confirmation ("sí", "confirma", "hazlo"…) while an action card is open is NOT sent: actions are
 *     confirmed only by a tap on screen, so the user is told to do that instead;
 *   - while it speaks, what the microphone hears is ignored if it is the assistant's own voice (echo).
 */
export type ConvPhase = 'off' | 'listening' | 'sending' | 'speaking'
export type ConvState = { phase: ConvPhase; misses: number; lastActivity: number }
export type ConvEvent =
  | { type: 'start' }
  | { type: 'heard'; text: string; openActions: boolean }
  | { type: 'silence' }
  | { type: 'answer'; text: string }
  | { type: 'spoken' }
  | { type: 'barge' }
  | { type: 'stop' }
  | { type: 'error' }
  | { type: 'tick' }
export type ConvEffect =
  | { kind: 'listen' }
  | { kind: 'send'; text: string }
  | { kind: 'speak'; text: string }
  | { kind: 'interrupt' }            // stop speaking now and listen
  | { kind: 'release' }              // stop speaking and listening, microphone off
  | { kind: 'notice'; notice: 'confirm_on_screen' | 'ended_idle' | 'ended_by_voice' }
  | { kind: 'none' }

export const MAX_MISSES = 2
export const IDLE_MS = 120_000
export const OFF: ConvState = { phase: 'off', misses: 0, lastActivity: 0 }

const words = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ\s]/g, ' ').split(/\s+/).filter(Boolean)

/** "para", "detente", "stop", "silencio"… said on its own (or with "por favor"): end the conversation / stop talking. */
export function isStopCommand(text: string): boolean {
  const w = words(text).filter((x) => !['por', 'favor', 'please', 'ya', 'ok'].includes(x))
  return w.length >= 1 && w.length <= 2 && w.every((x) => ['para', 'parar', 'detente', 'stop', 'silencio', 'basta', 'callate', 'cancela', 'termina', 'enough', 'quiet'].includes(x))
}

/** A short spoken yes/confirm. Never turned into a confirmation: actions are confirmed only on screen. */
export function isVoiceConfirmation(text: string): boolean {
  const w = words(text)
  if (!w.length || w.length > 5) return false
  const first = w.slice(0, 2).join(' ')
  return /^(si|sip|confirmo|confirma|confirmar|confirmalo|hazlo|adelante|dale|procede|aprobado|apruebo|yes|yep|confirm|confirmed|approve|go ahead|do it|proceed|ok)\b/.test(first)
}

/**
 * Whether what the microphone heard while the assistant was speaking is just its own voice (echo): most of the
 * heard words appear in the text being spoken. Short fragments that match are echo too.
 */
export function isEcho(heard: string, spoken: string): boolean {
  const h = words(heard)
  if (!h.length) return true
  const s = new Set(words(spoken))
  const hits = h.filter((x) => s.has(x)).length
  return hits / h.length >= 0.6
}

/** Enough real speech over the assistant's voice to interrupt it (barge-in). */
export function isBargeIn(heard: string, spoken: string): boolean {
  return isStopCommand(heard) || (words(heard).length >= 2 && !isEcho(heard, spoken))
}

export function step(s: ConvState, e: ConvEvent, now: number): { state: ConvState; effect: ConvEffect } {
  const none = { state: s, effect: { kind: 'none' } as ConvEffect }
  const off = (effect: ConvEffect = { kind: 'release' }) => ({ state: OFF, effect })
  if (e.type === 'stop') return s.phase === 'off' ? none : off()
  if (e.type === 'start') return s.phase === 'off' ? { state: { phase: 'listening', misses: 0, lastActivity: now }, effect: { kind: 'listen' } } : none
  if (s.phase === 'off') return none
  switch (e.type) {
    case 'error': return off()
    case 'tick': return now - s.lastActivity > IDLE_MS ? off({ kind: 'notice', notice: 'ended_idle' }) : none
    case 'silence':
      if (s.phase !== 'listening') return none
      return s.misses + 1 >= MAX_MISSES ? off({ kind: 'notice', notice: 'ended_idle' }) : { state: { ...s, misses: s.misses + 1 }, effect: { kind: 'listen' } }
    case 'heard': {
      if (s.phase !== 'listening') return none
      const text = e.text.trim()
      if (!text) return step(s, { type: 'silence' }, now)
      if (isStopCommand(text)) return off({ kind: 'notice', notice: 'ended_by_voice' })
      const active = { ...s, misses: 0, lastActivity: now }
      if (e.openActions && isVoiceConfirmation(text)) return { state: active, effect: { kind: 'notice', notice: 'confirm_on_screen' } }
      return { state: { ...active, phase: 'sending' }, effect: { kind: 'send', text } }
    }
    case 'answer':
      if (s.phase !== 'sending') return none
      return e.text.trim() ? { state: { ...s, phase: 'speaking', lastActivity: now }, effect: { kind: 'speak', text: e.text } } : { state: { ...s, phase: 'listening', lastActivity: now }, effect: { kind: 'listen' } }
    case 'spoken':
      return s.phase === 'speaking' ? { state: { ...s, phase: 'listening', lastActivity: now }, effect: { kind: 'listen' } } : none
    case 'barge':
      return s.phase === 'speaking' ? { state: { ...s, phase: 'listening', misses: 0, lastActivity: now }, effect: { kind: 'interrupt' } } : none
  }
}
