export type AppIconName =
  | 'sun'
  | 'sunrise'
  | 'sunset'
  | 'moon'
  | 'stars'
  | 'bottle'
  | 'breast'
  | 'bowl'
  | 'diaper'
  | 'now'
  | 'plan'
  | 'journal'
  | 'stats'
  | 'settings'
  | 'check'
  | 'close'
  | 'chevronRight'
  | 'clock'
  | 'sparkles'
  | 'sync'
  | 'compass'
  | 'download'
  | 'upload'
  | 'bell'
  | 'sliders'
  | 'trash'
  | 'edit'
  | 'rotateCcw'
  | 'barChart'
  | 'info'
  | 'alert'

export function AppIcon({
  name,
  className = 'h-5 w-5',
}: {
  name: AppIconName
  className?: string
}) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true as const,
  }

  switch (name) {
    case 'sun':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" />
        </svg>
      )
    case 'sunrise':
      return (
        <svg {...common}>
          <path d="M12 3v3M5.6 7.6l2 2M18.4 7.6l-2 2M3 16h18M7 16a5 5 0 0 1 10 0M5 20h14" />
        </svg>
      )
    case 'sunset':
      return (
        <svg {...common}>
          <path d="M12 9V3M5.6 9.6l2 2M18.4 9.6l-2 2M3 16h18M7 16a5 5 0 0 1 10 0M6 20h12" />
        </svg>
      )
    case 'moon':
      return (
        <svg {...common}>
          <path d="M20.2 14.5A8.2 8.2 0 0 1 9.5 3.8a8.4 8.4 0 1 0 10.7 10.7Z" />
        </svg>
      )
    case 'stars':
      return (
        <svg {...common}>
          <path d="M12 3l1.3 3.7L17 8l-3.7 1.3L12 13l-1.3-3.7L7 8l3.7-1.3L12 3Z" />
          <path d="M18.5 14.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z" />
          <path d="M5.5 15.5l.5 1.2 1.2.5-1.2.5-.5 1.2-.5-1.2-1.2-.5 1.2-.5.5-1.2Z" />
        </svg>
      )
    case 'bottle':
      return (
        <svg {...common}>
          <path d="M10 3h4v2.5l1.8 2a2 2 0 0 1 .5 1.3v9.7a2.5 2.5 0 0 1-2.5 2.5h-3.6a2.5 2.5 0 0 1-2.5-2.5V8.8a2 2 0 0 1 .5-1.3l1.8-2V3Z" />
          <path d="M9 11h3M9 14.5h2.5" />
        </svg>
      )
    case 'breast':
      return (
        <svg {...common}>
          <path d="M12 20c4.4 0 8-3.4 8-7.8 0-4.2-3.4-7.7-8-8.2-4.6.5-8 4-8 8.2C4 16.6 7.6 20 12 20Z" />
          <circle cx="12" cy="12" r="2.2" />
        </svg>
      )
    case 'bowl':
      return (
        <svg {...common}>
          <path d="M4 11.5h16a7.5 7.5 0 0 1-16 0Z" />
          <path d="M9 19h6M16.5 5.5 13 11.5" />
        </svg>
      )
    case 'diaper':
      return (
        <svg {...common}>
          <path d="M4.5 6.5h15v4a6.5 6.5 0 0 1-4.8 6.2l-.7.2a8 8 0 0 1-4 0l-.7-.2A6.5 6.5 0 0 1 4.5 10.5v-4Z" />
          <path d="M4.5 9.5h3.2M16.3 9.5h3.2" />
        </svg>
      )
    case 'now':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      )
    case 'plan':
      return (
        <svg {...common}>
          <rect x="3.5" y="5" width="17" height="15.5" rx="3" />
          <path d="M8 3.2v3.6M16 3.2v3.6M3.5 9.8h17M8 14h4M8 17h6.5" />
        </svg>
      )
    case 'journal':
      return (
        <svg {...common}>
          <path d="M5.5 4.5h11A2.5 2.5 0 0 1 19 7v12.5H7.5a2 2 0 0 0-2 2V4.5Z" />
          <path d="M5.5 17.5A2 2 0 0 1 7.5 15.5H19M9.5 8.5H15M9.5 11.8H14" />
        </svg>
      )
    case 'stats':
      return (
        <svg {...common}>
          <path d="M4.5 19.5h15" />
          <rect x="6" y="12" width="3" height="5" rx="1" />
          <rect x="10.5" y="7" width="3" height="10" rx="1" />
          <rect x="15" y="10" width="3" height="7" rx="1" />
        </svg>
      )
    case 'settings':
      return (
        <svg {...common}>
          <path d="M4 7h10M18 7h2M4 12h3M11 12h9M4 17h11M19 17h1" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="9" cy="12" r="2" />
          <circle cx="17" cy="17" r="2" />
        </svg>
      )
    case 'check':
      return (
        <svg {...common}>
          <path d="m5 12.5 4.5 4.5L19 7.5" />
        </svg>
      )
    case 'close':
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      )
    case 'chevronRight':
      return (
        <svg {...common}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      )
    case 'clock':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5v4.8l3.2 1.8" />
        </svg>
      )
    case 'sparkles':
      return (
        <svg {...common}>
          <path d="M12 3.5l1.4 4.1 4.1 1.4-4.1 1.4L12 14.5l-1.4-4.1L6.5 9l4.1-1.4L12 3.5Z" />
          <path d="M18.5 15l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z" />
        </svg>
      )
    case 'sync':
      return (
        <svg {...common}>
          <path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5M20 4.5v4h-4" />
          <path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.5M4 19.5v-4h4" />
        </svg>
      )
    case 'compass':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <polygon points="15.5 8.5 13.4 13.4 8.5 15.5 10.6 10.6 15.5 8.5" />
        </svg>
      )
    case 'download':
      return (
        <svg {...common}>
          <path d="M12 4v10M8.5 10.5 12 14l3.5-3.5M5 18.5h14" />
        </svg>
      )
    case 'upload':
      return (
        <svg {...common}>
          <path d="M12 14V4M8.5 7.5 12 4l3.5 3.5M5 18.5h14" />
        </svg>
      )
    case 'bell':
      return (
        <svg {...common}>
          <path d="M6.5 15.5h11l-1.3-2.2V10a4.2 4.2 0 1 0-8.4 0v3.3l-1.3 2.2Z" />
          <path d="M10 18.2a2.2 2.2 0 0 0 4 0" />
        </svg>
      )
    case 'sliders':
      return (
        <svg {...common}>
          <path d="M4 7h10M18 7h2M4 12h3M11 12h9M4 17h11M19 17h1" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="9" cy="12" r="2" />
          <circle cx="17" cy="17" r="2" />
        </svg>
      )
    case 'trash':
      return (
        <svg {...common}>
          <path d="M5 7h14M9.5 7V4.8h5V7M8 7l.7 12h6.6L16 7" />
        </svg>
      )
    case 'edit':
      return (
        <svg {...common}>
          <path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-3-3l-10 10v3Z" />
        </svg>
      )
    case 'rotateCcw':
      return (
        <svg {...common}>
          <path d="M4 10.5a8 8 0 1 1 2.2 7.2M4 5.5v5h5" />
        </svg>
      )
    case 'barChart':
      return (
        <svg {...common}>
          <path d="M4 19.5h16M7.5 16v-5M12 16V7M16.5 16v-8" />
        </svg>
      )
    case 'info':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 11v5M12 8.2h.01" />
        </svg>
      )
    case 'alert':
      return (
        <svg {...common}>
          <path d="M12 4.2 3.6 18.6a1.2 1.2 0 0 0 1 1.8h14.8a1.2 1.2 0 0 0 1-1.8L12 4.2Z" />
          <path d="M12 10v4M12 16.8h.01" />
        </svg>
      )
  }
}
