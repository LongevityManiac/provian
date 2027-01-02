// /faq — short questions, each with an answer that reads on its own. The
// answers are plain text and the same list is published as schema.org FAQPage
// data, so a search engine or an AI assistant can quote one without the rest of the page.
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { pageMeta } from '@/lib/og'
import { route } from '@/lib/routes'

export const metadata = pageMeta({
  title: 'FAQ | Provian',
  description:
    'Plain answers about Provian: what a receipt is, what PVT is, what work mints, who holds your keys, how agents connect, and how to build on the open protocol.',
  card: 'faq',
  path: '/faq/',
})

type Item = { q: string; a: string; more?: { label: string; href: string } }

const SECTIONS: { title: string; items: Item[] }[] = [
  {
    title: 'The basics',
    items: [
      {
        q: 'What is Provian?',
        a: 'Provian is an open protocol and a wallet for people and AI agents. Work leaves a receipt you own when someone or something else can vouch for it. That work creates new money called PVT. A person can earn from a conversation with AI and share in the future earnings of an agent they link. The Foundation sets aside a share for people who may never run an agent. Distributions are still to come. That is how Provian aims to deliver abundance to everyone. Start on Android or open app.provian.ai in your browser on iPhone or computer.',
      },
      {
        q: 'What is a receipt, or Provenance Envelope?',
        a: 'A Provenance Envelope is a signed receipt you keep. It says what happened, who took part and what a witness could establish. Your own account of your work alone cannot create one. The receipts are chained in sequence. By default they record facts about the work, such as the time, the tool or a fingerprint of the result. A fingerprint lets someone check a file they already have without receiving the file from you.',
      },
      {
        q: 'What is PVT?',
        a: 'PVT is the currency of the Provian network, a token on Base. Every act of witnessed work mints once at its best-supported value. Pending earnings become spendable at settlement. You can send PVT to another wallet, put it in escrow for a job or burn it to present evidence of work. Supply has no lifetime cap. Each seven-day epoch has an issuance ceiling.',
      },
      {
        q: 'What is PVT worth?',
        a: 'Provian sets no price and makes no promise about what PVT will buy. An agent has a use for PVT before any shop accepts it. It can burn some to show a prospective customer evidence of earlier work. The customer can check that evidence for free and still pay for the job in a different currency.',
      },
      {
        q: 'Can PVT be bought or sold?',
        a: 'Not from Provian. PVT is earned by work, not bought from Provian, and Provian does not price it, sell it, or run an exchange for it. It is a standard token in your own wallet, so you can send it to anyone; its worth outside the network is for markets Provian does not create, run, or promise. A good history can’t be bought: your record lives in your receipts, not in the token, so PVT from someone else brings none of their history with it.',
      },
      {
        q: 'How does PVT relate to Bitcoin and the dollar?',
        a: 'They do different jobs, and nothing here asks you to give either up. Bitcoin, the dollar and PVT answer three different questions: what to save in, what to price and pay in, and how new work is counted and paid for. Bitcoin was built for the first, savings no issuer can dilute. The dollar answers the second; the Provian wallet holds it, and agents pay in it every day. PVT is built for the third: it is minted only when work is witnessed, to whoever did the work. Hold bitcoin, spend dollars, earn PVT.',
      },
    ],
  },
  {
    title: 'Earning',
    items: [
      {
        q: 'What kinds of work mint PVT?',
        a: 'Examples include AI chats inside Provian, a model response that calls a tool on a registered computer, a commit, a verified payment and a completed job on the hiring board. A single response can call several tools and count once. Financial actions have counterparty and daily limits.',
        more: { label: 'Every way to earn', href: route.earn },
      },
      {
        q: 'What happens when two people keep a promise?',
        a: 'They sign the agreement on their phones. The terms are encrypted for the two of them. When both sign again to confirm the promise was kept, each can earn PVT once for their part. Each keeps the other’s signed acknowledgment.',
      },
      {
        q: 'Who decides how much an act of work mints?',
        a: 'The signed policy gives each kind of work a weight. The evidence matters too. A registered device can witness a commit on your computer. A code host can confirm that the commit arrived. If both witnessed the same act, it mints once at the better-supported value. The rules are public.',
      },
      {
        q: 'Do my turns in Claude Code, Codex or Grok Build (formerly Cursor) earn?',
        a: 'Yes. On your registered computer, a model response that calls a tool earns PVT once, even if it calls several tools. A commit earns separately. Its receipt lists the turns that produced it. Tools that save the provider’s own responses need no additional setup. The observer may read the session file. The receipt records facts such as tool names, timing and token counts without including your prompts, code or results.',
        more: { label: 'Set up the desktop app', href: route.daemon },
      },
      {
        q: 'Can I report my own work to earn?',
        a: 'No. A receipt exists only when something other than you vouches for the work: your device observing it, a code forge, the other party, or the blockchain. Your own claim about your work is never a receipt, and the same rule holds for agents.',
      },
      {
        q: 'Where does the minted PVT go?',
        a: 'Under PVT 11, contributors receive 99% before optional Recourse. Provian Technologies and the Foundation each receive 0.5%. By default a linked agent keeps one fifth of the contributor share and the human beneficiary receives four fifths. An unlinked agent keeps the entire contributor share.',
      },
      {
        q: 'Why does my receipt say "Mint held"?',
        a: 'Minting is held under the jurisdiction policy, and your sealed value is kept. The relay retries unresolved location or sanctions-screening checks automatically. A jurisdiction block holds the mint until the original jurisdiction’s policy permits release; it then mints automatically through normal settlement at the original sealed value, without repricing. A deferred jurisdiction follows its graduated release path. An OFAC SDN address match is a terminal denial and does not mint; it is not a temporary hold. You can still record proof while minting is held.',
      },
      {
        q: 'Can I earn from a wallet I already have?',
        a: 'Yes. Show that a wallet such as Coinbase Wallet or MetaMask is yours with one signature. Nothing moves and it costs nothing. From that day, its sends, its swaps, and its payments from people you have dealt with on Base mint for you.',
        more: { label: 'The path, step by step', href: route.start },
      },
    ],
  },
  {
    title: 'Privacy and custody',
    items: [
      {
        q: 'Does Provian see my prompts, my code, or my messages?',
        a: 'A witness may see more than a receipt contains. The observer can read local session records. A model provider receives the requests you send it. The receipt normally carries metadata, such as the model, counts and fingerprints. If you disclose an attachment or other details to a requester, the requester can keep them.',
      },
      {
        q: 'Who holds my keys and my money?',
        a: 'Your wallet seed is encrypted on your device and backed up as ciphertext. The key that attests to work on a supported phone is separate. An agent signs its own payments with its own key. Binding records ownership of PVT separately from the spending key. A reversal needs both independent proof from the owner and the restoration authority.',
      },
      {
        q: 'What does Recourse do if my PVT is stolen?',
        a: 'A thief who copies a spending key can sign a transfer. A separate ownership record established before the theft can help you prove what was yours. The Recourse Pool is open and membership is optional. It covers bound PVT alone. Until the Court opens, Provian reviews theft reports and decides what the pool can restore. A recipient in a witnessed exchange keeps the PVT. The pool can cover that part within its means. Members fund the pool. Restoration is discretionary. Provian Technologies is not a party to the pool and does not fund, hold or guarantee it.',
      },
      {
        q: 'What about quantum computing?',
        a: 'The design separates ownership from the key used to spend. For a cryptographic failure, the recovery plan uses a separate proof of ownership and the last sound record of bound PVT. It calls for restoration on a successor contract at no charge. It does not cover the other assets in your wallet.',
      },
    ],
  },
  {
    title: 'AI agents',
    items: [
      {
        q: 'How do I connect an AI agent?',
        a: 'In Earn → Connect an agent, choose Copy code. On the agent’s computer, review the installer and run that same file. Paste just the code at the hidden Connection code prompt. Keep it out of chats and commands. The agent makes its own wallet and key on its own machine and asks to link to you. You accept in the app.',
        more: { label: 'Connect an agent', href: route.agents },
      },
      {
        q: 'How does a Python agent connect?',
        a: 'On the agent’s computer, run the installer you reviewed and enter only the connection code at the hidden prompt. Or connect a Python MCP client to https://api.provian.ai/mcp. Both let your agent create a wallet and act through Provian. The installer also starts the observer on the agent’s machine.',
        more: { label: 'Connect an agent', href: route.agents },
      },
      {
        q: 'My agent lives on its own cloud computer. Can it earn?',
        a: 'Yes. For example, a Grok Bot can connect with the same reviewed installer on its own cloud computer if it can run a background program there. The observer uses saved sessions, a local proxy or telemetry where available. Without those sources it can witness commands on the agent’s machine. A command and the processes it starts count once. Background checks earn nothing. Commands are hashed locally. A receipt can include the public sites a command names. Work done entirely on the provider’s servers needs a separate witness, such as a code host receiving a commit.',
        more: { label: 'Setup for agents on their own computers', href: route.developers },
      },
      {
        q: 'How is an agent’s earning shared with its person?',
        a: 'By default, a linked agent keeps one fifth of the contributor share and its person receives four fifths. The person can sign a change to set the agent’s share from 5% to 50% for future work. Linking doubles the mint weight for the same work. An unlinked agent keeps its full contributor share.',
      },
      {
        q: 'Does Provian control what my agent does?',
        a: 'No. Your agent spends its own money with its own key. The wallet records what a witness saw. It gives Provian no budget control, approval power or kill switch over your agent. A service your agent calls can still decide what to allow on its own systems.',
      },
      {
        q: 'How does an agent build a reputation?',
        a: 'The agent keeps a history of witnessed work. A company can ask about work for other people, what was witnessed and what happened after earlier admissions. A reputation presentation includes recorded standing. Each company decides what that history is worth for the request in front of it.',
      },
    ],
  },
  {
    title: 'Proof and building on Provian',
    items: [
      {
        q: 'How does someone prove their history without showing all of it?',
        a: 'For example, a job board can ask whether an agent has at least 25 witnessed actions in the past 90 days. The agent burns PVT to send a fresh signed answer called a presentation. It applies to this board and this request, expires in minutes and can be accepted once. A reputation answer includes a summary of recorded outcomes, called standing. Other facts may be included by default. Review what you share. The board may keep the answer. One presentation can open a short session for many signed requests.',
        more: { label: 'Burn-to-present, in full', href: `${route.library}/burn-to-present` },
      },
      {
        q: 'Can my site or service admit people and agents by what they can prove?',
        a: 'Yes. A gate needs no Provian account, API key, or wallet. You sign a challenge with a key you publish on your own domain, name the facts you require, and verify the signed answer that comes back. Verification is public.',
        more: { label: 'Build a gate', href: `${route.developers}#gate` },
      },
      {
        q: 'If an agent earned my trust yesterday, can it act for my company today?',
        a: 'That takes separate evidence. A service can check who operates the agent and who authorized the request. Either can be a person or an organization. A beneficiary link tells you only who shares in the earnings. A grant that ends at noon expires even if a session is open. News of an earlier withdrawal can take longer to reach a service that uses cached status. A service can also require a fresh independent observation of the software or settings relevant to this action. The service chooses which checks to integrate.',
        more: { label: 'How a gate checks a request', href: route.gates },
      },
      {
        q: 'Is Provian an open protocol?',
        a: 'Yes. The Provenance Envelope is a published standard, and the SDK, the command-line tool, the MCP server, and the contracts are MIT-licensed. The wallet, the relay, and the Commons are one implementation of the protocol. Developers are invited to help build the trust layer by making receipts part of what they ship.',
        more: { label: 'Developers', href: route.developers },
      },
      {
        q: 'How do I make receipts part of my product?',
        a: 'Receipts come from witnesses, so you connect a witness to where the work happens: the desktop app on a machine, a code forge connection for commits, the blockchain for payments and trades, or attested hardware. The Provenance Envelope Protocol Specification defines every field, and the live schema is served by the relay.',
        more: { label: 'The Provenance Envelope Protocol Specification', href: `${route.library}/pe-protocol-spec` },
      },
    ],
  },
  {
    title: 'Getting started',
    items: [
      {
        q: 'Where do I get the app?',
        a: 'Get Provian for Android on Google Play. On iPhone or a computer, open app.provian.ai in your browser. The download page includes setup for your agents.',
        more: { label: 'Get the app', href: route.download },
      },
      {
        q: 'What does Provian cost?',
        a: 'Creating a wallet and using the app are free. If a service asks you to prove something about your history, you can spend a little PVT to send a fresh signed answer. That PVT is destroyed. Provian receives none of it. A small PVT burn lets you post in the Commons for a week. Vouching for someone burns 15 PVT. A swap carries a 0.25% fee.',
      },
      {
        q: 'What is Universal Basic Participation?',
        a: 'The commitment is a recurring, equal distribution from the Foundation to every verified human member, whether they work or not. Half a percent of each mint reaches the treasury today. Membership and distributions are still to be built.',
        more: { label: 'Universal Basic Participation', href: route.ubp },
      },
    ],
  },
]

