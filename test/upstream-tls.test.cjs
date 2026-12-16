// 2026-12-16：钉住上游 HTTPS 的 opt-in 口径与真 TLS 转发：默认明文，配置后才用自签 CA。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const { webUpstreamOf, requestOptions, wsOptions, protocolOf, wsProtocolOf } = require('../lib/relay/upstream-tls.cjs');
const { createTunnelForwarder } = require('../lib/relay/tunnel-forwarder.cjs');

const CERT = `-----BEGIN CERTIFICATE-----
MIIDBDCCAeygAwIBAgIUZazXsapTQ599+jDSn6Mjcy8TRxUwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxNjE0MDgwMFoXDTM2MTIx
MzE0MDgwMFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA2rlEj+9gGL6ElasceNw3Uery84BwNjXvWFTstw9YNNBK
TClvrqcxncBfCzljXJlMJtSB7Cp5VVGRZIWbe1o/IbPrcXQaFTa4nVzAxznYF2QL
vZ24MV5ZdfGQsPpgigvoFsB65d6+fq1oZ9nJU1lhlLwyDZUDudtzAqLFhRuccJ81
z4ZIa+L1tPTof9A6Bx8CVG8YJ5TukAU0NrRhu9iEqbn/exkSn6Nalbd6owWE5r8j
cYWvTkgxH6bz7kHFL7O/5hmNQKYIWnB2SNshBBY6BwNFDaAg5UznYGZo7Fs+Cw8U
6i/620WE+7v40a2l61unJ68JEFXsuP9HU4j+AbvlYwIDAQABo04wTDAdBgNVHQ4E
FgQUkEBYcd2WMPfT63ePBmHA/FE8yC0wDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREE
EzARhwR/AAABgglsb2NhbGhvc3QwDQYJKoZIhvcNAQELBQADggEBAEkPAlAhUSFZ
LLngBvBUYGSy0owAtuToLMVuNOQRZK51Vt4Oi7PAn1D2tFlZ37f5jUJfRDUJaFRx
+JkYFIji2WnH0r2ZHokQeezrkWxNMcU6HgY1mgmwi9WM3p9WgLzUVqIP8LRd5bxA
T/X70XIsB3Aom1gYERSvBznF1maR9rob5+Q2gFYAdlEG5yhGG4u27Z2EjdW1QkZ7
6ZBB84DUmPnvDKbJhj4VgUnIBRPUpzPsUMa23wlBvROzGnitKOQnWpaob+QrR5dg
3wGKeSXPPY94PFumEppeMeVI6rVPqX/YL4bgJvHFEJ66x+PMNUGPDaDIIFAaOC1U
/ZI8pKSexjI=
-----END CERTIFICATE-----
`;

