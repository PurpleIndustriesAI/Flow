/**
 * Flow — Autonomous Workflow Evidence & Timeline Panel.
 *
 * Runs self-contained inside Codex Crew with native in-process Python backend.
 * Provides workflow recording, event timelines, screenshots, multi-document
 * List generation, HAR network capture, and safe dry-run replay planning.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from 'react/jsx-runtime'
import { ago, stamp, rewriteScreenshots, flowTitle } from './fmt.mjs'
import FlowChat from './crewChat.mjs?v=providers1'

const API = '/api/apps/flow'
const API_ABS = (typeof location !== 'undefined' ? location.origin : '') + API
export const VERSION = '2.2.0'

const T = {
  card: 'var(--card, #1a1b26)',
  text: 'var(--text, #e2e8f0)',
  muted: 'var(--muted, #6b7280)',
  border: 'var(--border, #2d2f3d)',
  accent: 'var(--accent, #7c3aed)',
  accentSubtle: 'rgba(124,58,237,.14)',
  ok: 'var(--ok, #047857)',
  danger: 'var(--danger, #b91c1c)',
}

async function get(path, asText = false) {
  try {
    const resp = await fetch(API + path)
    const body = asText && resp.ok ? await resp.text() : await resp.json().catch(() => null)
    if (!resp.ok) return { error: (body && body.error) || `HTTP ${resp.status}` }
    return { data: body }
  } catch (err) {
    return { error: String(err) }
  }
}

async function post(path, body = {}, asText = false) {
  try {
    const resp = await fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await resp.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* markdown */ }
    if (!resp.ok) return { error: (parsed && parsed.error) || `HTTP ${resp.status}` }
    return { data: asText ? text : (parsed !== null ? parsed : text) }
  } catch (err) {
    return { error: String(err) }
  }
}

function Btn({ children, onClick, disabled, kind = 'ghost', title }) {
  const base = {
    borderRadius: '9999px', fontSize: '11px', fontWeight: 500, padding: '5px 12px',
    cursor: disabled ? 'default' : 'pointer', whiteSpace: 'nowrap', opacity: disabled ? 0.55 : 1,
  }
  const skin = kind === 'primary'
    ? { background: T.accent, color: '#fff', border: 'none' }
    : { background: 'transparent', color: T.accent, border: `1px solid ${T.accent}` }
  return _jsx('button', { onClick, disabled, title, style: { ...base, ...skin }, children })
}

function Badge({ children, fg = T.accent, bg = T.accentSubtle, title }) {
  return _jsx('span', {
    title,
    style: {
      display: 'inline-block', fontSize: '10px', lineHeight: 1.6, fontWeight: 600,
      padding: '0 6px', borderRadius: '4px', color: fg, background: bg, whiteSpace: 'nowrap',
    },
    children,
  })
}

function Card({ title, hint, right, children }) {
  return _jsxs('div', {
    style: {
      background: T.card, border: `1px solid ${T.border}`, borderRadius: '8px',
      padding: '14px', marginBottom: '14px', minWidth: 0,
    },
    children: [
      title ? _jsxs('div', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '10px', gap: '8px' },
        children: [
          _jsxs('div', {
            children: [
              _jsx('h3', { style: { margin: 0, fontSize: '13px', fontWeight: 600 }, children: title }),
              hint ? _jsx('div', { style: { fontSize: '11px', color: T.muted, marginTop: '2px' }, children: hint }) : null,
            ],
          }),
          right ? _jsx('div', { style: { flexShrink: 0 }, children: right }) : null,
        ],
      }) : null,
      children,
    ],
  })
}

