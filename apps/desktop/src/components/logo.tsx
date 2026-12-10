import { useId } from 'react'
import { cn } from '~/lib/cn'

const LETTER =
  'M161 233V193Q161 131 168 124Q167 123 173 100Q173 92 181 75Q181 70 209 51Q221 51 268 71L339 98Q352 102 363.5 94.5Q375 87 377.5 68.5Q380 50 376.5 42.0Q373 34 359.5 22.0Q346 10 342.0 5.0Q338 0 327.0 -5.5Q316 -11 302.5 -17.0Q289 -23 284 -26Q245 -44 224 -40Q211 -40 197.5 -35.0Q184 -30 182.5 -30.5Q181 -31 174.5 -29.5Q168 -28 162.0 -26.5Q156 -25 131 -20Q131 -16 117 -12L90 10Q83 14 75 35L66 50Q62 53 55 73Q51 78 50 91Q45 102 45 122Q41 127 36 160Q29 203 35 237Q35 256 42 274Q43 282 44 290Q49 316 51 330Q47 344 64 397Q64 405 70.5 420.5Q77 436 78 453L86 472Q86 480 101 531Q109 550 109 553L134 606L146 622Q153 629 167 634Q173 639 199 633Q215 627 221 621Q228 618 238 618L315 623Q344 621 354.0 616.5Q364 612 373.5 601.0Q383 590 380.5 579.0Q378 568 372 562Q359 551 324 536Q263 503 258 501L234 490Q219 480 215 469Q184 357 181.5 344.5Q179 332 178.5 329.5Q178 327 178 326L198 328Q242 342 250 337Q254 337 261 340Q298 353 326 351Q331 354 337.0 347.0Q343 340 346 330Q352 305 331 291Q289 263 231 246Q212 231 178 227Z'

export function Logo({ className }: { className?: string }) {
  const id = useId()
  return (
    <svg viewBox="100 100 824 824" className={cn('size-6', className)} aria-hidden>
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7a6cf0" />
          <stop offset="1" stopColor="#3a2bb0" />
        </linearGradient>
        <linearGradient id={`${id}-sheen`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.12" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect x="100" y="100" width="824" height="824" rx="185" fill={`url(#${id}-bg)`} />
      <rect x="100" y="100" width="824" height="824" rx="185" fill={`url(#${id}-sheen)`} />
      <g transform="translate(522 512) rotate(-3) scale(0.6942 -0.6942) translate(-206.6 -297.8)">
        <path fill="#fff" d={LETTER} />
      </g>
    </svg>
  )
}
