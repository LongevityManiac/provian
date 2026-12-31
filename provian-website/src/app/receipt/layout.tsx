import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Work receipt | Provian',
  description: 'A signed account of work that anyone can check, free, with no account and no wallet.',
  // The page shows whichever receipt its link names, so the bare address has nothing to index.
  robots: { index: false },
  // The link names a receipt and its fragment opens it. No site this page links to learns either.
  referrer: 'no-referrer',
}

export default function ReceiptLayout({ children }: { children: React.ReactNode }) {
  return children
}
