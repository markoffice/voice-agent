// Bridge to the OpenAI Realtime API over WebSocket, speaking G.711 directly (no resampling).
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { proxyAgent } = require('./yemot');

class OpenAIRealtime extends EventEmitter {
  constructor({ url, apiKey, model, voice, instructions, greeting, codec, tools, transcribeModel, transcribeLanguage, transcribePrompt, log = console }) {
    super();
    Object.assign(this, { url, apiKey, model, voice, instructions, greeting, codec, tools, transcribeModel, transcribeLanguage, transcribePrompt, log });
    this.ready = false;
  }

  connect() {
    const local = this.url && this.url.startsWith('ws://');
    const ws = new WebSocket(this.url || `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(this.model)}`, {
      headers: { Authorization: `Bearer ${this.apiKey}` }, agent: local ? undefined : proxyAgent(),
    });
    this.ws = ws;
    const fmt = { type: this.codec === 'pcma' ? 'audio/pcma' : 'audio/pcmu' };
    ws.on('open', () => {
      this._send({
        type: 'session.update',
        session: {
          type: 'realtime',
          output_modalities: ['audio'],
          instructions: this.instructions,
          audio: {
            input: { format: fmt, turn_detection: { type: 'semantic_vad' } },
            output: { format: fmt, voice: this.voice },
          },
          tools: this.tools,
          tool_choice: 'auto',
        },
      });
      // Transcription is a separate update so a model-name problem can't break the call.
      // Language + prompt keep the log transcript in Hebrew (the agent itself hears the raw audio).
      if (this.transcribeModel) this._send({ type: 'session.update', session: { type: 'realtime', audio: { input: { transcription: { model: this.transcribeModel, language: this.transcribeLanguage || 'he', prompt: this.transcribePrompt || '' } } } } });
      this.ready = true;
      this.emit('ready');
      if (this.greeting) this._create({ instructions: `פתח את השיחה ואמור בדיוק את המשפט הזה, בעברית: "${this.greeting}"` });
    });
    ws.on('message', d => { let e; try { e = JSON.parse(d); } catch (_) { return; } this._onEvent(e); });
    ws.on('close', (code, reason) => { this.ready = false; this.emit('closed', `${code} ${reason}`); });
    ws.on('error', e => { this.log.error('[ai] ws error', e.message); this.emit('error', e); });
  }

  _onEvent(e) {
    switch (e.type) {
      case 'response.output_audio.delta': case 'response.audio.delta':
        return this.emit('audio', Buffer.from(e.delta, 'base64'));
      case 'input_audio_buffer.speech_started':
        return this.emit('interrupt');
      case 'response.output_audio_transcript.done': case 'response.audio_transcript.done':
        return e.transcript && this.emit('transcript', { role: 'agent', text: e.transcript });
      case 'conversation.item.input_audio_transcription.completed':
        return e.transcript && this.emit('transcript', { role: 'caller', text: e.transcript.trim() });
      case 'response.function_call_arguments.done': {
        let args = {}; try { args = JSON.parse(e.arguments || '{}'); } catch (_) {}
        return this.emit('tool', { name: e.name, callId: e.call_id, args });
      }
      case 'response.created':
        this.active = true; this.serverActive = true; return;
      case 'response.done':
        this.active = false; this.serverActive = false;
        this._addUsage(e.response && e.response.usage);
        // A tool result / prompt that arrived while another response was speaking gets its turn now.
        if (this.pendingCreate) { const r = this.pendingCreate; this.pendingCreate = null; this._create(r); }
        return this.emit('responseDone');
      case 'session.updated':
        if (!this._loggedSession) { this._loggedSession = true; const a = e.session && e.session.audio; this.log.info(`[ai] session ok: in=${a && a.input && a.input.format && a.input.format.type} out=${a && a.output && a.output.format && a.output.format.type} vad=${a && a.input && a.input.turn_detection && a.input.turn_detection.type}`); }
        return;
      case 'error':
        if (e.error && e.error.code === 'conversation_already_has_active_response') return this.log.warn('[ai] (response overlap skipped)');
        if (this.active && !this.serverActive) { this.active = false; if (this.pendingCreate) { const r = this.pendingCreate; this.pendingCreate = null; this._create(r); } }
        return this.log.error('[ai] error', JSON.stringify(e.error || e));
    }
  }

  _send(obj) { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj)); }

  sendAudio(buf) { if (this.ready) this._send({ type: 'input_audio_buffer.append', audio: buf.toString('base64') }); }

  toolResult(callId, output, respond = true) {
    this._send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(output) } });
    if (respond) this._create({});
  }

  // Ask the model to speak now (e.g. after a long silence). Never two responses at once.
  say(instructions) { this._create({ instructions }); }

  _create(response) {
    if (this.active) { this.pendingCreate = { ...(this.pendingCreate || {}), ...response }; return; }
    this.active = true; // set immediately; response.created confirms it
    this._send({ type: 'response.create', ...(Object.keys(response).length ? { response } : {}) });
  }

  _addUsage(u) {
    if (!u) return;
    const t = this.usage || (this.usage = { inText: 0, inAudio: 0, inCachedText: 0, inCachedAudio: 0, outText: 0, outAudio: 0, responses: 0 });
    const i = u.input_token_details || {}, c = i.cached_tokens_details || {}, o = u.output_token_details || {};
    t.inText += i.text_tokens || 0; t.inAudio += i.audio_tokens || 0;
    t.inCachedText += c.text_tokens || 0; t.inCachedAudio += c.audio_tokens || 0;
    t.outText += o.text_tokens || 0; t.outAudio += o.audio_tokens || 0; t.responses++;
  }

  close() { try { this.ws && this.ws.close(); } catch (e) {} }
}

module.exports = { OpenAIRealtime };
