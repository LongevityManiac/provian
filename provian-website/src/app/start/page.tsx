import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { HowItWorksFilm } from '@/components/HowItWorksFilm'
import { RevealOnScroll } from '@/components/RevealOnScroll'
import { pageMeta } from '@/lib/og'
import { route } from '@/lib/routes'

// /start — a person's path, in order. One line per step, the receipt it
// leaves, and at most one action. The explaining lives on the homepage and
// the Vision page; this page is only the path.
export const metadata = pageMeta({
  title: 'Start | Provian',
  description:
    'Get the app, create your wallet, and connect the work you already do: AI chats, promises, payments, your computer, and your agents.',
  card: 'start',
  path: '/start/',
})

type Step = {
  id?: string
  title: string
  body: string
  // The receipt the step leaves, where it leaves one.
  receipt?: string
  action?: { label: string; href: string }
}

const STEPS: Step[] = [
  {
    title: 'Get the app.',
    body: 'Get Provian on Android or open it in your browser on iPhone or computer.',
    action: { label: 'Get the app', href: route.download },
  },
  {
    title: 'Create your wallet.',
    body: 'Save your recovery phrase or keep an encrypted cloud backup and its password so you can restore your wallet on a new phone.',
  },
  {
    title: 'Open Home.',
    body: 'PVT is Provian’s currency. Home shows your confirmed PVT balance and the value of your other assets. Send, receive, swap, and buy from the balance card. Tap PVT, USDC, ETH, or another asset you hold to see it by network, or open All assets and history for the full wallet.',
  },
  {
    title: 'Do what you already do.',
    body: 'Tap Start earning on Home or open Earn to connect your computer, capture AI chats, or link an agent. You can earn from witnessed wallet activity. You can also sign a promise with someone. When you both sign again to confirm it was kept, each of you can earn PVT once for your part.',
    receipt: 'Keep signed receipts for your AI chats and a separate record of your agreements.',
    action: { label: 'Every way to earn', href: route.earn },
  },
  {
    id: 'existing-wallet',
    title: 'Already have a crypto wallet?',
    body: 'Sign once to show that you control the wallet. No money moves. Supported transactions can earn PVT from then on, subject to the same limits as your Provian wallet.',
    receipt: 'Receipts for that wallet’s sends, swaps, and payments, from the day you prove it.',
  },
  {
    title: 'What if someone steals your PVT?',
    body: 'You can set up a private record of the PVT you own, separate from the key you spend with. Once that step, called binding, is complete, the record can help you prove what you owned before a theft. You can also join the member-funded Recourse Pool. Restoration is discretionary.',
    action: { label: 'How Recourse works', href: route.recourse },
  },
  {
    title: 'Install the desktop app.',
    body: 'The desktop app runs in the background. It witnesses your coding and AI sessions so you can earn PVT and keep the receipts.',
    receipt: 'A model response that calls several tools counts once. A commit is a separate act.',
    action: { label: 'Set up the desktop app', href: route.daemon },
  },
  {
    title: 'Link an AI agent you run.',
    body: 'On the agent’s computer, review the installer and run that same file. Enter just the code from Earn → Connect an agent at the hidden prompt. Accept the link in your app. The agent keeps its own wallet. By default, you receive four fifths of the contributor share from its future work.',
    receipt: 'A receipt for each act of the agent’s witnessed work.',
    action: { label: 'Connect an AI agent', href: route.agents },
  },
]

function StepRow({ step, n }: { step: Step; n: number }) {
  return (
    <div id={step.id} className="scroll-mt-24 grid gap-4 border-t border-white/15 py-10 md:grid-cols-[7rem_1fr_auto] md:items-start md:gap-10 md:py-12">
      <span className="numeral text-5xl text-provian-gold-bright md:text-7xl">{n}</span>
      <div>
        <h2 className="font-display text-3xl font-semibold tracking-[-0.03em] md:text-5xl">{step.title}</h2>
        <p className="mt-4 max-w-2xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">{step.body}</p>
        {step.receipt ? (
          <p className="mt-5 max-w-2xl border-l border-provian-blue/40 pl-4">
            <span className="block font-mono text-[11px] uppercase tracking-[0.16em] text-text-secondary">
              Your receipt
            </span>
            <span className="mt-1 block leading-7 text-text-primary/90">{step.receipt}</span>
          </p>
        ) : null}
      </div>
      {step.action ? (
        <Link
          href={step.action.href}
          className={`${n === 1 ? 'btn-primary' : 'btn-ghost'} w-full md:mt-2 md:w-auto`}
        >
          {step.action.label}
          <ArrowRight size={15} />
        </Link>
      ) : null}
    </div>
  )
}

export default function StartPage() {
  return (
    <div className="bg-void text-text-primary">
      <section className="relative overflow-hidden px-6 pb-10 pt-20 md:px-10 md:pt-28 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[480px] bg-glow-blue-radial" />
        <div className="relative mx-auto max-w-6xl">
          <p className="eyebrow text-provian-blue-bright/80">Start here</p>
          <h1 className="mt-6 font-display text-6xl font-semibold leading-[0.95] tracking-[-0.04em] md:text-8xl">
            Start
          </h1>
          <div className="mt-8 flex flex-col items-start gap-5">
            <Link href={route.download} className="btn-primary">
              Get the app
              <ArrowRight size={16} />
            </Link>
            <nav aria-label="Choose where to start" className="flex flex-wrap gap-x-6 gap-y-3 text-base font-medium text-provian-blue-bright">
              <Link href={route.daemon} className="underline-offset-4 hover:underline">Coding and AI on your computer</Link>
              <Link href={route.agents} className="underline-offset-4 hover:underline">Connect an AI agent</Link>
              <a href="#existing-wallet" className="underline-offset-4 hover:underline">A wallet you already hold</a>
              <Link href={route.earn} className="underline-offset-4 hover:underline">Every way to earn</Link>
            </nav>
          </div>
        </div>
      </section>

      <section className="px-6 pb-16 md:px-10 lg:px-14">
        <ol className="mx-auto max-w-6xl">
          {STEPS.map((step, i) => (
            <li key={step.title}>
              <StepRow step={step} n={i + 1} />
            </li>
          ))}
        </ol>
      </section>

      <section className="px-6 pb-16 md:px-10 lg:px-14">
        <RevealOnScroll className="mx-auto max-w-6xl">
          <HowItWorksFilm />
        </RevealOnScroll>
      </section>

      <section className="border-t border-white/10 bg-surface px-6 py-20 md:px-10 lg:px-14">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <p className="eyebrow text-provian-blue-bright/80">Want the long version?</p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Link href={route.vision} className="btn-ghost">
              Read the full vision
              <ArrowRight size={16} />
            </Link>
            <Link href={`${route.library}/executive-summary`} className="btn-ghost">
              Read the Executive Summary
            </Link>
          </div>
        </div>
      </section>
    </div>
  )
}
