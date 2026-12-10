const SPLAT =
  'M110 42.3C116.3 41 125.5 37.1 130.7 39.1C135.9 41.1 135 50.9 141.1 54.5C147.2 58.1 164.6 56.3 167.3 60.5C169.9 64.8 160.1 74.6 157 80C153.9 85.4 150.5 88.2 148.8 93.2C147.1 98.2 150.4 106.7 146.8 110.2C143.2 113.6 133.3 111.2 127.2 114.1C121.1 117 115.6 127.8 110 127.6C104.4 127.3 99.3 115.8 93.5 112.6C87.8 109.4 78.9 111.7 75.4 108.4C71.8 105.1 75.7 97.6 72.1 92.9C68.6 88.1 54.8 84.6 54 80C53.2 75.4 64.1 70.4 67.5 65.6C70.9 60.7 70.4 54.2 74.6 51C78.9 47.9 87.3 48.1 93.2 46.7C99.1 45.2 103.7 43.5 110 42.3Z'

const DROPLETS = [
  { x: 176, y: 54, r: 3.5, delay: 0 },
  { x: 46, y: 72, r: 2.8, delay: 1.4 },
  { x: 160, y: 122, r: 2.6, delay: 2.8 },
  { x: 64, y: 120, r: 3.2, delay: 0.7 },
  { x: 94, y: 32, r: 2.2, delay: 2.1 },
]

export function BuildConnectorArt() {
  return (
    <svg className="connector-art text-info h-auto w-44" viewBox="0 0 220 150" aria-hidden>
      <g fill="currentColor" opacity={0.14}>
        <path className="connector-art-splat" d={SPLAT} />
        {DROPLETS.map((d) => (
          <circle
            key={`${d.x},${d.y}`}
            className="connector-art-droplet"
            cx={d.x}
            cy={d.y}
            r={d.r}
            style={{ animationDelay: `${d.delay}s` }}
          />
        ))}
      </g>

      <ellipse cx="110" cy="119" rx="28" ry="2.5" fill="currentColor" opacity={0.18} />

      <g transform="translate(66.8 44.2) scale(3.6)">
        <path
          d="M4.8 20.5C2.72 20.5 2.03 18.42 3.24 16.68C4.11 15.3 3.76 13.21 4.45 10.79C5.49 6.28 8.62 3.5 12.09 3.5C16.25 3.5 19.03 6.62 19.55 10.79C19.89 13.21 19.89 14.95 20.93 16.68C21.97 18.59 21.11 20.5 19.03 20.5Z"
          fill="currentColor"
          stroke="currentColor"
          strokeWidth={1}
          strokeLinejoin="round"
        />
        <ellipse cx="12.1" cy="11.6" rx="4.7" ry="3.5" fill="#fff" />
        <circle cx="12.6" cy="11.8" r="2.1" fill="#160f3d" />
        <circle cx="13.4" cy="11" r="0.75" fill="#fff" />

        <path d="M6 6.9C6 3.4 8.8 1.4 12.1 1.4S18.2 3.4 18.2 6.9Z" fill="#ffc94d" />
        <rect x="11.45" y="1.6" width="1.3" height="5.3" rx="0.65" fill="#ffd97a" />
        <rect x="5.2" y="6.3" width="13.8" height="1.8" rx="0.9" fill="#f0ad2e" />
      </g>
    </svg>
  )
}
