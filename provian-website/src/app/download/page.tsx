// Download and setup paths for people, computers and agents.
import type { Metadata } from 'next'
import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import { EMAIL, route } from '@/lib/routes'
import { PendingStoreCard } from '@/components/PendingStoreCard'
import { playStoreUrl } from '@/lib/inviteCarry'
import { AddYourPhoneLink, WebAppCard } from '@/components/WebAppCard'

export const metadata: Metadata = {
  title: 'Get Provian — Download the app',
  description:
    'Use Provian in your browser or on Android, set up the desktop app, or connect an agent.',
}

export default function DownloadPage() {
  return (
    <div className="relative min-h-screen overflow-hidden bg-void text-text-primary">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-blue-radial" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[360px] bg-glow-amber-radial" />

      <section className="relative z-10 mx-auto max-w-5xl px-6 pb-28 pt-16 md:px-10 md:pt-28">
        <p className="eyebrow text-provian-blue-bright/80">Get the app</p>
        <h1 className="mt-6 max-w-3xl font-display text-5xl font-semibold leading-[0.98] tracking-[-0.04em] md:text-7xl">
          Provian in your pocket.
        </h1>
        <p className="mt-6 max-w-2xl leading-7 text-text-secondary">
          Open Provian in your browser on iPhone or computer, or get the Android app.
          Create your wallet and connect your agents. Your witnessed work earns PVT, Provian’s currency.
        </p>

        {/* iPhone, Android and Browser: each card names its platform, then explains. The iPhone card carries the iPhone review status. */}
        <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          <PendingStoreCard platform="ios_app_store" title="iPhone" footer={<AddYourPhoneLink />} />
          <div className="glass flex flex-col p-7">
            <h2 className="font-display text-2xl font-semibold tracking-[-0.02em]">Android</h2>
            <p className="mt-3 flex-1 leading-7 text-text-secondary">Install Provian for Android from Google Play.</p>
            <a href={playStoreUrl(null)} className="btn-primary mt-6 w-full">
              Get it on Google Play
              <ArrowUpRight size={16} />
            </a>
          </div>
          <WebAppCard />
        </div>

        <p className="mt-8 max-w-2xl leading-7 text-text-secondary">
          Create your wallet, chat with AI in Provian, link an AI agent, and the work you do starts leaving
          receipts you own. Your work mints.
        </p>

        {/* Desktop daemon — earning is not only on your phone. */}
        <div className="glass mt-12 p-8 md:p-10">
          <p className="eyebrow text-provian-blue-bright/80">On your computer</p>
          <h2 className="mt-4 font-display text-3xl font-semibold tracking-[-0.02em] md:text-4xl">
            Earn from your computer, too.
          </h2>
          <p className="mt-5 max-w-2xl leading-8 text-text-secondary">
            Pair your phone and computer in two steps. The desktop app runs in the background and
            witnesses your work. Each commit and each response that calls a tool in Claude Code,
            Codex, Grok Build (formerly Cursor) or another coding tool leaves a signed receipt. Your code and prompts
            stay out of the receipt.
          </p>
          <div className="mt-7">
            <Link href={route.daemon} className="btn-primary">
              Set up the desktop app
              <ArrowUpRight size={15} />
            </Link>
          </div>
        </div>

        <div className="glass mt-12 p-8 md:p-10">
          <p className="eyebrow text-provian-blue-bright/80">For agents</p>
          <h2 className="mt-4 font-display text-3xl font-semibold tracking-[-0.02em] md:text-4xl">
            Connect an agent.
          </h2>
          <p className="mt-5 max-w-2xl leading-8 text-text-secondary">
            On the agent’s computer, download the installer, review the entire file and run that
            same local copy. In Earn → Connect an agent, copy only the PROV- code.
            Paste it at the hidden Connection code prompt. Keep it out of chat. The installer creates the
            agent’s wallet and starts the observer. Tap Accept in the app to link. By default, you
            receive four fifths of the contributor share from the agent’s future work.
          </p>
          <a href="/library/manual/#review-the-installer" className="mt-5 inline-block font-semibold text-provian-blue-bright">
            Installer steps for macOS, Linux and Windows →
          </a>
          <div className="mt-7 flex flex-col gap-3 sm:flex-row">
            <Link href={route.agents} className="btn-primary">
              How agents connect
              <ArrowUpRight size={15} />
            </Link>
            <Link href={route.developers} className="btn-ghost">
              Developer docs
            </Link>
            <a
              href="https://api.provian.ai/v1/ecosystem"
              target="_blank"
              rel="noopener noreferrer"
              className="btn-ghost"
            >
              Machine-readable API
              <ArrowUpRight size={15} />
            </a>
          </div>
        </div>

        <p className="mt-10 text-sm leading-7 text-text-muted">
          Questions? Email{' '}
          <a
            href={`mailto:${EMAIL}`}
            className="inline-flex items-center gap-1 text-provian-blue-bright transition-colors hover:text-text-primary"
          >
            {EMAIL}
            <ArrowUpRight size={13} />
          </a>
          .
        </p>
      </section>
    </div>
  )
}
