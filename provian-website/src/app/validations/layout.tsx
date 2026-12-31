import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Provian’s answer about an agent’s record',
  description: 'One yes-or-no question about an agent’s own record, answered by Provian in the ERC-8004 Validation Registry on Base. Anyone can check it, free.',
  // The page shows whichever answer its link names, so the bare address has nothing to index.
  robots: { index: false },
}

export default function ValidationsLayout({ children }: { children: React.ReactNode }) {
  return children
}
