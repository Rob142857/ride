/**
 * Utility functions for the API
 */
export function cors(response = new Response(null, { status: 204 })) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', BASE_URL);
  headers.set('Access-Control-Allow-Credentials', 'true');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, If-Match');
  headers.set('Access-Control-Max-Age', '86400');
  headers.append('Vary', 'Origin');
  
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/**
 * JSON response helper
 */
export function jsonResponse(data, status = 200) {
  return cors(new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      // Never cache API JSON. Prevents stale reads after writes (e.g. waypoint reorder).
      'Cache-Control': 'no-store, no-cache, max-age=0, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0'
    }
  }));
}

/**
 * Error response helper
 */
export function errorResponse(message, status = 400) {
  return jsonResponse({ error: message }, status);
}

/**
 * Generate unique ID (CSPRNG)
 */
export function generateId() {
  return crypto.randomUUID();
}

/**
 * Generate deterministic short code from a stable ID (base62, default length 6).
 * Uses a 64-bit rolling hash to keep the same code for the same ID and keep
 * regeneration consistent across environments. Collisions are extremely rare
 * but still handled by callers.
 */
const BASE62_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function generateShortCodeForId(id, length = 6) {
  if (!id) return generateShortCode(length);
  const prime = 1099511628211n; // FNV-like prime
  const modMask = (1n << 64n) - 1n; // Keep hash bounded
  let hash = 14695981039346656037n; // FNV offset basis

  for (let i = 0; i < id.length; i++) {
    hash = (hash ^ BigInt(id.charCodeAt(i))) * prime & modMask;
  }

  const base = BigInt(BASE62_CHARS.length);
  let code = '';
  let value = hash;
  for (let i = 0; i < length; i++) {
    code += BASE62_CHARS[Number(value % base)];
    value = value / base;
  }
  return code;
}

/**
 * Generate short URL code (base62). Uses characters: 0-9, a-z, A-Z.
 */
export function generateShortCode(length = 6) {
  let code = '';
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  for (let i = 0; i < length; i++) {
    code += BASE62_CHARS[array[i] % 62];
  }
  return code;
}

/**
 * Base URL for the application
 */
export const BASE_URL = 'https://ride.incitat.io';

/**
 * Parse JSON body safely
 */
export async function parseBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/** R2 deletes at most this many files in one call. */
const R2_DELETE_CHUNK = 1000;

/** Delete files from R2. Returns how many could not be deleted (0 = all gone). Deleting a missing file is not a failure. */
export async function deleteStoredFiles(env, keys) {
  let left = 0;
  for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
    const chunk = keys.slice(i, i + R2_DELETE_CHUNK);
    try {
      await env.RIDE_TRIP_PLANNER_ATTACHMENTS.delete(chunk);
    } catch {
      left += chunk.length;
    }
  }
  return left;
}

/** True when an Authorization header carries a Ride personal access token. */
export function isPersonalAccessToken(authHeader) {
  return /^bearer\s+ride_pat_/i.test(authHeader || '') && /\sride_pat_/.test(authHeader);
}

/**
 * Authentication middleware
 */
/**
 * A session token is exactly what createSession makes: 256 random bits as 64 lower-case hex characters. Anything else is
 * not a session and must never reach KV: the sessions namespace also holds rate-limit counters, OAuth state and registries
 * (a cookie named like one of those keys used to be passed straight to get() and delete()).
 */
export const SESSION_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** The value of the cookie named exactly ride_session (not x_ride_session), or null. */
export function readSessionCookie(cookieHeader) {
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === 'ride_session') return part.slice(eq + 1).trim();
  }
  return null;
}

