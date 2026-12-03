// Minimal SIP user agent, enough to register to Yemot and answer incoming calls.
// Two transports: 'ws' (WebSocket, like the Yemot browser softphone, encrypted WebRTC media)
// and 'udp' (plain SIP like MicroSIP, username + password, unencrypted RTP).
const crypto = require('crypto');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const dgram = require('dgram');
const dns = require('dns').promises;
const { proxyAgent } = require('./yemot');

const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const rand = (n = 10) => crypto.randomBytes(n).toString('hex').slice(0, n);
const COMPACT = { v: 'via', f: 'from', t: 'to', i: 'call-id', m: 'contact', l: 'content-length', c: 'content-type', k: 'supported' };
const EXTRA = 'X-YemotFromWebRTC: true';

function parse(raw) {
  const sep = raw.indexOf('\r\n\r\n');
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  const body = sep >= 0 ? raw.slice(sep + 4) : '';
  const lines = head.split('\r\n');
  const first = lines.shift();
  const headers = {};
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    let name = line.slice(0, i).trim().toLowerCase();
    name = COMPACT[name] || name;
    (headers[name] ||= []).push(line.slice(i + 1).trim());
  }
  const msg = { headers, body, h: n => (headers[n.toLowerCase()] || [])[0] || '' };
  if (first.startsWith('SIP/2.0')) {
    const m = first.match(/^SIP\/2\.0 (\d{3}) ?(.*)$/);
    msg.status = Number(m[1]); msg.reason = m[2];
  } else {
    const [method, uri] = first.split(' ');
    msg.method = method; msg.uri = uri;
  }
  msg.cseq = (() => { const [n, meth] = msg.h('cseq').split(/\s+/); return { n: Number(n), method: meth }; })();
  return msg;
}

const tagOf = hdr => (hdr.match(/;\s*tag=([^;>\s]+)/i) || [])[1] || '';
const uriOf = hdr => (hdr.match(/<([^>]+)>/) || [null, hdr.split(';')[0]])[1].trim();
const userOf = hdr => (uriOf(hdr).match(/^sips?:([^@;]+)@/) || [])[1] || '';
const nameOf = hdr => { const m = hdr.match(/^\s*"([^"]*)"/) || hdr.match(/^\s*([^<"]+?)\s*</); return m ? m[1].trim() : ''; };

function parseChallenge(h) {
  const out = {};
  h.replace(/^Digest\s+/i, '').replace(/(\w+)=("([^"]*)"|([^,\s]+))/g, (_, k, __, q, u) => { out[k.toLowerCase()] = q !== undefined ? q : u; });
  return out;
}

class SipUA extends EventEmitter {
  constructor({ user, ha1, realm, password, authUser, transport = 'ws', server = 'sip.yemot.co.il', serverPort = 5060, localPort = 5070, domain = 'sip.yemot.co.il', wsUrl = 'wss://sip.yemot.co.il/ws', origin = 'https://tzvi-mark.uk', expires = 300, log = console }) {
    super();
    Object.assign(this, { user, ha1, realm, password, authUser: authUser || user, transport, server, serverPort, localPort, domain, wsUrl, origin, expires, log });
    if (transport === 'udp') {
      this.publicIp = '0.0.0.0'; this.publicPort = localPort; // learned from the server's Via received/rport
    } else {
      this.host = rand(12) + '.invalid';
    }
    this._setContact();
    this.regCallId = rand(20);
    this.regCseq = 0;
    this.regTag = rand(10);
    this.calls = new Map(); // Call-ID -> Call
    this.registered = false;
    this.stopped = false;
    this.backoff = 1000;
  }

  _setContact() {
    this.contact = this.transport === 'udp'
      ? `<sip:${this.user}@${this.publicIp}:${this.publicPort};transport=udp>`
      : `<sip:${this.user}@${this.host};transport=ws>`;
  }

