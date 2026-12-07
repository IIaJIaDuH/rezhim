/**
 * Иконки — inline SVG, нарисованы в коде (docs/DESIGN.md §2). Все декоративные:
 * aria-hidden и без <title>, чтобы не менять доступное имя и textContent кнопок.
 */
import type { ReactNode, SVGProps } from 'react'

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number }

function Svg({ size = 22, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  )
}

export const MoonIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7Z" />
  </Svg>
)

export const SunIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="4.2" />
    <path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" />
  </Svg>
)

export const AutoIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 3.5a8.5 8.5 0 0 0 0 17Z" fill="currentColor" stroke="none" />
  </Svg>
)

export const NowIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5a8.5 8.5 0 1 1-8.5 8.5" />
    <path d="M12 7.5V12l3 2" />
    <circle cx="5.2" cy="6.2" r="1.2" fill="currentColor" stroke="none" />
  </Svg>
)

export const PlanIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="4.5" width="17" height="16" rx="3.5" />
    <path d="M8 2.8v3.4M16 2.8v3.4M3.5 9.5h17" />
    <path d="M7.5 13.5h4M7.5 16.8h7" />
  </Svg>
)

export const JournalIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 3.5h10.5a2 2 0 0 1 2 2v15H7.5a2 2 0 0 1-2-2v-13a2 2 0 0 1 .5-2Z" />
    <path d="M5.5 18.5a2 2 0 0 1 2-2h11" />
    <path d="M9.5 8h5.5M9.5 11.5h3.5" />
  </Svg>
)

export const StatsIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 20.5h16" />
    <rect x="5.5" y="11" width="3" height="6.5" rx="1.2" />
    <rect x="10.5" y="6.5" width="3" height="11" rx="1.2" />
    <rect x="15.5" y="13" width="3" height="4.5" rx="1.2" />
  </Svg>
)

export const SettingsIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2.2" />
    <circle cx="9" cy="17" r="2.2" />
  </Svg>
)

export const BreastIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5c3.2 3.6 5.5 6.6 5.5 9.8a5.5 5.5 0 0 1-11 0c0-3.2 2.3-6.2 5.5-9.8Z" />
    <path d="M9.6 14.2a2.6 2.6 0 0 0 2.4 2.3" />
  </Svg>
)

export const BottleIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10 2.8h4M10.5 2.8v2.4L9 7.5h6l-1.5-2.3V2.8" />
    <rect x="7.5" y="7.5" width="9" height="13.5" rx="3" />
    <path d="M7.5 12h3M7.5 15.5h3" />
  </Svg>
)

export const SpoonIcon = (p: IconProps) => (
  <Svg {...p}>
    <ellipse cx="12" cy="7" rx="3.6" ry="4.4" />
    <path d="M12 11.4v9.3" />
  </Svg>
)

export const DropIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5c3 3.7 5.2 6.6 5.2 9.6a5.2 5.2 0 0 1-10.4 0c0-3 2.2-5.9 5.2-9.6Z" />
  </Svg>
)

export const BlobIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7 19.5h10a3 3 0 0 0 .6-5.9 3.2 3.2 0 0 0-2.1-4.4c.3-2.4-1.5-4.4-3.9-4.7.6 1.6-.6 2.8-2 3.2a3.2 3.2 0 0 0-1.6 5.9A3 3 0 0 0 7 19.5Z" />
  </Svg>
)

export const MixedIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 4.5c2 2.4 3.4 4.3 3.4 6.2a3.4 3.4 0 0 1-6.8 0c0-1.9 1.4-3.8 3.4-6.2Z" />
    <path d="M13 19.5h6a2.2 2.2 0 0 0 .4-4.3 2.3 2.3 0 0 0-1.6-3.2c.2-1.6-1-3-2.7-3.2.4 1.1-.4 2-1.4 2.3a2.3 2.3 0 0 0-1.2 4.2 2.2 2.2 0 0 0 .5 4.2Z" />
  </Svg>
)

export const DiaperIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 7h17v3.2a8.5 8.5 0 0 1-17 0Z" />
    <path d="M7.5 7v3.2a4.5 4.5 0 0 0 9 0V7" />
  </Svg>
)

export const CarIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 16.5h14M4.5 16.5V12l2-5h11l2 5v4.5" />
    <path d="M4.5 12h15" />
    <circle cx="8" cy="16.5" r="1.8" />
    <circle cx="16" cy="16.5" r="1.8" />
  </Svg>
)

export const CloseIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </Svg>
)

export const ChevronIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m9.5 6 6 6-6 6" />
  </Svg>
)

export const DownloadIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" />
  </Svg>
)

export const UploadIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 15.5v-11M7.5 9 12 4.5 16.5 9M5 19.5h14" />
  </Svg>
)

export const SparkIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5c.6 3.9 2.6 5.9 6.5 6.5-3.9.6-5.9 2.6-6.5 6.5-.6-3.9-2.6-5.9-6.5-6.5 3.9-.6 5.9-2.6 6.5-6.5Z" />
    <path d="M18.5 16.5c.2 1.4.9 2.1 2.3 2.3-1.4.2-2.1.9-2.3 2.3-.2-1.4-.9-2.1-2.3-2.3 1.4-.2 2.1-.9 2.3-2.3Z" />
  </Svg>
)

export const ClockIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Svg>
)

export const UsersIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="9" cy="8.5" r="3.2" />
    <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0" />
    <path d="M15.5 5.6a3.2 3.2 0 0 1 0 5.8M17.5 14.4a5.5 5.5 0 0 1 3 5.1" />
  </Svg>
)

export const BellIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15Z" />
    <path d="M10 20.5a2.2 2.2 0 0 0 4 0" />
  </Svg>
)

export const BabyIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M9 10.5h.01M15 10.5h.01" strokeWidth={2.6} />
    <path d="M9.5 14.5a3.2 3.2 0 0 0 5 0" />
    <path d="M12 3.5c-1 1.2-.6 2.6.8 2.8" />
  </Svg>
)

export const CopyIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="9" width="11" height="11" rx="2.5" />
    <path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15" />
  </Svg>
)

export const CameraIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="6.5" width="13" height="11" rx="3" />
    <path d="m16 10.5 4.2-2.4a.6.6 0 0 1 .8.5v6.8a.6.6 0 0 1-.8.5L16 13.5" />
  </Svg>
)

export const MicIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </Svg>
)

export const WaveIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 12h2M7 8v8M11 5v14M15 9v6M19 11v2M21 12h0" />
  </Svg>
)
