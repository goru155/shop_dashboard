/**
 * Hybrid Product Image Management — Provider Architecture, Matching & Ranking
 *
 * Independent providers:
 *   - Provider A: Open Food Facts (barcode lookup + documented search endpoint, CORS-enabled, no key required)
 *   - Provider B: Generic Image Search (optional server-proxied endpoint, e.g. Pexels via /.netlify/functions/image-search)
 *   - Provider C: Manual Upload (handled by imageManager.js via Firebase Storage)
 *
 * All external URLs are validated (HTTPS only, safe host checks).
 * No scraping, no exposed private API keys.
 */

export const MATCH_STATUS = Object.freeze({
  AUTO_APPROVED: "auto_approved",
  NEEDS_REVIEW: "needs_review",
  MANUALLY_SELECTED: "manually_selected",
  MISSING: "missing",
  FAILED: "failed",
});

export const IMAGE_SOURCE = Object.freeze({
  OPEN_FOOD_FACTS: "open_food_facts",
  GENERIC_SEARCH: "generic_search",
  MANUAL_UPLOAD: "manual_upload",
  LEGACY: "legacy",
});

export const DEFAULT_IMAGE_CONFIG = Object.freeze({
  mode: "hybrid", // "auto" | "manual" | "hybrid"
  autoApproveThreshold: 0.78, // >= 0.78 auto-approves in hybrid/auto mode
  reviewThreshold: 0.35, // >= 0.35 shown for manual review
  genericSearchEndpoint: "/.netlify/functions/image-search",
  requestTimeoutMs: 9000,
  batchDelayMs: 450,
  cacheTtlMs: 15 * 60 * 1000,
});

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?)/i;

/**
 * Validates that an external URL is HTTPS and not pointing to a private/loopback host.
 */
