// Scenario tests: fake Yemot (SIP over WS + WebRTC caller) and fake OpenAI, one agent process per scenario.
const NM = require('path').join(__dirname, '..', 'node_modules') + '/';
const WebSocket = require(NM + 'ws');
const { RTCPeerConnection, MediaStreamTrack, RtpPacket, RtpHeader, usePCMU, useOPUS, usePCMA } = require(NM + 'werift');
const { spawn } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const USER = '0331234562', REALM = 'sip.yemot.co.il.wss', HA1 = md5(`${USER}:${REALM}:pw`);
let port = 9300;

function hdr(raw, n) { return (raw.match(new RegExp('^' + n + ':\\s*(.*)$', 'mi')) || [])[1] || ''; }
function checkDigest(raw, method) {
  const auth = hdr(raw, 'Authorization') || hdr(raw, 'Proxy-Authorization'); if (!auth) return null;
  const p = {}; auth.replace(/(\w+)=("([^"]*)"|([^,\s]+))/g, (_, k, __, q, u) => p[k] = q ?? u);
  return md5(`${HA1}:${p.nonce}:${p.nc}:${p.cnonce}:auth:${md5(`${method}:${p.uri}`)}`) === p.response;
}
function resp(raw, code, reason, extra = [], body = '') {
  return [`SIP/2.0 ${code} ${reason}`, 'Via: ' + hdr(raw, 'Via'), 'From: ' + hdr(raw, 'From'), 'To: ' + hdr(raw, 'To') + (hdr(raw, 'To').includes('tag=') ? '' : ';tag=srv' + code), 'Call-ID: ' + hdr(raw, 'Call-ID'), 'CSeq: ' + hdr(raw, 'CSeq'), ...extra, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
}

async function makeCaller(codecs) {
  const pc = new RTCPeerConnection({ codecs: { audio: codecs, video: [] }, iceServers: [], iceUseDefaultStunServer: false });
  const track = new MediaStreamTrack({ kind: 'audio' });
  const tr = pc.addTransceiver(track, { direction: 'sendrecv' });
  const c = { pc, track, got: 0, gotTimes: [] };
  tr.onTrack.subscribe(t => t.onReceiveRtp.subscribe(r => { if (r.payload[0] === 0x42 || r.payload[0] === 0x43) { c.got++; c.gotTimes.push(Date.now()); } }));
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise(r => { if (pc.iceGatheringState === 'complete') r(); else pc.iceGatheringStateChange.subscribe(s => s === 'complete' && r()); });
  let seq = 1, ts = 0;
  c.startAudio = () => { c.timer = setInterval(() => { try { track.writeRtp(new RtpPacket(new RtpHeader({ payloadType: c.pt ?? 0, sequenceNumber: seq++, timestamp: ts += 160, ssrc: 7 }), Buffer.alloc(160, 0x11))); } catch (e) {} }, 20); };
  c.stop = () => { clearInterval(c.timer); pc.close(); };
  return c;
}

function invite(callId, sdp, tag = 'c1') {
  return [`INVITE sip:${USER}@x.invalid;transport=ws SIP/2.0`, `Via: SIP/2.0/WSS yemot;branch=z9hG4bK${callId}`, 'Record-Route: <sip:10.0.0.1;transport=ws;lr>',
    `From: "0521234567" <sip:0521234567@sip.yemot.co.il>;tag=${tag}`, `To: <sip:${USER}@sip.yemot.co.il>`, `Call-ID: ${callId}`, 'CSeq: 10 INVITE',
    'Contact: <sip:asterisk@10.0.0.1:5060;transport=ws>', 'X-Yemot-Path: 3', 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp].join('\r\n');
}
function inDialog(method, callId, agentTo, cseq, tag = 'c1', body = '', extra = []) {
  return [`${method} sip:${USER}@x.invalid;transport=ws SIP/2.0`, `Via: SIP/2.0/WSS yemot;branch=z9hG4bK${method}${cseq}`, `From: "0521234567" <sip:0521234567@sip.yemot.co.il>;tag=${tag}`, `To: ${agentTo}`, `Call-ID: ${callId}`, `CSeq: ${cseq} ${method}`, ...extra, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
}


// fake business system (N8N): records requests, answers with route(path, body)
function fakeBiz(port, route) {
  const reqs = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', async () => {
    const body = b ? JSON.parse(b) : null; reqs.push({ method: req.method, path: req.url, body, secret: req.headers['x-agent-secret'] });
    const out = await route(req.url, body, req.method); if (out === undefined) return; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(out)); }); }).listen(port);
  return { reqs, close: () => srv.close() };
}
const TOOL_ORDER = JSON.stringify([{ name: 'check_order', description: 'בדיקת סטטוס הזמנה', params: { order_id: 'מספר הזמנה' }, required: ['order_id'] },
  { name: 'cancel_order', description: 'ביטול הזמנה', params: { order_id: 'מספר הזמנה' }, confirm: true, url: 'http://127.0.0.1:9962/cancel' }]);

