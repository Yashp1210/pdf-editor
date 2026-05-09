const express = require('express');
const path = require('path');
const fs = require('fs');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

require('dotenv').config();

const { getStations, getDistanceKm, getTrains, authenticateUser } = require('./db/queries');

const app = express();
const PORT = process.env.PORT || 3000;
const REQUIRE_ENCRYPTED_PAYLOADS = process.env.REQUIRE_ENCRYPTED_PAYLOADS !== '0';

// --- Basic HTTP hardening (helps under abusive traffic)
// These settings reduce how long the server keeps sockets open.
const HTTP_KEEP_ALIVE_TIMEOUT_MS = Number(process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS || 5000);
const HTTP_HEADERS_TIMEOUT_MS = Number(process.env.HTTP_HEADERS_TIMEOUT_MS || 10000);
const HTTP_REQUEST_TIMEOUT_MS = Number(process.env.HTTP_REQUEST_TIMEOUT_MS || 30000);

// --- Captcha (self-hosted image) for login
const CAPTCHA_TTL_MS = Number(process.env.CAPTCHA_TTL_MS || 5 * 60_000);
const CAPTCHA_CODE_LEN = Number(process.env.CAPTCHA_CODE_LEN || 6);
const CAPTCHA_MAP_MAX = Number(process.env.CAPTCHA_MAP_MAX || 5000);
const captchaStore = new Map(); // captchaId -> { hash, expiresAt }

function bufToB64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const FRONTEND_DIST_DIR = path.join(__dirname, 'dist');
const FRONTEND_INDEX_HTML = path.join(FRONTEND_DIST_DIR, 'index.html');
const hasFrontendBuild = fs.existsSync(FRONTEND_INDEX_HTML);

// --- Encrypted transport (obfuscation layer)
// NOTE: This makes payloads appear as ciphertext in Network tab.
// It does NOT prevent a determined user from reading data in their own browser.
const ENC_KEY_ID = crypto.randomBytes(8).toString('hex');
const ENC_INFO = Buffer.from(`pdf-editor:${ENC_KEY_ID}`, 'utf8');
const { publicKey: ENC_PUBLIC_KEY_PEM, privateKey: ENC_PRIVATE_KEY_PEM } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function b64ToBuf(s) {
  return Buffer.from(String(s || ''), 'base64');
}

function bufToB64(b) {
  return Buffer.from(b).toString('base64');
}

function decryptAesGcm({ key, iv, ct }) {
  const ivBuf = b64ToBuf(iv);
  const ctBuf = b64ToBuf(ct);
  if (ctBuf.length < 16) throw new Error('Invalid ciphertext');
  const tag = ctBuf.subarray(ctBuf.length - 16);
  const data = ctBuf.subarray(0, ctBuf.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  return plain.toString('utf8');
}

function encryptAesGcm({ key, iv, plaintext }) {
  const ivBuf = b64ToBuf(iv);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, ivBuf);
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return bufToB64(Buffer.concat([data, tag]));
}

function deriveAesKey({ keyMaterial, salt }) {
  const saltBuf = b64ToBuf(salt);
  // hkdfSync returns a Buffer in Node 20+ when keylen is specified
  return crypto.hkdfSync('sha256', keyMaterial, saltBuf, ENC_INFO, 32);
}

