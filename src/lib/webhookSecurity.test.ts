import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPublicIp, parsePublicHttpsUrl } from './publicUrl.ts';
import {
  formatWebhookFetchError,
  isRedirectFetchError,
  validateWebhookUrl,
} from './webhookSecurity.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

test('isPublicIp rejects private, loopback, link-local, CGNAT, ULA, IPv4-mapped, and zoned IPs', () => {
  const blockedIps = [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    'fc00::1',
    'FC00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'FE80::1%eth0',
    'fe80::1%lo0',
    'ff02::1',
    '2001:db8::1',
  ];

  for (const ip of blockedIps) {
    assert.equal(isPublicIp(ip), false, `Expected ${ip} to be rejected`);
  }

  const publicIps = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '100.63.255.254',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2A00:1450:4001:800::200E',
  ];

  for (const ip of publicIps) {
    assert.equal(isPublicIp(ip), true, `Expected ${ip} to be allowed`);
  }
});

test('parsePublicHttpsUrl blocks SSRF bypass vectors', () => {
  const blockedUrls = [
    'https://[::1]:443/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:7f00:1]/',
    'https://[0:0:0:0:0:0:0:1]/',
    'https://[::]/',
    'https://[fc00::1]/',
    'https://[FC00::1]/',
    'https://[fd00::1]/',
    'https://[fe80::1]/',
    'https://[fe80::1%25eth0]/',
    'https://localhost./',
    'https://LOCALHOST.../',
    'https://sub.localhost/',
    'https://sub.localhost./',
    'https://printer.local/',
    'https://metadata.google.internal/',
    'https://100.64.0.1/',
    'https://0.0.0.1/',
    'https://127.1/',
    'https://2130706433/',
    'https://169.254.169.254/latest/meta-data/',
    'https://user:pass@hooks.example.com/webhook',
    'http://hooks.example.com/webhook',
  ];

  for (const url of blockedUrls) {
    const result = parsePublicHttpsUrl(url);
    assert.equal(result.ok, false, `Expected ${url} to be blocked`);
  }

  assert.equal(parsePublicHttpsUrl('https://1.1.1.1/hook').ok, true);
  assert.equal(parsePublicHttpsUrl('https://[2606:4700:4700::1111]/hook').ok, true);
  assert.equal(parsePublicHttpsUrl('https://hooks.example.com/webhook').ok, true);
});

test('validateWebhookUrl rejects DNS answers containing any non-public IP', async () => {
  const loopbackDns = await validateWebhookUrl('https://rebind.example/hook', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(loopbackDns.ok, false);

  const ipv6LoopbackDns = await validateWebhookUrl('https://rebind6.example/hook', {
    lookup: async () => [{ address: '::1', family: 6 }],
  });
  assert.equal(ipv6LoopbackDns.ok, false);

  const ipv4MappedDns = await validateWebhookUrl('https://mapped.example/hook', {
    lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
  });
  assert.equal(ipv4MappedDns.ok, false);

  const mixedDns = await validateWebhookUrl('https://mixed.example/hook', {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ],
  });
  assert.equal(mixedDns.ok, false);

  const failedDns = await validateWebhookUrl('https://missing.example/hook', {
    lookup: async () => {
      throw new Error('ENOTFOUND 10.0.0.2');
    },
  });
  assert.equal(failedDns.ok, false);
  if (!failedDns.ok) {
    assert.equal(failedDns.error.includes('10.0.0.2'), false);
  }

  const publicDns = await validateWebhookUrl('https://hooks.example/hook', {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ],
  });
  assert.equal(publicDns.ok, true);
});

test('fetch with redirect: error refuses 302 redirects to internal URLs without hitting target', async () => {
  let internalHits = 0;
  const internalServer = http.createServer((_req, res) => {
    internalHits += 1;
    res.writeHead(200);
    res.end('internal');
  });

  await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', resolve));
  const internalAddr = internalServer.address() as net.AddressInfo;

  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${internalAddr.port}/secret` });
    res.end();
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  const redirectAddr = redirectServer.address() as net.AddressInfo;

  try {
    let caught: unknown;
    try {
      await fetch(`http://127.0.0.1:${redirectAddr.port}/hook`, {
        method: 'POST',
        redirect: 'error',
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught, 'Expected fetch with redirect: error to throw on 302');
    assert.equal(isRedirectFetchError(caught), true);
    assert.equal(formatWebhookFetchError(caught), 'Webhook redirects are not permitted.');
    assert.equal(internalHits, 0);
  } finally {
    await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    await new Promise<void>((resolve) => internalServer.close(() => resolve()));
  }
});

async function getFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

test('server endpoints reject [::1] and SSRF bypass targets with HTTP 400 and 0 loopback hits', async () => {
  let ipv6Hits = 0;
  const hookListener = net.createServer((socket) => {
    ipv6Hits += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => hookListener.listen(0, '::1', resolve));
  const hookPort = (hookListener.address() as net.AddressInfo).port;

  const appPort = await getFreePort('127.0.0.1');
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const tsxBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  const serverProc = spawn(tsxBin, ['server.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(appPort),
    },
    stdio: 'pipe',
  });

  try {
    await waitForHealth(baseUrl);

    const blockedDispatchUrls = [
      `https://[::1]:${hookPort}/probe-dispatch`,
      'https://[::ffff:127.0.0.1]/probe',
      'https://[fc00::1]/probe',
      'https://[fe80::1]/probe',
      'https://localhost./probe',
      'https://sub.localhost/probe',
      'https://100.64.0.1/probe',
    ];

    for (const endpointUrl of blockedDispatchUrls) {
      const res = await fetch(`${baseUrl}/api/dispatch-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpointUrl,
          isTest: true,
          agentName: 'VerifyProbe',
        }),
      });
      assert.equal(res.status, 400, `Expected HTTP 400 for dispatch-webhook ${endpointUrl}`);
    }

    const runTaskRes = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: `ssrf_task_${Date.now()}`,
        taskTitle: 'SSRF Probe',
        prompt: 'Verify blocked webhook fails fast',
        agent: {
          id: 'probe-agent',
          name: 'VerifyProbe',
          connectionType: 'webhook',
          endpointUrl: `https://[::1]:${hookPort}/probe-task`,
        },
      }),
    });
    assert.equal(runTaskRes.status, 400, 'Expected HTTP 400 for /api/run-task with [::1] webhook');

    const runPipelineRes = await fetch(`${baseUrl}/api/run-pipeline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Verify blocked pipeline webhook fails fast',
        steps: [
          {
            taskId: `ssrf_pipe_1_${Date.now()}`,
            taskTitle: 'Step 1',
            agent: {
              id: 'probe-1',
              name: 'LocalStep',
              connectionType: 'none',
            },
          },
          {
            taskId: `ssrf_pipe_2_${Date.now()}`,
            taskTitle: 'Step 2',
            agent: {
              id: 'probe-2',
              name: 'BlockedWebhook',
              connectionType: 'webhook',
              endpointUrl: `https://[::1]:${hookPort}/probe-pipeline`,
            },
          },
        ],
      }),
    });
    assert.equal(
      runPipelineRes.status,
      400,
      'Expected HTTP 400 for /api/run-pipeline with [::1] webhook step',
    );

    assert.equal(ipv6Hits, 0, 'Expected 0 hits on the [::1] listener');
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      serverProc.once('exit', () => resolve());
      setTimeout(resolve, 2000);
    });
    await new Promise<void>((resolve) => hookListener.close(() => resolve()));
  }
});
