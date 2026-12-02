// Plain RTP audio leg (no encryption), for the 'udp' SIP mode. Same interface as Media.
const dgram = require('dgram');
const { Media, FRAME } = require('./media');

class RtpMedia extends Media {
  constructor({ publicIp, portMin = 40000, portMax = 40199, log = console } = {}) {
    super({ log });
    this.publicIp = publicIp;
    this.portMin = portMin; this.portMax = portMax;
  }

  async _bind() {
    const span = this.portMax - this.portMin + 1;
    for (let i = 0; i < 20; i++) {
      const port = this.portMin + 2 * Math.floor(Math.random() * Math.floor(span / 2)); // even port
      const sock = dgram.createSocket('udp4');
      try {
        await new Promise((res, rej) => { sock.once('error', rej); sock.bind(port, () => { sock.off('error', rej); res(); }); });
        return { sock, port };
      } catch (e) { try { sock.close(); } catch (_) {} }
    }
    throw new Error('no free RTP port');
  }

  async _open() {
    const { sock, port } = await this._bind();
    this.sock = sock; this.localPort = port;
    this.stats = { rx: 0, rxByPt: {}, rxSsrcs: new Set(), tx: 0 };
    sock.on('message', (buf, rinfo) => this._onRtp(buf, rinfo));
    sock.on('error', e => this.log.error('[rtp] socket error', e.message));
  }

  // Outgoing call: we offer G.711 (A-law first, like Israeli carriers) and wait for the answer.
  async offer() {
    await this._open();
    this.dtmfPt = 101;
    return [
      'v=0', `o=- ${Date.now()} 1 IN IP4 ${this.publicIp}`, 's=MARK Voice Agent', `c=IN IP4 ${this.publicIp}`, 't=0 0',
      `m=audio ${this.localPort} RTP/AVP 8 0 101`,
      'a=rtpmap:8 PCMA/8000', 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-16',
      'a=ptime:20', 'a=sendrecv', '',
    ].join('\r\n');
  }

  setAnswer(answerSdp) {
    this.offerSummary = answerSdp.split(/\r?\n/).filter(l => /^(m=audio|c=IN|a=rtpmap|a=sendrecv|a=crypto)/.test(l)).join(' | ');
    const m = answerSdp.match(/^m=audio (\d+) \S+ ([\d ]+)/m);
    if (!m) throw new Error('No audio in the answer');
    const pick = m[2].trim().split(/\s+/).map(Number).find(p => p === 0 || p === 8);
    if (pick === undefined) throw new Error('The other side did not accept G.711');
    this.payloadType = pick; this.codec = pick === 8 ? 'pcma' : 'pcmu';
    const te = (answerSdp.match(/^a=rtpmap:(\d+) telephone-event\/8000/mi) || [])[1];
    this.dtmfPt = te ? Number(te) : null;
    this.remote = { address: (answerSdp.match(/^c=IN IP4 ([\d.]+)/m) || [])[1], port: Number(m[1]) };
    this.connected = true;
    setImmediate(() => { this.log.info(`[media] rtp ${this.localPort} -> ${this.remote.address}:${this.remote.port}`); this.emit('connected'); });
    this._startPacer();
  }

  async answer(offerSdp) {
    this.offerSummary = offerSdp.split(/\r?\n/).filter(l => /^(m=audio|c=IN|a=rtpmap|a=sendrecv|a=sendonly|a=recvonly|a=inactive|a=crypto)/.test(l)).join(' | ');
    if (/^m=audio \d+ RTP\/S?AVPF?/m.test(offerSdp) && /RTP\/SAVP/.test(offerSdp)) throw new Error('The call is encrypted (SRTP). Turn off encryption on this SIP account in Yemot.');
    const m = offerSdp.match(/^m=audio (\d+) \S+ ([\d ]+)/m);
    if (!m) throw new Error('No audio in the offer');
    const pts = m[2].trim().split(/\s+/).map(Number);
    const cLine = (offerSdp.match(/^c=IN IP4 ([\d.]+)/m) || [])[1];
    this.remote = { address: cLine, port: Number(m[1]) };
    const pick = pts.find(p => p === 0 || p === 8);
    if (pick === undefined) throw new Error('No G.711 codec in the offer (only PCMU/PCMA are supported)');
    this.payloadType = pick; this.codec = pick === 8 ? 'pcma' : 'pcmu';
    const te = (offerSdp.match(/^a=rtpmap:(\d+) telephone-event\/8000/mi) || [])[1];
    this.dtmfPt = te ? Number(te) : null;

    await this._open();
    const port = this.localPort;

    const fmts = [pick, ...(this.dtmfPt != null ? [this.dtmfPt] : [])];
    const sdp = [
      'v=0', `o=- ${Date.now()} 1 IN IP4 ${this.publicIp}`, 's=MARK Voice Agent', `c=IN IP4 ${this.publicIp}`, 't=0 0',
      `m=audio ${port} RTP/AVP ${fmts.join(' ')}`,
      `a=rtpmap:${pick} ${pick === 8 ? 'PCMA' : 'PCMU'}/8000`,
      ...(this.dtmfPt != null ? [`a=rtpmap:${this.dtmfPt} telephone-event/8000`, `a=fmtp:${this.dtmfPt} 0-16`] : []),
      'a=ptime:20', 'a=sendrecv', '',
    ].join('\r\n');
    this.connected = true;
    setImmediate(() => { this.log.info(`[media] rtp ${port} -> ${this.remote.address}:${this.remote.port}`); this.emit('connected'); });
    this._startPacer();
    return sdp;
  }

  _onRtp(buf, rinfo) {
    if (buf.length < 12 || (buf[0] >> 6) !== 2) return;
    // Symmetric RTP: answer to wherever the caller's audio really comes from (works through NAT).
    if (!this.latched && this.remote) { this.latched = true; if (rinfo.address !== this.remote.address || rinfo.port !== this.remote.port) this.log.info(`[media] latched to ${rinfo.address}:${rinfo.port}`); this.remote = { address: rinfo.address, port: rinfo.port }; }
    const cc = buf[0] & 0x0f, hasExt = buf[0] & 0x10, hasPad = buf[0] & 0x20;
    const pt = buf[1] & 0x7f;
    let off = 12 + cc * 4;
    if (hasExt && buf.length >= off + 4) off += 4 + buf.readUInt16BE(off + 2) * 4;
    let end = buf.length;
    if (hasPad) end -= buf[buf.length - 1];
    const payload = buf.subarray(off, end);
    this.stats.rx++; this.stats.rxByPt[pt] = (this.stats.rxByPt[pt] || 0) + 1; this.stats.rxSsrcs.add(buf.readUInt32BE(8));
    if (pt === this.payloadType) this.emit('audio', payload);
    else if (pt === this.dtmfPt && payload.length >= 4) this._dtmf({ payload, header: { timestamp: buf.readUInt32BE(4) } });
  }

  _sendFrame(payload, marker) {
    if (!this.sock || !this.remote || !this.remote.address) return;
    this.seq = (this.seq + 1) & 0xffff;
    this.ts = (this.ts + FRAME) >>> 0;
    const h = Buffer.alloc(12);
    h[0] = 0x80; h[1] = (marker ? 0x80 : 0) | this.payloadType;
    h.writeUInt16BE(this.seq, 2); h.writeUInt32BE(this.ts, 4); h.writeUInt32BE(this.ssrc, 8);
    this.sock.send(Buffer.concat([h, payload]), this.remote.port, this.remote.address);
    this.stats.tx++;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    try { this.sock && this.sock.close(); } catch (e) {}
  }
}

module.exports = { RtpMedia };
