/**
 * Netlify Serverless Function: Google Drive Image Storage
 *
 * Uses Node built-in crypto + native fetch (zero external npm dependencies).
 * Replaces Firebase Storage for product image upload, URL import (migration), and deletion.
 *
 * All write/delete operations verify the Firebase ID token server-side and require ADMIN_EMAIL.
 *
 * Supported Google Drive authentication modes (checked in priority order):
 *   1. OAuth2 Refresh Token (recommended for personal Google Drive — uses owner's quota):
 *        GOOGLE_DRIVE_CLIENT_ID
 *        GOOGLE_DRIVE_CLIENT_SECRET
 *        GOOGLE_DRIVE_REFRESH_TOKEN
 *   2. Google Apps Script Web App relay (uses script owner's Drive quota):
 *        GOOGLE_DRIVE_APPS_SCRIPT_URL
 *        GOOGLE_DRIVE_APPS_SCRIPT_SECRET (optional)
 *   3. Service Account (works with Google Workspace Shared Drives):
 *        GOOGLE_SERVICE_ACCOUNT_JSON
 *
 * Optional:
 *   GOOGLE_DRIVE_FOLDER_ID  — Target Drive folder ID for uploaded product images
 *   FIREBASE_PROJECT_ID     — Used for Firebase ID token verification
 *   ADMIN_EMAIL             — Authorized admin email
 */

import crypto from "node:crypto";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRIES = 2;
const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?)/i;

// In-memory cold-start caches
let cachedDriveAccessToken = null;
let cachedDriveTokenMode = null;
let cachedDriveTokenExpiryMs = 0;
let cachedFirebaseCerts = null;
let cachedFirebaseCertsExpiryMs = 0;
const idempotencyCache = new Map(); // key -> { ts, result }

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(input) {
  const str = String(input || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = str.length % 4 ? "=".repeat(4 - (str.length % 4)) : "";
  return Buffer.from(str + pad, "base64");
}

function corsHeaders(extra = {}) {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
    ...extra,
  };
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: corsHeaders(),
    body: JSON.stringify({
      ...payload,
      timestamp: new Date().toISOString(),
    }),
  };
}