export async function requireAuth(context) {
  const { request, env } = context;
  
  // Get token from Authorization header or cookie
  let token = null;
  let fromCookie = false;
  
  const authHeader = request.headers.get('Authorization');
  // Personal access tokens work only on routes wrapped with scoped() in
  // api-tokens.js. Everywhere else they are refused outright.
  if (isPersonalAccessToken(authHeader)) {
    return errorResponse('Access tokens cannot be used on this route', 403);
  }
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else {
    // Check cookie
    const cookieToken = readSessionCookie(request.headers.get('Cookie'));
    if (cookieToken) {
      token = cookieToken;
      fromCookie = true;
    }
  }
  
  if (!token) {
    return errorResponse('Unauthorized', 401);
  }
  if (!SESSION_TOKEN_PATTERN.test(token)) {
    // not a session token: never look it up (the namespace holds other keys)
    return errorResponse('Unauthorized', 401);
  }

  // Verify token from KV store
  try {
    const sessionData = await env.RIDE_TRIP_PLANNER_SESSIONS.get(token, 'json');
    if (!sessionData) {
      return errorResponse('Session expired', 401);
    }

    // Cookie session: writes must come from Ride itself (CSRF guard; SameSite=Lax
    // does not stop other incitat.io hosts). Browsers always send Origin on cross-origin writes.
    if (fromCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())) {
      const origin = request.headers.get('Origin');
      if (origin && origin !== BASE_URL && !(origin === 'https://trip.incitat.io' && new URL(request.url).pathname.startsWith('/api/companion/')) && origin !== new URL(request.url).origin) {
        return errorResponse('Cross-origin write refused', 403);
      }
    }
    
    // Check expiry
    if (sessionData.expiresAt && Date.now() > sessionData.expiresAt) {
      await env.RIDE_TRIP_PLANNER_SESSIONS.delete(token);
      return errorResponse('Session expired', 401);
    }
    
    // Attach user to context
    context.user = sessionData.user;
    // When this sign-in happened, for routes that need a recent one. Sessions from before 22 Dec 2026 do not have it.
    context.sessionCreatedAt = sessionData.createdAt;

    // Check if user is banned or suspended
    try {
      const row = await env.RIDE_TRIP_PLANNER_DB.prepare(
        'SELECT status FROM users WHERE id = ?'
      ).bind(sessionData.user.id).first();
      // Deleted user with a live session: refuse (the session is stale).
      if (!row) {
        await env.RIDE_TRIP_PLANNER_SESSIONS.delete(token);
        return errorResponse('Account not found', 401);
      }
      if (row && (row.status === 'banned' || row.status === 'blocked')) {
        return errorResponse('Account has been blocked. Contact support.', 403);
      }
      if (row && (row.status === 'suspended' || row.status === 'paused')) {
        return errorResponse('Account temporarily paused. Contact support.', 403);
      }
      // Fail closed: only a known good status gets in (live D1 held only 'active', 26 Nov).
      if (row && row.status !== 'active') {
        return errorResponse('Account status not recognised. Contact support.', 403);
      }
    } catch (error) {
      console.error('Account status check failed', error);
      return errorResponse('Could not verify account. Try again shortly.', 503);
    }

    // Continue to next handler (return nothing)
    return;
  } catch (error) {
    // a failed KV read must not sign people out: it is a fault on our side, not a bad session
    console.error('Auth error:', error);
    return errorResponse('Could not verify session. Try again shortly.', 503);
  }
}

/**
 * Optional authentication middleware - doesn't fail if not logged in
 */
export async function optionalAuth(context) {
  const { request, env } = context;
  
  // Get token from Authorization header or cookie
  let token;
  
  const authHeader = request.headers.get('Authorization');
  if (isPersonalAccessToken(authHeader)) {
    context.user = null;
    return; // Access tokens never act as a browser session
  }
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else {
    token = readSessionCookie(request.headers.get('Cookie'));
  }
  
  if (!token || !SESSION_TOKEN_PATTERN.test(token)) {
    context.user = null;
    return; // Continue without auth (and never look up something that is not a session token)
  }
  
  try {
    const sessionData = await env.RIDE_TRIP_PLANNER_SESSIONS.get(token, 'json');
    if (sessionData && (!sessionData.expiresAt || Date.now() <= sessionData.expiresAt)) {
      // A blocked or paused account must not act as its owner here either: treat as anonymous.
      const row = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT status FROM users WHERE id = ?').bind(sessionData.user.id).first();
      context.user = row && row.status === 'active' ? sessionData.user : null; // no row = deleted user: anonymous
    } else {
      context.user = null;
    }
  } catch {
    context.user = null;
  }
  
  return; // Always continue
}

