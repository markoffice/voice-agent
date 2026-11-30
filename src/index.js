// MARK Voice Agent: answers Yemot calls on a SIP account with an AI voice agent.
const http = require('http');
const https = require('https');
const { resolveLink, proxyAgent } = require('./yemot');
const { SipUA } = require('./sip');
const { Media } = require('./media');
const { RtpMedia } = require('./rtp-media');
const { OpenAIRealtime } = require('./ai-openai');

const env = (k, d = '') => (process.env[k] ?? d).toString();
const cfg = {
  yemotLink: env('YEMOT_LINK'),
  openaiKey: env('OPENAI_API_KEY'),
  model: env('OPENAI_MODEL', 'gpt-realtime-2.1'),
  voice: env('VOICE', 'marin'),
  transcribeModel: env('TRANSCRIBE_MODEL', 'gpt-transcribe'),
  business: env('BUSINESS_NAME', 'העסק'),
  greeting: env('GREETING'),
  instructions: env('AGENT_INSTRUCTIONS'),
  extra: env('AGENT_EXTRA'),
  transferTo: env('TRANSFER_TO'),
  webhook: env('N8N_WEBHOOK'),
  maxCallSec: Number(env('MAX_CALL_SECONDS', '600')),
  maxCalls: Number(env('MAX_CONCURRENT_CALLS', '2')),
  port: Number(env('PORT', '80')),
};

const ts = () => new Date().toISOString();
const log = {
  info: (...a) => console.log(ts(), ...a),
  warn: (...a) => console.warn(ts(), ...a),
  error: (...a) => console.error(ts(), ...a),
};

const greeting = cfg.greeting || `שלום, הגעתם ל${cfg.business}. מדבר העוזר הדיגיטלי, והשיחה מתועדת. איך אפשר לעזור?`;
const instructions = cfg.instructions || `אתה העוזר הקולי הטלפוני של ${cfg.business}. אתה מדבר רק עברית, בחום ובטבעיות, כמו נציג טוב בטלפון.
סגנון — חשוב מאוד:
- כל תשובה: משפט אחד או שניים לכל היותר. בלי רשימות, בלי פסקאות, בלי הסברים ארוכים.
- שאלה אחת בכל פעם, ואז שתוק וחכה לתשובה.
- אל תחזור על "אני עוזר דיגיטלי". אמור זאת רק אם שואלים אותך ישירות אם אתה אדם או מכונה.
- אל תודיע שאתה שומר, מעדכן או מרכז פרטים. שמור בשקט והמשך בשיחה.
- אם לא שמעת או לא הבנת, בקש בקצרה לחזור על הדברים.
כללים:
- אל תמציא מחירים, מועדים או הבטחות. אם אינך יודע, אמור שנציג יחזור עם התשובה.
- אסוף את שם הפונה ואת מהות הפנייה, ושמור אותם בכלי save_details (פעם אחת, כשיש לך את הפרטים).
- אם הלקוח מבקש לדבר עם אדם, או שהפנייה דחופה או מורכבת, השתמש בכלי transfer_to_human.
- כשהשיחה הסתיימה, אמור משפט פרידה קצר ואז השתמש בכלי end_call.
${cfg.extra}`;

const tools = [
  { type: 'function', name: 'save_details', description: 'שמירת פרטי הפונה והפנייה', parameters: { type: 'object', properties: { name: { type: 'string', description: 'שם הפונה' }, phone: { type: 'string', description: 'טלפון לחזרה אם שונה מהמספר המתקשר' }, request: { type: 'string', description: 'מהות הפנייה בקצרה' }, urgent: { type: 'boolean' } }, required: ['request'] } },
  { type: 'function', name: 'transfer_to_human', description: 'העברת השיחה לנציג אנושי', parameters: { type: 'object', properties: { reason: { type: 'string' } } } },
  { type: 'function', name: 'end_call', description: 'סיום השיחה אחרי משפט פרידה', parameters: { type: 'object', properties: { reason: { type: 'string' } } } },
];