function Fact({ label, value, title }) {
  return _jsxs('div', {
    title,
    style: { minWidth: 0 },
    children: [
      _jsx('div', { style: { fontSize: '10px', color: T.muted, letterSpacing: '.04em' }, children: label }),
      _jsx('div', { style: { fontSize: '12px', fontWeight: 600, marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: value }),
    ],
  })
}

function Icon({ size = 20 }) {
  return _jsxs('svg', {
    xmlns: 'http://www.w3.org/2000/svg', width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', stroke: T.accent, strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
    children: [
      _jsx('path', { d: 'M4 12h8a4 4 0 0 1 4 4v2' }),
      _jsx('path', { d: 'M4 6h12a4 4 0 0 1 4 4v1' }),
      _jsx('circle', { cx: 4, cy: 6, r: 2, fill: T.accent }),
      _jsx('circle', { cx: 4, cy: 12, r: 2, fill: T.accent }),
      _jsx('circle', { cx: 16, cy: 18, r: 2, fill: T.accent }),
      _jsx('circle', { cx: 20, cy: 11, r: 2, fill: T.accent }),
    ],
  })
}

function Markdown({ text }) {
  const host = typeof window !== 'undefined' && window.__kirocrew_modules
  const R = host && host['@kirocrew/ui'] && host['@kirocrew/ui'].MarkdownRenderer
  if (R) return _jsx(R, { content: text })

  const bold = (line) => line.split(/\*\*(.+?)\*\*/g).map((part, i) => (
    i % 2 ? _jsx('strong', { children: part }, i) : part
  ))
  const nodes = text.split('\n').map((line, i) => {
    const img = line.match(/^!\[([^\]]*)\]\((\S+)\)\s*$/)
    if (img) {
      return _jsx('img', {
        src: img[2], alt: img[1], loading: 'lazy',
        style: { display: 'block', width: '100%', borderRadius: '4px', border: `1px solid ${T.border}`, margin: '8px 0' },
      }, i)
    }
    if (line.startsWith('### ')) return _jsx('h4', { style: { margin: '12px 0 4px', fontSize: '12px' }, children: bold(line.slice(4)) }, i)
    if (line.startsWith('## ')) return _jsx('h3', { style: { margin: '14px 0 6px', fontSize: '13px', color: T.accent }, children: bold(line.slice(3)) }, i)
    if (line.startsWith('# ')) return _jsx('h2', { style: { margin: '4px 0 8px', fontSize: '15px' }, children: bold(line.slice(2)) }, i)
    if (!line.trim()) return _jsx('div', { style: { height: '6px' } }, i)
    return _jsx('p', { style: { margin: '2px 0', fontSize: '12px', lineHeight: 1.5 }, children: bold(line) }, i)
  })
  return _jsx('div', { children: nodes })
}

function StatusCard({ status, fidelity, onChanged, onNote }) {
  const recording = !!(status && status.recording)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const levels = (fidelity && Array.isArray(fidelity.levels)) ? fidelity.levels : []
  const [level, setLevel] = useState(0)
  const chosen = level || (fidelity && fidelity.current) || 9
  const info = levels.find((l) => l.level === chosen) || null

  const toggle = async () => {
    setBusy(true)
    const body = {}
    if (name.trim()) body.name = name.trim()
    if (chosen) body.fidelity = chosen
    const res = recording ? await post('/session/stop') : await post('/session/start', body)
    setBusy(false)
    const failed = res.error || (res.data && res.data.error)
    if (failed) { onNote(failed); onChanged(); return }
    if (recording) {
      const d = res.data || {}
      const browsers = (d.har_browsers || []).join(', ')
      onNote(d.har_entries
        ? `Stopped. network.har holds ${d.har_entries} requests from ${browsers || 'the attached browsers'}.`
        : `Stopped. No browser traffic was captured. ${d.har_advice || ''}`)
    } else {
      setName('')
      onNote(info ? `Recording at ${info.id} — ${info.name}` : 'Recording.')
    }
    onChanged()
  }

  const control = _jsxs(_Fragment, {
    children: [
      recording || !levels.length ? null : _jsx('select', {
        value: String(chosen),
        onChange: (e) => setLevel(Number(e.target.value)),
        title: 'Capture fidelity level',
        style: {
          background: 'transparent', color: T.text, border: `1px solid ${T.border}`,
          borderRadius: '9999px', fontSize: '11px', padding: '4px 8px', maxWidth: '210px',
        },
        children: levels.map((l) => _jsx('option', {
          value: String(l.level),
          children: `${l.id} — ${l.name}`,
        }, l.id)),
      }),
      recording ? null : _jsx('input', {
        value: name,
        placeholder: 'Session name',
        onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) toggle() },
        style: {
          background: 'transparent', color: T.text, border: `1px solid ${T.border}`,
          borderRadius: '9999px', fontSize: '11px', padding: '4px 10px', width: '160px',
        },
      }),
      _jsx('button', {
        onClick: toggle,
        disabled: busy,
        title: recording ? 'Stop and finalize this Flow' : 'Start desktop & network recording',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '6px',
          background: recording ? T.danger : T.accent, color: '#fff', border: 'none',
          padding: '5px 14px', borderRadius: '9999px', fontSize: '11px', fontWeight: 600,
          cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
        },
        children: busy ? '…' : (recording ? '■ Stop and build List' : '● Record'),
      }),
    ],
  })

  const facts = [
    _jsx(Fact, { label: 'Session', value: (status && (status.title || status.id)) || 'none' }, 'sess'),
    _jsx(Fact, { label: 'Started', value: recording ? ago(status.started_at) : '—', title: recording ? stamp(status.started_at) : '' }, 'start'),
    _jsx(Fact, { label: 'Fidelity', value: info ? `${info.id} · ${info.name}` : 'CF-9', title: info ? info.summary : '' }, 'fid'),
    _jsx(Fact, { label: 'Engine', value: 'Flow in-process' }, 'eng'),
  ]

  const panel = (heading, items, colour) => _jsxs('div', {
    style: { border: `1px solid ${T.border}`, borderRadius: '8px', padding: '8px 10px', flex: '1 1 240px', minWidth: 0 },
    children: [
      _jsx('div', { style: { fontSize: '10px', letterSpacing: '.08em', color: colour, marginBottom: '6px' }, children: heading }),
      _jsx('ul', {
        style: { margin: 0, paddingLeft: '16px', fontSize: '11px', color: T.muted, lineHeight: 1.55 },
        children: (items || []).map((text, i) => _jsx('li', { children: text }, String(i))),
      }),
    ],
  })

  const detail = (info && !recording)
    ? _jsxs('div', {
      style: { marginTop: '12px' },
      children: [
        _jsx('div', { style: { fontSize: '11px', color: T.muted, marginBottom: '8px' }, children: `${info.id} · ${info.summary}` }),
        _jsxs('div', {
          style: { display: 'flex', gap: '10px', flexWrap: 'wrap' },
          children: [
            panel('RECORDS', [info.adds || info.records], T.accent),
            panel('WITHHOLDS', [info.withholds || 'Nothing withheld'], T.muted),
          ],
        }),
      ],
    })
    : null

  return _jsx(Card, {
    title: 'Capture state',
    right: _jsxs('span', {
      style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' },
      children: [
        _jsx(Badge, {
          fg: recording ? '#fff' : T.muted,
          bg: recording ? T.danger : 'transparent',
          children: recording ? '● RECORDING' : 'IDLE',
        }),
        control,
      ],
    }),
    children: _jsxs('div', {
      children: [
        _jsx('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px' },
          children: facts,
        }),
        detail,
      ],
    }),
  })
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* legacy */ }
  try {
    const field = document.createElement('textarea')
    field.value = text
    field.setAttribute('readonly', '')
    field.style.position = 'fixed'
    field.style.top = '-1000px'
    document.body.appendChild(field)
    field.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(field)
    return ok
  } catch {
    return false
  }
}

