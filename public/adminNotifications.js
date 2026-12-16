export const SOUND_FILE_PATH = "mixkit-positive-notification-951.wav";
const MUTE_STORAGE_KEY = "gtraders_admin_notif_muted";

export function normalizeOrderStatusLocal(status) {
  const value = String(status || "").trim().toLowerCase();
  if (!value || value === "new" || value === "pending") return "pending";
  return value;
}

export function getOrderKey(order) {
  return String(order?.orderId || order?.id || "");
}

export function getPendingOrders(orders = []) {
  if (!Array.isArray(orders)) return [];
  return orders.filter(order => normalizeOrderStatusLocal(order?.orderStatus) === "pending");
}

export function formatOrderHoverDescription(order, normalizeCustomerNameFn) {
  const customer = order?.customer || {};
  const customerName = typeof normalizeCustomerNameFn === "function"
    ? normalizeCustomerNameFn(customer.name, customer.email)
    : (String(customer.name || customer.email || "Customer").trim() || "Customer");

  const items = Array.isArray(order?.items) ? order.items : [];
  const totalQty = items.reduce((sum, item) => sum + (Number(item?.quantity) || 1), 0);
  const firstItemName = String(items[0]?.name || "").trim();

  let itemPart = `${totalQty} item${totalQty === 1 ? "" : "s"}`;
  if (firstItemName) {
    const extraCount = items.length - 1;
    itemPart = extraCount > 0
      ? `${firstItemName} +${extraCount} more`
      : `${firstItemName} ×${Number(items[0]?.quantity) || 1}`;
  }

  const grandTotal = Number(order?.pricing?.grandTotal || 0).toFixed(2);
  return `${customerName} • ${itemPart} • ₹${grandTotal}`;
}

export function detectNewPendingOrderIds(knownIdsSet, pendingOrders, isInitialized) {
  const currentIds = new Set(pendingOrders.map(getOrderKey).filter(Boolean));
  const newIds = [];

  if (isInitialized) {
    for (const id of currentIds) {
      if (!knownIdsSet.has(id)) {
        newIds.push(id);
      }
    }
  }

  return {
    newIds,
    nextKnownIds: currentIds
  };
}

