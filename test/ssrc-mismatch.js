const NM=require('path').join(__dirname,'..','node_modules','werift');
const { RTCPeerConnection, MediaStreamTrack, RtpHeader, usePCMU } = require(NM);
const { Media } = require('../src/media');
(async () => {
  const caller = new RTCPeerConnection({ codecs: { audio: [usePCMU()], video: [] }, iceServers: [], iceUseDefaultStunServer: false });
  caller.addTransceiver(new MediaStreamTrack({ kind: 'audio' }), { direction: 'sendrecv' });
  await caller.setLocalDescription(await caller.createOffer());
  await new Promise(r => { if (caller.iceGatheringState === 'complete') r(); else caller.iceGatheringStateChange.subscribe(s => s === 'complete' && r()); });
  const media = new Media({ iceServers: [], log: { info(){}, warn(){}, error(){} } });
  let got = 0; media.on('audio', () => got++);
  const ans = await media.answer(caller.localDescription.sdp);
  await caller.setRemoteDescription({ type: 'answer', sdp: ans });
  await new Promise(r => media.on('connected', r)); await new Promise(r => setTimeout(r, 300));
  const dt = caller.dtlsTransports[0];
  for (let i = 0; i < 50; i++) { await dt.sendRtp(Buffer.alloc(160, 0x11), new RtpHeader({ payloadType: 0, sequenceNumber: i + 1, timestamp: i * 160, ssrc: 0xABCDEF })); await new Promise(r => setTimeout(r, 20)); }
  await new Promise(r => setTimeout(r, 300));
  console.log((got >= 45 ? 'PASS' : 'FAIL') + '  Caller audio with an SSRC not announced in the SDP is received  — ' + got + '/50 frames');
  process.exit(0);
})();
