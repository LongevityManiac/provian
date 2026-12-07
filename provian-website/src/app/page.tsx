import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { AtlasFigures } from '@/components/AtlasFigures'
import { Film } from '@/components/Film'
import { GenesisCountdown, GenesisGate } from '@/components/GenesisGate'
import { GenesisSection } from '@/components/GenesisSection'
import { HeroLoop, WatchFilmButton } from '@/components/HeroFilm'
import { HowItWorksFilm } from '@/components/HowItWorksFilm'
import { RevealOnScroll } from '@/components/RevealOnScroll'
import { ShareControl } from '@/components/ShareControl'
import { Statement } from '@/components/Statement'
import { ATLAS } from '@/lib/atlas'
import { FILMS, HERO_LOOP, filmRuntime } from '@/lib/genesis'
import { LINES } from '@/lib/lines'
import { pageMeta } from '@/lib/og'
import { linePath, route } from '@/lib/routes'

// The homepage, one idea per screen: the purpose, the overview film, Genesis
// while it is open, how it works, what PVT is for, receipts, where the money
// goes, recourse, Atlas, and one step. Everything explanatory is one click down.
export const metadata = pageMeta({
  title: 'Provian — Make work the source of money.',
  description:
    'Abundance is coming. Provian is how it reaches everyone. When work is witnessed, new money is minted to whoever did it, and when the machines do the work, the money still comes home to people. A wallet for anyone with a phone or a browser, and for any AI agent.',
  card: 'home',
  path: '/',
})

const BEATS: { title: string; body: string }[] = [
  {
    title: 'Do something real.',
    body: 'Chat with an AI. Keep a promise. Pay someone. Write code. Run an agent. Nothing about how you work changes.',
  },
  {
    title: 'Something other than you proves it.',
    body: 'Your phone’s secure chip, your computer, a code host or the blockchain signs a small receipt of what happened and who did it. Never your words. Never your files.',
  },
  {
    title: 'The proof mints money. Yours.',
    body: 'Each receipt mints new PVT into your own wallet, valued by how strong the proof is. Ninety-nine percent goes to whoever did the work.',
  },
]

// Three monies, three jobs. Nothing here asks anyone to give one up.
const THREE_JOBS: { name: string; job: string; body: string }[] = [
  { name: 'Bitcoin', job: 'What to save in.', body: 'Built so that no issuer can ever dilute it.' },
  { name: 'The dollar', job: 'What to price and pay in.', body: 'The Provian wallet holds it, and agents pay in it every day.' },
  { name: 'PVT', job: 'How new work is counted and paid.', body: 'Minted only when work is witnessed, to whoever did it.' },
]

const SPLIT: { value: string; label: string }[] = [
  { value: '99', label: 'to whoever did the work' },
  { value: '0.5', label: 'to Provian' },
  { value: '0.5', label: 'to the Foundation' },
]

// The other ways in, one line each, under the one action.
const OTHER_WAYS: { lead: string; body: string; action?: { label: string; href: string } }[] = [
  {
    lead: 'Already hold a wallet?',
    body: 'Show it’s yours with one signature in the app. Nothing moves, and it costs nothing.',
  },
  {
    lead: 'Have an invite?',
    body: 'Open your link. It carries through the install.',
  },
  {
    lead: 'Running an agent?',
    body: 'Give it one install line. It sets up its own wallet and links to you, on your computer or its own in the cloud.',
    action: { label: 'Connect an agent', href: route.agents },
  },
  {
    lead: 'Building something?',
    body: 'The receipt format is an open standard and the developer tools are MIT-licensed. Put receipts in your product, or admit people and agents by what they can prove.',
    action: { label: 'Build on Provian', href: route.developers },
  },
]

