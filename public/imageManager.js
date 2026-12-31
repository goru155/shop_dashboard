/**
 * Hybrid Product Image Management — Admin Controller
 *
 * Manages:
 *  - Admin image settings (hybrid / auto / manual mode + configurable thresholds)
 *  - Client-side WebP resizing/compression + Firebase Storage permanent uploads
 *  - Per-product Manage Image modal (search, preview, select, upload, replace, remove, retry)
 *  - Bulk Fetch Images modal (batch processing, progress, cancel, retry failed, review & approve)
 *  - Non-blocking auto-fetch hook after new product creation
 */

import {
  DEFAULT_IMAGE_CONFIG,
  IMAGE_SOURCE,
  MATCH_STATUS,
  buildImageMetadataPatch,
  findProductImageCandidates,
  isSafeHttpsUrl,
  validateImageFile,
} from "./imageProviders.js";

const STATUS_LABELS = {
  [MATCH_STATUS.AUTO_APPROVED]: "Auto Approved",
  [MATCH_STATUS.NEEDS_REVIEW]: "Needs Review",
  [MATCH_STATUS.MANUALLY_SELECTED]: "Manual",
  [MATCH_STATUS.MISSING]: "Missing",
  [MATCH_STATUS.FAILED]: "Failed",
};

const SOURCE_LABELS = {
  [IMAGE_SOURCE.OPEN_FOOD_FACTS]: "Packaging",
  [IMAGE_SOURCE.GENERIC_SEARCH]: "Generic Photo",
  [IMAGE_SOURCE.MANUAL_UPLOAD]: "Uploaded",
  [IMAGE_SOURCE.LEGACY]: "Existing",
};

/**
 * Compresses & resizes an image File to WebP (max 1000px) using browser canvas.
 * Falls back to original file if canvas conversion is unsupported.
 * Always keeps extension, contentType, and actual blob MIME type in sync.
 */
function extFromMimeType(mimeType) {
  switch (mimeType) {
    case "image/webp":
      return "webp";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    default:
      return "jpg";
  }
}

async function compressImageToWebp(file, maxSize = 1000, quality = 0.84) {
  if (!file || typeof document === "undefined" || !file.type?.startsWith("image/")) {
    const contentType = file?.type || "application/octet-stream";
    return { blob: file, ext: extFromMimeType(contentType), contentType };
  }

  // Skip re-encoding GIFs to preserve animation
  if (file.type === "image/gif") {
    return { blob: file, ext: "gif", contentType: "image/gif" };
  }

  let imgUrl = "";
  try {
    imgUrl = URL.createObjectURL(file);
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode selected image file."));
      el.src = imgUrl;
    });

    let { width, height } = img;
    if (width > maxSize || height > maxSize) {
      if (width >= height) {
        height = Math.round((height * maxSize) / width);
        width = maxSize;
      } else {
        width = Math.round((width * maxSize) / height);
        height = maxSize;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context is unavailable for image compression.");
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", quality));
    if (blob && blob.size > 0) {
      const actualType = blob.type || "image/webp";
      // Some browsers silently fall back to image/png when WebP encoding is unsupported
      if (["image/webp", "image/png", "image/jpeg"].includes(actualType)) {
        return { blob, ext: extFromMimeType(actualType), contentType: actualType };
      }
    }
  } catch (err) {
    console.warn("Image compression fallback to original file:", err);
  } finally {
    if (imgUrl) {
      URL.revokeObjectURL(imgUrl);
    }
  }

  const fallbackType = file.type || "image/jpeg";
  return { blob: file, ext: extFromMimeType(fallbackType), contentType: fallbackType };
}

function getEffectiveImageUrl(product) {
  return product?.image_url || product?.image || "";
}

export function renderProductImageBadge(product, escapeHtml) {
  const url = getEffectiveImageUrl(product);
  const status = product?.image_match_status || (url ? MATCH_STATUS.MANUALLY_SELECTED : MATCH_STATUS.MISSING);
  const source = product?.image_source || (url ? IMAGE_SOURCE.LEGACY : "");
  const sourceText = source ? (SOURCE_LABELS[source] || source) : "";
  const isGeneric = Boolean(product?.image_is_generic || source === IMAGE_SOURCE.GENERIC_SEARCH);
  const fit = isGeneric ? "cover" : "contain";

  const thumbHtml = url
    ? `<img class="inv-img-thumb" src="${escapeHtml(url)}" alt="${escapeHtml(product?.name || "Product")}" loading="lazy" style="object-fit:${fit};" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';"><span class="inv-img-placeholder" style="display:none;">📷</span>`
    : `<span class="inv-img-placeholder" title="No image">📷</span>`;

  const badgeClass =
    status === MATCH_STATUS.AUTO_APPROVED
      ? "is-auto"
      : status === MATCH_STATUS.NEEDS_REVIEW
        ? "is-review"
        : status === MATCH_STATUS.FAILED
          ? "is-failed"
          : status === MATCH_STATUS.MANUALLY_SELECTED
            ? "is-manual"
            : "is-missing";

  const badgeLabel = sourceText || STATUS_LABELS[status] || "Missing";

  return {
    thumbHtml,
    badgeHtml: `<span class="inv-img-badge ${badgeClass}">${escapeHtml(badgeLabel)}</span>`,
  };
}

const IMAGE_REGISTRY_ENDPOINT = "/.netlify/functions/image-registry";
const IMAGE_DRIVE_ENDPOINT = "/.netlify/functions/image-drive";
const MIGRATION_BATCH_SIZE = 50;

function isDriveStoragePath(storagePath) {
  return typeof storagePath === "string" && storagePath.startsWith("gdrive:");
}

function isDriveUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /drive\.google\.com|googleusercontent\.com/i.test(url);
}

async function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Could not read image data for upload."));
    reader.readAsDataURL(blob);
  });
}

function extractProductImageUrls(product) {
  const urls = [];
  const primary = getEffectiveImageUrl(product);
  if (primary && isSafeHttpsUrl(primary)) {
    urls.push(primary);
  }
  const extraLists = [product?.images, product?.image_urls];
  for (const list of extraLists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const candidate = typeof entry === "string" ? entry : entry?.imageUrl || entry?.url || "";
      if (candidate && isSafeHttpsUrl(candidate) && !urls.includes(candidate)) {
        urls.push(candidate);
      }
    }
  }
  return urls;
}

function buildRegistryRecordFromProduct(product, overrides = {}) {
  const imageUrl = overrides.imageUrl ?? getEffectiveImageUrl(product);
  return {
    productId: String(product?.id || overrides.productId || "").trim(),
    productName: String(overrides.productName ?? product?.name ?? "").trim(),
    imageUrl: String(imageUrl || "").trim(),
    storagePath: String(overrides.storagePath ?? product?.image_storage_path ?? "").trim(),
    source: String(overrides.source ?? product?.image_source ?? (imageUrl ? IMAGE_SOURCE.LEGACY : "")).trim(),
    sourceUrl: String(overrides.sourceUrl ?? product?.image_source_url ?? "").trim(),
    attribution: String(overrides.attribution ?? product?.image_attribution ?? "").trim(),
    license: String(overrides.license ?? product?.image_license ?? "").trim(),
    status: String(overrides.status || "active").trim().toLowerCase(),
    ...(overrides.replacePrimary !== undefined ? { replacePrimary: Boolean(overrides.replacePrimary) } : {}),
  };
}