function postJson(url, data) {
  return new Promise(resolve => {
    try {
      const u = new URL(url), body = JSON.stringify(data);
      const lib = u.protocol === 'http:' ? http : https;
      const req = lib.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'POST', agent: u.protocol === 'http:' ? undefined : proxyAgent(), headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 10000 }, res => { res.resume(); res.on('end', resolve); });
      req.on('error', e => { log.error('[webhook]', e.message); resolve(); });
      req.end(body);
    } catch (e) { log.error('[webhook]', e.message); resolve(); }
  });
}

function waitDrained(media, ms = 8000) {
  return new Promise(res => {
    if (!media.playing) return setTimeout(res, 400);
    const t = setTimeout(res, ms);
    media.once('drained', () => { clearTimeout(t); setTimeout(res, 300); });
  });
}

async function handleCall(call, ua) {
  const started = Date.now();
  const rec = { caller: call.caller, path: call.path, pathName: call.pathName, startedAt: new Date(started).toISOString(), transcript: [], details: null, endReason: '' };
  log.info(`[call] incoming from ${call.caller} path=${call.path}`);
  if (ua.calls.size > cfg.maxCalls) return call.reject(486, 'Busy Here');
  call.ringing();

  const media = ua.transport === 'udp'
    ? new RtpMedia({ publicIp: ua.publicIp, portMin: Number(env('RTP_PORT_MIN', '40000')), portMax: Number(env('RTP_PORT_MAX', '40199')), log })
    : new Media({ log });
  let ai, sdp;
  try { sdp = await media.answer(call.invite.body); }
  catch (e) { log.error('[call] media failed', e.message); await media.close(); return call.reject(488, 'Not Acceptable Here'); }

  if (call.state === 'ended') { await media.close(); return; } // caller hung up while we were setting up
  ai = new OpenAIRealtime({ url: env('OPENAI_URL'), apiKey: cfg.openaiKey, model: cfg.model, voice: cfg.voice, instructions, greeting, codec: media.codec, tools, transcribeModel: cfg.transcribeModel, transcribePrompt: `שיחת טלפון בעברית עם ${cfg.business}.`, log });
  ai.connect();
  call.answer(sdp);
  log.info(`[media] offer: ${media.offerSummary}`);
  log.info(`[media] using ${media.codec.toUpperCase()}`);
  const aiStats = { speech: 0, heard: 0, said: 0 };
  const statTimer = setInterval(() => {
    const st = media.stats || {};
    log.info(`[stats] audio from caller: ${st.rx || 0} packets ${JSON.stringify(st.rxByPt || {})} ssrc=${st.rxSsrcs ? st.rxSsrcs.size : 0} | audio to caller: ${st.tx || 0} | AI: caller-speech=${aiStats.speech} heard=${aiStats.heard} said=${aiStats.said}`);
  }, 5000);

  let busy = false;
  media.on('audio', p => ai.sendAudio(p));
  ai.on('audio', b => media.play(b));
  ai.on('interrupt', () => { aiStats.speech++; media.clear(); });
  ai.on('transcript', t => {
    rec.transcript.push({ ...t, at: Math.round((Date.now() - started) / 1000) });
    if (t.role === 'caller') aiStats.heard++; else aiStats.said++;
    if (env('LOG_TRANSCRIPT', '1') === '1') log.info(`[${t.role === 'caller' ? 'caller' : 'agent'}] ${t.text}`);
  });
  ai.on('ready', () => log.info('[ai] connected'));
  ai.on('tool', async ({ name, callId, args }) => {
    if (name === 'save_details') { rec.details = { ...(rec.details || {}), ...args }; return ai.toolResult(callId, { ok: true }); }
    if (busy) return ai.toolResult(callId, { ok: false }, false);
    if (name === 'end_call') {
      busy = true; rec.endReason = 'agent_end'; ai.toolResult(callId, { ok: true }, false);
      await waitDrained(media); return call.hangup();
    }
    if (name === 'transfer_to_human') {
      if (!cfg.transferTo) return ai.toolResult(callId, { ok: false, message: 'אין נציג זמין כרגע. אמור ללקוח שנחזור אליו בהקדם ושמור את פרטיו.' });
      busy = true; ai.toolResult(callId, { ok: true, message: 'אמור ללקוח שאתה מעביר אותו לנציג' });
      await new Promise(r => ai.once('responseDone', r)); await waitDrained(media);
      const ok = await call.transfer(cfg.transferTo);
      rec.endReason = ok ? 'transferred' : 'transfer_failed';
      if (!ok) { busy = false; ai.toolResult(callId, { ok: false, message: 'ההעברה נכשלה. התנצל, שמור את הפרטים ואמור שנחזור אליו.' }); }
    }
  });
  ai.on('closed', why => { if (call.state !== 'ended') { log.warn('[ai] closed during call', why); if (cfg.transferTo) call.transfer(cfg.transferTo); else call.hangup(); } });

  const limit = setTimeout(() => { rec.endReason = 'time_limit'; call.hangup(); }, cfg.maxCallSec * 1000);
  call.on('ended', async reason => {
    clearTimeout(limit); clearInterval(statTimer);
    ai.close(); await media.close();
    rec.endReason ||= reason;
    rec.endedAt = new Date().toISOString();
    rec.durationSec = Math.round((Date.now() - started) / 1000);
    log.info(`[call] ended (${rec.endReason}) after ${rec.durationSec}s`);
    if (cfg.webhook) await postJson(cfg.webhook, rec);
  });
}