  via() {
    return this.transport === 'udp'
      ? `Via: SIP/2.0/UDP ${this.publicIp}:${this.publicPort};rport;branch=z9hG4bK${rand(16)}`
      : `Via: SIP/2.0/WSS ${this.host};branch=z9hG4bK${rand(16)}`;
  }

  start() { this.stopped = false; this.transport === 'udp' ? this._startUdp() : this._connect(); }

  async _startUdp() {
    const sock = dgram.createSocket('udp4');
    this.sock = sock;
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      if (!text.trim()) return; // keepalive
      try { const m = parse(text); m.rinfo = rinfo; this._onMessage(m); } catch (e) { this.log.error('[sip] bad message', e); }
    });
    sock.on('error', e => this.log.error('[sip] udp error', e.message));
    await new Promise(r => sock.bind(this.localPort, r));
    try { this.serverIp = /^\d+\.\d+\.\d+\.\d+$/.test(this.server) ? this.server : (await dns.lookup(this.server, { family: 4 })).address; }
    catch (e) { this.log.error('[sip] cannot resolve', this.server, e.message); return setTimeout(() => this._startUdp(), 10000); }
    try { this.publicIp = require('os').networkInterfaces && Object.values(require('os').networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal).address; } catch (e) {}
    this._setContact();
    this.log.info(`[sip] udp ${this.localPort} -> ${this.server} (${this.serverIp}:${this.serverPort})`);
    this._register(this.expires);
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this._sendTo('\r\n\r\n'), 20000); // keep the NAT mapping open
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.regTimer); clearInterval(this.pingTimer);
    try { if (this.registered) this._register(0); } catch (e) {}
    setTimeout(() => { try { this.ws && this.ws.close(); } catch (e) {} try { this.sock && this.sock.close(); } catch (e) {} }, 300);
  }

  _connect() {
    const ws = new WebSocket(this.wsUrl, ['sip'], { origin: this.origin, agent: this.wsUrl.startsWith('ws://') ? undefined : proxyAgent() });
    this.ws = ws;
    ws.on('open', () => {
      this.log.info('[sip] connected');
      this.backoff = 1000;
      this._register(this.expires);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => { try { ws.ping(); } catch (e) {} }, 25000);
    });
    ws.on('message', data => { try { this._onMessage(parse(String(data))); } catch (e) { this.log.error('[sip] bad message', e); } });
    ws.on('close', () => {
      this.registered = false; clearInterval(this.pingTimer); clearTimeout(this.regTimer);
      this.emit('unregistered');
      if (this.stopped) return;
      this.log.warn(`[sip] disconnected, retrying in ${this.backoff / 1000}s`);
      setTimeout(() => this._connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    });
    ws.on('error', e => this.log.error('[sip] ws error', e.message));
  }

  _send(text, rinfo) {
    if (this.transport === 'udp') return this._sendTo(text, rinfo);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(text);
  }

  _sendTo(text, rinfo) {
    if (!this.sock || !this.serverIp) return;
    const port = rinfo ? rinfo.port : this.serverPort, addr = rinfo ? rinfo.address : this.serverIp;
    this.sock.send(Buffer.from(text), port, addr);
  }

  // UDP is unreliable: resend a request until a response arrives (RFC 3261 timer A, simplified).
  _sendReliable(key, text, rinfo) {
    if (this.transport !== 'udp') return this._send(text, rinfo);
    this._retx ||= new Map();
    clearTimeout((this._retx.get(key) || {}).t);
    let wait = 500, tries = 0;
    const go = () => { this._sendTo(text, rinfo); if (++tries < 7) { this._retx.set(key, { t: setTimeout(go, wait) }); wait = Math.min(wait * 2, 4000); } };
    go();
  }
  _ackRetx(key) { if (this._retx && this._retx.has(key)) { clearTimeout(this._retx.get(key).t); this._retx.delete(key); } }

  _auth(chal, method, uri) {
    const c = parseChallenge(chal);
    if (!this.password && c.realm && c.realm !== this.realm) this.log.warn(`[sip] realm mismatch: server=${c.realm} link=${this.realm}`);
    const cnonce = rand(16), nc = '00000001';
    const ha1 = this.password ? md5(`${this.authUser}:${c.realm}:${this.password}`) : this.ha1;
    const ha2 = md5(`${method}:${uri}`);
    const qop = (c.qop || '').split(',').map(s => s.trim()).includes('auth') ? 'auth' : '';
    const response = qop ? md5(`${ha1}:${c.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${c.nonce}:${ha2}`);
    let h = `Digest algorithm=MD5, username="${this.authUser}", realm="${c.realm}", nonce="${c.nonce}", uri="${uri}", response="${response}"`;
    if (c.opaque) h += `, opaque="${c.opaque}"`;
    if (qop) h += `, qop=${qop}, cnonce="${cnonce}", nc=${nc}`;
    return h;
  }

  _register(expires, authHeader) {
    const uri = `sip:${this.domain}`;
    const lines = [
      `REGISTER ${uri} SIP/2.0`,
      this.via(),
      'Max-Forwards: 69',
      `To: <sip:${this.user}@${this.domain}>`,
      `From: <sip:${this.user}@${this.domain}>;tag=${this.regTag}`,
      `Call-ID: ${this.regCallId}`,
      `CSeq: ${++this.regCseq} REGISTER`,
      `Contact: ${this.contact};expires=${expires}`,
      `Expires: ${expires}`,
      'Allow: INVITE,ACK,CANCEL,BYE,REFER,OPTIONS,INFO,NOTIFY,UPDATE',
      'Supported: path,gruu,outbound',
      'User-Agent: MARK Voice Agent',
    ];
    if (authHeader) lines.push(authHeader);
    lines.push('Content-Length: 0', '', '');
    this._pendingRegister = { expires, tried: !!authHeader };
    this._sendReliable('REGISTER', lines.join('\r\n'));
  }

  // Outgoing call (plain SIP mode). Returns an OutCall that emits 'progress', 'answered' (with SDP) and 'ended'.
  dial(number, sdp, { ringSeconds = 25 } = {}) {
    const call = new OutCall(this, number, sdp, ringSeconds);
    this.calls.set(call.callId, call);
    call._sendInvite();
    return call;
  }

  _onMessage(msg) {
    if (msg.method && msg.method !== 'OPTIONS') this.log.info(`[sip] <- ${msg.method} cseq=${msg.cseq.n}${msg.body ? ' (with SDP)' : ''}`);
    if (msg.status && msg.cseq.method !== 'REGISTER') this.log.info(`[sip] <- ${msg.status} ${msg.reason} for ${msg.cseq.method}`);
    if (msg.status) return this._onResponse(msg);
    const callId = msg.h('call-id');
    switch (msg.method) {
      case 'INVITE': {
        const existing = this.calls.get(callId);
        if (existing && msg.cseq.n === existing.invite.cseq.n) return; // retransmission of the INVITE we are handling
        if (existing) return existing._onReinvite(msg);
        const call = new Call(this, msg);
        this.calls.set(callId, call);
        call.respond(msg, 100, 'Trying');
        this.emit('invite', call);
        return;
      }
      case 'ACK': { this._ackRetx('200:' + callId); const c = this.calls.get(callId); if (c) c._onAck(msg); return; }
      case 'CANCEL': {
        const c = this.calls.get(callId);
        this._respondRaw(msg, 200, 'OK');
        if (c) c._onCancel();
        return;
      }
      case 'BYE': {
        const c = this.calls.get(callId);
        this._respondRaw(msg, c ? 200 : 481, c ? 'OK' : 'Call/Transaction Does Not Exist');
        if (c) c._ended('remote_bye');
        return;
      }
      case 'INFO': {
        this._respondRaw(msg, 200, 'OK');
        const d = (msg.body.match(/Signal\s*=\s*([0-9*#A-D])/i) || [])[1];
        const c = this.calls.get(callId);
        if (d && c) c.emit('dtmf', d);
        return;
      }
      case 'UPDATE': { // session refresh without SDP, or with SDP: keep our media as is
        const c = this.calls.get(callId);
        if (!c) return this._respondRaw(msg, 481, 'Call/Transaction Does Not Exist');
        return msg.body ? c._onReinvite(msg) : c.respond(msg, 200, 'OK', [`Contact: ${this.contact}`]);
      }
      case 'NOTIFY': { // progress of a transfer we asked for: body is a SIP status line (message/sipfrag)
        this._respondRaw(msg, 200, 'OK');
        const code = +((msg.body || '').match(/SIP\/2\.0\s+(\d{3})/) || [])[1];
        const c = this.calls.get(callId);
        if (c && code && /refer/i.test(msg.h('event') || '')) c.emit('referStatus', code);
        return;
      }
      case 'OPTIONS': case 'MESSAGE':
        return this._respondRaw(msg, 200, 'OK');
      default:
        return this._respondRaw(msg, 405, 'Method Not Allowed');
    }
  }

  _onResponse(msg) {
    if (msg.cseq.method === 'REGISTER' && msg.h('call-id') === this.regCallId) {
      this._ackRetx('REGISTER');
      if (this.transport === 'udp') {
        const via = msg.h('via');
        const ip = (via.match(/received=([\d.]+)/) || [])[1], port = Number((via.match(/rport=(\d+)/) || [])[1]);
        if (ip && (ip !== this.publicIp || (port && port !== this.publicPort))) {
          this.publicIp = ip; if (port) this.publicPort = port; this._setContact();
          this.log.info(`[sip] public address ${ip}:${this.publicPort}`);
          if (msg.status >= 200 && msg.status < 300 && this._pendingRegister.expires) return this._register(this.expires); // re-register with the right Contact
        }
      }
      if ((msg.status === 401 || msg.status === 407) && !this._pendingRegister.tried) {
        const chal = msg.h(msg.status === 401 ? 'www-authenticate' : 'proxy-authenticate');
        const name = msg.status === 401 ? 'Authorization' : 'Proxy-Authorization';
        return this._register(this._pendingRegister.expires, `${name}: ${this._auth(chal, 'REGISTER', `sip:${this.domain}`)}`);
      }
      if (msg.status >= 200 && msg.status < 300) {
        if (this._pendingRegister.expires === 0) { this.registered = false; return this.emit('unregistered'); }
        const granted = Number((msg.h('contact').match(/expires=(\d+)/) || [])[1] || msg.h('expires') || this.expires);
        this.registered = true;
        this.emit('registered');
        clearTimeout(this.regTimer);
        this.regTimer = setTimeout(() => this._register(this.expires), Math.max(30, granted * 0.8) * 1000);
        return;
      }
      if (msg.status >= 300) {
        this.registered = false;
        this.emit('registrationFailed', `${msg.status} ${msg.reason}`);
        clearTimeout(this.regTimer);
        this.regTimer = setTimeout(() => this._register(this.expires), 30000);
      }
      return;
    }
    const call = this.calls.get(msg.h('call-id'));
    if (call) call._onResponse(msg);
  }

  _respondRaw(req, status, reason, extra = [], body = '', toTag) {
    let to = req.h('to');
    if (toTag && !tagOf(to)) to += `;tag=${toTag}`;
    const lines = [`SIP/2.0 ${status} ${reason}`];
    for (const v of req.headers.via || []) lines.push(`Via: ${v}`);
    if (req.method === 'INVITE' && status >= 200 && status < 300) for (const rr of req.headers['record-route'] || []) lines.push(`Record-Route: ${rr}`);
    lines.push(`From: ${req.h('from')}`, `To: ${to}`, `Call-ID: ${req.h('call-id')}`, `CSeq: ${req.h('cseq')}`, ...extra);
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
    const text = lines.join('\r\n');
    if (this.transport === 'udp' && req.method === 'INVITE' && status >= 200 && status < 300) this._sendReliable('200:' + req.h('call-id'), text, req.rinfo); // until ACK
    else this._send(text, req.rinfo);
    return text;
  }
}

class Call extends EventEmitter {
  constructor(ua, invite) {
    super();
    this.ua = ua;
    this.invite = invite;
    this.callId = invite.h('call-id');
    this.localTag = rand(10);
    this.remoteFrom = invite.h('from');
    this.localTo = invite.h('to');
    this.remoteTarget = uriOf(invite.h('contact')) || uriOf(invite.h('from'));
    this.routeSet = (invite.headers['record-route'] || []).flatMap(r => r.split(/,(?=\s*<)/)).map(s => s.trim());
    this.localCseq = Math.floor(Math.random() * 10000) + 1;
    this.caller = nameOf(this.remoteFrom).match(/\d/) ? nameOf(this.remoteFrom) : userOf(this.remoteFrom);
    const decode = v => { try { return decodeURIComponent(v); } catch (e) { return v; } };
    this.path = decode(invite.h('x-yemot-path') || '');
    this.pathName = decode(invite.h('x-yemot-path-name') || '');
    this.state = 'incoming';
    this.pending = new Map(); // cseq -> {resolve, method, lines, tried}
  }

  respond(req, status, reason, extra = [], body = '') {
    this.ua._respondRaw(req, status, reason, extra, body, status > 100 ? this.localTag : undefined);
  }

  ringing() { if (this.state === 'incoming') this.respond(this.invite, 180, 'Ringing', [`Contact: ${this.ua.contact}`]); }

  answer(sdp) {
    if (this.state !== 'incoming') return false;
    this.localSdp = sdp;
    this.state = 'answered';
    this.respond(this.invite, 200, 'OK', [`Contact: ${this.ua.contact}`, 'Allow: INVITE,ACK,CANCEL,BYE,REFER,OPTIONS,INFO,NOTIFY,UPDATE', 'Supported: replaces', EXTRA, 'Content-Type: application/sdp'], sdp);
    return true;
  }

  reject(status = 486, reason = 'Busy Here') {
    this.respond(this.invite, status, reason);
    this._ended('rejected');
  }

  _onReinvite(req) {
    // Keep the same media; answer re-INVITEs (holds, refreshes) with our existing SDP.
    this.respond(req, 200, 'OK', [`Contact: ${this.ua.contact}`, EXTRA, 'Content-Type: application/sdp'], this.localSdp || '');
  }

  _onAck() { if (this.state === 'answered') { this.state = 'confirmed'; this.emit('confirmed'); } }
  _onCancel() { if (this.state === 'incoming') { this.respond(this.invite, 487, 'Request Terminated'); this._ended('canceled'); } }

  _request(method, extra = [], body = '', authHeader, cseq) {
    const n = cseq || ++this.localCseq;
    const to = this.remoteFrom; // remote party (their From incl. tag)
    const from = this.localTo + (tagOf(this.localTo) ? '' : `;tag=${this.localTag}`);
    const lines = [
      `${method} ${this.remoteTarget} SIP/2.0`,
      this.ua.via(),
      'Max-Forwards: 69',
      `To: ${to}`, `From: ${from}`, `Call-ID: ${this.callId}`, `CSeq: ${n} ${method}`,
      ...this.routeSet.map(r => `Route: ${r}`),
      `Contact: ${this.ua.contact}`, EXTRA, ...extra,
    ];
    if (authHeader) lines.push(authHeader);
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
    return new Promise(resolve => {
      this.pending.set(n, { resolve, method, extra, body, tried: !!authHeader });
      this.ua._sendReliable(`${this.callId}:${n}`, lines.join('\r\n'), this.invite.rinfo);
      setTimeout(() => { if (this.pending.has(n)) { this.pending.delete(n); resolve({ status: 408 }); } }, 10000);
    });
  }

  _onResponse(msg) {
    this.ua._ackRetx(`${this.callId}:${msg.cseq.n}`);
    const p = this.pending.get(msg.cseq.n);
    if (!p || msg.status < 200) return;
    this.pending.delete(msg.cseq.n);
    if ((msg.status === 401 || msg.status === 407) && !p.tried) {
      const chal = msg.h(msg.status === 401 ? 'www-authenticate' : 'proxy-authenticate');
      const name = msg.status === 401 ? 'Authorization' : 'Proxy-Authorization';
      return this._request(p.method, p.extra, p.body, `${name}: ${this.ua._auth(chal, p.method, this.remoteTarget)}`).then(p.resolve);
    }
    p.resolve(msg);
  }

  async hangup() {
    if (this.state === 'ended') return;
    if (this.state === 'incoming') return this.reject(480, 'Temporarily Unavailable');
    await this._request('BYE');
    this._ended('local_bye');
  }

  // Blind transfer to a number or extension (Yemot's dialer uses the same REFER).
  async transfer(target) {
    const referTo = /^sips?:/.test(target) ? target : `sip:${target}@${this.ua.domain}`;
    const res = await this._request('REFER', [`Refer-To: <${referTo}>`, `Referred-By: <sip:${this.ua.user}@${this.ua.domain}>`]);
    return res.status >= 200 && res.status < 300;
  }

  _ended(reason) {
    if (this.state === 'ended') return;
    this.state = 'ended';
    this.ua.calls.delete(this.callId);
    this.emit('ended', reason);
  }
}

// A call we place. In-dialog requests (BYE, REFER) reuse Call: From = us (localTo), To = them (remoteFrom).
class OutCall extends Call {
  constructor(ua, number, sdp, ringSeconds) {
    super(ua, { h: () => '', headers: {}, cseq: { n: -1 }, rinfo: undefined });
    this.callId = `${rand(20)}@mark`;
    this.number = this.caller = String(number);
    this.localTo = `<sip:${ua.user}@${ua.domain}>;tag=${this.localTag}`;
    this.inviteTo = `<sip:${this.number}@${ua.domain}>`;
    this.remoteFrom = this.inviteTo;
    this.remoteTarget = this.requestUri = `sip:${this.number}@${ua.domain}`;
    this.routeSet = [];
    this.localSdp = sdp;
    this.inviteCseq = 0;
    this.state = 'calling';
    this.direction = 'out';
    this.ringSeconds = ringSeconds;
  }

  _via() {
    return this.ua.transport === 'udp'
      ? `Via: SIP/2.0/UDP ${this.ua.publicIp}:${this.ua.publicPort};rport;branch=${this.branch}`
      : `Via: SIP/2.0/WSS ${this.ua.host};branch=${this.branch}`;
  }

  _sendInvite(authHeader) {
    this.inviteCseq++;
    this.branch = `z9hG4bK${rand(16)}`;
    this.authHeader = authHeader;
    const lines = [
      `INVITE ${this.requestUri} SIP/2.0`, this._via(), 'Max-Forwards: 70',
      `From: ${this.localTo}`, `To: ${this.inviteTo}`, `Call-ID: ${this.callId}`, `CSeq: ${this.inviteCseq} INVITE`,
      `Contact: ${this.ua.contact}`, 'Allow: INVITE,ACK,CANCEL,BYE,REFER,OPTIONS,INFO,NOTIFY,UPDATE', 'User-Agent: MARK Voice Agent',
      ...(authHeader ? [authHeader] : []),
      'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(this.localSdp)}`, '', this.localSdp,
    ];
    this.ua._sendReliable(`${this.callId}:inv`, lines.join('\r\n'));
    clearTimeout(this.ringTimer);
    this.ringTimer = setTimeout(() => this.cancel('no_answer'), this.ringSeconds * 1000);
  }

  // ACK for a final non-2xx answer: same branch as the INVITE (RFC 3261 17.1.1.3).
  _ackFailure(msg) {
    this.ua._send([`ACK ${this.requestUri} SIP/2.0`, this._via(), 'Max-Forwards: 70', `From: ${this.localTo}`, `To: ${msg.h('to')}`,
      `Call-ID: ${this.callId}`, `CSeq: ${this.inviteCseq} ACK`, 'Content-Length: 0', '', ''].join('\r\n'));
  }

  // ACK for 200 OK: a new transaction, sent along the dialog's route to the remote target.
  _ackSuccess() {
    this.ua._send([`ACK ${this.remoteTarget} SIP/2.0`, this.ua.via(), 'Max-Forwards: 70', `From: ${this.localTo}`, `To: ${this.remoteFrom}`,
      `Call-ID: ${this.callId}`, `CSeq: ${this.inviteCseq} ACK`, ...this.routeSet.map(r => `Route: ${r}`), 'Content-Length: 0', '', ''].join('\r\n'));
  }

  cancel(reason = 'canceled') {
    if (this.state !== 'calling' && this.state !== 'ringing') return;
    this.cancelReason = reason;
    this.ua._ackRetx(`${this.callId}:inv`);
    if (!this.gotProvisional) return this._ended(reason); // nothing to cancel on the wire yet
    this.ua._sendReliable(`${this.callId}:cancel`, [`CANCEL ${this.requestUri} SIP/2.0`, this._via(), 'Max-Forwards: 70', `From: ${this.localTo}`, `To: ${this.inviteTo}`,
      `Call-ID: ${this.callId}`, `CSeq: ${this.inviteCseq} CANCEL`, 'Content-Length: 0', '', ''].join('\r\n'));
    setTimeout(() => this._ended(reason), 8000); // if the 487 never comes
  }

  _onResponse(msg) {
    if (msg.cseq.method === 'CANCEL') return this.ua._ackRetx(`${this.callId}:cancel`);
    if (msg.cseq.method !== 'INVITE') return super._onResponse(msg);
    if (msg.cseq.n !== this.inviteCseq) return;
    this.ua._ackRetx(`${this.callId}:inv`);
    if (msg.status < 200) {
      this.gotProvisional = true;
      if ((msg.status === 180 || msg.status === 183) && this.state === 'calling') { this.state = 'ringing'; this.emit('progress', msg.status); }
      if (this.cancelReason && this.state !== 'ended') this.cancel(this.cancelReason);
      return;
    }
    if (msg.status >= 300) {
      this._ackFailure(msg);
      if ((msg.status === 401 || msg.status === 407) && !this.authTried && this.state !== 'ended' && !this.cancelReason) {
        this.authTried = true;
        const chal = msg.h(msg.status === 401 ? 'www-authenticate' : 'proxy-authenticate');
        return this._sendInvite(`${msg.status === 401 ? 'Authorization' : 'Proxy-Authorization'}: ${this.ua._auth(chal, 'INVITE', this.requestUri)}`);
      }
      clearTimeout(this.ringTimer);
      const st = msg.status;
      const reason = this.cancelReason || (st === 486 || st === 600 ? 'busy' : st === 603 ? 'rejected' : st === 404 || st === 484 || st === 604 ? 'bad_number'
        : st === 480 || st === 408 || st === 487 ? 'no_answer' : 'failed');
      this.failure = `${st} ${msg.reason}`;
      return this._ended(reason);
    }
    // 2xx
    if (this.state === 'confirmed' || this.state === 'ended') { if (this.state === 'confirmed') this._ackSuccess(); return; } // retransmitted 200
    clearTimeout(this.ringTimer);
    this.remoteFrom = msg.h('to');
    this.remoteTarget = uriOf(msg.h('contact')) || this.requestUri;
    this.routeSet = (msg.headers['record-route'] || []).flatMap(r => r.split(/,(?=\s*<)/)).map(x => x.trim()).reverse();
    this.state = 'confirmed';
    this._ackSuccess();
    if (this.cancelReason) { this.hangup(); return; } // answered just as we gave up
    this.emit('answered', msg.body);
  }

  async hangup() {
    if (this.state === 'calling' || this.state === 'ringing') return this.cancel('canceled');
    if (this.state === 'ended') return;
    await this._request('BYE');
    this._ended('local_bye');
  }

  _ended(reason) { clearTimeout(this.ringTimer); super._ended(reason); }
}

module.exports = { SipUA, parse, md5 };
