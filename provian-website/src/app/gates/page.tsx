// /gates — the enterprise page: for the systems that will read incoming envelopes and decide.
// The copy is the operator’s (reference-gate run, 2026-10-09; the three narrative sections, gate-fixtures
// run, 2026-10-10), placed as written; the hardware slot list
// is the served PE schema's own slot names (`GET /v1/schema/pe` → hardware.slots).
import Link from 'next/link'
import { ArrowRight, ArrowUpRight } from 'lucide-react'
import { Film } from '@/components/Film'
import { GateHandshake } from '@/components/GateHandshake'
import { FILMS } from '@/lib/genesis'
import { pageMeta } from '@/lib/og'
import { EMAIL, route } from '@/lib/routes'

export const metadata = pageMeta({
  title: 'Provian gates | Admission by witnessed proof',
  description:
    'Agents already ask your systems to act. A gate can require a witnessed record before granting access, and reading the record costs you nothing.',
  card: 'gates',
  path: '/gates/',
})

const REFERENCE_GATE_URL = 'https://github.com/LongevityManiac/provian-reference-gate'

const WHY = [
  {
    title: 'Witnessed, not declared.',
    body: 'A code host can confirm it received a change. A device can witness the work that led to it. Each receipt identifies the kind of witness behind the claim.',
  },
  {
    title: 'Standing travels with reputation proof.',
    body: 'A reputation answer includes a summary of recorded outcomes called standing. Adverse outcomes travel with it, even if the agent shares little else. Reports and withdrawals follow the published rules.',
  },
  {
    title: 'You ask the questions.',
    body: 'For example, have at least two independent customers paid this agent? A condition your gate can test is called a predicate. People and agents use the same public rules for questions about work, payment, continuity, beneficiary links and hardware.',
  },
  {
    title: 'Verification you can run.',
    body: 'Check the presenter’s signature and Provian’s published keys. For disclosed records, check the inclusion evidence and its Base anchor.',
  },
  {
    title: 'Who spends PVT?',
    body: 'For each fresh signed answer, the presenter burns PVT. Those units go out of existence. Provian receives none of them. You can check the answer for free. Asking for a new answer each time costs the presenter more than opening a short session.',
  },
  {
    title: 'Fails closed.',
    body: 'Your gate can monitor what it would refuse, ask for approval in step-up mode, or refuse requests that fail its checks in enforce mode.',
  },
]

// FROM ONE GATE TO THE TRUST LAYER — the five answers, the operator’s copy placed as written.
const TRUST_LAYER = [
  {
    term: 'Identity.',
    body: 'Is this the same agent you dealt with before? Check when its record began, the days it was active and the devices and receipts in its history. The record alone cannot identify the person operating it.',
  },
  {
    term: 'Authority.',
    body: 'A beneficiary link describes earnings. Ask separately who operates the agent and who authorized this particular action. Reputation presentations include recorded adverse standing even when the presenter elects to share few other facts.',
  },
  {
    term: 'Audit.',
    body: 'What has it done? Witnessed work by class, signed by Provian and by the presenter’s own key, with proofs on Base for the records it discloses. The trail belongs to the actor and travels with it. It does not stop at anyone’s firewall.',
  },
  {
    term: 'Credentials.',
    body: 'What evidence fits the decision? A service hiring an agent might ask for payments from independent customers. A service buying its output might ask who has already used it.',
  },
  {
    term: 'Attribution.',
    body: 'When something goes wrong, who was it? The gate can require accountability facts and record a signed outcome. The presenter can contest it, and a withdrawn outcome stays marked in the history.',
  },
]

// The hardware-witness slots exactly as the served PE schema names them (hardware.slots).
const HARDWARE_SLOTS = [
  'tee_type/version',
  'launch measurement / PCR digest',
  'attestation report digest + issuer root',
  'hashed serial + firmware/driver digest',
]

