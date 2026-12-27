const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");

// Use a disposable local replica set only. Never read the application's DB URI.
const uri = "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true";
const dbName = "ledger_test_" + randomUUID().replaceAll("-", "");
process.env.NODE_ENV = "production";
process.env.MONGO_URI = uri;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();

const Account = require("../src/models/Account");
const Transaction = require("../src/models/Transaction");
const LedgerEntry = require("../src/models/LedgerEntry");
const { transfer } = require("../src/services/transaction.service");

test("transfer invariants on a local replica set", async (t) => {
  t.after(async () => {
    try {
      if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) {
        await mongoose.connection.dropDatabase();
      }
    } finally {
      await mongoose.disconnect();
    }
  });
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 8000 });
  await Promise.all([Account.init(), Transaction.init(), LedgerEntry.init()]);

  const user = new mongoose.Types.ObjectId();
  const account = (accountNumber, balance) =>
    Account.create({ user, accountNumber, balance });

  await t.test("two debits cannot spend the same balance", async () => {
    const source = await account("A", 100);
    await account("B", 0);
    await account("C", 0);
    const results = await Promise.allSettled(["B", "C"].map((toAccountNumber) =>
      transfer({
        fromAccountNumber: "A", toAccountNumber, amount: 80,
        initiatedBy: user, idempotencyKey: randomUUID(),
      })
    ));
    const wins = results.filter((r) => r.status === "fulfilled");
    assert.equal(wins.length, 1, JSON.stringify(results));
    const failure = results.find((r) => r.status === "rejected").reason;
    assert.ok([400, 409].includes(failure.statusCode), failure.message);
    const [a, b, c] = await Account.find().sort({ accountNumber: 1 });
    assert.equal(a.balance, 20);
    assert.equal(a.version, 1);
    assert.deepEqual([b.balance, c.balance].sort((x, y) => x - y), [0, 80]);
    const winner = b.balance === 80 ? b : c;
    const tx = wins[0].value;
    assert.equal(tx.status, "COMPLETED");
    assert.equal(await Transaction.countDocuments({ status: "COMPLETED" }), 1);
    const entries = await LedgerEntry.find().sort({ type: 1 });
    assert.deepEqual(entries.map((e) => [
      String(e.transaction), e.type, String(e.account), e.amount, e.balanceAfter,
    ]), [
      [String(tx._id), "CREDIT", String(winner._id), 80, 80],
      [String(tx._id), "DEBIT", String(source._id), 80, 20],
    ]);
  });

  await t.test("retrying a committed transfer does not post it twice", async () => {
    const from = await account("D", 50);
    const to = await account("E", 0);
    const request = {
      fromAccountNumber: "D", toAccountNumber: "E", amount: 15,
      initiatedBy: user, idempotencyKey: randomUUID(),
    };
    const first = await transfer(request);
    const retry = await transfer(request);
    assert.equal(retry.reference, first.reference);
    assert.equal(await Transaction.countDocuments({ idempotencyKey: request.idempotencyKey }), 1);
    assert.equal(await LedgerEntry.countDocuments({ account: { $in: [from._id, to._id] } }), 2);
    assert.equal((await Account.findById(from._id)).balance, 35);
    assert.equal((await Account.findById(to._id)).balance, 15);
  });

  await t.test("a failed credit rolls back the earlier debit", async (ctx) => {
    const from = await account("F", 60);
    const to = await account("G", 10);
    const create = LedgerEntry.create.bind(LedgerEntry);
    let debitWritten = false;
    ctx.mock.method(LedgerEntry, "create", async (rows, options) => {
      if (rows[0].type === "CREDIT") throw new Error("simulated credit failure");
      const written = await create(rows, options);
      debitWritten = true;
      return written;
    });
    await assert.rejects(transfer({
      fromAccountNumber: "F", toAccountNumber: "G", amount: 20,
      initiatedBy: user, idempotencyKey: randomUUID(),
    }), /simulated credit failure/);
    assert.equal(debitWritten, true);
    assert.equal((await Account.findById(from._id)).balance, 60);
    assert.equal((await Account.findById(to._id)).balance, 10);
    assert.equal(await LedgerEntry.countDocuments({ account: { $in: [from._id, to._id] } }), 0);
    assert.equal(await Transaction.countDocuments({ fromAccount: from._id, status: "COMPLETED" }), 0);
  });

  await t.test("HTTP registration, login, funding and idempotent transfer", async (ctx) => {
    // Only mount the app. No email worker or external service is started.
    const app = require("../src/app");
    const server = app.listen(0, "127.0.0.1");
    await require("node:events").once(server, "listening");
    ctx.after(() => new Promise((resolve) => server.close(resolve)));
    const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
    async function request(path, body, status, token) {
      const res = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: "Bearer " + token }),
        },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      assert.equal(res.status, status, path + ": " + json.message);
      return json.data;
    }
    async function customer(name) {
      const creds = { email: name + "@example.invalid", password: randomUUID() };
      await request("/auth/register", { name, ...creds }, 201);
      const { accessToken } = await request("/auth/login", creds, 200);
      const account = await request("/accounts", {}, 201, accessToken);
      return { token: accessToken, number: account.accountNumber };
    }
    const a = await customer("sender");
    const b = await customer("recipient");
    await request("/transactions/deposit", {
      accountNumber: a.number, amount: 100, idempotencyKey: randomUUID(),
    }, 201, a.token);
    const payment = {
      fromAccountNumber: a.number, toAccountNumber: b.number,
      amount: 40, idempotencyKey: randomUUID(),
    };
    const send = () => request("/transactions/transfer", payment, 201, a.token);
    const first = await send();
    const retry = await send();
    assert.equal(first.status, "COMPLETED");
    assert.equal(retry.reference, first.reference);
    for (const [client, expected] of [[a, 60], [b, 40]]) {
      const [account] = await request("/accounts/me", undefined, 200, client.token);
      assert.equal(account.balance, expected);
    }
    assert.equal(await LedgerEntry.countDocuments({ transaction: first._id }), 2);
  });
});
