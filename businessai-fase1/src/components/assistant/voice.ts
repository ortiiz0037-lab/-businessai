'use client'
/**
 * Push-to-talk and spoken answers for the assistant, on the provider-neutral
 * voice engines (src/lib/voice/engines.ts): the mobile shell's native speech
 * when present, otherwise the browser's Web Speech API.
 * - Push-to-talk: the microphone is used ONLY while the user holds the button
 *   or between a tap to start and a tap to stop (hard stop after MAX_LISTEN_MS).
 * - Conversation (useConversation, below): only after a tap on its button, with a visible indicator; it ends
 *   by itself after two listens without speech or 2 minutes idle. No wake word, no background listening.
 * - BusinessAI never receives audio, only text: with push-to-talk the user can
 *   edit it before sending; in a conversation it is sent as heard (shown in the chat). Spoken answers are off by default.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { pickStt, pickTts, speakable, type SpeechToText } from '@/lib/voice/engines'
import { OFF, isBargeIn, isStopCommand, step, type ConvEvent, type ConvPhase, type ConvState } from '@/lib/voice/conversation'

export const MAX_LISTEN_MS = 30_000
export const VOICE_LANGS = [{ code: 'es-PR', label: 'Español' }, { code: 'en-US', label: 'English' }] as const

const noop = () => () => {}

export function usePushToTalk(lang: string, onText: (text: string, final: boolean) => void) {
  const supported = useSyncExternalStore(noop, () => pickStt() !== null, () => false)
  const [listening, setListening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const engine = useRef<SpeechToText | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const textRef = useRef(onText)
  useEffect(() => { textRef.current = onText }, [onText])

  const stop = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    engine.current?.stop()
  }, [])

  const start = useCallback(() => {
    if (engine.current) return
    const e = pickStt()
    if (!e) { setError('failed'); return }
    setError(null)
    const ok = e.start({ lang, maxMs: MAX_LISTEN_MS }, {
      onText: (t, final) => textRef.current(t, final),
      onError: (code) => setError(code === 'denied' ? 'denied' : 'failed'),
      onEnd: () => {
        if (timer.current) clearTimeout(timer.current)
        timer.current = null; engine.current = null; setListening(false)
      },
    })
    if (!ok) return
    engine.current = e; setListening(true)
    timer.current = setTimeout(() => e.stop(), MAX_LISTEN_MS)
  }, [lang])

  // the microphone is released when the component goes away
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); engine.current?.abort() }, [])
  return { supported, listening, error, start, stop }
}

export function speak(text: string, lang: string) { pickTts()?.speak(speakable(text), lang) }
export function stopSpeaking() { pickTts()?.stop() }

// ------------------------------------------------------------------ conversational voice (hands-free)
export type ConversationNotice = 'confirm_on_screen' | 'ended_idle' | 'ended_by_voice' | 'denied' | 'failed'

/**
 * Hands-free conversation on the same engines: listen → send → speak the answer → listen again, with barge-in
 * (the user talks or taps over the spoken answer). The rules live in src/lib/voice/conversation.ts: it starts
 * only from a tap, ends by itself when nobody talks, and a spoken "yes" never confirms an action card.
 */
export function useConversation(lang: string, opts: {
  onSend: (text: string) => void
  onPartial?: (text: string) => void
  hasOpenActions: () => boolean
  onNotice: (n: ConversationNotice) => void
}) {
  const supported = useSyncExternalStore(noop, () => pickStt() !== null && pickTts() !== null, () => false)
  const [phase, setPhase] = useState<ConvPhase>('off')
  const state = useRef<ConvState>(OFF)
  const mic = useRef<SpeechToText | null>(null)
  const spoken = useRef('')
  const o = useRef(opts)
  useEffect(() => { o.current = opts }, [opts])
  const dispatch = useRef<(e: ConvEvent) => void>(() => {})
  const listenRef = useRef<(bargeOnly: boolean) => void>(() => {})

  const releaseMic = () => { const m = mic.current; mic.current = null; m?.abort() }

  /** One listen: the final text (or silence) goes back to the state machine. While speaking, it watches for barge-in. */
  const listen = useCallback((bargeOnly: boolean) => {
    releaseMic()
    const e = pickStt()
    if (!e) { dispatch.current({ type: 'error' }); o.current.onNotice('failed'); return }
    let heard = '', interrupted = false
    const ok = e.start({ lang, maxMs: MAX_LISTEN_MS }, {
      onText: (t, final) => {
        if (mic.current !== e) return
        if (state.current.phase === 'speaking') {
          // the assistant is talking: only real speech over it (not its own voice) interrupts
          if (!interrupted && isBargeIn(t, spoken.current)) { interrupted = true; dispatch.current({ type: 'barge' }) }
          if (!interrupted) return
          if (isStopCommand(t)) { heard = ''; return }
        }
        heard = t
        o.current.onPartial?.(t)
        if (final) heard = t
      },
      onError: (code) => { if (mic.current !== e) return; if (code === 'denied') { o.current.onNotice('denied'); dispatch.current({ type: 'error' }) } },
      onEnd: () => {
        if (mic.current !== e) return
        mic.current = null
        const p = state.current.phase
        if (p === 'listening') dispatch.current(heard.trim() ? { type: 'heard', text: heard, openActions: o.current.hasOpenActions() } : { type: 'silence' })
        else if (p === 'speaking' && bargeOnly) listenRef.current(true)   // keep watching for barge-in until the answer ends
      },
    })
    if (!ok) { dispatch.current({ type: 'error' }); o.current.onNotice('failed'); return }
    mic.current = e
  }, [lang])
  useEffect(() => { listenRef.current = listen }, [listen])

  const run = useCallback((e: ConvEvent) => {
    const r = step(state.current, e, Date.now())
    state.current = r.state; setPhase(r.state.phase)
    const fx = r.effect
    switch (fx.kind) {
      case 'listen': listen(false); break
      case 'send': releaseMic(); o.current.onSend(fx.text); break
      case 'speak': {
        spoken.current = speakable(fx.text)
        const tts = pickTts()
        if (!tts) { queueMicrotask(() => dispatch.current({ type: 'spoken' })); break }
        tts.speak(spoken.current, lang, () => { if (state.current.phase === 'speaking') { releaseMic(); dispatch.current({ type: 'spoken' }) } })
        listen(true)
        break
      }
      case 'interrupt': pickTts()?.stop(); break   // the microphone that heard the user keeps listening
      case 'release': releaseMic(); pickTts()?.stop(); break
      case 'notice':
        o.current.onNotice(fx.notice)
        if (r.state.phase === 'off') { releaseMic(); pickTts()?.stop() } else listen(false)
        break
    }
  }, [lang, listen])
  useEffect(() => { dispatch.current = run }, [run])

  // idle check; the microphone and the voice are released when the chat goes away
  useEffect(() => {
    if (phase === 'off') return
    const t = setInterval(() => dispatch.current({ type: 'tick' }), 5000)
    return () => clearInterval(t)
  }, [phase])
  useEffect(() => () => { releaseMic(); if (state.current.phase !== 'off') pickTts()?.stop(); state.current = OFF }, [])

  return {
    supported, phase,
    start: () => run({ type: 'start' }),
    stop: () => run({ type: 'stop' }),
    /** the answer of the turn that was sent (spoken, then it listens again) */
    answer: (text: string) => run({ type: 'answer', text }),
    /** the turn failed: end the conversation */
    failed: () => run({ type: 'error' }),
    /** tap / Escape over the spoken answer */
    interrupt: () => { if (state.current.phase === 'speaking') { run({ type: 'barge' }); listen(false) } },
  }
}
