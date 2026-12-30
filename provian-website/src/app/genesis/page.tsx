import Link from 'next/link'
import { GENESIS_FINE_PRINT } from '@/lib/genesisCopy'
import { pageMeta } from '@/lib/og'
import { route } from '@/lib/routes'

export const metadata = pageMeta({
  title: 'Genesis · 2026 launch grants | Provian',
  description: 'The Genesis cutoff is January 1, 2027 at 00:00 UTC. Valid reservations can settle later. Witnessed work continues to earn PVT.',
  card: 'genesis',
  path: '/genesis/',
})

export default function GenesisPage() {
  return (
    <section className="mx-auto flex min-h-[70svh] max-w-5xl flex-col items-center justify-center px-6 py-24 text-center">
      <p className="eyebrow text-provian-gold-bright">Genesis · 2026 launch grants</p>
      <h1 className="statement mt-6">Your work keeps earning PVT.</h1>
      <p className="mt-8 max-w-2xl text-lg leading-8 text-text-secondary">
        The cutoff for new Genesis grants is December 31, 2026 at 6 p.m. US Central
        (January 1, 2027 at 00:00 UTC). Valid reservations can settle after that date.
        The cutoff has no effect on PVT you already hold or earn from witnessed work.
      </p>
      <details className="mt-6 max-w-2xl text-left text-text-secondary">
        <summary className="cursor-pointer text-center text-provian-blue-bright">How to read a Genesis reservation</summary>
        <p className="mt-4 leading-7">{GENESIS_FINE_PRINT}</p>
      </details>
      <Link href={route.earn} className="btn-primary mt-10">See how to earn</Link>
    </section>
  )
}