export function createAdminNotificationsController({
  escapeHtml,
  inlineArg,
  formatOrderDate,
  formatCurrency,
  normalizeCustomerName,
  onAcceptOrder,
  onRejectOrder,
  soundSrc = SOUND_FILE_PATH,
} = {}) {
  const nav = document.querySelector("header nav");
  if (!nav) {
    return {
      updateOrders: () => {},
      openSidebar: () => {},
      closeSidebar: () => {},
      playSound: async () => false,
      destroy: () => {},
    };
  }

  let latestPendingOrders = [];
  let knownPendingIds = new Set();
  let hasInitialized = false;
  let isMuted = false;
  let pendingAutoplayRetry = false;
  let highlightedOrderId = "";

  try {
    isMuted = localStorage.getItem(MUTE_STORAGE_KEY) === "1";
  } catch {
    isMuted = false;
  }

  // Audio instance using the sound in public/
  let audioEl = null;
  try {
    audioEl = new Audio(soundSrc);
    audioEl.preload = "auto";
  } catch {
    audioEl = null;
  }

  const playSound = async (force = false) => {
    if ((isMuted && !force) || !audioEl) return false;
    try {
      audioEl.currentTime = 0;
      const p = audioEl.play();
      if (p && typeof p.then === "function") {
        await p;
      }
      pendingAutoplayRetry = false;
      return true;
    } catch {
      // Browser blocked autoplay before user interaction; retry on first gesture
      pendingAutoplayRetry = true;
      return false;
    }
  };

  const unlockAudioOnGesture = () => {
    if (!audioEl) return;
    if (pendingAutoplayRetry && !isMuted) {
      playSound(false);
    }
  };
  window.addEventListener("pointerdown", unlockAudioOnGesture, { passive: true });
  window.addEventListener("keydown", unlockAudioOnGesture, { passive: true });

  // Mount Notification Bell inside <header><nav> right before Logout link
  const bellWrap = document.createElement("div");
  bellWrap.className = "notif-bell-wrap";
  bellWrap.id = "adminNotifWrap";
  bellWrap.innerHTML = `
    <button
      type="button"
      id="adminNotifBellBtn"
      class="notif-bell-btn"
      aria-label="Order notifications"
      aria-expanded="false"
      title="Pending order notifications"
    >
      <svg width="19" height="19" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
          d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
      </svg>
      <span id="adminNotifBadge" class="notif-badge" hidden>0</span>
    </button>

    <div id="adminNotifHoverCard" class="notif-hover-card" role="region" aria-label="Pending order previews">
      <div class="notif-hover-header">
        <span>Pending Orders</span>
        <span id="adminNotifHoverCount" style="color: #e8a020;">0</span>
      </div>
      <div id="adminNotifHoverList" class="notif-hover-list"></div>
      <div id="adminNotifHoverFooter" class="notif-hover-footer">Click to open order sidebar →</div>
    </div>
  `;

  const logoutLink = Array.from(nav.querySelectorAll("a")).find(
    a => (a.getAttribute("onclick") || "").includes("logout") || a.textContent.trim().toLowerCase() === "logout"
  );
  if (logoutLink) {
    nav.insertBefore(bellWrap, logoutLink);
  } else {
    nav.appendChild(bellWrap);
  }

  // Mount Slide-Over Sidebar + Backdrop
  const backdrop = document.createElement("div");
  backdrop.id = "adminNotifBackdrop";
  backdrop.className = "notif-sidebar-backdrop";
  backdrop.innerHTML = `
    <aside id="adminNotifSidebar" class="notif-sidebar" role="dialog" aria-modal="true" aria-labelledby="adminNotifSidebarTitle">
      <div class="notif-sidebar-header">
        <div>
          <h3 id="adminNotifSidebarTitle" class="notif-sidebar-title">🔔 Order Notifications</h3>
          <div id="adminNotifSidebarSub" class="notif-sidebar-sub">0 pending orders</div>
        </div>
        <div class="notif-sidebar-controls">
          <button type="button" id="adminNotifMuteBtn" class="notif-ctrl-btn" title="Toggle notification sound"></button>
          <button type="button" id="adminNotifCloseBtn" class="notif-ctrl-btn" aria-label="Close notifications">✕</button>
        </div>
      </div>
      <div id="adminNotifSidebarBody" class="notif-sidebar-body"></div>
    </aside>
  `;
  document.body.appendChild(backdrop);

  const bellBtn = document.getElementById("adminNotifBellBtn");
  const badgeEl = document.getElementById("adminNotifBadge");
  const hoverCard = document.getElementById("adminNotifHoverCard");
  const hoverCount = document.getElementById("adminNotifHoverCount");
  const hoverList = document.getElementById("adminNotifHoverList");
  const hoverFooter = document.getElementById("adminNotifHoverFooter");
  const sidebarSub = document.getElementById("adminNotifSidebarSub");
  const sidebarBody = document.getElementById("adminNotifSidebarBody");
  const muteBtn = document.getElementById("adminNotifMuteBtn");
  const closeBtn = document.getElementById("adminNotifCloseBtn");

  const updateMuteLabel = () => {
    if (!muteBtn) return;
    muteBtn.textContent = isMuted ? "🔇 Muted" : "🔊 Sound On";
  };
  updateMuteLabel();

  const esc = typeof escapeHtml === "function"
    ? escapeHtml
    : (v) => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const arg = typeof inlineArg === "function"
    ? inlineArg
    : (v) => esc(JSON.stringify(String(v ?? "")));

  const fmtDate = typeof formatOrderDate === "function"
    ? formatOrderDate
    : (v) => (v ? String(v) : "N/A");

  const fmtCurrency = typeof formatCurrency === "function"
    ? formatCurrency
    : (v) => `₹ ${Number(v || 0).toFixed(2)}`;

  const renderHoverList = () => {
    if (!hoverList || !hoverCount) return;
    const count = latestPendingOrders.length;
    hoverCount.textContent = String(count);

    if (count === 0) {
      hoverList.innerHTML = `<div style="padding: 14px; font-size: 12.5px; color: #64748b; text-align: center;">No pending orders right now.</div>`;
      return;
    }

    hoverList.innerHTML = latestPendingOrders.slice(0, 6).map(order => {
      const key = getOrderKey(order);
      const desc = formatOrderHoverDescription(order, normalizeCustomerName);
      const placed = fmtDate(order.timestamp || order.createdAt || order.updatedAt);
      return `
        <button type="button" class="notif-hover-item" data-notif-order-id="${esc(key)}">
          <div class="notif-hover-id">
            <span>${esc(key)}</span>
            <span style="font-size: 11px; font-weight: 600; color: #64748b;">${esc(placed)}</span>
          </div>
          <div class="notif-hover-desc">${esc(desc)}</div>
        </button>
      `;
    }).join("") + (count > 6
      ? `<div style="padding: 8px 14px; font-size: 11.5px; color: #64748b; text-align: center;">+ ${count - 6} more pending order(s)</div>`
      : "");

    hoverList.querySelectorAll("[data-notif-order-id]").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openSidebar(btn.getAttribute("data-notif-order-id") || "");
      });
    });
  };

  const renderSidebarBody = () => {
    if (!sidebarBody || !sidebarSub) return;
    const count = latestPendingOrders.length;
    sidebarSub.textContent = `${count} pending order${count === 1 ? "" : "s"}`;

    if (count === 0) {
      sidebarBody.innerHTML = `
        <div class="notif-empty-state">
          ✅ All caught up! There are no pending orders awaiting review.
        </div>
      `;
      return;
    }

    sidebarBody.innerHTML = latestPendingOrders.map(order => {
      const key = getOrderKey(order);
      const customer = order.customer || {};
      const customerName = typeof normalizeCustomerName === "function"
        ? normalizeCustomerName(customer.name, customer.email)
        : (customer.name || customer.email || "Customer");
      const items = Array.isArray(order.items) ? order.items : [];
      const placed = fmtDate(order.timestamp || order.createdAt || order.updatedAt);
      const isHighlighted = highlightedOrderId && highlightedOrderId === key;

      const itemsHtml = items.length > 0
        ? items.map(item => `
            <div class="notif-order-item-row">
              <span>${esc(item.name || "Product")} × ${esc(item.quantity || 0)}</span>
              <strong>${fmtCurrency(item.itemTotal ?? (Number(item.unitPrice || 0) * Number(item.quantity || 0)))}</strong>
            </div>
          `).join("")
        : `<div class="notif-order-item-row"><span>No item breakdown</span><strong>-</strong></div>`;

      return `
        <div
          class="notif-order-card"
          data-sidebar-order-id="${esc(key)}"
          style="${isHighlighted ? "box-shadow: 0 0 0 2px #e8a020;" : ""}"
        >
          <div class="notif-order-top">
            <div>
              <div class="notif-order-id">${esc(key)}</div>
              <div class="notif-order-time">${esc(placed)}</div>
            </div>
            <span class="notif-order-pill">Pending</span>
          </div>

          <div class="notif-order-meta">
            <div><strong>Customer:</strong> ${esc(customerName)}</div>
            <div><strong>Contact:</strong> ${esc(customer.contact || customer.email || "N/A")}</div>
            <div><strong>Address:</strong> ${esc(customer.deliveryAddress || customer.address || "No address provided")}</div>
          </div>

          <div class="notif-order-items">
            ${itemsHtml}
            <div class="notif-order-total">
              <span>Total</span>
              <span>${fmtCurrency(order.pricing?.grandTotal || 0)}</span>
            </div>
          </div>

          <div class="notif-order-actions">
            <button type="button" class="notif-btn-accept" data-action="accept" data-order-key="${esc(key)}">
              ✓ Accept Order
            </button>
            <button type="button" class="notif-btn-reject" data-action="reject" data-order-key="${esc(key)}">
              ✕ Reject Order
            </button>
          </div>
        </div>
      `;
    }).join("");

    sidebarBody.querySelectorAll("[data-action]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const action = btn.getAttribute("data-action");
        const orderKey = btn.getAttribute("data-order-key");
        if (!orderKey) return;
        btn.disabled = true;
        try {
          if (action === "accept" && typeof onAcceptOrder === "function") {
            await onAcceptOrder(orderKey);
          } else if (action === "reject" && typeof onRejectOrder === "function") {
            await onRejectOrder(orderKey);
          }
        } finally {
          btn.disabled = false;
        }
      });
    });

    if (highlightedOrderId) {
      const target = Array.from(sidebarBody.querySelectorAll("[data-sidebar-order-id]"))
        .find(el => el.getAttribute("data-sidebar-order-id") === highlightedOrderId);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  };

  const openSidebar = (focusOrderId = "") => {
    highlightedOrderId = focusOrderId || "";
    hoverCard?.classList.remove("is-open");
    renderSidebarBody();
    backdrop.classList.add("open");
    bellBtn?.setAttribute("aria-expanded", "true");
  };

  const closeSidebar = () => {
    backdrop.classList.remove("open");
    bellBtn?.setAttribute("aria-expanded", "false");
    highlightedOrderId = "";
  };

  bellBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (backdrop.classList.contains("open")) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });

  hoverFooter?.addEventListener("click", (e) => {
    e.stopPropagation();
    openSidebar();
  });

  closeBtn?.addEventListener("click", closeSidebar);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) closeSidebar();
  });

  const handleEscape = (e) => {
    if (e.key === "Escape" && backdrop.classList.contains("open")) {
      closeSidebar();
    }
  };
  window.addEventListener("keydown", handleEscape);

  muteBtn?.addEventListener("click", () => {
    isMuted = !isMuted;
    try {
      localStorage.setItem(MUTE_STORAGE_KEY, isMuted ? "1" : "0");
    } catch {
      // Ignore storage error
    }
    updateMuteLabel();
  });

  const updateOrders = (allOrders = []) => {
    latestPendingOrders = getPendingOrders(allOrders);
    const count = latestPendingOrders.length;

    if (badgeEl) {
      if (count > 0) {
        badgeEl.textContent = count > 99 ? "99+" : String(count);
        badgeEl.hidden = false;
      } else {
        badgeEl.textContent = "0";
        badgeEl.hidden = true;
      }
    }

    const { newIds, nextKnownIds } = detectNewPendingOrderIds(
      knownPendingIds,
      latestPendingOrders,
      hasInitialized
    );
    knownPendingIds = nextKnownIds;

    if (hasInitialized && newIds.length > 0) {
      if (bellBtn) {
        bellBtn.classList.remove("has-new");
        void bellBtn.offsetWidth;
        bellBtn.classList.add("has-new");
      }
      playSound(false);
    }

    hasInitialized = true;
    renderHoverList();
    if (backdrop.classList.contains("open")) {
      renderSidebarBody();
    }
  };

  const destroy = () => {
    window.removeEventListener("pointerdown", unlockAudioOnGesture);
    window.removeEventListener("keydown", unlockAudioOnGesture);
    window.removeEventListener("keydown", handleEscape);
    bellWrap.remove();
    backdrop.remove();
  };

  return {
    updateOrders,
    openSidebar,
    closeSidebar,
    playSound,
    destroy,
  };
}
