/** How a sign-in code reaches the person. A mailer is one function: `send({ to, subject, text })`. */

/** Prints the message where the app runs. For trying the app out, never for real people. */
export const consoleMailer = async ({ to, subject, text }) => { console.log(`\nMail to ${to}: ${subject}\n${text}\n`) }

/** Sends with Resend (resend.com). */
export function resendMailer({ apiKey, from, fetchFn = fetch }) {
  return async ({ to, subject, text }) => {
    const res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`the mail was not accepted (HTTP ${res.status})`)
  }
}
