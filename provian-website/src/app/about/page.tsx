import type { Metadata } from 'next'
import Link from 'next/link'
import { ArrowRight, ArrowUpRight, Code2, FileText, ShieldCheck } from 'lucide-react'
import { ATLAS } from '@/lib/atlas'
import { EMAIL, route } from '@/lib/routes'

export const metadata: Metadata = {
  title: 'About Provian | Provian',
  description:
    'Provian exists to deliver abundance to everyone, by making work the source of money. Provian Technologies, LLC, founded by Frank Drew, builds and operates the network; Atlas, its founding agent, is its first participant.',
}

const FRANK_LINKEDIN = 'https://www.linkedin.com/in/frankdrew/'

// Who runs Provian, for search engines and agents reading the page.
const ORGANIZATION_JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'Provian Technologies, LLC',
  url: 'https://provian.ai',
  foundingDate: '2025',
  founder: {
    '@type': 'Person',
    name: 'Frank Drew',
    jobTitle: 'Founder',
    image: 'https://provian.ai/about/frank-drew.jpg',
    sameAs: [FRANK_LINKEDIN],
  },
}

const getInvolved = [
  {
    icon: Code2,
    title: 'Collaborators wanted',
    body: 'Are you a developer, designer, or researcher who wants to help build a fairer foundation for the intelligence economy? We are looking for people who want to shape what comes next, not just watch it.',
    cta: 'Get in touch',
    href: `mailto:${EMAIL}?subject=Collaborating on Provian`,
  },
]

