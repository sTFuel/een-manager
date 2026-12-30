// Checks the reward split transaction against real ones from Theta mainnet, and the
// whole request against a stand-in for the Theta RPC that checks what a node checks.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const RLP = require('eth-lib/lib/rlp');
const { keccak256 } = require('eth-lib/lib/hash');
const { recover } = require('eth-lib/lib/account');
const { Wallet, transactions } = require('@thetalabs/theta-js');

const PASSWORD = 'test-password';
const BENEFICIARY = '0x88881888814d847a97c1d6b9a612056806128888';
const FEE = 300000000000000000n;
const account = { sequence: '4', coins: { thetawei: '0', tfuelwei: String(FEE) } };
let rpc, dataDir, wallet, service, broadcast;

function thetaRpc(req, res) {
  let body = '';
  req.on('data', chunk => (body += chunk));
  req.on('end', () => {
    const { method, params } = JSON.parse(body);
    const send = json => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...json }));
    };
    if (method === 'theta.GetAccount') return send({ result: account });
    if (method !== 'theta.BroadcastRawTransaction') return send({ error: { code: -32601, message: 'no such method' } });
    if (typeof params[0] !== 'object') {
      return send({ error: { code: -32602, message: 'json: cannot unmarshal array into Go value' } });
    }
    broadcast = '0x' + params[0].tx_bytes.replace(/^0x/, '');
    send({ result: { hash: keccak256(broadcast), block: { Height: '1' } } });
  });
}

before(async () => {
  rpc = http.createServer(thetaRpc);
  await new Promise(r => rpc.listen(0, '127.0.0.1', r));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'een-tx-'));
  Object.assign(process.env, {
    API_KEY: 'secret',
    PASSWORD,
    DATA_DIR: dataDir,
    NETWORK: 'mainnet',
    THETA_RPC_URL: `http://127.0.0.1:${rpc.address().port}/rpc`,
  });
  wallet = Wallet.createRandom();
  const keys = path.join(dataDir, 'node-1/edgecore/key/encrypted');
  fs.mkdirSync(keys, { recursive: true });
  fs.writeFileSync(path.join(keys, wallet.getAddress().slice(2)), await wallet.encryptToJson(PASSWORD));
  service = require('../dist/services/transaction.service.js');
});

after(() => {
  rpc.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const real = [
  {
    hash: '0x4f6dff5ba77542a8c0380fd37c4b59c6b39832a10d6419f15a1541d4fe27f4f0',
    holder: '0x2161a888a64673256711780bedd371e0a65be391',
    beneficiary: BENEFICIARY,
    splitBasisPoint: 400,
    sequence: 1,
    signature: '0x604fce0a47a2990df1c550cf9eaca7522c6512d34599f978eda5c56a3df8ccd445c989d47f9ad7912be014f2aed8e99ed9d94dfd43a838f1d6c7007006402e4200',
  },
  {
    hash: '0x27fb58c03d21008ba0ad2a13254af6c72b351a6ed838227be2110ac4594d7725',
    holder: '0x6269a888a2c723dec13e4347d2a70798018c20a8',
    beneficiary: '0x1deeac578f4a4710cdbd9accd64bc33617847d08',
    splitBasisPoint: 400,
    sequence: 2,
    signature: '0x06b28a6042323a34615fafdd6bdf8aedc0818db791dd5450662fc0db16a0e14a30ff8e45bceb8b6d21598a6ea5de5fc1fa0797d51857ec8898a5d08f0bf6134001',
  },
];

for (const tx of real) {
  test(`rebuilds mainnet transaction ${tx.hash.slice(0, 10)}`, () => {
    const built = service.createStakeRewardDistributionTx(tx.holder, tx.beneficiary, tx.splitBasisPoint, tx.sequence);
    assert.equal(keccak256('0x' + transactions.serialize(built, tx.signature)), tx.hash);
    assert.equal(recover(keccak256(built.signBytes('mainnet')), tx.signature).toLowerCase(), tx.holder);
  });
}

test('sends a transaction signed by the node for the right chain', async () => {
  const result = await service.executeStakeRewardDistribution('node-1', BENEFICIARY, 250);
  assert.equal(result.hash, keccak256(broadcast)); // the admin page reads transactionHash.hash

  assert.equal(broadcast.slice(0, 4), '0x0b');
  const [fee, holder, beneficiary, split] = RLP.decode('0x' + broadcast.slice(4));
  assert.equal(BigInt(fee[1]), FEE);
  assert.equal(holder[0], wallet.getAddress().toLowerCase());
  assert.equal(Number(holder[2]), 5);
  assert.equal(beneficiary[0], BENEFICIARY);
  assert.equal(Number(split), 250);

  const unsigned = service.createStakeRewardDistributionTx(holder[0], BENEFICIARY, 250, 5);
  assert.equal(recover(keccak256(unsigned.signBytes('mainnet')), holder[3]).toLowerCase(), holder[0]);
});

test('refuses a balance below the fee', async () => {
  account.coins.tfuelwei = String(FEE - 1n);
  await assert.rejects(service.executeStakeRewardDistribution('node-1', BENEFICIARY, 250), /Insufficient TFuel/);
});
