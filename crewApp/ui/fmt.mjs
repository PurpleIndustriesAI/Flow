/**
 * Pure helpers for the Flow panel.
 */

/** Parse a timestamp to epoch ms, or NaN when it is not one. */
export function parseTs(value) {
  if (typeof value !== 'string' || !value) return NaN
  // Keep at most 3 fractional digits; drop the rest before Date sees them.
  const normalized = value.replace(/\.(\d{3})\d+/, '.$1')
  return Date.parse(normalized)
}

/** Human relative age of a timestamp ("3m ago"), or a dash. */
export function ago(value) {
  const ms = parseTs(value)
  if (!Number.isFinite(ms)) return '—'
  const secs = Math.round((Date.now() - ms) / 1000)
  if (secs < 0) return 'just now'
  if (secs < 60) return `${secs}s ago`
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** Absolute local time of a timestamp, for a tooltip. */
export function stamp(value) {
  const ms = parseTs(value)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleString()
}

/**
 * Point every relative screenshot link in a List at this app's API route.
 * `apiBase` must be an absolute URL (e.g. `http://.../api/apps/flow`).
 */
export function rewriteScreenshots(markdown, apiBase, flowId) {
  if (typeof markdown !== 'string') return ''
  return markdown.replace(
    /\]\(screenshots\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\)/g,
    (_all, name) => `](${apiBase}/flows/${encodeURIComponent(flowId)}/screenshots/${encodeURIComponent(name)})`,
  )
}

/** A Flow's display title, falling back to a short id when it has none. */
export function flowTitle(flow) {
  const title = (flow && typeof flow.title === 'string' && flow.title.trim()) || ''
  if (title) return title
  const id = (flow && flow.id) || ''
  return id ? `Untitled · ${String(id).slice(0, 8)}` : 'Untitled'
}
