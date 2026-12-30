// HTTP front for the mock bank, plus a control panel and JSON control API under /__mock
// (HTTP Basic auth: any user name, MOCK_ADMIN_TOKEN as password). State is kept in memory and,
// unless MOCK_STATE_PATH=memory, saved to a JSON file after every request.
//
// Local and QA use only: it accepts any client, keeps decrypted payloads and has no rate limits.

import { createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { Bank, FAULTS, mxDateTime, OPERATIONS, QUOTA_REJECTIONS, TIMEZONE } from './bank.js'

const PANEL = '/__mock'
const MAX_BODY = 1024 * 1024

/** Settings from environment variables. SCL_* names let the mock share the backend's sandbox .env file. */
export function configFromEnv(env = process.env) {
  return {
    host: env.MOCK_HOST || '127.0.0.1',
    port: Number(env.MOCK_PORT || 9180),
    key: env.MOCK_SCL_API_KEY || env.SCL_API_KEY || '',
    secret: env.MOCK_SCL_API_SECRET || env.SCL_API_SECRET || '',
    adminToken: env.MOCK_ADMIN_TOKEN || '',
    firms: parseFirms(env.MOCK_FIRMS || ''),
    statePath: env.MOCK_STATE_PATH || resolve(dirname(new URL(import.meta.url).pathname), '../state/bank.json'),
    timeoutSeconds: Number(env.MOCK_TIMEOUT_SECONDS ?? 25),
  }
}

function parseFirms(value) {
  return Object.fromEntries(value.split(',').map(s => s.trim()).filter(Boolean).map(entry => {
    const [id, ...name] = entry.split(':')
    return [id.trim(), name.join(':').trim() || `DESPACHO ${id.trim()}`]
  }))
}

export function missingSettings(config) {
  return [['key', 'MOCK_SCL_API_KEY (or SCL_API_KEY)'], ['secret', 'MOCK_SCL_API_SECRET (or SCL_API_SECRET)'], ['adminToken', 'MOCK_ADMIN_TOKEN']]
    .filter(([key]) => !config[key]).map(([, name]) => name)
}

/**
 * A one-line-per-event console logger for the running mock: time (Mexico City), level, then the message.
 * Never given tokens, keys or credentials. Tests create servers without one, so they stay quiet.
 */
export function consoleLogger(out = console, clock = () => new Date()) {
  const line = (level, message) => `${mxDateTime(clock())}  ${level.padEnd(5)}  ${message}`
  return {
    info: message => out.log(line('INFO', message)),
    warn: message => out.warn(line('WARN', message)),
    error: message => out.error(line('ERROR', message)),
  }
}

const SILENT = { info() {}, warn() {}, error() {} }
const OPERATION_NAMES = { auth: 'token', keys: 'keys', keys_by_id: 'keys by id', submit: 'gestiones', search: 'search' }

export function createMockServer(config, { now, logger = SILENT } = {}) {
  const log = logger
  const missing = missingSettings(config)
  if (missing.length) throw new Error(`Write ${missing.join(', ')} in the mock's .env file (see .env.example).`)
  const persist = config.statePath !== 'memory'
  const newBank = () => new Bank({ key: config.key, secret: config.secret, firms: config.firms, now })
  let bank = load()
  const holds = new Set()

  function load() {
    if (!persist) return newBank()
    try {
      const data = JSON.parse(readFileSync(config.statePath, 'utf8'))
      // Credentials or firms changed in .env: start over rather than keep answering with the old ones.
      if (data.key !== config.key || data.secret !== config.secret || JSON.stringify(data.firms) !== JSON.stringify(config.firms)) {
        log.warn('The API key, secret or MOCK_FIRMS changed since the saved state: starting a fresh bank (new keys, no gestiones).')
        return newBank()
      }
      const loaded = Bank.fromJSON(data, { now })
      log.info(`Loaded the saved state: ${loaded.accepted().length} gestión(es) stored.`)
      return loaded
    } catch (error) {
      if (error.code === 'ENOENT') log.info('No saved state yet: starting a fresh bank.')
      else log.warn(`Could not read the saved state (${error.message}): starting a fresh bank.`)
      return newBank()
    }
  }

  function save() {
    if (!persist) return
    mkdirSync(dirname(config.statePath), { recursive: true, mode: 0o700 })
    const temporary = `${config.statePath}.tmp`
    writeFileSync(temporary, JSON.stringify(bank), { mode: 0o600 })
    renameSync(temporary, config.statePath)
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://mock.local')
      const path = '/' + url.pathname.replace(/^\/+|\/+$/g, '')
      const raw = await readBody(req)
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.at(-1) : String(v)]))
      if (path === PANEL || path.startsWith(PANEL + '/')) return control(req.method, path.slice(PANEL.length) || '/', headers, raw, url, res)

      const body = parseBody(headers, raw)
      const lastBefore = bank.received.at(-1), faultsBefore = bank.pendingFaults()
      const result = bank.handle(req.method, path, headers, body)
      save()
      const record = bank.received.at(-1) !== lastBefore ? bank.received.at(-1) : null
      const injected = record && faultsBefore[record.operation]?.length > (bank.pendingFaults()[record.operation]?.length ?? 0)
        ? faultsBefore[record.operation][0] : null
      logBankCall(req.method, path, body, record, injected, result)
      if (result.fault) {
        // Hold the connection past ADC's 20 s timeout, then drop it so the client sees a network failure.
        const timer = setTimeout(() => { holds.delete(timer); req.socket.destroy() }, config.timeoutSeconds * 1000)
        holds.add(timer)
        return
      }
      if (result.status === 204) { res.writeHead(204, result.headers ?? {}); return res.end() }
      send(res, result.status, result.body, result.headers)
    } catch (error) {
      if (!res.headersSent) send(res, error.status ?? 500, { mensaje: error.status ? error.message : 'Mock server error.' })
      if (error.status) log.warn(`${req.method} ${req.url} → ${error.status} ${error.message}`)
      else log.error(`${req.method} ${req.url} → 500 mock server error: ${error.stack ?? error}`)
    }
  })

  // ---------------------------------------------------------------- logging

  /** One line per bank call: what ADC asked for and what the mock answered. Successes INFO, refusals WARN, auth and 5xx ERROR. */
  function logBankCall(method, path, body, record, injected, result) {
    if (!record) return log.warn(`${method} ${path} → 404 unknown endpoint (ADC called a path the bank does not have)`)
    const name = OPERATION_NAMES[record.operation] ?? record.operation
    const fault = injected === null ? '' : ` [injected fault: ${injected}]`
    if (result.fault) {
      const what = result.fault === 'timeout_before' ? 'not processed' : 'processed (a gestión is stored), but the answer is withheld'
      return log.warn(`${name}: ${what}; holding the connection ${config.timeoutSeconds} s, then dropping it${fault}`)
    }
    const status = result.status, answer = result.body ?? {}
    const folio = answer.folio ?? result.headers?.['x-folio']
    const tail = `${folio ? ` · folio ${folio}` : ''}${fault}`
    const reason = [answer.mensaje ?? answer.error_description ?? answer.error, ...(answer.detalles ?? []).filter(Boolean)].filter(Boolean).join(' — ')
    const level = status === 401 || status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'
    if (level !== 'info') {
      const hint = status === 401 && record.operation === 'auth' ? ' (check SCL_API_KEY / SCL_API_SECRET against MOCK_SCL_API_KEY / MOCK_SCL_API_SECRET)'
        : status === 401 ? ' (token or access id missing, expired or revoked)' : ''
      const clients = (record.gestiones ?? []).map(g => g.cliente).filter(Boolean)
      return log[level](`${name} → ${status} ${reason}${clients.length ? ` · ${clients.join(', ')}` : ''}${hint}${tail}`)
    }
    switch (record.operation) {
      case 'auth':
        return log.info(`token → ${status} issued, expires in ${answer.expires_in} s${tail}`)
      case 'keys':
      case 'keys_by_id':
        return log.info(`${name} → ${status} access ${answer.resultado?.idAcceso}, expires ${answer.resultado?.fechaHoraExpiracion}${tail}`)
      case 'search': {
        const found = answer.resultado?.paginacion?.totalRegistros ?? 0
        return log.info(`search → ${status} ${record.cliente ?? ''}: ${found} gestión(es), ${body.fechaInicio} to ${body.fechaFin}, page ${body.numeroPagina}${tail}`)
      }
      case 'submit': {
        ;(record.gestiones ?? []).forEach((g, i) => {
          const describe = `${g.cliente ?? '?'} (gestión ${g.id ?? 'sin id'}, firm ${g.idDespacho ?? '?'}, gestor ${g.idGestor ?? '?'}, action ${g.idAccion}, result ${g.idResultado})`
          const problem = record.problems?.[i]
          if (problem) log.warn(`gestiones → ${status} rejected ${describe}: ${problem}${tail}`)
          else log.info(`gestiones → ${status} accepted ${describe}; ${bank.usedToday(g.cliente)} of ${bank.dailyLimit} used today${tail}`)
        })
        if (injected === 'ambiguous_201') log.warn(`gestiones → 201 answered without folio or result (ambiguous success)${fault}`)
        return undefined
      }
    }
  }
  server.on('close', () => { for (const timer of holds) clearTimeout(timer); holds.clear() })

  // ---------------------------------------------------------------- control panel and API

  function control(method, action, headers, raw, url, res) {
    if (action === '/health' && method === 'GET') return send(res, 200, { ok: true })
    if (!adminAuthorized(headers)) {
      if (headers.authorization) log.warn(`panel ${method} ${action} → 401 wrong MOCK_ADMIN_TOKEN`)
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="SCL mock", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Unauthorized\n')
    }
    if (method === 'GET' && action === '/') return html(res, panel(url.searchParams.get('client')))
    if (method === 'GET' && action === '/state') return send(res, 200, state())
    if (method === 'GET' && action === '/usage') {
      try { return send(res, 200, { client: url.searchParams.get('client'), used: bank.usedToday(url.searchParams.get('client') ?? ''), limit: bank.dailyLimit }) }
      catch (e) { return send(res, 422, { mensaje: e.message }) }
    }
    if (method !== 'POST') return send(res, 404, { mensaje: 'Unknown control action.' })
    // Browsers resend Basic credentials to any site's request. Forms must carry the CSRF token; other
    // writes must be application/json, which a cross-site page cannot send without a CORS preflight.
    const isForm = (headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')
    const isJson = /^application\/json\s*(;|$)/i.test(headers['content-type'] ?? '')
    if (!isForm && !isJson) return send(res, 415, { mensaje: 'Use application/json, or the panel forms.' })
    const input = parseBody(headers, raw)
    if (isForm && input.csrf !== csrf()) { log.warn(`panel ${action} → 403 invalid CSRF token (reload the panel)`); return send(res, 403, { mensaje: 'Invalid CSRF token.' }) }
    let message
    try {
      message = apply(action, input)
      save()
      log.info(`panel ${action}: ${message}`)
    } catch (e) {
      if (!(e instanceof RangeError || e instanceof TypeError)) throw e
      log.warn(`panel ${action} → 422 ${e.message}`)
      return isForm ? redirect(res, 'error', e.message) : send(res, 422, { mensaje: e.message })
    }
    return isForm ? redirect(res, 'ok', message) : send(res, 200, { mensaje: message })
  }

  function apply(action, input) {
    const scalar = name => (input[name] === undefined || input[name] === null ? undefined : String(input[name]).trim())
    const client = () => scalar('client') ?? ''
    const int = (name, min, max) => {
      const value = scalar(name)
      if (value === undefined || value === '') return undefined
      if (!/^\d+$/.test(value) || +value < min || +value > max) throw new RangeError(`${name} must be between ${min} and ${max}.`)
      return +value
    }
    switch (action) {
      case '/settings': {
        const mode = scalar('quota_rejection')
        if (mode !== undefined) {
          if (!QUOTA_REJECTIONS.includes(mode)) throw new RangeError('Unknown quota rejection mode.')
          bank.quotaRejection = mode
        }
        for (const [field, property, min, max] of [['daily_limit', 'dailyLimit', 0, 100], ['token_ttl', 'tokenTtl', 61, 86400], ['keys_ttl', 'keysTtl', 61, 86400]]) {
          const value = int(field, min, max)
          if (value !== undefined) bank[property] = value
        }
        if (input.reject_duplicates !== undefined) bank.rejectDuplicateIds = ['1', 'true', 'on', 'yes'].includes(String(input.reject_duplicates).toLowerCase())
        return 'Settings saved.'
      }
      case '/seed': {
        const count = int('count', 1, 50) ?? 1
        bank.seed(client(), count)
        return `Seeded ${count} gestión(es) today for ${client()}.`
      }
      case '/portfolio': {
        const firm = scalar('firm') ?? ''
        if (!/^[0-9]{1,50}$/.test(firm)) throw new RangeError('firm must be the numeric bank firm id.')
        const clients = (scalar('clients') ?? '').split(/[\s,]+/).filter(Boolean)
        bank.assignPortfolio(firm, clients)
        return clients.length ? `Firm ${firm} may now report ${bank.portfolios[firm].length} client(s) only.` : `Firm ${firm} may report any client.`
      }
      case '/forget':
        bank.forgetClient(client())
        return `Removed every gestión for ${client()}.`
      case '/fault':
        bank.failNext(scalar('operation') ?? '', scalar('fault') ?? '')
        return `Next ${scalar('operation')} request will fail with ${scalar('fault')}.`
      case '/clear-faults':
        bank.clearFaults()
        return 'Pending faults cleared.'
      case '/revoke':
        bank.revokeTokens()
        return 'Every token was revoked.'
      case '/reset':
        bank = newBank()
        return 'Bank reset: new keys, no tokens, no gestiones.'
      default:
        throw new RangeError('Unknown control action.')
    }
  }

  function state() {
    const time = ms => mxDateTime(new Date(ms))
    return {
      settings: { daily_limit: bank.dailyLimit, quota_rejection: bank.quotaRejection, token_ttl: bank.tokenTtl, keys_ttl: bank.keysTtl, reject_duplicates: bank.rejectDuplicateIds },
      firms: bank.firms,
      portfolios: bank.portfolios,
      pending_faults: bank.pendingFaults(),
      gestiones: bank.accepted().slice(-100).reverse().map(({ id, idDespacho, idGestor, cliente, idAccion, idResultado, comentario, fechaHora, origen, folio, recibida }) =>
        ({ id, idDespacho, idGestor, cliente, idAccion, idResultado, comentario, fechaHora, origen, folio, recibida: time(recibida) })),
      received: bank.received.slice(-50).reverse().map(r => ({ operation: r.operation, gestion_ids: (r.gestiones || []).map(g => g.id), at: time(r.at), cliente: r.cliente ?? r.gestiones?.[0]?.cliente ?? null })),
    }
  }

  function panel(lookup) {
    const s = state(), cfg = s.settings
    const hidden = `<input type="hidden" name="csrf" value="${e(csrf())}">`
    const form = (action, fields, button, cls = '') => `<form method="post" action="${PANEL}${action}" class="${cls}">${hidden}${fields}<button>${e(button)}</button></form>`
    const select = (name, options, current) => `<select name="${name}">${Object.entries(options).map(([v, label]) => `<option value="${e(v)}"${String(v) === String(current) ? ' selected' : ''}>${e(label)}</option>`).join('')}</select>`
    let usage = ''
    if (lookup?.trim()) {
      try { usage = `<p class="note"><b>${e(lookup)}</b>: ${bank.usedToday(lookup.trim())} of ${bank.dailyLimit} gestiones used today (Mexico City).</p>` }
      catch (err) { usage = `<p class="note error">${e(err.message)}</p>` }
    }
    const rows = s.gestiones.map(g => `<tr><td>${e(g.recibida)}</td><td>${e(g.cliente)}</td><td>${e(g.idDespacho)}</td><td>${e(`${g.idResultado}/${g.idAccion}`)}</td><td>${e(g.comentario)}</td><td>${e(g.folio)}</td></tr>`).join('')
    const received = s.received.map(r => `<tr><td>${e(r.at)}</td><td>${e(r.operation)}</td><td>${e(r.cliente)}</td></tr>`).join('')
    const faults = Object.keys(s.pending_faults).length ? e(JSON.stringify(s.pending_faults)) : 'none'
    const firms = Object.keys(s.firms).length ? e(Object.entries(s.firms).map(([id, name]) => `${id} (${name})`).join(', ')) : 'any firm id is accepted'
    return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SCL mock bank</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#f6f6f4;color:#1d1d1b}
main{max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:0 0 12px}
.warn{color:#8a4b00;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;margin-bottom:16px}
section{background:#fff;border:1px solid #deded8;border-radius:8px;padding:16px}
form{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:0 0 10px}
label{display:flex;flex-direction:column;font-size:12px;color:#55554f;gap:2px}
input,select,textarea{font:inherit;padding:5px 8px;border:1px solid #c9c9c2;border-radius:6px;background:#fff}
button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #1d1d1b;background:#1d1d1b;color:#fff;cursor:pointer}
.danger button{background:#fff;color:#9b1c1c;border-color:#9b1c1c}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ecece6;vertical-align:top}
th{color:#55554f;font-weight:600}.note{background:#eef4ff;padding:8px 10px;border-radius:6px}.error{background:#fdecec}
p.help{color:#55554f;font-size:12px;margin:0 0 8px}
</style></head><body><main>
<h1>SCL mock bank</h1>
<p class="warn">Simulated Banco Azteca API for local and QA testing. Never point production at it, and use test data only. Firms: ${firms}.</p>
<div id="flash"></div>
<div class="grid">
<section><h2>Client quota</h2>
<form method="get" action="${PANEL}"><label>Cliente único<input name="client" placeholder="1-3-2964-28" value="${e(lookup ?? '')}" required></label><button>Check today</button></form>
${usage}
<p class="help">Seed gestiones "from other channels" to use up the client's quota, or forget the client to start over.</p>
${form('/seed', '<label>Cliente único<input name="client" required></label><label>Count<input name="count" type="number" min="1" max="50" value="2"></label>', 'Seed today')}
${form('/forget', '<label>Cliente único<input name="client" required></label>', 'Forget client', 'danger')}
</section>
<section><h2>Next failure</h2>
<p class="help">Applies once, to the next matching request. Timeouts hold the connection ${e(config.timeoutSeconds)} s (ADC gives up after 20 s), then drop it.</p>
${form('/fault', `<label>Request${select('operation', { submit: 'Register gestión', search: 'Search history', keys: 'Get keys', auth: 'Get token' })}</label><label>Failure${select('fault', {
    timeout_after: 'Bank saves it, response lost', timeout_before: 'Timeout, bank never saw it', ambiguous_201: '201 without folio', weak_keys: 'Weak 1024-bit private key (Get keys only)',
    500: 'HTTP 500', 401: 'HTTP 401', 400: 'HTTP 400', 503: 'HTTP 503' })}</label>`, 'Queue')}
<p class="help">Pending: ${faults}</p>
${form('/clear-faults', '', 'Clear pending', 'danger')}
${form('/revoke', '', 'Revoke all tokens', 'danger')}
</section>
<section><h2>Cartera asignada</h2>
<p class="help">Clients assigned to a firm. Gestiones of that firm for other clients come back in gestionesInvalidas. Leave the list empty to accept any client.</p>
<p class="help">Now: ${Object.keys(s.portfolios).length ? e(Object.entries(s.portfolios).map(([firm, list]) => `${firm}: ${list.join(', ')}`).join(' · ')) : 'no restriction'}</p>
${form('/portfolio', '<label>Bank firm id<input name="firm" placeholder="59901" required></label><label>Clientes únicos (comma or space separated)<textarea name="clients" rows="2"></textarea></label>', 'Save portfolio')}
</section>
<section><h2>Bank rules</h2>
${form('/settings', `<label>Daily limit per client<input name="daily_limit" type="number" min="0" max="100" value="${e(cfg.daily_limit)}"></label><label>Over-limit answer${select('quota_rejection', {
    invalid_item: '201 + gestionesInvalidas', http_400: 'HTTP 400', http_429: 'HTTP 429' }, cfg.quota_rejection)}</label><label>Token TTL (s)<input name="token_ttl" type="number" min="61" value="${e(cfg.token_ttl)}"></label><label>Keys TTL (s)<input name="keys_ttl" type="number" min="61" value="${e(cfg.keys_ttl)}"></label><label>Duplicate ids${select('reject_duplicates', { 0: 'Store them', 1: 'Reject them' }, cfg.reject_duplicates ? 1 : 0)}</label>`, 'Save')}
${form('/reset', '', 'Reset bank (new keys, erase everything)', 'danger')}
</section>
</div>
<section><h2>Gestiones stored by the bank (latest 100)</h2>
<table><thead><tr><th>Received (${TIMEZONE})</th><th>Cliente</th><th>Despacho</th><th>Resultado/Acción</th><th>Comentario</th><th>Folio</th></tr></thead><tbody>${rows}</tbody></table>
</section>
<section style="margin-top:16px"><h2>Requests received (latest 50)</h2>
<table><thead><tr><th>At</th><th>Operation</th><th>Cliente</th></tr></thead><tbody>${received}</tbody></table>
</section>
</main>
<script>
const p = new URLSearchParams(location.search), m = p.get('ok') || p.get('error');
if (m) { const d = document.getElementById('flash'); d.className = 'note' + (p.get('error') ? ' error' : ''); d.textContent = m; d.style.marginBottom = '16px'; }
</script>
</body></html>`
  }

  function adminAuthorized(headers) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(headers.authorization ?? '')
    if (!m) return false
    const decoded = Buffer.from(m[1], 'base64').toString('utf8')
    const password = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : ''
    return hmac(password) === hmac(config.adminToken) // constant-length comparison
  }

  const hmac = value => createHmac('sha256', 'scl-mock-admin').update(String(value)).digest('hex')
  const csrf = () => createHmac('sha256', config.adminToken).update('scl-mock-csrf').digest('hex')

  return {
    server,
    get bank() { return bank },
    listen: () => new Promise((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => resolveListen(server.address()))
    }),
    close: () => new Promise(resolveClose => { server.closeAllConnections?.(); server.close(() => resolveClose()) }),
  }
}

// ------------------------------------------------------------------ HTTP helpers

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request body too large.'), { status: 413 })); req.destroy() } else chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseBody(headers, raw) {
  if (!raw) return {}
  if ((headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw))
  try {
    const data = JSON.parse(raw)
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { return {} }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function html(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" })
  res.end(body)
}

function redirect(res, kind, message) {
  res.writeHead(303, { Location: `${PANEL}?${new URLSearchParams({ [kind]: message })}` })
  res.end()
}

const e = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export { FAULTS, OPERATIONS }