function sanitizeFileName(name, fallbackExt = "webp") {
  const cleaned = String(name || "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!cleaned) return `product-image-${Date.now()}.${fallbackExt}`;
  return cleaned;
}

function extFromMime(mimeType) {
  switch (mimeType) {
    case "image/webp":
      return "webp";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    default:
      return "jpg";
  }
}

export function extractDriveFileId(storagePathOrId) {
  const raw = String(storagePathOrId || "").trim();
  if (!raw) return "";
  const cleaned = raw.startsWith("gdrive:") ? raw.slice(7).trim() : raw;
  return /^[a-zA-Z0-9_-]{10,120}$/.test(cleaned) ? cleaned : "";
}

export function buildDriveImageUrls(fileId) {
  return {
    fileId,
    storagePath: `gdrive:${fileId}`,
    // Direct display URL suitable for <img> tags without Drive cookie/scan interstitials
    imageUrl: `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1200`,
    sourceUrl: `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`,
  };
}

function isSafeHttpsUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (!parsed.hostname || PRIVATE_HOST_RE.test(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function normalizeEnvValue(raw) {
  return String(raw || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

function getConfig() {
  const rawFirebaseProjectId = normalizeEnvValue(process.env.FIREBASE_PROJECT_ID);
  const rawViteFirebaseProjectId = normalizeEnvValue(process.env.VITE_FIREBASE_PROJECT_ID);
  const firebaseProjectId = rawFirebaseProjectId || rawViteFirebaseProjectId;
  const firebaseProjectIdSource = rawFirebaseProjectId
    ? "FIREBASE_PROJECT_ID"
    : rawViteFirebaseProjectId
      ? "VITE_FIREBASE_PROJECT_ID"
      : "none";
  const adminEmail = normalizeEnvValue(
    process.env.ADMIN_EMAIL || process.env.VITE_ADMIN_EMAIL
  ).toLowerCase();
  const folderId = normalizeEnvValue(process.env.GOOGLE_DRIVE_FOLDER_ID);

  const oauthClientId = normalizeEnvValue(process.env.GOOGLE_DRIVE_CLIENT_ID);
  const oauthClientSecret = normalizeEnvValue(process.env.GOOGLE_DRIVE_CLIENT_SECRET);
  const oauthRefreshToken = normalizeEnvValue(process.env.GOOGLE_DRIVE_REFRESH_TOKEN);

  const appsScriptUrl = normalizeEnvValue(process.env.GOOGLE_DRIVE_APPS_SCRIPT_URL);
  const appsScriptSecret = normalizeEnvValue(process.env.GOOGLE_DRIVE_APPS_SCRIPT_SECRET);

  let serviceAccount = null;
  const rawSA = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawSA) {
    try {
      serviceAccount = JSON.parse(rawSA);
      if (typeof serviceAccount.private_key === "string") {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
      }
    } catch {
      serviceAccount = null;
    }
  }

  let authMode = null;
  if (oauthClientId && oauthClientSecret && oauthRefreshToken) {
    authMode = "oauth2";
  } else if (appsScriptUrl && isSafeHttpsUrl(appsScriptUrl)) {
    authMode = "apps_script";
  } else if (serviceAccount?.client_email && serviceAccount?.private_key) {
    authMode = "service_account";
  }

  return {
    firebaseProjectId,
    firebaseProjectIdSource,
    adminEmail,
    folderId,
    authMode,
    oauthClientId,
    oauthClientSecret,
    oauthRefreshToken,
    appsScriptUrl,
    appsScriptSecret,
    serviceAccount,
  };
}

async function fetchWithRetry(url, options = {}, retries = MAX_RETRIES) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const delayMs = 350 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        const delayMs = 350 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
    }
  }
  throw lastError || new Error("Request failed after retries.");
}

/* ===================== FIREBASE ID TOKEN VERIFICATION ===================== */

async function getFirebasePublicCerts() {
  if (cachedFirebaseCerts && Date.now() < cachedFirebaseCertsExpiryMs) {
    return cachedFirebaseCerts;
  }
  const res = await fetchWithRetry(FIREBASE_CERTS_URL, { method: "GET" }, 2);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (HTTP ${res.status}).`);
  }
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlSec = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 3600;
  cachedFirebaseCerts = await res.json();
  cachedFirebaseCertsExpiryMs = Date.now() + ttlSec * 1000;
  return cachedFirebaseCerts;
}

async function verifyAdminAuth(event, config) {
  const authHeader = event.headers?.authorization || event.headers?.Authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    return { ok: false, statusCode: 401, error: "Missing Bearer authentication token." };
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    return { ok: false, statusCode: 401, error: "Empty authentication token." };
  }
  if (!config.firebaseProjectId) {
    return { ok: false, statusCode: 500, error: "Server missing FIREBASE_PROJECT_ID." };
  }
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    return { ok: false, statusCode: 401, error: "Malformed ID token." };
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString("utf8"));
    payload = JSON.parse(base64UrlDecode(parts[1]).toString("utf8"));
  } catch {
    return { ok: false, statusCode: 401, error: "Invalid token encoding." };
  }

  if (header.alg !== "RS256" || !header.kid) {
    return { ok: false, statusCode: 401, error: "Unsupported token algorithm." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${config.firebaseProjectId}`;
  if (payload.aud !== config.firebaseProjectId) {
    console.warn("[image-drive] Auth check failed", {
      stage: "firebase_id_token_verification",
      reason: "audience_mismatch",
      expectedProjectId: config.firebaseProjectId,
      expectedSource: config.firebaseProjectIdSource,
      tokenAud: typeof payload.aud === "string" ? payload.aud : null,
      tokenIss: typeof payload.iss === "string" ? payload.iss : null,
    });
    return {
      ok: false,
      statusCode: 401,
      stage: "firebase_id_token_verification",
      error: `Invalid token audience: token is for "${payload.aud || "unknown"}", server ${config.firebaseProjectIdSource} is "${config.firebaseProjectId}". Update FIREBASE_PROJECT_ID in Netlify to match your Firebase project.`,
    };
  }
  if (payload.iss !== expectedIssuer) {
    console.warn("[image-drive] Auth check failed", {
      stage: "firebase_id_token_verification",
      reason: "issuer_mismatch",
      expectedIssuer,
      tokenIss: typeof payload.iss === "string" ? payload.iss : null,
    });
    return {
      ok: false,
      statusCode: 401,
      stage: "firebase_id_token_verification",
      error: "Invalid token issuer.",
    };
  }
  if (!payload.sub || typeof payload.sub !== "string") {
    return {
      ok: false,
      statusCode: 401,
      stage: "firebase_id_token_verification",
      error: "Invalid token subject.",
    };
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    console.warn("[image-drive] Auth check failed", {
      stage: "firebase_id_token_verification",
      reason: "token_expired",
    });
    return {
      ok: false,
      statusCode: 401,
      stage: "firebase_id_token_verification",
      error: "Authentication token has expired.",
    };
  }

  let certs;
  try {
    certs = await getFirebasePublicCerts();
  } catch (err) {
    return { ok: false, statusCode: 503, error: err.message };
  }

  const cert = certs[header.kid];
  if (!cert) {
    return { ok: false, statusCode: 401, error: "Token signing key not recognized." };
  }

  let isValidSig = false;
  try {
    isValidSig = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      cert,
      base64UrlDecode(parts[2])
    );
  } catch {
    isValidSig = false;
  }
  if (!isValidSig) {
    return { ok: false, statusCode: 401, error: "Invalid token signature." };
  }

  const email = String(payload.email || "").trim().toLowerCase();
  if (!config.adminEmail) {
    return { ok: false, statusCode: 500, error: "Server missing ADMIN_EMAIL." };
  }
  if (!email || email !== config.adminEmail) {
    return { ok: false, statusCode: 403, error: "Forbidden: administrator access required." };
  }
  if (payload.email_verified === false) {
    return { ok: false, statusCode: 403, error: "Forbidden: administrator email is not verified." };
  }

  return { ok: true, user: { uid: payload.sub, email } };
}