export function createImageManager({
  db,
  getInventory,
  escapeHtml,
  firestoreHelpers,
  getAuthToken = null,
  getAuthStatus = null,
}) {
  const { doc, getDoc, setDoc, updateDoc } = firestoreHelpers;

  let config = { ...DEFAULT_IMAGE_CONFIG };
  let activeProductId = null;
  let pendingUploadFile = null;
  let pendingUploadPreviewUrl = "";
  let bulkCancelled = false;
  let bulkRunning = false;
  const bulkResults = new Map(); // productId -> { status, candidate, error, selected }
  let bulkIncludeExisting = false;
  let bulkSelectedIds = new Set();

  // Google Sheets registry retry queue + migration state
  const failedRegistryOps = new Map(); // opKey -> payload
  let migrationRunning = false;
  let migrationFailedRecords = [];

  async function loadConfig() {
    try {
      const snap = await getDoc(doc(db, "settings", "imageConfig"));
      if (snap.exists()) {
        const data = snap.data() || {};
        config = {
          ...DEFAULT_IMAGE_CONFIG,
          mode: ["auto", "manual", "hybrid"].includes(data.mode) ? data.mode : DEFAULT_IMAGE_CONFIG.mode,
          autoApproveThreshold: Number.isFinite(Number(data.autoApproveThreshold))
            ? Math.min(0.99, Math.max(0.4, Number(data.autoApproveThreshold)))
            : DEFAULT_IMAGE_CONFIG.autoApproveThreshold,
          reviewThreshold: Number.isFinite(Number(data.reviewThreshold))
            ? Math.min(0.9, Math.max(0.1, Number(data.reviewThreshold)))
            : DEFAULT_IMAGE_CONFIG.reviewThreshold,
        };
      }
    } catch (err) {
      console.warn("Could not load image config, using defaults:", err);
    }
    syncSettingsUi();
  }

  function syncSettingsUi() {
    const modeEl = document.getElementById("imgModeSetting");
    const thresholdEl = document.getElementById("imgThresholdSetting");
    const thresholdValEl = document.getElementById("imgThresholdValue");
    if (modeEl) modeEl.value = config.mode;
    if (thresholdEl) thresholdEl.value = String(Math.round(config.autoApproveThreshold * 100));
    if (thresholdValEl) thresholdValEl.textContent = `${Math.round(config.autoApproveThreshold * 100)}%`;
  }

  async function saveConfig() {
    const modeEl = document.getElementById("imgModeSetting");
    const thresholdEl = document.getElementById("imgThresholdSetting");
    const nextMode = modeEl?.value || "hybrid";
    const nextThreshold = Math.min(0.99, Math.max(0.4, (Number(thresholdEl?.value) || 78) / 100));

    config = {
      ...config,
      mode: nextMode,
      autoApproveThreshold: nextThreshold,
    };

    syncSettingsUi();
    try {
      await setDoc(
        doc(db, "settings", "imageConfig"),
        {
          mode: config.mode,
          autoApproveThreshold: config.autoApproveThreshold,
          reviewThreshold: config.reviewThreshold,
          updatedAt: new Date(),
        },
        { merge: true }
      );
      setImageToolbarStatus(`Saved: ${config.mode} mode (${Math.round(config.autoApproveThreshold * 100)}% threshold)`, "success");
    } catch (err) {
      console.error("Failed to save image settings:", err);
      setImageToolbarStatus(`Failed to save settings: ${err.message}`, "error");
    }
  }

  function setImageToolbarStatus(text, type = "info") {
    const el = document.getElementById("imageManagerStatus");
    if (!el) return;
    el.textContent = text || "";
    el.dataset.type = type;
  }

  async function callImageRegistry(payload, { retries = 2, trackFailure = true } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (typeof getAuthToken === "function") {
      try {
        const token = await getAuthToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      } catch (err) {
        return { ok: false, error: `Could not acquire auth token: ${err.message}`, status: 401 };
      }
    }

    const opKey =
      payload?.action === "bulk_sync"
        ? `bulk:${Date.now()}`
        : `${payload?.action || "upsert"}:${payload?.productId || payload?.record?.productId || "unknown"}`;

    let lastError = null;
    let lastStatus = 0;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(IMAGE_REGISTRY_ENDPOINT, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        lastStatus = res.status;

        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok !== false) {
          if (trackFailure) failedRegistryOps.delete(opKey);
          return { ok: true, status: res.status, data };
        }

        lastError = data?.details || data?.error || `HTTP ${res.status}`;
        // Do not retry auth or validation errors
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          break;
        }
      } catch (err) {
        lastError = err?.message || "Network error contacting image registry.";
      }

      if (attempt < retries) {
        const delayMs = 400 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    if (trackFailure && payload?.action !== "bulk_sync") {
      failedRegistryOps.set(opKey, payload);
    }

    return { ok: false, status: lastStatus, error: lastError || "Image registry sync failed." };
  }

  async function retryFailedRegistryOps() {
    if (failedRegistryOps.size === 0) {
      return { retried: 0, succeeded: 0, failed: 0 };
    }
    const entries = Array.from(failedRegistryOps.entries());
    let succeeded = 0;
    let failed = 0;

    for (const [key, payload] of entries) {
      const res = await callImageRegistry(payload, { retries: 1, trackFailure: false });
      if (res.ok) {
        failedRegistryOps.delete(key);
        succeeded += 1;
      } else {
        failed += 1;
      }
    }
    return { retried: entries.length, succeeded, failed };
  }

  async function callDriveApi(payload, { retries = 2 } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (typeof getAuthToken === "function") {
      try {
        const token = await getAuthToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      } catch (err) {
        return { ok: false, status: 401, error: `Could not acquire auth token: ${err.message}` };
      }
    }

    let lastError = null;
    let lastStatus = 0;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(IMAGE_DRIVE_ENDPOINT, {
          method: payload?.action === "delete" ? "DELETE" : "POST",
          headers,
          body: JSON.stringify(payload),
        });
        lastStatus = res.status;
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok !== false) {
          return { ok: true, status: res.status, data };
        }
        lastError = data?.error || `Google Drive request failed (HTTP ${res.status})`;
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          break;
        }
      } catch (err) {
        lastError = err?.message || "Network error contacting Google Drive endpoint.";
      }

      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 450 * 2 ** attempt));
      }
    }

    return { ok: false, status: lastStatus, error: lastError || "Google Drive operation failed." };
  }

  async function deleteOldStorageImage(productId, oldPath, newPath) {
    if (!oldPath || oldPath === newPath) return;
    if (!isDriveStoragePath(oldPath)) {
      // Legacy non-Drive path (e.g. old Firebase Storage path); skip safely
      return;
    }
    const res = await callDriveApi({ action: "delete", storagePath: oldPath }, { retries: 1 });
    if (!res.ok) {
      console.warn(`Could not delete old Google Drive image for ${productId}:`, res.error);
    }
  }

  async function uploadFileForProduct(productId, file) {
    if (!productId || !String(productId).trim()) {
      throw new Error("Cannot upload image: missing product ID.");
    }

    const validation = validateImageFile(file);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const compressed = await compressImageToWebp(file);
    if (!compressed?.blob || compressed.blob.size <= 0) {
      throw new Error("Image compression produced an empty file. Please try another image.");
    }
    if (compressed.blob.size > 5 * 1024 * 1024) {
      const mb = (compressed.blob.size / (1024 * 1024)).toFixed(2);
      throw new Error(`Processed image is too large (${mb} MB). Maximum allowed size is 5 MB.`);
    }
    if (!/^image\/(jpeg|png|webp|gif)$/.test(compressed.contentType)) {
      throw new Error(`Unsupported processed image MIME type "${compressed.contentType}". Allowed: JPG, PNG, WebP, GIF.`);
    }

    const dataBase64 = await blobToBase64(compressed.blob);
    const fileName = `${productId}-main-${Date.now()}.${compressed.ext}`;
    // Stable idempotency key prevents duplicate Drive uploads during retries
    const idempotencyKey = `${productId}:${file.name}:${file.size}:${file.lastModified || 0}`;

    const authStatus = typeof getAuthStatus === "function" ? getAuthStatus() : {};
    const res = await callDriveApi({
      action: "upload",
      productId,
      fileName,
      mimeType: compressed.contentType,
      dataBase64,
      idempotencyKey,
    });

    if (!res.ok || !res.data?.imageUrl || !res.data?.storagePath) {
      console.error("[imageManager] Google Drive upload failed:", {
        productId,
        status: res.status,
        error: res.error,
        compressedSizeBytes: compressed.blob.size,
        compressedContentType: compressed.contentType,
        isAuthenticated: Boolean(authStatus?.signedIn),
      });
      throw new Error(res.error || "Google Drive upload failed.");
    }

    return {
      downloadUrl: res.data.imageUrl,
      storagePath: res.data.storagePath,
      sourceUrl: res.data.sourceUrl || "",
      fileId: res.data.fileId || "",
    };
  }

  /**
   * Non-blocking hook called right after creating a new product.
   * Never throws or blocks product creation.
   */
  async function handleNewProductCreated(productId, productData, manualFile = null) {
    if (!productId) return;

    // If admin selected a manual file during creation, upload it immediately
    if (manualFile) {
      try {
        setImageToolbarStatus(`Uploading image for "${productData.name}"...`, "info");
        const { downloadUrl, storagePath } = await uploadFileForProduct(productId, manualFile);
        await updateDoc(
          doc(db, "inventory", productId),
          buildImageMetadataPatch({
            imageUrl: downloadUrl,
            storagePath,
            source: IMAGE_SOURCE.MANUAL_UPLOAD,
            matchStatus: MATCH_STATUS.MANUALLY_SELECTED,
            matchConfidence: 1,
            isManual: true,
            isGeneric: false,
          })
        );
        const registryRes = await callImageRegistry({
          action: "upsert",
          replacePrimary: true,
          record: buildRegistryRecordFromProduct(
            { id: productId, ...productData },
            {
              imageUrl: downloadUrl,
              storagePath,
              source: IMAGE_SOURCE.MANUAL_UPLOAD,
              status: "active",
            }
          ),
        });
        if (registryRes.ok) {
          setImageToolbarStatus(`Uploaded & synced image for "${productData.name}".`, "success");
        } else {
          setImageToolbarStatus(
            `Image uploaded for "${productData.name}", but Sheets sync failed (${registryRes.error}). Use Sync Existing Images to retry.`,
            "warning"
          );
        }
      } catch (err) {
        console.warn("Manual upload on product creation failed:", err);
        setImageToolbarStatus(`Product saved, but image upload failed: ${err.message}. You can retry in Manage Image.`, "error");
      }
      return;
    }

    // In manual mode, do not auto-fetch
    if (config.mode === "manual") return;

    try {
      setImageToolbarStatus(`Searching image for "${productData.name}"...`, "info");
      const result = await findProductImageCandidates({ id: productId, ...productData }, config);

      if (result.autoSelected && isSafeHttpsUrl(result.autoSelected.imageUrl)) {
        const chosen = result.autoSelected;
        await updateDoc(
          doc(db, "inventory", productId),
          buildImageMetadataPatch({
            imageUrl: chosen.imageUrl,
            storagePath: "",
            source: chosen.source,
            sourceUrl: chosen.sourceUrl,
            attribution: chosen.attribution,
            license: chosen.license,
            matchStatus: MATCH_STATUS.AUTO_APPROVED,
            matchConfidence: chosen.confidence,
            isManual: false,
            isGeneric: chosen.kind === "generic",
          })
        );
        const registryRes = await callImageRegistry({
          action: "upsert",
          replacePrimary: true,
          record: buildRegistryRecordFromProduct(
            { id: productId, ...productData },
            {
              imageUrl: chosen.imageUrl,
              storagePath: "",
              source: chosen.source,
              sourceUrl: chosen.sourceUrl,
              attribution: chosen.attribution,
              license: chosen.license,
              status: "active",
            }
          ),
        });
        if (registryRes.ok) {
          setImageToolbarStatus(`Auto-matched & synced packaging image for "${productData.name}" (${Math.round(chosen.confidence * 100)}%).`, "success");
        } else {
          setImageToolbarStatus(
            `Auto-matched packaging image for "${productData.name}" (${Math.round(chosen.confidence * 100)}%), but Sheets sync failed (${registryRes.error}).`,
            "warning"
          );
        }
      } else {
        await updateDoc(doc(db, "inventory", productId), {
          image_match_status: result.status,
          image_last_fetched_at: new Date(),
        });
        if (result.status === MATCH_STATUS.NEEDS_REVIEW) {
          setImageToolbarStatus(`"${productData.name}" saved — ${result.candidates.length} image candidate(s) need manual review.`, "warning");
        } else {
          setImageToolbarStatus(`"${productData.name}" saved without an image. Open Manage Image to search or upload.`, "info");
        }
      }
    } catch (err) {
      console.warn("Auto image fetch failed:", err);
      try {
        await updateDoc(doc(db, "inventory", productId), {
          image_match_status: MATCH_STATUS.FAILED,
          image_last_fetched_at: new Date(),
        });
      } catch {
        // Never block product creation
      }
      setImageToolbarStatus(`Product saved; image lookup failed. Retry via Manage Image.`, "error");
    }
  }

  /* ===================== MANAGE IMAGE MODAL ===================== */

  function clearPendingUploadPreview() {
    if (pendingUploadPreviewUrl) {
      URL.revokeObjectURL(pendingUploadPreviewUrl);
      pendingUploadPreviewUrl = "";
    }
    pendingUploadFile = null;
    const fileInput = document.getElementById("imgModalFileInput");
    if (fileInput) fileInput.value = "";
    const uploadPreview = document.getElementById("imgModalUploadPreview");
    if (uploadPreview) uploadPreview.style.display = "none";
  }

  function getActiveProduct() {
    return (getInventory() || []).find(p => p.id === activeProductId) || null;
  }

  function renderModalCurrentImage(product) {
    const preview = document.getElementById("imgModalCurrentPreview");
    const meta = document.getElementById("imgModalCurrentMeta");
    const removeBtn = document.getElementById("imgModalRemoveBtn");
    if (!preview || !meta) return;

    const url = getEffectiveImageUrl(product);
    if (!url) {
      preview.innerHTML = `<div class="img-modal-empty">No image assigned yet</div>`;
      meta.innerHTML = `<span class="inv-img-badge is-missing">Missing</span>`;
      if (removeBtn) removeBtn.disabled = true;
      return;
    }

    const isGeneric = Boolean(product.image_is_generic || product.image_source === IMAGE_SOURCE.GENERIC_SEARCH);
    const fit = isGeneric ? "cover" : "contain";
    const sourceLabel = SOURCE_LABELS[product.image_source] || (product.image_is_manual ? "Uploaded" : "Existing");
    const statusLabel = STATUS_LABELS[product.image_match_status] || "";
    const conf = Number(product.image_match_confidence);
    const confText = Number.isFinite(conf) && conf > 0 ? ` • ${Math.round(conf * 100)}% match` : "";

    preview.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(product.name)}" style="object-fit:${fit};" onerror="this.outerHTML='<div class=&quot;img-modal-empty&quot;>Broken image URL — please replace</div>';">`;
    meta.innerHTML = `
      <div><strong>Type:</strong> ${escapeHtml(sourceLabel)}${statusLabel ? ` (${escapeHtml(statusLabel)}${escapeHtml(confText)})` : ""}</div>
      ${product.image_attribution ? `<div class="img-modal-attrib">${escapeHtml(product.image_attribution)}${product.image_license ? ` • ${escapeHtml(product.image_license)}` : ""}</div>` : ""}
      ${product.image_source_url && isSafeHttpsUrl(product.image_source_url) ? `<div><a href="${escapeHtml(product.image_source_url)}" target="_blank" rel="noopener noreferrer">View source ↗</a></div>` : ""}
    `;
    if (removeBtn) removeBtn.disabled = false;
  }

  function setModalMessage(text, type = "info") {
    const el = document.getElementById("imgModalMessage");
    if (!el) return;
    el.textContent = text || "";
    el.dataset.type = type;
    el.style.display = text ? "block" : "none";
  }

  async function runModalSearch(overrideQuery = "") {
    const product = getActiveProduct();
    if (!product) return;

    const resultsEl = document.getElementById("imgModalCandidates");
    const queryInput = document.getElementById("imgModalQuery");

    const searchProduct = {
      ...product,
      name: (overrideQuery || queryInput?.value || product.name || "").trim(),
    };

    if (resultsEl) {
      resultsEl.innerHTML = `<div class="img-modal-empty">Searching product database &amp; image providers...</div>`;
    }
    setModalMessage("Searching...", "info");

    try {
      const result = await findProductImageCandidates(searchProduct, {
        ...config,
        includeGeneric: true,
      });

      if (result.errors.length > 0 && result.candidates.length === 0) {
        setModalMessage(`Search error: ${result.errors.map(e => e.message).join(" | ")}`, "error");
      } else if (result.errors.length > 0) {
        setModalMessage(`Some providers had issues (${result.errors.map(e => e.provider).join(", ")}). Showing available matches.`, "warning");
      } else {
        setModalMessage(
          result.candidates.length > 0
            ? `Found ${result.candidates.length} candidate(s). Packaging images are shown with fit:contain; generic photos are clearly labeled.`
            : "No matching images found. Try adjusting the search term or upload a custom image.",
          result.candidates.length > 0 ? "success" : "info"
        );
      }

      if (!resultsEl) return;
      if (result.candidates.length === 0) {
        resultsEl.innerHTML = `<div class="img-modal-empty">No matching images found.</div>`;
        return;
      }

      resultsEl.innerHTML = result.candidates
        .map((c, idx) => {
          const isGeneric = c.kind === "generic";
          const fit = isGeneric ? "cover" : "contain";
          const typeBadge = isGeneric
            ? `<span class="inv-img-badge is-review">Generic Photo</span>`
            : `<span class="inv-img-badge is-auto">Packaging</span>`;
          const reasonsText = (c.reasons || []).slice(0, 2).join(" • ");
          return `
            <div class="img-candidate-card">
              <div class="img-candidate-thumb">
                <img src="${escapeHtml(c.thumbnailUrl || c.imageUrl)}" alt="${escapeHtml(c.productName || "Candidate")}" loading="lazy" style="object-fit:${fit};" onerror="this.style.opacity='0.2';">
              </div>
              <div class="img-candidate-info">
                <div class="img-candidate-badges">
                  ${typeBadge}
                  <span class="inv-img-badge is-missing">${Math.round(c.confidence * 100)}%</span>
                </div>
                <div class="img-candidate-title" title="${escapeHtml(c.productName || "")}">${escapeHtml(c.productName || "Untitled")}</div>
                <div class="img-candidate-meta">
                  ${c.brand ? `<strong>${escapeHtml(c.brand)}</strong>` : escapeHtml(c.sourceLabel || "")}
                  ${c.quantity ? ` • ${escapeHtml(c.quantity)}` : ""}
                </div>
                ${reasonsText ? `<div class="img-candidate-reasons">${escapeHtml(reasonsText)}</div>` : ""}
                <div class="img-candidate-attrib">${escapeHtml(c.attribution || "")}</div>
                <button type="button" class="img-candidate-select-btn" data-candidate-idx="${idx}">Select Image</button>
              </div>
            </div>
          `;
        })
        .join("");

      resultsEl.querySelectorAll(".img-candidate-select-btn").forEach(btn => {
        btn.addEventListener("click", async () => {
          const idx = Number(btn.dataset.candidateIdx);
          const chosen = result.candidates[idx];
          if (!chosen) return;
          btn.disabled = true;
          btn.textContent = "Saving...";
          try {
            const oldPath = product.image_storage_path || "";
            await updateDoc(
              doc(db, "inventory", product.id),
              buildImageMetadataPatch({
                imageUrl: chosen.imageUrl,
                storagePath: "",
                source: chosen.source,
                sourceUrl: chosen.sourceUrl,
                attribution: chosen.attribution,
                license: chosen.license,
                matchStatus: MATCH_STATUS.MANUALLY_SELECTED,
                matchConfidence: chosen.confidence,
                isManual: true,
                isGeneric: chosen.kind === "generic",
              })
            );
            const registryRes = await callImageRegistry({
              action: "upsert",
              replacePrimary: true,
              record: buildRegistryRecordFromProduct(product, {
                imageUrl: chosen.imageUrl,
                storagePath: "",
                source: chosen.source,
                sourceUrl: chosen.sourceUrl,
                attribution: chosen.attribution,
                license: chosen.license,
                status: "active",
              }),
            });
            if (registryRes.ok) {
              await deleteOldStorageImage(product.id, oldPath, "");
              setModalMessage("Image saved and synced to registry!", "success");
            } else {
              setModalMessage(
                `Image saved to Firestore, but Sheets sync failed (${registryRes.error}). Old file kept safely.`,
                "warning"
              );
            }
            const updated = {
              ...product,
              ...buildImageMetadataPatch({
                imageUrl: chosen.imageUrl,
                source: chosen.source,
                sourceUrl: chosen.sourceUrl,
                attribution: chosen.attribution,
                license: chosen.license,
                matchStatus: MATCH_STATUS.MANUALLY_SELECTED,
                matchConfidence: chosen.confidence,
                isManual: true,
                isGeneric: chosen.kind === "generic",
              }),
            };
            renderModalCurrentImage(updated);
          } catch (err) {
            setModalMessage(`Failed to save selected image: ${err.message}`, "error");
          } finally {
            btn.disabled = false;
            btn.textContent = "Select Image";
          }
        });
      });
    } catch (err) {
      setModalMessage(`Search failed: ${err.message}`, "error");
      if (resultsEl) {
        resultsEl.innerHTML = `<div class="img-modal-empty">Search failed. Click Search to retry.</div>`;
      }
    }
  }

  function openManageModal(productId) {
    const product = (getInventory() || []).find(p => p.id === productId);
    if (!product) return;
    activeProductId = productId;
    clearPendingUploadPreview();

    const modal = document.getElementById("productImageModal");
    if (!modal) return;

    const titleEl = document.getElementById("imgModalTitle");
    const queryEl = document.getElementById("imgModalQuery");
    const resultsEl = document.getElementById("imgModalCandidates");

    if (titleEl) titleEl.textContent = `Manage Image — ${product.name}`;
    if (queryEl) queryEl.value = product.name || "";
    if (resultsEl) resultsEl.innerHTML = `<div class="img-modal-empty">Click "Search Images" to find matching packaging or generic photos.</div>`;

    setModalMessage("", "info");
    renderModalCurrentImage(product);
    modal.classList.add("is-open");
  }

  function closeManageModal() {
    clearPendingUploadPreview();
    activeProductId = null;
    document.getElementById("productImageModal")?.classList.remove("is-open");
  }

  function handleModalFileChange(event) {
    const file = event.target.files?.[0];
    clearPendingUploadPreview();
    if (!file) return;

    const validation = validateImageFile(file);
    if (!validation.valid) {
      setModalMessage(validation.error, "error");
      return;
    }

    pendingUploadFile = file;
    pendingUploadPreviewUrl = URL.createObjectURL(file);
    const previewWrap = document.getElementById("imgModalUploadPreview");
    const previewImg = document.getElementById("imgModalUploadPreviewImg");
    if (previewImg) previewImg.src = pendingUploadPreviewUrl;
    if (previewWrap) previewWrap.style.display = "flex";
    setModalMessage(`Ready to upload "${file.name}" (will be resized & compressed to WebP).`, "info");
  }

  async function saveModalUpload() {
    const product = getActiveProduct();
    if (!product || !pendingUploadFile) {
      setModalMessage("Select an image file first.", "warning");
      return;
    }

    const uploadBtn = document.getElementById("imgModalSaveUploadBtn");
    if (uploadBtn) {
      uploadBtn.disabled = true;
      uploadBtn.textContent = "Uploading...";
    }

    try {
      const oldPath = product.image_storage_path || "";
      const { downloadUrl, storagePath } = await uploadFileForProduct(product.id, pendingUploadFile);
      const patch = buildImageMetadataPatch({
        imageUrl: downloadUrl,
        storagePath,
        source: IMAGE_SOURCE.MANUAL_UPLOAD,
        matchStatus: MATCH_STATUS.MANUALLY_SELECTED,
        matchConfidence: 1,
        isManual: true,
        isGeneric: false,
      });
      await updateDoc(doc(db, "inventory", product.id), patch);

      const registryRes = await callImageRegistry({
        action: "upsert",
        replacePrimary: true,
        record: buildRegistryRecordFromProduct(product, {
          imageUrl: downloadUrl,
          storagePath,
          source: IMAGE_SOURCE.MANUAL_UPLOAD,
          status: "active",
        }),
      });

      // Only delete old Storage image after both Firestore and registry update succeed
      if (registryRes.ok) {
        await deleteOldStorageImage(product.id, oldPath, storagePath);
        setModalMessage("Custom image uploaded, saved & synced to registry!", "success");
      } else {
        setModalMessage(
          `Image uploaded and saved to Firestore, but Sheets sync failed (${registryRes.error}). Previous file retained safely.`,
          "warning"
        );
      }

      clearPendingUploadPreview();
      renderModalCurrentImage({ ...product, ...patch });
    } catch (err) {
      setModalMessage(`Upload failed: ${err.message}`, "error");
    } finally {
      if (uploadBtn) {
        uploadBtn.disabled = false;
        uploadBtn.textContent = "Upload & Save";
      }
    }
  }

  async function removeCurrentImage() {
    const product = getActiveProduct();
    if (!product) return;
    if (!confirm(`Remove the image for "${product.name}"?`)) return;

    try {
      const oldPath = product.image_storage_path || "";
      const oldUrl = getEffectiveImageUrl(product);
      const registryRes = await callImageRegistry({
        action: "deactivate",
        productId: product.id,
        storagePath: oldPath,
        imageUrl: oldUrl,
      });
      const patch = buildImageMetadataPatch({
        imageUrl: "",
        storagePath: "",
        source: "",
        sourceUrl: "",
        attribution: "",
        license: "",
        matchStatus: MATCH_STATUS.MISSING,
        matchConfidence: 0,
        isManual: false,
        isGeneric: false,
      });
      await updateDoc(doc(db, "inventory", product.id), patch);
      await deleteOldStorageImage(product.id, oldPath, "");

      renderModalCurrentImage({ ...product, ...patch });
      if (registryRes.ok) {
        setModalMessage("Image removed and deactivated in registry.", "success");
      } else {
        setModalMessage(
          `Image removed from Firestore & Storage, but Sheets update failed (${registryRes.error}).`,
          "warning"
        );
      }
    } catch (err) {
      setModalMessage(`Failed to remove image: ${err.message}`, "error");
    }
  }

  /* ===================== BULK FETCH MODAL ===================== */

  function getEligibleBulkProducts() {
    const all = getInventory() || [];
    if (bulkIncludeExisting) return all;
    return all.filter(p => !getEffectiveImageUrl(p));
  }

  function renderBulkList() {
    const listEl = document.getElementById("bulkFetchList");
    const summaryEl = document.getElementById("bulkFetchSummary");
    const approveBtn = document.getElementById("bulkApproveBtn");
    const retryBtn = document.getElementById("bulkRetryFailedBtn");
    if (!listEl) return;

    const items = getEligibleBulkProducts();
    if (items.length === 0) {
      listEl.innerHTML = `<div class="img-modal-empty">All inventory products already have images! Toggle "Include products with existing images" to replace them.</div>`;
    } else {
      listEl.innerHTML = items
        .map(p => {
          const checked = bulkSelectedIds.has(p.id) ? "checked" : "";
          const result = bulkResults.get(p.id);
          const candidate = result?.candidate;
          const statusHtml = result
            ? result.status === MATCH_STATUS.AUTO_APPROVED
              ? `<span class="inv-img-badge is-auto">Ready (${Math.round(candidate.confidence * 100)}%)</span>`
              : result.status === MATCH_STATUS.NEEDS_REVIEW
                ? `<span class="inv-img-badge is-review">Review (${candidate ? Math.round(candidate.confidence * 100) + "%" : "?"})</span>`
                : result.status === MATCH_STATUS.FAILED
                  ? `<span class="inv-img-badge is-failed">Failed</span>`
                  : `<span class="inv-img-badge is-missing">No Match</span>`
            : getEffectiveImageUrl(p)
              ? `<span class="inv-img-badge is-manual">Has Image</span>`
              : `<span class="inv-img-badge is-missing">Missing</span>`;

          const previewThumb = candidate?.thumbnailUrl || candidate?.imageUrl
            ? `<img src="${escapeHtml(candidate.thumbnailUrl || candidate.imageUrl)}" alt="" class="inv-img-thumb" style="object-fit:${candidate.kind === "generic" ? "cover" : "contain"};">`
            : "";

          return `
            <label class="bulk-item-row">
              <input type="checkbox" class="bulk-item-check" data-id="${escapeHtml(p.id)}" ${checked}>
              <div class="bulk-item-main">
                <strong>${escapeHtml(p.name)}</strong>
                <small>${escapeHtml(p.category || "General")}${p.weight ? ` • ${escapeHtml(p.weight)}` : ""}${result?.error ? ` • ${escapeHtml(result.error)}` : ""}</small>
              </div>
              ${previewThumb}
              ${statusHtml}
            </label>
          `;
        })
        .join("");

      listEl.querySelectorAll(".bulk-item-check").forEach(cb => {
        cb.addEventListener("change", () => {
          const id = cb.dataset.id;
          if (cb.checked) bulkSelectedIds.add(id);
          else bulkSelectedIds.delete(id);
        });
      });
    }

    let autoCount = 0;
    let reviewCount = 0;
    let failedCount = 0;
    bulkResults.forEach(r => {
      if (r.status === MATCH_STATUS.AUTO_APPROVED) autoCount += 1;
      else if (r.status === MATCH_STATUS.NEEDS_REVIEW) reviewCount += 1;
      else if (r.status === MATCH_STATUS.FAILED) failedCount += 1;
    });

    if (summaryEl) {
      summaryEl.textContent = `${items.length} listed • ${autoCount} auto-matched • ${reviewCount} need review • ${failedCount} failed`;
    }
    if (approveBtn) approveBtn.disabled = autoCount + reviewCount === 0 || bulkRunning;
    if (retryBtn) retryBtn.disabled = failedCount === 0 || bulkRunning;
  }

  function openBulkModal() {
    bulkResults.clear();
    bulkSelectedIds = new Set(getEligibleBulkProducts().map(p => p.id));
    bulkCancelled = false;
    const modal = document.getElementById("bulkImageModal");
    if (!modal) return;
    const bar = document.getElementById("bulkFetchProgressBar");
    if (bar) bar.style.width = "0%";
    const statusText = document.getElementById("bulkFetchProgressText");
    if (statusText) statusText.textContent = "Select products and click Start Bulk Fetch.";
    renderBulkList();
    modal.classList.add("is-open");
  }

  function closeBulkModal() {
    bulkCancelled = true;
    document.getElementById("bulkImageModal")?.classList.remove("is-open");
  }

  async function runBulkFetch(targetIds = null) {
    if (bulkRunning) return;
    const allById = new Map((getInventory() || []).map(p => [p.id, p]));
    const ids = (targetIds || Array.from(bulkSelectedIds)).filter(id => allById.has(id));
    if (ids.length === 0) {
      alert("Select at least one product to fetch images for.");
      return;
    }

    bulkRunning = true;
    bulkCancelled = false;

    const startBtn = document.getElementById("bulkStartBtn");
    const cancelBtn = document.getElementById("bulkCancelBtn");
    const bar = document.getElementById("bulkFetchProgressBar");
    const text = document.getElementById("bulkFetchProgressText");
    if (startBtn) startBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = false;

    for (let i = 0; i < ids.length; i += 1) {
      if (bulkCancelled) {
        if (text) text.textContent = `Cancelled after ${i} of ${ids.length} products.`;
        break;
      }

      const id = ids[i];
      const product = allById.get(id);
      if (text) text.textContent = `Fetching ${i + 1}/${ids.length}: ${product.name}...`;

      try {
        const res = await findProductImageCandidates(product, config);
        bulkResults.set(id, {
          status: res.status,
          candidate: res.autoSelected || res.bestMatch || null,
          error: res.errors.length && !res.bestMatch ? res.errors[0].message : "",
        });
      } catch (err) {
        bulkResults.set(id, {
          status: MATCH_STATUS.FAILED,
          candidate: null,
          error: err.message,
        });
      }

      if (bar) bar.style.width = `${Math.round(((i + 1) / ids.length) * 100)}%`;
      renderBulkList();

      // Controlled batch delay to respect provider rate limits
      if (i < ids.length - 1 && !bulkCancelled) {
        await new Promise(resolve => setTimeout(resolve, config.batchDelayMs));
      }
    }

    bulkRunning = false;
    if (startBtn) startBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = true;
    if (!bulkCancelled && text) {
      text.textContent = `Finished scanning ${ids.length} product(s). Review and click Approve & Apply.`;
    }
    renderBulkList();
  }

  async function approveBulkResults() {
    const entries = Array.from(bulkResults.entries()).filter(
      ([id, r]) => bulkSelectedIds.has(id) && r.candidate && isSafeHttpsUrl(r.candidate.imageUrl)
    );
    if (entries.length === 0) {
      alert("No fetched matches selected to apply.");
      return;
    }

    let applied = 0;
    const recordsToSync = [];
    for (const [id, result] of entries) {
      const product = (getInventory() || []).find(p => p.id === id);
      if (!product) continue;
      // Never silently overwrite manually selected images
      if (product.image_is_manual && !bulkIncludeExisting) continue;
      const c = result.candidate;
      try {
        await updateDoc(
          doc(db, "inventory", id),
          buildImageMetadataPatch({
            imageUrl: c.imageUrl,
            storagePath: "",
            source: c.source,
            sourceUrl: c.sourceUrl,
            attribution: c.attribution,
            license: c.license,
            matchStatus: result.status,
            matchConfidence: c.confidence,
            isManual: false,
            isGeneric: c.kind === "generic",
          })
        );
        recordsToSync.push(
          buildRegistryRecordFromProduct(product, {
            imageUrl: c.imageUrl,
            storagePath: "",
            source: c.source,
            sourceUrl: c.sourceUrl,
            attribution: c.attribution,
            license: c.license,
            status: "active",
            replacePrimary: true,
          })
        );
        applied += 1;
      } catch (err) {
        console.warn(`Failed applying image to ${id}:`, err);
      }
    }

    if (recordsToSync.length > 0) {
      const syncRes = await callImageRegistry({ action: "bulk_sync", records: recordsToSync });
      if (syncRes.ok) {
        setImageToolbarStatus(`Applied & synced images to ${applied} product(s).`, "success");
      } else {
        setImageToolbarStatus(
          `Applied images to ${applied} product(s), but Sheets bulk sync failed (${syncRes.error}).`,
          "warning"
        );
      }
    } else {
      setImageToolbarStatus(`Applied images to ${applied} product(s).`, "success");
    }
    closeBulkModal();
  }

  /* ===================== PRODUCT DELETION HOOKS ===================== */

  async function handleProductDeleted(product) {
    if (!product?.id) return;
    const oldPath = product.image_storage_path || "";
    const oldUrl = getEffectiveImageUrl(product);
    try {
      if (oldUrl || oldPath) {
        await callImageRegistry({
          action: "deactivate",
          productId: product.id,
          storagePath: oldPath,
          imageUrl: oldUrl,
        });
      }
      if (oldPath) {
        await deleteOldStorageImage(product.id, oldPath, "");
      }
    } catch (err) {
      console.warn("Cleanup after product deletion failed:", err);
    }
  }

  async function handleProductsDeleted(products = []) {
    if (!Array.isArray(products) || products.length === 0) return;
    await Promise.allSettled(products.map(p => handleProductDeleted(p)));
  }

  /* ===================== EXISTING IMAGE MIGRATION ===================== */

  function collectMigrationRecords() {
    const inventory = getInventory() || [];
    const records = [];
    for (const product of inventory) {
      const urls = extractProductImageUrls(product);
      if (urls.length === 0) continue;

      urls.forEach((url, idx) => {
        const isPrimary = idx === 0;
        records.push(
          buildRegistryRecordFromProduct(product, {
            imageUrl: url,
            storagePath: isPrimary ? product.image_storage_path || "" : "",
            source: product.image_source || IMAGE_SOURCE.LEGACY,
            sourceUrl: isPrimary ? product.image_source_url || "" : "",
            attribution: isPrimary ? product.image_attribution || "" : "",
            license: isPrimary ? product.image_license || "" : "",
            status: "active",
            replacePrimary: false,
          })
        );
      });
    }
    return records;
  }

  function updateMigrationUi({ progress = 0, statusText = "", stats = null, errors = [] }) {
    const bar = document.getElementById("migrationProgressBar");
    const text = document.getElementById("migrationProgressText");
    const summary = document.getElementById("migrationSummary");
    const errorsEl = document.getElementById("migrationErrorsList");
    const retryBtn = document.getElementById("migrationRetryBtn");

    if (bar) bar.style.width = `${Math.max(0, Math.min(100, progress))}%`;
    if (text && statusText) text.textContent = statusText;
    if (summary && stats) {
      summary.textContent = `Total: ${stats.total} • Created: ${stats.created} • Updated: ${stats.updated} • Skipped: ${stats.skipped} • Failed: ${stats.failed}`;
    }
    if (errorsEl) {
      if (errors.length === 0) {
        errorsEl.innerHTML = `<div class="img-modal-empty" style="padding:10px;">No errors.</div>`;
      } else {
        errorsEl.innerHTML = errors
          .map(
            (e) =>
              `<div class="bulk-item-row" style="cursor:default;"><div class="bulk-item-main"><strong>${escapeHtml(e.productId || "Unknown")}</strong><small style="color:#b91c1c;">${escapeHtml(e.error || "Sync failed")}</small></div></div>`
          )
          .join("");
      }
    }
    if (retryBtn) {
      retryBtn.disabled = migrationRunning || migrationFailedRecords.length === 0;
    }
  }

  function openMigrationModal() {
    const modal = document.getElementById("imageMigrationModal");
    if (!modal) return;
    const records = collectMigrationRecords();
    migrationFailedRecords = [];
    updateMigrationUi({
      progress: 0,
      statusText: `Found ${records.length} image record(s) across inventory. External URLs will be imported into Google Drive and synced to Google Sheets.`,
      stats: { total: records.length, created: 0, updated: 0, skipped: 0, failed: 0 },
      errors: [],
    });
    modal.classList.add("is-open");
  }

  function closeMigrationModal() {
    document.getElementById("imageMigrationModal")?.classList.remove("is-open");
  }

  async function runMigrationSync(overrideRecords = null) {
    if (migrationRunning) return;
    const records = overrideRecords || collectMigrationRecords();
    if (records.length === 0) {
      updateMigrationUi({
        progress: 100,
        statusText: "No product images found to synchronize.",
        stats: { total: 0, created: 0, updated: 0, skipped: 0, failed: 0 },
        errors: [],
      });
      return;
    }

    migrationRunning = true;
    const startBtn = document.getElementById("migrationStartBtn");
    const retryBtn = document.getElementById("migrationRetryBtn");
    if (startBtn) startBtn.disabled = true;
    if (retryBtn) retryBtn.disabled = true;

    const stats = { total: records.length, created: 0, updated: 0, skipped: 0, failed: 0 };
    const errors = [];
    const nextFailed = [];
    const readyForSheets = [];

    // Step 1: Import accessible non-Drive external images into Google Drive
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      updateMigrationUi({
        progress: Math.round(((i + 1) / (records.length * 2)) * 100),
        statusText: `Checking/importing image ${i + 1}/${records.length} (${rec.productName || rec.productId})...`,
        stats,
        errors,
      });

      if (isDriveStoragePath(rec.storagePath) || isDriveUrl(rec.imageUrl)) {
        readyForSheets.push(rec);
        continue;
      }

      const importRes = await callDriveApi(
        {
          action: "import_url",
          productId: rec.productId,
          sourceUrl: rec.imageUrl,
          fileName: `${rec.productId}-migrated-${Date.now()}.jpg`,
        },
        { retries: 1 }
      );

      if (!importRes.ok || !importRes.data?.imageUrl || !importRes.data?.storagePath) {
        stats.failed += 1;
        errors.push({
          productId: rec.productId,
          error: `Drive import failed: ${importRes.error || "unreachable source URL"}`,
        });
        nextFailed.push(rec);
        continue;
      }

      const migratedRec = {
        ...rec,
        imageUrl: importRes.data.imageUrl,
        storagePath: importRes.data.storagePath,
        sourceUrl: rec.sourceUrl || rec.imageUrl,
        replacePrimary: false,
      };
      readyForSheets.push(migratedRec);

      // Update Firestore product reference with the new Drive image URL & storagePath
      try {
        await updateDoc(
          doc(db, "inventory", rec.productId),
          buildImageMetadataPatch({
            imageUrl: migratedRec.imageUrl,
            storagePath: migratedRec.storagePath,
            source: migratedRec.source || IMAGE_SOURCE.LEGACY,
            sourceUrl: migratedRec.sourceUrl,
            attribution: migratedRec.attribution,
            license: migratedRec.license,
            matchStatus: MATCH_STATUS.MANUALLY_SELECTED,
            matchConfidence: 1,
            isManual: true,
            isGeneric: false,
          })
        );
      } catch (err) {
        console.warn(`Could not update Firestore after Drive import for ${rec.productId}:`, err);
      }
    }

    // Step 2: Sync all ready records to Google Sheets in batches
    for (let i = 0; i < readyForSheets.length; i += MIGRATION_BATCH_SIZE) {
      const chunk = readyForSheets.slice(i, i + MIGRATION_BATCH_SIZE);
      const batchEnd = Math.min(i + chunk.length, readyForSheets.length);
      updateMigrationUi({
        progress: 50 + Math.round((batchEnd / Math.max(1, readyForSheets.length)) * 50),
        statusText: `Syncing to Google Sheets (${i + 1}–${batchEnd} of ${readyForSheets.length})...`,
        stats,
        errors,
      });

      const res = await callImageRegistry(
        { action: "bulk_sync", records: chunk },
        { retries: 2, trackFailure: false }
      );

      if (res.ok && res.data?.stats) {
        stats.created += Number(res.data.stats.created || 0);
        stats.updated += Number(res.data.stats.updated || 0);
        stats.skipped += Number(res.data.stats.skipped || 0);
        stats.failed += Number(res.data.stats.failed || 0);

        if (Array.isArray(res.data.errors)) {
          for (const err of res.data.errors) {
            errors.push(err);
            const failedRec = chunk[err.index];
            if (failedRec) nextFailed.push(failedRec);
          }
        }
      } else {
        stats.failed += chunk.length;
        errors.push({
          productId: `Sheets Batch ${i + 1}-${batchEnd}`,
          error: res.error || "Batch sync failed.",
        });
        nextFailed.push(...chunk);
      }
    }

    migrationFailedRecords = nextFailed;
    migrationRunning = false;
    if (startBtn) startBtn.disabled = false;

    updateMigrationUi({
      progress: 100,
      statusText:
        stats.failed > 0
          ? `Sync finished with ${stats.failed} failed record(s). Click "Retry Failed" to try again.`
          : `Sync completed successfully! (${stats.created} created, ${stats.updated} updated, ${stats.skipped} skipped)`,
      stats,
      errors,
    });
    setImageToolbarStatus(
      `Drive + Sheets sync: ${stats.created} created, ${stats.updated} updated, ${stats.skipped} skipped, ${stats.failed} failed.`,
      stats.failed > 0 ? "warning" : "success"
    );
  }

  function wireDomEvents() {
    document.getElementById("imgSaveConfigBtn")?.addEventListener("click", saveConfig);
    document.getElementById("imgThresholdSetting")?.addEventListener("input", e => {
      const valEl = document.getElementById("imgThresholdValue");
      if (valEl) valEl.textContent = `${e.target.value}%`;
    });

    document.getElementById("openBulkFetchBtn")?.addEventListener("click", openBulkModal);
    document.getElementById("bulkModalCloseBtn")?.addEventListener("click", closeBulkModal);
    document.getElementById("bulkCancelBtn")?.addEventListener("click", () => {
      bulkCancelled = true;
    });
    document.getElementById("bulkStartBtn")?.addEventListener("click", () => runBulkFetch());
    document.getElementById("bulkRetryFailedBtn")?.addEventListener("click", () => {
      const failedIds = Array.from(bulkResults.entries())
        .filter(([, r]) => r.status === MATCH_STATUS.FAILED)
        .map(([id]) => id);
      runBulkFetch(failedIds);
    });
    document.getElementById("bulkApproveBtn")?.addEventListener("click", approveBulkResults);
    document.getElementById("bulkIncludeExisting")?.addEventListener("change", e => {
      bulkIncludeExisting = Boolean(e.target.checked);
      bulkSelectedIds = new Set(getEligibleBulkProducts().map(p => p.id));
      renderBulkList();
    });
    document.getElementById("bulkSelectAll")?.addEventListener("change", e => {
      if (e.target.checked) {
        bulkSelectedIds = new Set(getEligibleBulkProducts().map(p => p.id));
      } else {
        bulkSelectedIds.clear();
      }
      renderBulkList();
    });

    document.getElementById("imgModalCloseBtn")?.addEventListener("click", closeManageModal);
    document.getElementById("imgModalSearchBtn")?.addEventListener("click", () => runModalSearch());
    document.getElementById("imgModalRetryBtn")?.addEventListener("click", () => {
      const product = getActiveProduct();
      if (product) runModalSearch(product.name);
    });
    document.getElementById("imgModalFileInput")?.addEventListener("change", handleModalFileChange);
    document.getElementById("imgModalSaveUploadBtn")?.addEventListener("click", saveModalUpload);
    document.getElementById("imgModalRemoveBtn")?.addEventListener("click", removeCurrentImage);

    document.getElementById("openSyncSheetsBtn")?.addEventListener("click", openMigrationModal);
    document.getElementById("migrationCloseBtn")?.addEventListener("click", closeMigrationModal);
    document.getElementById("migrationStartBtn")?.addEventListener("click", () => runMigrationSync());
    document.getElementById("migrationRetryBtn")?.addEventListener("click", () => {
      if (migrationFailedRecords.length > 0) {
        runMigrationSync([...migrationFailedRecords]);
      }
    });
  }

  return {
    init() {
      wireDomEvents();
      loadConfig();
    },
    getConfig: () => ({ ...config }),
    openManageModal,
    closeManageModal,
    openBulkModal,
    openMigrationModal,
    runMigrationSync,
    retryFailedRegistryOps,
    handleNewProductCreated,
    handleProductDeleted,
    handleProductsDeleted,
    validateImageFile,
  };
}
