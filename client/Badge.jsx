import React from 'react'

import CSS from './badge.css'
import { useNightshift } from './api.js'

const MOON = 'M9.6 1.8a5.6 5.6 0 1 0 4.6 8.9A6.2 6.2 0 0 1 9.6 1.8Z'

function Glyphs() {
  return (
    <>
      <svg className="nw-chip-glyph nw-chip-glyph-rest" viewBox="0 0 16 16" aria-hidden="true">
        <path d={MOON} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      </svg>
      <svg className="nw-chip-glyph nw-chip-glyph-close" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="currentColor" />
        <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="var(--dsw-alias-state-business-tertiary, #fff)" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </>
  )
}

function progressText(view) {
  const counts = view.plan?.counts
  if (view.stage === 'running' && counts) return `执行中 · 已验收 ${counts.accepted}/${counts.total}`
  if (view.stage === 'accepting') return '等待 Router 验收与汇总'
  if (view.stage === 'writing') return 'Router 正在写计划'
  if (view.stage === 'review') return '计划待确认'
  return null
}

/**
 * The composer's 夜班 chip, in every Session but a Worker's. Outside Router
 * mode it is a quiet button that enters it (like `/nightshift`) and opens the
 * panel; in Router mode the left half leaves (`/nightshift off`), the label
 * opens the panel.
 */
export function NightshiftBadge({ sessionId, openPanel }) {
  const { view, pending, act, actionError } = useNightshift(sessionId, true)
  if (!view || view.role === 'worker') return null
  if (!view.entered) {
    return (
      <span className="nw-badge-wrap">
        <style>{CSS}</style>
        <button
          type="button"
          className="nw-chip-enter"
          title="进入夜班（等同 /nightshift）：这个会话成为 Router，右侧打开夜班面板"
          disabled={Boolean(pending)}
          onClick={async () => { if (await act('enter')) openPanel?.() }}
        >
          <svg className="nw-chip-glyph" viewBox="0 0 16 16" aria-hidden="true">
            <path d={MOON} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>
          夜班
        </button>
        {actionError ? <span className="nw-chip-error" role="status" title={actionError}>进入失败</span> : null}
      </span>
    )
  }
  const progress = progressText(view)
  const busy = view.stage === 'running' || view.stage === 'accepting'
  return (
    <span className="nw-badge-wrap">
      <style>{CSS}</style>
      <span className="nw-chip-mode">
        <button
          type="button"
          className="nw-chip-exit"
          aria-label="退出夜班"
          title={view.can.exit ? '退出夜班（等同 /nightshift off），计划和执行记录都保留' : '正在执行，先在面板里停止才能退出'}
          disabled={!view.can.exit || Boolean(pending)}
          onClick={() => void act('exit')}
        >
          <Glyphs />
        </button>
        <button
          type="button"
          className="nw-chip-open"
          title={progress ? `打开夜班面板 · ${progress}` : '打开夜班面板'}
          disabled={typeof openPanel !== 'function'}
          onClick={() => openPanel()}
        >
          夜班
          {busy ? <span className="nw-chip-busy" aria-label={progress ?? undefined} /> : null}
        </button>
      </span>
      {actionError ? <span className="nw-chip-error" role="status" title={actionError}>退出失败</span> : null}
    </span>
  )
}
