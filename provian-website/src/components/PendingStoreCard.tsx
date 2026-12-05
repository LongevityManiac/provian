import type { ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { NotifyForm } from '@/components/NotifyForm'
import { WEB_APP_URL } from '@/lib/webAppLinks'

export const IOS_REVIEW_HEADING = 'Provian is live. The iPhone app is still in App Store review.'
export const IOS_REVIEW_BODY =
  "We're not holding the launch for it. On iPhone or Mac, use Provian in your browser today. It's the same wallet, and you can add it to the iPhone app when the app arrives. It stays in your browser too."
export const IOS_REVIEW_OPEN = 'Use Provian in your browser'
export const IOS_REVIEW_NOTIFY = "Email me when it's on the App Store"

export function PendingStoreCard({
  platform,
  className = 'glass flex flex-col p-7',
  children,
  footer,
  webAppHref,
  title,
}: {
  platform: 'ios_app_store'
  /** A short platform headline (the download page's "iPhone"); the review status then leads the explanation. */
  title?: string
  className?: string
  children?: ReactNode
  footer?: ReactNode
  /** The web-app link the main button opens (a shared promise or an invitation); bare app.provian.ai by default. */
  webAppHref?: string | null
}) {
  // While the iPhone app is in review: the web app is the way in, the email signup the lesser option.
  return (
    <div className={className}>
      <h2 className="font-display text-2xl font-semibold tracking-[-0.02em]">
        {title ?? children ?? IOS_REVIEW_HEADING}
      </h2>
      <p className="mt-3 leading-7 text-text-secondary">
        {title ? `${IOS_REVIEW_HEADING} ${IOS_REVIEW_BODY}` : IOS_REVIEW_BODY}
      </p>
      <a href={webAppHref || WEB_APP_URL} className="btn-primary mt-6 w-full">
        {IOS_REVIEW_OPEN}
        <ArrowUpRight size={16} />
      </a>
      <NotifyForm
        platform={platform}
        variant="subtle"
        cta={IOS_REVIEW_NOTIFY}
        doneText="You're on the list. We'll email you when it's on the App Store."
      />
      {footer}
    </div>
  )
}