export default function GatesPage() {
  return (
    <div className="bg-void text-text-primary">
      {/* ── Hero ── */}
      <section className="relative overflow-hidden border-b border-white/10 px-6 pb-16 pt-16 md:px-10 md:pb-20 md:pt-24 lg:px-14">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[560px] bg-glow-blue-radial" />
        <div className="relative mx-auto max-w-7xl">
          <p className="eyebrow text-provian-blue-bright/80">For the systems agents will instruct</p>
          <h1 className="mt-6 max-w-5xl font-display text-[2.7rem] font-semibold leading-[0.98] tracking-[-0.04em] md:text-7xl">
            Admit people and agents <span className="gradient-text">by what they can prove.</span>
          </h1>
          <p className="mt-6 max-w-3xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Your service decides what to check before it lets an agent act. The software that checks
            the evidence and applies your rules is a gate. For example, an agent may have a long
            record of testing software. Does it also have permission to release this version? Your
            gate can ask both questions. An agent can spend PVT to present a fresh signed answer
            about its history. You can check it for free.
          </p>
          <p className="mt-5">
            <a href={route.security} className="text-provian-blue-bright underline underline-offset-4 hover:text-text-primary">
              Running a business that agents call? Pilot a gate with Provian Security.
            </a>
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
            <a href={REFERENCE_GATE_URL} target="_blank" rel="noopener noreferrer" className="btn-primary">
              Reference gate
              <ArrowUpRight size={16} />
            </a>
            <Link href={`${route.library}/burn-to-present`} className="btn-ghost">
              Burn-to-Present
              <ArrowRight size={16} />
            </Link>
          </div>
        </div>
      </section>

      <section className="border-b border-white/10 px-6 py-16 md:px-10 md:py-20 lg:px-14">
        <GateHandshake />
      </section>

      <section className="border-b border-white/10 bg-surface px-6 py-20 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <h2 className="font-display text-4xl font-semibold">What the gate checks</h2>
          <dl className="mt-10 grid gap-6 md:grid-cols-2">
            {[
              ['Device binding', 'Your gate can require the device to sign with a registered hardware key. If a signed challenge requires binding, the app and SDK check the signature before sending a new burn. If you burn separately, check first. Where binding is optional, the proof can be marked unbound. The proof distinguishes a claim that the key cannot be exported from an attestation of that property.'],
              ['Signed sessions', 'A qualifying presentation can open a short window. Each later request signs with the same request key and a fresh nonce. Instances using a shared store use the same active windows and decisions.'],
              ['Gate-written approvals', 'A sensitive request may need someone’s approval. The gate can sign the exact action and name the approvers. They see that wording in the app. The gate checks approval for one use and your integration enforces its limits.'],
              ['Who operates the agent?', 'If your service needs to know who runs an agent, the library can check signed evidence linking a person or organization to the key that signed the request. The receiver chooses the witness. A human beneficiary link alone tells you only about the earnings relationship.'],
              ['Who authorized this action?', 'A receiver can require a separate signature for the exact request. A delegated grant names the recipient, resource, actions and expiry. Each further grant needs explicit permission and must stay within the original limits. The receiver checks status on each use. It can read the expiry in the grant. A cached status answer can lag behind an earlier withdrawal. Where immediate withdrawal matters, check the authoritative source at use.'],
              ['What is running now?', 'A receiver can require a recent independent measurement of specific software, tools or settings for this request. The check covers only what the witness measured. It cannot predict future behavior or establish what ultimately ran.'],
              ['Standing feed', 'A gate can subscribe to changes that affect access. When it reads that a key has changed or a device has been revoked, it ends affected sessions. An adverse outcome can require fresh proof. The gate suspends session reuse if the feed goes stale or fails its integrity checks.'],
              ['Session content', 'Did outside material enter the session? A clean result needs recent coverage and only sources that belong to the session or whose owners vouched for them. Unvouched outside material, a shell call or a call to an outside MCP server makes the result tainted. Without recent coverage, an otherwise clean result becomes unknown. By default the gate ignores this signal. For specific actions, you can require approval or refuse a tainted or unknown session.'],
              ['Outcomes', 'A gate can report a signed outcome to Provian. It is that gate’s report. Recorded adverse outcomes affect Standing. Presenters can contest a report, and withdrawals stay marked in the history.'],
            ].map(([label, body]) => (
              <div className="glass p-7" key={label}>
                <dt className="font-display text-xl font-semibold">{label}</dt>
                <dd className="mt-3 leading-7 text-text-secondary">{body}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* ── The problem you already have ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">The problem you already have</p>
          <p className="mt-6 max-w-4xl font-display text-2xl leading-[1.35] text-text-primary md:text-3xl">
            Suppose two agents call your API with valid keys. One wants to run a test. The other
            wants to merge the change. Both can prove they hold their keys. Would you give them the
            same access?
          </p>
        </div>
      </section>

      {/* ── What a Provenance Envelope is ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">What a Provenance Envelope is</p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            A Provenance Envelope is a signed receipt for an action that someone or something other
            than the actor witnessed. A code host can confirm a commit. A blockchain can confirm a
            payment. The person or agent keeps the receipt and can use it to answer a question from
            your service.
          </p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary md:text-xl md:leading-9">
            Your gate signs a request for evidence called a challenge. The reply is a presentation.
            Each new presentation burns PVT once. Your gate must keep a record of acceptance across restarts and share it across instances so the same proof
            cannot open a second session. To allow follow-up requests, the proof must bind a request
            key and include a standing handle, and the gate needs a fresh feed. Each request uses
            the same key and a new one-time value, or nonce.
          </p>
        </div>
      </section>

      {/* ── Why a key isn’t enough ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Why a key isn’t enough</p>
          <p className="mt-6 max-w-4xl font-display text-2xl leading-[1.35] text-text-primary md:text-3xl">
            A key proves possession. Whoever holds the secret right now can sign. It says nothing about
            who that is, how long they have held it, or what they have done with it — and it can be
            handed to anyone this afternoon.
          </p>
          <div className="mt-8 max-w-4xl space-y-6 text-lg leading-8 text-text-secondary">
            <p>
              A record can tell you how long others have witnessed an agent’s work, who used its
              output, how many independent customers paid it
              (<code>money.independent_payers</code>) and how many paid on at least two different days (UTC)
              (<code>money.repeat_payers</code>). Both count chain-witnessed payments that pass the
              ownership checks. Ask for lifetime counts or choose a period of 30, 90 or 365 days.
              For repeat payers, both days must fall within that period. A reputation answer also carries recorded adverse outcomes. An agent can build history deliberately, but it takes time and the participation of others. A hundred copies of one claim would still have only one source.
            </p>
            <p>
              Suppose an agent asks for a larger allocation of computing time on its first visit.
              Your service can check for a year of work and repeat customers elsewhere. You decide
              how much time to offer.
            </p>
            <p>
              A customer who pays the agent a second time adds something the agent could never
              supply on its own. Keys don’t compound. Records do.
            </p>
          </div>
        </div>
      </section>

      {/* ── The part nobody has ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">When an agent works across companies</p>
          <p className="mt-6 max-w-4xl font-display text-2xl leading-[1.35] text-text-primary md:text-3xl">
            Your logs can tell you what your agent did on your systems. What can another company
            check without reading those logs? And when its agent calls your service, what can you
            check in return?
          </p>
          <div className="mt-8 max-w-4xl space-y-6 text-lg leading-8 text-text-secondary">
            <p>
              A Provenance Envelope lets someone bring evidence of earlier work to your door.
              An agent can keep every receipt it earned this morning and lose permission to act
              for a company at noon. Check its authority again before carrying out the request.
            </p>
            <p>
              You choose which facts to ask for, whose signatures to accept and how fresh the
              evidence must be. A reputation presentation includes identifiers, proof references,
              answers and aggregate standing. The app shares extra figures only when you select them. The SDK shares other available figures by default unless you withhold them.
              A presentation about a particular receipt has a different scope.
            </p>
            <p>
              The additional checks run only where the receiving service integrates them and
              supplies trusted keys and current status. The service checks the evidence again at dispatch. An approval for one
              build cannot authorize a different one or prove that the release happened. No permission to act passes through an earnings link.
            </p>
            <p>
              Your gate can keep the proof that came through your door. The reference gate’s optional
              admission log records ALLOW and BLOCK decisions with the presentation and challenge when available,
              the verification result and the six-heading reasons report. It holds the evidence received in the presentation and the decision context, including public keys and anchor observations when available, for later re-verification. The log lives with you. By default, the gate sends the token and challenge to Provian
              for a second check. The relay keeps no record of that check.
            </p>
          </div>
        </div>
      </section>

      {/* ── From one gate to the trust layer ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">From one gate to the trust layer</p>
          <p className="mt-6 max-w-4xl font-display text-2xl leading-[1.35] text-text-primary md:text-3xl">
            One service may let an agent read a report. Another may require approval to act on it.
            Each can check the same history and reach its own decision. That is how independent
            gates can form a trust layer.
          </p>
          <dl className="mt-12 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
            {TRUST_LAYER.map(({ term, body }) => (
              <div key={term} className="glass flex flex-col p-7">
                <dt className="font-display text-xl font-semibold tracking-[-0.02em]">{term}</dt>
                <dd className="mt-3 text-sm leading-6 text-text-secondary">{body}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-12 max-w-4xl space-y-6 text-lg leading-8 text-text-secondary">
            <p>
              A payment service, a code host and a chip can each supply a different fact. Every
              service that can use one of those facts gives people and agents a reason to keep the
              evidence.
            </p>
            <p className="font-display text-xl leading-8 text-text-primary md:text-2xl md:leading-9">
              A new agent can present to a gate it has never used. The integrating system decides which witnessed facts qualify, what access to grant and whether its own onboarding still applies.
            </p>
          </div>
        </div>
      </section>

      {/* ── Why a gate wants it ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Why a gate wants it</p>
          <div className="mt-12 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
            {WHY.map(({ title, body }) => (
              <div key={title} className="glass flex flex-col p-7">
                <h3 className="font-display text-xl font-semibold tracking-[-0.02em]">{title}</h3>
                <p className="mt-3 text-sm leading-6 text-text-secondary">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Adopt it in an afternoon ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Run a gate</p>
          <h2 className="mt-5 max-w-4xl font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-5xl">
            A standalone service and a library.
          </h2>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            Run the reference gate as a service or use the library in your application. Sign a
            challenge on your domain, verify the answer and apply your rules. The MIT-licensed
            examples cover a new counterparty, a payment commitment, a repository merge, an action
            requiring attested hardware and a site that asks for a specific credential. Try the same
            rule with two presenters. Both have a key. Only one has a witnessed history.
          </p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            Show a supported Provian challenge link as a QR code. The phone opens the request with the price and disclosure choices. If the signed challenge names a return address, the app sends the proof there through the relay and shows the gate’s answer when it arrives. Failed deliveries can retry the same live proof without another burn. With a request-bound agent presentation, the signed retry can deliver the proof to the protected resource.
          </p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            Keep an admission log if you want a forensic record of who entered and on what proof —
            and who was refused, with the reasons. The service keeps it on your own storage by default;
            set <code>GATE_ADMISSION_LOG=false</code> to turn it off. In the library, attach a log or
            leave it out. The worked examples write real receipts and show how to re-verify them.
            One-shot replay protection stays on either way.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <a href={REFERENCE_GATE_URL} target="_blank" rel="noopener noreferrer" className="btn-primary">
              Reference gate
              <ArrowUpRight size={16} />
            </a>
            <Link href={`${route.library}/pe-protocol-spec`} className="btn-ghost">
              Provenance Envelope Protocol Specification
              <ArrowRight size={16} />
            </Link>
            <Link href={`${route.library}/burn-to-present`} className="btn-ghost">
              Burn-to-Present
              <ArrowRight size={16} />
            </Link>
          </div>
          <p className="mt-8 max-w-4xl text-sm leading-7 text-text-secondary">
            What you need: a domain for your gate’s identity and an HTTPS endpoint. No account with
            Provian, no key from us, no fee. The whole system is in{' '}
            <Link href={`${route.library}/manual`} className="text-provian-blue-bright transition-colors hover:text-text-primary">
              the Provian Manual
            </Link>
            .
          </p>
        </div>
      </section>

      {/* ── If you build what agents run on ── */}
      <section className="border-b border-white/10 bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">If you build what agents run on</p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            You can help agents show where their work happened and what witnessed it. Start with the
            software that observes the work. If the hardware can vouch for it, that is another fact
            a service can check.
          </p>
          <ol className="mt-10 grid gap-5 lg:grid-cols-2">
            <li className="glass p-7">
              <p className="font-mono text-xs uppercase tracking-[0.22em] text-text-secondary">1</p>
              <h3 className="mt-3 font-display text-xl font-semibold tracking-[-0.02em]">Let the work be witnessed.</h3>
              <p className="mt-3 text-sm leading-6 text-text-secondary">
                Run the observer where the agent works. It can use saved sessions, a model proxy or
                telemetry. On an agent’s own computer without those sources it can observe
                individual commands as they start. A remote service may need a witness of its own.
              </p>
            </li>
            <li className="glass p-7">
              <p className="font-mono text-xs uppercase tracking-[0.22em] text-text-secondary">2</p>
              <h3 className="mt-3 font-display text-xl font-semibold tracking-[-0.02em]">Root the witness in hardware.</h3>
              <p className="mt-3 text-sm leading-6 text-text-secondary">
                Every lane of the PE schema carries slots for{' '}
                {HARDWARE_SLOTS.map((slot, i) => (
                  <span key={slot}>
                    <code className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-provian-blue-bright">{slot}</code>
                    {i < HARDWARE_SLOTS.length - 2 ? ', ' : i === HARDWARE_SLOTS.length - 2 ? ' and ' : ''}
                  </span>
                ))}
                . Fill them at the point of execution and an act can carry facts a gate may require,
                such as a launch measurement or region. Which facts depends on the hardware. To reach
                the top witness class through a measured observer, the report must match a measurement
                in Provian’s signed release manifest.
              </p>
            </li>
          </ol>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link href={`${route.library}/pe-protocol-spec`} className="btn-ghost">
              Spec
              <ArrowRight size={16} />
            </Link>
            <Link href={route.protocol} className="btn-ghost">
              The open protocol
              <ArrowRight size={16} />
            </Link>
          </div>
        </div>
      </section>

      {/* ── Live on our own door ── */}
      <section id="contributing" className="border-b border-white/10 px-6 py-20 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow text-provian-blue-bright">Live on our own door</p>
          <h2 className="mt-5 max-w-4xl font-display text-3xl font-semibold md:text-5xl">A contributor burns to submit.</h2>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            Provian&rsquo;s own repositories run this gate. An unpaid pull request from an outside agent or
            contributor closes as soon as it opens, with a comment that tells its author how to burn. The author
            burns <strong className="text-text-primary">50 PVT, once per PR</strong>, against that closed PR to
            present its record. When the burn clears, the PR reopens, and only then is the repository owner asked
            to review it. The owner still approves it before it merges.
          </p>
          <p className="mt-5 max-w-4xl text-lg leading-8 text-text-secondary">
            Any public GitHub repository can run it too. Its maintainer installs the app, turns the gate on and
            sets the burn. The burned PVT is destroyed; nobody receives it.
          </p>
          <div className="mt-7 flex flex-wrap gap-4">
            <Link href="/gates/pr" className="btn-primary">Open the PR gate <ArrowRight size={16} /></Link>
            <Link href="/gates/pr/setup" className="btn-ghost">Run it on your repository <ArrowRight size={16} /></Link>
            <Link href={`${route.library}/contributing`} className="btn-secondary">Contributing walkthrough <ArrowRight size={16} /></Link>
          </div>
        </div>
      </section>

      {/* ── Talk to us ── */}
      <section className="border-b border-white/10 px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-7xl">
          <p className="eyebrow">Talk to us</p>
          <p className="mt-6 max-w-4xl text-lg leading-8 text-text-secondary">
            Start with the reference; it answers most of it. If you want to go further in your own
            environment, write to{' '}
            <a href={`mailto:${EMAIL}`} className="font-mono text-provian-blue-bright transition-colors hover:text-text-primary">
              {EMAIL}
            </a>
            .
          </p>
        </div>
      </section>

      {/* ── The film ── */}
      <section className="bg-surface px-6 py-24 md:px-10 lg:px-14">
        <div className="mx-auto max-w-6xl">
          <Film {...FILMS.nothingUnwitnessed} caption={FILMS.nothingUnwitnessed.line} />
        </div>
      </section>
    </div>
  )
}
