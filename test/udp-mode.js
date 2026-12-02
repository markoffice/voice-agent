// Plain SIP (UDP) mode end to end: fake Yemot over UDP with plain RTP, fake OpenAI, real agent process.
const path = require('path');
const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require(path.join(__dirname, '..', 'node_modules', 'ws'));
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const USER = '0331234567-2', PASS = 'pw-123', REALM = 'asterisk';
const SIP_PORT = 9500, AGENT_SIP = 9501, AI_PORT = 9502, HOOK_PORT = 9503, CALLER_RTP = 9504;
const R = { regOk: false, contact: '', got100: false, got180: false, n200: 0, answerSdp: '', aiFrames: 0, callerHeard: 0, byeOk: false, webhook: null, dtmf: false };
const hdr = (raw, n) => (raw.match(new RegExp('^' + n + ':\\s*(.*)$', 'mi')) || [])[1] || '';

// fake OpenAI
const ai = new WebSocket.Server({ port: AI_PORT });
ai.on('connection', ws => ws.on('message', d => {
  const e = JSON.parse(d);
  if (e.type === 'response.create') { for (let i = 0; i < 50; i++) ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(160, 0x42).toString('base64') })); ws.send(JSON.stringify({ type: 'response.done' })); }
  if (e.type === 'input_audio_buffer.append') R.aiFrames++;
}));
http.createServer((q, s) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { R.webhook = JSON.parse(b); s.end('ok'); }); }).listen(HOOK_PORT);

// fake caller RTP endpoint
const rtp = dgram.createSocket('udp4'); rtp.bind(CALLER_RTP);
let agentRtp = null;
rtp.on('message', (buf, rinfo) => { agentRtp = rinfo; if ((buf[1] & 0x7f) === 8 && buf[12] === 0x42) R.callerHeard++; });

// fake Yemot SIP over UDP
const sip = dgram.createSocket('udp4'); sip.bind(SIP_PORT);
let agentAddr = null, inviteText = '';
const send = (t, a = agentAddr) => sip.send(Buffer.from(t), a.port, a.address);
sip.on('message', (buf, rinfo) => {
  const raw = buf.toString(); if (!raw.trim()) return;
  agentAddr = rinfo;
  if (raw.startsWith('REGISTER')) {
    const via = hdr(raw, 'Via') + `;received=203.0.113.7;rport=${rinfo.port}`;
    const base = ['Via: ' + via.replace(';rport;', ';').replace(/;rport(?=;|$)/, ''), 'From: ' + hdr(raw, 'From'), 'To: ' + hdr(raw, 'To') + ';tag=s', 'Call-ID: ' + hdr(raw, 'Call-ID'), 'CSeq: ' + hdr(raw, 'CSeq')];
    const auth = hdr(raw, 'Authorization');
    if (!auth) return send(['SIP/2.0 401 Unauthorized', ...base, `WWW-Authenticate: Digest realm="${REALM}",nonce="abc",algorithm=MD5,qop="auth"`, 'Content-Length: 0', '', ''].join('\r\n'));
    const p = {}; auth.replace(/(\w+)=("([^"]*)"|([^,\s]+))/g, (_, k, __, q, u) => p[k] = q ?? u);
    const ok = p.username === USER && md5(`${md5(`${USER}:${REALM}:${PASS}`)}:${p.nonce}:${p.nc}:${p.cnonce}:auth:${md5(`REGISTER:${p.uri}`)}`) === p.response;
    if (!ok) return send(['SIP/2.0 403 Forbidden', ...base, 'Content-Length: 0', '', ''].join('\r\n'));
    R.contact = hdr(raw, 'Contact');
    send(['SIP/2.0 200 OK', ...base, `Contact: ${hdr(raw, 'Contact')}`, 'Content-Length: 0', '', ''].join('\r\n'));
    if (!R.regOk && R.contact.includes('203.0.113.7')) { R.regOk = true; setTimeout(placeCall, 200); }
    return;
  }
  if (raw.startsWith('SIP/2.0 100')) R.got100 = true;
  if (raw.startsWith('SIP/2.0 180')) R.got180 = true;
  if (raw.startsWith('SIP/2.0 200') && hdr(raw, 'CSeq').includes('INVITE')) {
    R.n200++; R.answerSdp = raw.split('\r\n\r\n')[1];
    if (R.n200 === 2) { // ACK only after a retransmission, to prove the 200 is retransmitted
      send([`ACK sip:${USER}@127.0.0.1 SIP/2.0`, 'Via: SIP/2.0/UDP 127.0.0.1:9500;branch=z9hG4bKack', `From: ${hdr(raw, 'From')}`, `To: ${hdr(raw, 'To')}`, 'Call-ID: udp-call', 'CSeq: 1 ACK', 'Content-Length: 0', '', ''].join('\r\n'));
      startCallerAudio();
    }
  }
  if (raw.startsWith('BYE')) { R.byeFromAgent = true; send(['SIP/2.0 200 OK', 'Via: ' + hdr(raw, 'Via'), 'From: ' + hdr(raw, 'From'), 'To: ' + hdr(raw, 'To'), 'Call-ID: ' + hdr(raw, 'Call-ID'), 'CSeq: ' + hdr(raw, 'CSeq'), 'Content-Length: 0', '', ''].join('\r\n')); }
  if (raw.startsWith('SIP/2.0 200') && hdr(raw, 'CSeq').includes('BYE')) R.byeOk = true;
});

