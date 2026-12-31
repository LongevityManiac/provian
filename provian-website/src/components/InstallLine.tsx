'use client'

import { useState } from 'react'
import { Check, Copy } from 'lucide-react'

export type InstallKind = 'npx' | 'mcp-url' | 'mcp-stdio'

export function installLines(kind: InstallKind): string[] {
  switch (kind) {
    case 'npx': return ['npx @provian/agent-sdk@1.31.1 onboard']
    case 'mcp-url': return ['https://api.provian.ai/mcp']
    case 'mcp-stdio': return ['npx -y @provian/mcp@2.1.0']
  }
}

export function InstallLine({
  kind,
  size = 'md',
  className = '',
}: {
  kind: InstallKind
  size?: 'md' | 'lg'
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const lines = installLines(kind)
  const isExample = kind === 'npx'

  function copy() {
    navigator.clipboard
      ?.writeText(lines.join('\n'))
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
      })
      .catch(() => undefined)
  }

  return (
    <div className={`min-w-0 max-w-full ${className}`}>
      {isExample && (
        <p className="mb-2 text-sm leading-6 text-text-secondary">
          Review the pinned SDK package first. Enter the connection code only at its hidden prompt.
        </p>
      )}
      <div
        className={`flex min-w-0 max-w-full items-start gap-3 rounded-xl border border-white/10 bg-black/45 ${
          size === 'lg' ? 'p-4 md:p-5' : 'p-3.5'
        }`}
      >
        <code
          className={`min-w-0 flex-1 font-mono text-provian-blue-bright ${
            size === 'lg' ? 'whitespace-pre-wrap break-all text-sm md:text-base' : 'overflow-x-auto whitespace-pre text-sm'
          }`}
        >
          {lines.join('\n')}
        </code>
        {!isExample && (
          <button
            type="button"
            onClick={copy}
            aria-label="Copy the line"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/15 text-text-secondary transition-colors hover:border-white/35 hover:text-text-primary"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
      </div>
      {(kind === 'npx' || kind === 'mcp-stdio') && (
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          The command pins an exact package version.
        </p>
      )}
    </div>
  )
}