function decryptKeyMaterial(ekB64) {
  const ekBuf = b64ToBuf(ekB64);
  return crypto.privateDecrypt(
    {
      key: ENC_PRIVATE_KEY_PEM,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    ekBuf
  );
}

function decryptIfEncrypted(req, res, next) {
  if (req.get('x-enc') !== '1') return next();

  try {
    const { ek, salt, iv, ct } = req.body || {};
    if (!ek || !salt || !iv || !ct) {
      return res.status(400).json({ success: false, message: 'Invalid encrypted payload' });
    }

    const keyMaterial = decryptKeyMaterial(ek);
    const key = deriveAesKey({ keyMaterial, salt });
    const plaintext = decryptAesGcm({ key, iv, ct });
    const parsed = JSON.parse(plaintext);

    req.body = parsed;
    req._enc = { key };
    next();
  } catch (e) {
    return res.status(400).json({ success: false, message: 'Encrypted payload could not be decrypted' });
  }
}

function requireEncryptedTransport(req, res, next) {
  if (!REQUIRE_ENCRYPTED_PAYLOADS) return next();
  if (req.get('x-enc') === '1') return next();
  return res.status(400).json({ success: false, message: 'Encrypted transport required' });
}

function cleanupExpiredCaptchas() {
  const now = Date.now();
  for (const [id, rec] of captchaStore.entries()) {
    if (!rec || rec.expiresAt <= now) captchaStore.delete(id);
  }
}

function hashCaptchaAnswer(id, answer) {
  return crypto.createHash('sha256').update(`${id}:${answer}`).digest();
}

function createCaptchaText() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < CAPTCHA_CODE_LEN; i += 1) {
    out += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  }
  return out;
}

