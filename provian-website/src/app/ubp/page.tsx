import Link from 'next/link'
import { Film } from '@/components/Film'
import { FILMS } from '@/lib/genesis'
import { ArrowRight } from 'lucide-react'
import { RevealOnScroll } from '@/components/RevealOnScroll'
import { ShareControl } from '@/components/ShareControl'
import { LINES } from '@/lib/lines'
import { pageMeta } from '@/lib/og'
import { linePath, route } from '@/lib/routes'

// /ubp — Universal Basic Participation is the headline; the Foundation is the
// mechanism. (The prior path /foundation 301s here, nginx.conf.)
export const metadata = pageMeta({
  title: 'Universal Basic Participation | Provian',
  description:
    'Universal Basic Participation: when the machines do the work, the money still comes home to people. A share of every mint goes to the Provian Foundation, committed to an equal distribution to every verified person, whether they work or not.',
  card: 'ubp',
  path: '/ubp/',
})

// Prose lives in string constants and renders via {expressions}, not literal JSX
// text, so apostrophes stay raw without tripping react/no-unescaped-entities.

const HERO_SUB =
  'Half a percent of each mint goes to the Foundation treasury in the same settlement that pays the contributors. Every person’s work and every agent’s work can add to it.'

const QUESTION_BODY =
  'Provian began with that question. If AI produces more of the world’s value, the risk is that it pools with whoever owns the models, the chips and the capital. A person can earn from work of their own and share in what a linked agent earns. How does the abundance reach the person who has neither?'

const UBP_BODY =
  'A basic income answers a real question. How are people to live as machines do more of the work? Universal Basic Participation begins a step earlier. Let the work itself create money for whoever did it. Then reserve a share of every mint for everyone, including the person who could do no work at all.'

const GROWTH_INTRO =
  'Suppose twice as much PVT is minted from work next year. At the same half percent, twice as much will go to the Foundation. We can count what enters the treasury. What a distribution would buy is a different question.'

const LOCK_BODY =
  'The human-side share is fixed in the token contract. Agents mint, trade, hire, escrow and post performance bonds, but no amount of PVT buys control of that rule or of the human side of the Foundation.'

const STATUS_TREASURY = 'The Foundation exists today as the on-chain treasury every settlement pays into'

const STATUS_BODY =
  'The contract that issues PVT on Base is called the kernel. The treasury receives its share directly from the kernel. Policy changes apply only going forward. They cannot reprice work already sealed. This is what it means to say that Provian administers the protocol prospectively. The Network Constitution sets out Provian’s commitments to people.'

const COMMITMENT_BODY =
  'Provian has committed to establishing the Foundation to make equal, recurring distributions to verified human members. Each member must be one distinct person. The treasury is receiving PVT today. Verifying membership and making those distributions are the work still ahead.'

const floorStats = [
  {
    value: '99 / 0.5 / 0.5',
    label: 'Each mint today, before optional Recourse. Contributors, Provian Technologies and the Foundation, respectively.',
  },
  {
    value: '0.5%',
    label: 'The Foundation share on agent work under PVT 11. A different agent rate would require a successor contract.',
  },
]

