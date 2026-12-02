/**
 * Transcrição de áudio (speech-to-text) pela API da OpenAI.
 * Sem chave configurada, o bot pede ao cliente para enviar o pedido por texto.
 */
export function createTranscriber({ apiKey, model } = {}, { fetchImpl = fetch } = {}) {
  return {
    enabled: Boolean(apiKey),
    async transcribe(buffer, mimeType = 'audio/ogg') {
      if (!apiKey) return null;
      const ext = mimeType.includes('mpeg') ? 'mp3' : mimeType.includes('mp4') ? 'm4a' : 'ogg';
      const form = new FormData();
      form.append('model', model);
      form.append('language', 'pt');
      form.append('file', new Blob([buffer], { type: mimeType.split(';')[0] }), `audio.${ext}`);
      const res = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`Transcrição falhou: HTTP ${res.status}`);
      const data = await res.json();
      return (data.text ?? '').trim();
    },
  };
}
