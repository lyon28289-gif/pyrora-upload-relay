// Pyrora 上传中转 — 把客户端的 multipart 文件转发到 apimart 官方上传接口。
// 免费部署选项：
//   1) 本机 + Tailscale Funnel（tailscale funnel 19001）
//   2) Render Free Web Service（PORT 环境变量，绑定 0.0.0.0）
//   3) 自己的 VPS（Node + HTTPS/Caddy 或 Tailscale）
//
// 环境变量（Render/VPS 推荐）：
//   APIMART_KEY         apimart API Key（服务端持有，不下发客户端）
//   RELAY_TOKEN         客户端必须带 X-Relay-Token
//   PORT                Render 会自动注入；本地默认 19001
//   HOST                默认 127.0.0.1；Render 自动 0.0.0.0
//   APIMART_BASES       逗号分隔，默认 api.apib.ai 等国内备用域
//
// 本地配置文件 config.json（Tailscale/本机用）：
//   {"port":19001,"token":"...","apimartKeyFile":"D:\\\\...\\\\models.json","bases":[...]}
// apimartKeyFile 指向本机 models.json（读取 keys.apimart），避免把 Key 复制一份。
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const LOG = path.join(DIR, 'upload-relay.log');
const DEFAULT_BASES = ['https://api.apib.ai', 'https://api.aiuxu.com', 'https://api.aishuch.com', 'https://upload.apimart.ai'];
const MAX_BODY = 120 * 1024 * 1024;

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch (e) {}
}
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')); } catch (e) { return {}; }
}
const CFG = loadConfig();
const PORT = Number(process.env.PORT || CFG.port || 19001);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : (CFG.host || '127.0.0.1'));
const TOKEN = String(process.env.RELAY_TOKEN || CFG.token || '');
const BASES = (process.env.APIMART_BASES || (CFG.bases || DEFAULT_BASES).join(',')).split(',').map(s => s.trim()).filter(Boolean);

function loadKey() {
  if (process.env.APIMART_KEY) return String(process.env.APIMART_KEY).trim();
  const f = process.env.APIMART_KEY_FILE || CFG.apimartKeyFile || '';
  if (!f) return '';
  try {
    const raw = fs.readFileSync(f, 'utf8').trim();
    try {
      const o = JSON.parse(raw);
      const keys = (o && o.keys) || o || {};
      const v = keys.apimart || o.apimart;
      if (typeof v === 'string') return v.trim();
    } catch (e) {
      if (raw.length > 10) return raw;
    }
  } catch (e) {
    log('key file read failed: ' + e.message);
  }
  return '';
}
const KEY = loadKey();

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function forward(body, contentType, reqPath, cb) {
  let i = 0;
  const tryNext = (last) => {
    if (i >= BASES.length) { cb(last || { status: 502, text: '{"ok":false,"error":"all apimart bases failed"}' }); return; }
    const base = BASES[i++];
    let u;
    try { u = new URL(base); } catch (e) { tryNext(last); return; }
    const target = base.replace(/\/+$/, '') + reqPath;
    log('forward ' + target + ' bytes=' + body.length);
    const r = https.request({
      hostname: u.hostname, port: u.port || 443, path: reqPath, method: 'POST', timeout: 180000,
      headers: {
        'Authorization': 'Bearer ' + KEY,
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': body.length
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        log('apimart ' + u.hostname + ' status=' + res.statusCode);
        if (res.statusCode === 200) { cb({ status: 200, text: d }); return; }
        if ([401, 402, 413, 429].indexOf(res.statusCode) >= 0) {
          cb({ status: res.statusCode, text: d }); return;
        }
        tryNext({ status: res.statusCode, text: d });
      });
    });
    r.on('error', e => { log('apimart error ' + u.hostname + ': ' + e.message); tryNext({ status: 502, text: JSON.stringify({ ok: false, error: e.message }) }); });
    r.on('timeout', () => { r.destroy(); tryNext({ status: 504, text: '{"ok":false,"error":"apimart upload timeout"}' }); });
    r.write(body); r.end();
  };
  tryNext(null);
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Relay-Token', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' });
    res.end(); return;
  }
  const u = new URL(req.url, 'http://relay');
  if (req.method === 'GET' && u.pathname === '/health') {
    json(res, 200, { ok: true, relay: true, key: !!KEY, bases: BASES.length });
    return;
  }
  if (!/^\/v1\/uploads\/(images|videos|audio)$/.test(u.pathname)) {
    json(res, 404, { ok: false, error: 'not found' }); return;
  }
  if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method not allowed' }); return; }
  if (TOKEN && String(req.headers['x-relay-token'] || '') !== TOKEN) {
    json(res, 401, { ok: false, error: 'unauthorized' }); return;
  }
  if (!KEY) { json(res, 500, { ok: false, error: 'apimart key not configured on relay' }); return; }

  const chunks = [];
  let size = 0, tooBig = false;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) { tooBig = true; req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (tooBig) { json(res, 413, { ok: false, error: 'file too large (relay limit 120MB)' }); return; }
    const body = Buffer.concat(chunks);
    forward(body, req.headers['content-type'], u.pathname + u.search, result => {
      res.writeHead(result.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(result.text),
        'Access-Control-Allow-Origin': '*'
      });
      res.end(result.text);
    });
  });
  req.on('error', e => { try { json(res, 400, { ok: false, error: e.message }); } catch (e2) {} });
});

server.listen(PORT, HOST, () => {
  log('relay listening on ' + HOST + ':' + PORT + ' token=' + (TOKEN ? 'yes' : 'NO') + ' key=' + (KEY ? 'yes' : 'NO') + ' bases=' + BASES.join(','));
});