export function isSafeHttpsUrl(rawUrl) {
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

/**
 * Normalizes a string for fuzzy token matching.
 */
export function normalizeText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(value) {
  const stopWords = new Set(["the", "and", "for", "with", "pack", "fresh", "of", "in", "a", "an"]);
  return normalizeText(value)
    .split(" ")
    .filter(token => token.length >= 2 && !stopWords.has(token));
}

function tokenOverlapScore(queryTokens, candidateTokens) {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 0;
  const candidateSet = new Set(candidateTokens);
  let matched = 0;
  for (const token of queryTokens) {
    if (candidateSet.has(token)) {
      matched += 1;
    } else {
      for (const c of candidateSet) {
        if (c.length >= 4 && token.length >= 4 && (c.startsWith(token) || token.startsWith(c))) {
          matched += 0.7;
          break;
        }
      }
    }
  }
  return Math.min(1, matched / queryTokens.length);
}

/**
 * Parses a product quantity string/value into comparable grams/mL/count units.
 */
export function parseQuantity(value, unit = "") {
  const combined = `${value ?? ""} ${unit ?? ""}`.trim().toLowerCase();
  const match = combined.match(/(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|gram|grams|ml|l|lt|ltr|litre|liter|nos|pcs|pc|piece|pieces)?/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const rawUnit = (match[2] || "").toLowerCase();
  if (rawUnit === "kg") return { amount: amount * 1000, family: "mass" };
  if (rawUnit === "g" || rawUnit === "gm" || rawUnit === "gms" || rawUnit.startsWith("gram")) {
    return { amount, family: "mass" };
  }
  if (rawUnit === "l" || rawUnit === "lt" || rawUnit === "ltr" || rawUnit.startsWith("lit")) {
    return { amount: amount * 1000, family: "volume" };
  }
  if (rawUnit === "ml") return { amount, family: "volume" };
  if (rawUnit.startsWith("no") || rawUnit.startsWith("pc") || rawUnit.startsWith("piece")) {
    return { amount, family: "count" };
  }
  return { amount, family: "unknown" };
}

function quantityMatchScore(productQty, candidateQty) {
  if (!productQty || !candidateQty) return 0;
  if (productQty.family !== "unknown" && candidateQty.family !== "unknown" && productQty.family !== candidateQty.family) {
    return 0;
  }
  const ratio = Math.min(productQty.amount, candidateQty.amount) / Math.max(productQty.amount, candidateQty.amount);
  if (ratio >= 0.98) return 1;
  if (ratio >= 0.85) return 0.6;
  return 0;
}

/**
 * Computes confidence score (0..1) and match reasons for a candidate image.
 */
export function scoreCandidate(product, candidate) {
  const reasons = [];
  const nameTokens = tokenize(product.name);
  const brandTokens = tokenize(product.brand);
  const candidateNameTokens = tokenize(candidate.productName || candidate.title || "");
  const candidateBrandTokens = tokenize(candidate.brand || "");
  const candidateAllTokens = tokenize(`${candidate.productName || ""} ${candidate.title || ""} ${candidate.brand || ""} ${candidate.packaging || ""}`);

  const cleanProductBarcode = String(product.barcode || "").replace(/\D/g, "");
  const cleanCandidateBarcode = String(candidate.barcode || "").replace(/\D/g, "");

  // Generic photographs are NEVER confirmed product packaging images
  if (candidate.kind === "generic") {
    const overlap = tokenOverlapScore(nameTokens, candidateAllTokens);
    const score = Math.min(0.62, Number((0.28 + overlap * 0.34).toFixed(2)));
    reasons.push("Generic stock/category image");
    if (overlap >= 0.5) reasons.push("Matches product keywords");
    return { confidence: score, reasons };
  }

  // Exact barcode match: strongest possible match
  if (cleanProductBarcode && cleanCandidateBarcode && cleanProductBarcode === cleanCandidateBarcode) {
    reasons.push("Exact barcode match");
    return { confidence: 0.98, reasons };
  }

  let score = 0;

  // Name match (up to 0.50)
  const normProdName = normalizeText(product.name);
  const normCandName = normalizeText(candidate.productName || candidate.title || "");
  const nameOverlap = tokenOverlapScore(nameTokens, candidateNameTokens);

  if (normProdName && normCandName && normProdName === normCandName) {
    score += 0.50;
    reasons.push("Exact product name match");
  } else if (nameOverlap >= 0.85) {
    score += 0.42;
    reasons.push("Strong product name match");
  } else if (nameOverlap >= 0.5) {
    score += 0.25;
    reasons.push("Partial product name match");
  } else if (nameOverlap > 0) {
    score += 0.12;
    reasons.push("Weak keyword overlap");
  }

  // Brand match (up to 0.28)
  if (brandTokens.length > 0) {
    const brandOverlap = tokenOverlapScore(brandTokens, candidateBrandTokens.length ? candidateBrandTokens : candidateAllTokens);
    if (brandOverlap >= 0.9) {
      score += 0.28;
      reasons.push("Exact brand match");
    } else if (brandOverlap >= 0.5) {
      score += 0.14;
      reasons.push("Partial brand match");
    }
  } else if (candidate.brand) {
    // Minor neutral bonus when candidate actually has verified brand metadata
    score += 0.04;
  }

  // Quantity match (up to 0.16)
  const pQty = parseQuantity(product.weightValue ?? product.weight, product.weightUnit);
  const cQty = parseQuantity(candidate.quantity);
  const qtyScore = quantityMatchScore(pQty, cQty);
  if (qtyScore === 1) {
    score += 0.16;
    reasons.push("Exact quantity match");
  } else if (qtyScore > 0) {
    score += 0.08;
    reasons.push("Similar quantity");
  }

  // Packaging metadata bonus (up to 0.06)
  if (candidate.packaging) {
    score += 0.06;
    reasons.push("Packaging info available");
  }

  // Guardrail: weak name-only match without brand or quantity should stay below auto-approve
  const hasBrandOrQtyConfirm = reasons.some(r => r.includes("brand match") || r.includes("Exact quantity match"));
  if (!hasBrandOrQtyConfirm && score > 0.72) {
    score = 0.72;
  }

  return {
    confidence: Math.min(0.99, Number(score.toFixed(2))),
    reasons,
  };
}

/**
 * Builds a clean descriptive query for generic image providers.
 */
export function buildGenericSearchQuery(product) {
  const parts = [];
  const name = String(product.name || "").trim();
  const category = String(product.category || "").trim();
  if (name) parts.push(name);
  if (category && category.toLowerCase() !== "general" && !name.toLowerCase().includes(category.toLowerCase())) {
    parts.push(category);
  }
  parts.push("grocery product photography");
  return parts.join(" ").trim();
}

/**
 * Fetch helper with AbortController timeout.
 */
async function fetchJsonWithTimeout(url, options = {}, timeoutMs = DEFAULT_IMAGE_CONFIG.requestTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: options.signal || controller.signal,
    });
    if (response.status === 429) {
      const err = new Error("Provider rate limit reached. Please retry shortly.");
      err.code = "RATE_LIMITED";
      throw err;
    }
    if (!response.ok) {
      const err = new Error(`Provider returned HTTP ${response.status}`);
      err.code = `HTTP_${response.status}`;
      throw err;
    }
    return await response.json();
  } catch (err) {
    if (err.name === "AbortError") {
      const timeoutErr = new Error("Image provider request timed out.");
      timeoutErr.code = "TIMEOUT";
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * In-memory TTL cache + in-flight dedup map.
 */
const searchCache = new Map();
const inFlightRequests = new Map();

function getCacheKey(providerName, queryKey) {
  return `${providerName}::${normalizeText(queryKey)}`;
}

function readCache(key, ttlMs = DEFAULT_IMAGE_CONFIG.cacheTtlMs) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttlMs) {
    searchCache.delete(key);
    return null;
  }
  return entry.data;
}

