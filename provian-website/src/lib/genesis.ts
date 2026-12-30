// The films live at the domain root, not under BASE, so their URLs are the
// URLs. Each film also has a watch page at /films/<slug>/.
// Where the films' .mp4 files stream from. '' serves them from this site
// domain is enabled (it is connected but disabled until launch), so the heavy
// bytes stream from Cloudflare R2 rather than the CDN cache in front of this
// site, and enable the /films/*.mp4 redirect in nginx.conf for links that
// already point here (the app's). The R2 object keys mirror these paths.
// Posters stay on this site.
export const FILM_MEDIA_BASE: string = 'https://media.provian.ai'

export type FilmKey = 'toTheStars' | 'noOneLeftBehind' | 'nothingUnwitnessed'

export type FilmInfo = {
  slug: string
  src: string
  poster: string
  title: string
  // One sentence for the watch page and the share card.
  line: string
  seconds: number
  width: number
  height: number
}

export const FILMS: Record<FilmKey, FilmInfo> = {
  toTheStars: {
    slug: 'to-the-stars',
    src: `${FILM_MEDIA_BASE}/films/to-the-stars.mp4`,
    poster: '/films/to-the-stars-poster.jpg',
    title: 'To The Stars',
    line: 'Work leaves a receipt, proven work mints PVT, and the door is open to people, machines, and agents alike.',
    seconds: 208,
    width: 1280,
    height: 720,
  },
  // Permanent: the Foundation film. Also on /ubp and the homepage's UBP section.
  noOneLeftBehind: {
    slug: 'no-one-left-behind',
    src: `${FILM_MEDIA_BASE}/films/no-one-left-behind.mp4`,
    poster: '/films/no-one-left-behind-poster.jpg',
    title: 'No One Left Behind',
    line: 'From a phone on a dirt road up: the boom pays whoever does the work, and half a percent of every mint is set aside for people.',
    seconds: 66,
    width: 1280,
    height: 720,
  },
  nothingUnwitnessed: {
    slug: 'nothing-unwitnessed',
    src: `${FILM_MEDIA_BASE}/films/nothing-unwitnessed.mp4`,
    poster: '/films/nothing-unwitnessed-poster.jpg',
    title: 'Nothing Unwitnessed',
    line: 'When anything can be faked, proof is how trust survives, and the proof stays with whoever acted.',
    seconds: 81,
    width: 1280,
    height: 720,
  },
}

export const FILM_ORDER: FilmKey[] = ['toTheStars', 'noOneLeftBehind', 'nothingUnwitnessed']

// The muted loop behind the homepage hero (a passage of To The Stars).
export const HERO_LOOP = {
  src: `${FILM_MEDIA_BASE}/films/to-the-stars-loop.mp4`,
  poster: '/films/to-the-stars-loop-poster.jpg',
}

// A film's running time as m:ss (3:28), the way a player shows it.
export function filmRuntime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