function generateCaptchaSvg(text) {
  const width = 160;
  const height = 56;
  const chars = text.split('');
  const noiseLines = 10;
  const noiseDots = 40;

  const bg = '#0f172a';
  const fg = '#e2e8f0';
  const accent = '#60a5fa';

  const charSvgs = chars
    .map((ch, i) => {
      const x = 14 + i * 24 + Math.random() * 10;
      const y = 32 + Math.random() * 10;
      const rot = (Math.random() * 35 - 17).toFixed(2);
      const skew = (Math.random() * 18 - 9).toFixed(2);
      const size = 22 + Math.floor(Math.random() * 8);
      return `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-size="${size}" fill="${fg}" transform="rotate(${rot} ${x.toFixed(2)} ${y.toFixed(2)}) skewX(${skew})" font-family="Arial, sans-serif" font-weight="700">${ch}</text>`;
    })
    .join('');

  let lines = '';
  for (let i = 0; i < noiseLines; i += 1) {
    const x1 = Math.random() * width;
    const y1 = Math.random() * height;
    const x2 = Math.random() * width;
    const y2 = Math.random() * height;
    const stroke = i % 2 === 0 ? accent : fg;
    const opacity = (0.25 + Math.random() * 0.35).toFixed(2);
    const strokeWidth = (1 + Math.random() * 1.5).toFixed(2);
    lines += `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />`;
  }

  let dots = '';
  for (let i = 0; i < noiseDots; i += 1) {
    const cx = Math.random() * width;
    const cy = Math.random() * height;
    const r = (0.6 + Math.random() * 1.6).toFixed(2);
    const opacity = (0.15 + Math.random() * 0.35).toFixed(2);
    dots += `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r}" fill="${fg}" opacity="${opacity}" />`;
  }

  const wavePath = (() => {
    const points = [];
    const amplitude = 6 + Math.random() * 6;
    const frequency = 2 + Math.random() * 2;
    for (let x = 0; x <= width; x += 12) {
      const y = height / 2 + Math.sin((x / width) * Math.PI * frequency) * amplitude;
      points.push(`${x.toFixed(2)},${y.toFixed(2)}`);
    }
    return `<polyline points="${points.join(' ')}" fill="none" stroke="${accent}" stroke-width="2" opacity="0.35" />`;
  })();

  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs>` +
    `<filter id="distort">` +
    `<feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="1" seed="${Math.floor(Math.random() * 9999)}" />` +
    `<feDisplacementMap in="SourceGraphic" scale="6" />` +
    `</filter>` +
    `</defs>` +
    `<rect width="100%" height="100%" rx="10" ry="10" fill="${bg}" />` +
    `${lines}` +
    `${dots}` +
    `${wavePath}` +
    `<g filter="url(#distort)">${charSvgs}</g>` +
    `</svg>`;
}

function createCaptchaRecord() {
  cleanupExpiredCaptchas();
  if (captchaStore.size >= CAPTCHA_MAP_MAX) {
    // Best-effort pruning; if still large, drop a random entry.
    cleanupExpiredCaptchas();
    const firstKey = captchaStore.keys().next().value;
    if (firstKey) captchaStore.delete(firstKey);
  }

  const id = bufToB64Url(crypto.randomBytes(18));
  const text = createCaptchaText();
  const hash = hashCaptchaAnswer(id, text);
  const expiresAt = Date.now() + CAPTCHA_TTL_MS;

  captchaStore.set(id, { hash, expiresAt });
  const svg = generateCaptchaSvg(text);
  const svgBase64 = Buffer.from(svg, 'utf8').toString('base64');
  return { id, svgBase64, expiresInMs: CAPTCHA_TTL_MS };
}

function verifyCaptcha({ captchaId, answer }) {
  cleanupExpiredCaptchas();
  const rec = captchaStore.get(captchaId);
  if (!rec) return false;

  if (rec.expiresAt <= Date.now()) {
    captchaStore.delete(captchaId);
    return false;
  }

  const normAnswer = String(answer || '').trim().toUpperCase();
  if (!normAnswer) return false;

  const hash = hashCaptchaAnswer(captchaId, normAnswer);
  captchaStore.delete(captchaId);

  if (rec.hash.length !== hash.length) return false;
  return crypto.timingSafeEqual(rec.hash, hash);
}


function sendMaybeEncryptedJson(req, res, payload) {
  if (!req._enc?.key) return res.json(payload);

  const iv = bufToB64(crypto.randomBytes(12));
  const ct = encryptAesGcm({ key: req._enc.key, iv, plaintext: JSON.stringify(payload) });
  return res.json({ enc: 1, keyId: ENC_KEY_ID, iv, ct });
}

// Middleware
// When deployed behind Cloudflare (or any reverse proxy), the actual client IP arrives via
// request headers. Express only uses those headers if `trust proxy` is enabled.
//
// IMPORTANT:
// - Do not "set Cloudflare in response headers". Cloudflare sends headers *to us*.
// - If we blindly trust all proxies, attackers can spoof X-Forwarded-For.
//
// Strategy:
// - In production, trust the proxy (Cloudflare) and prefer CF-Connecting-IP.
// - In dev, keep it permissive for local proxies.
app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : true);

function getClientIp(req) {
  // Cloudflare sets this on inbound requests.
  const cfConnectingIp = String(req.get('cf-connecting-ip') || '').trim();
  if (cfConnectingIp) return cfConnectingIp;

  // Fallback to Express's derived IP (respects trust proxy).
  return req.ip;
}

function enforceTrustedProxyHeaders(req, res, next) {
  // If you want to require that requests came through Cloudflare,
  // set REQUIRE_CLOUDFLARE=1 in production.
  if (process.env.NODE_ENV !== 'production') return next();
  if (process.env.REQUIRE_CLOUDFLARE !== '1') return next();

  // If we're requiring Cloudflare, ensure the canonical CF headers exist.
  // (Note: This is not cryptographic verification; it’s a pragmatic guard.)
  const hasCfRay = Boolean(req.get('cf-ray'));
  const hasCfConnectingIp = Boolean(req.get('cf-connecting-ip'));
  if (!hasCfRay || !hasCfConnectingIp) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  return next();
}

function requireSmallRequestBody(req, res, next) {
  // Extra guard for endpoints that should be tiny (like login).
  // Prevents wasting CPU on large bodies even if JSON_LIMIT is higher.
  const rawLen = Buffer.isBuffer(req.rawBody) ? req.rawBody.length : 0;
  const max = Number(process.env.AUTH_MAX_BODY_BYTES || 16 * 1024);
  if (rawLen > max) return res.status(413).json({ success: false, message: 'Payload too large' });
  return next();
}

// Simple concurrency limiter (in-process)
function createConcurrencyLimiter({ max, statusCode = 503, message = 'Server busy' }) {
  let inFlight = 0;
  const maxConcurrent = Number(max);

  return function concurrencyLimiter(req, res, next) {
    if (!Number.isFinite(maxConcurrent) || maxConcurrent <= 0) return next();
    if (inFlight >= maxConcurrent) return res.status(statusCode).json({ success: false, message });

    inFlight += 1;
    res.on('finish', () => {
      inFlight = Math.max(0, inFlight - 1);
    });
    res.on('close', () => {
      inFlight = Math.max(0, inFlight - 1);
    });
    return next();
  };
}

// Apply rate limiting as early as possible to reduce CPU/memory DoS.
// (Important: expensive operations like JSON parsing and RSA decrypt must not run before this.)
const API_RATE_WINDOW_MS = Number(process.env.API_RATE_WINDOW_MS || 60_000);
const API_RATE_LIMIT = Number(process.env.API_RATE_LIMIT || 120);
const AUTH_RATE_WINDOW_MS = Number(process.env.AUTH_RATE_WINDOW_MS || 15 * 60_000);
const AUTH_RATE_LIMIT = Number(process.env.AUTH_RATE_LIMIT || 20);

const apiLimiter = rateLimit({
  windowMs: API_RATE_WINDOW_MS,
  limit: API_RATE_LIMIT,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
});

// Public-key endpoint is hit by every encrypted request bootstrap.
// Give it its own limiter so it can't starve the rest of /api and won't lock out other users.
const PUBLIC_KEY_RATE_WINDOW_MS = Number(process.env.PUBLIC_KEY_RATE_WINDOW_MS || 60_000);
const PUBLIC_KEY_RATE_LIMIT = Number(process.env.PUBLIC_KEY_RATE_LIMIT || 120);
const publicKeyLimiter = rateLimit({
  windowMs: PUBLIC_KEY_RATE_WINDOW_MS,
  limit: PUBLIC_KEY_RATE_LIMIT,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
});

const authLimiter = rateLimit({
  windowMs: AUTH_RATE_WINDOW_MS,
  limit: AUTH_RATE_LIMIT,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
});

// Stricter limiter for credential-stuffing on login.
const LOGIN_RATE_WINDOW_MS = Number(process.env.LOGIN_RATE_WINDOW_MS || 10 * 60_000);
const LOGIN_RATE_LIMIT = Number(process.env.LOGIN_RATE_LIMIT || 10);
const loginLimiter = rateLimit({
  windowMs: LOGIN_RATE_WINDOW_MS,
  limit: LOGIN_RATE_LIMIT,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
});

const loginConcurrencyLimiter = createConcurrencyLimiter({
  max: process.env.LOGIN_MAX_CONCURRENT || 10,
  statusCode: 503,
  message: 'Server busy, try again',
});

app.use('/api/', enforceTrustedProxyHeaders);

// Apply global API limiter, but exclude bootstrap endpoints.
app.use('/api/', (req, res, next) => {
  if (req.path === '/api/health' || req.path === '/api/crypto/public-key') return next();
  return apiLimiter(req, res, next);
});

app.use(
  helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: {
      useDefaults: true,
      directives: (() => {
        const origin = process.env.PUBLIC_ORIGIN;
        const clean = (arr) => arr.filter(Boolean);

        return {
          // Helmet's defaults do not set connect-src/worker-src, so they fall back to default-src/script-src.
          // We keep network locked down (self only) and explicitly allow workers.
          'connect-src': ["'self'"],
          'worker-src': ["'self'", 'blob:'],
          'img-src': ["'self'", 'data:'],
          'script-src': clean(["'self'", origin]),
          'script-src-attr': ["'self'", "'unsafe-inline'"],
          'script-src-elem': clean(["'self'", origin, "'unsafe-inline'"]),
          'frame-src': ["'self'"],
        };
      })(),
    },
  })
);

// Capture raw body bytes for PoP body hashing.
// Keep this small to reduce memory abuse; this API shouldn't need huge bodies.
const JSON_LIMIT = process.env.JSON_BODY_LIMIT || '1mb';
app.use(
  express.json({
    limit: JSON_LIMIT,
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cookieParser());

// Decrypt encrypted JSON bodies (x-enc=1)
app.use('/api/', decryptIfEncrypted);

function getAllowedOrigins() {
  const allowed = [];
  if (process.env.PUBLIC_ORIGIN) allowed.push(process.env.PUBLIC_ORIGIN);
  // Vite dev server origin (exact allowlist is extended in dev below)
  allowed.push('http://localhost:5173');

  if (process.env.NODE_ENV !== 'production') {
    const devPort = process.env.PORT || '3000';
    allowed.push(`http://localhost:${devPort}`);
  }
  return allowed;
}