function CopyButton({ text, what }) {
  const [state, setState] = useState('')
  if (!text) return null
  return _jsx('button', {
    type: 'button',
    title: `Copy ${what}:\n${text}`,
    onClick: async (event) => {
      event.stopPropagation()
      const ok = await copyText(text)
      setState(ok ? 'copied' : 'failed')
      setTimeout(() => setState(''), 1400)
    },
    style: {
      font: 'inherit', fontSize: '10px', lineHeight: 1.6, letterSpacing: '.04em',
      padding: '0 7px', borderRadius: '9999px', cursor: 'pointer',
      border: `1px solid ${state === 'failed' ? T.danger : T.border}`,
      background: state === 'copied' ? T.accentSubtle : 'transparent',
      color: state === 'copied' ? T.accent : (state === 'failed' ? T.danger : T.muted),
      whiteSpace: 'nowrap',
    },
    children: state === 'copied' ? '✓ COPIED' : '⧉ COPY',
  })
}

function FlowRow({ flow, selected, onSelect }) {
  const cells = [
    _jsx('button', {
      type: 'button',
      'aria-pressed': selected,
      style: {
        flex: '1 0 100%', minWidth: 0, overflowWrap: 'anywhere', textAlign: 'left',
        font: 'inherit', background: 'transparent', border: 0, padding: 0, cursor: 'pointer',
        color: selected ? T.accent : T.text, fontWeight: selected ? 600 : 400,
      },
      children: flowTitle(flow),
    }, 'title'),
    _jsx('span', { style: { fontSize: '11px', color: T.muted, width: '78px', textAlign: 'right' }, title: stamp(flow.started_at), children: ago(flow.started_at) }, 'age'),
    _jsx('span', { style: { fontSize: '11px', color: T.muted, width: '96px', textAlign: 'right' }, children: `${flow.event_count ?? 0} events` }, 'ev'),
    _jsx('span', { style: { fontSize: '11px', color: T.muted, width: '64px', textAlign: 'right' }, children: `${flow.screenshot_count ?? 0} shots` }, 'sh'),
    _jsx('span', { style: { width: '76px', textAlign: 'right' }, children: _jsx(CopyButton, { text: flow.path, what: 'Flow path' }) }, 'copy'),
    _jsx('span', { style: { width: '48px', textAlign: 'right' }, children: flow.has_list ? _jsx(Badge, { children: 'LIST' }) : null }, 'list'),
    _jsx('span', { style: { width: '46px', textAlign: 'right' }, children: flow.has_har ? _jsx(Badge, { fg: T.muted, bg: 'transparent', children: 'HAR' }) : null }, 'har'),
  ]
  return _jsx('div', {
    onClick: () => onSelect(flow.id),
    style: {
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 8px', padding: '8px 6px',
      borderBottom: `1px solid ${T.border}`, fontSize: '12px', cursor: 'pointer',
      background: selected ? T.accentSubtle : 'transparent', borderRadius: '4px',
    },
    children: cells,
  })
}

