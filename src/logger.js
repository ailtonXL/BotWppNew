import pino from 'pino';

export function createLogger(level = 'info') {
  return pino({
    level,
    // Nunca registrar tokens, assinaturas ou documentos.
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-hub-signature-256"]', '*.document', '*.token', '*.pixCopyPaste'],
      censor: '[oculto]',
    },
  });
}
