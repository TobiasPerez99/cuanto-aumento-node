/** El servidor rechazó el pedido. Repetirlo no resolvería el rechazo. */
export class BffRejectedError extends Error {}

export function isHtmlResponse(body, contentType = '') {
  return /^text\/html\b/i.test(contentType) ||
    (typeof body === 'string' && /^\s*<(?:!doctype\s+html|html|head|title|body)\b/i.test(body));
}

export function bodyPreview(body) {
  const text = typeof body === 'string' ? body : (JSON.stringify(body) ?? '');
  const preview = text.trimStart().slice(0, 200).replace(/\s+/g, ' ').trimEnd();
  return preview ? `: ${preview}` : '';
}
