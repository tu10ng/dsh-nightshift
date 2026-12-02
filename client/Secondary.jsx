import React from 'react'

import { ConfirmButton } from './ui.jsx'

export function SettingsTab({ view, pending, act }) {
  return (
    <>
      <section className="nw-card">
        <div className="nw-card-head"><h3>会话</h3></div>
        <div className="nw-setting">
          <div>
            <strong>新建需求</strong>
            <p className="nw-hint">清空当前计划，回到讨论阶段。历史和对话都保留。</p>
          </div>
          <ConfirmButton small question="清空当前计划？" confirmLabel="清空" busy={pending === 'fresh'} disabled={!view.can.fresh || Boolean(pending)} onConfirm={() => act('fresh')}>新建</ConfirmButton>
        </div>
      </section>
    </>
  )
}