function writeCache(key, data) {
  if (searchCache.size > 200) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey) searchCache.delete(oldestKey);
  }
  searchCache.set(key, { ts: Date.now(), data });
}

export function clearImageProviderCache() {
  searchCache.clear();
  inFlightRequests.clear();
}

/**
 * Provider A: Open Food Facts (barcode v2 lookup + documented cgi/search.pl search)
 */
export const openFoodFactsProvider = {
  id: IMAGE_SOURCE.OPEN_FOOD_FACTS,
  label: "Open Food Facts",
  kind: "packaging",

  async search(product, options = {}) {
    const timeoutMs = options.timeoutMs || DEFAULT_IMAGE_CONFIG.requestTimeoutMs;
    const barcode = String(product.barcode || "").replace(/\D/g, "");
    const results = [];

    // 1. Exact barcode lookup via documented API v2 endpoint
    if (barcode.length >= 8) {
      const barcodeKey = getCacheKey("off-barcode", barcode);
      let cached = readCache(barcodeKey);
      if (!cached) {
        const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?fields=code,product_name,brands,quantity,packaging,image_front_url,image_url,image_front_small_url`;
        const data = await fetchJsonWithTimeout(url, { headers: { Accept: "application/json" } }, timeoutMs);
        cached = data;
        writeCache(barcodeKey, cached);
      }
      if (cached?.status === 1 && cached.product) {
        const p = cached.product;
        const imgUrl = p.image_front_url || p.image_url;
        if (isSafeHttpsUrl(imgUrl)) {
          results.push({
            id: `off-${p.code || barcode}`,
            source: IMAGE_SOURCE.OPEN_FOOD_FACTS,
            sourceLabel: "Open Food Facts",
            kind: "packaging",
            imageUrl: imgUrl,
            thumbnailUrl: isSafeHttpsUrl(p.image_front_small_url) ? p.image_front_small_url : imgUrl,
            sourceUrl: `https://world.openfoodfacts.org/product/${encodeURIComponent(p.code || barcode)}`,
            productName: p.product_name || product.name,
            brand: p.brands || "",
            barcode: String(p.code || barcode),
            quantity: p.quantity || "",
            packaging: p.packaging || "",
            attribution: "Image via Open Food Facts contributors",
            license: "CC BY-SA 3.0",
          });
        }
      }
    }

    // 2. Name (+ brand) search via documented cgi/search.pl JSON endpoint
    const searchTerm = [product.brand, product.name].filter(Boolean).join(" ").trim();
    if (searchTerm.length >= 2) {
      const searchKey = getCacheKey("off-search", searchTerm);
      let cached = readCache(searchKey);
      if (!cached) {
        const params = new URLSearchParams({
          search_terms: searchTerm,
          search_simple: "1",
          action: "process",
          json: "1",
          page_size: "8",
          fields: "code,product_name,brands,quantity,packaging,image_front_url,image_url,image_front_small_url",
        });
        const url = `https://world.openfoodfacts.org/cgi/search.pl?${params.toString()}`;
        cached = await fetchJsonWithTimeout(url, { headers: { Accept: "application/json" } }, timeoutMs);
        writeCache(searchKey, cached);
      }

      const items = Array.isArray(cached?.products) ? cached.products : [];
      const seenCodes = new Set(results.map(r => r.barcode));
      for (const p of items) {
        const code = String(p.code || "");
        if (code && seenCodes.has(code)) continue;
        const imgUrl = p.image_front_url || p.image_url;
        if (!isSafeHttpsUrl(imgUrl)) continue;
        seenCodes.add(code);
        results.push({
          id: `off-${code || results.length}`,
          source: IMAGE_SOURCE.OPEN_FOOD_FACTS,
          sourceLabel: "Open Food Facts",
          kind: "packaging",
          imageUrl: imgUrl,
          thumbnailUrl: isSafeHttpsUrl(p.image_front_small_url) ? p.image_front_small_url : imgUrl,
          sourceUrl: code ? `https://world.openfoodfacts.org/product/${encodeURIComponent(code)}` : "https://world.openfoodfacts.org/",
          productName: p.product_name || "Unknown product",
          brand: p.brands || "",
          barcode: code,
          quantity: p.quantity || "",
          packaging: p.packaging || "",
          attribution: "Image via Open Food Facts contributors",
          license: "CC BY-SA 3.0",
        });
      }
    }

    return results;
  },
};

