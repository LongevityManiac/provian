import type { ReactNode } from 'react'
import { NotifyForm } from '@/components/NotifyForm'
import { IosUseNow } from '@/components/WebAppCard'

export function PendingStoreCard({
  platform,
  className = 'glass flex flex-col p-7',
  children,
  footer,
}: {
  platform: 'ios_app_store' | 'google_play'
  className?: string
  children?: ReactNode
  footer?: ReactNode
}) {
  return (
    <div className={className}>
      <h2 className="font-display text-2xl font-semibold tracking-[-0.02em]">
        {children ?? (platform === 'ios_app_store' ? 'iPhone · App Store' : 'Google Play')}
      </h2>
      <p className="mt-3 text-sm text-text-secondary">Submitted · Pending review</p>
      {/* While the iPhone app is in review: use Provian on the iPhone now, in the web app. */}
      {platform === 'ios_app_store' && <IosUseNow />}
      <NotifyForm
        platform={platform}
        cta="Email me when it's live"
        doneText="You're on the list. We'll email you when it's live."
      />
      {footer}
    </div>
  )
}
