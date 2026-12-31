export const PR_GATE_API = 'https://api.provian.ai/v1/gates/github'
export const PR_GATE_SETUP_API = 'https://api.provian.ai/v1/gates/github-setup'

const OWN_REPOSITORIES = ['LongevityManiac/provian', 'LongevityManiac/provian-reference-gate']

/** `owner/repository`, from that form, a GitHub link, or the short name of one of Provian's own two. Null when it is none of them. */
export function repositoryName(typed: string): string | null {
  const text = typed.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '')
  const own = OWN_REPOSITORIES.find((r) => [r, r.split('/')[1]].some((n) => n.toLowerCase() === text.toLowerCase()))
  if (own) return own
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(text) ? text : null
}

export const isOwnRepository = (name: string | null): boolean => name !== null && OWN_REPOSITORIES.includes(name)

/** Atomic PVT (18 decimals) as the text a person reads. */
export function pvtText(atomic: string): string {
  const digits = atomic.padStart(19, '0')
  const fraction = digits.slice(-18).replace(/0+$/, '')
  return digits.slice(0, -18) + (fraction && `.${fraction}`)
}