async function runScenario(name, envExtra, script) {
  const P = port; port += 10;
  const S = { log: [], sip: null, ai: [], webhook: null, regCount: 0, msgs: [] };
  // fake OpenAI
  const aiSrv = new WebSocket.Server({ port: P + 1 });
  aiSrv.on('connection', ws => {
    const a = { ws, frames: 0, events: [] }; S.ai.push(a);
    ws.on('message', d => { const e = JSON.parse(d); a.events.push(e.type); if (e.type === 'input_audio_buffer.append') { a.frames++; a.firstFrameAt ||= Date.now(); } if (S.onAi) S.onAi(a, e);
      if (e.type === 'response.create' && !S.ownDone) setTimeout(() => { try { ws.send(JSON.stringify({ type: 'response.done' })); } catch (_) {} }, 20); }); // like the real API
  });
  aiSrv.say = (a, frames, byte = 0x42) => { for (let i = 0; i < frames; i++) a.ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(160, byte).toString('base64') })); };
  // fake webhook
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { S.webhook = JSON.parse(b); res.end('ok'); }); }).listen(P + 3);
  // fake Yemot
  const sipSrv = new WebSocket.Server({ port: P + 2, handleProtocols: () => 'sip' });
  sipSrv.on('connection', ws => {
    S.sip = ws;
    ws.on('message', d => {
      const raw = String(d); S.msgs.push(raw);
      if (raw.startsWith('REGISTER')) {
        if (!hdr(raw, 'Authorization')) return ws.send(resp(raw, 401, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}",nonce="n${Date.now()}",algorithm=MD5,qop="auth"`]));
        if (!checkDigest(raw, 'REGISTER')) return ws.send(resp(raw, 403, 'Forbidden'));
        S.regCount++; ws.send(resp(raw, 200, 'OK', [`Contact: ${hdr(raw, 'Contact')}`, 'Expires: 300']));
        if (S.onRegistered) S.onRegistered();
        return;
      }
      if (S.onSip) S.onSip(raw, ws);
    });
  });
  const agent = spawn('node', [require('path').join(__dirname, '..', 'src', 'index.js')], { env: { ...process.env, HTTPS_PROXY: '', https_proxy: '', SIP_USER: USER, SIP_HA1: HA1, YEMOT_WSS: `ws://127.0.0.1:${P + 2}`, OPENAI_URL: `ws://127.0.0.1:${P + 1}`, OPENAI_API_KEY: 't', N8N_WEBHOOK: `http://127.0.0.1:${P + 3}/h`, PORT: String(P + 4), ...envExtra } });
  let out = ''; agent.stdout.on('data', d => out += d); agent.stderr.on('data', d => out += d);
  const ctx = {
    S, aiSrv, sleep,
    registered: () => new Promise(r => { if (S.regCount) r(); else S.onRegistered = () => { S.onRegistered = null; r(); }; }),
    waitSip: (pred, ms = 8000) => new Promise((res, rej) => { const start = S.msgs.length; const check = () => { const m = S.msgs.slice(start).find(pred) || S.msgs.find(pred); if (m) return res(m); }; const iv = setInterval(() => { const m = S.msgs.find(x => pred(x) && !x._seen); if (m) { clearInterval(iv); clearTimeout(t); res(m); } }, 20); const t = setTimeout(() => { clearInterval(iv); rej(new Error('timeout waiting SIP')); }, ms); }),
    waitAi: (n = 1, ms = 8000) => new Promise((res, rej) => { const iv = setInterval(() => { if (S.ai.length >= n) { clearInterval(iv); clearTimeout(t); res(S.ai[n - 1]); } }, 20); const t = setTimeout(() => { clearInterval(iv); rej(new Error('timeout waiting AI')); }, ms); }),
    waitHook: (ms = 8000) => new Promise((res, rej) => { const iv = setInterval(() => { if (S.webhook) { clearInterval(iv); clearTimeout(t); res(S.webhook); } }, 20); const t = setTimeout(() => { clearInterval(iv); rej(new Error('timeout waiting webhook')); }, ms); }),
    makeCaller, invite, inDialog, resp, hdr, checkDigest,
    async call(callId, codecs = [useOPUS(), usePCMU()]) {
      const c = await makeCaller(codecs);
      S.sip.send(invite(callId, c.pc.localDescription.sdp));
      const ok = await ctx.waitSip(m => m.startsWith('SIP/2.0 200') && hdr(m, 'Call-ID') === callId && hdr(m, 'CSeq').includes('INVITE'));
      c.agentTo = hdr(ok, 'To'); c.callId = callId; c.ok = ok;
      await c.pc.setRemoteDescription({ type: 'answer', sdp: ok.split('\r\n\r\n')[1] });
      S.sip.send(inDialog('ACK', callId, c.agentTo, 10));
      c.pt = Number((ok.split('\r\n\r\n')[1].match(/^m=audio \d+ \S+ (\d+)/m) || [])[1]);
      c.startAudio();
      return c;
    },
  };
  let result;
  try { result = await script(ctx); } catch (e) { result = { pass: false, error: e.message }; }
  agent.kill('SIGTERM'); await sleep(300);
  aiSrv.close(); sipSrv.close(); hook.close();
  if (!result.pass) result.agentLog = out.split('\n').slice(-12).join('\n');
  console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${name}${result.note ? '  — ' + result.note : ''}${result.error ? '  — ' + result.error : ''}`);
  if (!result.pass) console.log(result.agentLog);
  return result.pass;
}

const scenarios = [
  ['Caller hangs up mid-call (BYE from Yemot)', {}, async x => {
    await x.registered(); const c = await x.call('a1'); const a = await x.waitAi();
    await x.sleep(1200); x.S.sip.send(x.inDialog('BYE', 'a1', c.agentTo, 11));
    const ok = await x.waitSip(m => m.startsWith('SIP/2.0 200') && x.hdr(m, 'CSeq').includes('BYE'));
    const h = await x.waitHook(); c.stop();
    return { pass: !!ok && h.endReason === 'remote_bye' && a.frames > 10, note: `AI received ${a.frames} audio frames; webhook endReason=${h.endReason}` };
  }],
  ['Greeting reaches the caller, PCMA-only offer', {}, async x => {
    await x.registered(); x.S.onAi = (a, e) => { if (e.type === 'response.create' && !a.greeted) { a.greeted = 1; x.aiSrv.say(a, 50); } };
    const c = await x.call('pcma', [usePCMA()]); const a = await x.waitAi(); await x.sleep(1500);
    const su = a.events.includes('session.update'); c.stop();
    return { pass: c.pt === 8 && c.got >= 45 && su, note: `codec pt=${c.pt}, caller heard ${c.got}/50 frames` };
  }],
  ['Greeting is not cut off: caller audio reaches the AI only after it', {}, async x => {
    await x.registered(); x.S.ownDone = true;
    x.S.onAi = (a, e) => { if (e.type === 'response.create' && !a.greeted) { a.greeted = Date.now(); x.aiSrv.say(a, 100); setTimeout(() => a.ws.send(JSON.stringify({ type: 'response.done' })), 50); } };
    const t0 = Date.now(); const c = await x.call('gr'); const a = await x.waitAi(); await x.sleep(3500); c.stop();
    const after = a.firstFrameAt ? a.firstFrameAt - a.greeted : -1;
    return { pass: c.got >= 95 && after >= 1800 && after < 4000 && a.frames > 20, note: `greeting heard ${c.got}/100 frames; caller audio sent to AI ${after} ms after the greeting started (greeting = 2000 ms)` };
  }],
  ['Barge-in: caller speaks, AI playback stops', {}, async x => {
    await x.registered(); const c = await x.call('bi'); const a = await x.waitAi(); await x.sleep(300);
    x.aiSrv.say(a, 250); await x.sleep(500); // 5 s queued, let 0.5 s play
    const before = c.got; a.ws.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    await x.sleep(1000); const after = c.got - before; c.stop();
    return { pass: after < 15, note: `frames heard in the 1 s after barge-in: ${after} (should be ~0)` };
  }],
  ['Transfer to human with auth challenge on REFER', { TRANSFER_TO: '0501111111' }, async x => {
    await x.registered(); let referOk = false, referTo = '', referUri = '', route = '';
    x.S.onSip = (raw, ws) => { if (raw.startsWith('REFER')) { referUri = raw.split(' ')[1]; route = x.hdr(raw, 'Route'); if (!x.hdr(raw, 'Proxy-Authorization')) return ws.send(x.resp(raw, 407, 'Proxy Authentication Required', [`Proxy-Authenticate: Digest realm="${REALM}",nonce="r1",qop="auth"`])); referOk = x.checkDigest(raw, 'REFER'); referTo = x.hdr(raw, 'Refer-To'); ws.send(x.resp(raw, 202, 'Accepted')); } };
    const c = await x.call('tr'); const a = await x.waitAi(); await x.sleep(300);
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'transfer_to_human', call_id: 't1', arguments: '{}' }));
    await x.sleep(200); a.ws.send(JSON.stringify({ type: 'response.done' }));
    await x.waitSip(m => m.startsWith('REFER') && x.hdr(m, 'Proxy-Authorization'));
    await x.sleep(300); x.S.sip.send(x.inDialog('BYE', 'tr', c.agentTo, 12)); const h = await x.waitHook(); c.stop();
    return { pass: referOk && referTo.includes('972501111111') && referUri.includes('asterisk@10.0.0.1') && route.includes('10.0.0.1') && h.endReason === 'transferred', note: `Refer-To=${referTo}, digest ok=${referOk}, endReason=${h.endReason}` };
  }],
  ['Transfer: provider reports the human answered (NOTIFY 200) → agent leaves with BYE', { TRANSFER_TO: '0501111111' }, async x => {
    await x.registered();
    x.S.onSip = (raw, ws) => { if (raw.startsWith('REFER')) ws.send(x.resp(raw, 202, 'Accepted')); };
    const c = await x.call('tn'); const a = await x.waitAi(); await x.sleep(300);
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'transfer_to_human', call_id: 't2', arguments: '{}' }));
    await x.sleep(200); a.ws.send(JSON.stringify({ type: 'response.done' }));
    await x.waitSip(m => m.startsWith('REFER')); await x.sleep(200);
    const frag = 'SIP/2.0 200 OK\r\n';
    x.S.sip.send(x.inDialog('NOTIFY', 'tn', c.agentTo, 13, 'c1', frag, ['Event: refer', 'Subscription-State: terminated', 'Content-Type: message/sipfrag']));
    const t0 = Date.now(); const bye = await x.waitSip(m => m.startsWith('BYE')); const dt = Date.now() - t0;
    x.S.sip.send(x.resp(bye, 200, 'OK')); const h = await x.waitHook(); c.stop();
    return { pass: dt < 2000 && h.endReason === 'transferred', note: `BYE ${dt} ms after NOTIFY 200, endReason=${h.endReason}` };
  }],
  ['Transfer: the human is busy (NOTIFY 486) → agent stays on and tells the caller', { TRANSFER_TO: '0501111111' }, async x => {
    await x.registered(); const prompts = [];
    x.S.onSip = (raw, ws) => { if (raw.startsWith('REFER')) ws.send(x.resp(raw, 202, 'Accepted')); };
    const c = await x.call('tb'); const a = await x.waitAi(); await x.sleep(300);
    x.S.onAi = (a2, e) => { if (e.type === 'response.create') prompts.push((e.response && e.response.instructions) || ''); };
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'transfer_to_human', call_id: 't3', arguments: '{}' }));
    await x.sleep(200); a.ws.send(JSON.stringify({ type: 'response.done' }));
    await x.waitSip(m => m.startsWith('REFER')); await x.sleep(200);
    x.S.sip.send(x.inDialog('NOTIFY', 'tb', c.agentTo, 13, 'c1', 'SIP/2.0 486 Busy Here\r\n', ['Event: refer', 'Subscription-State: terminated', 'Content-Type: message/sipfrag']));
    await x.sleep(800); const told = prompts.some(p => p.includes('ההעברה לנציג לא הצליחה'));
    x.S.sip.send(x.inDialog('BYE', 'tb', c.agentTo, 14)); const h = await x.waitHook(); c.stop();
    return { pass: told && h.endReason === 'transfer_failed', note: `caller told=${told}, endReason=${h.endReason}` };
  }],
  ['Agent ends call itself (end_call) → BYE with Route', {}, async x => {
    await x.registered(); const c = await x.call('ec'); const a = await x.waitAi(); await x.sleep(300);
    x.aiSrv.say(a, 25); a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'end_call', call_id: 'e1', arguments: '{}' }));
    const t0 = Date.now(); const bye = await x.waitSip(m => m.startsWith('BYE')); const dt = Date.now() - t0;
    x.S.sip.send(x.resp(bye, 200, 'OK')); const h = await x.waitHook(); c.stop();
    return { pass: x.hdr(bye, 'Route').includes('10.0.0.1') && bye.split(' ')[1].includes('asterisk@10.0.0.1') && dt >= 400 && c.got >= 20 && h.endReason === 'agent_end', note: `BYE after ${dt} ms (goodbye played first: ${c.got} frames), endReason=${h.endReason}` };
  }],
  ['Caller silent → asks "still there?", then goodbye, then hangs up', { SILENCE_SECONDS: '1' }, async x => {
    await x.registered(); const prompts = [];
    x.S.onAi = (a, e) => { if (e.type !== 'response.create') return; prompts.push((e.response && e.response.instructions) || '');
      a.ws.send(JSON.stringify({ type: 'response.created' })); x.aiSrv.say(a, 10);
      setTimeout(() => a.ws.send(JSON.stringify({ type: 'response.done', response: { usage: { input_token_details: { text_tokens: 1000, audio_tokens: 500, cached_tokens_details: { text_tokens: 800 } }, output_token_details: { text_tokens: 50, audio_tokens: 400 } } } })), 50); };
    const c = await x.call('sl'); const a = await x.waitAi();
    const bye = await x.waitSip(m => m.startsWith('BYE'), 12000); x.S.sip.send(x.resp(bye, 200, 'OK')); const h = await x.waitHook(); c.stop();
    const asked = prompts.some(p => p.includes('עדיין על הקו')), bye2 = prompts.some(p => p.includes('end_call'));
    const u = h.usage || {};
    return { pass: asked && bye2 && ['silence', 'agent_end'].includes(h.endReason) && u.responses === 3 && u.costUsd > 0, note: `prompts=${prompts.length}, endReason=${h.endReason}, usage: ${u.inputTokens} in / ${u.outputTokens} out ≈ $${u.costUsd}` };
  }],
  ['Caller speaks → silence counter resets, no hang-up', { SILENCE_SECONDS: '1' }, async x => {
    await x.registered(); let creates = 0;
    x.S.onAi = (a, e) => { if (e.type === 'response.create') { creates++; a.ws.send(JSON.stringify({ type: 'response.created' })); x.aiSrv.say(a, 5); setTimeout(() => a.ws.send(JSON.stringify({ type: 'response.done' })), 30); } };
    const c = await x.call('sr'); const a = await x.waitAi(); let byeSeen = false; x.S.onSip = raw => { if (raw.startsWith('BYE')) byeSeen = true; };
    for (let i = 0; i < 6; i++) { await x.sleep(600); a.ws.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' })); }
    c.stop(); return { pass: !byeSeen && creates === 1, note: `caller kept talking for 3.6 s: extra prompts=${creates - 1}, hung up=${byeSeen}` };
  }],
  ['AI connection drops mid-call → transfer to human', { TRANSFER_TO: '200' }, async x => {
    await x.registered(); x.S.onSip = (raw, ws) => { if (raw.startsWith('REFER')) ws.send(x.resp(raw, 202, 'Accepted')); };
    const c = await x.call('ad'); const a = await x.waitAi(); await x.sleep(300); a.ws.close();
    const refer = await x.waitSip(m => m.startsWith('REFER')); c.stop();
    return { pass: x.hdr(refer, 'Refer-To').includes('sip:200@'), note: 'agent transferred the caller instead of leaving silence' };
  }],
  ['AI connection drops, no human configured → hangs up', {}, async x => {
    await x.registered(); const c = await x.call('ad2'); const a = await x.waitAi(); await x.sleep(300); a.ws.close();
    const bye = await x.waitSip(m => m.startsWith('BYE')); x.S.sip.send(x.resp(bye, 200, 'OK')); c.stop();
    return { pass: !!bye, note: 'agent sent BYE' };
  }],
  ['Caller cancels while ringing (CANCEL)', {}, async x => {
    await x.registered(); const c = await x.makeCaller([usePCMU()]);
    x.S.sip.send(x.invite('cx', c.pc.localDescription.sdp)); x.S.sip.send(x.invite('cx', c.pc.localDescription.sdp).replace(/^INVITE/, 'CANCEL').replace('CSeq: 10 INVITE', 'CSeq: 10 CANCEL').replace(/Content-Type[\s\S]*$/, 'Content-Length: 0\r\n\r\n'));
    await x.sleep(2500); const got200 = x.S.msgs.some(m => m.startsWith('SIP/2.0 200') && x.hdr(m, 'CSeq').includes('INVITE') && x.hdr(m, 'Call-ID') === 'cx');
    const got487 = x.S.msgs.some(m => m.startsWith('SIP/2.0 487')); c.stop();
    return { pass: got487 && !got200 && x.S.ai.length === 0, note: `487 sent=${got487}, answered anyway=${got200}, AI sessions opened=${x.S.ai.length}` };
  }],
  ['Over the call limit → second caller gets busy', { MAX_CONCURRENT_CALLS: '1' }, async x => {
    await x.registered(); const c1 = await x.call('m1'); const c2 = await x.makeCaller([usePCMU()]);
    x.S.sip.send(x.invite('m2', c2.pc.localDescription.sdp, 'c2')); const busy = await x.waitSip(m => m.startsWith('SIP/2.0 486') && x.hdr(m, 'Call-ID') === 'm2');
    c1.stop(); c2.stop(); return { pass: !!busy, note: '486 Busy for the 2nd call' };
  }],
  ['Re-INVITE (hold/refresh) answered with same SDP', {}, async x => {
    await x.registered(); const c = await x.call('ri'); await x.waitAi();
    x.S.sip.send(x.inDialog('INVITE', 'ri', c.agentTo, 11, 'c1', c.pc.localDescription.sdp, ['Content-Type: application/sdp']));
    const ok = await x.waitSip(m => m.startsWith('SIP/2.0 200') && x.hdr(m, 'CSeq') === '11 INVITE'); c.stop();
    return { pass: ok.split('\r\n\r\n')[1] === c.ok.split('\r\n\r\n')[1], note: 'same SDP returned' };
  }],
  ['Session refresh via UPDATE keeps the call up', {}, async x => {
    await x.registered(); const c = await x.call('up'); const a = await x.waitAi();
    x.S.sip.send(x.inDialog('UPDATE', 'up', c.agentTo, 11)); const ok = await x.waitSip(m => m.startsWith('SIP/2.0 200') && x.hdr(m, 'CSeq') === '11 UPDATE');
    await x.sleep(500); const before = a.frames; await x.sleep(500); c.stop();
    return { pass: !!ok && a.frames > before, note: 'UPDATE answered 200, audio still flowing' };
  }],
  ['Wrong/expired login → clear error, keeps retrying', { SIP_HA1: '0'.repeat(32) }, async x => {
    await x.sleep(2500);
    const forb = x.S.msgs.filter(m => m.startsWith('REGISTER')).length;
    return { pass: x.S.regCount === 0 && forb >= 2, note: `REGISTER attempts=${forb}, accepted=${x.S.regCount}` };
  }],
  ['Time limit ends the call', { MAX_CALL_SECONDS: '2' }, async x => {
    await x.registered(); const c = await x.call('tl'); const bye = await x.waitSip(m => m.startsWith('BYE'), 6000);
    x.S.sip.send(x.resp(bye, 200, 'OK')); const h = await x.waitHook(); c.stop();
    return { pass: h.endReason === 'time_limit', note: `endReason=${h.endReason}` };
  }],
  ['Yemot connection drops → reconnects and re-registers', {}, async x => {
    await x.registered(); x.S.sip.terminate(); await x.sleep(2500);
    return { pass: x.S.regCount >= 2, note: `registrations: ${x.S.regCount}` };
  }],
  ['Caller lookup at call start: context + date reach the agent', { CALL_START_WEBHOOK: 'http://127.0.0.1:9961/lookup', TOOLS_SECRET: 'sek' }, async x => {
    const biz = fakeBiz(9961, () => ({ context: 'הלקוח משה כהן, הזמנה פתוחה מספר 1234' }));
    await x.registered(); let instr = '';
    x.S.onAi = (a, e) => { if (e.type === 'session.update' && e.session.instructions) instr = e.session.instructions; };
    const c = await x.call('lk'); await x.waitAi(); await x.sleep(500); c.stop(); biz.close();
    const r = biz.reqs[0] || {};
    const ok = r.body?.caller === '0521234567' && r.secret === 'sek' && instr.includes('משה כהן') && instr.includes('שעון ישראל');
    return { pass: ok, note: `lookup got caller=${r.body?.caller}, secret ok=${r.secret === 'sek'}, context in instructions=${instr.includes('משה כהן')}, date=${instr.includes('שעון ישראל')}` };
  }],
  ['Business tool: agent calls N8N, the answer goes back to the AI', { AGENT_TOOLS: TOOL_ORDER, TOOLS_WEBHOOK: 'http://127.0.0.1:9962/tools', TOOLS_SECRET: 'sek' }, async x => {
    const biz = fakeBiz(9962, (path, body) => path === '/tools' ? { status: 'נשלחה', eta: 'מחר עד 12:00' } : { ok: true });
    await x.registered(); let toolNames = [], output = null, created = 0;
    x.S.onAi = (a, e) => {
      if (e.type === 'session.update' && e.session.tools) toolNames = e.session.tools.map(t => t.name);
      if (e.type === 'conversation.item.create' && e.item.type === 'function_call_output') output = e.item;
      if (e.type === 'response.create' && output) created++;
    };
    const c = await x.call('tl1'); const a = await x.waitAi(); await x.sleep(500);
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'check_order', call_id: 'c1', arguments: '{"order_id":"1234"}' }));
    await x.sleep(600); x.S.sip.send(x.inDialog('BYE', 'tl1', c.agentTo, 11)); const h = await x.waitHook(); c.stop(); biz.close();
    const r = biz.reqs.find(q => q.path === '/tools') || {};
    const ok = toolNames.includes('check_order') && toolNames.includes('cancel_order') && r.body?.tool === 'check_order' && r.body?.args?.order_id === '1234' && r.body?.caller === '0521234567' && r.secret === 'sek'
      && output?.call_id === 'c1' && output.output.includes('מחר עד 12:00') && created >= 1 && h.actions?.[0]?.ok === true;
    return { pass: ok, note: `tools=${toolNames.join(',')}; N8N got ${JSON.stringify(r.body?.args)} from ${r.body?.caller}; AI got: ${output?.output}; logged actions=${h.actions?.length}` };
  }],
  ['Business tool fails (N8N down/slow) → AI told not to invent, call continues', { AGENT_TOOLS: TOOL_ORDER, TOOLS_WEBHOOK: 'http://127.0.0.1:9963/tools', TOOL_TIMEOUT_MS: '800' }, async x => {
    const biz = fakeBiz(9963, () => undefined); // never answers
    await x.registered(); let output = null;
    x.S.onAi = (a, e) => { if (e.type === 'conversation.item.create' && e.item.type === 'function_call_output') output = e.item; };
    const c = await x.call('tl2'); const a = await x.waitAi(); await x.sleep(300);
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'check_order', call_id: 'c2', arguments: '{"order_id":"9"}' }));
    await x.sleep(1500); const stillUp = !x.S.msgs.some(m => m.startsWith('BYE'));
    x.S.sip.send(x.inDialog('BYE', 'tl2', c.agentTo, 11)); const h = await x.waitHook(); c.stop(); biz.close();
    const ok = output?.call_id === 'c2' && output.output.includes('אל תמציא') && stillUp && h.actions?.[0]?.ok === false;
    return { pass: ok, note: `AI got: ${output?.output?.slice(0, 60)}…; call still up=${stillUp}` };
  }],
  ['Tools from TOOLS_URL (edit in N8N, no redeploy); confirm flag reaches the AI', { TOOLS_URL: 'http://127.0.0.1:9964/list', TOOLS_WEBHOOK: 'http://127.0.0.1:9964/run' }, async x => {
    const biz = fakeBiz(9964, path => path === '/list' ? { tools: [{ name: 'book_meeting', description: 'קביעת פגישה', params: { date: 'תאריך', time: 'שעה' }, confirm: true }, { name: 'end_call', description: 'x' }] } : { ok: true });
    await x.registered(); let tools = [];
    x.S.onAi = (a, e) => { if (e.type === 'session.update' && e.session.tools) tools = e.session.tools; };
    const c = await x.call('tl3'); await x.waitAi(); await x.sleep(500); c.stop(); biz.close();
    const bm = tools.find(t => t.name === 'book_meeting');
    const ok = !!bm && bm.description.includes('אישור מפורש') && bm.parameters.properties.date && tools.filter(t => t.name === 'end_call').length === 1;
    return { pass: ok, note: `tools=${tools.map(t => t.name).join(',')}; confirm text=${!!bm?.description.includes('אישור מפורש')}; built-in end_call not overridden` };
  }],
  ['Owner calls → personal assistant: own tools, diary context, call log to N8N', { OWNER_NUMBERS: '+972-52-123-4567', OWNER_WEBHOOK: 'http://127.0.0.1:9965/assistant', OWNER_SECRET: 'own', OWNER_NAME: 'צבי' }, async x => {
    const biz = fakeBiz(9965, (path, body) => body.event === 'call_start' ? { context: 'להיום יש 1 פריטים פתוחים: רואה חשבון' } : body.tool === 'save_item' ? { ok: true, id: 7, saved: body.args.title } : { ok: true });
    await x.registered(); let instr = '', tools = [], out = null;
    x.S.onAi = (a, e) => {
      if (e.type === 'session.update' && e.session.instructions) { instr = e.session.instructions; tools = (e.session.tools || []).map(t => t.name); }
      if (e.type === 'conversation.item.create' && e.item.type === 'function_call_output') out = e.item.output;
    };
    const c = await x.call('ow'); const a = await x.waitAi(); await x.sleep(500);
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'save_item', call_id: 'o1', arguments: '{"title":"להתקשר לרואה החשבון","when":"2026-12-03 10:00"}' }));
    await x.sleep(600); x.S.sip.send(x.inDialog('BYE', 'ow', c.agentTo, 11)); await x.sleep(1200); c.stop(); biz.close();
    const save = biz.reqs.find(r => r.body?.tool === 'save_item'), end = biz.reqs.find(r => r.body?.event === 'call_end');
    const ok = instr.includes('העוזר האישי של צבי') && instr.includes('רואה חשבון') && tools.includes('save_item') && tools.includes('web_search') && tools.includes('end_call') && !tools.includes('save_details')
      && save?.secret === 'own' && save.body.caller === '0521234567' && out?.includes('"id":7') && end?.body?.mode === 'owner' && end.body.actions?.length === 1 && !x.S.webhook;
    return { pass: ok, note: `tools=${tools.join(',')}; saved via N8N=${!!save}; call log → owner webhook=${!!end}, business webhook untouched=${!x.S.webhook}` };
  }],
  ['Other callers still get the business agent when OWNER_NUMBERS is set', { OWNER_NUMBERS: '0559999999', OWNER_WEBHOOK: 'http://127.0.0.1:9966/assistant' }, async x => {
    const biz = fakeBiz(9966, () => ({ ok: true }));
    await x.registered(); let tools = [];
    x.S.onAi = (a, e) => { if (e.type === 'session.update' && e.session.tools) tools = e.session.tools.map(t => t.name); };
    const c = await x.call('nb'); await x.waitAi(); await x.sleep(500); c.stop(); biz.close();
    return { pass: tools.includes('save_details') && !tools.includes('save_item') && biz.reqs.length === 0, note: `tools=${tools.join(',')}; assistant webhook calls=${biz.reqs.length}` };
  }],
  ['Webhook payload: caller, path, details, transcript', {}, async x => {
    await x.registered(); const c = await x.call('wh'); const a = await x.waitAi(); await x.sleep(300);
    a.ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'שלום, אני משה' }));
    a.ws.send(JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'נעים מאוד משה' }));
    a.ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'save_details', call_id: 's', arguments: '{"name":"משה","request":"הצעת מחיר","urgent":true}' }));
    await x.sleep(300); x.S.sip.send(x.inDialog('BYE', 'wh', c.agentTo, 11)); const h = await x.waitHook(); c.stop();
    const ok = h.caller === '0521234567' && h.path === '3' && h.details?.name === 'משה' && h.details?.urgent === true && h.transcript.length === 2 && h.durationSec >= 0;
    return { pass: ok, note: JSON.stringify({ caller: h.caller, path: h.path, details: h.details, lines: h.transcript.length }) };
  }],
];

(async () => {
  let pass = 0;
  for (const [n, e, s] of scenarios) if (await runScenario(n, e, s)) pass++;
  console.log(`\n${pass}/${scenarios.length} scenarios passed`);
  process.exit(0);
})();