function requireBrowserRequest(req, res, next) {
  const userAgent = String(req.get('user-agent') || '');
  if (!userAgent) return res.status(403).json({ success: false, message: 'Forbidden' });
  if (/postmanruntime|insomnia|httpie|curl|wget/i.test(userAgent)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }

  // Origin/Referer checks make it harder (not impossible) to hit via raw clients.
  const origin = req.get('origin');
  const referer = req.get('referer');
  const allowed = getAllowedOrigins();
  const host = req.get('host');
  const sameOrigin = host ? `${req.protocol}://${host}` : '';

  if (process.env.NODE_ENV !== 'production') {
    // Allow Vite to pick a different port (5173, 5174, ...)
    if (origin && /^http:\/\/localhost:517\d$/.test(origin)) return next();
    if (!origin && referer && /^http:\/\/localhost:517\d\//.test(referer)) return next();
  }

  if (origin && (allowed.includes(origin) || origin === sameOrigin)) return next();
  if (!origin && referer) {
    if (sameOrigin && referer.startsWith(`${sameOrigin}/`)) return next();
    if (allowed.some((o) => referer.startsWith(`${o}/`))) return next();
  }

  return res.status(403).json({ success: false, message: 'Forbidden' });
}

function getJwtSecret() {
  const secret = process.env.AUTH_JWT_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    const err = new Error('AUTH_JWT_SECRET is not set');
    err.statusCode = 500;
    throw err;
  }
  return 'dev-auth-secret-change-me';
}