/**
 * Max concurrent sessions per user. When exceeded, the oldest session is evicted.
 * Cloudflare KV TTL handles cleanup of expired entries automatically.
 */
const MAX_SESSIONS_PER_USER = 10;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * Create session token, store in KV, and register it in the per-user session list.
 * Multiple sessions (e.g. desktop + mobile) are fully supported; the list is
 * capped at MAX_SESSIONS_PER_USER to prevent unbounded KV growth.
 */
export async function createSession(env, user) {
  // 256-bit CSPRNG session token
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const createdAt = Date.now();
  const expiresAt = createdAt + (SESSION_TTL_SECONDS * 1000);
  
  await env.RIDE_TRIP_PLANNER_SESSIONS.put(token, JSON.stringify({
    user,
    createdAt,
    expiresAt
  }), {
    expirationTtl: SESSION_TTL_SECONDS
  });

  // Track active sessions per user (KV key: sessions:{userId})
  // This allows us to cap sessions and provides a "revoke all" path.
  const registryKey = `sessions:${user.id}`;
  try {
    const raw = await env.RIDE_TRIP_PLANNER_SESSIONS.get(registryKey, 'json');
    let sessions = Array.isArray(raw) ? raw : [];

    // Prune expired entries
    const now = Date.now();
    sessions = sessions.filter(s => s.expiresAt > now);

    // Add the new session
    sessions.push({ token, expiresAt });

    // If over the cap, evict the oldest sessions
    if (sessions.length > MAX_SESSIONS_PER_USER) {
      const evicted = sessions.splice(0, sessions.length - MAX_SESSIONS_PER_USER);
      // Delete the evicted session tokens from KV (fire-and-forget)
      await Promise.allSettled(evicted.map(s => env.RIDE_TRIP_PLANNER_SESSIONS.delete(s.token)));
    }

    await env.RIDE_TRIP_PLANNER_SESSIONS.put(registryKey, JSON.stringify(sessions), {
      expirationTtl: SESSION_TTL_SECONDS
    });
  } catch (_) {
    // Non-critical — session still works, just no registry tracking
  }

  return { token, expiresAt };
}

/**
 * Set session cookie
 */
export function setSessionCookie(response, token, expiresAt) {
  const headers = new Headers(response.headers);
  const expires = new Date(expiresAt).toUTCString();
  headers.append('Set-Cookie', `ride_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=${expires}`);
  
  return new Response(response.body, {
    status: response.status,
    headers
  });
}

/**
 * Admin authentication middleware - requires ADMIN_KEY env var
 */
export async function requireAdmin(context) {
  const { env, request } = context;

  if (!env.ADMIN_KEY) {
    return errorResponse('Admin access not configured', 403);
  }

  const provided = request.headers.get('x-admin-key');
  if (!provided) return errorResponse('Unauthorized', 401);

  // Constant-time comparison to prevent timing side-channel attacks
  const enc = new TextEncoder();
  const a = enc.encode(provided);
  const b = enc.encode(env.ADMIN_KEY);
  if (a.byteLength !== b.byteLength || !crypto.subtle.timingSafeEqual(a, b)) {
    return errorResponse('Unauthorized', 401);
  }

  // Continue to next handler
  return;
}

function getAdminEmailSet(env) {
  const raw = env.ADMIN_EMAILS || env.ADMIN_EMAIL || '';
  return new Set(raw.split(/[\s,;]+/).map(email => email.trim().toLowerCase()).filter(Boolean));
}

/**
 * Browser admin middleware - requires a valid Ride session whose email is allowlisted.
 */
export async function requireAdminUser(context) {
  const authResult = await requireAuth(context);
  if (authResult) return authResult;

  const adminEmails = getAdminEmailSet(context.env);
  if (!adminEmails.size) return errorResponse('Admin access not configured', 403);

  const email = (context.user?.email || '').trim().toLowerCase();
  if (!email || !adminEmails.has(email)) return errorResponse('Forbidden', 403);

  return;
}

/**
 * Clear session cookie
 */
export function clearSessionCookie(response) {
  const headers = new Headers(response.headers);
  headers.append('Set-Cookie', 'ride_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  
  return new Response(response.body, {
    status: response.status,
    headers
  });
}