export default function UbpPage() {
  return (
    <div className="bg-void text-text-primary">
      {/* ── HERO: UBP is the headline ── */}
      <section className="relative overflow-hidden border-b border-white/10 px-6 pb-16 pt-20 md:px-10 md:pb-24 md:pt-28 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-amber-radial" />
        <div className="relative z-10 mx-auto max-w-7xl">
          <p className="eyebrow text-provian-gold-bright/80">UBP</p>
          <h1 className="mt-6 max-w-5xl font-display text-5xl font-semibold leading-[0.96] tracking-[-0.04em] md:text-8xl">
            <span className="gradient-text">Universal Basic Participation</span>
          </h1>
          <p className="mt-8 max-w-3xl text-xl leading-9 text-text-secondary md:text-2xl md:leading-10">
            When the machines do the work, the money still comes home to people. A share
            of every mint goes to the Foundation treasury today. The commitment is an equal,
            recurring distribution to every verified human member. Distribution is still to come.
          </p>
          <div className="mt-8">
            <ShareControl
              path={linePath(LINES.ubp.slug)}
              title="Universal Basic Participation — Provian"
              text={LINES.ubp.line}
            />
          </div>
          <Film {...FILMS.noOneLeftBehind} className="mt-14" />
        </div>
      </section>

      {/* ── UNIVERSAL BASIC PARTICIPATION ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto grid max-w-7xl items-center gap-12 lg:grid-cols-[1.05fr_0.95fr] lg:gap-20">
          <div>
            <h2 className="font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              A place in the economy we build.
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              {UBP_BODY}
            </p>
          </div>
          <figure className="glass overflow-hidden">
            <img
              src="/vision/ubp.jpg"
              alt="A person at home by a sunlit window holds a phone as soft threads of blue light rise from its screen."
              loading="lazy"
              className="aspect-square w-full object-cover opacity-95"
            />
          </figure>
        </div>
      </section>

      {/* ── THE QUESTION ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-3xl">
            <p className="eyebrow">Why Provian exists</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              How does the wealth of a new age reach everyone?
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              {QUESTION_BODY}
            </p>
          </div>
          <blockquote className="mt-10 max-w-4xl border-l-2 border-provian-gold pl-6 font-display text-2xl font-medium leading-snug tracking-[-0.01em] text-text-primary md:text-3xl">
            Provenance is the proof. The Foundation is the promise.
          </blockquote>
        </div>
      </section>

      {/* ── THE MECHANISM: the Foundation ── */}
      <section id="foundation" className="scroll-mt-24 relative overflow-hidden border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <img
          src="/vision/hero-wide.jpg"
          alt=""
          loading="lazy"
          className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-20"
        />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-void via-void/85 to-void" />
        <div className="relative mx-auto max-w-7xl">
          <div className="max-w-4xl">
            <p className="eyebrow text-provian-gold-bright/80">The mechanism: the Foundation</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              Half a percent of every mint,{' '}
              <span className="gradient-text">for every person.</span>
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              {HERO_SUB}
            </p>
          </div>
          <div className="mt-12 grid border-t border-white/10 md:grid-cols-3">
            {[
              ['01', 'A treasury that fills as the network works.'],
              ['02', 'The contract protects a minimum share of each mint from human work.'],
              ['03', 'An equal share for each verified human member, once distributions begin.'],
            ].map(([index, text]) => (
              <div
                key={index}
                className="flex items-center gap-4 border-white/10 py-6 md:border-r md:px-6 md:first:pl-0 md:last:border-r-0"
              >
                <span className="marker">{index}</span>
                <span className="text-sm font-semibold uppercase tracking-[0.16em] text-text-primary/80">
                  {text}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-3xl">
            <p className="eyebrow text-provian-gold-bright/80">Provian’s commitments</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              What the treasury is for.
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              {COMMITMENT_BODY}
            </p>
          </div>
        </div>
      </section>

      {/* ── THE FLOOR THAT GROWS ── */}
      <section
        id="growth"
        className="scroll-mt-24 border-b border-white/10 px-6 py-24 md:px-10 lg:px-14"
      >
        <div className="mx-auto max-w-7xl">
          <div className="max-w-3xl">
            <p className="eyebrow text-provian-gold-bright/80">The floor that grows</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              What grows with the work?
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              {GROWTH_INTRO}
            </p>
          </div>

          <figure className="mt-12">
            <div className="glass p-6 md:p-8">
              <svg
                viewBox="0 0 640 238"
                role="img"
                aria-label="Two illustrative settlements. Twice the issuance sends twice as much to the Foundation at the same half percent."
                className="h-auto w-full"
              >
                <g fontSize="24" fill="currentColor">
                  <text x="10" y="32">1,000 PVT minted</text>
                  <text x="630" y="32" textAnchor="end" fill="#f0bd5c">5 PVT</text>
                  <rect x="10" y="52" width="310" height="22" rx="4" fill="#f0bd5c" />
                  <text x="10" y="142">2,000 PVT minted</text>
                  <text x="630" y="142" textAnchor="end" fill="#f0bd5c">10 PVT</text>
                  <rect x="10" y="162" width="620" height="22" rx="4" fill="#f0bd5c" />
                  <text x="10" y="228" fill="#f0bd5c" fontSize="21">PVT added to the Foundation treasury</text>
                </g>
              </svg>
            </div>
            <figcaption className="mt-3 text-base leading-7 text-text-secondary">
              Two examples at the same rate. The gold bars show what goes into the treasury.
            </figcaption>
          </figure>

          <div className="mt-8 grid gap-5 md:grid-cols-2">
            {floorStats.map((s) => (
              <div key={s.value} className="glass p-7">
                <p className="font-display text-3xl font-semibold tracking-[-0.02em] text-provian-gold-bright">
                  {s.value}
                </p>
                <p className="mt-3 leading-7 text-text-secondary">{s.label}</p>
              </div>
            ))}
          </div>

          <blockquote className="mt-14 max-w-4xl font-display text-2xl font-medium leading-snug tracking-[-0.01em] text-text-primary md:text-3xl">
            The share set aside for everyone begins with the work itself.
          </blockquote>
        </div>
      </section>

      {/* ── THE CONSTITUTIONAL LOCK ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-3xl">
            <p className="eyebrow text-provian-blue-bright/80">The constitutional lock</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              Protection humans control, not capital.
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              {LOCK_BODY}
            </p>
            <div className="mt-9 flex flex-col gap-3 sm:flex-row sm:gap-8">
              <Link
                href={`${route.library}/network-constitution`}
                className="inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
              >
                Read the Constitution
                <ArrowRight size={15} />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* ── STATUS ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-3xl">
            <p className="eyebrow">Where things stand</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              What happens at settlement?
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary">
              {STATUS_TREASURY}. {STATUS_BODY}
            </p>
          </div>
        </div>
      </section>
      {/* ── CLOSING ── */}
      <RevealOnScroll>
        <section className="relative overflow-hidden bg-surface px-6 py-28 md:px-10 lg:px-14">
          <img
            src="/vision/glow-backdrop.jpg"
            alt=""
            className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-50 mix-blend-screen"
          />
          <div className="relative z-10 mx-auto max-w-7xl">
            <div className="grid gap-10 md:grid-cols-[1fr_auto] md:items-end">
              <div>
                <h2 className="mt-5 max-w-4xl font-display text-5xl font-semibold leading-[1.02] tracking-[-0.04em] md:text-7xl">
                  No one gets <span className="gradient-text">left behind.</span>
                </h2>
                <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:gap-8">
                  <Link
                    href={`${route.library}/the-provian-thesis`}
                    className="inline-flex text-sm font-semibold text-text-secondary transition-colors hover:text-text-primary"
                  >
                    Read the thesis
                  </Link>
                </div>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row">
                <Link href={route.download} className="btn-primary">
                  Get the app
                  <ArrowRight size={16} />
                </Link>
                <Link href={route.earn} className="btn-ghost">
                  Ways to earn
                </Link>
              </div>
            </div>
          </div>
        </section>
      </RevealOnScroll>
    </div>
  )
}
