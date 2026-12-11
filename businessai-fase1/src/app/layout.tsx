import type { Metadata, Viewport } from 'next'
import { Manrope, Sora } from 'next/font/google'
import './globals.css'
import { supabaseRef } from '@/lib/env'

const manrope = Manrope({ subsets: ['latin'], variable: '--font-manrope', display: 'swap' })
const sora = Sora({ subsets: ['latin'], variable: '--font-sora', weight: ['500', '600', '700'], display: 'swap' })

export const metadata: Metadata = {
  title: 'BusinessAI',
  description: 'Clientes, documentos y pagos de tu negocio con imagen profesional.',
  icons: { icon: '/icon.svg', apple: '/icon.svg' },
  appleWebApp: { capable: true, title: 'BusinessAI', statusBarStyle: 'black-translucent' },
  // Which environment and Supabase project this deployment uses (both already public in the browser bundle):
  // lets the owner confirm a Preview is on Staging with "view source", without any token.
  other: {
    'ba-env': process.env.APP_ENV?.trim() || 'development',
    'ba-supabase-ref': supabaseRef(process.env.NEXT_PUBLIC_SUPABASE_URL) ?? 'other',
  },
}

export const viewport: Viewport = {
  themeColor: '#070b14',
  // Full-bleed on iPhone (notch / home indicator handled with safe-area insets).
  viewportFit: 'cover',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es" className={`${manrope.variable} ${sora.variable}`}>
      <body className="bg-app font-sans text-fg antialiased">{children}</body>
    </html>
  )
}