function ListsCard({ flows, selected, onSelect }) {
  const built = flows.filter((f) => f.has_list)
  const rows = built.map((f) => {
    const label = f.list_title || flowTitle(f)
    const isSel = f.id === selected
    const cells = [
      _jsx('span', {
        style: {
          flex: '1 1 220px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap', color: isSel ? T.accent : T.text, fontWeight: isSel ? 600 : 400,
        },
        children: label,
      }, 'title'),
      _jsx('span', { style: { fontSize: '11px', color: T.muted, width: '96px', textAlign: 'right' }, title: stamp(f.list_built_at), children: `built ${ago(f.list_built_at)}` }, 'built'),
      _jsx('span', { style: { fontSize: '11px', color: T.muted, width: '64px', textAlign: 'right' }, children: `${f.screenshot_count ?? 0} shots` }, 'sh'),
    ]
    return _jsx('div', {
      onClick: () => onSelect(f.id),
      style: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 6px',
        borderBottom: `1px solid ${T.border}`, fontSize: '12px', cursor: 'pointer',
        background: isSel ? T.accentSubtle : 'transparent', borderRadius: '4px',
      },
      children: cells,
    }, f.id)
  })
  return _jsx(Card, {
    title: `Lists (${built.length})`,
    hint: built.length ? 'Pick one to read it beside.' : 'None built yet.',
    children: rows.length ? _jsx('div', { children: rows }) : null,
  })
}

function ListPane({ flowId, flow, listTypes }) {
  const [markdown, setMarkdown] = useState('')
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')
  const [type, setType] = useState('standard')

  const load = useCallback(async () => {
    setNote('')
    const res = await get(`/flows/${flowId}/list.md`, true)
    if (res.error) { setMarkdown(''); setNote(res.error); return }
    setMarkdown(rewriteScreenshots(res.data || '', API_ABS, flowId))
  }, [flowId])

  useEffect(() => { setMarkdown(''); load() }, [load])

  const build = async () => {
    setBusy('build'); setNote('')
    const res = await post(`/flows/${flowId}/build-list?type=${encodeURIComponent(type)}`, {}, true)
    setBusy('')
    if (res.error) { setNote(res.error); return }
    setMarkdown(rewriteScreenshots(res.data || '', API_ABS, flowId))
    setNote(`Built ${type} document.`)
  }

  const derive = async () => {
    setBusy('script'); setNote('')
    const res = await post(`/flows/${flowId}/to-script`)
    setBusy('')
    if (res.error) { setNote(res.error); return }
    const count = (res.data && res.data.script && (res.data.script.actions || []).length) || 0
    setNote(`Derived action Script with ${count} steps.`)
  }

  const plan = async () => {
    setBusy('replay'); setNote('')
    const res = await post(`/flows/${flowId}/replay`)
    setBusy('')
    if (res.error) { setNote(res.error); return }
    const actions = (res.data && res.data.ran_actions) || 0
    setNote(`Dry-run replay planned: ${actions} actions verified without input synthesis.`)
  }

  const typesList = listTypes.length ? listTypes : [
    { type: 'standard', name: 'Standard List' },
    { type: 'process_map', name: 'Process Map' },
    { type: 'sipoc', name: 'SIPOC Diagram' },
    { type: 'current_vs_ideal', name: 'Current vs Ideal State' },
    { type: 'har_analysis', name: 'HAR Network Analysis' },
  ]

  const picker = _jsx('select', {
    value: type,
    onChange: (e) => setType(e.target.value),
    style: {
      background: 'transparent', color: T.text, border: `1px solid ${T.border}`,
      borderRadius: '9999px', fontSize: '11px', padding: '4px 8px',
    },
    children: typesList.map((t) => _jsx('option', { value: t.type, children: t.name }, t.type)),
  })

  const actions = [
    picker,
    _jsx(Btn, { kind: 'primary', disabled: !!busy, onClick: build, children: busy === 'build' ? 'Building…' : 'Build List' }, 'b'),
    _jsx(Btn, { disabled: !!busy, onClick: derive, title: 'Derive an action script', children: busy === 'script' ? 'Deriving…' : 'To Script' }, 's'),
    _jsx(Btn, { disabled: !!busy, onClick: plan, title: 'Simulate dry-run replay', children: busy === 'replay' ? 'Planning…' : 'Replay plan' }, 'r'),
  ]

  const body = markdown
    ? _jsx('div', { style: { maxHeight: '620px', overflow: 'auto', paddingRight: '6px' }, children: _jsx(Markdown, { text: markdown }) })
    : _jsx('div', { style: { fontSize: '11px', color: T.muted }, children: 'Loading list…' })

  return _jsx(Card, {
    title: flow ? flowTitle(flow) : 'List',
    hint: flow ? `${flow.event_count ?? 0} events · ${flow.screenshot_count ?? 0} screenshots` : '',
    right: actions,
    children: _jsxs(_Fragment, {
      children: [
        note ? _jsx('div', {
          style: {
            fontSize: '11px', color: T.text, background: T.accentSubtle, border: `1px solid ${T.border}`,
            borderRadius: '4px', padding: '6px 8px', marginBottom: '8px',
          },
          children: note,
        }) : null,
        body,
      ],
    }),
  })
}

