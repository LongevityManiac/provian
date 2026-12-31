// /robots-test/: public/robots.txt disallows this page for Provian-Atlas, so anyone can see a signed
// request by that name stop before it is sent.
import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'robots.txt test page | Provian',
  description: 'A page that robots.txt disallows for Provian-Atlas.',
  robots: { index: false },
}

export default function RobotsTestPage() {
  return (
    <div className="px-6 py-24 md:px-10 lg:px-14">
      <div className="mx-auto max-w-3xl">
        <h1 className="font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-5xl">Atlas can’t open this page</h1>
        <p className="mt-7 text-lg leading-8 text-text-secondary">
          Our <a className="text-provian-blue-bright underline" href="/robots.txt">robots.txt</a> disallows it for the
          name Provian-Atlas. When a signed request by that name is made to this address, Provian’s tools read the rule and
          don’t send the request.{' '}
          <Link className="text-provian-blue-bright underline" href="/atlas/#visiting-websites">How Atlas visits websites</Link>
        </p>
      </div>
    </div>
  )
}
