import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowRight } from 'lucide-react'
import { Film } from '@/components/Film'
import { ShareControl } from '@/components/ShareControl'
import { FILMS, FILM_ORDER, type FilmInfo } from '@/lib/genesis'
import { pageMeta } from '@/lib/og'
import { filmPath, route } from '@/lib/routes'

export const dynamicParams = false

export function generateStaticParams(): { slug: string }[] {
  return FILM_ORDER.map((key) => ({ slug: FILMS[key].slug }))
}

function filmBySlug(slug: string): FilmInfo | undefined {
  return FILM_ORDER.map((key) => FILMS[key]).find((f) => f.slug === slug)
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const resolved = await params
  const film = filmBySlug(resolved.slug)
  if (!film) return {}
  return pageMeta({
    title: `${film.title} — a Provian film`,
    description: film.line,
    card: `film-${film.slug}`,
    path: `${filmPath(film.slug)}/`,
    video: { url: film.src, width: film.width, height: film.height },
  })
}

function Watch({ film }: { film: FilmInfo }) {
  return (
    <section className="relative px-6 pb-24 pt-12 md:px-10 md:pt-16 lg:px-14">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-glow-blue-radial" />
      <div className="relative mx-auto max-w-6xl">
        <Link
          href={route.films}
          className="font-mono text-xs uppercase tracking-[0.22em] text-text-secondary transition-colors hover:text-text-primary"
        >
          Films
        </Link>
        <h1 className="mt-4 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
          {film.title}
        </h1>
        <Film {...film} className="mt-8" />
        <p className="mt-8 max-w-3xl font-display text-2xl leading-[1.35] text-text-primary md:text-3xl">
          {film.line}
        </p>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
          <Link href={route.download} className="btn-primary">
            Get the app
            <ArrowRight size={16} />
          </Link>
          <ShareControl path={filmPath(film.slug)} title={`${film.title} — a Provian film`} label="Share this film" />
        </div>
      </div>
    </section>
  )
}

export default async function FilmPage({ params }: { params: Promise<{ slug: string }> }) {
  const resolved = await params
  const film = filmBySlug(resolved.slug)
  if (!film) notFound()

  return (
    <div className="bg-void text-text-primary">
      <Watch film={film} />
    </div>
  )
}