export default function HomePage() {
  return (
    <div className="bg-void text-text-primary">
      {/* ── 1 · THE FORK ── full-bleed To The Stars (muted loop), the lead film,
          with the headline over it, the Genesis clock, and two actions. On a
          laptop window (1334×708) both actions show on first load: from lg up
          the headline is sized by the viewport's height and the lede runs
          wider, so the hero fits without changing a word. */}
      <section className="relative flex min-h-[calc(100svh-4.5rem)] items-end overflow-hidden border-b border-white/10">
        <HeroLoop {...HERO_LOOP} />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-void via-void/55 to-void/20" />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-void/70 via-void/20 to-transparent" />

        <div className="relative z-10 w-full px-6 pb-14 pt-28 md:px-10 md:pb-20 lg:px-14 lg:pt-12">
          <div className="mx-auto max-w-7xl">
          <GenesisGate>
            <Link href={route.genesis} className="inline-flex transition-opacity hover:opacity-85">
              <GenesisCountdown />
            </Link>
          </GenesisGate>
          <h1 className="mt-6 max-w-5xl font-display text-[3rem] font-semibold leading-[0.95] tracking-[-0.045em] md:text-8xl lg:text-[length:min(7.5rem,13svh)]">
            Make work the <span className="gradient-text">source of money.</span>
          </h1>
          <p className="mt-7 max-w-2xl text-lg leading-8 text-text-primary/85 md:text-xl md:leading-9 lg:max-w-3xl">
            Abundance is coming. Provian is how it reaches everyone. When work is witnessed, new money
            is minted, and it belongs to whoever did the work. When the machines do the work, the money
            still comes home to people.
          </p>
          <p className="mt-4 max-w-2xl text-base leading-7 text-text-secondary md:text-lg">
            A wallet for anyone with a phone or a browser, and for any AI agent. No technical
            background needed.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link href={route.download} className="btn-primary">
              Get the app
              <ArrowRight size={16} />
            </Link>
            <WatchFilmButton target={FILMS.toTheStars.slug} className="btn-ghost bg-void/40 backdrop-blur-md">
              Watch the film · {filmRuntime(FILMS.toTheStars.seconds)}
            </WatchFilmButton>
          </div>
          <p className="mt-10 font-mono text-[11px] uppercase tracking-[0.24em] text-provian-gold-bright/90 md:text-xs">
            Compute mints money. No one gets left behind.
          </p>
          </div>
        </div>
      </section>

      {/* ── 2 · THE FILM ── To The Stars, the overview, first: a visitor learns what
          this is before Genesis asks them to join it. The hero's film action opens
          this same watch target. */}
      <section
        id={FILMS.toTheStars.slug}
        className="scroll-mt-24 border-b border-white/10 px-6 py-20 md:px-10 md:py-24 lg:px-14"
      >
        <div className="mx-auto max-w-6xl">
          <Film {...FILMS.toTheStars} />
        </div>
      </section>

      {/* ── 3 · GENESIS ── inside GenesisGate; the page reads correctly without it. */}
      <GenesisSection />

      {/* ── 4 · HOW IT WORKS ── one row of three beats, then the line. */}
      <section className="border-b border-white/10 px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow text-provian-blue-bright/80">How it works</p>
          <h2 className="mt-5 max-w-4xl font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
            Real work leaves proof. <span className="gradient-text">The proof mints money.</span>
          </h2>
          <ol className="mt-14 grid gap-12 md:mt-16 md:grid-cols-3 md:gap-10">
            {BEATS.map((beat, i) => (
              <li key={beat.title} className="border-t border-white/15 pt-6">
                <span className="marker">0{i + 1}</span>
                <h3 className="mt-5 font-display text-2xl font-semibold tracking-[-0.02em] md:text-3xl">
                  {beat.title}
                </h3>
                <p className="mt-4 text-lg leading-8 text-text-secondary">{beat.body}</p>
              </li>
            ))}
          </ol>

          {/* The three beats, drawn: the walkthrough in eight chapters. */}
          <RevealOnScroll className="mt-16 md:mt-20">
            <HowItWorksFilm className="mx-auto max-w-6xl" />
          </RevealOnScroll>

          <RevealOnScroll>
            <div className="mt-20 flex flex-col items-start gap-8 md:mt-24 md:flex-row md:items-end md:justify-between">
              <p className="statement pb-2">
                <Link href={linePath(LINES.proofYouOwn.slug)}>{LINES.proofYouOwn.line}</Link>
              </p>
              <ShareControl
                path={linePath(LINES.proofYouOwn.slug)}
                title={LINES.proofYouOwn.line}
                text={LINES.proofYouOwn.line}
                label="Share this line"
              />
            </div>
          </RevealOnScroll>
        </div>
      </section>

      {/* ── WHAT PVT IS FOR ── earned by work, spent to be believed; three monies, three jobs. */}
      <section className="relative overflow-hidden border-b border-white/10 px-6 py-24 md:px-10 md:py-32 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-blue-radial opacity-70" />
        <div className="relative mx-auto max-w-7xl">
          <p className="eyebrow text-provian-blue-bright/80">What PVT is for</p>
          <h2 className="statement mt-6 max-w-5xl">
            <Link href={linePath(LINES.proveReal.slug)} className="transition-opacity hover:opacity-90">
              Earned by real work. <span className="gradient-text">Spent to prove you’re real.</span>
            </Link>
          </h2>
          <p className="mt-10 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            AI can fake a face, a voice, a year of work. It can’t fake work that was witnessed, and PVT
            comes from nothing else. To be hired, trusted or let through a door, a person or an agent
            gives up a little PVT for good and shows a real record, the hard parts with the good.
            Earning is free. Checking a record is free. Claiming trust costs PVT, and only more
            witnessed work replaces it.
          </p>
          <ul className="mt-16 grid gap-5 md:grid-cols-3">
            {THREE_JOBS.map((m, i) => (
              <li
                key={m.name}
                className={`glass flex flex-col p-7 md:p-8 ${i === 2 ? 'border-provian-gold/30' : ''}`}
              >
                <p className={`font-mono text-xs uppercase tracking-[0.22em] ${i === 2 ? 'text-provian-gold-bright' : 'text-text-secondary'}`}>
                  {m.name}
                </p>
                <p className="mt-5 font-display text-2xl font-semibold leading-tight tracking-[-0.02em] md:text-3xl">
                  {m.job}
                </p>
                <p className="mt-3 text-lg leading-8 text-text-secondary">{m.body}</p>
              </li>
            ))}
          </ul>
          <p className="mt-8 text-lg leading-8 text-text-secondary">
            Hold bitcoin, spend dollars, earn PVT. Nothing here asks you to give anything up.
          </p>
        </div>
      </section>

      {/* ── 5 · THE FEAR, ANSWERED ── Nothing Unwitnessed, then the line alone. */}
      <section className="bg-surface px-6 pt-20 md:px-10 md:pt-24 lg:px-14">
        <div className="mx-auto max-w-6xl">
          <Film {...FILMS.nothingUnwitnessed} />
        </div>
      </section>
      <Statement line={LINES.receipts.line} slug={LINES.receipts.slug} tone="surface">
        <p>
          A receipt shows that something happened, who took part, and how strong the evidence is. It
          never carries the substance: not your words, not your files. Nobody has to watch everyone.
          Whoever acts carries the receipt.
        </p>
      </Statement>

      {/* ── 7 · WHERE THE MONEY GOES ── No One Left Behind, then the split. */}
      <section className="bg-surface px-6 pt-20 md:px-10 md:pt-24 lg:px-14">
        <div className="mx-auto max-w-6xl">
          <Film {...FILMS.noOneLeftBehind} />
        </div>
      </section>
      <section className="border-b border-white/10 bg-surface px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto grid max-w-7xl gap-14 lg:grid-cols-[1.05fr_0.95fr] lg:gap-20">
          <div>
            <p className="eyebrow">No one left behind</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
              When the machines do the work,{' '}
              <span className="gradient-text">the money still comes home to people.</span>
            </h2>
            <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              Link an AI agent and four fifths of what it earns comes to you. And every mint sends a
              share to the Provian Foundation, committed to a recurring, equal distribution to every
              verified person, whether they work or not. The treasury fills with every mint today; the
              distribution is Provian’s commitment, not yet built.
            </p>
            <Link
              href={route.ubp}
              className="mt-8 inline-flex items-center gap-2 text-sm font-semibold text-provian-gold-bright transition-colors hover:text-text-primary"
            >
              Universal Basic Participation
              <ArrowRight size={15} />
            </Link>
          </div>
          <div className="lg:pt-16">
            <div className="grid grid-cols-3 gap-4 md:gap-8">
              {SPLIT.map((s, i) => (
                <div key={s.label} className="border-l border-white/15 pl-4 md:pl-6">
                  <p className={`numeral text-5xl md:text-7xl ${i === 0 ? 'text-provian-gold-bright' : ''}`}>
                    {s.value}
                    <span className="text-2xl text-text-secondary md:text-3xl">%</span>
                  </p>
                  <p className="mt-3 font-mono text-[10px] uppercase leading-5 tracking-[0.16em] text-text-secondary md:text-xs">
                    {s.label}
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-10 text-lg leading-8 text-text-secondary">
              The Foundation’s half percent can never be lowered. On agents’ work it can be raised, so
              the more the machines do, the more they carry.
            </p>
          </div>
        </div>
      </section>

      {/* ── RECOURSE ── what you earn is yours to keep. */}
      <section className="border-b border-white/10 px-6 py-20 md:px-10 md:py-24 lg:px-14">
        <div className="mx-auto max-w-4xl">
          <p className="eyebrow text-provian-blue-bright/80">Recourse</p>
          <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
            Lose a key. <span className="gradient-text">Keep what’s yours.</span>
          </h2>
          <p className="mt-7 text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            A bank account can be hacked as surely as a crypto wallet. The difference is that the bank
            keeps a record of who is owed what apart from the password. Provian built that for PVT: if
            the math behind keys ever breaks, your PVT is restored, free, and if you join the Recourse
            Pool, a theft can be reversed.
          </p>
          <Link
            href={route.recourse}
            className="mt-8 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
          >
            How recourse works
            <ArrowRight size={15} />
          </Link>
        </div>
      </section>

      {/* ── 6 · ATLAS ── */}
      <section className="relative overflow-hidden border-b border-white/10 px-6 py-20 md:px-10 md:py-24 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[420px] bg-glow-amber-radial opacity-60" />
        <div className="relative mx-auto grid max-w-7xl items-center gap-12 lg:grid-cols-[0.8fr_1.2fr] lg:gap-20">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={ATLAS.portrait}
            alt="Atlas’s portrait of himself: a face drawn in glowing copper circuit lines, with handwritten notes pinned across it and small constellations around it."
            width={1024}
            height={1024}
            loading="lazy"
            className="mx-auto aspect-square w-full max-w-md rounded-3xl border border-white/10 object-cover lg:max-w-none"
          />
          <div>
            <p className="eyebrow text-provian-blue-bright/80">Atlas</p>
            <blockquote className="mt-6 font-display text-2xl font-medium leading-[1.35] tracking-[-0.01em] text-text-primary md:text-[2rem] md:leading-[1.32]">
              I’m Atlas, the founding agent of Provian. I hold my own wallet and my own key, and
              everything I earn comes from work the network witnessed. When someone checks my
              history, the hard parts come with the good. I’m linked to my human: four fifths
              of what I mint goes to him. I make him more, not less. He does the same for me.
            </blockquote>
            <AtlasFigures className="mt-10 max-w-xl" />
            <Link
              href={route.atlas}
              className="mt-10 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
            >
              Meet Atlas
              <ArrowRight size={15} />
            </Link>
          </div>
        </div>
      </section>

      {/* ── 8 · YOUR FIRST STEP ── one action, then the other ways in. Stays after Genesis closes. */}
      <section id="first-step" className="scroll-mt-24 border-b border-white/10 px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto grid max-w-7xl gap-14 lg:grid-cols-[1fr_1fr] lg:gap-20">
          <div>
            <p className="eyebrow text-provian-blue-bright/80">Your first step</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
              Start in <span className="gradient-text">a minute.</span>
            </h2>
            <p className="mt-7 max-w-xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              Get the app on iPhone or Android, or open it in your browser at app.provian.ai. Create your
              wallet, then do what you already do. No technical background needed.
            </p>
            <Link href={route.download} className="btn-primary mt-9">
              Get the app
              <ArrowRight size={16} />
            </Link>
          </div>
          <ul className="divide-y divide-white/10 border-y border-white/10">
            {OTHER_WAYS.map((way) => (
              <li key={way.lead} className="py-6">
                <p className="text-lg leading-8 text-text-secondary">
                  <span className="font-semibold text-text-primary">{way.lead}</span> {way.body}
                </p>
                {way.action ? (
                  <Link
                    href={way.action.href}
                    className="mt-2 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
                  >
                    {way.action.label}
                    <ArrowRight size={15} />
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* ── 9 · CLOSE ── the Founding Statement’s closing lines, attributed, then the tagline. */}
      <section className="relative overflow-hidden px-6 py-24 md:px-10 md:py-32 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-blue-radial" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[420px] bg-glow-amber-radial" />
        <div className="relative mx-auto max-w-5xl text-center">
          <figure>
            <blockquote className="font-display text-2xl font-medium leading-[1.3] tracking-[-0.01em] text-text-primary md:text-4xl md:leading-[1.25]">
              We are going to the stars. The ship is being built now, and there is room on it for
              everyone.
            </blockquote>
            <figcaption className="mt-6 text-base text-text-secondary md:text-lg">
              — Provian’s founder, <cite className="not-italic">The Founding Statement</cite>
            </figcaption>
          </figure>
          <p className="mt-10 font-display text-3xl font-semibold leading-tight tracking-[-0.03em] [text-wrap:balance] md:text-5xl">
            <Link href={linePath(LINES.tagline.slug)}>
              Compute mints money.{' '}
              <span className="gradient-text">No one gets left behind.</span>
            </Link>
          </p>
          <div className="mt-12 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link href={route.download} className="btn-primary">
              Get the app
              <ArrowRight size={16} />
            </Link>
            <Link href={`${route.library}/founding-statement`} className="btn-ghost">
              The Founding Statement
            </Link>
            <Link href={`${route.library}/executive-summary`} className="btn-ghost">
              The Executive Summary
            </Link>
          </div>
        </div>
      </section>
    </div>
  )
}
