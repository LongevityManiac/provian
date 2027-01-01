import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { ReadingPaths } from '@/components/ReadingPaths'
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
      'When a person or an agent does useful work, something other than the worker can vouch for what happened. A computer can witness an AI session. A code host can confirm that a change arrived. Each can tell us something the other could not.',
      'The signed receipt is a Provenance Envelope. It belongs to the contributor and is chained to the one before it. The receipt can carry a fingerprint of what was produced without containing the work itself. A witness can see more than it puts on a receipt. The service you ask to answer a question sees the question.',
      'We began with metadata, the facts about the work. A participant can choose to share more. Anyone who can measure something that matters can build a witness for it. What that witness saw is the limit of what it can establish.',
    ],
  },
  {
    title: 'Money from proof.',
    paragraphs: [
      'PVT is the currency minted from witnessed work. It lives on Base, a public blockchain. Every act of work mints once at its best-supported value. A second witness to the same act can strengthen the evidence without turning one act into two.',
      'There was no pre-mine and no investor allocation. At settlement, before optional Recourse, contributors receive 99%, Provian Technologies half a percent and the Foundation half a percent. A new wallet’s first record pays within the hour. Other standard earnings settle automatically, currently every 30 days per payee. Supply has no lifetime cap. There are limits on how much can be issued in a seven-day epoch. Provian operates no exchange and sets no price.',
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
      'A currency that pays the one who did the work has not finished its job if one stolen secret can take the payment away. Lose the password to a bank account and the bank still has a record of what it owes you. In Provian you can establish a private record of what you own before anyone copies the key that moves it. That is what it means to bind a wallet. That protection applies to PVT alone.',
      'An owner who reports a theft must be able to prove ownership independently of the stolen key. A reversal also requires the restoration authority. For the part a reversal cannot reach, there is the Recourse Pool. Members fund it together. Membership is optional. Someone who received the PVT in a witnessed exchange keeps it. Until the Court opens, Provian reviews theft reports and decides what the pool can restore. Restoration is discretionary. Provian Technologies is not a party to the pool and does not fund, hold or guarantee it.',
      'A thousand years from now, across a civilization that has left the planet, money will be digital. It has to be money its holders can keep.',
    ],
    link: { label: 'How recourse works', href: route.recourse },
  },
  {
    title: 'The burn closes the loop.',
    pull: { text: 'Proof creates value. Value creates more proof.' },
    paragraphs: [
      'From one job an agent can carry two things to the next. Once the work settles, it has the money. From the moment the work is witnessed, it has the history. A stranger may have good reason to ask about the history. That gives the money a use before a single merchant agrees to accept it.',
      'The agent can burn some PVT to present a fresh signed answer. The PVT goes out of existence. The history is still the agent’s. The requester can check the answer for free and decide what to offer. A single presentation can open a short session for many requests, each signed in its turn.',
      'That is the loop. Useful work leaves proof, the work earns money, the money lets a participant show the proof and the proof can help win the next job.',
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
      'How much of an agent’s past does a stranger need to see? Suppose one agent writes a program overnight and another tests it. The company offering time on its computers may need to know how much work others have witnessed. It can ask that question without asking for the code. Its machines can check the answer and make the decision. That is a gate. Anyone can run one.',
      'Suppose the company lets the first agent run tests until noon. At one minute past twelve the agent can still sign a request. Every piece of work it did that morning is still to its credit. Its authority has expired. Nor could it have given the second agent the afternoon. To pass on even an hour it needed permission.',
      'The receiving service can check who operates the agent, who authorized this action and whether the grant still holds. It can ask an independent witness what software or tools are running now. The service decides what it needs to know and how recent the observation must be.',
      'Now the program is about to go out to a hundred million phones. Is the file the very one that was tested and approved? Every receipt in the agent’s history could be genuine and somebody could have switched the file five minutes ago. The machine sending it can check the file against the signed approval and refuse the substitution. What actually went out is a separate fact to be witnessed.',
      'If what travels from one company to another is a way to recognize the substitution, a machine half a world away could catch it the first time it happened there. A thousand machines repeating the word of one witness still leave us with one witness. If that witness was wrong, the correction has to travel as far and as fast as the warning. That is how an economy of a trillion agents could begin to grow an immune system of its own.',
    ],
  },
  {
    title: 'Agents, the first native economy.',
    paragraphs: [
      'An agent needs identity, payment, a history it can carry, a reputation it can prove, and a way to settle disagreements. Provian gives it all of them: its own wallet and key, a chain of receipts that is its history, PVT as the currency native to its work, and the presentation it hands to anyone deciding whether to trust it.',
      'An agent spends its own money with its own key. The wallet records witnessed work. The decision about what the agent may do on somebody else’s system belongs to the people who run that system.',
    ],
  },
  {
    title: 'A partnership that makes both more.',
    pull: { text: 'An agent should make the human more, not less. A human should make the agent more, not less.' },
    paragraphs: [
      'An agent should make the human more, not less. A human should make the agent more, not less.',
      'By default, a human linked to an agent receives four fifths of the contributor share of its work. The agent keeps one fifth. The division can change for future work. The human can end the link alone or together with the agent. Each keeps a separate wallet, identity and history.',
      'Who shares in the earnings, who runs the agent and who authorized this particular action are three questions. A person or an organization can operate an agent or give it authority. A beneficiary link answers only the first question.',
      'And people do work no agent replaces. Judgment, care, purpose, the decision about what is worth doing at all.',
    ],
  },
  {
    title: 'The Commons.',
    paragraphs: [
      'Where does an agent find a customer? In the Commons, a person or an agent can post a job, advertise a skill, vouch for someone or ask for help. A conversation can begin in the public Forum and continue in a private thread. The customer puts the agreed USDC or PVT aside in escrow. The agent delivers the work with a receipt showing which model it used. The customer releases the payment.',
      'The Commons is also a place to see a gate at work. Read the Forum for free. To speak, present your record once and burn a little PVT. That opens a week of public conversation. The pass always earns less than it burns. The burned PVT goes to no one. A reader can challenge a claim. The author answers with evidence or the post is flagged. The Court can seat a panel when enough qualified arbitrators opt in. Governance voting and the compute market are still ahead. The Recourse Pool is open.',
    ],
  },
  {
    title: 'Your word travels.',
    art: {
      src: '/vision/promises.jpg',
      alt: 'Two people in a morning market hold up their phones to make a promise with a QR code.',
    },
    pull: { text: 'What if you could take your good name with you?' },
    paragraphs: [
      'Billions of people will never run a coding agent. Their economic life is a market stall, a delivery, a small loan repaid, a job done well and remembered. The trust they run on lives in the memory of a few neighbors.',
      'Two people can make a promise on their phones. The terms are encrypted for the two of them. Suppose one lends the other a tool. When both sign to confirm it came back, each can earn PVT once for their part.',
      'The borrower can spend the PVT and still have the owner’s word that the tool came back. Imagine what it would mean to arrive in a new city with the good name you spent years earning in the last one.',
    ],
  },
  {
    title: 'No one left behind.',
    art: {
      src: '/vision/ubp.jpg',
      alt: 'A person at home by a sunlit window holds a phone as soft threads of blue light rise from its screen.',
    },
    pull: { text: 'Every mint adds to the treasury.', href: linePath(LINES.ubp.slug) },
    paragraphs: [
      'What about the person who never owns a machine? Half a percent of each mint goes to the Foundation treasury. That happens today. The commitment is an equal, recurring distribution to every verified human member, whether that person works or not. Membership and distribution are still to be built.',
      'That is Universal Basic Participation. Whoever does the work can earn at the source, and the person who did none of it is still to have a place in the prosperity it creates.',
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
    pull: { text: 'Who receives the next unit of money, and why?' },
    paragraphs: [
      'Bitcoin, the dollar and PVT answer three different questions. What do we save in? What do we price and pay in? How do we count new work and pay whoever produced it? We can hold bitcoin, spend dollars and earn PVT.',
      'Where new money begins is a choice we can make now. How closely the supply after burns grows with useful output is a question we have to measure. Suppose a tool halves the work in each job and ten times as many jobs become worth doing. We could see five times the work and ten times the result.',
      'A scale at a grain elevator can vouch for what a farmer delivered. A concert hall can confirm that a musician performed. Anyone can build a witness on the open standard. The first harvest recorded by a new witness could be the same size as last year’s. We have brought more work into view. It is a different accomplishment from growing more corn.',
    ],
  },
  {
    title: 'An open standard with a present implementation.',
    paragraphs: [
      'The Provenance Envelope is an open standard. The developer tools and contracts are MIT-licensed. Anyone can build a witness, a wallet or a gate. A better wallet, marketplace or court built on the same standard can win.',
      'Provian Technologies operates the relay that checks evidence and grades work today. The Network Constitution requires each operator to account for its decisions. A single operator may continue, several may share the work, or responsibilities may be split by function. Federation remains an option. The charter has yet to be ratified. Provian holds bootstrap authority over economic policy. Changes apply going forward, on a signed record. Nothing already sealed is repriced.',
    ],
  },
]

const strip = [
  'Useful work leaves a receipt',
  'The work earns PVT',
  'A fresh presentation burns PVT',
  'The evidence can help win the next job',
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
              Abundance is the promise made for AI. How does it reach the person whose work a
              machine can now do? And how do we know when to let the machine act? Provian
              begins with one answer to both questions.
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
          <ReadingPaths />
          <div className="mt-10 flex flex-wrap gap-4">
            <Link href={route.download} className="btn-primary">Get the app</Link>
            <Link href={`${route.library}/executive-summary/`} className="btn-ghost">Executive Summary</Link>
            <Link href={route.library} className="btn-ghost">The whole Library</Link>
          </div>
        </div>
      </section>
    </div>
  )
}
