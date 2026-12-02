# Upgrade a NuBloxSQL engineering preview

Keep the source commit, signed provenance, package SHA-256 and the previous
tarball for each reviewed preview. The driver package uses ESM and TypeScript
declarations. A CommonJS host can load the ESM entry point using
`await import('@nublox/driver')` inside an asynchronous function. See the
[version and transport matrix](MYSQL-CURRENT-RELEASE-QUALIFICATION.md) and
[release decision](RELEASE.md).

## Verify and install the candidate

Obtain the candidate artifact for the exact revision from the repository's
provenance workflow. Verify the tarball before installing it. Substitute the
reviewed commit SHA and the actual artifact path.

```bash
shasum -a 256 ./candidate/nublox-driver-0.1.0-dev.0.tgz
gh attestation verify ./candidate/nublox-driver-0.1.0-dev.0.tgz \
  --repo NuBlox/NuBloxSQL \
  --signer-workflow NuBlox/NuBloxSQL/.github/workflows/release-provenance.yml \
  --source-digest "$NUBLOX_RELEASE_SHA" \
  --source-ref refs/heads/main \
  --deny-self-hosted-runners
npm install --save-exact ./candidate/nublox-driver-0.1.0-dev.0.tgz
npm ls --omit=dev @nublox/driver
```

Compare the printed hash with the retained candidate manifest. Keep the
versioned tarball location with the application lockfile. Preview releases can
share a version string, so use the digest and revision to identify the
installed build. See [build provenance](RELEASE-CANDIDATE-PROVENANCE.md).

## Verify application compatibility

Run the application's existing reads and prepared transactions on a disposable
staging database. Confirm the CA and hostname under `verified-tls` and use a
restricted database account. Exercise pool acquisition, request deadlines,
cancellation and shutdown. Preserve decimal strings, unsigned 64-bit
integers and binary values in the application serializers. Compare staged
results against trusted data, including nullable and multibyte fields. See
[driver contracts](../packages/driver/README.md) and the
[operations runbook](MYSQL-OPERATIONS-RUNBOOK.md).

## Roll back a preview application

Drain work and close the application's database pool before switching
application builds. Restore the prior application lockfile and its verified
tarball and run `npm ci`. Re-run the access, result and connection lifecycle
checks in the target environment. Resolve any ambiguous write outcomes
against authoritative database state before submitting new operations.
Coordinate schema or data rollback through the database recovery process.
See the [operations runbook](MYSQL-OPERATIONS-RUNBOOK.md).

## Map an existing MySQL client to the native driver

Start with a read-only staging query. Map the earlier client's host, port,
database and authentication settings to a NuBloxSQL target. The driver
requires an explicit security mode. Use `verified-tls` for a remote MySQL
server and provide its trusted CA where needed.

```js
import {readFileSync} from 'node:fs'
import {createDatabasePool, MysqlDecimal} from '@nublox/driver'

const pool = createDatabasePool({
  engine: 'mysql',
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  database: process.env.MYSQL_DATABASE,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  security: 'verified-tls',
  serverName: process.env.MYSQL_SERVER_NAME,
  ca: readFileSync(process.env.MYSQL_CA_FILE, 'utf8')
}, {maxConnections: 4, acquireTimeoutMs: 5000})

try {
  const result = await pool.withConnection(lease =>
    lease.query('SELECT CAST(? AS DECIMAL(12,3)) AS amount',
      [new MysqlDecimal('42.125')], {timeoutMs: 5000}))
  console.log(result.rows[0].amount)
} finally {
  await pool.close()
}
```

Use bound parameters for values and a vetted identifier list for dynamic
object names. Map callback-style queries to awaited promises. Use
`withConnection` to delimit a pool lease and `transaction` to delimit
a transaction. Convert exact decimal strings and `bigint` explicitly at
serialization boundaries. Keep binary data as `Buffer`. Use MySQL spatial
functions when converting WKB. End the process only after the pool closes.
See [connection and result contracts](../packages/driver/README.md).