const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDauUSP72AYvoSV
qxx43DdR6vLzgHA2Ne9YVOy3D1g00EpMKW+upzGdwF8LOWNcmUwm1IHsKnlVUZFk
hZt7Wj8hs+txdBoVNridXMDHOdgXZAu9nbgxXll18ZCw+mCKC+gWwHrl3r5+rWhn
2clTWWGUvDINlQO523MCosWFG5xwnzXPhkhr4vW09Oh/0DoHHwJUbxgnlO6QBTQ2
tGG72ISpuf97GRKfo1qVt3qjBYTmvyNxha9OSDEfpvPuQcUvs7/mGY1ApghacHZI
2yEEFjoHA0UNoCDlTOdgZmjsWz4LDxTqL/rbRYT7u/jRraXrW6cnrwkQVey4/0dT
iP4Bu+VjAgMBAAECggEAJqfQoLmXG7hsGUGFBi0xT7Z82qEr88DDfLKBpXa+SZM4
Vk6KcO0WnUE26vZpA6AKL+Cl15XIHNaOIhxk1r+j4bJ5HXN9+prRtOoEHhGwia3C
T3A08fCxUeFwB38wmaUyDvdUoRSlSSEfjx8T8DmfP9ik5facknfg0ynuS7CODO8a
m1QYnSZtO9fu6fD235Vgm3XQ98nuDNsunozbljhvKHk+sk/+putOYCqFGRbxn61v
SR/VFJJHKS4T1na+SdIlArz3Wg0mYc7/7lvzEkTW/BsoaFgy0EwcdzjeqlDqg1IO
XOSwnpRTBvTrSJI/SbT/gNl0fhNGY7HeKx1o27dlIQKBgQD7D6Ch2mykoUe8liV+
Rm+dJSqg5NpURDCf/Z73I5S5lorLsDnnV49KSarJewtvZ/bfeMIhmBwNtKZknLUi
3MYKPny/pdq70pFq1b8DHHRPoGJM8JKS2Bo3wAdLYojbIog/b1XdO/Bj3PceHZeZ
KZif8bbsGMoO2LwOH439hjFboQKBgQDfBskmqB27tBdg5Q+wlwcdd1sW03IwJL+V
FHBD0IaZpSlGbzs52VBGXvix0+6TMw74u/JfbnbwQIb/KpedBJl1lS4AlVAO1UPe
wwukHcNUJo0Q1bn4tNLVZFWR1iwlykoJllLy4bIqrFiz0I2gXkA7rIyLcdf0ZiFu
mkSrYsrCgwKBgFh7DHieWzW2JWsgW3xiZIm0hI6JuSyDj8ODBdhBsPOrS6U3qWCP
6k8bIVa6x6/uqwHdNEXUruZhqVbCJ9BukFkh5qNAV5NkRZ2qURROnetGMf69tlqM
UMkfIzL9OhBI3k3E9jTvH+yB/pGdikUPdNvBu17/6Y5L8hLkKg2UkqahAoGAX/Ip
Yyn78J5fWF3yzAONGg4Y787zVubYTKhIS8RPw5WcFiMQFaj5sex1jPshrc3PaQ5i
DNAW9vCrouaN5wztf/o3miSiFl+FHTZHscjkGTWkhlOL+ATClu7dKSo8P92w0EMN
WFPkNBuE5YaZBx7E/2cR54OIZinxxAU1+Y08sUUCgYAEAe3kIHnPxb5tMJdXZ7tw
fW7pcie+CO12BYLaAnWW9BgpQ3qsGUZlgZt/Bx+uGQIOpm+WKb9AWdOe3S+88xr8
pZUMoWY1Ws97cO6XA2oecuyMbi5pe7DVQYnwOLx3gq7khx4ilLw0/WEsn0iGgiAa
kdB48nXFHguxe/RQ7Fieiw==
-----END PRIVATE KEY-----
`;

test('默认不启用 HTTPS：明文协议、没有 CA、也不改全局校验', () => {
  const upstream = webUpstreamOf({ DSH_WEB_UPSTREAM_SCHEME: '' });
  assert.equal(upstream.enabled, false);
  assert.equal(upstream.ca, undefined);
  assert.deepEqual(requestOptions(upstream, '127.0.0.1'), {});
  assert.deepEqual(wsOptions(upstream, '127.0.0.1'), {});
  assert.equal(protocolOf(upstream), 'http:');
  assert.equal(wsProtocolOf(upstream), 'ws:');
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
});

test('只认精确的 https；CA 文件读不到就明确报错', () => {
  assert.equal(webUpstreamOf({ DSH_WEB_UPSTREAM_SCHEME: 'HTTPS ' }).enabled, true);
  assert.equal(webUpstreamOf({ DSH_WEB_UPSTREAM_SCHEME: 'http' }).enabled, false);
  assert.throws(
    () => webUpstreamOf({ DSH_WEB_UPSTREAM_SCHEME: 'https', DSH_WEB_UPSTREAM_CA_FILE: '/不存在/ca.pem' }),
    /CA 文件/,
  );
});

test('启用后只给这一跳证书与可选 SNI，证书校验不关', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upstream-tls-'));
  const file = path.join(dir, 'ca.pem');
  fs.writeFileSync(file, 'CERT-TEXT', 'utf8');
  try {
    const upstream = webUpstreamOf({
      DSH_WEB_UPSTREAM_SCHEME: 'https',
      DSH_WEB_UPSTREAM_CA_FILE: file,
      DSH_WEB_UPSTREAM_SERVERNAME: 'dsh.example.com',
    });
    assert.equal(upstream.enabled, true);
    assert.equal(upstream.ca, 'CERT-TEXT');
    assert.deepEqual(requestOptions(upstream, '127.0.0.1'), {
      rejectUnauthorized: true, ca: 'CERT-TEXT', servername: 'dsh.example.com',
    });
    assert.equal(protocolOf(upstream), 'https:');
    assert.equal(wsProtocolOf(upstream), 'wss:');
    assert.ok(wsOptions(upstream, '127.0.0.1').agent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

test('隧道落点代理在 opt-in 后能用指定 CA 访问 HTTPS 上游', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upstream-tls-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  fs.writeFileSync(cert, CERT);
  fs.writeFileSync(key, KEY);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const saved = {
    scheme: process.env.DSH_WEB_UPSTREAM_SCHEME,
    caFile: process.env.DSH_WEB_UPSTREAM_CA_FILE,
    servername: process.env.DSH_WEB_UPSTREAM_SERVERNAME,
  };
  process.env.DSH_WEB_UPSTREAM_SCHEME = 'https';
  process.env.DSH_WEB_UPSTREAM_CA_FILE = cert;
  delete process.env.DSH_WEB_UPSTREAM_SERVERNAME;
  t.after(() => {
    for (const [name, value] of Object.entries({
      DSH_WEB_UPSTREAM_SCHEME: saved.scheme,
      DSH_WEB_UPSTREAM_CA_FILE: saved.caFile,
      DSH_WEB_UPSTREAM_SERVERNAME: saved.servername,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const upstream = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`https:${req.url}`);
  });
  const upstreamPort = await listen(upstream);
  const forwarder = createTunnelForwarder({ upstreamPort: () => upstreamPort, upstreamHost: () => '127.0.0.1' });
  const port = await forwarder.start();
  try {
    const response = await get(port, '/api/mobile/v1/health');
    assert.equal(response.status, 200);
    assert.equal(response.body, 'https:/api/mobile/v1/health');
  } finally {
    forwarder.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
