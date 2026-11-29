// WebRTC audio leg (werift): answers Yemot's SDP offer and exchanges G.711 frames.
const { EventEmitter } = require('events');
const { RTCPeerConnection, MediaStreamTrack, RtpPacket, RtpHeader, usePCMU, usePCMA } = require('werift');

const FRAME = 160; // 20 ms at 8 kHz, 1 byte per sample (G.711)

class Media extends EventEmitter {
  constructor({ iceServers = [{ urls: 'stun:stun.l.google.com:19302' }], log = console } = {}) {
    super();
    this.iceServers = iceServers;
    this.log = log;
    this.queue = [];
    this.seq = Math.floor(Math.random() * 30000);
    this.ts = Math.floor(Math.random() * 1e6);
    this.ssrc = Math.floor(Math.random() * 0xffffffff) >>> 0;
    this.codec = 'pcmu';
  }

  async answer(offerSdp) {
    this.offerSummary = offerSdp.split(/\r?\n/).filter(l => /^(m=audio|a=rtpmap|a=ssrc:\d+ cname|a=ice-lite|a=setup|a=group)/.test(l)).join(' | ');
    const pc = new RTCPeerConnection({ codecs: { audio: [usePCMU(), usePCMA()], video: [] }, iceServers: this.iceServers });
    this.pc = pc;
    this.track = new MediaStreamTrack({ kind: 'audio' });
    pc.onRemoteTransceiverAdded.subscribe(t => this._wire(t));
    pc.connectionStateChange.subscribe(s => {
      this.log.info('[media] connection', s);
      if (s === 'connected') {
        this.connected = true; this.emit('connected');
        try {
          const ice = this.pc.dtlsTransports[0].iceTransport;
          const pair = ice.connection && (ice.connection.nominated || ice.connection.selectedPair);
          if (pair) this.log.info(`[media] ice pair local=${pair.localCandidate.type} ${pair.localCandidate.host}:${pair.localCandidate.port} remote=${pair.remoteCandidate.type} ${pair.remoteCandidate.host}:${pair.remoteCandidate.port}`);
        } catch (e) {}
      }
      if (s === 'failed' || s === 'closed') this.emit('closed', s);
    });
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    for (const t of pc.getTransceivers()) if (t.kind === 'audio' && !t._marked) this._wire(t);
    await pc.setLocalDescription(await pc.createAnswer());
    this._tapRaw();
    await this._gathered();
    const sdp = pc.localDescription.sdp;
    const pt = Number((sdp.match(/^m=audio \d+ [^ ]+ (\d+)/m) || [])[1]);
    this.payloadType = pt;
    this.codec = pt === 8 ? 'pcma' : 'pcmu';
    if (pt !== 0 && pt !== 8) throw new Error('No G.711 codec in the offer (only PCMU/PCMA are supported)');
    this._startPacer();
    return sdp;
  }

  _wire(t) {
    if (t._marked) return;
    t._marked = true;
    t.direction = 'sendrecv';
    t.sender.replaceTrack(this.track);
  }

  // Read every decrypted RTP packet straight from the transport. werift's router drops
  // packets whose SSRC doesn't match the SDP, which media servers like Asterisk can do.
  _tapRaw() {
    this.stats = { rx: 0, rxByPt: {}, rxSsrcs: new Set(), tx: 0 };
    for (const dt of this.pc.dtlsTransports) {
      if (dt._markTapped) continue;
      dt._markTapped = true;
      dt.onRtp.subscribe(rtp => {
        const pt = rtp.header.payloadType;
        this.stats.rx++;
        this.stats.rxByPt[pt] = (this.stats.rxByPt[pt] || 0) + 1;
        this.stats.rxSsrcs.add(rtp.header.ssrc);
        if (this.stats.rxByPt[pt] <= 3) this.log.info(`[media] rx sample pt=${pt} size=${rtp.payload.length} seq=${rtp.header.sequenceNumber} ts=${rtp.header.timestamp} marker=${rtp.header.marker} first-bytes=${rtp.payload.subarray(0, 8).toString('hex')}`);
        if (pt === 0 || pt === 8) this.emit('audio', rtp.payload);
        else if (pt >= 96 && rtp.payload.length === 4) this._dtmf(rtp); // RFC 4733 telephone-event
      });
    }
  }

  _dtmf(rtp) {
    const ev = rtp.payload[0], end = rtp.payload[1] & 0x80;
    if (!end || this._lastDtmfTs === rtp.header.timestamp) return;
    this._lastDtmfTs = rtp.header.timestamp;
    const map = '0123456789*#ABCD';
    if (ev < 16) this.emit('dtmf', map[ev]);
  }

  _gathered() {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(res => {
      const t = setTimeout(res, 1500);
      this.pc.iceGatheringStateChange.subscribe(s => { if (s === 'complete') { clearTimeout(t); res(); } });
    });
  }

  // Queue G.711 bytes from the AI; they go out in steady 20 ms packets.
  play(buf) {
    for (let i = 0; i < buf.length; i += FRAME) {
      let f = buf.subarray(i, i + FRAME);
      if (f.length < FRAME) f = Buffer.concat([f, Buffer.alloc(FRAME - f.length, this._silence())]);
      this.queue.push(f);
    }
  }

  clear() { this.queue = []; }
  get playing() { return this.queue.length > 0; }
  _silence() { return this.codec === 'pcma' ? 0xd5 : 0xff; }

  _startPacer() {
    const start = Date.now();
    let n = 0;
    const tick = () => {
      if (this.closed) return;
      const due = Math.floor((Date.now() - start) / 20);
      if (!this.connected) { n = due + 1; this.timer = setTimeout(tick, 10); return; } // hold audio until media is up
      while (n <= due) {
        const had = this.queue.length > 0;
        const frame = this.queue.shift() || Buffer.alloc(FRAME, this._silence());
        this._sendFrame(frame, n === 0);
        n++;
        if (had && !this.queue.length) this.emit('drained');
      }
      this.timer = setTimeout(tick, 10);
    };
    tick();
  }

  _sendFrame(payload, marker) {
    this.seq = (this.seq + 1) & 0xffff;
    this.ts = (this.ts + FRAME) >>> 0;
    const header = new RtpHeader({ payloadType: this.payloadType, sequenceNumber: this.seq, timestamp: this.ts, ssrc: this.ssrc, marker });
    try { this.track.writeRtp(new RtpPacket(header, payload)); if (this.stats) this.stats.tx++; } catch (e) {}
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    try { await this.pc.close(); } catch (e) {}
  }
}

module.exports = { Media, FRAME };
