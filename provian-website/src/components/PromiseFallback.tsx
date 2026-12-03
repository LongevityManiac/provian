'use client'

// Platform-aware "get the app" block for the /p promise share-link fallback.
// Renders both app targets on the server (so no-JS / crawlers see everything),
// then emphasises the one that matches the visitor's device once JS runs.
//
// The promise rides this page's URL (ciphertext in `?d=`, key in `#k=`). "Use it now" carries both
// into the web app's fragment, so on an iPhone (whose app is awaiting App Store approval) or a
// computer the promise opens in Provian at app.provian.ai, where the phone app would open it.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Smartphone, ArrowUpRight } from 'lucide-react'
import { route } from '@/lib/routes'
import { playStoreUrl } from '@/lib/inviteCarry'
import { webAppPromiseUrl } from '@/lib/webAppLinks'
import { PendingStoreCard } from '@/components/PendingStoreCard'
import { visitorDevice, type VisitorDevice } from '@/components/WebAppCard'

export function PromiseFallback() {
  const [device, setDevice] = useState<VisitorDevice | null>(null)
  const [webAppHref, setWebAppHref] = useState<string | null>(null)

  useEffect(() => {
    setDevice(visitorDevice(navigator.userAgent || '', navigator.maxTouchPoints || 0))
    setWebAppHref(webAppPromiseUrl(window.location.search, window.location.hash))
  }, [])

  const ios = device === 'iphone' || device === 'ipad'
  // Order the two CTAs so the matching platform is primary. Desktop / unknown
  // shows both with equal weight.
  return (
    <div className="mt-10">
      <div className="flex flex-col items-start gap-3 sm:flex-row">
        <PendingStoreCard
          platform="ios_app_store"
          webAppHref={webAppHref}
          className={`glass w-full p-6 sm:max-w-sm${device === 'android' ? ' order-last' : ''}`}
        />
        <a
          href={playStoreUrl(null)}
          className={ios ? 'btn-ghost w-full sm:w-auto' : 'btn-primary w-full sm:w-auto'}
        >
          <Smartphone size={16} />
          Get it on Google Play
        </a>
      </div>
      {device === 'computer' && webAppHref && (
        <a href={webAppHref} className="btn-ghost mt-5 inline-flex">
          Open it in Provian in this browser
          <ArrowUpRight size={16} />
        </a>
      )}
      <p className="mt-5 text-sm leading-6 text-text-muted">
        {device === 'android'
          ? 'Already have Provian? Open this link on your phone and it launches the app automatically. '
          : webAppHref
            ? 'Use Provian in your browser? The button above opens this promise there. '
            : ''}
        The promise terms are encrypted for its parties; the relay stores the signed promise state
        and ciphertext.
      </p>
      <Link
        href={route.download}
        className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-provian-blue-bright hover:text-text-primary"
      >
        All the ways to get Provian
        <ArrowUpRight size={14} />
      </Link>
    </div>
  )
}
