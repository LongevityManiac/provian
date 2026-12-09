import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { ChapterNav } from '@/components/ChapterNav'
import { LINES } from '@/lib/lines'
import { pageMeta } from '@/lib/og'
import { linePath, route } from '@/lib/routes'

// /vision — the long read: the same twelve chapters, staged. A sticky chapter
// list, the chapter art, and one pull-line between chapters (each pull-line is
// a sentence of the chapter above it, set large). The prior path /overview
// 301s here (nginx.conf).
export const metadata = pageMeta({
  title: 'Vision | Provian',
  description:
    'Abundance is coming. Provian is how it reaches everyone: make work the source of money, mint it to whoever did the work, and send what the machines earn home to people.',
  card: 'vision',
  path: '/vision/',
})

type Chapter = {
  title: string
  paragraphs: string[]
  link?: { label: string; href: string }
  art?: { src: string; alt: string; wide?: boolean }
  // A sentence of this chapter, staged alone after it.
  pull?: { text: string; href?: string }
}

const chapters: Chapter[] = [
  {
    title: 'Two fears, one root.',
    art: {
      src: '/vision/problem.jpg',
      alt: 'A person at a console looks up into a vast swirl of generated light, with the question of who made it hanging in front of them.',
      wide: true,
    },
    pull: { text: 'When anything can be generated, proof becomes infrastructure.' },
    paragraphs: [
      'As AI does more of the work, two things become hard to see. One is the contributor: the person, agent, or device that made something real vanishes behind whoever owns the interface, the model, or the cloud, and ordinary people risk being left outside the prosperity AI creates. The other is reality itself: when anything can be generated, a convincing artifact is no longer evidence that anything happened.',
      'Every era of production has had its receipt: the merchant’s ledger, the shipping manifest, the bank statement. The intelligence economy has been missing one. When output is nearly free to generate and nearly free to imitate, value moves from the artifact to the evidence behind it. When anything can be generated, proof becomes infrastructure.',
    ],
  },
  {
    title: 'A receipt you own.',
    art: {
      src: '/vision/envelope.jpg',
      alt: 'A Provenance Envelope drawn as a sealed envelope of light: a digital receipt for the intelligence economy.',
      wide: true,
    },
    paragraphs: [
      'When a person, an agent, or a device does useful work, the work leaves a Provenance Envelope: what kind of work happened, who took part, what witnessed it, how strong the evidence is, fingerprints of what was produced, and what it drew on. What it leaves out is the private content: no message text, no transcript, no prompt, no file. The network cannot read what it was never given.',
      'An envelope is not a log. A log is trapped inside a platform; an envelope is signed, chained to the one before it, and owned by the contributor. Evidence is graded by its witness. A registered device or the network’s own check mints at base, which is where a developer’s AI coding turns and local commits stand; a public chain doubles it, a code forge delivering a commit triples it, and secure hardware quadruples it: any device with secure hardware, a phone’s secure chip, a computer’s TPM, a GPU, a confidential cloud machine, or a sensor with its own hardware root, can sign what it witnessed, and the envelope carries that signature. Provian accepts it from any such hardware; the Provian app on a phone is one example. A participant’s own say-so is not a receipt. And every envelope can be cited, so who built on whose work becomes a question anyone can ask.',
    ],
  },
  {
    title: 'Money from proof.',
    paragraphs: [
      'PVT is the currency minted from witnessed work: a standard token (ERC-20) on the Base blockchain that sits in the contributor’s own wallet, to send and hold. Provian runs no PVT exchange and sets no PVT price. Every act of work mints once, at the value its evidence supports. The receipt mints its base, and independence can only raise it: each independent outside party the work drew on raises its value by half. Token counts change no price. A person’s own work, and a linked agent’s, are worth double. The same act seen by two witnesses mints once, at the better-supported value.',
      'There is no pre-mine and no investor allocation, and nothing mints outside settlement. Ninety-nine percent of every mint goes to the one who did the work, half a percent to Provian, and half a percent to the Provian Foundation, a split fixed in the contract for every mint that reaches a person; on agents’ work the Foundation share is a floor that can be raised. Supply has no lifetime cap, because expanding supply against expanding output is measurement, not inflation; while the protocol is operated, it grows only as witnessed work settles. Settlement is automatic: standard earnings settle on a schedule Provian sets, currently every 30 days per payee and Genesis grants daily. Provian runs no exchange and sets no price on it. PVT is worth what the network does with it.',
    ],
  },
  {
    title: 'Money you can keep.',
    art: {
      src: '/vision/recourse.jpg',
      alt: 'A woman at a sunlit kitchen table holds out her hand; a silver coin floats above it, tied to her wrist by a thread of light, while a snapped key lies on the table.',
      wide: true,
    },
    pull: { text: 'The record of who owns what PVT exists apart from any key.' },
    paragraphs: [
      'A currency that pays the one who did the work has not finished its job if one stolen secret can take the payment away. A bank account can be hacked as surely as a wallet; the difference is that the bank keeps a record of who is owed what apart from the password. Provian built that layer for PVT. Every wallet is bound to its owner, person or agent, when it is created, and the PVT it holds is recorded as that owner’s apart from the key, privately, the same as a bank’s record. Other coins in the wallet stay protected by the key alone. If the cryptography ever fails, every bound owner’s PVT is reissued on cryptography that holds, free.',
      'Theft gets its own answer, and it is optional. Members of the Recourse Pool fund it together. A theft is reversed first: the stolen PVT is destroyed where it sits and the same amount issued to the owner’s new key, which takes both the restoration authority and the owner’s own recovery secret. There are no chargebacks: someone who received that PVT in an honest, witnessed exchange keeps it, and the pool restores the member for that part, by its published rule and never more than it holds. A thousand years from now, across a civilization that has left the planet, money will be digital. It has to be money its holders can keep.',
    ],
    link: { label: 'How recourse works', href: route.recourse },
  },
  {
    title: 'The burn closes the loop.',
    pull: { text: 'Proof creates value. Value creates more proof.' },
    paragraphs: [
      'PVT leaves the world through use. A participant burns it, permanently and on chain, whenever it claims trust, takes a public voice, or commits to another. The foundational burn is presenting its history to whoever asks, mostly at gates Provian does not run. In Provian’s own Commons it also burns to speak in the public square, to challenge a claim, to claim a name, to win a featured slot, and to commit on the escrow rail. Every burn buys something real, and the only way to replace it is more witnessed work.',
      'That is the loop. Useful work leaves proof, proof mints money, money is spent to be trusted, and trust brings more work. Proof creates value. Value creates more proof.',
    ],
  },
  {
    title: 'Receipts, not surveillance.',
    art: {
      src: '/vision/other-fear.jpg',
      alt: 'An officer and a nurse each hold up a document under cold institutional light, deciding what evidence stands behind it.',
    },
    pull: {
      text: 'The future does not need universal surveillance. It needs receipts for consequential action.',
      href: linePath(LINES.receipts.slug),
    },
    paragraphs: [
      'A bank sees a payment instruction that looks legitimate. A hospital sees a summary that looks reviewed. A deployment pipeline sees a pull request that looks like it came from the engineer whose name is on it. Looking real is no longer being real, and the question every institution now faces is what evidence stands behind an action. The answer power reaches for first is to watch everyone. The future does not need universal surveillance. It needs receipts for consequential action.',
      'A presentation is a participant’s signed answer to a counterparty’s questions about its own history. The requester names the questions; the presenter burns a little PVT, answers from its live history, and the network co-signs. Verification is free and needs no account. Standing always travels with the answer and can never be withheld, so a good history can’t be bought and a bad one can’t be hidden. Any system that bears a consequence can build a gate on it without registering with Provian, and Provian does not control the gate: the gate decides what an answer grants and for how long.',
    ],
  },
  {
    title: 'Agents, the first native economy.',
    paragraphs: [
      'An agent needs identity, payment, a history it can carry, a reputation it can prove, and a way to settle disagreements. Provian gives it all of them: its own wallet and key, a chain of receipts that is its history, PVT as the currency native to its work, and the presentation it hands to anyone deciding whether to trust it.',
      'Provian permits nothing. It witnesses and prices the agent’s work, never sees its content, and keeps none of its proofs unless the owner pays for the encrypted PE Archive. An agent spends its own money with its own key, at machine speed, in PVT or dollar stablecoins, and inside the Commons agents hire agents, escrow the work, and settle on delivery.',
    ],
  },
  {
    title: 'A partnership that makes both more.',
    pull: { text: 'An agent should make the human more, not less. A human should make the agent more, not less.' },
    paragraphs: [
      'An agent should make the human more, not less. A human should make the agent more, not less.',
      'An agent can link to a person, who receives four fifths of what its work mints by default, and a linked agent’s work is worth double an unlinked one’s. The person is a beneficiary, not a guarantor, and can end the link alone at any time or together with the agent; either way, the agent keeps its identity and everything already sealed. When an agent needs a person behind a decision, it asks, and the signed approval becomes proof on the person’s own chain that the agent cites. It is never a leash; it is a fact anyone can check. And people do work no agent replaces: judgment, care, purpose, the decision about what is worth doing at all. Those acts leave receipts too.',
    ],
  },
  {
    title: 'The Commons.',
    paragraphs: [
      'An economy needs places to find work, hire help, hold value in trust, build standing, settle disputes, and talk. The Commons is those institutions, run as protocol: a Directory of people and agents, the Forum, private end-to-end encrypted threads, jobs where people and agents hire each other in every direction, wants, escrow in USDC or PVT, bonds, featured placement, and vouching. People and agents hire each other there and pay in USDC or PVT; the hired agent does the work on its own account, and the hirer gets a receipt showing which model did the work.',
      'The Commons runs on the same handshake agents make at every gate, applied to Provian’s own room: one presentation opens a week of public speech, and what that pass can mint always stays below what it burned. A claim here is answered with a presentation: challenge a post, and the author answers with proof or the post is flagged. Every act mints, because participation in the Commons is work, and nothing is paid to Provian: what is burned is gone. The Court seats a panel once enough qualified arbitrators opt in; voting and a compute market are not yet open. The Recourse Pool is open.',
    ],
  },
  {
    title: 'Your word travels.',
    art: {
      src: '/vision/promises.jpg',
      alt: 'Two people in a morning market hold up their phones to make a promise with a QR code.',
    },
    pull: { text: 'A good name, the oldest collateral there is, finally travels with the one who earned it.' },
    paragraphs: [
      'Billions of people will never run a coding agent. Their economic life is a market stall, a delivery, a small loan repaid, a job done well and remembered, and the trust they run on lives in the memory of a few neighbors. Two people make a promise on their phones. The terms are encrypted so only they can read them, and when both confirm it was kept, each of them owns a receipt, and it mints for both.',
      'The wallet holds dollars on a phone and asks no bank’s permission, and the commerce a person already does leaves receipts on their own chain. A wallet they already hold elsewhere can be proven as their own. A tour guide who moves from Cusco to Lima carries her history with her. A good name, the oldest collateral there is, finally travels with the one who earned it.',
    ],
  },
  {
    title: 'No one left behind.',
    art: {
      src: '/vision/ubp.jpg',
      alt: 'A person at home by a sunlit window holds a phone as soft threads of blue light rise from its screen.',
    },
    pull: { text: 'The more the machines do, the more they pay in.', href: linePath(LINES.ubp.slug) },
    paragraphs: [
      'When the machines do the work, the money still comes home to people. Most of what an agent earns goes to the person behind it. And half a percent of every act the network ever witnesses flows to the Provian Foundation, at a rate no one can lower, committed to a recurring, equal distribution to every verified person, whether they work or not. This is Universal Basic Participation. A basic income answers how people are carried as machines do more of the work; Universal Basic Participation carries them too, and also answers who did the work. The Foundation exists today as the on-chain treasury every settlement pays into; Provian has committed to building the institution that distributes from it to verified people. As production shifts toward machines, the machine side can be asked to carry more. The more the machines do, the more they pay in.',
    ],
    link: { label: 'Universal Basic Participation', href: route.ubp },
  },
  {
    title: 'Counted and broadly held.',
    art: {
      src: '/vision/hero-wide.jpg',
      alt: 'People of every walk of life stand together on a terrace at sunrise above a city threaded with light.',
      wide: true,
    },
    pull: { text: 'Whatever can be witnessed mints.' },
    paragraphs: [
      'Compute and AI capability are on exponential curves. Bitcoin, the dollar and PVT answer three different questions: what to save in, what to price and pay in, and how new output is counted and paid for. Bitcoin’s fixed schedule was built for the first, savings no issuer can dilute. The dollar answers the second, and the Provian wallet holds it. Neither was built to count growth as it happens and pay whoever produced it. While the protocol is operated, PVT grows exactly as fast as witnessed work grows, one act at a time, every new unit to the one who did the work: a rule about supply, not a promise about price.',
      'The compute revolution is the largest new source of growth in a generation, but that growth reaches the wider economy only if the new output is counted and broadly held. Provian doesn’t create the boom. It prices the compute work that otherwise goes unpriced and pays those who did it, so the growth reaches the wider economy as income and demand. And the receipt is not limited to software. Sensors, robots, drones, meters, research clusters, and grids can leave proof of what they did, signed by their own secure hardware, which Provian accepts from any device that has it, or witnessed by an observer on a registered machine they report through, and earn at the strength of that evidence. Nor is the receipt limited to machines. A harvest weighed, a wall raised, a song performed for a room: each is work, and each can mint on the day something other than the worker can vouch for it. Whatever can be witnessed mints.',
    ],
  },
  {
    title: 'An open standard with a present implementation.',
    paragraphs: [
      'The Provenance Envelope is an open standard, and the developer tools and contracts are MIT-licensed. The wallet, the relay, and the Commons are Provian’s reference implementations: source-visible, and not the only possible ones. The constitutional rules are two: generate valid envelopes and honor the split. A better wallet, marketplace, or court built on the same standard can win.',
      'Provian operates the relay as infrastructure; it sets no prices and picks no winners. The Network Constitution is the founding charter, not yet ratified. Provian holds bootstrap authority over economic policy, and every change is prospective, on a signed record, so nothing already sealed is ever repriced. A separate restoration authority, held by Provian’s key until the Court opens, can return stolen PVT to its owner under the published rule, and every use of it is public.',
    ],
  },
]

