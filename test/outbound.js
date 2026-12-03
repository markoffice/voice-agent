// Reminder calls (outgoing): fake Zadarma over UDP, fake callee RTP, fake OpenAI, fake N8N, real agent process.
const path = require('path');
const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require(path.join(__dirname, '..', 'node_modules', 'ws'));
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const USER = '560739', PASS = 'pw-9', REALM = 'zadarma';
const SIP = 9700, AGENT_SIP = 9701, AI = 9702, HOOK = 9703, CALLEE_RTP = 9704, HTTP_PORT = 9705, SECRET = 'own';
const hdr = (raw, n) => (raw.match(new RegExp('^' + n + ':\\s*(.*)$', 'mi')) || [])[1] || '';
const checks = [];
const check = (name, ok, note = '') => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  — ' + note : ''}`); };

// fake OpenAI: speaks on every response.create; a scenario can script tool calls
const AIS = { frames: 0, sessions: [], onConnect: null };
new WebSocket.Server({ port: AI }).on('connection', ws => {
  const s = { ws, instructions: '', greeting: '' }; AIS.sessions.push(s);
  ws.on('message', d => {
    const e = JSON.parse(d);
    if (e.type === 'session.update' && e.session.instructions) s.instructions = e.session.instructions;
    if (e.type === 'response.create') { if (!s.greeting) s.greeting = (e.response && e.response.instructions) || ''; for (let i = 0; i < 25; i++) ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(160, 0x42).toString('base64') })); setTimeout(() => ws.send(JSON.stringify({ type: 'response.done' })), 20); }
    if (e.type === 'input_audio_buffer.append') AIS.frames++;
  });
  if (AIS.onConnect) AIS.onConnect(s);
});

// fake N8N assistant webhook
const HOOKS = [];
http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { const j = JSON.parse(b || '{}'); HOOKS.push({ body: j, secret: q.headers['x-agent-secret'] }); r.setHeader('Content-Type', 'application/json');
  r.end(JSON.stringify(j.event === 'call_start' ? { context: 'אין' } : { ok: true })); }); }).listen(HOOK);

// fake callee media
const rtp = dgram.createSocket('udp4'); rtp.bind(CALLEE_RTP);
let heard = 0; rtp.on('message', buf => { if (buf[12] === 0x42) heard++; });
let rtpTimer = null;
function startCalleeAudio(port) { let seq = 1, ts = 0; rtpTimer = setInterval(() => { const h = Buffer.alloc(12); h[0] = 0x80; h[1] = 8; h.writeUInt16BE(seq++, 2); h.writeUInt32BE(ts += 160, 4); h.writeUInt32BE(5, 8); rtp.send(Buffer.concat([h, Buffer.alloc(160, 0x11)]), port, '127.0.0.1'); }, 20); }

