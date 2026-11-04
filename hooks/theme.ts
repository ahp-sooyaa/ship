// The ship design's look (the "Ship mod UI" canvas, dark theme first). Text
// takes the app's theme keys, so it follows dark and light; the fills are
// translucent tints of the design's dark-theme colors, which sit on either
// ground. Fills and outlines are drawn on desktop only: the terminal keeps
// its plain round borders.

export const TINT = {
  surface: 'rgba(255, 255, 255, 0.035)',
  line: 'rgba(150, 145, 138, 0.28)',
  line2: 'rgba(150, 145, 138, 0.42)',
  well: 'rgba(0, 0, 0, 0.28)',
  mute: 'rgba(150, 145, 138, 0.18)',
  warn: 'rgba(227, 154, 53, 0.13)',
  warnLine: 'rgba(227, 154, 53, 0.45)',
  err: 'rgba(242, 135, 125, 0.14)',
  ok: 'rgba(124, 195, 138, 0.16)',
} as const

const svg = (body: string, size = 14, stroke = '#A9A59D', width = 2) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`

// Lucide icons (ISC license), in the design's dim, warning, error and success colors.
export const ICON = {
  branch: svg('<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>'),
  shield: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>', 13, '#F0B060'),
  alert: svg('<circle cx="12" cy="12" r="9"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>', 14, '#F2877D'),
  check: svg('<path d="M20 6 9 17l-5-5"/>', 12, '#7CC38A', 2.4),
  // history rows: collapsed, expanded
  chevronRight: svg('<path d="m9 18 6-6-6-6"/>', 14, '#A9A59D', 2.2),
  chevronDown: svg('<path d="m6 9 6 6 6-6"/>', 14, '#A9A59D', 2.2),
  // file picks: ticked is the design's filled box with a check, unticked an empty box
  checked:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4" fill="#EDEBE6" stroke="#8C887F" stroke-width="1.5"/><path d="m8 12 3 3 5-6" fill="none" stroke="#1F1E1C" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  unchecked: svg('<rect x="3" y="3" width="18" height="18" rx="4"/>', 16, '#95918A', 1.8),
  pack: svg('<path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/>', 13),
}

export type Icon = keyof typeof ICON
