#!/usr/bin/env node
// Starts the mock bank. Settings come from environment variables; npm start loads ./.env first.
import { configFromEnv, consoleLogger, createMockServer, missingSettings } from './server.js'

const config = configFromEnv()
const missing = missingSettings(config)
if (missing.length) {
  console.error(`Write ${missing.join(', ')} in the mock's .env file (see .env.example),\nor start it with the backend sandbox settings: npm run start:sandbox (or npm run dev:sandbox)`)
  process.exit(1)
}

const mock = createMockServer(config, { logger: consoleLogger() })
const address = await mock.listen()
const origin = `http://${address.address}:${address.port}`
console.log(`SCL mock bank listening on ${origin}`)
console.log(`  ADC setting:   SCL_SANDBOX_BASE_URLS=${origin}`)
console.log(`  Control panel: ${origin}/__mock (any user name, MOCK_ADMIN_TOKEN as password)`)
console.log(`  State:         ${config.statePath === 'memory' ? 'in memory only' : config.statePath}`)
console.log('  Log:           one line per bank call and panel action (INFO accepted, WARN refused, ERROR auth and 5xx)')

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => mock.close().then(() => process.exit(0)))
