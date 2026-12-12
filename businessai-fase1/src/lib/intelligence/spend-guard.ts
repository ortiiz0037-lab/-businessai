/**
 * Server-side AI SPEND GUARD of the Preview (Staging) — SERVER ONLY.
 *
 * In the Preview every real call to the Anthropic API goes through this guard (src/lib/assistant/service.ts
 * builds the provider with it; the adapter itself refuses to send a request without a reservation ticket when
 * the guard is required). For each call:
 *   1. the model must be registered (prices known) and APPROVED for the Preview (allowed_models in the database),
 *      the guard not stopped and the smallest possible worst case within the remaining budget. This ADMISSION is
 *      decided by the database (public.ai_spend_status) BEFORE any contact with Anthropic: a refused request sends
 *      nothing to the provider, not even the free token count; the refusal is logged through ai_spend_reserve;
 *   2. the exact input size is counted (free count_tokens endpoint, only with a one-time permit issued by step 1 —
 *      the adapter refuses to count without it) and the WORST CASE is reserved before sending:
 *      (input × 1.10 + 64) at the highest input rate of the model (uncached, cache write, long context) +
 *      max_tokens at the highest output rate;
 *   3. the reservation is made in the database (public.ai_spend_reserve, migration 0054): one locked row for every
 *      server instance, so concurrent calls can never exceed the US$4.50 cap together; refused → no call;
 *   4. after the call the real cost (registry prices, response usage) is settled; a request the provider rejected
 *      before answering is released (not billed); an uncertain outcome (cancel, timeout, network, a stream cut
 *      after the response started, an unregistered served model) is charged IN FULL; a real cost above the
 *      reservation stops the guard until the owner resumes it.
 * Every attempt is logged in the database with company, user, turn, model, cost, tokens and result.
 *
 * Production is never affected: the guard is required only in the Preview (VERCEL_ENV=preview) or with
 * APP_ENV=staging outside Vercel Production; with APP_ENV=production on Vercel Production it is off.
 */
import { randomUUID } from 'node:crypto'
import { callCostNanos } from '@/lib/intelligence/cost'
import { findModel, type ModelEntry } from '@/lib/intelligence/registry'
import { ProviderError, type CallOptions, type LlmProvider, type ModelRequest, type ModelResponse, type Usage } from '@/lib/intelligence/types'

export const GUARD_MAX_OUTPUT = 8192
export const GUARD_MAX_INPUT = 60_000
/** Same margin as the local guard (scripts/assistant/spend-guard.mjs). */
export const inputBound = (counted: number) => Math.ceil(counted * 1.1) + 64

/** Required in the Preview; never on Vercel Production. */
export function spendGuardRequired(env: Record<string, string | undefined>): boolean {
  if (env.VERCEL_ENV === 'preview') return true
  if (env.VERCEL_ENV === 'production') return false
  return (env.APP_ENV ?? '').trim() === 'staging'
}

/**
 * Whether a provider client must go through the guard. On Vercel Preview always (there is no local test double
 * there); elsewhere in Staging mode, except the loopback test double of the local tests (nothing is billed).
 */
export function spendGuardApplies(env: Record<string, string | undefined>, testDouble: boolean): boolean {
  return env.VERCEL_ENV === 'preview' || (spendGuardRequired(env) && !testDouble)
}

/** Worst-case cost in nano-dollars of one call of `model` with `counted` input tokens and `maxOutput`. */
export function worstCaseNanos(model: ModelEntry, counted: number, maxOutput: number): bigint {
  const prices = [model.price, ...(model.longContext ? [model.longContext.price] : [])]
  const inRate = Math.max(...prices.map((p) => Math.max(p.input, p.cacheWrite5m, p.cacheRead)))
  const outRate = Math.max(...prices.map((p) => p.output))
  return BigInt(inputBound(counted)) * BigInt(inRate) + BigInt(maxOutput) * BigInt(outRate)
}

