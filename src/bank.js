// Stateful stand-in for the Banco Azteca SCL cobranza APIs, modelled on the bank's specs
// (socios-comerciales-cobranza-seguridad-v1.yaml and
// socios_comerciales_investigacion_cobranza_cobranza_legal_gestiones.yaml).
//
// It issues expiring tokens and RSA keys, decrypts what the client sends, validates action and
// result codes against the bank catalog, enforces its own per-client daily quota and stores
// accepted gestiones so searches return them. Behaviour the specs leave open is listed in README.md.
//
// handle() is transport-agnostic: server.js puts HTTP in front of it, and tests can call it directly.

import { constants, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const GESTIONES = '/socios-comerciales/investigacion-cobranza/cobranza-legal/gestiones-cobranza/v1'
/** The Postman collection uses the prefixed path; ADC uses the bare one. Both are served. */
export const TOKEN_PATHS = ['/oauth2/v1/token', '/socios-comerciales/oauth2/v1/token']
export const KEYS = '/socios-comerciales/cobranza/seguridad/v1/aplicaciones/llaves'
export const SUBMIT = `${GESTIONES}/gestiones`
export const SEARCH = `${GESTIONES}/gestiones/busquedas`
export const TIMEZONE = 'America/Mexico_City'
export const OPERATIONS = ['auth', 'keys', 'keys_by_id', 'submit', 'search']

/** How the bank answers a gestión over the daily limit. Not documented: see README.md. */
export const QUOTA_REJECTIONS = ['invalid_item', 'http_400', 'http_429']
/** timeout_before: the connection fails before the bank processes the request.
 *  timeout_after: the bank processes the request, then the response is lost.
 *  ambiguous_201: HTTP 201 without a folio.
 *  weak_keys: (keys only) accesoPrivado is a 1024-bit key, which ADC must refuse. */
export const FAULTS = ['timeout_before', 'timeout_after', 'ambiguous_201', 'weak_keys']

const GESTIONES_CODE = 'Socios-Comerciales-Investigacion-Cobranza-Cobranza-Legal-Gestiones-Cobranza'
const SECURITY_CODE = 'Socios-Comerciales-Cobranza-Seguridad'
const MAX_BATCH = 200
const MAX_RECEIVED = 500
const CLIENT_FIELDS = ['idPais', 'idCanal', 'idSucursal', 'folio']

export const CATALOG = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url), 'utf8')).resultados

// ------------------------------------------------------------------ crypto (RSA-OAEP, SHA-256 hash and MGF1)

/** Bare Base64 DER keys, as in the bank's examples (Java Key.getEncoded()). */
export function generatePair(bits = 2048) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: bits,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  })
  return { public: publicKey.toString('base64'), private: privateKey.toString('base64') }
}

const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }

export function encrypt(plain, publicB64) {
  return publicEncrypt({ key: Buffer.from(publicB64, 'base64'), format: 'der', type: 'spki', ...OAEP }, Buffer.from(String(plain), 'utf8')).toString('base64')
}

export function decrypt(cipherB64, privateB64) {
  if (typeof cipherB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(cipherB64)) throw new Error('Invalid ciphertext encoding.')
  return privateDecrypt({ key: Buffer.from(privateB64, 'base64'), format: 'der', type: 'pkcs8', ...OAEP }, Buffer.from(cipherB64, 'base64')).toString('utf8')
}

// ------------------------------------------------------------------ time (bank days are Mexico City days)

const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function mx(date) {
  const p = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]))
  return { Y: p.year, M: p.month, D: p.day, h: p.hour, m: p.minute, s: p.second }
}
export const mxDate = date => { const p = mx(date); return `${p.Y}-${p.M}-${p.D}` }
export const mxDateTime = date => { const p = mx(date); return `${p.Y}-${p.M}-${p.D} ${p.h}:${p.m}:${p.s}` }

/** True when "YYYY-MM-DD" names a real calendar day. */
function realDay(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

function isoWeek(day) {
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  const weekday = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - weekday)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  return Math.ceil(((t - yearStart) / 86400000 + 1) / 7)
}

