/**
 * Netlify Serverless Function: Google Sheets Image Registry
 *
 * Uses Node built-in crypto + native fetch (no external npm dependencies).
 * Communicates securely with Google Sheets API v4 using a service account.
 * Verifies Firebase ID tokens server-side and restricts write operations to ADMIN_EMAIL.
 *
 * Required server-side environment variables:
 *   GOOGLE_SHEETS_SPREADSHEET_ID
 *   GOOGLE_SERVICE_ACCOUNT_JSON
 *   FIREBASE_PROJECT_ID
 *   ADMIN_EMAIL
 *
 * Optional:
 *   GOOGLE_SHEETS_SHEET_NAME  (defaults to "Images" if present, otherwise first sheet)
 */

import crypto from "node:crypto";

const SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

const HEADERS = [
  "productId",
  "productName",
  "imageUrl",
  "storagePath",
  "source",
  "sourceUrl",
  "attribution",
  "license",
  "updatedAt",
  "status",
];

const ALLOWED_STATUSES = new Set(["active", "inactive", "deleted"]);
const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?)/i;

const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 12000;
const READ_CACHE_TTL_MS = 60 * 1000;

// In-memory cold-start caches
let cachedAccessToken = null;
let cachedAccessTokenExpiryMs = 0;
let cachedFirebaseCerts = null;
let cachedFirebaseCertsExpiryMs = 0;
let cachedSheetTitle = null;
let cachedReadPayload = null;
let cachedReadExpiryMs = 0;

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
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    ...extra,
  };
}

function jsonResponse(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: corsHeaders(extraHeaders),
    body: JSON.stringify({
      ...payload,
      timestamp: new Date().toISOString(),
    }),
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

function sanitizeText(value, maxLen = 500) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\r|\n/g, " ").trim().slice(0, maxLen);
}