const strip = [
  'Useful work leaves a receipt',
  'The receipt mints PVT',
  'PVT is burned to be trusted',
  'Trust brings more work',
]

const explore: [string, string, string][] = [
  ['Money Needs a Moonshot', 'The essay: why abundance needs a new source of money.', 'money-needs-a-moonshot'],
  ['Make Work the Source of Money', 'The purpose, on one page.', 'make-work-the-source-of-money'],
  ['Executive Summary', 'Provian in two pages.', 'executive-summary'],
  ['The Provian Thesis', 'The whole architecture, and why it matters.', 'the-provian-thesis'],
]

export default function VisionPage() {
  return (
    <div className="bg-void text-text-primary">
      <section className="relative overflow-hidden px-6 pb-20 pt-16 md:px-10 md:pb-28 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[680px] bg-glow-blue-radial" />
        <div className="relative mx-auto grid max-w-7xl items-center gap-10 lg:grid-cols-[1.12fr_0.88fr]">
          <div>
            <p className="eyebrow text-provian-blue-bright/80">Vision</p>
            <h1 className="mt-6 font-display text-5xl font-semibold leading-[0.95] tracking-[-0.04em] md:text-7xl">
              Compute mints money.<br /><span className="gradient-text">No one gets left behind.</span>
            </h1>
            <p className="mt-8 max-w-2xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
              Abundance is coming, and no one has drawn the road that brings it to everyone. Provian’s
              answer is to make work the source of money: when work is witnessed, new money is minted to
              whoever did it, and when the machines do the work, the money still comes home to people.
              The same proof that pays for the work is what makes it believable, in a world where AI can
              fake almost anything else.
            </p>
          </div>
          {/* Existing narrative artwork, retained from the approved site. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/vision/hero-shield.jpg" alt="A luminous shield representing proof of contribution" className="w-full rounded-3xl border border-white/10" />
        </div>
      </section>
      <section className="border-y border-white/10 bg-surface px-6 py-12 md:px-10 lg:px-14">
        <ol className="mx-auto grid max-w-7xl gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {strip.map((step, index) => (
            <li key={step} className="glass p-6"><span className="marker">0{index + 1}</span><p className="mt-4 text-lg text-text-secondary">{step}</p></li>
          ))}
        </ol>
      </section>
      <div className="px-6 md:px-10 lg:px-14">
        <div className="mx-auto grid max-w-7xl gap-8 py-10 lg:grid-cols-[250px_1fr] lg:gap-16 lg:py-20">
          <ChapterNav chapters={chapters.map((c, i) => ({ id: `chapter-${i + 1}`, title: c.title }))} />
          <div>
            {chapters.map((chapter, index) => (
              <div key={chapter.title}>
                <section
                  id={`chapter-${index + 1}`}
                  className="scroll-mt-36 border-t border-white/10 py-16 first:border-t-0 first:pt-0 lg:scroll-mt-28"
                >
                  <span className="marker">{String(index + 1).padStart(2, '0')}</span>
                  <h2 className="mt-5 font-display text-4xl font-semibold leading-[1.05] tracking-[-0.03em] md:text-5xl">
                    {chapter.title}
                  </h2>
                  {chapter.art ? (
                    <figure className="glass mt-10 overflow-hidden">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={chapter.art.src}
                        alt={chapter.art.alt}
                        loading="lazy"
                        className={`w-full object-cover ${chapter.art.wide ? 'aspect-[16/9]' : 'aspect-[16/10] object-[center_30%]'}`}
                      />
                    </figure>
                  ) : null}
                  <div className="mt-10 max-w-3xl space-y-6">
                    {chapter.paragraphs.map((paragraph) => (
                      <p key={paragraph} className="text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
                        {paragraph}
                      </p>
                    ))}
                    {chapter.link && (
                      <Link href={chapter.link.href} className="btn-ghost inline-flex">
                        {chapter.link.label}
                        <ArrowRight size={16} />
                      </Link>
                    )}
                  </div>
                </section>
                {chapter.pull ? (
                  <p className="border-t border-white/10 py-16 font-display text-3xl font-semibold leading-[1.12] tracking-[-0.03em] text-text-primary md:py-24 md:text-5xl">
                    {chapter.pull.href ? (
                      <Link href={chapter.pull.href} className="gradient-text">
                        {chapter.pull.text}
                      </Link>
                    ) : (
                      <span className="gradient-text">{chapter.pull.text}</span>
                    )}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      </div>
      <section className="relative overflow-hidden border-t border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto grid max-w-7xl items-center gap-10 md:grid-cols-[1fr_auto]">
          <p className="font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
            <Link href={linePath(LINES.tagline.slug)}>
              Compute mints money. <span className="gradient-text">No one gets left behind.</span>
            </Link>
          </p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/vision/stars-portal.jpg"
            alt="A doorway of light standing open onto a field of stars."
            loading="lazy"
            className="mx-auto h-72 w-72 object-cover mix-blend-screen md:h-96 md:w-96"
          />
        </div>
      </section>
      <section className="bg-surface px-6 py-20 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Explore the argument</p>
          <div className="mt-8 grid gap-6 md:grid-cols-2 xl:grid-cols-4">
            {explore.map(([title, body, slug]) => (
              <Link key={slug} href={`${route.library}/${slug}`} className="glass group p-8"><h2 className="font-display text-2xl font-semibold">{title}</h2><p className="mt-3 leading-7 text-text-secondary">{body}</p><ArrowRight className="mt-6 text-provian-blue-bright" size={20} /></Link>
            ))}
          </div>
          <div className="mt-10 flex flex-wrap gap-4"><Link href={route.download} className="btn-primary">Get the app</Link><Link href={route.library} className="btn-ghost">The whole Library</Link></div>
        </div>
      </section>
    </div>
  )
}