/* ===================== GOOGLE DRIVE AUTH ===================== */

async function getDriveAccessToken(config) {
  if (
    cachedDriveAccessToken &&
    cachedDriveTokenMode === config.authMode &&
    Date.now() < cachedDriveTokenExpiryMs
  ) {
    return cachedDriveAccessToken;
  }

  if (config.authMode === "oauth2") {
    const body = new URLSearchParams({
      client_id: config.oauthClientId,
      client_secret: config.oauthClientSecret,
      refresh_token: config.oauthRefreshToken,
      grant_type: "refresh_token",
    });

    const res = await fetchWithRetry(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error("[image-drive] Google OAuth2 refresh failed", {
        stage: "google_oauth_token_exchange",
        httpStatus: res.status,
      });
      throw new Error(`Drive OAuth2 refresh failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    if (!data?.access_token) throw new Error("Drive OAuth2 response missing access_token.");
    cachedDriveAccessToken = data.access_token;
    cachedDriveTokenMode = "oauth2";
    cachedDriveTokenExpiryMs = Date.now() + Math.max(60, (Number(data.expires_in) || 3600) - 60) * 1000;
    return cachedDriveAccessToken;
  }

  if (config.authMode === "service_account") {
    const sa = config.serviceAccount;
    const nowSec = Math.floor(Date.now() / 1000);
    const jwtHeader = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const jwtClaim = base64UrlEncode(
      JSON.stringify({
        iss: sa.client_email,
        scope: DRIVE_SCOPE,
        aud: sa.token_uri || OAUTH_TOKEN_URL,
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const signingInput = `${jwtHeader}.${jwtClaim}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const assertion = `${signingInput}.${base64UrlEncode(signer.sign(sa.private_key))}`;

    const res = await fetchWithRetry(sa.token_uri || OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Service account Drive auth failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    if (!data?.access_token) throw new Error("Service account token response missing access_token.");
    cachedDriveAccessToken = data.access_token;
    cachedDriveTokenMode = "service_account";
    cachedDriveTokenExpiryMs = Date.now() + Math.max(60, (Number(data.expires_in) || 3600) - 60) * 1000;
    return cachedDriveAccessToken;
  }

  throw new Error("No direct Google Drive OAuth/Service Account credentials configured.");
}

/* ===================== GOOGLE DRIVE API OPS ===================== */

async function uploadBufferToDrive(config, { buffer, fileName, mimeType }) {
  if (config.authMode === "apps_script") {
    const res = await fetchWithRetry(config.appsScriptUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "upload",
        secret: config.appsScriptSecret || undefined,
        folderId: config.folderId || undefined,
        fileName,
        mimeType,
        dataBase64: buffer.toString("base64"),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.fileId) {
      throw new Error(data?.error || `Apps Script upload failed (HTTP ${res.status}).`);
    }
    const urls = buildDriveImageUrls(data.fileId);
    return {
      ...urls,
      imageUrl: data.imageUrl || urls.imageUrl,
      size: buffer.length,
      mimeType,
      fileName,
    };
  }

  const accessToken = await getDriveAccessToken(config);
  const metadata = {
    name: fileName,
    mimeType,
    ...(config.folderId ? { parents: [config.folderId] } : {}),
  };

  const boundary = `gtraders_${crypto.randomBytes(12).toString("hex")}`;
  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    "utf8"
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`, "utf8");
  const multipartBody = Buffer.concat([preamble, buffer, epilogue]);

  const uploadUrl = `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size`;
  const res = await fetchWithRetry(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
      "Content-Length": String(multipartBody.length),
    },
    body: multipartBody,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (/storageQuotaExceeded|Service Accounts do not have storage quota/i.test(errText)) {
      throw new Error(
        "Google Drive rejected the upload: service accounts have no personal My Drive storage quota. Configure GOOGLE_DRIVE_CLIENT_ID / GOOGLE_DRIVE_CLIENT_SECRET / GOOGLE_DRIVE_REFRESH_TOKEN, GOOGLE_DRIVE_APPS_SCRIPT_URL, or use a Google Workspace Shared Drive folder."
      );
    }
    throw new Error(`Google Drive upload failed (HTTP ${res.status}): ${errText.slice(0, 260)}`);
  }

  const created = await res.json();
  if (!created?.id) {
    throw new Error("Google Drive upload succeeded but returned no file ID.");
  }

  // Grant public read access so the storefront can render the image URL directly
  const permUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(created.id)}/permissions?supportsAllDrives=true`;
  const permRes = await fetchWithRetry(permUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  });

  if (!permRes.ok) {
    const permErr = await permRes.text().catch(() => "");
    console.warn(`[image-drive] Could not set public reader permission on ${created.id}: ${permErr.slice(0, 160)}`);
  }

  return {
    ...buildDriveImageUrls(created.id),
    fileName: created.name || fileName,
    mimeType: created.mimeType || mimeType,
    size: Number(created.size) || buffer.length,
  };
}

async function deleteDriveFile(config, fileId) {
  if (config.authMode === "apps_script") {
    const res = await fetchWithRetry(config.appsScriptUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "delete",
        secret: config.appsScriptSecret || undefined,
        fileId,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 404) {
      throw new Error(data?.error || `Apps Script delete failed (HTTP ${res.status}).`);
    }
    return { deleted: true };
  }

  const accessToken = await getDriveAccessToken(config);
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`;
  const res = await fetchWithRetry(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 404) {
    return { deleted: false, notFound: true };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Google Drive delete failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return { deleted: true };
}

/* ===================== HANDLER ===================== */

export async function handler(event) {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders(), body: "" };
  }

  if (!["POST", "DELETE"].includes(event.httpMethod)) {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  const config = getConfig();
  if (!config.authMode) {
    return jsonResponse(503, {
      ok: false,
      error:
        "Google Drive upload is not configured. Provide OAuth2 refresh-token credentials (GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN), GOOGLE_DRIVE_APPS_SCRIPT_URL, or a Shared Drive with GOOGLE_SERVICE_ACCOUNT_JSON.",
    });
  }

  const authResult = await verifyAdminAuth(event, config);
  if (!authResult.ok) {
    return jsonResponse(authResult.statusCode, {
      ok: false,
      stage: authResult.stage || "firebase_id_token_verification",
      error: authResult.error,
    });
  }

  let body = {};
  try {
    body = event.body ? JSON.parse(event.body) : {};
  } catch {
    return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
  }

  const action = String(body.action || (event.httpMethod === "DELETE" ? "delete" : "upload"))
    .trim()
    .toLowerCase();

  try {
    // -------- UPLOAD (base64 image payload) --------
    if (action === "upload") {
      const idempotencyKey = String(body.idempotencyKey || "").trim();
      if (idempotencyKey && idempotencyCache.has(idempotencyKey)) {
        const cached = idempotencyCache.get(idempotencyKey);
        if (Date.now() - cached.ts < 10 * 60 * 1000) {
          return jsonResponse(200, { ok: true, action: "upload", deduplicated: true, ...cached.result });
        }
      }

      const mimeType = String(body.mimeType || "").trim().toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mimeType)) {
        return jsonResponse(400, {
          ok: false,
          error: `Unsupported MIME type "${mimeType}". Allowed: image/jpeg, image/png, image/webp, image/gif.`,
        });
      }

      const rawBase64 = String(body.dataBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
      if (!rawBase64) {
        return jsonResponse(400, { ok: false, error: "Image data (dataBase64) is required." });
      }

      const buffer = Buffer.from(rawBase64, "base64");
      if (!buffer.length) {
        return jsonResponse(400, { ok: false, error: "Decoded image payload is empty." });
      }
      if (buffer.length > MAX_UPLOAD_BYTES) {
        return jsonResponse(413, {
          ok: false,
          error: `Image size (${(buffer.length / (1024 * 1024)).toFixed(2)} MB) exceeds the 5 MB limit.`,
        });
      }

      const ext = extFromMime(mimeType);
      const productId = String(body.productId || "product").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      const fileName = sanitizeFileName(body.fileName || `${productId}-${Date.now()}.${ext}`, ext);

      const result = await uploadBufferToDrive(config, { buffer, fileName, mimeType });

      if (idempotencyKey) {
        if (idempotencyCache.size > 200) {
          const oldest = idempotencyCache.keys().next().value;
          if (oldest) idempotencyCache.delete(oldest);
        }
        idempotencyCache.set(idempotencyKey, { ts: Date.now(), result });
      }

      return jsonResponse(201, {
        ok: true,
        action: "upload",
        authMode: config.authMode,
        ...result,
      });
    }

    // -------- IMPORT FROM EXTERNAL URL (migration helper) --------
    if (action === "import_url") {
      const sourceUrl = String(body.sourceUrl || "").trim();
      if (!isSafeHttpsUrl(sourceUrl)) {
        return jsonResponse(400, { ok: false, error: "sourceUrl must be a valid public HTTPS URL." });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let imgRes;
      try {
        imgRes = await fetch(sourceUrl, {
          method: "GET",
          headers: { Accept: "image/*" },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!imgRes.ok) {
        return jsonResponse(502, {
          ok: false,
          error: `Could not download source image (HTTP ${imgRes.status}).`,
        });
      }

      const headerType = String(imgRes.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const mimeType = ALLOWED_MIME_TYPES.has(headerType) ? headerType : "image/jpeg";
      const arrayBuf = await imgRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);

      if (!buffer.length) {
        return jsonResponse(400, { ok: false, error: "Downloaded source image is empty." });
      }
      if (buffer.length > MAX_UPLOAD_BYTES) {
        return jsonResponse(413, {
          ok: false,
          error: `Downloaded image exceeds 5 MB (${(buffer.length / (1024 * 1024)).toFixed(2)} MB).`,
        });
      }

      const ext = extFromMime(mimeType);
      const productId = String(body.productId || "product").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      const fileName = sanitizeFileName(body.fileName || `${productId}-migrated-${Date.now()}.${ext}`, ext);

      const result = await uploadBufferToDrive(config, { buffer, fileName, mimeType });
      return jsonResponse(201, {
        ok: true,
        action: "import_url",
        authMode: config.authMode,
        ...result,
      });
    }

    // -------- DELETE --------
    if (action === "delete") {
      const fileId = extractDriveFileId(body.fileId || body.storagePath);
      if (!fileId) {
        return jsonResponse(400, {
          ok: false,
          error: "A valid Google Drive fileId or gdrive:<fileId> storagePath is required.",
        });
      }

      const result = await deleteDriveFile(config, fileId);
      return jsonResponse(200, {
        ok: true,
        action: "delete",
        fileId,
        ...result,
      });
    }

    return jsonResponse(400, { ok: false, error: `Unsupported action "${action}".` });
  } catch (err) {
    console.error("[image-drive] Error:", err);
    return jsonResponse(502, {
      ok: false,
      error: err?.message || "Google Drive operation failed.",
    });
  }
}