function ScriptsCard({ scripts, onRan }) {
  const [busy, setBusy] = useState('')
  const rows = (scripts || []).map((s) => _jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 0', borderBottom: `1px solid ${T.border}`, fontSize: '12px' },
    children: [
      _jsx('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: s.title || s.id }),
      _jsx('span', { style: { fontSize: '11px', color: T.muted }, children: `${s.action_count ?? 0} actions` }),
      _jsx(Btn, {
        disabled: busy === s.id,
        title: 'Validate dry-run execution',
        onClick: async () => {
          setBusy(s.id)
          const res = await post(`/scripts/${s.id}/run`)
          setBusy('')
          onRan(res.error ? res.error : `${s.title || s.id}: dry run verified ${res.data && res.data.ran_actions} runnable actions.`)
        },
        children: busy === s.id ? 'Checking…' : 'Dry run',
      }),
    ],
  }, s.id))
  return _jsx(Card, {
    title: `Scripts (${(scripts || []).length})`,
    hint: 'Derived action sequences with dry-run safety verification.',
    children: rows.length ? _jsx('div', { children: rows }) : null,
  })
}

function InterfacesCard({ interfaces, selected, onChanged, onNote }) {
  const [busy, setBusy] = useState('')
  const [open, setOpen] = useState('')
  const [detail, setDetail] = useState(null)
  const run = async (key, path, done) => {
    setBusy(key)
    const res = await post(path)
    setBusy('')
    onNote(res.error ? res.error : done(res.data || {}))
    onChanged()
  }
  const checksBadge = (i) => !i.checks
    ? _jsx(Badge, { fg: T.muted, bg: 'transparent', children: 'Not checked' })
    : i.checks.ok
      ? _jsx(Badge, { fg: '#fff', bg: T.ok, title: `Replayed ${i.checks.replay?.matched ?? 0} of ${i.checks.replay?.total ?? 0} recorded requests`, children: 'Checks pass' })
      : _jsx(Badge, { fg: '#fff', bg: T.danger, title: (i.checks.checks || []).filter((c) => !c.ok).map((c) => c.name).join(', '), children: 'Checks fail' })
  const modelBadge = (i) => i.model
    ? _jsx(Badge, { fg: i.model.ok ? '#fff' : T.text, bg: i.model.ok ? T.ok : T.accentSubtle, title: `${i.model.provider} ${i.model.validated_at}`, children: `Model ${i.model.passed}/${i.model.total} · ${i.model.model}` })
    : _jsx(Badge, { fg: T.muted, bg: 'transparent', children: 'No model check' })
  const toggle = async (id) => {
    if (open === id) { setOpen(''); setDetail(null); return }
    setOpen(id); setDetail(null)
    const res = await get(`/interfaces/${id}`)
    if (res.error) { onNote(res.error); return }
    setDetail(res.data)
  }
  const rows = (interfaces || []).map((i) => _jsxs('div', {
    style: { padding: '6px 0', borderBottom: `1px solid ${T.border}`, fontSize: '12px' },
    children: [
      _jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        children: [
          _jsx('span', { style: { flex: '1 1 160px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: i.name, children: i.title || i.id }),
          _jsx('span', { style: { fontSize: '11px', color: T.muted }, children: `${i.commands} commands${i.writes ? ` · ${i.writes} write` : ''}` }),
          checksBadge(i),
          modelBadge(i),
          _jsx(Btn, {
            disabled: !!busy, title: 'Compile, describe, help for every command, replay the recorded requests, refuse unconfirmed writes',
            onClick: () => run(i.id, `/interfaces/${i.id}/validate`, (d) => `${i.title}: ${d.checks?.ok ? 'all checks pass' : 'some checks fail'} (replayed ${d.checks?.replay?.matched ?? 0} of ${d.checks?.replay?.total ?? 0} recorded requests).`),
            children: busy === i.id ? 'Checking…' : 'Validate',
          }),
          _jsx(Btn, { onClick: () => toggle(i.id), children: open === i.id ? 'Hide' : 'Details' }),
        ],
      }),
      open === i.id && detail ? _jsxs('div', {
        style: { marginTop: '6px', fontSize: '11px', color: T.muted, overflowWrap: 'anywhere' },
        children: [
          _jsx('div', { children: `CLI: ${i.cli_path}` }),
          _jsx('div', { children: `Agent skill: ${i.skill_path}` }),
          ...(i.warnings || []).map((w, n) => _jsx('div', { style: { color: T.danger }, children: w }, 'w' + n)),
          ...(detail.manifest?.commands || []).map((c) => _jsx('div', {
            style: { fontFamily: 'monospace', color: T.text }, children: `${c.name}  ${c.method} ${c.path}  (${c.risk})`,
          }, c.name)),
        ],
      }) : null,
    ],
  }, i.id))
  return _jsx(Card, {
    title: `Interfaces (${(interfaces || []).length})`,
    hint: 'Agent CLIs built from each flow\'s HAR and steps. They plan requests by default; agents call them through Flow\'s MCP tools.',
    right: _jsx(Btn, {
      kind: 'primary', disabled: !selected || !!busy, title: 'Generate the agent CLI for the selected flow',
      onClick: () => run('gen', `/flows/${selected}/interface`, (d) => `Generated ${d.interface?.name} with ${d.interface?.commands ?? 0} commands; ${d.interface?.checks?.ok ? 'checks pass' : 'checks fail'}.`),
      children: busy === 'gen' ? 'Generating…' : 'Generate from selected flow',
    }),
    children: rows.length ? _jsx('div', { children: rows }) : null,
  })
}

function SkillsCard({ skills }) {
  const [open, setOpen] = useState(false)
  const rows = (skills || []).map((s) => _jsx('div', {
    style: { padding: '5px 0', borderBottom: `1px solid ${T.border}`, fontSize: '12px' },
    children: s.name,
  }, s.name))
  return _jsx(Card, {
    title: `Skills (${(skills || []).length})`,
    hint: 'Reusable skills',
    right: _jsx(Btn, { onClick: () => setOpen(!open), children: open ? 'Hide' : 'Show' }),
    children: open ? _jsx('div', { children: rows }) : null,
  })
}

const BROWSER_LABELS = { chrome: 'Chrome', edge: 'Edge', brave: 'Brave', vivaldi: 'Vivaldi', firefox: 'Firefox' }

function BrowsersCard({ readiness, capture, onChanged, onNote }) {
  const [busy, setBusy] = useState('')
  const recording = !!capture
  // While recording, the live capture list is the truth; otherwise show what is debuggable now.
  const rows = recording ? (capture.browsers || []) : ((readiness && readiness.debuggable) || [])
  const advice = recording ? capture.advice : readiness && readiness.advice
  const launchable = (readiness && readiness.launchable) || []

  const launch = async (kind) => {
    setBusy(kind)
    const res = await post('/browsers/launch', { browser: kind })
    setBusy('')
    onNote(res.error
      ? `Launch failed: ${res.error}`
      : `${BROWSER_LABELS[kind] || kind} opened minimized on port ${res.data.port}${res.data.reused ? ' (already running)' : ''}. Restore it from the taskbar; Flow records its traffic while a recording runs.`)
    setTimeout(onChanged, 2500)
  }

  return _jsx(Card, {
    title: 'HAR capture browsers',
    hint: recording
      ? `${capture.attached || 0} attached · ${capture.entries || 0} requests captured`
      : 'Flow attaches to every debuggable browser while recording (CDP for Chromium, WebDriver BiDi for Firefox).',
    children: _jsxs('div', {
      style: { display: 'flex', flexDirection: 'column', gap: '6px' },
      children: [
        ...rows.map((b) => _jsxs('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' },
          children: [
            _jsx('strong', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: b.browser }),
            _jsx('span', { style: { fontSize: '11px', color: T.muted }, children: `${String(b.protocol).toUpperCase()} :${b.port}` }),
            recording ? _jsx(Badge, {
              fg: b.state === 'attached' ? T.ok : T.muted,
              bg: b.state === 'attached' ? 'rgba(4,120,87,.15)' : 'transparent',
              children: `${b.state} · ${b.entries} req`,
            }) : _jsx(Badge, { fg: T.ok, bg: 'rgba(4,120,87,.15)', children: 'ready' }),
          ],
        }, `${b.protocol}${b.port}`)),
        advice ? _jsx('div', { role: 'status', style: { fontSize: '11px', color: T.muted }, children: advice }) : null,
        launchable.length ? _jsxs('div', {
          style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '4px' },
          children: [
            _jsx('span', { style: { fontSize: '11px', color: T.muted, alignSelf: 'center' }, children: 'Launch capture browser:' }),
            ...launchable.map((kind) => _jsx(Btn, {
              disabled: !!busy,
              title: `Open ${BROWSER_LABELS[kind] || kind} on a separate Flow profile with a loopback debug port`,
              onClick: () => launch(kind),
              children: busy === kind ? 'Opening…' : (BROWSER_LABELS[kind] || kind),
            }, kind)),
          ],
        }) : null,
      ],
    }),
  })
}

