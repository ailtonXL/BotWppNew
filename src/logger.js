import pino from 'pino';

export function createLogger(level = 'info', destination) {
  return pino({
    level,
    // A query string pode carregar segredos (token do webhook da Cora, verify token da Meta).
    serializers: {
      req: (req) => ({ method: req.method, url: String(req.url ?? '').split('?')[0], remoteAddress: req.ip }),
    },
    // Nunca registrar tokens, assinaturas ou documentos.
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-hub-signature-256"]', '*.document', '*.token', '*.pixCopyPaste'],
      censor: '[oculto]',
    },
  }, destination);
}