async function main() {
  if (!cfg.openaiKey) throw new Error('Missing OPENAI_API_KEY');
  let cred;
  if (env('SIP_USERNAME') && env('SIP_PASSWORD')) {
    // Plain SIP like MicroSIP: username + password, unencrypted (browser calls and encryption off on the account).
    cred = { transport: 'udp', user: env('SIP_USERNAME'), authUser: env('SIP_AUTH_USER') || env('SIP_USERNAME'), password: env('SIP_PASSWORD'),
      server: env('SIP_SERVER', 'sip.yemot.co.il'), serverPort: Number(env('SIP_SERVER_PORT', '5060')), localPort: Number(env('SIP_LOCAL_PORT', '5070')), domain: env('SIP_DOMAIN', 'sip.yemot.co.il') };
    log.info(`[boot] plain SIP mode (no encryption) as ${cred.user}`);
  } else if (env('SIP_USER') && env('SIP_HA1')) cred = { user: env('SIP_USER'), ha1: env('SIP_HA1'), realm: env('SIP_REALM', 'sip.yemot.co.il.wss') };
  else if (cfg.yemotLink) cred = await resolveLink(cfg.yemotLink);
  else throw new Error('Missing SIP_USERNAME + SIP_PASSWORD, or YEMOT_LINK');
  if (cred.transport !== 'udp') log.info(`[boot] Yemot line resolved, registering as ****${cred.user.slice(-3)}`);
  const ua = new SipUA({ ...cred, log, ...(env('YEMOT_WSS') ? { wsUrl: env('YEMOT_WSS') } : {}) });
  ua.on('registered', () => log.info('[sip] registered — waiting for calls'));
  ua.on('registrationFailed', async c => {
    log.error('[sip] registration failed', c);
    if (!cfg.yemotLink || ua.transport === 'udp') return;
    try { const fresh = await resolveLink(cfg.yemotLink); Object.assign(ua, { user: fresh.user, ha1: fresh.ha1, realm: fresh.realm }); log.info('[sip] re-read the Yemot link, will retry'); }
    catch (e) { log.error('[sip] the Yemot link no longer works — generate a new one and update YEMOT_LINK:', e.message); }
  });
  ua.on('invite', call => handleCall(call, ua).catch(e => { log.error('[call] error', e); try { call.hangup(); } catch (_) {} }));
  ua.start();

  http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ service: 'MARK Voice Agent', registered: ua.registered, activeCalls: ua.calls.size }));
  }).listen(cfg.port, () => log.info(`[boot] status page on :${cfg.port}`));

  const bye = () => { log.info('[boot] shutting down'); ua.stop(); setTimeout(() => process.exit(0), 1500); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}

process.on('unhandledRejection', e => log.error('[process] unhandled', e && e.stack || e));
process.on('uncaughtException', e => log.error('[process] uncaught', e && e.stack || e));

main().catch(e => { log.error('[boot] fatal:', e.message); process.exit(1); });