function ExtensionsCard({ bridge, onChanged, onNote }) {
  const [busy, setBusy] = useState('')
  const act = async (action, body, label) => {
    setBusy(label)
    const res = await post(`/extension-bridge/${action}`, body)
    setBusy('')
    if (res.error) onNote(`${action} failed: ${res.error}`)
    onChanged()
  }
  if (!bridge) return null
  const clients = bridge.clients || []
  const pending = bridge.pending || []
  const row = { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', padding: '4px 0', borderBottom: `1px solid ${T.border}` }

  return _jsx(Card, {
    title: 'Browser extensions',
    hint: bridge.running
      ? `Bridge on 127.0.0.1:${bridge.port}. Paired extensions stream HAR from their browser. Crew's AI can drive a browser only after you tick "Allow Crew full control" in that browser's Flow Extension settings.`
      : `Bridge is not running: ${bridge.error || 'unknown error'}`,
    children: _jsxs('div', {
      children: [
        ...pending.map((p) => _jsxs('div', {
          role: 'alert',
          style: { ...row, background: T.accentSubtle, padding: '6px', borderRadius: '4px' },
          children: [
            _jsx('span', { style: { flex: '1 1 auto', minWidth: 0 }, children: `Pair request: ${p.client} (${p.age_seconds}s ago; expires at 60s)` }),
            _jsx(Btn, { kind: 'primary', disabled: !!busy, onClick: () => act('approve', { nonce: p.nonce, remember: true }, p.nonce), children: 'Approve' }),
            _jsx(Btn, { disabled: !!busy, onClick: () => act('deny', { nonce: p.nonce }, p.nonce), children: 'Deny' }),
          ],
        }, p.nonce)),
        ...clients.map((c) => _jsxs('div', {
          style: row,
          children: [
            _jsx('strong', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: `${c.browser || 'browser'} · ${c.name}` }),
            _jsx(Badge, {
              fg: c.connected ? T.ok : T.muted,
              bg: c.connected ? 'rgba(4,120,87,.15)' : 'transparent',
              children: c.connected ? 'connected' : 'offline',
            }),
            _jsx(Btn, {
              disabled: !!busy,
              title: 'Forget this extension; it must pair again',
              onClick: () => act('revoke', { client_id: c.client_id }, c.client_id),
              children: 'Revoke',
            }),
          ],
        }, c.client_id)),
        !clients.length && !pending.length ? _jsx('div', {
          style: { fontSize: '11px', color: T.muted },
          children: 'No extension paired yet. Open the Flow extension popup in Brave, Chrome, Edge or Firefox; its pair request appears here.',
        }) : null,
      ],
    }),
  })
}

