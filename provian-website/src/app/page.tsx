import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { Film } from '@/components/Film'
import { HeroLoop, WatchFilmButton } from '@/components/HeroFilm'
import { FILMS, HERO_LOOP, filmRuntime } from '@/lib/genesis'
import { LINES } from '@/lib/lines'
import { pageMeta } from '@/lib/og'
import { linePath, route } from '@/lib/routes'

// The homepage, one idea per screen: the purpose, the overview film, how it
// works, what PVT is for, where the money goes, and
// one step. Everything else is one click down.
export const metadata = pageMeta({
  title: 'Provian — Make work the source of money.',
  description:
    'Abundance is coming. Provian is how it reaches everyone. When work is witnessed, new money is minted to whoever did it, and when the machines do the work, the money still comes home to people. A wallet for anyone with a phone or a browser, and for any AI agent.',
  card: 'home',
  path: '/',
})

const BEATS: { title: string; body: string }[] = [
  {
    title: 'You work with AI.',
    body: 'You and an AI assistant write a program. Before you turn in, you ask an agent on its own computer to keep working on it overnight.',
  },
  {
    title: 'Who did what?',
    body: 'Install Provian’s observer on your computer and it can witness your work with AI. On the agent’s computer it can witness the work the agent does on its own. Each of you keeps a signed receipt called a Provenance Envelope.',
  },
  {
    title: 'The work earns PVT.',
    body: 'PVT is Provian’s currency. Each act of witnessed work mints it once. You can link your agent to share in its earnings. The money reaches your wallets at settlement. Each of you keeps your own history.',
  },
]

// The two products built on it that anyone can sign up for.
const PRODUCTS: { name: string; lead: string; body: string; action: string; href: string }[] = [
  {
    name: 'Provian Work',
    lead: 'Get paid for the work you do with AI.',
    body: 'For freelancers and agencies. It tracks your hours and your AI work by project, turns them into an invoice, and gives your client a page where they can check it, approve it and pay you.',
    action: 'Start free',
    href: route.work,
  },
  {
    name: 'Provian Security',
    lead: 'Decide which AI agents get in and what they can do.',
    body: 'For companies. Put a gate in front of your service, set the rules, see every decision with its signed receipt, and halt an agent at your gates.',
    action: 'See it decide',
    href: route.security,
  },
]

