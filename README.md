# SGCCV SCL mock bank

A simulated Banco Azteca SCL cobranza API for testing SGCCV (ADC) on your machine: by hand as a Gestor, and in automated E2E tests. It needs Node.js 22.9 or later and has no dependencies, so there's no `npm install`.

It behaves like the bank's specs, and like the PHP fake the backend's PHPUnit tests use (`tests/Support/FakeSclBank.php`):

- **Sessions:** OAuth tokens and RSA key sets (`idAcceso`) that expire. Encrypted fields use RSA-OAEP with SHA-256, as ADC sends them.
- **Gestiones:** it decrypts each gestión and validates the bank catalog pair (`catalog.json`, from `Catalogo_Gestiones_formateado.xlsx`), the firm, the comment and the date.
- **Daily limit:** it enforces its own 2 gestiones per client per Mexico City day, separately from ADC's own limit.
- **Search:** stored gestiones can be searched, with catalog descriptions and encrypted firm fields.
- **Faults:** timeouts, lost responses, 201 without a folio, HTTP errors and a weak 1024-bit key, set up from a control panel.

> **Local and QA only.** Never point production at it. Use synthetic data: the panel shows decrypted clients and comments.

## Run it with the backend sandbox

The backend sandbox (`php artisan testing:prepare`) seeds firm `prueba_01` with the integration already configured against this mock. Both read the same settings from `SGCCV_Backend/.env.sandbox`:

```dotenv
SCL_SANDBOX_BASE_URLS=http://127.0.0.1:9180
SCL_API_KEY=adc-mock
SCL_API_SECRET=<write one>   # the mock accepts it, ADC sends it
MOCK_ADMIN_TOKEN=<write one>    # control panel password; Cypress uses it too
```

```bash
npm run start:sandbox            # reads ../SGCCV_Backend/.env.sandbox
npm run dev:sandbox              # same, restarting when src/ changes
```

Then start the sandbox backend and frontend (`php artisan testing:run serve` in the backend repository, `npm run serve:sandbox` in the frontend). Log in at http://127.0.0.1:8058 as `gestor_prueba_01`, with `SANDBOX_USER_PASSWORD` from `.env.sandbox`. Open one of the bank-format clients, for example `1-1-5901-1`, and save a gestión with action **TEL** and result **OK**: they carry the bank codes 812/2. After saving, ADC offers **Enviar a SCL**; with **Más tarde**, send it the same day from the client's **Gestiones** page (**Enviar a SCL** on its row).

To review the integration, log in instead as `admin_pruebas`, the sandbox's Superadministrador, with the same password. Its first login asks you to set up two-factor authentication with an authenticator app. Then open **Despachos** → `prueba_01` → **Integración**: it shows the saved settings, the Gestor mapping, deliveries and logs. **Probar conexión guardada** gets a token and the encryption keys from this mock without sending a gestión.

## Run it on its own

```bash
cp .env.example .env             # then write MOCK_SCL_API_SECRET and MOCK_ADMIN_TOKEN
npm start
npm run dev                      # same, restarting when src/ changes
```

In dev mode the bank's state survives restarts (`MOCK_STATE_PATH`), unless it is `memory`.

In ADC's environment, set:

```dotenv
SCL_SANDBOX_BASE_URLS=http://127.0.0.1:9180
SCL_API_KEY=adc-mock            # = MOCK_SCL_API_KEY
SCL_API_SECRET=...              # = MOCK_SCL_API_SECRET
```

ADC calls the bank only over HTTPS on port 443 or 8080. The one exception is a loopback `http://127.0.0.1:<port>` or `http://localhost:<port>` origin, which it accepts only when `APP_ENV` is `local`, `testing` or `sandbox` and only for Pruebas. So no certificate is needed. Then, as Superadministrador, configure the firm's SCL integration in **Pruebas** with that base URL, a firm id (any, unless `MOCK_FIRMS` lists them), key TTL 3600 and the Gestor mappings.

