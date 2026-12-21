import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { encrypt, KEYS, SUBMIT } from '../src/bank.js'
import { configFromEnv, createMockServer, missingSettings } from '../src/server.js'
import { CLIENT, PASSWORD, USER } from './helpers.js'

const ADMIN = 'admin-token-for-tests'
const admin = { authorization: 'Basic ' + Buffer.from(`qa:${ADMIN}`).toString('base64') }
const json = { 'content-type': 'application/json' }

describe('configuration', () => {
  it('reads the backend sandbox names as a fallback and reports what is missing', () => {
    const config = configFromEnv({ SCL_USERNAME: 'adc-mock', SCL_PASSWORD: 'p', MOCK_FIRMS: '59987:Despacho de prueba, 1' })
    assert.equal(config.username, 'adc-mock')
    assert.deepEqual(config.firms, { 59987: 'Despacho de prueba', 1: 'DESPACHO 1' })
    assert.deepEqual(missingSettings(config), ['MOCK_ADMIN_TOKEN'])
    assert.throws(() => createMockServer(config), /MOCK_ADMIN_TOKEN/)
  })
})

describe('HTTP server', () => {
  let mock, base, dir
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'scl-mock-'))
    mock = createMockServer({ host: '127.0.0.1', port: 0, username: USER, password: PASSWORD, adminToken: ADMIN, firms: { 59987: 'Despacho de prueba' }, statePath: join(dir, 'bank.json'), timeoutSeconds: 0 })
    const address = await mock.listen()
    base = `http://127.0.0.1:${address.port}`
  })
  after(async () => { await mock.close(); rmSync(dir, { recursive: true, force: true }) })

  const http = (path, options = {}) => fetch(base + path, { redirect: 'manual', ...options })
  const control = (action, body) => http(`/__mock${action}`, { method: 'POST', headers: { ...admin, ...json }, body: JSON.stringify(body) })

  async function login() {
    const token = await (await http('/oauth2/v1/token', { method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials' })).json()
    const keys = (await (await http(KEYS, { headers: { authorization: `Bearer ${token.access_token}` } })).json()).resultado
    return { token: token.access_token, keys }
  }

  function submit(session, overrides = {}) {
    const pub = session.keys.accesoPublico
    const clienteUnico = Object.fromEntries(['idPais', 'idCanal', 'idSucursal', 'folio'].map((f, i) => [f, encrypt(CLIENT.split('-')[i], pub)]))
    return http(SUBMIT, { method: 'POST', headers: { ...json, authorization: `Bearer ${session.token}`, 'x-id-acceso': session.keys.idAcceso, 'x-id-origen': '4' },
      body: JSON.stringify({ gestiones: [{ id: encrypt('1', pub), idDespacho: encrypt('59987', pub), idGestor: encrypt('178425', pub), idAccion: 2, idResultado: 812,
        comentario: 'Desde HTTP', fechaHora: '2026-12-17 10:00:00', clienteUnico, ...overrides }] }) })
  }

  it('serves the bank API over plain HTTP, as ADC calls it in development', async () => {
    const session = await login()
    const response = await submit(session)
    assert.equal(response.status, 201)
    assert.deepEqual((await response.json()).resultado.gestionesInvalidas, [])
    const state = await (await http('/__mock/state', { headers: admin })).json()
    assert.equal(state.gestiones[0].comentario, 'Desde HTTP')
    assert.equal(state.gestiones[0].cliente, CLIENT)
  })

  it('protects the control API with the admin token, JSON or CSRF-checked forms', async () => {
    assert.equal((await http('/__mock/health')).status, 200)
    assert.equal((await http('/__mock/state')).status, 401)
    assert.equal((await http('/__mock/state', { headers: { authorization: 'Basic ' + Buffer.from('qa:wrong').toString('base64') } })).status, 401)
    assert.equal((await http('/__mock/reset', { method: 'POST', headers: { ...admin, 'content-type': 'text/plain' }, body: '{}' })).status, 415)
    const form = { ...admin, 'content-type': 'application/x-www-form-urlencoded' }
    assert.equal((await http('/__mock/revoke', { method: 'POST', headers: form, body: 'csrf=wrong' })).status, 403)
    const panel = await (await http('/__mock', { headers: admin })).text()
    const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(panel)[1]
    const redirect = await http('/__mock/seed', { method: 'POST', headers: form, body: new URLSearchParams({ csrf, client: '9-9-9-9', count: '2' }).toString() })
    assert.equal(redirect.status, 303)
    assert.match(new URL(redirect.headers.get('location'), base).searchParams.get('ok'), /^Seeded 2 gestión\(es\) today for 9-9-9-9/)
    assert.match(await (await http('/__mock?client=9-9-9-9', { headers: admin })).text(), /2 of 2 gestiones used today/)
  })

  it('drives scenarios through the JSON control API', async () => {
    assert.equal((await control('/forget', { client: CLIENT })).status, 200)
    assert.equal((await control('/seed', { client: CLIENT, count: 2 })).status, 200)
    assert.deepEqual(await (await http(`/__mock/usage?client=${CLIENT}`, { headers: admin })).json(), { client: CLIENT, used: 2, limit: 2 })
    const session = await login()
    const refused = await (await submit(session)).json()
    assert.match(refused.resultado.gestionesInvalidas[0].detalles, /máximo de 2/)
    await control('/forget', { client: CLIENT })
    assert.equal((await control('/portfolio', { firm: '59987', clients: '1-1-1-1, 2-2-2-2' })).status, 200)
    assert.match((await (await submit(session)).json()).resultado.gestionesInvalidas[0].detalles, /cartera asignada/)
    assert.deepEqual((await (await http('/__mock/state', { headers: admin })).json()).portfolios, { 59987: ['1-1-1-1', '2-2-2-2'] })
    assert.equal((await control('/portfolio', { firm: '59987', clients: '' })).status, 200)
    assert.equal((await control('/portfolio', { firm: 'abc', clients: '' })).status, 422)
    assert.equal((await control('/settings', { daily_limit: 500 })).status, 422)
    assert.equal((await control('/fault', { operation: 'submit', fault: 'nope' })).status, 422)
    assert.equal((await control('/fault', { operation: 'submit', fault: 503 })).status, 200)
    assert.equal((await submit(session)).status, 503)
  })

  it('drops the connection for simulated timeouts', async () => {
    const session = await login()
    await control('/fault', { operation: 'submit', fault: 'timeout_before' })
    await assert.rejects(submit(session), /fetch failed/)
  })

  it('keeps state between restarts in a private file, and reset starts over', async () => {
    assert.equal(statSync(join(dir, 'bank.json')).mode & 0o777, 0o600)
    const again = createMockServer({ host: '127.0.0.1', port: 0, username: USER, password: PASSWORD, adminToken: ADMIN, firms: { 59987: 'Despacho de prueba' }, statePath: join(dir, 'bank.json'), timeoutSeconds: 0 })
    assert.ok(again.bank.accepted().length > 0)
    assert.equal((await control('/reset', {})).status, 200)
    assert.equal((await (await http('/__mock/state', { headers: admin })).json()).gestiones.length, 0)
    const changed = createMockServer({ host: '127.0.0.1', port: 0, username: USER, password: 'another', adminToken: ADMIN, firms: {}, statePath: join(dir, 'bank.json'), timeoutSeconds: 0 })
    assert.equal(changed.bank.password, 'another', 'new credentials in .env start a fresh bank')
  })
})
