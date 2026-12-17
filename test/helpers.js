import { decrypt, encrypt, KEYS, SEARCH, SUBMIT } from '../src/bank.js'

export const USER = 'bank-user'
export const PASSWORD = 'bank-password-for-tests'
export const CLIENT = '1-3-2964-28'

/** A clock tests can move: { now, travel(seconds) }. */
export function clock(start = '2026-12-17T16:00:00Z') {
  let current = new Date(start).getTime()
  return { now: () => new Date(current), travel: seconds => { current += seconds * 1000 } }
}

/** Talks to a Bank in-process the way ADC does over HTTP. */
export function adc(bank, { origin = '4' } = {}) {
  const basic = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64')
  const session = {}
  const call = (method, path, body = {}, extra = {}) => bank.handle(method, path, {
    authorization: `Bearer ${session.token}`, 'x-id-acceso': session.keys?.idAcceso, 'x-id-origen': origin, ...extra }, body)
  return {
    session,
    auth: () => bank.handle('POST', '/oauth2/v1/token', { authorization: basic }, { grant_type: 'client_credentials' }),
    login() {
      session.token = this.auth().body.access_token
      session.keys = call('GET', KEYS).body.resultado
      return session
    },
    encryptClient: client => Object.fromEntries(['idPais', 'idCanal', 'idSucursal', 'folio'].map((field, i) => [field, encrypt(client.split('-')[i], session.keys.accesoPublico)])),
    item(overrides = {}) {
      const pub = session.keys.accesoPublico
      return { id: encrypt('1', pub), idDespacho: encrypt('59987', pub), idGestor: encrypt('178425', pub), idAccion: 2, idResultado: 812,
        comentario: 'Comentario privado', fechaHora: '2026-12-17 10:00:00', clienteUnico: this.encryptClient(CLIENT), ...overrides }
    },
    submit(items) { return call('POST', SUBMIT, { gestiones: items }) },
    search(body) { return call('POST', SEARCH, { clienteUnico: this.encryptClient(CLIENT), fechaInicio: '16/12/2026', fechaFin: '18/12/2026', numeroPagina: 1, registrosPagina: 10, ...body }) },
    decrypt: value => decrypt(value, session.keys.accesoPrivado),
    call,
  }
}