export type SpendScope = { companyId: string; userId: string; turnId: string }
export type Reservation = { callId: string; allowed: boolean; reason: string; remainingNanos: bigint }
/** The guard's current state, read BEFORE any contact with the provider (approved models, stop, remaining budget). */
export type GuardState = { allowedModels: string[]; stopped: boolean; remainingNanos: bigint }
export type Settlement = { modelServed: string | null; costNanos: bigint; outcome: string; usage: Usage | null; requestId: string | null }
export interface SpendStore {
  state(): Promise<GuardState>
  reserve(scope: SpendScope, model: string, nanos: bigint): Promise<Reservation>
  settle(callId: string, s: Settlement): Promise<string>
}

/**
 * One-time reservation tickets, held only in this module: the adapter accepts a ticket only if the guard issued it
 * for an open reservation and consumes it on use, so no other code can forge one (a string is not enough).
 */
const tickets = new Set<string>()
export function takeTicket(t: string | undefined): boolean {
  if (!t || !tickets.has(t)) return false
  tickets.delete(t)
  return true
}

/**
 * One-time COUNT permits, held only in this module: issued only after the database admitted the model (approved,
 * guard not stopped, budget left). The adapter counts tokens only with one, so even the free count_tokens request
 * never reaches Anthropic for a model that is not approved.
 */
const permits = new Set<string>()
export function takePermit(p: string | undefined): boolean {
  if (!p || !permits.has(p)) return false
  permits.delete(p)
  return true
}

/** A provider able to count a request's input tokens (free endpoint) and to carry the permit and the ticket. */
export type CountingProvider = LlmProvider & {
  countInputTokens(req: ModelRequest, opts: CallOptions & { guardPermit?: string }): Promise<number>
  complete(req: ModelRequest, opts: CallOptions & { guardTicket?: string }): Promise<ModelResponse>
}

/** Provider errors after which the provider has NOT billed: an error response before the answer started. */
function notBilled(e: unknown): boolean {
  if (!(e instanceof ProviderError)) return false
  if (e.started) return false
  return e.status !== null && ['auth', 'bad_request', 'rate_limit', 'overloaded'].includes(e.code)
}

/** The guard refused: the call was NOT sent (never retried on another model). */
export class SpendGuardError extends ProviderError {
  constructor(readonly reason: 'budget_exceeded' | 'model_not_allowed' | 'stopped' | 'unavailable' | 'too_large') {
    super(reason === 'budget_exceeded' || reason === 'model_not_allowed' ? reason : 'spend_guard', null)
    this.message = `ASSISTANT_SPEND_GUARD_${reason.toUpperCase()}`
  }
}

