import { useEffect, useState, type ReactNode } from 'react'

/** Live `prefers-reduced-motion` flag; transitions collapse to instant when true. */
export function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!mq) return
    setReduce(mq.matches)
    const on = () => setReduce(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return reduce
}

/**
 * One panel of the selector surface. Mounts with a crisp directional fade+slide
 * (incoming from the right when going forward, from the left when going back);
 * `prefers-reduced-motion` swaps instantly. Keyed by the active panel in the
 * parent, so each panel change replays the entrance.
 */
export function SlidePanel({ dir, reduceMotion, children }: { dir: 1 | -1; reduceMotion: boolean; children: ReactNode }) {
  const [entered, setEntered] = useState(reduceMotion)
  useEffect(() => {
    if (reduceMotion) {
      setEntered(true)
      return
    }
    const r = requestAnimationFrame(() => setEntered(true))
    return () => cancelAnimationFrame(r)
  }, [reduceMotion])
  return (
    <div
      style={{
        opacity: entered ? 1 : 0,
        transform: entered ? 'translateX(0)' : `translateX(${dir * 10}px)`,
        transition: reduceMotion ? 'none' : 'opacity 180ms var(--ease-smooth), transform 200ms var(--ease-snappy)',
        willChange: 'opacity, transform',
      }}
    >
      {children}
    </div>
  )
}
