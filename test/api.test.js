// Runs the built server against a small stand-in for the Docker API.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const IMAGE = 'test/image:latest';
const containers = new Map(); // name -> { id, running, config }
let failNextStart = false;

function dockerApi(req, res) {
  const url = new URL(req.url, 'http://docker');
  const route = url.pathname.replace(/^\/v[\d.]+/, '');
  let body = '';
  req.on('data', chunk => (body += chunk));
  req.on('end', () => {
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    };
    if (route === '/images/json') return send(200, [{ RepoTags: [IMAGE] }]);
    if (route === '/containers/json') {
      return send(200, [...containers].map(([name, c]) => ({ Id: c.id, Names: [`/${name}`] })));
    }
    if (route === '/containers/create') {
      const name = url.searchParams.get('name');
      containers.set(name, { id: `id-${name}`, running: false, config: JSON.parse(body) });
      return send(201, { Id: `id-${name}` });
    }
    const [, id, action] = route.match(/^\/containers\/([^/]+)\/?(\w*)$/) || [];
    const [name, container] = [...containers].find(([, c]) => c.id === id) || [];
    if (!container) return send(404, { message: 'no such container' });
    if (req.method === 'DELETE') { containers.delete(name); return send(204); }
    if (action === 'start') {
      if (failNextStart) { failNextStart = false; return send(500, { message: 'port is already allocated' }); }
      container.running = true;
      return send(204);
    }
    if (action === 'stop') { container.running = false; return send(204); }
    if (action === 'update') { Object.assign(container.config.HostConfig, JSON.parse(body)); return send(200, {}); }
    return send(200, {
      Id: id,
      State: { Running: container.running },
      NetworkSettings: { Ports: container.running ? { '17888/tcp': [{ HostPort: '1' }] } : {} },
    });
  });
}

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const address = digit => digit.repeat(40);
let docker, manager, base, dataDir;

const call = async (method, route, body, key = 'secret') => {
  const res = await fetch(base + route, {
    method,
    headers: { 'content-type': 'application/json', ...(key && { 'x-api-key': key }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};
const keystoreFiles = name => fs.readdirSync(path.join(dataDir, name, 'edgecore/key/encrypted'));

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'een-'));
  docker = http.createServer(dockerApi);
  const dockerPort = await listen(docker);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(r => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  manager = spawn(process.execPath, [path.join(__dirname, '../dist/server.js')], {
    cwd: dataDir, // no .env here
    env: {
      PATH: process.env.PATH, API_KEY: 'secret', PASSWORD: 'pw', PORT: String(port), DATA_DIR: dataDir,
      NETWORK: 'mainnet', DOCKER_IMAGE: IMAGE, DOCKER_HOST: `tcp://127.0.0.1:${dockerPort}`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    manager.stdout.once('data', resolve);
    manager.once('exit', code => reject(new Error(`server exited with ${code}`)));
  });
});

after(() => {
  manager?.kill();
  docker?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('requires the API key', async () => {
  assert.equal((await call('GET', '/nodes', undefined, null)).status, 401);
  assert.equal((await call('GET', '/nodes', undefined, 'wrong')).status, 401);
  assert.equal((await call('GET', '/nodes')).status, 200);
});

test('the ports of a node are only published locally', async () => {
  assert.equal((await call('POST', '/nodes/new', { name: 'local' })).status, 201);
  const { PortBindings } = containers.get('edge-local').config.HostConfig;
  assert.deepEqual(Object.values(PortBindings).map(([binding]) => binding.HostIp), Array(3).fill('127.0.0.1'));
});

test('the manager only listens locally', async t => {
  const external = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal);
  if (!external) return t.skip('no external interface');
  await assert.rejects(fetch(`http://${external.address}:${new URL(base).port}/health`));
});

test('stopping a node leaves nodes with a longer name alone', async () => {
  assert.equal((await call('POST', '/nodes/new', { name: 'node-10' })).status, 201);
  assert.equal((await call('POST', '/nodes/new', { name: 'node-1' })).status, 201);
  assert.equal((await call('POST', '/nodes/node-1/stop')).status, 200);
  assert.equal(containers.get('edge-node-1').running, false);
  assert.equal(containers.get('edge-node-10').running, true);
});

test('containers restart after a reboot, also ones created by older versions', async () => {
  const hostConfig = containers.get('edge-node-1').config.HostConfig;
  assert.equal(hostConfig.RestartPolicy.Name, 'unless-stopped');
  delete hostConfig.RestartPolicy;
  assert.equal((await call('POST', '/nodes/node-1/start')).status, 200);
  assert.equal(hostConfig.RestartPolicy.Name, 'unless-stopped');
});

test('reusing a node name does not touch its keystore', async () => {
  const first = { address: `0x${address('a')}` };
  assert.equal((await call('POST', '/nodes/new-with-keystore', { name: 'keyed', keystore: first })).status, 201);
  const again = await call('POST', '/nodes/new-with-keystore', { name: 'keyed', keystore: { address: address('b') } });
  assert.equal(again.status, 409);
  assert.deepEqual(keystoreFiles('keyed'), [address('a')]);
  const status = await call('GET', '/nodes/keyed/status');
  assert.equal(status.json.rpc.address, `0x${address('a')}`);
});

test('rejects a second wallet for a leftover data folder', async () => {
  const dir = path.join(dataDir, 'leftover/edgecore/key/encrypted');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, address('c')), '{}');
  const res = await call('POST', '/nodes/new-with-keystore', { name: 'leftover', keystore: { address: address('d') } });
  assert.equal(res.status, 409);
  assert.deepEqual(keystoreFiles('leftover'), [address('c')]);
  assert.ok(!(await call('GET', '/nodes')).json.nodes.some(n => n.name === 'leftover'));
});

test('rejects a keystore address that is not an address', async () => {
  const res = await call('POST', '/nodes/new-with-keystore', { name: 'evil', keystore: { address: '../../../../x' } });
  assert.equal(res.status, 400);
});

test('a failed start leaves no container behind', async () => {
  failNextStart = true;
  assert.equal((await call('POST', '/nodes/new', { name: 'flaky' })).status, 500);
  assert.equal(containers.has('edge-flaky'), false);
  assert.equal((await call('POST', '/nodes/new', { name: 'flaky' })).status, 201);
});

test('60 nodes created at once are all saved and share no host port', async () => {
  const results = await Promise.all(
    Array.from({ length: 60 }, (_, i) => call('POST', '/nodes/new', { name: `bulk-${i}` }))
  );
  assert.ok(results.every(r => r.status === 201));
  const { nodes } = (await call('GET', '/nodes')).json;
  assert.equal(nodes.filter(n => n.name.startsWith('bulk-')).length, 60);
  const ports = [...containers.values()].flatMap(c =>
    Object.values(c.config.HostConfig.PortBindings).map(([b]) => b.HostPort));
  assert.equal(new Set(ports).size, ports.length);
});

test('a copied data folder comes back on a server without containers', async () => {
  containers.clear();
  assert.equal((await call('POST', '/nodes/keyed/start')).status, 200);
  const { Binds } = containers.get('edge-keyed').config.HostConfig;
  assert.deepEqual(Binds, [`${dataDir}/keyed:/edgelauncher/data/mainnet`]);
});
