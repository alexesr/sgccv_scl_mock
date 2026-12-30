import assert from 'node:assert/strict'
import { before, describe, it } from 'node:test'
import { Bank, canonicalClient, decrypt, encrypt, generatePair, KEYS } from '../src/bank.js'
import { adc, CLIENT, clock, SECRET, KEY } from './helpers.js'

let pair
before(() => { pair = generatePair() })
const newBank = (options = {}) => new Bank({ key: KEY, secret: SECRET, pair, ...options })

describe('crypto', () => {
  it('round-trips RSA-OAEP SHA-256 with bare Base64 DER keys of 2048 bits', () => {
    const cipher = encrypt('59987', pair.public)
    assert.equal(Buffer.from(cipher, 'base64').length, 256)
    assert.equal(decrypt(cipher, pair.private), '59987')
    assert.throws(() => decrypt('not base64!', pair.private))
  })

  it('canonicalises clients like ADC and rejects other formats', () => {
    assert.equal(canonicalClient('01-003-2964-0028'), '1-3-2964-28')
    assert.equal(canonicalClient('0-0-0-0'), '0-0-0-0')
    assert.throws(() => canonicalClient('PRUEBA_01-NEW'), RangeError)
  })
})

describe('authentication', () => {
  it('issues tokens only for the right credentials and grant', () => {
    const bank = newBank()
    assert.equal(adc(bank).auth().status, 200)
    assert.equal(bank.handle('POST', '/oauth2/v1/token', { authorization: 'Basic ' + Buffer.from(`${KEY}:wrong`).toString('base64') }, { grant_type: 'client_credentials' }).status, 401)
    assert.equal(bank.handle('POST', '/socios-comerciales/oauth2/v1/token', { authorization: 'Basic ' + Buffer.from(`${KEY}:${SECRET}`).toString('base64') }, {}).status, 400)
    assert.equal(bank.receivedFor('auth')[0].headers.authorization, undefined, 'credentials are never kept')
  })

  it('expires tokens and keys, and serves keys by id until they expire', () => {
    const time = clock(), bank = newBank({ now: time.now })
    bank.keysTtl = 600
    const client = adc(bank), session = client.login()
    assert.match(session.keys.fechaHoraExpiracion, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/)
    assert.equal(client.call('GET', `${KEYS}/${session.keys.idAcceso}`).status, 200)
    time.travel(601)
    assert.equal(client.call('GET', `${KEYS}/${session.keys.idAcceso}`).status, 404)
    assert.equal(client.submit([client.item()]).status, 401, 'expired keys are refused')
    time.travel(3000)
    assert.equal(client.call('GET', KEYS).status, 401, 'expired token is refused')
  })

  it('revoked tokens get a 401', () => {
    const bank = newBank(), client = adc(bank)
    client.login()
    bank.revokeTokens()
    assert.equal(client.submit([client.item()]).body.codigo, '401.Socios-Comerciales-Investigacion-Cobranza-Cobranza-Legal-Gestiones-Cobranza.000401')
  })
})