function normalizeEnvValue(raw) {
  return String(raw || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

function getConfig() {
  const spreadsheetId = normalizeEnvValue(process.env.GOOGLE_SHEETS_SPREADSHEET_ID);
  const rawServiceAccount = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim();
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
  const configuredSheetName = normalizeEnvValue(process.env.GOOGLE_SHEETS_SHEET_NAME);

  let serviceAccount = null;
  if (rawServiceAccount) {
    try {
      serviceAccount = JSON.parse(rawServiceAccount);
      if (typeof serviceAccount.private_key === "string") {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
      }
    } catch {
      serviceAccount = null;
    }
  }

  return {
    spreadsheetId,
    serviceAccount,
    firebaseProjectId,
    firebaseProjectIdSource,
    adminEmail,
    configuredSheetName,
  };
}

async function fetchWithRetry(url, options = {}, retries = MAX_RETRIES) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);

      if (
        (response.status === 429 || response.status >= 500) &&
        attempt < retries
      ) {
        const delayMs = Math.min(4000, 300 * 2 ** attempt) + Math.floor(Math.random() * 150);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      return response;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        const delayMs = Math.min(4000, 300 * 2 ** attempt) + Math.floor(Math.random() * 150);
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

  const certs = await res.json();
  cachedFirebaseCerts = certs;
  cachedFirebaseCertsExpiryMs = Date.now() + ttlSec * 1000;
  return certs;
}

async function verifyAdminAuth(event, config) {
  const authHeader =
    event.headers?.authorization || event.headers?.Authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    return { ok: false, statusCode: 401, error: "Missing Bearer authentication token." };
  }

  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    return { ok: false, statusCode: 401, error: "Empty authentication token." };
  }

  if (!config.firebaseProjectId) {
    return {
      ok: false,
      statusCode: 500,
      error: "Server authentication is not configured (missing FIREBASE_PROJECT_ID).",
    };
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
    console.warn("[image-registry] Auth check failed", {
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
    console.warn("[image-registry] Auth check failed", {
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
    return { ok: false, statusCode: 401, error: "Invalid token subject." };
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    return { ok: false, statusCode: 401, error: "Authentication token has expired." };
  }
  if (typeof payload.iat !== "number" || payload.iat > nowSec + 300) {
    return { ok: false, statusCode: 401, error: "Invalid token issued-at time." };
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

  const signedContent = `${parts[0]}.${parts[1]}`;
  const signature = base64UrlDecode(parts[2]);

  let isValidSig = false;
  try {
    isValidSig = crypto.verify(
      "RSA-SHA256",
      Buffer.from(signedContent, "utf8"),
      cert,
      signature
    );
  } catch {
    isValidSig = false;
  }

  if (!isValidSig) {
    return { ok: false, statusCode: 401, error: "Invalid token signature." };
  }

  const email = String(payload.email || "").trim().toLowerCase();
  if (!config.adminEmail) {
    return {
      ok: false,
      statusCode: 500,
      error: "Server admin authorization is not configured (missing ADMIN_EMAIL).",
    };
  }

  if (!email || email !== config.adminEmail) {
    return { ok: false, statusCode: 403, error: "Forbidden: administrator access required." };
  }

  if (payload.email_verified === false) {
    return { ok: false, statusCode: 403, error: "Forbidden: administrator email is not verified." };
  }

  return { ok: true, user: { uid: payload.sub, email } };
}

/* ===================== GOOGLE SERVICE ACCOUNT OAUTH2 ===================== */

async function getGoogleAccessToken(serviceAccount) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiryMs) {
    return cachedAccessToken;
  }

  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new Error("Invalid GOOGLE_SERVICE_ACCOUNT_JSON credentials.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const jwtHeader = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const jwtClaim = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: SHEETS_SCOPE,
      aud: serviceAccount.token_uri || OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${jwtHeader}.${jwtClaim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(serviceAccount.private_key));
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetchWithRetry(
    serviceAccount.token_uri || OAUTH_TOKEN_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
    2
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Google OAuth2 token exchange failed (HTTP ${res.status}): ${errText.slice(0, 200)}`
    );
  }

  const data = await res.json();
  if (!data?.access_token) {
    throw new Error("Google OAuth2 response missing access_token.");
  }

  const expiresInSec = Number(data.expires_in) || 3600;
  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiryMs = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
  return cachedAccessToken;
}

/* ===================== GOOGLE SHEETS API HELPERS ===================== */

function quoteSheetName(name) {
  const escaped = String(name || "Sheet1").replace(/'/g, "''");
  return `'${escaped}'`;
}

async function resolveSheetTitle(config, accessToken) {
  if (config.configuredSheetName) {
    return config.configuredSheetName;
  }
  if (cachedSheetTitle) {
    return cachedSheetTitle;
  }

  const metaUrl = `${SHEETS_API_BASE}/${encodeURIComponent(
    config.spreadsheetId
  )}?fields=sheets.properties.title`;

  const res = await fetchWithRetry(metaUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed to read spreadsheet metadata (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const meta = await res.json();
  const titles = (meta?.sheets || [])
    .map((s) => s?.properties?.title)
    .filter(Boolean);

  if (titles.length === 0) {
    throw new Error("No worksheets found in the configured spreadsheet.");
  }

  const preferred =
    titles.find((t) => /^images$/i.test(t)) ||
    titles.find((t) => /^(image[_ ]?registry|product[_ ]?images)$/i.test(t)) ||
    titles[0];

  cachedSheetTitle = preferred;
  return preferred;
}

async function readSheetRows(config, accessToken, sheetTitle) {
  const range = `${quoteSheetName(sheetTitle)}!A1:J`;
  const url = `${SHEETS_API_BASE}/${encodeURIComponent(
    config.spreadsheetId
  )}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE`;

  const res = await fetchWithRetry(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed to read sheet values (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const values = Array.isArray(data?.values) ? data.values : [];

  const records = [];
  for (let i = 1; i < values.length; i += 1) {
    const row = values[i] || [];
    const productId = sanitizeText(row[0], 128);
    if (!productId) continue;

    records.push({
      rowNumber: i + 1, // 1-indexed sheet row
      productId,
      productName: sanitizeText(row[1], 300),
      imageUrl: sanitizeText(row[2], 2048),
      storagePath: sanitizeText(row[3], 500),
      source: sanitizeText(row[4], 100),
      sourceUrl: sanitizeText(row[5], 2048),
      attribution: sanitizeText(row[6], 500),
      license: sanitizeText(row[7], 200),
      updatedAt: sanitizeText(row[8], 100),
      status: sanitizeText(row[9], 50).toLowerCase() || "active",
    });
  }

  return { hasHeaderRow: values.length > 0 && values[0].length > 0, records };
}

async function ensureHeaderRow(config, accessToken, sheetTitle) {
  const range = `${quoteSheetName(sheetTitle)}!A1:J1`;
  const url = `${SHEETS_API_BASE}/${encodeURIComponent(
    config.spreadsheetId
  )}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;

  const res = await fetchWithRetry(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ range, values: [HEADERS] }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed to write header row (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
}

function recordToRow(rec) {
  return [
    rec.productId,
    rec.productName,
    rec.imageUrl,
    rec.storagePath,
    rec.source,
    rec.sourceUrl,
    rec.attribution,
    rec.license,
    rec.updatedAt,
    rec.status,
  ];
}

async function batchUpdateRows(config, accessToken, sheetTitle, updates) {
  if (!updates.length) return;
  const url = `${SHEETS_API_BASE}/${encodeURIComponent(
    config.spreadsheetId
  )}/values:batchUpdate`;

  const data = updates.map(({ rowNumber, record }) => ({
    range: `${quoteSheetName(sheetTitle)}!A${rowNumber}:J${rowNumber}`,
    values: [recordToRow(record)],
  }));

  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      valueInputOption: "RAW",
      data,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed to batch update rows (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
}

async function appendRows(config, accessToken, sheetTitle, records) {
  if (!records.length) return;
  const range = `${quoteSheetName(sheetTitle)}!A:J`;
  const url = `${SHEETS_API_BASE}/${encodeURIComponent(
    config.spreadsheetId
  )}/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      values: records.map(recordToRow),
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed to append rows (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
}

function invalidateReadCache() {
  cachedReadPayload = null;
  cachedReadExpiryMs = 0;
}

/* ===================== VALIDATION & NORMALIZATION ===================== */

function validateAndNormalizeRecord(input, { requireImageUrl = true } = {}) {
  const productId = sanitizeText(input?.productId, 128);
  if (!productId) {
    return { ok: false, error: "productId is required." };
  }

  const imageUrl = sanitizeText(input?.imageUrl, 2048);
  if (requireImageUrl && !imageUrl) {
    return { ok: false, error: `imageUrl is required for product "${productId}".` };
  }
  if (imageUrl && !isSafeHttpsUrl(imageUrl)) {
    return { ok: false, error: `imageUrl must be a valid public HTTPS URL for product "${productId}".` };
  }

  const sourceUrl = sanitizeText(input?.sourceUrl, 2048);
  const safeSourceUrl = sourceUrl && isSafeHttpsUrl(sourceUrl) ? sourceUrl : "";

  const rawStatus = sanitizeText(input?.status, 50).toLowerCase() || "active";
  const status = ALLOWED_STATUSES.has(rawStatus) ? rawStatus : "active";

  return {
    ok: true,
    record: {
      productId,
      productName: sanitizeText(input?.productName, 300),
      imageUrl,
      storagePath: sanitizeText(input?.storagePath, 500),
      source: sanitizeText(input?.source, 100),
      sourceUrl: safeSourceUrl,
      attribution: sanitizeText(input?.attribution, 500),
      license: sanitizeText(input?.license, 200),
      updatedAt: new Date().toISOString(),
      status,
    },
  };
}

function findMatchingRow(records, target, { replacePrimary = false } = {}) {
  // 1. Exact storagePath match (if present)
  if (target.storagePath) {
    const byPath = records.find(
      (r) => r.productId === target.productId && r.storagePath === target.storagePath
    );
    if (byPath) return byPath;
  }

  // 2. Exact imageUrl match
  if (target.imageUrl) {
    const byUrl = records.find(
      (r) => r.productId === target.productId && r.imageUrl === target.imageUrl
    );
    if (byUrl) return byUrl;
  }

  // 3. Primary product record replacement
  if (replacePrimary) {
    const activeForProduct = records.find(
      (r) => r.productId === target.productId && r.status === "active"
    );
    if (activeForProduct) return activeForProduct;

    const anyForProduct = records.find((r) => r.productId === target.productId);
    if (anyForProduct) return anyForProduct;
  }

  return null;
}

function recordsAreEquivalent(existing, incoming) {
  return (
    existing.productName === incoming.productName &&
    existing.imageUrl === incoming.imageUrl &&
    existing.storagePath === incoming.storagePath &&
    existing.source === incoming.source &&
    existing.sourceUrl === incoming.sourceUrl &&
    existing.attribution === incoming.attribution &&
    existing.license === incoming.license &&
    existing.status === incoming.status
  );
}

function toPublicRecord(rec) {
  return {
    productId: rec.productId,
    productName: rec.productName,
    imageUrl: rec.imageUrl,
    storagePath: rec.storagePath,
    source: rec.source,
    sourceUrl: rec.sourceUrl,
    attribution: rec.attribution,
    license: rec.license,
    updatedAt: rec.updatedAt,
    status: rec.status,
  };
}

/* ===================== MAIN HANDLER ===================== */

export async function handler(event) {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders(), body: "" };
  }

  const config = getConfig();
  if (!config.spreadsheetId || !config.serviceAccount) {
    return jsonResponse(503, {
      ok: false,
      error: "Google Sheets image registry is not configured on the server.",
    });
  }

  try {
    // -------------------- GET (Batch Read) --------------------
    if (event.httpMethod === "GET") {
      const qs = event.queryStringParameters || {};
      const includeInactive = qs.includeInactive === "true";
      const productIdFilter = sanitizeText(qs.productId, 128);
      const bypassCache = qs.refresh === "1" || qs.refresh === "true";

      if (includeInactive) {
        const authResult = await verifyAdminAuth(event, config);
        if (!authResult.ok) {
          return jsonResponse(authResult.statusCode, { ok: false, error: authResult.error });
        }
      }

      let allRecords;
      if (
        !bypassCache &&
        !includeInactive &&
        cachedReadPayload &&
        Date.now() < cachedReadExpiryMs
      ) {
        allRecords = cachedReadPayload;
      } else {
        const accessToken = await getGoogleAccessToken(config.serviceAccount);
        const sheetTitle = await resolveSheetTitle(config, accessToken);
        const { records } = await readSheetRows(config, accessToken, sheetTitle);
        allRecords = records;
        cachedReadPayload = records;
        cachedReadExpiryMs = Date.now() + READ_CACHE_TTL_MS;
      }

      let filtered = includeInactive
        ? allRecords
        : allRecords.filter((r) => r.status === "active" && isSafeHttpsUrl(r.imageUrl));

      if (productIdFilter) {
        filtered = filtered.filter((r) => r.productId === productIdFilter);
      }

      // Build convenient grouped map by productId (supports multiple images per product)
      const byProductId = {};
      for (const rec of filtered) {
        if (!byProductId[rec.productId]) byProductId[rec.productId] = [];
        byProductId[rec.productId].push(toPublicRecord(rec));
      }

      return jsonResponse(
        200,
        {
          ok: true,
          action: "retrieve",
          count: filtered.length,
          records: filtered.map(toPublicRecord),
          byProductId,
        },
        includeInactive
          ? { "Cache-Control": "no-store" }
          : { "Cache-Control": "public, max-age=60, s-maxage=60" }
      );
    }

    // -------------------- WRITE OPERATIONS (ADMIN ONLY) --------------------
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(event.httpMethod)) {
      return jsonResponse(405, { ok: false, error: "Method not allowed." });
    }

    const authResult = await verifyAdminAuth(event, config);
    if (!authResult.ok) {
      return jsonResponse(authResult.statusCode, { ok: false, error: authResult.error });
    }

    let body = {};
    try {
      body = event.body ? JSON.parse(event.body) : {};
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
    }

    let action = sanitizeText(body.action, 40).toLowerCase();
    if (!action) {
      if (event.httpMethod === "DELETE") action = "delete";
      else if (event.httpMethod === "PUT" || event.httpMethod === "PATCH") action = "update";
      else action = "upsert";
    }

    const accessToken = await getGoogleAccessToken(config.serviceAccount);
    const sheetTitle = await resolveSheetTitle(config, accessToken);
    const { hasHeaderRow, records: existingRecords } = await readSheetRows(
      config,
      accessToken,
      sheetTitle
    );

    if (!hasHeaderRow) {
      await ensureHeaderRow(config, accessToken, sheetTitle);
    }

    // -------- CREATE / UPDATE / UPSERT --------
    if (action === "create" || action === "update" || action === "upsert") {
      const input = body.record || body;
      const replacePrimary = Boolean(body.replacePrimary ?? input.replacePrimary ?? true);
      const validated = validateAndNormalizeRecord(input, { requireImageUrl: true });
      if (!validated.ok) {
        return jsonResponse(400, { ok: false, error: validated.error });
      }

      const incoming = validated.record;
      const existing = findMatchingRow(existingRecords, incoming, { replacePrimary });

      if (existing) {
        if (recordsAreEquivalent(existing, incoming)) {
          return jsonResponse(200, {
            ok: true,
            action: "skipped",
            duplicate: true,
            record: toPublicRecord(existing),
          });
        }

        await batchUpdateRows(config, accessToken, sheetTitle, [
          { rowNumber: existing.rowNumber, record: incoming },
        ]);
        invalidateReadCache();
        return jsonResponse(200, {
          ok: true,
          action: "updated",
          record: toPublicRecord(incoming),
        });
      }

      await appendRows(config, accessToken, sheetTitle, [incoming]);
      invalidateReadCache();
      return jsonResponse(201, {
        ok: true,
        action: "created",
        record: toPublicRecord(incoming),
      });
    }

    // -------- DELETE / DEACTIVATE --------
    if (action === "delete" || action === "deactivate") {
      const productId = sanitizeText(body.productId || body.record?.productId, 128);
      const storagePath = sanitizeText(body.storagePath || body.record?.storagePath, 500);
      const imageUrl = sanitizeText(body.imageUrl || body.record?.imageUrl, 2048);
      const nextStatus = action === "deactivate" ? "inactive" : "deleted";

      if (!productId) {
        return jsonResponse(400, { ok: false, error: "productId is required for deletion." });
      }

      const matches = existingRecords.filter((r) => {
        if (r.productId !== productId) return false;
        if (r.status === nextStatus) return false;
        if (storagePath && r.storagePath === storagePath) return true;
        if (imageUrl && r.imageUrl === imageUrl) return true;
        if (!storagePath && !imageUrl) return true;
        return false;
      });

      if (matches.length === 0) {
        return jsonResponse(200, {
          ok: true,
          action: nextStatus,
          affected: 0,
          message: "No matching active registry record found.",
        });
      }

      const nowIso = new Date().toISOString();
      const updates = matches.map((row) => ({
        rowNumber: row.rowNumber,
        record: {
          ...row,
          updatedAt: nowIso,
          status: nextStatus,
        },
      }));

      await batchUpdateRows(config, accessToken, sheetTitle, updates);
      invalidateReadCache();

      return jsonResponse(200, {
        ok: true,
        action: nextStatus,
        affected: updates.length,
      });
    }

    // -------- BULK SYNC --------
    if (action === "bulk_sync") {
      const items = Array.isArray(body.records) ? body.records : [];
      if (items.length === 0) {
        return jsonResponse(400, { ok: false, error: "records array is required and cannot be empty." });
      }
      if (items.length > 200) {
        return jsonResponse(400, { ok: false, error: "Maximum 200 records per bulk_sync request." });
      }

      const stats = { created: 0, updated: 0, skipped: 0, failed: 0 };
      const errors = [];
      const toUpdate = [];
      const toAppend = [];
      const seenKeys = new Set();

      // Track mutable copy so duplicates inside the same batch are deduplicated too
      const workingRows = [...existingRecords];

      for (let i = 0; i < items.length; i += 1) {
        const raw = items[i];
        const validated = validateAndNormalizeRecord(raw, { requireImageUrl: true });
        if (!validated.ok) {
          stats.failed += 1;
          errors.push({
            index: i,
            productId: sanitizeText(raw?.productId, 128),
            error: validated.error,
          });
          continue;
        }

        const incoming = validated.record;
        const dedupKey = `${incoming.productId}||${incoming.storagePath || incoming.imageUrl}`;
        if (seenKeys.has(dedupKey)) {
          stats.skipped += 1;
          continue;
        }
        seenKeys.add(dedupKey);

        const existing = findMatchingRow(workingRows, incoming, {
          replacePrimary: Boolean(raw?.replacePrimary),
        });

        if (existing) {
          if (recordsAreEquivalent(existing, incoming)) {
            stats.skipped += 1;
          } else {
            toUpdate.push({ rowNumber: existing.rowNumber, record: incoming });
            // Update in-memory copy to keep batch idempotent
            Object.assign(existing, incoming);
            stats.updated += 1;
          }
        } else {
          toAppend.push(incoming);
          workingRows.push({ rowNumber: -1, ...incoming });
          stats.created += 1;
        }
      }

      if (toUpdate.length > 0) {
        await batchUpdateRows(config, accessToken, sheetTitle, toUpdate);
      }
      if (toAppend.length > 0) {
        await appendRows(config, accessToken, sheetTitle, toAppend);
      }
      if (toUpdate.length > 0 || toAppend.length > 0) {
        invalidateReadCache();
      }

      return jsonResponse(200, {
        ok: true,
        action: "bulk_sync",
        stats,
        errors,
      });
    }

    return jsonResponse(400, { ok: false, error: `Unsupported action "${action}".` });
  } catch (err) {
    console.error("[image-registry] Error:", err);
    return jsonResponse(502, {
      ok: false,
      error: "Image registry operation failed.",
      details: err?.message || String(err),
    });
  }
}
