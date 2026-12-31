import { pageMeta } from '@/lib/og'

export const metadata = pageMeta({
  title: 'Run the PR gate on your repository | Provian',
  description: 'Close pull requests from outside authors until they burn the PVT you set, once. The burned PVT is destroyed. For any public GitHub repository.',
  card: 'gates',
  path: '/gates/pr/setup/',
})

export default function PullRequestGateSetupLayout({ children }: { children: React.ReactNode }) {
  return children
}
