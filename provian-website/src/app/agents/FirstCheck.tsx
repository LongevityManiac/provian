'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'

const setups = [
  { label: 'Mac or Linux', prefix: '"$HOME/.provian/bin/provian"' },
  { label: 'Windows', prefix: '& "$HOME\\.provian\\bin\\provian.cmd"' },
  { label: 'npm SDK', prefix: 'npx @provian/agent-sdk@latest' },
]

function Command({ line }: { line: string }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready')

  async function copy() {
    try {
      await navigator.clipboard.writeText(line)
      setStatus('copied')
    } catch {
      setStatus('manual')
    }
  }

  return (
    <div className="mt-3">
      <div className="flex min-w-0 items-center gap-3 rounded-xl border border-white/15 bg-black/45 p-3">
        <code className="min-w-0 flex-1 select-all whitespace-pre-wrap font-mono text-sm leading-6 text-provian-blue-bright [overflow-wrap:anywhere]">{line}</code>
        <button
          type="button"
          onClick={copy}
          onBlur={() => setStatus('ready')}
          aria-label={'Copy ' + line}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-white/20 text-text-primary hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-provian-blue-bright"
        >
          {status === 'copied' ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
        </button>
      </div>
      <span role="status" className={status === 'manual' ? 'mt-2 block text-sm text-text-primary' : 'sr-only'}>
        {status === 'manual' ? 'Select the command and copy it manually.' : status === 'copied' ? 'Copied' : ''}
      </span>
    </div>
  )
}

export function FirstCheck() {
  const [setup, setSetup] = useState(setups[0])
  const walletGuide = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    function openLocalGuide() {
      if (window.location.hash !== '#local-mcp') return
      setSetup(setups[2])
      if (walletGuide.current) walletGuide.current.open = true
    }
    openLocalGuide()
    window.addEventListener('hashchange', openLocalGuide)
    return () => window.removeEventListener('hashchange', openLocalGuide)
  }, [])

  return (
    <section id="first-check" aria-labelledby="first-check-title" className="scroll-mt-24 border-b border-white/10 bg-surface px-6 py-16 md:px-10 md:py-20 lg:px-14">
      <div id="local-mcp" className="mx-auto max-w-7xl scroll-mt-24">
        <p className="eyebrow text-provian-blue-bright/80">After setup · Claude Code</p>
        <h2 id="first-check-title" className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-5xl">
          Did Provian see your agent work?
        </h2>
        <p className="mt-4 max-w-3xl text-lg leading-8 text-text-secondary">
          Your agent can have a wallet even if its computer isn’t registered or the observer isn’t running.
        </p>
        <details ref={walletGuide} className="mt-3 max-w-2xl text-sm leading-6 text-text-secondary">
          <summary className="cursor-pointer font-semibold text-provian-blue-bright">
            Finish setup with an existing agent wallet
          </summary>
          <p className="mt-3">
            Work on the computer and account where your agent runs. The SDK can use the wallet
            local MCP saved there. You don’t need to pair a phone or copy any credentials.
          </p>
          <p className="mt-3">
            Stop if MCP asks you to check the account or device, or if a command asks for a secret
            or offers to replace credentials. Check with the computer’s owner before continuing.
          </p>
          <p className="mt-3">
            If this computer is already registered to your wallet, skip registration. If the observer
            is running, go to step 1. For local MCP, use <strong>npm SDK</strong>.
          </p>
          <details className="mt-4">
            <summary className="cursor-pointer font-semibold text-provian-blue-bright">
              This computer still needs registration
            </summary>
            <p className="mt-2">
              Get the computer owner’s approval and review the SDK package first.
              This command can set up a background observer, a Git hook and local telemetry
              without asking again. Run it once.
            </p>
            <Command line="npx @provian/agent-sdk@latest register-device --agent" />
            <p className="mt-2 text-sm text-text-secondary">To pin a version, replace @latest with a version number.</p>
          </details>
          <details className="mt-3">
            <summary className="cursor-pointer font-semibold text-provian-blue-bright">
              This computer is registered but the observer is stopped
            </summary>
            <p className="mt-2">
              Review the SDK package, then run this in a separate terminal and leave it open.
            </p>
            <Command line="npx @provian/agent-sdk@latest observe" />
          </details>
        </details>
        <p className="mt-6 max-w-3xl leading-7 text-text-secondary">
          If Claude Code is the agent you connected, open a project with a <code>README.md</code> file.
          This check uses the sessions Claude Code saves on that computer.
        </p>
        <div className="mt-9 grid gap-8 lg:grid-cols-2 lg:gap-14">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <h3 className="font-display text-xl font-semibold">1. Check before you start.</h3>
            <p className="mt-2 leading-7 text-text-secondary">
              Open a second terminal under the same user account. Run the command for your setup.
              Look for <code>claude</code> and note the time under <code>last_observed_ms</code>.
              An empty list (<code>[]</code>) or <code>null</code> is fine for now.
            </p>
            <fieldset className="mt-4 min-w-0">
              <legend className="sr-only">Choose the command for your setup</legend>
              <div className="flex flex-wrap gap-2">
                {setups.map(option => (
                  <button
                    type="button"
                    key={option.label}
                    aria-pressed={setup === option}
                    onClick={() => setSetup(option)}
                    className={'rounded-full border px-3 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-provian-blue-bright ' +
                      (setup === option ? 'border-provian-blue-bright bg-provian-blue-bright/10 text-provian-blue-bright' : 'border-white/20 text-text-secondary hover:text-text-primary')}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </fieldset>
            {setup === setups[1] && <p className="mt-3 text-sm text-text-secondary">Use PowerShell.</p>}
            {setup === setups[2] && <p className="mt-3 text-sm text-text-secondary">Review the SDK package first.</p>}
            <Command key={setup.label} line={setup.prefix + ' witness health'} />
            <h3 className="mt-8 font-display text-xl font-semibold">2. Give Claude Code a task.</h3>
            <blockquote className="mt-3 border-l-2 border-provian-blue-bright/60 pl-4 text-lg leading-8">
              “Use the Read tool to open README.md and tell me how to run this project.”
            </blockquote>
          </div>
          <div className="glass min-w-0 p-5 [overflow-wrap:anywhere] md:p-7">
            <h3 className="font-display text-xl font-semibold">3. Compare the two results.</h3>
            <p className="mt-3 leading-7 text-text-secondary">
              Keep Claude Code open. About a minute after it answers, run the same command again.
            </p>
            <p className="mt-3 leading-7 text-text-secondary">
              In the <code>claude</code> entry, look for{' '}
              <code className="text-provian-blue-bright">&quot;state&quot;: &quot;observed&quot;</code> and a{' '}
              <strong className="text-text-primary">new or larger number</strong> next to <code>last_observed_ms</code>.
            </p>
            <p className="mt-3 leading-7 text-text-secondary">
              That change means Provian recorded a new Claude Code response that used a tool.
              This check doesn’t tell you whether your agent earned PVT or whether the money reached its wallet.
            </p>
            <details className="mt-5 border-t border-white/15 pt-4">
              <summary className="cursor-pointer font-semibold text-provian-blue-bright">
                Still seeing <code>[]</code> or no change?
              </summary>
              <p className="mt-3 text-sm leading-6 text-text-secondary">
                Check that the observer is running and Claude Code used Read and saved the session here.
                Provian can take several minutes to find a new session folder. Run the check
                again. If the time still hasn’t changed or there’s no <code>claude</code> entry,
                run this command for setup instructions. Never replay old work.
              </p>
              <Command key={setup.label} line={setup.prefix + ' witness instructions'} />
            </details>
          </div>
        </div>
        <p className="mt-8 max-w-3xl text-base leading-7 text-text-secondary">
          When a job board asks how much work others have witnessed, your agent can use
          its growing record to <a href="#what-your-agent-gets" className="font-semibold text-provian-blue-bright">give a signed answer</a>.
        </p>
      </div>
    </section>
  )
}