| Setting | Default | Meaning |
|---|---|---|
| `MOCK_HOST`, `MOCK_PORT` | `127.0.0.1`, `9180` | Where it listens. |
| `MOCK_SCL_API_KEY`, `MOCK_SCL_API_SECRET` | — | Credentials ADC must send. `SCL_API_KEY` and `SCL_API_SECRET` work too. |
| `MOCK_ADMIN_TOKEN` | — | Control panel password, with any user name. |
| `MOCK_FIRMS` | any firm | Accepted bank firm ids, as `id:name,id:name`. |
| `MOCK_STATE_PATH` | `state/bank.json` | Where state is kept between restarts. Use `memory` to keep nothing. |
| `MOCK_TIMEOUT_SECONDS` | `25` | How long a simulated timeout holds the connection before dropping it. ADC gives up after 20 s. |

Changing the credentials or firms starts a fresh bank.

## Control panel

Open http://127.0.0.1:9180/__mock and log in with any user name and `MOCK_ADMIN_TOKEN` as the password.

| To test… | Do this in the panel | Then in ADC |
|---|---|---|
| Normal registration | nothing | Send a gestión: *aceptada*, with a folio. It appears in the panel and in **Consultar en el banco**. |
| Client already contacted twice today by another channel | **Seed today**: client, count 2 | Send: the bank rejects it. |
| ADC's own limit | nothing | Send 3 gestiones for one client: ADC blocks the third before it reaches the bank. |
| Bank saved it but the answer was lost | **Next failure**: Register gestión, *Bank saves it, response lost* | Send: *no se pudo confirmar* after about 20 s. A resend is blocked, and the panel shows the bank has it. |
| Bank never saw it | *Timeout, bank never saw it* | Same message in ADC. The panel shows nothing stored. |
| Client not in the firm's portfolio ("cartera asignada") | **Cartera asignada**: the firm's bank id and the clients it may report, leaving the Gestor's client out | Send: rejected. Empty the list to accept any client again. |
| Codes not in the bank catalog | nothing; use action **OTHER** with result **OTHER** in the sandbox (812/99) | Send: rejected. |
| Expired session | **Revoke all tokens**, or a Keys TTL below ADC's | Send: rejected. The next one re-authenticates. |
| Bank outage | *HTTP 500* or *HTTP 503* | Send: *no se pudo confirmar*. Search: error message. |
| Start over | **Forget client** or **Reset bank** | — |

Each failure applies **once**, to the next matching request. **Bank rules** changes the daily limit, how the bank refuses an over-limit gestión (201 with `gestionesInvalidas`, HTTP 400 or HTTP 429), token and key lifetimes, and whether duplicate ids are stored.

Scripts and tests use the same controls as JSON, with Basic auth:

```bash
curl -u qa:$MOCK_ADMIN_TOKEN http://127.0.0.1:9180/__mock/state
curl -u qa:$MOCK_ADMIN_TOKEN "http://127.0.0.1:9180/__mock/usage?client=1-1-5901-1"
curl -u qa:$MOCK_ADMIN_TOKEN -H 'Content-Type: application/json' -d '{"client":"1-1-5901-2","count":2}' http://127.0.0.1:9180/__mock/seed
curl -u qa:$MOCK_ADMIN_TOKEN -H 'Content-Type: application/json' -d '{"operation":"submit","fault":"timeout_after"}' http://127.0.0.1:9180/__mock/fault
```

The other actions are `/portfolio` (`{"firm":"59901","clients":"1-1-5901-1 1-1-5901-3"}`; an empty list lifts the rule), `/settings`, `/forget`, `/clear-faults`, `/revoke` and `/reset`. `GET /__mock/health` needs no password.

## Log

The terminal running the mock prints one line per bank call and per control-panel action, with the time in Mexico City:

```text
2026-12-30 10:02:11  INFO   token → 200 issued, expires in 3600 s
2026-12-30 10:02:11  INFO   keys → 200 access 100000, expires 30/12/2026 11:02:11 · folio 202612301002110001
2026-12-30 10:02:12  INFO   gestiones → 201 accepted 1-1-5901-1 (gestión 41, firm 59901, gestor 590101, action 2, result 812); 1 of 2 used today · folio 202612301002120002
2026-12-30 10:05:40  WARN   gestiones → 201 rejected 1-1-5901-1 (gestión 43, …): El cliente único alcanzó el máximo de 2 gestiones diarias. · folio …
2026-12-30 10:06:02  ERROR  token → 401 Credenciales inválidas. (check SCL_API_KEY / SCL_API_SECRET against MOCK_SCL_API_KEY / MOCK_SCL_API_SECRET)
```