// fake Zadarma
const S = { mode: 'answer', msgs: [], registered: false, agent: null, invites: 0 };
const sip = dgram.createSocket('udp4'); sip.bind(SIP);
const send = (t, a = S.agent) => sip.send(Buffer.from(t), a.port, a.address);
const resp = (raw, code, reason, extra = [], body = '', toTag = '') => [`SIP/2.0 ${code} ${reason}`, 'Via: ' + hdr(raw, 'Via'), 'From: ' + hdr(raw, 'From'), 'To: ' + hdr(raw, 'To') + (toTag && !/tag=/.test(hdr(raw, 'To')) ? ';tag=' + toTag : ''), 'Call-ID: ' + hdr(raw, 'Call-ID'), 'CSeq: ' + hdr(raw, 'CSeq'), ...extra, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
const digestOk = (raw, method, h) => { const a = hdr(raw, h); if (!a) return false; const p = {}; a.replace(/(\w+)=("([^"]*)"|([^,\s]+))/g, (_, k, __, q, u) => p[k] = q ?? u); const ha1 = md5(`${USER}:${REALM}:${PASS}`); return p.qop ? md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:auth:${md5(`${method}:${p.uri}`)}`) === p.response : md5(`${ha1}:${p.nonce}:${md5(`${method}:${p.uri}`)}`) === p.response; };
sip.on('message', (buf, rinfo) => {
  const raw = buf.toString(); if (!raw.trim()) return;
  S.agent = rinfo; S.msgs.push(raw);
  if (raw.startsWith('REGISTER')) {
    if (!digestOk(raw, 'REGISTER', 'Authorization')) return send(resp(raw, 401, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}",nonce="r1",algorithm=MD5,qop="auth"`]));
    S.registered = true; return send(resp(raw, 200, 'OK', [`Contact: ${hdr(raw, 'Contact')}`, 'Expires: 300']));
  }
  if (raw.startsWith('INVITE')) {
    S.invites++;
    if (!digestOk(raw, 'INVITE', 'Proxy-Authorization')) return send(resp(raw, 407, 'Proxy Authentication Required', [`Proxy-Authenticate: Digest realm="${REALM}",nonce="i1",algorithm=MD5`], '', 'z1'));
    S.invite = raw; S.ruri = raw.split(' ')[1];
    send(resp(raw, 100, 'Trying'));
    if (S.mode === 'busy') return setTimeout(() => send(resp(raw, 486, 'Busy Here', [], '', 'z2')), 100);
    send(resp(raw, 180, 'Ringing', [], '', 'z3'));
    if (S.mode === 'answer') setTimeout(() => {
      const sdp = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', `m=audio ${CALLEE_RTP} RTP/AVP 8 101`, 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:101 telephone-event/8000', 'a=sendrecv', ''].join('\r\n');
      S.ok200 = resp(raw, 200, 'OK', ['Record-Route: <sip:127.0.0.1:9700;lr>', 'Contact: <sip:callee@127.0.0.1:9700>', 'Content-Type: application/sdp'], sdp, 'z3');
      send(S.ok200);
    }, 400);
    return;
  }
  if (raw.startsWith('CANCEL')) { send(resp(raw, 200, 'OK', [], '', 'z3')); return send(resp(S.invite, 487, 'Request Terminated', [], '', 'z3')); }
  if (raw.startsWith('ACK') && S.ok200 && !S.acked200) { S.acked200 = raw; const port = Number((S.msgs.find(m => m.startsWith('INVITE') && /Proxy-Authorization/.test(m)).split('\r\n\r\n')[1].match(/^m=audio (\d+)/m) || [])[1]); startCalleeAudio(port); }
  if (raw.startsWith('BYE')) { S.bye = raw; send(resp(raw, 200, 'OK')); }
});

function post(body, secret = SECRET) {
  return new Promise(res => { const d = JSON.stringify(body); const r = http.request({ host: '127.0.0.1', port: HTTP_PORT, path: '/call', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Secret': secret, 'Content-Length': Buffer.byteLength(d) } }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ status: x.statusCode, body: JSON.parse(b) })); }); r.end(d); });
}
const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(50); } return null; };

const agent = spawn('node', [path.join(__dirname, '..', 'src', 'index.js')], { env: { ...process.env, HTTPS_PROXY: '', https_proxy: '', SIP_USERNAME: USER, SIP_PASSWORD: PASS, SIP_SERVER: '127.0.0.1', SIP_SERVER_PORT: String(SIP), SIP_LOCAL_PORT: String(AGENT_SIP),
  SIP_DOMAIN: 'sip.zadarma.com', OPENAI_URL: `ws://127.0.0.1:${AI}`, OPENAI_API_KEY: 't', PORT: String(HTTP_PORT), RTP_PORT_MIN: '9800', RTP_PORT_MAX: '9899',
  OWNER_NUMBERS: '0556738802', OWNER_WEBHOOK: `http://127.0.0.1:${HOOK}/a`, OWNER_SECRET: SECRET, OWNER_NAME: 'צבי', RING_SECONDS: '2', SILENCE_SECONDS: '0' } });
let out = ''; agent.stdout.on('data', d => out += d); agent.stderr.on('data', d => out += d);

(async () => {
  try {
    await waitFor(() => S.registered && /registered/.test(out));
    check('POST /call without the secret is refused', (await post({ itemId: 1 }, 'bad')).status === 401);

    // 1. answered → greeting with the reminder, audio both ways, agent marks it done
    AIS.onConnect = s => setTimeout(() => s.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'complete_item', call_id: 't1', arguments: '{"id":42}' })), 1500);
    const r1 = await post({ itemId: 42, title: 'להתקשר לרואה החשבון', when: 'היום 10:00', attempt: 1 });
    check('POST /call accepted', r1.status === 200 && r1.body.ok, JSON.stringify(r1.body));
    await waitFor(() => S.acked200, 6000);
    const inv = S.msgs.filter(m => m.startsWith('INVITE'));
    check('INVITE to the owner in international format, re-sent with digest auth', inv.length === 2 && S.ruri === 'sip:+972556738802@sip.zadarma.com' && /Proxy-Authorization/.test(inv[1]), S.ruri);
    check('ACK for the 407, then ACK for the 200 along the Record-Route', S.msgs.filter(m => m.startsWith('ACK')).length >= 2 && /^Route: <sip:127\.0\.0\.1:9700;lr>/m.test(S.acked200) && S.acked200.startsWith('ACK sip:callee@127.0.0.1:9700'));
    await sleep(2500);
    const sess = AIS.sessions[0] || {};
    check('Agent opens with the reminder and knows the item', /להתקשר לרואה החשבון/.test(sess.greeting) && /מספר הפריט: 42/.test(sess.instructions) && /העוזר האישי של צבי/.test(sess.instructions));
    check('Audio both ways (callee hears the agent, AI hears the callee)', heard >= 20 && AIS.frames >= 20, `callee heard ${heard}, AI got ${AIS.frames}`);
    const done = HOOKS.find(h => h.body.tool === 'complete_item');
    check('“Done” → complete_item sent to N8N for item 42', done && done.body.args.id === 42 && done.secret === SECRET);
    // callee hangs up
    const bye = [`BYE sip:${USER}@127.0.0.1:${AGENT_SIP} SIP/2.0`, 'Via: SIP/2.0/UDP 127.0.0.1:9700;branch=z9hG4bKbye1', `From: ${hdr(S.ok200, 'To')}`, `To: ${hdr(S.ok200, 'From')}`, `Call-ID: ${hdr(S.ok200, 'Call-ID')}`, 'CSeq: 5 BYE', 'Content-Length: 0', '', ''].join('\r\n');
    send(bye); clearInterval(rtpTimer);
    const end1 = await waitFor(() => HOOKS.find(h => h.body.event === 'call_end' && h.body.itemId === 42));
    check('Call log: outgoing, item 42, result “בוצע”, no retry scheduled', end1 && end1.body.direction === 'out' && end1.body.result === 'בוצע' && !HOOKS.some(h => h.body.tool === 'item_patch' && h.body.id === 42), end1 && end1.body.result);

    // 2. busy → retry scheduled
    S.mode = 'busy'; S.ok200 = null; S.acked200 = null; S.invites = 0;
    const r2 = await post({ itemId: 43, title: 'לחדש ביטוח', attempt: 1, retryMinutes: 10 });
    const p2 = await waitFor(() => HOOKS.find(h => h.body.tool === 'item_patch' && h.body.id === 43));
    const ackBusy = S.msgs.some(m => m.startsWith('ACK') && /CSeq: 2 ACK/.test(m));
    check('Busy → ACK, retry in 10 minutes (attempt 1)', r2.body.ok && ackBusy && p2 && p2.body.patch.call_status === 'retry' && p2.body.patch.attempts === 1 && Math.abs(new Date(p2.body.patch.next_try_at) - Date.now() - 600000) < 20000, p2 && JSON.stringify(p2.body.patch));

    // 3. no answer on the last attempt → CANCEL after RING_SECONDS, marked no_answer
    S.mode = 'ring';
    const r3 = await post({ itemId: 44, title: 'משהו', attempt: 3 });
    const p3 = await waitFor(() => HOOKS.find(h => h.body.tool === 'item_patch' && h.body.id === 44), 9000);
    check('No answer → CANCEL, 487 ACKed, last attempt marked no_answer', r3.body.ok && S.msgs.some(m => m.startsWith('CANCEL')) && p3 && p3.body.patch.call_status === 'no_answer' && p3.body.patch.attempts === 3, p3 && JSON.stringify(p3.body.patch));
    const end3 = HOOKS.find(h => h.body.event === 'call_end' && h.body.itemId === 44);
    check('Unanswered calls are logged too', !!end3 && end3.body.result === 'לא ענה', end3 && end3.body.result);
  } catch (e) { console.log('ERROR', e); checks.push(false); }
  const ok = checks.filter(Boolean).length;
  console.log(`\n${ok}/${checks.length} outbound checks passed`);
  if (ok !== checks.length) console.log(out.split('\n').slice(-30).join('\n'));
  agent.kill(); process.exit(ok === checks.length ? 0 : 1);
})();