export default function Flow() {
  const [status, setStatus] = useState(null)
  const [flows, setFlows] = useState([])
  const [scripts, setScripts] = useState([])
  const [ifaces, setIfaces] = useState([])
  const [skills, setSkills] = useState([])
  const [listTypes, setListTypes] = useState([])
  const [fidelity, setFidelity] = useState(null)
  const [extensions, setExtensions] = useState(null)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState('')
  const [note, setNote] = useState('')
  const [refreshing, setRefreshing] = useState(false)

  const [bridge, setBridge] = useState(null)

  const load = useCallback(async () => {
    const [st, fl, sc, sk, lt, fd, ex, br, ifc] = await Promise.all([
      get('/status'), get('/flows'), get('/scripts'), get('/skills'),
      get('/list-types'), get('/fidelity'), get('/extensions'), get('/extension-bridge'), get('/interfaces'),
    ])
    if (br.data) setBridge(br.data)
    if (ifc.data) setIfaces(Array.isArray(ifc.data.interfaces) ? ifc.data.interfaces : [])
    setError(st.error || fl.error || '')
    if (st.data) setStatus(st.data)
    if (fl.data) setFlows(Array.isArray(fl.data.flows) ? fl.data.flows : [])
    if (sc.data) setScripts(Array.isArray(sc.data.scripts) ? sc.data.scripts : [])
    if (sk.data) setSkills(Array.isArray(sk.data.skills) ? sk.data.skills : [])
    if (lt.data) setListTypes(Array.isArray(lt.data.types) ? lt.data.types : [])
    if (fd.data) setFidelity(fd.data)
    if (ex.data) setExtensions(ex.data)
  }, [])

  const recording = !!(status && status.recording)
  const pairing = !!(bridge && bridge.pending && bridge.pending.length)
  useEffect(() => {
    load()
    // Poll fast while recording (live counts) or while a pair request waits (it expires in 60 s).
    const timer = setInterval(load, recording || pairing ? 3000 : 15000)
    return () => clearInterval(timer)
  }, [load, recording, pairing])

  useEffect(() => {
    if (!selected && flows.length) setSelected(flows[0].id)
  }, [flows, selected])

  const current = useMemo(() => flows.find((f) => f.id === selected) || null, [flows, selected])
  const columns = {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 560px), 1fr))',
    columnGap: '16px', alignItems: 'start', minWidth: 0,
  }

  const header = _jsxs('div', {
    style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '10px', flexWrap: 'wrap' },
    children: [
      _jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px' },
        children: [
          _jsx(Icon, {}),
          _jsx('h2', { style: { margin: 0, fontSize: '18px' }, children: 'Flow' }),
          _jsx(Badge, { children: `${flows.length} flows` }),
        ],
      }),
      _jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px' },
        children: [
          _jsx('span', { style: { fontSize: '11px', color: T.muted }, children: 'Native in-process' }),
          _jsx(Btn, {
            disabled: refreshing,
            onClick: async () => { setRefreshing(true); await load(); setRefreshing(false) },
            children: refreshing ? '↻ Loading…' : '↻ Refresh',
          }),
          _jsx('span', { style: { fontSize: '10px', color: T.muted }, children: `v${VERSION}` }),
        ],
      }),
    ],
  })

  return _jsxs('div', {
    style: { position: 'relative', width: '100%', minWidth: 0, boxSizing: 'border-box', margin: 0, padding: '16px', color: T.text },
    children: [
      header,
      _jsx(FlowChat, {}),
      error ? _jsx('div', {
        style: { fontSize: '11px', color: T.danger, border: `1px solid ${T.danger}`, borderRadius: '4px', padding: '6px 8px', marginBottom: '10px' },
        children: error,
      }) : null,
      note ? _jsx('div', {
        style: { fontSize: '11px', background: T.accentSubtle, border: `1px solid ${T.border}`, borderRadius: '4px', padding: '6px 8px', marginBottom: '10px' },
        children: note,
      }) : null,
      _jsxs('div', {
        style: columns,
        children: [
          _jsx(StatusCard, { status, fidelity, onChanged: load, onNote: setNote }),
          _jsx(BrowsersCard, { readiness: extensions, capture: recording ? status.har : null, onChanged: load, onNote: setNote }),
          _jsx(ExtensionsCard, { bridge, onChanged: load, onNote: setNote }),
        ],
      }),
      _jsxs('div', {
        style: columns,
        children: [
          _jsx(Card, {
            title: 'Flows',
            hint: flows.length ? 'Newest first. Select a flow to read its details.' : 'No recordings found.',
            children: flows.length
              ? _jsx('div', {
                role: 'region', 'aria-label': 'Recorded flows', tabIndex: 0,
                style: { maxHeight: '64vh', overflow: 'auto', scrollbarGutter: 'stable' },
                children: flows.map((f) => _jsx(FlowRow, { flow: f, selected: f.id === selected, onSelect: setSelected }, f.id)),
              })
              : null,
          }),
          selected ? _jsx('div', {
            style: { minWidth: 0, overflowWrap: 'anywhere' },
            children: _jsx(ListPane, { flowId: selected, flow: current, listTypes }, selected),
          }) : null,
        ],
      }),
      _jsxs('div', {
        style: columns,
        children: [
          _jsx('div', {
            role: 'region', 'aria-label': 'Built lists', tabIndex: 0,
            style: { maxHeight: '48vh', overflow: 'auto', minWidth: 0 },
            children: _jsx(ListsCard, { flows, selected, onSelect: setSelected }),
          }),
          _jsxs('div', {
            style: { minWidth: 0 },
            children: [
              _jsx(ScriptsCard, { scripts, onRan: setNote }),
              _jsx(InterfacesCard, { interfaces: ifaces, selected, onChanged: load, onNote: setNote }),
            ],
          }),
        ],
      }),
    ],
  })
}