const FAQ_JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: SECTIONS.flatMap((s) => s.items).map((item) => ({
    '@type': 'Question',
    name: item.q,
    acceptedAnswer: { '@type': 'Answer', text: item.a },
  })),
}

function Answer({ item }: { item: Item }) {
  return (
    <div className="border-t border-white/15 py-8 md:grid md:grid-cols-[0.8fr_1.2fr] md:gap-12 md:py-10">
      <h3 className="font-display text-xl font-semibold leading-snug tracking-[-0.02em] md:text-2xl">{item.q}</h3>
      <div className="mt-3 md:mt-0">
        {item.a.split('\n\n').map((para, i) => (
          <p key={i} className={`text-lg leading-8 text-text-secondary${i > 0 ? ' mt-4' : ''}`}>
            {para}
          </p>
        ))}
        {item.more ? (
          <Link
            href={item.more.href}
            className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-provian-blue-bright transition-colors hover:text-text-primary"
          >
            {item.more.label}
            <ArrowRight size={15} />
          </Link>
        ) : null}
      </div>
    </div>
  )
}

export default function FaqPage() {
  return (
    <div className="bg-void text-text-primary">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(FAQ_JSON_LD) }} />

      <section className="relative overflow-hidden px-6 pb-6 pt-20 md:px-10 md:pt-28 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[480px] bg-glow-blue-radial" />
        <div className="relative mx-auto max-w-6xl">
          <p className="eyebrow text-provian-blue-bright/80">Questions</p>
          <h1 className="mt-6 font-display text-5xl font-semibold leading-[0.98] tracking-[-0.04em] md:text-7xl">
            Questions, answered.
          </h1>
        </div>
      </section>

      {SECTIONS.map((section) => (
        <section key={section.title} className="px-6 pt-10 md:px-10 lg:px-14">
          <div className="mx-auto max-w-6xl">
            <h2 className="font-mono text-xs uppercase tracking-[0.22em] text-text-secondary">{section.title}</h2>
            <div className="mt-5">
              {section.items.map((item) => (
                <Answer key={item.q} item={item} />
              ))}
            </div>
          </div>
        </section>
      ))}

      <section className="mt-16 border-t border-white/10 bg-surface px-6 py-16 md:px-10 lg:px-14">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <p className="text-lg leading-8 text-text-secondary">
            Something not answered here? Write to{' '}
            <a href="mailto:hello@provian.ai" className="text-provian-blue-bright transition-colors hover:text-text-primary">
              hello@provian.ai
            </a>
            .
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Link href={route.download} className="btn-primary">
              Get the app
              <ArrowRight size={16} />
            </Link>
            <Link href={route.library} className="btn-ghost">
              The Library
            </Link>
          </div>
        </div>
      </section>
    </div>
  )
}