describe('submitting gestiones', () => {
  it('stores a valid gestión decrypted, with the origin and one numeric folio', () => {
    const bank = newBank({ firms: { 59987: 'Despacho de prueba' } }), client = adc(bank)
    client.login()
    const response = client.submit([client.item()])
    assert.equal(response.status, 201)
    assert.deepEqual(response.body.resultado.gestionesInvalidas, [])
    assert.match(response.body.folio, /^\d{18}$/)
    const [stored] = bank.accepted(CLIENT)
    assert.deepEqual([stored.id, stored.idDespacho, stored.idGestor, stored.cliente, stored.idAccion, stored.idResultado, stored.origen, stored.folio],
      ['1', '59987', '178425', CLIENT, 2, 812, '4', response.body.folio])
  })

  it('enforces its own daily limit per client, counting gestiones from other channels', () => {
    const bank = newBank(), client = adc(bank)
    client.login()
    bank.seed(CLIENT, 1)
    assert.equal(client.submit([client.item()]).body.resultado.gestionesInvalidas.length, 0)
    const refused = client.submit([client.item()]).body.resultado.gestionesInvalidas
    assert.equal(refused.length, 1)
    assert.match(refused[0].detalles, /máximo de 2 gestiones diarias/)
    assert.equal(client.decrypt(refused[0].id), '1', 'the invalid item echoes the encrypted id')
    assert.equal(bank.usedToday(CLIENT), 2)
  })

  it('can refuse an over-limit gestión as HTTP 400 or 429 instead', () => {
    for (const [mode, status] of [['http_400', 400], ['http_429', 429]]) {
      const bank = newBank(), client = adc(bank)
      bank.quotaRejection = mode
      client.login()
      bank.seed(CLIENT, 2)
      assert.equal(client.submit([client.item()]).status, status)
    }
  })

  it('a new Mexico City day gives the client a fresh quota', () => {
    const time = clock('2026-12-17T16:00:00Z'), bank = newBank({ now: time.now }), client = adc(bank)
    client.login()
    bank.seed(CLIENT, 2)
    time.travel(10 * 3600) // 02:00 UTC next day = 20:00 in Mexico City: still the same bank day
    client.login()
    assert.equal(bank.usedToday(CLIENT), 2)
    time.travel(6 * 3600) // 02:00 in Mexico City
    client.login()
    assert.equal(bank.usedToday(CLIENT), 0)
  })

  it('validates catalog pairs, firm, comment and date format', () => {
    const bank = newBank({ firms: { 59987: 'Despacho de prueba' } }), client = adc(bank)
    client.login()
    const problem = overrides => client.submit([client.item(overrides)]).body.resultado.gestionesInvalidas[0]?.detalles
    assert.match(problem({ idAccion: 99 }), /no existe para el resultado 812/)
    assert.match(problem({ idDespacho: encrypt('11111', client.session.keys.accesoPublico) }), /despacho no está autorizado/)
    assert.match(problem({ comentario: '  ' }), /comentario es obligatorio/)
    assert.match(problem({ fechaHora: '17/12/2026 10:00:00' }), /formato correcto/)
    assert.match(problem({ fechaHora: '2026-02-30 10:00:00' }), /formato correcto/)
    assert.match(problem({ idDespacho: encrypt('59987', generatePair().public) }), /descifrar/)
    assert.equal(client.submit([]).status, 400)
    assert.equal(bank.accepted().length, 0)
  })

  it('refuses clients outside the firm\'s assigned portfolio, once one is set', () => {
    const bank = newBank(), client = adc(bank)
    bank.dailyLimit = 10
    client.login()
    const problem = () => client.submit([client.item()]).body.resultado.gestionesInvalidas[0]?.detalles
    assert.equal(problem(), undefined, 'no portfolio set: any client is accepted')
    bank.assignPortfolio('59987', ['1-1-1-1'])
    assert.match(problem(), /no pertenece a la cartera asignada/)
    bank.assignPortfolio('59987', ['01-03-2964-0028'])
    assert.equal(problem(), undefined, 'clients are compared in canonical form')
    bank.assignPortfolio('11111', ['1-1-1-1'])
    assert.equal(problem(), undefined, 'another firm\'s portfolio does not apply')
    bank.assignPortfolio('59987', [])
    assert.deepEqual(Object.keys(bank.portfolios), ['11111'])
    assert.throws(() => bank.assignPortfolio('59987', ['not-a-client']))
  })

  it('stores duplicates by default and can reject them', () => {
    const bank = newBank(), client = adc(bank)
    bank.dailyLimit = 10
    client.login()
    client.submit([client.item()])
    client.submit([client.item()])
    assert.equal(bank.accepted().length, 2)
    bank.rejectDuplicateIds = true
    assert.match(client.submit([client.item()]).body.resultado.gestionesInvalidas[0].detalles, /ya fue registrada/)
  })
})