/** "d/m/Y" as the bank's search expects it, to "YYYY-MM-DD"; null when invalid. */
function searchDay(value) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(value ?? ''))
  if (!m || !realDay(+m[3], +m[2], +m[1])) return null
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
}

// ------------------------------------------------------------------ helpers

export function canonicalClient(client) {
  if (typeof client !== 'string' || !/^[0-9]{1,20}(?:-[0-9]{1,20}){3}$/.test(client)) {
    throw new RangeError('El cliente debe tener país-canal-sucursal-folio numéricos.')
  }
  return client.split('-').map(part => part.replace(/^0+/, '') || '0').join('-')
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

const isInt = v => Number.isInteger(v)

export class Bank {
  /**
   * Like api.bancoazteca.com, accesoPublico and accesoPrivado come from two different pairs: `pair` is the one ADC
   * encrypts with (the bank keeps its private half), `replyPair` the one the bank encrypts its answers with.
   * @param {{key: string, secret: string, pair?: {public: string, private: string}, replyPair?: {public: string, private: string}, catalog?: object|null,
   *          firms?: Record<string, string>, now?: () => Date}} options
   */
  constructor({ key, secret, pair, replyPair, catalog, firms = {}, now = () => new Date() }) {
    if (!key || !secret) throw new Error('The mock bank needs an API key and secret.')
    this.key = key
    this.secret = secret
    this.now = now
    this.pair = pair ?? generatePair()
    this.replyPair = replyPair ?? generatePair()
    this.catalog = catalog === undefined ? CATALOG : catalog
    this.firms = { ...firms } // bank firm id => name; when not empty, other firm ids are refused
    this.portfolios = {} // bank firm id => clients assigned to it ("cartera asignada"); a firm without an entry may report any client
    this.dailyLimit = 2
    this.quotaRejection = 'invalid_item'
    this.rejectDuplicateIds = false // the bank warns despachos not to resend, which suggests it stores duplicates
    this.tokenTtl = 3600
    this.keysTtl = 3600 // sent to the client as resultado.fechaHoraExpiracion
    this.maxPageSize = 100
    this.tokens = {} // token => expiry (ms)
    this.accesses = {} // idAcceso => {public, private (what ADC gets), bankPrivate, bankPublic, expires (ms)}
    this.gestiones = []
    this.faults = {} // operation => queued faults
    this.received = []
    this.folioSequence = 0
    this.accessSequence = 100000
    this.weakPair = null
  }

  // ---------------------------------------------------------------- persistence

  toJSON() {
    const { now, catalog, weakPair, ...state } = this
    return { ...state, faults: Object.fromEntries(Object.entries(this.faults).map(([k, v]) => [k, v.filter(f => typeof f !== 'function')])) }
  }

  static fromJSON(data, options = {}) {
    const bank = new Bank({ key: data.key, secret: data.secret, pair: data.pair, replyPair: data.replyPair, firms: data.firms, ...options })
    for (const key of ['portfolios', 'dailyLimit', 'quotaRejection', 'rejectDuplicateIds', 'tokenTtl', 'keysTtl', 'maxPageSize', 'tokens', 'accesses', 'gestiones', 'faults', 'received', 'folioSequence', 'accessSequence']) {
      if (data[key] !== undefined) bank[key] = data[key]
    }
    return bank
  }

  // ---------------------------------------------------------------- controls

  registerFirm(id, name) { this.firms[String(id)] = String(name); return this }

  /**
   * Set the clients assigned to a firm ("cartera asignada"). The bank then refuses gestiones of that firm for any
   * other client. An empty list removes the restriction, so every client is accepted for the firm again.
   */
  assignPortfolio(firm, clients) {
    const list = [...new Set(clients.map(canonicalClient))]
    if (list.length) this.portfolios[String(firm)] = list
    else delete this.portfolios[String(firm)]
    return this
  }

  /** Queue a fault for the next call to an operation: one of FAULTS, an HTTP error status, or (in-process) a function. */
  failNext(operation, fault) {
    if (!OPERATIONS.includes(operation)) throw new RangeError(`Unknown operation: ${operation}`)
    if (typeof fault === 'string' && /^\d+$/.test(fault)) fault = Number(fault)
    if (typeof fault === 'string' && !FAULTS.includes(fault)) throw new RangeError(`Unknown fault: ${fault}`)
    if (fault === 'weak_keys' && operation !== 'keys') throw new RangeError('weak_keys only applies to the keys operation.')
    if (typeof fault === 'number' && (!isInt(fault) || fault < 400 || fault > 599)) throw new RangeError('An injected HTTP status must be an error status (400-599).')
    if (!['string', 'number', 'function'].includes(typeof fault)) throw new RangeError('Unknown fault.')
    ;(this.faults[operation] ??= []).push(fault)
    return this
  }

  clearFaults(operation) {
    if (operation === undefined) this.faults = {}
    else delete this.faults[operation]
    return this
  }

  pendingFaults() {
    return Object.fromEntries(Object.entries(this.faults).filter(([, v]) => v.length).map(([k, v]) => [k, v.map(f => typeof f === 'function' ? 'function' : f)]))
  }

  /** Record gestiones the bank already holds from other channels or firms. */
  seed(client, count = 1, overrides = {}) {
    const at = this.now()
    for (let i = 0; i < count; i++) {
      this.gestiones.push({ id: null, idDespacho: 'OTRO', idGestor: null, cliente: canonicalClient(client), idAccion: 1, idResultado: 801,
        comentario: 'Gestión sembrada', fechaHora: mxDateTime(at), origen: '0', recibida: at.getTime(), folio: 'SEED', ...overrides })
    }
    return this
  }

  forgetClient(client) {
    const c = canonicalClient(client)
    this.gestiones = this.gestiones.filter(g => g.cliente !== c)
    return this
  }

  revokeTokens() { this.tokens = {}; return this }

  accepted(client) {
    const c = client === undefined ? null : canonicalClient(client)
    return this.gestiones.filter(g => c === null || g.cliente === c)
  }

  /** Gestiones stored today (Mexico City) for a client: what counts against the daily limit. */
  usedToday(client) {
    const c = canonicalClient(client), today = mxDate(this.now())
    return this.gestiones.filter(g => g.cliente === c && mxDate(new Date(g.recibida)) === today).length
  }

  receivedFor(operation) { return this.received.filter(r => operation === undefined || r.operation === operation) }

  // ---------------------------------------------------------------- transport

  /**
   * @param {Record<string, string>} headers lower-case names
   * @returns {{status: number, body: any, headers?: Record<string, string>} | {fault: string}}
   */
  handle(method, path, headers, body) {
    path = '/' + String(path).replace(/^\/+|\/+$/g, '')
    body = body && typeof body === 'object' ? body : {}
    let keyId = null
    if (method === 'GET' && path.startsWith(KEYS + '/')) keyId = path.slice(KEYS.length + 1)
    const operation = method === 'POST' && TOKEN_PATHS.includes(path) ? 'auth'
      : method === 'GET' && path === KEYS ? 'keys'
      : keyId !== null && !keyId.includes('/') ? 'keys_by_id'
      : method === 'POST' && path === SUBMIT ? 'submit'
      : method === 'POST' && path === SEARCH ? 'search'
      : null
    if (operation === null) return this.error(404, GESTIONES_CODE, '000404', 'Recurso no encontrado.')

    const { authorization, ...safeHeaders } = headers
    this.received.push({ operation, headers: safeHeaders, at: this.now().getTime() })
    if (this.received.length > MAX_RECEIVED) this.received.shift()
    const fault = this.faults[operation]?.shift()
    if (fault === 'timeout_before') return { fault }
    if (typeof fault === 'number') {
      const code = operation.startsWith('keys') ? SECURITY_CODE : GESTIONES_CODE
      return this.error(fault, code, String(fault).padStart(6, '0'), 'Falla inyectada.')
    }
    if (typeof fault === 'function') return fault(method, path, headers, body)

    const result = operation === 'auth' ? this.token(headers, body)
      : operation === 'keys' ? this.keys(headers, fault)
      : operation === 'keys_by_id' ? this.keysById(headers, keyId)
      : operation === 'submit' ? this.submit(headers, body)
      : this.search(headers, body)

    if (fault === 'timeout_after') return { fault }
    if (fault === 'ambiguous_201' && result.status === 201) return { status: 201, body: { mensaje: 'Operación exitosa.' } }
    return result
  }

  // ---------------------------------------------------------------- endpoints

  token(headers, body) {
    const expected = 'Basic ' + Buffer.from(`${this.key}:${this.secret}`).toString('base64')
    if (!safeEqual(expected, headers.authorization ?? '')) {
      // OAuth endpoint: not covered by the specs, so an OAuth-style body.
      return { status: 401, body: { error: 'invalid_client', error_description: 'Credenciales inválidas.' } }
    }
    if (body.grant_type !== 'client_credentials') return { status: 400, body: { error: 'unsupported_grant_type' } }
    const token = randomBytes(30).toString('base64url')
    this.tokens[token] = this.now().getTime() + this.tokenTtl * 1000
    return { status: 200, body: { access_token: token, token_type: 'Bearer', expires_in: this.tokenTtl } }
  }

  keys(headers, fault) {
    if (!this.validToken(headers)) return this.error(401, SECURITY_CODE, '143401', 'No autorizado.')
    const id = String(this.accessSequence++)
    this.accesses[id] = { public: this.pair.public, private: this.replyPair.private, bankPrivate: this.pair.private, bankPublic: this.replyPair.public,
      expires: this.now().getTime() + this.keysTtl * 1000 }
    const result = this.keysResult(id)
    if (fault === 'weak_keys') result.accesoPrivado = (this.weakPair ??= generatePair(1024)).private
    return { status: 200, body: { folio: this.folio(), mensaje: 'Operación exitosa.', resultado: result } }
  }

  keysById(headers, id) {
    if (!this.validToken(headers)) return this.error(401, SECURITY_CODE, '143401', 'No autorizado.')
    if (!/^[0-9]{1,50}$/.test(id)) return this.error(400, SECURITY_CODE, '143400', 'Solicitud Incorrecta.', ['El identificador de acceso es inválido.'])
    if (!this.accesses[id] || this.accesses[id].expires <= this.now().getTime()) return this.error(404, SECURITY_CODE, '143404', 'No encontrado.')
    return { status: 200, body: { folio: this.folio(), mensaje: 'Operación exitosa.', resultado: this.keysResult(id) } }
  }

  keysResult(id) {
    const a = this.accesses[id], p = mx(new Date(a.expires))
    // The spec's example uses d/m/Y H:i:s; its schema example uses Y-m-d H:i:s.
    // accesoSimetrico and codigoAutentificacionHash: 32 random bytes each, as the bank sends; nothing uses them yet.
    a.symmetric ??= randomBytes(32).toString('base64')
    a.hmac ??= randomBytes(32).toString('base64')
    return { idAcceso: id, accesoPublico: a.public, accesoPrivado: a.private, fechaHoraExpiracion: `${p.D}/${p.M}/${p.Y} ${p.h}:${p.m}:${p.s}`,
      accesoSimetrico: a.symmetric, codigoAutentificacionHash: a.hmac }
  }

  submit(headers, body) {
    const denied = this.authorize(headers)
    if (denied) return denied
    const items = body.gestiones
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH) {
      return this.error(400, GESTIONES_CODE, '000400', 'Solicitud Incorrecta.', [`Se requieren entre 1 y ${MAX_BATCH} gestiones.`])
    }
    const invalid = [], record = this.received.at(-1)
    let overQuota = 0
    const folio = this.folio()
    record.gestiones = []
    record.problems = [] // per gestión, null when accepted: for the server's log
    for (const item of items) {
      let [gestion, problem] = this.decode(item, headers['x-id-acceso'])
      record.gestiones.push(gestion)
      if (problem === null && this.rejectDuplicateIds && this.isDuplicate(gestion)) problem = 'La gestión ya fue registrada.'
      if (problem === null && this.usedToday(gestion.cliente) >= this.dailyLimit) {
        problem = `El cliente único alcanzó el máximo de ${this.dailyLimit} gestiones diarias.`
        overQuota++
      }
      record.problems.push(problem)
      if (problem !== null) { invalid.push(this.invalidItem(item, problem, gestion.id, headers['x-id-acceso'])); continue }
      this.gestiones.push({ ...gestion, origen: headers['x-id-origen'], recibida: this.now().getTime(), folio })
    }
    // Whole-request rejection modes only apply when every gestión failed on quota alone.
    if (overQuota === items.length && this.quotaRejection !== 'invalid_item') {
      const status = this.quotaRejection === 'http_429' ? 429 : 400
      return this.error(status, GESTIONES_CODE, String(status).padStart(6, '0'), 'Solicitud Incorrecta.', [invalid[0].detalles])
    }
    return { status: 201, body: { folio, mensaje: 'Operación exitosa.', resultado: { gestionesInvalidas: invalid } } }
  }

  search(headers, body) {
    const denied = this.authorize(headers)
    if (denied) return denied
    let client
    try { client = this.decryptClient(body.clienteUnico, headers['x-id-acceso']) } catch { client = null }
    const start = searchDay(body.fechaInicio), end = searchDay(body.fechaFin)
    if (client === null || start === null || end === null) {
      return this.error(400, GESTIONES_CODE, '000400', 'Solicitud Incorrecta.', ['Parámetros de búsqueda inválidos.'])
    }
    const page = body.numeroPagina, size = body.registrosPagina
    if (!isInt(page) || page < 1 || !isInt(size) || size < 1 || size > this.maxPageSize || start > end) {
      return this.error(400, GESTIONES_CODE, '000400', 'Solicitud Incorrecta.', ['Parámetros de paginación o fechas inválidos.'])
    }
    this.received.at(-1).cliente = client
    const matches = this.gestiones
      .filter(g => g.cliente === client && g.fechaHora.slice(0, 10) >= start && g.fechaHora.slice(0, 10) <= end)
      .sort((a, b) => (a.fechaHora < b.fechaHora ? 1 : a.fechaHora > b.fechaHora ? -1 : 0))
    const slice = matches.slice((page - 1) * size, page * size)
    const folio = this.folio()
    if (slice.length === 0) {
      return { status: 204, body: null, headers: { 'x-folio': folio, 'x-codigo': `204.${GESTIONES_CODE}.SRA001`,
        'x-mensaje': 'Operación Exitosa, no se encontro información', 'x-detalle': 'La base de datos no retorno valores.' } }
    }
    const access = this.accesses[headers['x-id-acceso']], key = access.bankPublic ?? access.public
    const gestiones = slice.map(g => {
      const day = g.fechaHora.slice(0, 10), [y, m, d] = day.split('-')
      const result = this.catalog?.[String(g.idResultado)]
      return {
        accion: result?.acciones?.[String(g.idAccion)] ?? 'NO REGISTRADO',
        origen: 'NO REGISTRADO',
        resultado: result?.descripcion ?? 'NO REGISTRADO',
        idDespacho: encrypt(g.idDespacho, key),
        despacho: encrypt(this.firms[g.idDespacho] ?? `DESPACHO ${g.idDespacho}`, key),
        fecha: `${d}/${m}/${y}`,
        comentario: g.comentario,
        semana: String(isoWeek(day)),
      }
    })
    return { status: 200, body: { folio, mensaje: 'Operación exitosa.', resultado: { gestiones,
      paginacion: { pagina: page, totalPaginas: Math.ceil(matches.length / size), totalRegistros: matches.length, totalRegistrosPorPagina: size } } } }
  }

  // ---------------------------------------------------------------- validation

  validToken(headers) {
    const m = /^Bearer (\S+)$/.exec(headers.authorization ?? '')
    return m !== null && Object.hasOwn(this.tokens, m[1]) && this.tokens[m[1]] > this.now().getTime()
  }

  authorize(headers) {
    if (!this.validToken(headers)) return this.error(401, GESTIONES_CODE, '000401', 'No autorizado.')
    if (!/^[0-9]+$/.test(headers['x-id-acceso'] ?? '') || !/^[0-9]+$/.test(headers['x-id-origen'] ?? '')) {
      return this.error(400, GESTIONES_CODE, '000400', 'Solicitud Incorrecta.', ['Los encabezados x-id-acceso y x-id-origen son obligatorios.'])
    }
    const access = this.accesses[headers['x-id-acceso']]
    if (!access || access.expires <= this.now().getTime()) {
      return this.error(401, GESTIONES_CODE, '000401', 'No autorizado.', ['El identificador de acceso no existe o expiró.'])
    }
    return null
  }

  /** @returns {[object, string|null]} the decrypted gestión and the reason it is invalid, if any */
  decode(item, access) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [{}, 'Gestión con formato inválido.']
    const key = this.accesses[access].bankPrivate ?? this.accesses[access].private
    const gestion = {}
    try {
      for (const [field, required] of [['id', false], ['idDespacho', true], ['idGestor', false]]) {
        if (!required && (item[field] === undefined || item[field] === null)) { gestion[field] = null; continue }
        gestion[field] = decrypt(String(item[field] ?? ''), key)
      }
      gestion.cliente = this.decryptClient(item.clienteUnico, access)
    } catch {
      return [gestion, 'No fue posible descifrar la gestión o el cliente único.']
    }
    Object.assign(gestion, { idAccion: item.idAccion ?? null, idResultado: item.idResultado ?? null, comentario: item.comentario ?? null, fechaHora: item.fechaHora ?? null })
    if (Object.keys(this.firms).length && !Object.hasOwn(this.firms, gestion.idDespacho)) return [gestion, 'El despacho no está autorizado.']
    const portfolio = this.portfolios[gestion.idDespacho]
    if (portfolio && !portfolio.includes(gestion.cliente)) return [gestion, 'El cliente no pertenece a la cartera asignada al despacho.']
    for (const field of ['idAccion', 'idResultado']) {
      if (!isInt(gestion[field]) || gestion[field] < 0) return [gestion, `El campo ${field} es inválido.`]
    }
    if (this.catalog && !this.catalog[String(gestion.idResultado)]?.acciones?.[String(gestion.idAccion)]) {
      return [gestion, `La acción ${gestion.idAccion} no existe para el resultado ${gestion.idResultado}.`]
    }
    if (typeof gestion.comentario !== 'string' || gestion.comentario.trim() === '') return [gestion, 'El comentario es obligatorio.']
    const m = typeof gestion.fechaHora === 'string' && /^(\d{4})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(gestion.fechaHora)
    if (!m || !realDay(+m[1], +m[2], +m[3])) return [gestion, 'La fecha de la gestion no tiene el formato correcto.']
    return [gestion, null]
  }

  /** The id goes back encrypted for ADC (the reply pair), so accesoPrivado decrypts it; if it was unreadable, as sent. */
  invalidItem(item, problem, id = null, access = null) {
    item = item && typeof item === 'object' ? item : {}
    const a = access === null ? null : this.accesses[access]
    const returnedId = id !== null && id !== undefined && a ? encrypt(id, a.bankPublic ?? a.public) : (item.id ?? null)
    return { id: returnedId, idGestor: item.idGestor ?? null, idResultado: isInt(item.idResultado) ? item.idResultado : null,
      detalles: problem, clienteUnico: item.clienteUnico && typeof item.clienteUnico === 'object' ? item.clienteUnico : null }
  }

  decryptClient(client, access) {
    if (!client || typeof client !== 'object') throw new TypeError('clienteUnico is required.')
    const key = this.accesses[access].bankPrivate ?? this.accesses[access].private
    return canonicalClient(CLIENT_FIELDS.map(field => decrypt(String(client[field] ?? ''), key)).join('-'))
  }

  isDuplicate(gestion) {
    return gestion.id !== null && this.gestiones.some(g => g.id === gestion.id && g.idDespacho === gestion.idDespacho)
  }

  /** Operation folio in the spec's numeric style, e.g. 201911121017594820. */
  folio() {
    const p = mx(this.now())
    return `${p.Y}${p.M}${p.D}${p.h}${p.m}${p.s}${String(++this.folioSequence % 10000).padStart(4, '0')}`
  }

  error(status, api, code, message, details = ['']) {
    return { status, body: { codigo: `${status}.${api}.${code}`, mensaje: message, folio: this.folio(), detalles: details } }
  }
}