function placeCall() {
  const sdp = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', `m=audio ${CALLER_RTP} RTP/AVP 8 0 101`, 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', 'a=sendrecv', ''].join('\r\n');
  inviteText = [`INVITE sip:${USER}@203.0.113.7:${agentAddr.port} SIP/2.0`, 'Via: SIP/2.0/UDP 127.0.0.1:9500;branch=z9hG4bKinv1', 'From: "0521234567" <sip:0521234567@sip.yemot.co.il>;tag=y1', `To: <sip:${USER}@sip.yemot.co.il>`,
    'Call-ID: udp-call', 'CSeq: 1 INVITE', 'Contact: <sip:asterisk@127.0.0.1:9500>', 'X-Yemot-Path: 8', 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp].join('\r\n');
  send(inviteText); setTimeout(() => send(inviteText), 300); // INVITE retransmission must not create a 2nd call
}
function startCallerAudio() {
  let seq = 1, ts = 0;
  const t = setInterval(() => {
    if (!agentRtp && !R.answerSdp) return;
    const port = Number((R.answerSdp.match(/^m=audio (\d+)/m) || [])[1]);
    const h = Buffer.alloc(12); h[0] = 0x80; h[1] = 8; h.writeUInt16BE(seq++, 2); h.writeUInt32BE(ts += 160, 4); h.writeUInt32BE(99, 8);
    rtp.send(Buffer.concat([h, Buffer.alloc(160, 0x11)]), port, '127.0.0.1');
  }, 20);
  setTimeout(() => { clearInterval(t); send(inviteText.replace(/^INVITE/, 'BYE').replace('CSeq: 1 INVITE', 'CSeq: 2 BYE').replace('branch=z9hG4bKinv1', 'branch=z9hG4bKbye').replace(/Content-Type[\s\S]*$/, 'Content-Length: 0\r\n\r\n').replace(`To: <sip:${USER}@sip.yemot.co.il>`, `To: <sip:${USER}@sip.yemot.co.il>;tag=${(R.answerTo || '')}`)); }, 3000);
}

const agent = spawn('node', [path.join(__dirname, '..', 'src', 'index.js')], { env: { ...process.env, HTTPS_PROXY: '', https_proxy: '', SIP_USERNAME: USER, SIP_PASSWORD: PASS, SIP_SERVER: '127.0.0.1', SIP_SERVER_PORT: String(SIP_PORT), SIP_LOCAL_PORT: String(AGENT_SIP), OPENAI_URL: `ws://127.0.0.1:${AI_PORT}`, OPENAI_API_KEY: 't', N8N_WEBHOOK: `http://127.0.0.1:${HOOK_PORT}/h`, PORT: '9505', RTP_PORT_MIN: '9600', RTP_PORT_MAX: '9699' } });
let out = ''; agent.stdout.on('data', d => out += d); agent.stderr.on('data', d => out += d);

setTimeout(async () => {
  const sdpOk = /c=IN IP4 203\.0\.113\.7/.test(R.answerSdp) && /RTP\/AVP 8 101/.test(R.answerSdp);
  const checks = [
    ['Registers with username + password (digest), learns public address', R.regOk],
    ['Answers: 100 Trying, 180 Ringing, 200 OK', R.got100 && R.got180 && R.n200 >= 1],
    ['200 OK is retransmitted until ACK (UDP)', R.n200 >= 2],
    ['Answer SDP: plain RTP, picks PCMA as offered first, public IP', sdpOk],
    ['Caller audio reaches the AI', R.aiFrames > 50],
    ['AI audio reaches the caller', R.callerHeard >= 45],
    ['Caller hangs up → webhook with endReason remote_bye', R.webhook && R.webhook.endReason === 'remote_bye' && R.webhook.path === '8'],
    ['INVITE retransmission did not open a second call', (out.match(/\[call\] incoming/g) || []).length === 1],
  ];
  let pass = 0;
  for (const [n, ok] of checks) { console.log(`${ok ? 'PASS' : 'FAIL'}  [udp] ${n}`); if (ok) pass++; }
  console.log(`${pass}/${checks.length} udp checks passed  (AI got ${R.aiFrames} frames, caller heard ${R.callerHeard})`);
  if (pass < checks.length) console.log(out.split('\n').slice(-25).join('\n'));
  agent.kill('SIGTERM'); setTimeout(() => process.exit(pass === checks.length ? 0 : 1), 500);
}, 7000);
