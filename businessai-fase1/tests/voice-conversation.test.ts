import { describe, expect, it } from 'vitest'
import { IDLE_MS, OFF, isBargeIn, isEcho, isStopCommand, isVoiceConfirmation, step, type ConvEvent, type ConvState } from '@/lib/voice/conversation'

const run = (events: ConvEvent[], s: ConvState = OFF, t0 = 1000) => {
  const effects: string[] = []
  events.forEach((e, i) => { const r = step(s, e, t0 + i); s = r.state; effects.push(r.effect.kind === 'notice' ? `notice:${r.effect.notice}` : r.effect.kind) })
  return { s, effects }
}

describe('conversation loop', () => {
  it('listen → send → speak → listen again', () => {
    const { s, effects } = run([{ type: 'start' }, { type: 'heard', text: '¿Cuánto vendí hoy?', openActions: false }, { type: 'answer', text: 'Vendió 1,200.00.' }, { type: 'spoken' }])
    expect(effects).toEqual(['listen', 'send', 'speak', 'listen'])
    expect(s.phase).toBe('listening')
  })
  it('sends exactly what was heard', () => {
    expect(step({ phase: 'listening', misses: 0, lastActivity: 0 }, { type: 'heard', text: '  facturas vencidas ', openActions: false }, 5).effect).toEqual({ kind: 'send', text: 'facturas vencidas' })
  })
  it('only starts from an explicit start and ignores events while off', () => {
    for (const e of [{ type: 'heard', text: 'hola', openActions: false }, { type: 'answer', text: 'x' }, { type: 'spoken' }, { type: 'barge' }, { type: 'silence' }] as ConvEvent[])
      expect(step(OFF, e, 1)).toEqual({ state: OFF, effect: { kind: 'none' } })
  })
  it('ends by itself after two listens without speech (microphone released)', () => {
    const { s, effects } = run([{ type: 'start' }, { type: 'silence' }, { type: 'silence' }])
    expect(effects).toEqual(['listen', 'listen', 'notice:ended_idle'])
    expect(s.phase).toBe('off')
  })
  it('ends after the idle limit without activity', () => {
    const s = step(OFF, { type: 'start' }, 0).state
    expect(step(s, { type: 'tick' }, IDLE_MS - 1).effect.kind).toBe('none')
    expect(step(s, { type: 'tick' }, IDLE_MS + 1)).toEqual({ state: OFF, effect: { kind: 'notice', notice: 'ended_idle' } })
  })
  it('"para" ends the conversation; stop and errors release the microphone', () => {
    expect(run([{ type: 'start' }, { type: 'heard', text: 'Para, por favor', openActions: false }]).effects.at(-1)).toBe('notice:ended_by_voice')
    expect(run([{ type: 'start' }, { type: 'stop' }]).effects.at(-1)).toBe('release')
    expect(run([{ type: 'start' }, { type: 'heard', text: 'hola', openActions: false }, { type: 'error' }]).s).toEqual(OFF)
  })
})

describe('never confirms by voice', () => {
  it('a spoken yes with an open action card is not sent; the user is told to tap on screen', () => {
    for (const said of ['Sí', 'sí, confírmalo', 'Confirma', 'hazlo', 'Adelante', 'yes do it', 'go ahead', 'OK']) {
      const r = step({ phase: 'listening', misses: 0, lastActivity: 0 }, { type: 'heard', text: said, openActions: true }, 1)
      expect(r.effect, said).toEqual({ kind: 'notice', notice: 'confirm_on_screen' })
      expect(r.state.phase).toBe('listening')
    }
  })
  it('a real question that starts with "sí" is still a question; without open cards a yes is just text', () => {
    expect(isVoiceConfirmation('si me dices cuántas facturas vencidas tengo este mes por favor')).toBe(false)
    expect(step({ phase: 'listening', misses: 0, lastActivity: 0 }, { type: 'heard', text: 'sí', openActions: false }, 1).effect.kind).toBe('send')
  })
})

describe('barge-in', () => {
  const spoken = 'Tiene tres facturas vencidas por un total de dos mil cien dólares'
  it('its own voice is echo and does not interrupt', () => {
    expect(isEcho('tres facturas vencidas', spoken)).toBe(true)
    expect(isBargeIn('facturas vencidas por un total', spoken)).toBe(false)
    expect(isBargeIn('', spoken)).toBe(false)
    expect(isBargeIn('dos', spoken)).toBe(false)
  })
  it('the user talking over it, or saying stop, interrupts', () => {
    expect(isBargeIn('espera muéstrame el cliente Marta', spoken)).toBe(true)
    expect(isBargeIn('para', spoken)).toBe(true)
    expect(isStopCommand('stop')).toBe(true)
    expect(isStopCommand('para de vender a crédito al cliente')).toBe(false)
  })
  it('an interruption stops speaking and listens; it is ignored when not speaking', () => {
    const speaking: ConvState = { phase: 'speaking', misses: 1, lastActivity: 0 }
    expect(step(speaking, { type: 'barge' }, 9)).toEqual({ state: { phase: 'listening', misses: 0, lastActivity: 9 }, effect: { kind: 'interrupt' } })
    expect(step({ ...speaking, phase: 'sending' }, { type: 'barge' }, 9).effect.kind).toBe('none')
  })
})