- **INFO:** what the bank accepted or answered: tokens, keys, accepted gestiones with the client's sends used today, searches and panel actions.
- **WARN:** refusals: rejected gestiones with the bank's reason, bad requests, unknown paths, injected timeouts and panel input errors.
- **ERROR:** authentication failures (credentials, token, access id) and 5xx answers, including injected ones.

It never prints tokens, keys, credentials or comments. Faults injected from the panel are tagged `[injected fault: …]`.

## Tests

- `npm test` runs this project's tests: the bank rules, the encryption ADC uses, and the HTTP and control API.
- In `SGCCV_Backend`, `tests/Feature/SclNodeMockContractTest.php` starts this mock and runs ADC's real SCL client against it. It is skipped when this folder isn't next to the backend; set `SCL_MOCK_PATH` to point at it.
- With the sandbox running, `tests/Sandbox/SclMockWorkflowTest.php` (`php artisan testing:run integration`) and `cypress/e2e/gestor/scl-mock.cy.js` in `SGCCV_Front` (`npm run cy:run`) drive the Gestor workflow end to end.

## What the specs leave open

The mock makes a choice for each of these. Confirm them with the bank, then update the mock and `FakeSclBank` together.

1. **How the third gestión is refused.** The default is a 201 with the gestión in `gestionesInvalidas`. HTTP 400 and 429 can be selected.
2. **Which day counts:** the receipt date in `America/Mexico_City`, not `fechaHora`, across all firms and channels.
3. **Duplicates are stored, not rejected.**
4. **`fechaHoraExpiracion`** is sent as `dd/mm/yyyy HH:mm:ss`.
5. **Token path:** both `/oauth2/v1/token` and `/socios-comerciales/oauth2/v1/token` are served.
6. **Search** filters by the `fechaHora` date, newest first, up to 100 per page, with `origen` as `NO REGISTRADO`.
7. **Portfolio ("cartera asignada")** is checked only for firms given a list in the panel, and a client outside it comes back in `gestionesInvalidas` like any other invalid gestión. The bank's real answer (item, or whole-request 400) is unknown.
8. **Field names.** The gestiones spec lists `fechaGestion` and `idResultadoGestion` as required, but defines and documents `fechaHora` and `idResultado`. ADC and the mock use `fechaHora` and `idResultado`, the names the properties, the examples and `gestionesInvalidas` use.
9. **Keys id field.** The security spec's schema calls it `id`, its examples `idAcceso`. The mock sends `idAcceso`; ADC accepts either.
10. **Two key pairs.** `api.bancoazteca.com` returns `accesoPublico` and `accesoPrivado` from different pairs: ADC encrypts with `accesoPublico` and decrypts the bank's answers with `accesoPrivado`. The mock does the same, re-encrypts the id of a rejected gestión for ADC, and also sends `accesoSimetrico` and `codigoAutentificacionHash` (32 random bytes each, unused so far).

## What the mock checks, against the bank's diagrams

From *Registro de gestiones SCL/Smart* step 4, "Banco valida y procesa":

| Bank check | Mock |
|---|---|
| Permisos | Basic auth for the token, Bearer token and `x-id-acceso` on every call, firm ids when `MOCK_FIRMS` is set. |
| Cartera | Clients assigned to a firm, when the panel sets a list. |
| Catálogos | Result/action pairs from *Catalogo_Gestiones_formateado.xlsx* (`src/catalog.json`). |
| Reglas | Required comment, `yyyy-MM-dd HH:mm:ss` date, 2 gestiones per client and Mexico City day across every channel, 1 to 200 gestiones per request. |

The portfolio download (*Descarga cartera*: `/campanias`, `/clientes`) is not mocked: ADC does not use it.
