import { createServerClient } from '@supabase/ssr'
import { supabaseUrl } from '@/lib/env'
import { NextResponse, type NextRequest } from 'next/server'
import { needsSecondFactor } from '@/lib/auth/mfa'

// Páginas públicas: autenticación y páginas informativas (precios y textos legales).
const PUBLIC = ['/login', '/signup', '/register', '/forgot-password', '/invite', '/clock/link', '/kiosk', '/auth', '/precios', '/terminos', '/privacidad']
// Página principal pública (solo la ruta exacta "/").
const PUBLIC_EXACT = ['/', '/manifest.webmanifest']

// Rutas llamadas por servicios externos sin sesión de usuario. Cada una se
// autentica por su cuenta (Stripe: verificación de la firma `stripe-signature`).
const MACHINE_ROUTES = ['/api/stripe/webhook', '/api/banking/webhooks/plaid',
  // POS (0044): provider webhooks (each verifies its provider's signature), the local bridge (bearer token)
  // and the recovery job (POS_CRON_SECRET); they write only through the server-signed functions
  '/api/pos/webhooks/square', '/api/pos/webhooks/clover', '/api/pos/webhooks/shopify', '/api/pos/webhooks/lightspeed_x', '/api/pos/bridge', '/api/pos/recover',
  // the scheduler pass (CRON_SECRET, draft 0048)
  '/api/cron/run',
  // read-only Auth configuration health (no secrets, no personal data): checked by staging-preview-auth.yml
  '/api/health/auth']

// `?lang=es|en` on any page (e.g. coming from the public site) is remembered
// for the app in the same cookie the language selector writes.
const LOCALE_COOKIE = 'ba_locale'
const LOCALE_COOKIE_OPTIONS = { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' as const, httpOnly: true }

export async function updateSession(request: NextRequest) {
  // Sin cookies, sin redirección: el webhook valida la firma de Stripe.
  if (MACHINE_ROUTES.includes(request.nextUrl.pathname)) {
    return NextResponse.next({ request })
  }

  let response = NextResponse.next({ request })
  const supabase = createServerClient(
    supabaseUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(list) {
          list.forEach(({ name, value }) => request.cookies.set(name, value))
          response = NextResponse.next({ request })
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options))
        },
      },
    },
  )

  // getClaims valida el JWT localmente; cada página del servidor re-verifica con getUser().
  const { data } = await supabase.auth.getClaims()
  const isAuthed = !!data?.claims
  const path = request.nextUrl.pathname
  const isPublic = PUBLIC_EXACT.includes(path) || PUBLIC.some((p) => path === p || path.startsWith(p + '/'))

  const lang = request.nextUrl.searchParams.get('lang')
  // A prefetch is not a choice: Next prefetches visible links (e.g. `/login?lang=en` on an English page) in the
  // background, and a late prefetch must not undo the language the person just picked.
  const isPrefetch = request.headers.get('next-router-prefetch') === '1' || /prefetch/i.test(request.headers.get('sec-purpose') ?? request.headers.get('purpose') ?? '')
  const rememberLang = (res: NextResponse) => {
    if (!isPrefetch && (lang === 'es' || lang === 'en') && request.cookies.get(LOCALE_COOKIE)?.value !== lang) {
      res.cookies.set(LOCALE_COOKIE, lang, LOCALE_COOKIE_OPTIONS)
    }
    return res
  }

  const redirectTo = (to: string, next?: string) => {
    const url = request.nextUrl.clone()
    url.pathname = to
    url.search = next ? `?next=${encodeURIComponent(next)}` : ''
    const res = NextResponse.redirect(url)
    response.cookies.getAll().forEach((c) => res.cookies.set(c))
    return rememberLang(res)
  }

  if (!isAuthed && !isPublic) return redirectTo('/login', path)
  // a session that only passed the password of a user with a second factor goes to the code step first (the
  // database also refuses company data to it, draft 0052); API routes answer 401 instead of a redirect
  if (isAuthed && !isPublic && (data?.claims as { aal?: string } | undefined)?.aal !== 'aal2') {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    if (needsSecondFactor(aal)) {
      if (path.startsWith('/api/')) return NextResponse.json({ error: 'mfa_required' }, { status: 401 })
      return redirectTo('/login/mfa', path + request.nextUrl.search)
    }
  }
  if (isAuthed && (path === '/login' || path === '/signup')) return redirectTo('/dashboard')

  response.headers.set('Cache-Control', 'private, no-store')
  return rememberLang(response)
}