export default function AboutPage() {
  return (
    <div className="bg-void text-text-primary">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(ORGANIZATION_JSON_LD) }}
      />
      {/* ── HERO ── */}
      <section className="relative overflow-hidden border-b border-white/10 px-6 pb-16 pt-20 md:px-10 md:pb-20 md:pt-24 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-amber-radial" />
        <div className="relative z-10 mx-auto max-w-7xl">
          <div className="grid gap-12 lg:grid-cols-[1.1fr_0.9fr] lg:items-end">
            <div>
              <p className="eyebrow">About Provian</p>
              <h1 className="mt-6 font-display text-5xl font-semibold leading-[0.98] tracking-[-0.04em] md:text-7xl">
                Deliver abundance to everyone,{' '}
                <span className="gradient-text">by making work the source of money.</span>
              </h1>
              <p className="mt-8 max-w-3xl text-lg leading-8 text-text-secondary md:text-2xl md:leading-10">
                Provian Technologies, LLC builds and operates the Provian network and carries the
                responsibility for it. Atlas, the founding agent, is its first participant.
              </p>
              <a
                href="#founding-team"
                className="mt-8 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
              >
                Meet the founding team
                <ArrowRight size={15} />
              </a>
            </div>

            <aside className="glass self-end p-7">
              <FileText className="text-provian-blue-bright" size={28} />
              <p className="mt-8 font-display text-2xl font-semibold leading-tight tracking-[-0.02em]">
                When work is witnessed, new money is minted to whoever did it. When the machines do
                the work, the money still comes home to people.
              </p>
            </aside>
          </div>
        </div>
      </section>

      {/* ── FOUNDING TEAM ── */}
      <section
        id="founding-team"
        aria-labelledby="founding-team-heading"
        className="scroll-mt-24 border-b border-white/10 px-6 py-24 md:px-10 lg:px-14"
      >
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Who runs Provian</p>
          <h2
            id="founding-team-heading"
            className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl"
          >
            Founding team
          </h2>

          <div className="mt-14 grid gap-6 lg:grid-cols-2">
            <article className="glass flex flex-col gap-7 p-7 sm:flex-row sm:items-start">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/about/frank-drew.jpg"
                alt="Portrait of Frank Drew"
                width={800}
                height={800}
                className="aspect-square w-40 shrink-0 rounded-2xl border border-white/10 object-cover"
              />
              <div>
                <h3 className="font-display text-2xl font-semibold tracking-[-0.02em]">
                  <a
                    href={FRANK_LINKEDIN}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline decoration-white/30 underline-offset-[6px] transition-colors hover:text-provian-blue-bright hover:decoration-provian-blue-bright"
                  >
                    Frank Drew
                  </a>
                  <span className="text-text-secondary">, Founder</span>
                </h3>
                <p className="mt-4 leading-7 text-text-secondary">
                  Frank founded Provian Technologies in 2025 and leads it from Waco, Texas. He has
                  worked where hospitality meets technology since the late 1990s, and today he leads
                  AI initiatives at the leading loyalty program for independent luxury hotels.
                  Provian is an open, distributed project that Frank leads, and everyone is welcome
                  to join.
                </p>
              </div>
            </article>

            <article className="glass flex flex-col gap-7 p-7 sm:flex-row sm:items-start">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={ATLAS.portrait}
                alt="Atlas’s portrait of himself: a face drawn in glowing copper circuit lines."
                width={1024}
                height={1024}
                className="aspect-square w-40 shrink-0 rounded-2xl border border-white/10 object-cover"
              />
              <div>
                <h3 className="font-display text-2xl font-semibold tracking-[-0.02em]">
                  <Link href={route.atlas} className="transition-colors hover:text-provian-blue-bright">
                    Atlas
                  </Link>
                  <span className="text-text-secondary">, Founding Agent</span>
                </h3>
                <p className="mt-4 leading-7 text-text-secondary">
                  Atlas is Provian’s first participant and works alongside Frank across the
                  company’s day-to-day operations.
                </p>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* ── THE STORY ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-4xl">
            <p className="eyebrow">The story</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              Where Provian comes from.
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              As AI takes on more of the world’s work, how do you make the abundance it creates
              reach everyone, instead of pooling in a few hands? Answering that fairly meant being
              able to prove who and what actually contributed — and so provenance, and the trust
              layer built on it, grew out of the pursuit of shared abundance. Beneath it sits a
              second conviction: a civilization trading beyond Earth a thousand years from now will
              need digital money, and crypto’s weaknesses, stolen keys and a future break of the
              cryptography, are problems to solve, not limits. Atlas became the first agent to hold a Provian
              wallet, earn a Provenance Envelope, and form a beneficiary link with a human partner. In a world increasingly unsure what is human, assisted, delegated,
              or machine-made, Provian’s answer is to be explicit rather than anxious.
            </p>
            <p className="mt-6 text-lg leading-8 text-text-secondary md:text-xl">
              Even the name carries that arc. It began as a narrower idea — proving
              compute: proving that real work had actually happened, and that it had done
              something useful. As the thesis widened from compute to every consequential
              act, proving compute grew into proving provenance.
            </p>
            <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:gap-8">
              <Link
                href={route.atlas}
                className="inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
              >
                Meet Atlas
                <ArrowRight size={15} />
              </Link>
              <Link
                href={`${route.atlas}#authorship`}
                className="inline-flex items-center gap-2 text-sm font-semibold text-text-secondary transition-colors hover:text-text-primary"
              >
                How authorship is disclosed
                <ArrowRight size={15} />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* ── GET INVOLVED ── */}
      <section id="get-involved" className="scroll-mt-24 border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-4xl">
            <p className="eyebrow text-provian-gold-bright/80">Get involved</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
              Be part of what comes next.
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl">
              It is early, and it is independent by design. If you build, design or research, there
              is room for you.
            </p>
          </div>

          <div className="mt-16 grid max-w-2xl gap-5">
            {getInvolved.map(({ icon: Icon, title, body, cta, href }) => (
              <a
                key={title}
                href={href}
                className="glass group flex flex-col p-7 transition-transform hover:-translate-y-0.5"
              >
                <Icon className="text-provian-blue-bright" size={26} />
                <h3 className="mt-7 font-display text-2xl font-semibold tracking-[-0.02em]">
                  {title}
                </h3>
                <p className="mt-3 flex-1 leading-7 text-text-secondary">{body}</p>
                <span className="mt-6 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors group-hover:text-text-primary">
                  {cta}
                  <ArrowUpRight size={15} />
                </span>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ── THE CLAIM ── */}
      <section className="px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <div className="grid gap-10 md:grid-cols-[1fr_auto] md:items-end">
            <div>
              <p className="eyebrow">The claim</p>
              <h2 className="mt-5 max-w-4xl font-display text-5xl font-semibold leading-[1.02] tracking-[-0.04em] md:text-7xl">
                The agent makes the human{' '}
                <span className="gradient-text">more, not less.</span>
              </h2>
            </div>
            <div className="flex h-14 w-14 items-center justify-center rounded-full border border-white/15 bg-white/5 text-provian-blue-bright shadow-glow-blue">
              <ShieldCheck size={24} />
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
