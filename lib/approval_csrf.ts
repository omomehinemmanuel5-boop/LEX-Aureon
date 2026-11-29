import crypto from 'crypto';

const TOKEN_TTL_MS = 10 * 60 * 1000;

function signingSecret(): string {
  const secret = process.env.MCP_SESSION_SECRET ?? '';
  if (secret.length < 32) throw new Error('Approval signing secret is not configured securely.');
  return secret;
}

function sessionCookieValue(cookieHeader: string | null): string | null {
  const entry = cookieHeader?.split(';').map(part => part.trim())
    .find(part => part.startsWith('lex_account_session='));
  const value = entry?.slice('lex_account_session='.length) ?? '';
  return value && value.length <= 512 ? value : null;
}

function sessionFingerprint(cookieHeader: string | null): string | null {
  const value = sessionCookieValue(cookieHeader);
  return value ? crypto.createHash('sha256').update(value).digest('base64url') : null;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', signingSecret()).update('approval-csrf:v1:' + payload).digest('base64url');
}

export function createApprovalCsrfToken(input: {
  requestId: string;
  ownerId: string;
  tenantId: string;
  cookieHeader: string | null;
  requestExpiresAt: number;
  nowMs?: number;
}): string {
  const fingerprint = sessionFingerprint(input.cookieHeader);
  if (!fingerprint) throw new Error('Authenticated approval session is required.');
  const now = input.nowMs ?? Date.now();
  const expiresAt = Math.min(input.requestExpiresAt, now + TOKEN_TTL_MS);
  if (expiresAt <= now) throw new Error('Approval request has expired.');
  const payload = Buffer.from(JSON.stringify({
    v: 1, requestId: input.requestId, ownerId: input.ownerId,
    tenantId: input.tenantId, session: fingerprint, exp: expiresAt,
  })).toString('base64url');
  return payload + '.' + sign(payload);
}

export function verifyApprovalCsrfToken(input: {
  token: string;
  requestId: string;
  ownerId: string;
  tenantId: string;
  cookieHeader: string | null;
  nowMs?: number;
}): boolean {
  if (!/^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/.test(input.token)) return false;
  const [payload, suppliedSignature] = input.token.split('.');
  if (!payload || !suppliedSignature) return false;
  try {
    const expectedSignature = sign(payload);
    const supplied = Buffer.from(suppliedSignature);
    const expected = Buffer.from(expectedSignature);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return false;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      v?: number; requestId?: string; ownerId?: string; tenantId?: string; session?: string; exp?: number;
    };
    const fingerprint = sessionFingerprint(input.cookieHeader);
    const now = input.nowMs ?? Date.now();
    return Boolean(fingerprint && data.v === 1
      && data.requestId === input.requestId
      && data.ownerId === input.ownerId
      && data.tenantId === input.tenantId
      && data.session === fingerprint
      && Number.isSafeInteger(data.exp) && Number(data.exp) > now);
  } catch {
    return false;
  }
}
