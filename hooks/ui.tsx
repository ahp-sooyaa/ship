import type { ButtonProps, EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { Step } from './view'
import type { Mark } from './view'
import { ICON, TINT } from './theme'
import type { Icon } from './theme'

// Drawing pieces the band and the pane share. The desktop draws the design's
// fills, outlines and small SVGs; the terminal draws round borders and glyphs.

export type Ui = ReturnType<EngineInterface['ui']['resolve']>

// svg: width absent fills the slot (the markup stretches), height in CSS pixels
export type Look = { ui: Ui; desk: boolean; svg: ((source: string, alt: string, w: number | undefined, h: number) => RenderElement) | null }

export function lookOf($: EngineInterface, e: RenderInput<'Pane'> | RenderInput<'AbovePrompt'>): Look {
  const ui = $.ui.resolve(e)
  let svg: Look['svg'] = null
  if (e.surface === 'desktop') {
    const { Svg } = $.ui.resolve(e)
    svg = (source, alt, width, height) => <Svg source={source} alt={alt} width={width} height={height} />
  }

  return { ui, desk: svg !== null, svg }
}

// Colors that read on a dark or a light ground (an SVG can't follow the theme).
const COLOR = { ok: '#5BAE6C', warn: '#E39A35', faint: '#95918A', track: 'rgba(150,145,138,0.35)' }

const markSvg: Record<Mark, string> = {
  ring: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3.6" fill="none" stroke="${COLOR.faint}" stroke-width="1.6"/></svg>`,
  warn: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="${COLOR.warn}"/></svg>`,
  ok: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="${COLOR.ok}"/></svg>`,
  alert: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24"><path d="M12 3 2 21h20L12 3z" fill="${COLOR.warn}"/></svg>`,
}
const markGlyph: Record<Mark, { text: string; color?: string }> = {
  ring: { text: '○' },
  warn: { text: '●', color: 'warning' },
  ok: { text: '●', color: 'success' },
  alert: { text: '▲', color: 'warning' },
}

// A status dot, ring or warning triangle.
export function mark(look: Look, m: Mark): RenderElement {
  if (look.svg) return look.svg(markSvg[m], m === 'alert' ? 'warning' : 'status', m === 'alert' ? 12 : 10, m === 'alert' ? 12 : 10)
  const g = markGlyph[m]
  const { Text } = look.ui

  return (
    <Text color={g.color} dimColor={!g.color}>
      {g.text}
    </Text>
  )
}

export function icon(look: Look, name: Icon, alt: string, size = 12): RenderElement | null {
  return look.svg ? look.svg(ICON[name], alt, size, size) : null
}

// A progress bar: an SVG track on desktop (a fixed width, or the slot's whole
// width when none is given), ━ and ─ in the terminal.
export function progressBar(look: Look, done: number, total: number, width?: number): RenderElement {
  const ratio = total > 0 ? Math.min(1, done / total) : 0
  if (look.svg) {
    const w = width ?? STRETCH
    const fill = Math.round(w * ratio)
    const src = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="4" viewBox="0 0 ${w} 4" preserveAspectRatio="none"><rect width="${w}" height="4" rx="2" fill="${COLOR.track}"/><rect width="${fill}" height="4" rx="2" fill="${COLOR.warn}"/></svg>`
    return look.svg(src, `${Math.round(ratio * 100)}% done`, width, 4)
  }
  const cells = 16
  const n = Math.round(ratio * cells)
  const { Text } = look.ui

  return (
    <Text mono>
      <Text color="warning">{'━'.repeat(n)}</Text>
      <Text dimColor>{'─'.repeat(cells - n)}</Text>
    </Text>
  )
}

const stepColor = { done: COLOR.ok, current: COLOR.warn, todo: COLOR.track }

// The drawn width of a bar meant to fill its slot: wide, then squeezed to fit.
const STRETCH = 1000

// The three-step bar: On staging → PM review → Pack vN.
export function steps(look: Look, list: Step[]): RenderElement {
  const { Box, Text } = look.ui

  return (
    <Box flexDirection="row" gap="xs">
      {list.map(s => (
        // width 0 and grow: three equal thirds, whatever the labels say
        <Box flexDirection="column" flexGrow={1} flexShrink={1} width={0} rowGap="xs">
          {look.svg ? (
            look.svg(`<svg xmlns="http://www.w3.org/2000/svg" width="${STRETCH}" height="4" viewBox="0 0 ${STRETCH} 4" preserveAspectRatio="none"><rect width="${STRETCH}" height="4" rx="2" fill="${stepColor[s.state]}"/></svg>`, `${s.label}: ${s.state === 'todo' ? 'not yet' : s.state}`, undefined, 4)
          ) : (
            <Text color={s.state === 'done' ? 'success' : s.state === 'current' ? 'warning' : undefined} dimColor={s.state === 'todo'}>
              {'━━━━━━━━'}
            </Text>
          )}
          <Text size="footnote" weight="medium" color={s.state === 'done' ? 'success' : s.state === 'current' ? 'warning' : undefined} dimColor={s.state === 'todo'}>
            {s.label}
          </Text>
        </Box>
      ))}
    </Box>
  )
}

// A card: on desktop the design's surface, hairline and rounded corners; a
// warning card is outlined in the warning tint. The terminal draws a round border.
export function card(look: Look, children: RenderElement[], tone: 'plain' | 'warn' | 'invite' = 'plain'): RenderElement {
  const { Box } = look.ui
  if (!look.desk) {
    return (
      <Box flexDirection="column" borderStyle={tone === 'invite' ? 'dashed' : 'round'} borderColor={tone === 'warn' ? 'warning' : undefined} paddingX={1} rowGap="sm">
        {children}
      </Box>
    )
  }

  return (
    <Box
      flexDirection="column"
      borderStyle={tone === 'invite' ? 'dashed' : 'round'}
      borderColor={tone === 'warn' ? TINT.warnLine : TINT.line}
      backgroundColor={tone === 'invite' ? undefined : TINT.surface}
      paddingX="md"
      paddingY="md"
      rowGap="md"
    >
      {children}
    </Box>
  )
}

// A tinted box of warnings: each a bold line and a dim explanation.
export function warnBox(look: Look, items: { title: string; detail?: string }[], extra: RenderElement[] = []): RenderElement {
  const { Box, Text } = look.ui
  const rows = items.map(w => (
    <Box flexDirection="row" alignItems="flex-start" gap="xs">
      {look.desk ? mark(look, 'alert') : <Text color="warning">▲</Text>}
      <Box flexDirection="column" flexShrink={1}>
        <Text color="warning" size="footnote" weight="semibold">
          {w.title}
        </Text>
        {w.detail && (
          <Text dimColor size="footnote">
            {w.detail}
          </Text>
        )}
      </Box>
    </Box>
  ))
  if (!look.desk) {
    return (
      <Box flexDirection="column" rowGap="xs">
        {rows}
        {extra}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" rowGap="sm" paddingX="sm" paddingY="sm" borderStyle="round" borderColor={TINT.warnLine} backgroundColor={TINT.warn}>
      {rows}
      {extra}
    </Box>
  )
}

// An error callout: a conflict on the server.
export function errorBox(look: Look, title: string, detail: string): RenderElement {
  const { Box, Text } = look.ui
  const body = (
    <Box flexDirection="column" flexShrink={1}>
      <Text color="error" size="footnote" weight="medium">
        {look.desk ? '' : '! '}
        {title}
      </Text>
      <Text dimColor size="footnote">
        {detail}
      </Text>
    </Box>
  )
  if (!look.desk) return body

  return (
    <Box flexDirection="row" alignItems="flex-start" gap="xs" paddingX="sm" paddingY="xs" borderStyle="round" borderColor={TINT.err} backgroundColor={TINT.err}>
      {icon(look, 'alert', 'conflict', 14)}
      {body}
    </Box>
  )
}

// A small rounded label: a status, a file's tag.
export function pill(look: Look, text: string, tone: 'ok' | 'warn' | 'mute' | 'err' = 'mute'): RenderElement {
  const { Text } = look.ui
  const color = tone === 'ok' ? 'success' : tone === 'warn' ? 'warning' : tone === 'err' ? 'error' : undefined
  const bg = tone === 'ok' ? TINT.ok : tone === 'warn' ? TINT.warn : tone === 'err' ? TINT.err : TINT.mute

  return (
    <Text size="caption" weight="medium" color={color} dimColor={!color} backgroundColor={look.desk ? bg : undefined}>
      {look.desk ? ` ${text} ` : `[${text}]`}
    </Text>
  )
}

// An uppercase section label.
export function label(look: Look, text: string): RenderElement {
  const { Text } = look.ui

  return (
    <Text size="caption" weight="semibold" dimColor>
      {text.toUpperCase()}
    </Text>
  )
}

export function checkLine(look: Look, text: string): RenderElement {
  const { Box, Text } = look.ui

  return (
    <Box flexDirection="row" alignItems="center" gap="xs">
      {icon(look, 'check', 'done')}
      <Text color="success" size="footnote" weight="medium">
        {look.desk ? '' : '✓ '}
        {text}
      </Text>
    </Box>
  )
}

// A text link, as the design's: a plain button whose label is underlined,
// dim (or in the warning color, inside a warning box).
export function link(look: Look, key: string, text: string, onPress: ButtonProps['onPress'], tone: 'dim' | 'warn' | 'normal' = 'dim'): RenderElement {
  const { Button, Text } = look.ui

  return (
    <Button key={key} label={text} plain dimColor={tone === 'dim'} onPress={onPress}>
      <Text underline size="footnote" color={tone === 'warn' ? 'warning' : undefined} dimColor={tone === 'dim'}>
        {text}
      </Text>
    </Button>
  )
}