export function guardedProvider(inner: CountingProvider, store: SpendStore, scope: SpendScope, log: (e: Record<string, unknown>) => void = () => {}): LlmProvider {
  return {
    id: inner.id,
    testDouble: inner.testDouble,
    async complete(req: ModelRequest, opts: CallOptions): Promise<ModelResponse> {
      const model = findModel(req.model)
      if (!model) throw new SpendGuardError('model_not_allowed')
      const maxOutput = req.maxOutputTokens
      if (!Number.isInteger(maxOutput) || maxOutput < 1 || maxOutput > GUARD_MAX_OUTPUT) throw new SpendGuardError('too_large')
      // 1. admission, decided by the database BEFORE any contact with Anthropic (not even count_tokens)
      const smallest = worstCaseNanos(model, 0, maxOutput)
      let st: GuardState
      try { st = await store.state() } catch { throw new SpendGuardError('unavailable') }
      const refused = st.stopped ? 'stopped' : !st.allowedModels.includes(model.id) ? 'model_not_allowed' : st.remainingNanos < smallest ? 'budget_exceeded' : null
      if (refused) {
        // logged by the database's own decision (ai_spend_reserve records the refusal); if it admits the call after
        // all (approved in between), that reservation is released at once and this call is still not sent
        try {
          const r = await store.reserve(scope, model.id, smallest)
          if (r.allowed) await store.settle(r.callId, { modelServed: null, costNanos: 0n, outcome: 'admission_refused', usage: null, requestId: null })
        } catch { log({ event: 'spend_guard_refusal_not_logged', model: model.id }) }
        throw new SpendGuardError(refused)
      }
      // 2. the exact input size (free endpoint), only with a one-time permit of this admission
      const permit = randomUUID()
      permits.add(permit)
      let counted: number
      try { counted = await inner.countInputTokens(req, { ...opts, guardPermit: permit }) }   // provider errors (auth…) propagate: nothing billed
      finally { permits.delete(permit) }
      if (!Number.isInteger(counted) || counted < 0 || counted > GUARD_MAX_INPUT) throw new SpendGuardError('too_large')
      const reserve = worstCaseNanos(model, counted, maxOutput)
      let r: Reservation
      try { r = await store.reserve(scope, model.id, reserve) } catch { throw new SpendGuardError('unavailable') }
      if (!r.allowed) throw new SpendGuardError(r.reason === 'budget_exceeded' || r.reason === 'model_not_allowed' || r.reason === 'stopped' ? r.reason : 'unavailable')
      const settle = async (s: Settlement) => {
        try {
          const status = await store.settle(r.callId, s)
          if (status === 'unsafe') log({ event: 'spend_guard_unsafe', model: model.id })
        } catch {
          // the reservation stays open and is charged in full when it expires: never under-counted
          log({ event: 'spend_guard_settle_failed', model: model.id })
        }
      }
      let res: ModelResponse
      try {
        tickets.add(r.callId)
        res = await inner.complete(req, { ...opts, guardTicket: r.callId })
      } catch (e) {
        const code = e instanceof ProviderError ? e.code : 'unknown'
        await settle({ modelServed: null, costNanos: notBilled(e) ? 0n : reserve, outcome: code, usage: null, requestId: null })
        throw e
      } finally {
        tickets.delete(r.callId)
      }
      const served = res.model ? findModel(res.model) : model
      const cost = served ? callCostNanos(served, res.usage) : null
      const mismatch = !!res.model && res.model !== model.id
      await settle({ modelServed: res.model ?? model.id, costNanos: cost ?? reserve, outcome: mismatch ? 'model_mismatch' : 'ok', usage: res.usage, requestId: res.requestId ?? null })
      return res
    },
  }
}

/** The database store (migration 0054) through the service-role client. */
export function supabaseSpendStore(rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>): SpendStore {
  const n = (b: bigint) => { if (b > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('nanos'); return Number(b) }
  return {
    async state() {
      const { data, error } = await rpc('ai_spend_status', {})
      if (error) throw new Error('state')
      const row = (data as { allowed_models: string[] | null; stopped: boolean; remaining_nanos: number | string }[] | null)?.[0]
      if (!row) throw new Error('state')
      return { allowedModels: Array.isArray(row.allowed_models) ? row.allowed_models : [], stopped: row.stopped !== false, remainingNanos: BigInt(row.remaining_nanos ?? 0) }
    },
    async reserve(scope, model, nanos) {
      const { data, error } = await rpc('ai_spend_reserve', { p_company: scope.companyId, p_user: scope.userId, p_turn: scope.turnId, p_model: model, p_reserve_nanos: n(nanos) })
      if (error) throw new Error('reserve')
      const row = (data as { call_id: string; allowed: boolean; reason: string; remaining_nanos: number | string }[] | null)?.[0]
      if (!row) throw new Error('reserve')
      return { callId: row.call_id, allowed: row.allowed === true, reason: row.reason, remainingNanos: BigInt(row.remaining_nanos ?? 0) }
    },
    async settle(callId, s) {
      const { data, error } = await rpc('ai_spend_settle', { p_call: callId, p_model_served: s.modelServed, p_cost_nanos: n(s.costNanos), p_outcome: s.outcome.slice(0, 60),
        p_input: s.usage?.input ?? null, p_output: s.usage?.output ?? null, p_cache_read: s.usage?.cacheRead ?? null, p_cache_write: s.usage?.cacheWrite ?? null, p_request_id: s.requestId })
      if (error) throw new Error('settle')
      return String(data)
    },
  }
}