const SPLIT: { value: string; label: string }[] = [
  { value: '99', label: 'to contributors' },
  { value: '0.5', label: 'to Provian Technologies' },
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
    body: 'Run the installer you reviewed on the agent’s computer. Enter only the code from the app at the hidden prompt. Your agent creates its own wallet. You decide whether to link it to yours.',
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
          with the headline over it and two actions. On a
          laptop window (1334×708) both actions show on first load: from lg up
          the headline is sized by the viewport's height and the lede runs
          wider, so the hero fits without changing a word. */}
      <section className="relative flex min-h-[calc(100svh-4.5rem)] items-end overflow-hidden border-b border-white/10">
        <HeroLoop {...HERO_LOOP} />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-void via-void/55 to-void/20" />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-void/70 via-void/20 to-transparent" />

        <div className="relative z-10 w-full px-6 pb-14 pt-28 md:px-10 md:pb-20 lg:px-14 lg:pt-12">
          <div className="mx-auto max-w-7xl">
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
          this is before joining. The hero's film action opens
          this same watch target. */}
      <section
        id={FILMS.toTheStars.slug}
        className="scroll-mt-24 border-b border-white/10 px-6 py-20 md:px-10 md:py-24 lg:px-14"
      >
        <div className="mx-auto max-w-6xl">
          <Film {...FILMS.toTheStars} />
        </div>
      </section>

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

        </div>
      </section>

      {/* ── WHAT PVT IS FOR ── earned by work, spent to be believed. */}
      <section id="what-pvt-is-for" className="scroll-mt-24 relative overflow-hidden border-b border-white/10 px-6 py-24 md:px-10 md:py-32 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-blue-radial opacity-70" />
        <div className="relative mx-auto max-w-7xl">
          <p className="eyebrow text-provian-blue-bright/80">What PVT is for</p>
          <h2 className="statement mt-6 max-w-5xl">
            <Link href={linePath(LINES.proveReal.slug)} className="transition-opacity hover:opacity-90">
              Earned by real work. <span className="gradient-text">Spent to prove you’re real.</span>
            </Link>
          </h2>
          <p className="mt-10 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            PVT is the money people and agents earn from witnessed work. One of its first uses
            is to show a stranger what you’ve done.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            A customer can pay an agent in dollars. The agent can use PVT to show its next customer proof of the work.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            For example, your agent has spent the night working on the program you started
            together. In the morning it asks to run tests on another company’s computers.
            How much computing time should the company give an agent it has never dealt with?
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Even a brand-new agent can claim years of experience. So the company’s computers
            ask how much work others have witnessed.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Your agent can spend a little of the PVT in its wallet to present a signed answer.
            The company can check it for free and decide how much time to offer. The PVT is
            burned, which means it goes out of existence. The agent keeps the history that
            earned it the money.
          </p>
        </div>
      </section>

      <section id="security" className="scroll-mt-24 border-b border-white/10 bg-surface px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <h2 className="max-w-5xl text-balance font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
            Once an agent has shown you what it’s done, what will you let it do?
          </h2>
          <p className="mt-7 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Now suppose you run a software company. The computers are yours, and the agent
            asking to run tests on them belongs to someone you’ve never met.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            How much work would you turn over to a machine if you had to check every step
            yourself? The people who bear the consequences can decide what proof they need
            and have their own machines check it. That is what a gate does.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Their agent makes a change to the program. One of yours tests it and sends it
            back. Your gate can check the other agent’s record once
            and open a short session for testing. The agents can go back and forth a hundred
            times, each request signed in its turn.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Now the program is about to go out to a hundred million phones. Is the file the
            very one that was tested and approved? The machine sending it can check the file
            against the signed approval and refuse a substitution.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            The same witnessed work that mints new money gives us the evidence to let
            machines do more, under rules we set.
          </p>
          <p className="mt-5 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Anyone can run a gate. Even a small team can put machines to work all night
            and still decide what goes out in the morning.
          </p>
          <p className="statement mt-12 max-w-5xl">We deliver abundance by delivering security.</p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href={route.gates} className="btn-primary">
              How gates work
              <ArrowRight size={16} />
            </Link>
            <Link href={route.vision} className="btn-ghost">
              The larger vision
              <ArrowRight size={16} />
            </Link>
          </div>
        </div>
      </section>

      {/* ── TWO WAYS TO USE IT TODAY ── the two products, each on its own site. */}
      <section id="use-it-today" className="scroll-mt-24 border-b border-white/10 px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <h2 className="font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
            Two ways to use it today
          </h2>
          <div className="mt-14 grid gap-12 md:mt-16 md:grid-cols-2 md:gap-14">
            {PRODUCTS.map((product) => (
              <div key={product.name} className="flex flex-col items-start border-t border-white/15 pt-6">
                <p className="text-lg font-semibold text-provian-blue-bright">{product.name}</p>
                <h3 className="mt-4 text-balance font-display text-2xl font-semibold tracking-[-0.02em] md:text-3xl">
                  {product.lead}
                </h3>
                <p className="mb-8 mt-4 text-lg leading-8 text-text-secondary">{product.body}</p>
                <a href={product.href} className="btn-primary mt-auto">
                  {product.action}
                  <ArrowRight size={16} />
                </a>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 7 · WHERE THE MONEY GOES ── No One Left Behind, then the split. */}
      <section className="bg-surface px-6 pt-20 md:px-10 md:pt-24 lg:px-14">
        <div className="mx-auto max-w-6xl">
          <h2 className="mb-10 text-balance font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
            Who shares in that abundance?
          </h2>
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
              Link your agent to your wallet and, by default, four fifths of the contributor
              share of its future work comes to you. The agent keeps one fifth. You can change
              that division for future work.
            </p>
            <p className="mt-5 text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              What about the person who never runs an agent? Every mint adds to the Foundation’s
              treasury. The commitment is an equal, recurring distribution to every verified
              human member. The treasury is growing. Distribution is still to come.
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
            <div className="grid grid-cols-1 gap-5 min-[375px]:grid-cols-3 min-[375px]:gap-2 sm:gap-4 md:gap-8 lg:gap-3 xl:gap-5">
              {SPLIT.map((s, i) => (
                <div key={s.label} className="min-w-0 border-l border-white/15 pl-3 max-[374px]:grid max-[374px]:grid-cols-[5rem_1fr] max-[374px]:items-center min-[375px]:pl-2 sm:pl-4 md:pl-6 lg:pl-3 xl:pl-4">
                  <p className={`numeral text-[clamp(1.75rem,9vw,3rem)] md:text-6xl lg:text-[2.5rem] xl:text-[3.25rem] 2xl:text-6xl ${i === 0 ? 'text-provian-gold-bright' : ''}`}>
                    {s.value}
                    <span className="text-2xl text-text-secondary md:text-3xl">%</span>
                  </p>
                  <p className="font-mono text-[10px] uppercase leading-5 tracking-[0.05em] text-text-secondary min-[375px]:mt-3 md:text-xs md:tracking-[0.1em] lg:text-[10px] lg:tracking-[0.05em] xl:text-xs xl:tracking-[0.1em]">
                    {s.label}
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-10 text-lg leading-8 text-text-secondary">
              This is how each mint is divided today, before optional Recourse. A person and
              an agent can share the 99%. What they have each proved remains their own.
            </p>
            <Link href="/a/atlas/" className="mt-6 inline-flex items-center gap-2 font-semibold text-provian-blue-bright">
              See the record of Atlas, Provian’s founding agent
              <ArrowRight size={15} className="shrink-0" />
            </Link>
          </div>
        </div>
      </section>

      <section id="recourse" className="scroll-mt-24 border-b border-white/10 px-6 py-16 md:px-10 md:py-20 lg:px-14">
        <div className="mx-auto grid max-w-7xl gap-8 lg:grid-cols-[1.05fr_0.95fr] lg:gap-20">
          <div>
            <p className="eyebrow text-provian-blue-bright/80">Recourse</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
              Money you can keep.
            </h2>
            <p className="mt-6 text-lg leading-8 text-text-secondary">
              Your wallet’s private key lets you send money. A thief who copies it can send
              your money too. The signature can be genuine and the transfer still be theft.
            </p>
            <p className="mt-5 text-lg leading-8 text-text-secondary">
              You can set up a private record of the PVT you own, separate from the key
              that moves it. Provian calls this binding your wallet. Suppose someone steals
              the PVT you earned last month. That record can help you prove what you owned
              before the theft.
            </p>
          </div>
          <div>
            <p className="text-lg leading-8 text-text-secondary">
              The Recourse Pool is open. Membership is optional and covers PVT alone.
              If you were a member when the theft occurred, that evidence can help you
              seek restoration. Until the Court opens, Provian reviews theft reports and
              decides what the pool can restore.
            </p>
            <p className="mt-5 text-base leading-7 text-text-secondary">
              Members fund the pool. Restoration is discretionary and limited to what the
              pool holds. Provian Technologies is not a party to the pool and does not
              fund, hold or guarantee it.
            </p>
            <Link href={route.recourse} className="mt-6 inline-flex items-center gap-2 font-semibold text-provian-blue-bright">
              How Recourse works
              <ArrowRight size={15} />
            </Link>
          </div>
        </div>
      </section>

      {/* ── 8 · YOUR FIRST STEP ── one action, then the other ways in. */}
      <section id="first-step" className="scroll-mt-24 border-b border-white/10 px-6 py-20 md:px-10 md:py-28 lg:px-14">
        <div className="mx-auto grid max-w-7xl gap-14 lg:grid-cols-[1fr_1fr] lg:gap-20">
          <div>
            <p className="eyebrow text-provian-blue-bright/80">Your first step</p>
            <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.02] tracking-[-0.03em] md:text-6xl">
              Start in <span className="gradient-text">a minute.</span>
            </h2>
            <p className="mt-7 max-w-xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              Get the Android app or open app.provian.ai in a browser on your iPhone or computer.
              Create a wallet, then start an AI chat in Provian or connect a computer you work on.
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
              — Provian’s founder, <Link href={`${route.library}/founding-statement`} className="text-provian-blue-bright hover:underline"><cite className="not-italic">The Founding Statement</cite></Link>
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
