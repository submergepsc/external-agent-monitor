const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(sk-[A-Za-z0-9_-]{12,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(xox[baprs]-[0-9A-Za-z-]{12,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /((?:cookie|set-cookie|authorization|x-codeium-csrf-token|x-api-key)\s*[:=]\s*)([^\r\n;,'"]{6,})/gi,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key)\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi,
];

export function redactText(input) {
  if (input == null) return '';
  let text = String(input);
  text = text.replace(SECRET_PATTERNS[0], '[REDACTED_PRIVATE_KEY]');
  text = text.replace(SECRET_PATTERNS[1], '$1[REDACTED]');
  text = text.replace(SECRET_PATTERNS[2], '[REDACTED_KEY]');
  text = text.replace(SECRET_PATTERNS[3], '[REDACTED_GH_TOKEN]');
  text = text.replace(SECRET_PATTERNS[4], '[REDACTED_API_KEY]');
  text = text.replace(SECRET_PATTERNS[5], '[REDACTED_TOKEN]');
  text = text.replace(SECRET_PATTERNS[6], '[REDACTED_AWS_KEY]');
  text = text.replace(SECRET_PATTERNS[7], '$1[REDACTED]');
  text = text.replace(SECRET_PATTERNS[8], '$1[REDACTED]$3');
  return text;
}

export function compactText(input, maxLen = 280, singleLine = false) {
  let text = redactText(input).trim();
  if (!text) return '';
  if (singleLine) {
    text = text.replace(/\s+/g, ' ');
  } else {
    text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  }
  if (text.length <= maxLen) return text;
  return text.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}
