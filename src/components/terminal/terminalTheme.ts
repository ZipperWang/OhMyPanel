import type { CSSProperties } from 'react'
import type { ITheme } from '@xterm/xterm'
import type { ISearchOptions } from '@xterm/addon-search'

export const terminalTokens = {
  canvas: '#0e1521',
  tabBar: '#162132',
  tabHover: '#233149',
  border: '#2a3950',
  text: '#dce5f3',
  muted: '#a3b3c9',
  brandBlue: '#2563EB',
  brandCyan: '#16B8C4',
  connected: '#42ce98',
  connecting: '#D29922',
  disconnected: '#F85149',
  notification: '#58A6FF',
} as const

export const ompTerminalTheme: ITheme = {
  background: terminalTokens.canvas,
  foreground: terminalTokens.text,
  cursor: '#F2F2F2',
  cursorAccent: terminalTokens.canvas,
  selectionBackground: '#264F78',
  selectionForeground: '#FFFFFF',
  overviewRulerBorder: terminalTokens.canvas,
  scrollbarSliderBackground: '#8295b337',
  scrollbarSliderHoverBackground: '#8295b364',
  scrollbarSliderActiveBackground: '#8295b390',
  black: '#141d2b',
  red: '#f07178',
  green: '#42ce98',
  yellow: '#e4b657',
  blue: '#75a7ff',
  magenta: '#bc92f8',
  cyan: '#49c6d8',
  white: '#dce5f3',
  brightBlack: '#8391a7',
  brightRed: '#ff8990',
  brightGreen: '#56D364',
  brightYellow: '#F9F1A5',
  brightBlue: '#98c0ff',
  brightMagenta: '#d7afff',
  brightCyan: '#61D6D6',
  brightWhite: '#F2F2F2',
}

export const terminalCssVariables = {
  '--terminal-canvas': terminalTokens.canvas,
  '--terminal-tabbar': terminalTokens.tabBar,
  '--terminal-tab-hover': terminalTokens.tabHover,
  '--terminal-border': terminalTokens.border,
  '--terminal-text': terminalTokens.text,
  '--terminal-muted': terminalTokens.muted,
  '--terminal-brand-blue': terminalTokens.brandBlue,
  '--terminal-brand-cyan': terminalTokens.brandCyan,
  '--terminal-connected': terminalTokens.connected,
  '--terminal-connecting': terminalTokens.connecting,
  '--terminal-disconnected': terminalTokens.disconnected,
  '--terminal-notification': terminalTokens.notification,
} as CSSProperties

export const terminalSearchDecorations: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#5A4300',
  matchBorder: '#e4b657',
  matchOverviewRuler: '#e4b657',
  activeMatchBackground: '#264F78',
  activeMatchBorder: '#61D6D6',
  activeMatchColorOverviewRuler: '#61D6D6',
}