/**
 * Provider B: Generic Image Search (optional server-proxied endpoint, e.g. Pexels).
 * Never exposes private API keys in browser code. Gracefully returns [] if not configured.
 */
export const genericSearchProvider = {
  id: IMAGE_SOURCE.GENERIC_SEARCH,
  label: "Generic Image Search",
  kind: "generic",

  async search(product, options = {}) {
    const endpoint = options.genericSearchEndpoint || DEFAULT_IMAGE_CONFIG.genericSearchEndpoint;
    const query = buildGenericSearchQuery(product);
    if (!query || !endpoint) return [];

    const cacheKey = getCacheKey("generic", query);
    const cached = readCache(cacheKey);
    if (cached) return cached;

    try {
      const url = `${endpoint}?q=${encodeURIComponent(query)}&per_page=6`;
      const data = await fetchJsonWithTimeout(url, { headers: { Accept: "application/json" } }, options.timeoutMs || DEFAULT_IMAGE_CONFIG.requestTimeoutMs);
      const items = Array.isArray(data?.results) ? data.results : [];
      const normalized = items
        .filter(item => isSafeHttpsUrl(item.imageUrl))
        .map((item, idx) => ({
          id: `gen-${item.id || idx}`,
          source: IMAGE_SOURCE.GENERIC_SEARCH,
          sourceLabel: item.sourceLabel || "Generic Photo",
          kind: "generic",
          imageUrl: item.imageUrl,
          thumbnailUrl: isSafeHttpsUrl(item.thumbnailUrl) ? item.thumbnailUrl : item.imageUrl,
          sourceUrl: isSafeHttpsUrl(item.sourceUrl) ? item.sourceUrl : "",
          productName: item.title || product.name,
          title: item.title || product.name,
          brand: "",
          barcode: "",
          quantity: "",
          packaging: "",
          attribution: item.attribution || "Stock photography",
          license: item.license || "Check provider license",
        }));
      writeCache(cacheKey, normalized);
      return normalized;
    } catch (err) {
      // Optional provider: silently degrade on 404/501/unconfigured
      if (err.code === "HTTP_404" || err.code === "HTTP_501" || err.code === "HTTP_503") {
        return [];
      }
      throw err;
    }
  },
};

/**
 * Validates an uploaded image File before client-side compression/upload.
 */
export function validateImageFile(file) {
  if (!file) return { valid: false, error: "No file selected." };
  if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
    return { valid: false, error: "Unsupported format. Upload JPG, PNG, WebP, or GIF." };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { valid: false, error: "File is too large. Maximum size is 5 MB." };
  }
  return { valid: true };
}

/**
 * Orchestrates image lookup across registered providers, prevents duplicate in-flight
 * calls, ranks candidates, and determines match status using configurable thresholds.
 */