function setAuthCookie(res, token) {
  res.cookie('auth_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

function clearAuthCookie(res) {
  res.clearCookie('auth_token', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
}

function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.auth_token;
    if (!token) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const payload = jwt.verify(token, getJwtSecret());
    req.user = { id: payload.sub, email: payload.email };
    next();
  } catch (e) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
}

// API
app.get('/api/health', (req, res) => {
  res.json({ success: true });
});

app.get('/api/crypto/public-key', publicKeyLimiter, (req, res) => {
  res.json({ success: true, keyId: ENC_KEY_ID, publicKeyPem: ENC_PUBLIC_KEY_PEM });
});

app.post('/api/auth/captcha', authLimiter, requireBrowserRequest, requireEncryptedTransport, (req, res) => {
  const captcha = createCaptchaRecord();
  sendMaybeEncryptedJson(req, res, {
    success: true,
    captchaId: captcha.id,
    imageSvgBase64: captcha.svgBase64,
    expiresInMs: captcha.expiresInMs,
  });
});

app.post(
  '/api/auth/login',
  loginConcurrencyLimiter,
  loginLimiter,
  authLimiter,
  requireBrowserRequest,
  requireSmallRequestBody,
  requireEncryptedTransport,
  async (req, res, next) => {
    try {
      // Step 1: Validate email and password exist
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      
      if (!email || !password) {
        return sendMaybeEncryptedJson(req, res.status(400), { 
          success: false, 
          message: 'email and password are required' 
        });
      }
 
      // Step 2: Validate captcha input
      const captchaId = String(req.body?.captchaId || '');
      const captchaAnswer = String(req.body?.captchaAnswer || '');
      if (!captchaId || !captchaAnswer) {
        return sendMaybeEncryptedJson(req, res.status(400), {
          success: false,
          message: 'captcha is required',
        });
      }

      // Step 3: Verify captcha before auth
      const captchaValid = verifyCaptcha({ captchaId, answer: captchaAnswer });
      if (!captchaValid) {
        return sendMaybeEncryptedJson(req, res.status(401), {
          success: false,
          message: 'Captcha verification failed',
        });
      }

      // Step 4: Only proceed to authenticate user if captcha passed
      let user = null;
      try {
        user = await authenticateUser(email, password);
      } catch (authError) {
        // If authenticateUser throws an error (DB error, connection error, etc.)
        // Log it server-side but return generic "Invalid credentials" to client
        console.error('[LOGIN] Authentication service error:', {
          email,
          error: authError.message,
          stack: authError.stack,
        });
        return sendMaybeEncryptedJson(req, res.status(401), { 
          success: false, 
          message: 'Invalid credentials' 
        });
      }
 
      // If authenticateUser returned null/falsy, credentials are wrong
      if (!user) {
        return sendMaybeEncryptedJson(req, res.status(401), { 
          success: false, 
          message: 'Invalid credentials' 
        });
      }
 
      // Step 5: Create JWT and set cookie
      const token = jwt.sign(
        { email: user.email },
        getJwtSecret(),
        { subject: user.id, expiresIn: '7d' }
      );
 
      setAuthCookie(res, token);
      
      // Return success - client should redirect to home
      sendMaybeEncryptedJson(req, res, { 
        success: true, 
        user: { email: user.email } 
      });
 
    } catch (e) {
      // Unexpected errors - let global error handler catch it
      console.error('[LOGIN] Unexpected error:', {
        message: e.message,
        stack: e.stack,
      });
      next(e);
    }
  }
);

app.post('/api/auth/logout', authLimiter, requireBrowserRequest, requireEncryptedTransport, (req, res) => {
  clearAuthCookie(res);
  sendMaybeEncryptedJson(req, res, { success: true });
});

app.get('/api/auth/me', (req, res) => {
  try {
    const token = req.cookies?.auth_token;
    if (!token) return res.status(200).json({ success: true, user: null });

    const payload = jwt.verify(token, getJwtSecret());
    return res.json({ success: true, user: { email: payload.email } });
  } catch {
    return res.status(200).json({ success: true, user: null });
  }
});

app.post('/api/stations', requireAuth, requireEncryptedTransport, async (req, res, next) => {
  try {
    const stations = await getStations();
    sendMaybeEncryptedJson(req, res, { success: true, stations });
  } catch (e) {
    next(e);
  }
});

app.post('/api/distance', requireAuth, requireEncryptedTransport, async (req, res, next) => {
  try {
    const from = String(req.body?.from || '');
    const to = String(req.body?.to || '');
    if (!from || !to) return res.status(400).json({ success: false, message: 'from and to are required' });

    const distanceKm = await getDistanceKm(from, to);
    sendMaybeEncryptedJson(req, res, { success: true, distanceKm });
  } catch (e) {
    next(e);
  }
});

app.post('/api/trains', requireAuth, requireEncryptedTransport, async (req, res, next) => {
  try {
    const from = String(req.body?.from || '');
    const to = String(req.body?.to || '');
    if (!from || !to) return res.status(400).json({ success: false, message: 'from and to are required' });

    const trains = await getTrains(from, to);
    sendMaybeEncryptedJson(req, res, { success: true, trains });
  } catch (e) {
    next(e);
  }
});

if (hasFrontendBuild) {
  app.use(express.static(FRONTEND_DIST_DIR));
}

if (hasFrontendBuild) {
  // SPA fallback (avoid intercepting API routes)
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(FRONTEND_INDEX_HTML);
  });
} else {
  app.get('/', (req, res) => {
    res.json({
      success: true,
      message: 'Server is running. This project is IRCTC-only (UI is served by Vite in dev). Build the frontend (npm run build) to serve it from this server, or run dev (npm run dev) and open the Vite URL.',
      frontend: {
        dev: 'npm run dev',
        build: 'npm run build',
      },
    });
  });
}

// 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  const status = err.statusCode || 500;
  res.status(status).json({ success: false, message: err.message || 'Internal server error' });
});

const server = app.listen(PORT, () => {
  console.log(`\n🚀 IRCTC Editor server running at http://localhost:${PORT}`);
  console.log(`📄 UI (dev): http://localhost:5173`);
  console.log(`📦 UI (build): npm run build && npm start\n`);
});

// Basic HTTP hardening (helps against slow connections / slowloris-style abuse).
// Values are intentionally conservative; tune based on your traffic.
server.keepAliveTimeout = Number(process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS || 5_000);
server.headersTimeout = Number(process.env.HTTP_HEADERS_TIMEOUT_MS || 10_000);
server.requestTimeout = Number(process.env.HTTP_REQUEST_TIMEOUT_MS || 30_000);

module.exports = { app, server };
