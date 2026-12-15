/**
 * Self-check suite for Flow UI logic and manifest agreement.
 * Run with: node ui/selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTs, ago, stamp, rewriteScreenshots, flowTitle } from './fmt.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
let failures = 0

function check(name, condition, detail) {
  if (condition) { console.log(`  ok   ${name}`); return }
  failures += 1
  console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ''}`)
}

// Timestamps
const NANO = '2026-09-06T14:32:41.078239100Z'
const parsed = parseTs(NANO)
check('nanosecond timestamp parses', Number.isFinite(parsed), String(parsed))
check('millisecond timestamp still parses', parseTs('2026-09-06T14:32:41.078Z') === parsed)
check('second timestamp still parses', Number.isFinite(parseTs('2026-09-06T14:32:41Z')))
check('a non-timestamp is not a date', !Number.isFinite(parseTs(null)) && !Number.isFinite(parseTs('')))
check('ago() degrades to a dash, never NaN', ago(undefined) === '—', ago(undefined))
check('stamp() degrades to empty', stamp('nope') === '')
const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString()
check('ago() reports minutes', /^\d+m ago$/.test(ago(recent)), ago(recent))

// Screenshot rewriting
const LINE = '![Step 1](screenshots/000038-annotated.png)'
const BASE = 'http://127.0.0.1:8765/api/apps/flow'
const rewritten = rewriteScreenshots(LINE, BASE, 'abc-123')
check(
  'relative screenshot points at the flow route',
  rewritten === `![Step 1](${BASE}/flows/abc-123/screenshots/000038-annotated.png)`,
  rewritten,
)
check('rewritten src is absolute http URL', /^!\[Step 1\]\(http:\/\//.test(rewritten), rewritten)
const absolute = '![shot](https://example.com/screenshots/a.png)'
check('an absolute image link is left alone', rewriteScreenshots(absolute, BASE, 'x') === absolute)
const traversal = '![x](screenshots/../../secret.png)'
check('a traversal name is not rewritten into the proxy route', rewriteScreenshots(traversal, BASE, 'x') === traversal)

// Titles
check('a titled Flow shows its title', flowTitle({ title: 'Payment Checkout' }) === 'Payment Checkout')
check('an untitled Flow falls back to a short id', flowTitle({ id: '4f5178ba-0827-431c' }) === 'Untitled · 4f5178ba')

// Manifest agreement
const manifest = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'))
const panel = readFileSync(join(here, 'index.mjs'), 'utf8')
const declared = (panel.match(/export const VERSION = '([^']+)'/) || [])[1]
check('panel version matches app.json', declared === manifest.version, `${declared} vs ${manifest.version}`)
check('manifest name is flow', manifest.name === 'flow', manifest.name)
check('manifest displayName is Flow', manifest.displayName === 'Flow', manifest.displayName)
check('manifest page route is /flow', manifest.ui.pages[0].route === '/flow', manifest.ui.pages[0].route)
check('manifest permissions include /api/apps/flow/*', manifest.permissions.api.includes('/api/apps/flow/*'))
check('manifest declares backend hook', manifest.backend.hooks.routes === 'backend.routes:register_routes')

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