export async function findProductImageCandidates(product, config = {}, providers = [openFoodFactsProvider, genericSearchProvider]) {
  const merged = { ...DEFAULT_IMAGE_CONFIG, ...config };
  const dedupKey = getCacheKey(
    "lookup",
    `${product.id || ""}|${product.barcode || ""}|${product.brand || ""}|${product.name || ""}|${product.weight || ""}|${product.category || ""}`
  );

  if (inFlightRequests.has(dedupKey)) {
    return inFlightRequests.get(dedupKey);
  }

  const task = (async () => {
    const rawCandidates = [];
    const errors = [];

    // 1. Query packaging database provider(s) first
    const packagingProviders = providers.filter(p => p.kind === "packaging");
    for (const provider of packagingProviders) {
      try {
        const found = await provider.search(product, merged);
        rawCandidates.push(...found);
      } catch (err) {
        errors.push({ provider: provider.id, message: err.message, code: err.code });
      }
    }

    // Score packaging candidates first
    let scored = rawCandidates.map(candidate => {
      const { confidence, reasons } = scoreCandidate(product, candidate);
      return { ...candidate, confidence, reasons };
    });

    const hasStrongPackaging = scored.some(c => c.kind === "packaging" && c.confidence >= merged.autoApproveThreshold);

    // 2. Fallback to generic image search if no high-confidence packaging image was found
    if (!hasStrongPackaging || merged.includeGeneric) {
      const genericProviders = providers.filter(p => p.kind === "generic");
      for (const provider of genericProviders) {
        try {
          const found = await provider.search(product, merged);
          for (const candidate of found) {
            const { confidence, reasons } = scoreCandidate(product, candidate);
            scored.push({ ...candidate, confidence, reasons });
          }
        } catch (err) {
          errors.push({ provider: provider.id, message: err.message, code: err.code });
        }
      }
    }

    // Sort highest confidence first (packaging wins ties over generic)
    scored.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      if (a.kind === "packaging" && b.kind !== "packaging") return -1;
      if (b.kind === "packaging" && a.kind !== "packaging") return 1;
      return 0;
    });

    const topCandidate = scored[0] || null;
    let status = MATCH_STATUS.MISSING;
    let autoSelected = null;

    if (!topCandidate) {
      status = errors.length > 0 ? MATCH_STATUS.FAILED : MATCH_STATUS.MISSING;
    } else if (
      topCandidate.kind === "packaging" &&
      topCandidate.confidence >= merged.autoApproveThreshold &&
      merged.mode !== "manual"
    ) {
      status = MATCH_STATUS.AUTO_APPROVED;
      autoSelected = topCandidate;
    } else if (topCandidate.confidence >= merged.reviewThreshold) {
      status = MATCH_STATUS.NEEDS_REVIEW;
    } else {
      status = MATCH_STATUS.MISSING;
    }

    return {
      candidates: scored.slice(0, 12),
      bestMatch: topCandidate,
      autoSelected,
      status,
      errors,
      fetchedAt: new Date().toISOString(),
    };
  })();

  inFlightRequests.set(dedupKey, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(dedupKey);
  }
}

/**
 * Builds the Firestore metadata patch for a chosen image candidate or upload.
 * Keeps legacy `image` field populated for full backward compatibility with the storefront.
 */
export function buildImageMetadataPatch({
  imageUrl,
  storagePath = "",
  source = IMAGE_SOURCE.MANUAL_UPLOAD,
  sourceUrl = "",
  attribution = "",
  license = "",
  matchStatus = MATCH_STATUS.MANUALLY_SELECTED,
  matchConfidence = 1,
  isManual = false,
  isGeneric = false,
}) {
  return {
    image: imageUrl || "",
    image_url: imageUrl || "",
    image_storage_path: storagePath || "",
    image_source: source || "",
    image_source_url: sourceUrl || "",
    image_attribution: attribution || "",
    image_license: license || "",
    image_match_status: matchStatus,
    image_match_confidence: Number.isFinite(Number(matchConfidence)) ? Number(matchConfidence) : 0,
    image_last_fetched_at: new Date(),
    image_is_manual: Boolean(isManual),
    image_is_generic: Boolean(isGeneric),
  };
}