describe('searching', () => {
  it('returns catalog descriptions, encrypted firm fields, newest first, paged', () => {
    const bank = newBank({ firms: { 59987: 'Despacho de prueba' } }), client = adc(bank)
    bank.dailyLimit = 10
    client.login()
    client.submit([client.item({ fechaHora: '2026-12-16 09:00:00' }), client.item({ fechaHora: '2026-12-17 09:00:00', comentario: 'Nueva' })])
    const page = client.search({ registrosPagina: 1 }).body.resultado
    assert.deepEqual(page.paginacion, { pagina: 1, totalPaginas: 2, totalRegistros: 2, totalRegistrosPorPagina: 1 })
    const [row] = page.gestiones
    assert.deepEqual([row.comentario, row.fecha, row.accion, row.resultado, row.semana], ['Nueva', '17/12/2026', 'TELEFONO EQUIVOCADO', 'COBRANZA TELEFONICA DESPACHOS', '51'])
    assert.equal(client.decrypt(row.despacho), 'Despacho de prueba')
    assert.equal(client.decrypt(row.idDespacho), '59987')
  })

  it('answers 204 with the spec headers when nothing matches, and 400 for bad parameters', () => {
    const bank = newBank(), client = adc(bank)
    client.login()
    const empty = client.search({})
    assert.equal(empty.status, 204)
    assert.equal(empty.headers['x-codigo'], '204.Socios-Comerciales-Investigacion-Cobranza-Cobranza-Legal-Gestiones-Cobranza.SRA001')
    assert.equal(client.search({ fechaInicio: '2026-12-16' }).status, 400)
    assert.equal(client.search({ registrosPagina: 101 }).status, 400)
    assert.equal(client.search({ fechaInicio: '19/12/2026' }).status, 400)
  })
})

describe('faults', () => {
  it('applies each queued fault once, to the next matching request', () => {
    const bank = newBank(), client = adc(bank)
    client.login()
    bank.failNext('submit', 'timeout_after').failNext('submit', 503).failNext('submit', 'ambiguous_201').failNext('submit', 'timeout_before')
    assert.deepEqual(client.submit([client.item()]), { fault: 'timeout_after' })
    assert.equal(bank.accepted().length, 1, 'timeout_after: the bank kept it')
    assert.equal(client.submit([client.item()]).status, 503)
    assert.deepEqual(client.submit([client.item()]).body, { mensaje: 'Operación exitosa.' })
    assert.deepEqual(client.submit([client.item()]), { fault: 'timeout_before' })
    assert.equal(bank.accepted().length, 2, 'timeout_before: the bank never saw it')
    assert.deepEqual(bank.pendingFaults(), {})
  })

  it('returns accesoPublico and accesoPrivado from two different pairs, as api.bancoazteca.com does', () => {
    const bank = newBank(), client = adc(bank)
    const session = client.login()
    assert.throws(() => decrypt(encrypt('x', session.keys.accesoPublico), session.keys.accesoPrivado), 'not one pair')
    assert.equal(Buffer.from(session.keys.accesoSimetrico, 'base64').length, 32)
    assert.equal(Buffer.from(session.keys.codigoAutentificacionHash, 'base64').length, 32)
    // A rejected gestión comes back with its id encrypted for ADC, so accesoPrivado reads it.
    const answer = client.submit([client.item({ idAccion: 99 })])
    assert.equal(answer.status, 201)
    assert.equal(client.decrypt(answer.body.resultado.gestionesInvalidas[0].id), '1')
  })

  it('weak keys return a 1024-bit private key', () => {
    const bank = newBank(), client = adc(bank)
    client.auth()
    bank.failNext('keys', 'weak_keys')
    const session = client.login()
    assert.ok(Buffer.from(session.keys.accesoPrivado, 'base64').length < 700, 'a 1024-bit PKCS#8 key is about 630 bytes')
  })

  it('rejects unknown faults and non-error statuses', () => {
    const bank = newBank()
    assert.throws(() => bank.failNext('submit', 'explode'), RangeError)
    assert.throws(() => bank.failNext('submit', 200), RangeError)
    assert.throws(() => bank.failNext('submit', 'weak_keys'), RangeError)
    assert.throws(() => bank.failNext('delete', 500), RangeError)
  })
})

it('survives a JSON round trip with its state', () => {
  const bank = newBank({ firms: { 59987: 'X' } }), client = adc(bank)
  client.login()
  client.submit([client.item()])
  bank.failNext('search', 500)
  const copy = Bank.fromJSON(JSON.parse(JSON.stringify(bank)))
  assert.equal(copy.accepted(CLIENT).length, 1)
  assert.deepEqual(copy.pendingFaults(), { search: [500] })
  assert.equal(adc(copy).call('POST', '/x').status, 404)
  const again = adc(copy)
  Object.assign(again.session, client.session)
  assert.equal(again.search({}).status, 500)
  assert.equal(again.search({}).status, 200)
})
