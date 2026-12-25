# Aether Ledger

A banking demo built with Node.js, Express, MongoDB and React. The backend handles transfers between accounts, tracks each balance change in a ledger and queues email notifications through Redis and BullMQ.

[Live demo](https://backend-ledger-8538.onrender.com/) · [Transfer service](src/services/transaction.service.js) · [Integration tests](tests/ledger.integration.cjs) · [CI runs](https://github.com/PrashasthSingh/Backend-Ledger/actions/workflows/ledger-integration.yml)

## What happens when two requests spend the same balance?

Suppose account A holds 100 and two requests each try to send 80 to different recipients. Only one can succeed. The expected final balances are **20, 80 and 0** in some recipient order. The successful transfer must have one debit and one equal credit with the same transaction ID.

The service checks available funds, then updates the account only if its version still matches. MongoDB may retry a transaction on a transient write conflict. A retry can see insufficient funds (400), while a version mismatch raises a conflict (409). The integration test checks the resulting balances and entries as well as the service outcomes.

## Architecture

```mermaid
flowchart TD
  UI[React or API client] --> API[Express routes]
  API --> Guard[JWT, rate limits and validation]
  Guard --> Controller[Transaction controller]
  Controller --> Service[Transfer service]
  Service --> DB[(MongoDB replica set)]
  Service -->|After commit| Events[Email events]
  Events --> Queue[BullMQ on Redis]
  Queue --> Worker[Email worker]
  Worker --> SMTP[SMTP provider]
  Events -->|Enqueue error| Fallback[Direct delivery attempt]
  Fallback --> SMTP
```

- [Account](src/models/Account.js) stores the current balance and a version counter. [LedgerEntry](src/models/LedgerEntry.js) records the account, transaction, direction, amount and resulting balance.
- [Transaction](src/models/Transaction.js) has a unique reference and a sparse unique index on the optional idempotency key. Use a fresh key for each operation and keep it for retries.
- The [queue listener](src/jobs/email.queue.js) configures three delivery attempts with exponential backoff. The [API entry point](src/server.js) already loads a worker. Running `npm run worker` adds another consumer.
- The database commit and email enqueue are separate operations. A process exit between them can lose a notification. A transactional outbox would address this gap.

## Transfer flow

```mermaid
flowchart TD
  Request[Validated transfer] --> Key{Known key?}
  Key -->|Yes| Replay[Return stored transaction]
  Key -->|No| Begin[Start MongoDB transaction]
  Begin --> Active[Load two active accounts]
  Active --> Pending[Create pending transfer]
  Pending --> Debit[Update source and record debit]
  Debit --> Credit[Update recipient and record credit]
  Credit --> Complete[Mark completed and commit]
  Complete --> Notify[Emit debit and credit events]
  Debit -->|Failure| Abort[Abort transaction]
  Credit -->|Failure| Abort
  Abort --> Error[Report error]
```

A retry **after commit** returns the existing transaction. If simultaneous requests both miss the initial lookup, the unique index can cause a duplicate-key error. The lookup uses the key alone, so never reuse a key for different payloads. A deposit or withdrawal writes only the affected account's side of the movement.

## Run the transfer tests

Use Node.js 22, npm and Docker. The following commands use Bash and a fresh local MongoDB container. Leave port 27017 free. The Compose configuration starts a standalone MongoDB server, which cannot run these multi-document transactions.

```bash
git clone https://github.com/PrashasthSingh/Backend-Ledger.git
cd Backend-Ledger
npm ci
docker run -d --name ledger-mongo -p 127.0.0.1:27017:27017 mongo:7 --replSet rs0 --bind_ip_all
until docker exec ledger-mongo mongosh --quiet --eval 'db.adminCommand({ping:1})'; do sleep 1; done
docker exec ledger-mongo mongosh --quiet --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
until docker exec ledger-mongo mongosh --quiet --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)'; do sleep 1; done
npm run test:ledger
```

The Node test runner uses a randomly named database on the local replica set and removes that database afterward. It calls the service directly, so Redis, SMTP and the HTTP server are unnecessary for these checks.

| Scenario | Expected result |
| --- | --- |
| Competing transfers of 80 from a balance of 100 | One success, one rejection, one balanced entry pair |
| Retry with the same key after a transfer of 15 | Same reference, two entries total, balances 35 and 15 |
| Simulated credit entry failure after a debit | Original balances 60 and 10, zero posted entries, no completed transfer |

These are correctness checks. They do not measure latency or requests per second.

## Start the application

Keep the replica set running. Start Redis and copy the environment template on first setup.

```bash
docker run -d --name ledger-redis -p 127.0.0.1:6379:6379 redis:7-alpine
cp .env.example .env
```

Set `MONGO_URI=mongodb://127.0.0.1:27017/bank_system?replicaSet=rs0&directConnection=true` in `.env`. Set distinct random values for `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`. Use Redis at `127.0.0.1:6379`. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `EMAIL_FROM` for delivery. Keep credentials out of Git.

```bash
npm run build   # optional React build served by Express
npm start
```

In another terminal, check `curl http://localhost:5000/health`. This endpoint reports process uptime. Use the transfer tests to check database transaction support.

## Try a transfer and retry it

Use local demo accounts only. Register with `POST /api/v1/auth/register` using JSON fields `name`, `email` and `password`, or log in with email and password. Set `TOKEN` to the returned `data.accessToken`. Create two accounts using `POST /api/v1/accounts` with JSON body `{}`. Set `FROM` and `TO` to their respective `data.accountNumber` values.

```bash
API=http://localhost:5000/api/v1
AUTH="Authorization: Bearer $TOKEN"
JSON="Content-Type: application/json"
curl -sS "$API/accounts/me" -H "$AUTH"

curl -sS "$API/transactions/deposit" -H "$AUTH" -H "$JSON" \
  -H "Idempotency-Key: $(node -p 'crypto.randomUUID()')" \
  -d "{\"accountNumber\":\"$FROM\",\"amount\":100}"

KEY=$(node -p 'crypto.randomUUID()')
for attempt in 1 2; do
  curl -sS "$API/transactions/transfer" -H "$AUTH" -H "$JSON" \
    -H "Idempotency-Key: $KEY" \
    -d "{\"fromAccountNumber\":\"$FROM\",\"toAccountNumber\":\"$TO\",\"amount\":80}"
  echo
done
```

Expect HTTP 201 with the same `data.reference` in both transfer responses. Inspect the source account's history using its database `_id`, which differs from its account number.

```bash
curl -sS "$API/transactions/ref/$REFERENCE" -H "$AUTH"
curl -sS "$API/transactions/account/$ACCOUNT_ID?page=1&limit=20" -H "$AUTH"
curl -sS "$API/transactions/ledger/$ACCOUNT_ID" -H "$AUTH"
```

## Route reference

All paths below start with `/api/v1`. Account and transaction routes require a bearer token.

| Area | Routes |
| --- | --- |
| [Authentication](src/routes/auth.routes.js) | POST /auth/register, /auth/login, /auth/refresh, /auth/logout · GET /auth/me |
| [Accounts](src/routes/account.routes.js) | POST /accounts · GET /accounts/me, /accounts/:id |
| Account administration | GET /accounts/all · PATCH /accounts/:id/freeze, /accounts/:id/unfreeze |
| [Transactions](src/routes/transaction.routes.js) | POST /transactions/transfer, /transactions/deposit, /transactions/withdraw |
| History and entries | GET /transactions/account/:accountId, /transactions/ref/:reference, /transactions/:reference, /transactions/ledger, /transactions/ledger/:accountId |
