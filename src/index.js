// MARK Voice Agent: answers Yemot calls on a SIP account with an AI voice agent.
const http = require('http');
const https = require('https');
const { resolveLink, proxyAgent } = require('./yemot');
const { SipUA } = require('./sip');
const { Media } = require('./media');
const { RtpMedia } = require('./rtp-media');
const { OpenAIRealtime } = require('./ai-openai');
const { requestJson, makeToolSource, nowInIsrael } = require('./actions');
const { isOwner, ownerTools, ownerInstructions } = require('./owner');

const VERSION = '2026-12-02c';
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
  silenceSec: Number(env('SILENCE_SECONDS', '10')),
  maxCalls: Number(env('MAX_CONCURRENT_CALLS', '2')),
  toolsJson: env('AGENT_TOOLS'),
  toolsUrl: env('TOOLS_URL'),
  toolsWebhook: env('TOOLS_WEBHOOK'),
  toolsSecret: env('TOOLS_SECRET'),
  toolTimeoutMs: Number(env('TOOL_TIMEOUT_MS', '10000')),
  lookupUrl: env('CALL_START_WEBHOOK'),
  ownerNumbers: env('OWNER_NUMBERS'),
  ownerWebhook: env('OWNER_WEBHOOK'),
  ownerSecret: env('OWNER_SECRET') || env('TOOLS_SECRET'),
  ownerName: env('OWNER_NAME'),
  ownerGreeting: env('OWNER_GREETING'),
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
- ענה ישר, בלי משפט פתיחה כמו "רגע, אני אסביר" או "אני מסדר את זה" (חוץ מ"רגע, אני בודק" לפני כלי שבודק מידע).
- אתה מדבר רק על נושאים של ${cfg.business} ועל הפנייה של הלקוח. על שאלות שלא קשורות (ידע כללי, חישובים, תרגומים, מחירים בעולם וכו') אמור בנימוס שאתה יכול לעזור רק בנושאי העסק, ושאל במה אפשר לעזור.
כללים:
- אל תמציא מחירים, מועדים או הבטחות. אם אינך יודע, אמור שנציג יחזור עם התשובה.
- אסוף את שם הפונה ואת מהות הפנייה, ושמור אותם בכלי save_details (פעם אחת, כשיש לך את הפרטים).
- אם הלקוח מבקש לדבר עם אדם, או שהפנייה דחופה או מורכבת, השתמש בכלי transfer_to_human.
מתי לסיים שיחה (משפט פרידה קצר, ואז הכלי end_call):
- הלקוח נפרד, אומר "תודה, זהו" או מבקש לסיים.
- קיבלת את הפרטים, שאלת "יש עוד משהו שאפשר לעזור?" והלקוח ענה שלא.
- טעות במספר, או שיחה לא רלוונטית גם אחרי ניסיון אחד לברר.
- המערכת מודיעה לך שהלקוח לא עונה.
מתי לא לסיים:
- אם הלקוח אמר "רגע", "שנייה", "אל תנתק" או "הלו" — חכה או ענה "כן, אני כאן".
- באמצע שאלה או נושא פתוח, וגם לא רק בגלל שתיקה קצרה.
- לפני שמרת את פרטי הפנייה ב-save_details, אם יש פרטים לשמור.
${cfg.extra}`;

const builtinTools = [
  { type: 'function', name: 'save_details', description: 'שמירת פרטי הפונה והפנייה', parameters: { type: 'object', properties: { name: { type: 'string', description: 'שם הפונה' }, phone: { type: 'string', description: 'טלפון לחזרה אם שונה מהמספר המתקשר' }, request: { type: 'string', description: 'מהות הפנייה בקצרה' }, urgent: { type: 'boolean' } }, required: ['request'] } },
  { type: 'function', name: 'transfer_to_human', description: 'העברת השיחה לנציג אנושי', parameters: { type: 'object', properties: { reason: { type: 'string' } } } },
  { type: 'function', name: 'end_call', description: 'סיום השיחה אחרי משפט פרידה', parameters: { type: 'object', properties: { reason: { type: 'string' } } } },
];

const toolSource = makeToolSource({ json: cfg.toolsJson, url: cfg.toolsUrl, defaultUrl: cfg.toolsWebhook, secret: cfg.toolsSecret, log });

const TOOLS_GUIDE = `
פעולות במערכת של העסק:
- יש לך כלים שבודקים מידע ומבצעים פעולות במערכת. כשהלקוח מבקש משהו שכלי עושה, השתמש בו — אל תגיד שאינך יכול.
- לפני כלי שבודק מידע אמור משפט קצר אחד, כמו "רגע, אני בודק".
- את התוצאה מסור במשפט פשוט. אל תקריא מזהים, קודים או נתונים טכניים.
- אם כלי נכשל או לא החזיר תשובה, אל תמציא. אמור שנציג יחזור אליו, ושמור את הפרטים ב-save_details.
- מספר הטלפון של המתקשר כבר ידוע למערכת ונשלח עם כל פעולה. אל תבקש אותו, אלא אם הלקוח רוצה שיחזרו אליו למספר אחר.`;

// Per call: date/time, the caller lookup (CALL_START_WEBHOOK) and the business tools.
async function prepareCall(rec) {
  if (rec.mode === 'owner') {
    const found = await requestJson(cfg.ownerWebhook, { event: 'call_start', callId: rec.callId, caller: rec.caller }, { timeoutMs: 3000, secret: cfg.ownerSecret, log });
    let text = `${ownerInstructions(cfg.ownerName)}\nהתאריך והשעה עכשיו: ${nowInIsrael()} (שעון ישראל).`;
    if (found && typeof found.context === 'string') text += `\nמצב היומן (לידיעתך, לא להקריא אלא אם שואלים): ${found.context}`;
    if (rec.reminder) text += `\n${rec.reminder}`;
    const greet = rec.greeting || cfg.ownerGreeting || (cfg.ownerName ? `היי ${cfg.ownerName}, מה צריך?` : 'היי, מה צריך?');
    return { instructions: text, greeting: greet, custom: ownerTools(cfg.ownerWebhook).map(t => ({ ...t, secret: cfg.ownerSecret })), builtins: builtinTools.filter(t => t.name === 'end_call') };
  }
  const [custom, found] = await Promise.all([
    toolSource(),
    cfg.lookupUrl ? requestJson(cfg.lookupUrl, { event: 'call_start', callId: rec.callId, caller: rec.caller, path: rec.path, pathName: rec.pathName }, { timeoutMs: 3000, secret: cfg.toolsSecret, log }) : null,
  ]);
  let text = `${instructions}\nהתאריך והשעה עכשיו: ${nowInIsrael()} (שעון ישראל).`;
  if (custom.length) text += TOOLS_GUIDE;
  let callGreeting = greeting;
  if (found) {
    const context = typeof found.context === 'string' ? found.context : (found.greeting || found.instructions ? '' : JSON.stringify(found));
    if (context) text += `\nמידע מהמערכת על המתקשר (להשתמש בו בטבעיות, לא להקריא): ${context.slice(0, 3000)}`;
    if (typeof found.instructions === 'string' && found.instructions) text += `\n${found.instructions}`;
    if (typeof found.greeting === 'string' && found.greeting) callGreeting = found.greeting;
    rec.lookup = found;
    log.info('[call] caller lookup: found');
  } else if (cfg.lookupUrl) log.info('[call] caller lookup: no answer');
  return { instructions: text, greeting: callGreeting, custom, builtins: builtinTools };
}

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

// USD per 1M tokens (OpenAI price list, Nov 2026). Override with PRICE_JSON if prices change.
const PRICES = {
  full: { text: 4, audio: 32, cached: 0.4, outText: 24, outAudio: 64 },
  mini: { text: 0.6, audio: 10, cachedText: 0.06, cachedAudio: 0.3, outText: 2.4, outAudio: 20 },
};
function usageSummary(u, model) {
  if (!u) return null;
  let p = /mini/.test(model) ? PRICES.mini : PRICES.full;
  try { if (env('PRICE_JSON')) p = { ...p, ...JSON.parse(env('PRICE_JSON')) }; } catch (e) {}
  const cT = p.cachedText ?? p.cached, cA = p.cachedAudio ?? p.cached;
  const cost = ((u.inText - u.inCachedText) * p.text + u.inCachedText * cT + (u.inAudio - u.inCachedAudio) * p.audio + u.inCachedAudio * cA
    + u.outText * p.outText + u.outAudio * p.outAudio) / 1e6;
  return {
    inputTokens: u.inText + u.inAudio, outputTokens: u.outText + u.outAudio,
    audioIn: u.inAudio, cachedIn: u.inCachedText + u.inCachedAudio, audioOut: u.outAudio, textOut: u.outText,
    responses: u.responses, costUsd: Math.round(cost * 10000) / 10000,
  };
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
  const owner = !!(cfg.ownerNumbers && cfg.ownerWebhook && isOwner(call.caller, cfg.ownerNumbers));
  const rec = { mode: owner ? 'owner' : 'business', direction: 'in', callId: call.callId, caller: call.caller, path: call.path, pathName: call.pathName, startedAt: new Date(started).toISOString(), transcript: [], details: null, actions: [], endReason: '' };
  log.info(`[call] incoming from ${call.caller} path=${call.path}${owner ? ' — personal assistant' : ''}`);
  if (ua.calls.size > cfg.maxCalls) return call.reject(486, 'Busy Here');
  call.ringing();

  const media = ua.transport === 'udp'
    ? new RtpMedia({ publicIp: ua.publicIp, portMin: Number(env('RTP_PORT_MIN', '40000')), portMax: Number(env('RTP_PORT_MAX', '40199')), log })
    : new Media({ log });
  let ai, sdp;
  const prep = prepareCall(rec); // runs while the media is being set up
  try { sdp = await media.answer(call.invite.body); }
  catch (e) { log.error('[call] media failed', e.message); await media.close(); return call.reject(488, 'Not Acceptable Here'); }

  const { instructions: callInstructions, greeting: callGreeting, custom, builtins } = await prep;
  const customByName = new Map(custom.map(t => [t.name, t]));
  if (call.state === 'ended') { await media.close(); return; } // caller hung up while we were setting up
  ai = new OpenAIRealtime({ url: env('OPENAI_URL'), apiKey: cfg.openaiKey, model: cfg.model, voice: cfg.voice, instructions: callInstructions, greeting: callGreeting, codec: media.codec, tools: [...builtins, ...custom.map(t => t.def)], transcribeModel: cfg.transcribeModel, transcribePrompt: `שיחת טלפון בעברית עם ${cfg.business}.`, log });
  ai.connect();
  call.answer(sdp);
  log.info(`[media] offer: ${media.offerSummary}`);
  log.info(`[media] using ${media.codec.toUpperCase()}`);
  const aiStats = { speech: 0, heard: 0, said: 0 };
  const statTimer = setInterval(() => {
    const st = media.stats || {};
    log.info(`[stats] audio from caller: ${st.rx || 0} packets ${JSON.stringify(st.rxByPt || {})} ssrc=${st.rxSsrcs ? st.rxSsrcs.size : 0} | audio to caller: ${st.tx || 0} | AI: caller-speech=${aiStats.speech} heard=${aiStats.heard} said=${aiStats.said}`);
  }, 5000);

  let busy = false, pendingTools = 0;
  // Silence: after the agent finishes talking, if the caller says nothing for SILENCE_SECONDS,
  // ask once whether they're still there; then say goodbye; then hang up.
  let idleTimer = null, idleCount = 0;
  const stopIdle = () => { clearTimeout(idleTimer); idleTimer = null; };
  const startIdle = () => {
    stopIdle(); if (!cfg.silenceSec || busy || pendingTools || call.state === 'ended') return;
    idleTimer = setTimeout(() => {
      idleCount++;
      log.info(`[call] caller silent ${cfg.silenceSec}s (${idleCount})`);
      if (idleCount === 1) ai.say('הלקוח שותק כבר כמה שניות. שאל בקצרה ובנימוס אם הוא עדיין על הקו.');
      else if (idleCount === 2) ai.say('הלקוח עדיין לא עונה. אמור משפט פרידה קצר (שנחזור אליו אם צריך) והשתמש בכלי end_call.');
      else { rec.endReason = 'silence'; call.hangup(); }
    }, cfg.silenceSec * 1000);
  };
  media.on('drained', startIdle);
  // The greeting plays to the end: callers often say "hello" as the call connects, which would cut it off.
  let listening = !callGreeting;
  const startListening = () => { if (!listening) { listening = true; log.info('[call] greeting done, listening'); } };
  if (!listening) {
    ai.once('responseDone', () => waitDrained(media).then(startListening));
    setTimeout(startListening, 15000); // safety net
  }
  media.on('audio', p => { if (listening) ai.sendAudio(p); });
  ai.on('audio', b => { stopIdle(); media.play(b); });
  ai.on('interrupt', () => { aiStats.speech++; idleCount = 0; stopIdle(); media.clear(); });
  ai.on('transcript', t => {
    rec.transcript.push({ ...t, at: Math.round((Date.now() - started) / 1000) });
    if (t.role === 'caller') aiStats.heard++; else aiStats.said++;
    if (env('LOG_TRANSCRIPT', '1') === '1') log.info(`[${t.role === 'caller' ? 'caller' : 'agent'}] ${t.text}`);
  });
  ai.on('ready', () => log.info('[ai] connected'));
  ai.on('tool', async ({ name, callId, args }) => {
    if (name === 'save_details') { rec.details = { ...(rec.details || {}), ...args }; return ai.toolResult(callId, { ok: true }); }
    if (busy) return ai.toolResult(callId, { ok: false }, false);
    const action = customByName.get(name);
    if (action) {
      pendingTools++; stopIdle(); const t0 = Date.now();
      const result = await requestJson(action.url, { tool: name, args, callId: rec.callId, caller: rec.caller, path: rec.path }, { timeoutMs: action.timeoutMs || cfg.toolTimeoutMs, secret: action.secret ?? cfg.toolsSecret, log });
      pendingTools--;
      const ms = Date.now() - t0;
      log.info(`[action] ${name} ${JSON.stringify(args)} -> ${result ? 'ok' : 'failed'} (${ms} ms)`);
      rec.actions.push({ tool: name, args, ok: !!result, ms, result });
      if (call.state === 'ended') return;
      return ai.toolResult(callId, result ?? { ok: false, error: 'המערכת לא זמינה כרגע. אל תמציא תשובה: אמור ללקוח שנציג יחזור אליו ושמור את הפרטים.' });
    }
    if (name === 'end_call') {
      busy = true; rec.endReason = 'agent_end'; ai.toolResult(callId, { ok: true }, false);
      await Promise.race([new Promise(r => ai.once('responseDone', r)), new Promise(r => setTimeout(r, 4000))]);
      await waitDrained(media); return call.hangup();
    }
    if (name === 'transfer_to_human') {
      if (!cfg.transferTo) return ai.toolResult(callId, { ok: false, message: 'אין נציג זמין כרגע. אמור ללקוח שנחזור אליו בהקדם ושמור את פרטיו.' });
      busy = true; ai.toolResult(callId, { ok: true, message: 'אמור ללקוח שאתה מעביר אותו לנציג' });
      await new Promise(r => ai.once('responseDone', r)); await waitDrained(media);
      const ok = await call.transfer(cfg.transferTo);
      rec.endReason = ok ? 'transferred' : 'transfer_failed';
      if (!ok) { busy = false; ai.toolResult(callId, { ok: false, message: 'ההעברה נכשלה. התנצל, שמור את הפרטים ואמור שנחזור אליו.' }); }
      return;
    }
    if (!['save_details'].includes(name)) ai.toolResult(callId, { ok: false, error: `אין כלי בשם ${name}` });
  });
  ai.on('closed', why => { if (call.state !== 'ended') { log.warn('[ai] closed during call', why); if (cfg.transferTo) call.transfer(cfg.transferTo); else call.hangup(); } });

  const limit = setTimeout(() => { rec.endReason = 'time_limit'; call.hangup(); }, cfg.maxCallSec * 1000);
  call.on('ended', async reason => {
    clearTimeout(limit); clearInterval(statTimer); stopIdle();
    rec.usage = usageSummary(ai.usage, cfg.model);
    if (rec.usage) log.info(`[usage] ${rec.usage.inputTokens} in (${rec.usage.audioIn} audio) + ${rec.usage.outputTokens} out (${rec.usage.audioOut} audio) tokens, ${rec.usage.responses} answers ≈ $${rec.usage.costUsd}`);
    ai.close(); await media.close();
    rec.endReason ||= reason;
    rec.endedAt = new Date().toISOString();
    rec.durationSec = Math.round((Date.now() - started) / 1000);
    log.info(`[call] ended (${rec.endReason}) after ${rec.durationSec}s`);
    if (rec.mode === 'owner') await requestJson(cfg.ownerWebhook, { event: 'call_end', ...rec }, { timeoutMs: 10000, secret: cfg.ownerSecret, log });
    else if (cfg.webhook) await postJson(cfg.webhook, rec);
  });
}

async function main() {
  if (!cfg.openaiKey) throw new Error('Missing OPENAI_API_KEY');
  let cred;
  if (env('SIP_USERNAME') && env('SIP_PASSWORD')) {
    // Plain SIP like MicroSIP: username + password, unencrypted (browser calls and encryption off on the account).
    cred = { transport: 'udp', user: env('SIP_USERNAME'), authUser: env('SIP_AUTH_USER') || env('SIP_USERNAME'), password: env('SIP_PASSWORD'),
      server: env('SIP_SERVER', 'sip.yemot.co.il'), serverPort: Number(env('SIP_SERVER_PORT', '5060')), localPort: Number(env('SIP_LOCAL_PORT', '5070')), domain: env('SIP_DOMAIN', 'sip.yemot.co.il') };
    log.info(`[boot] version ${VERSION} — plain SIP mode (no encryption) as ${cred.user}`);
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
    res.end(JSON.stringify({ service: 'MARK Voice Agent', version: VERSION, registered: ua.registered, activeCalls: ua.calls.size }));
  }).listen(cfg.port, () => log.info(`[boot] status page on :${cfg.port}`));

  const bye = () => { log.info('[boot] shutting down'); ua.stop(); setTimeout(() => process.exit(0), 1500); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}

process.on('unhandledRejection', e => log.error('[process] unhandled', e && e.stack || e));
process.on('uncaughtException', e => log.error('[process] uncaught', e && e.stack || e));

main().catch(e => { log.error('[boot] fatal:', e.message); process.exit(1); });
