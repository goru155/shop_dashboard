import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-app.js";
import {
  getFirestore, collection, addDoc, onSnapshot, doc,
  updateDoc, deleteDoc, getDoc, getDocs, runTransaction, setDoc, writeBatch
} from "https://www.gstatic.com/firebasejs/10.7.0/firebase-firestore.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/10.7.0/firebase-auth.js";
import { createAdminNotificationsController } from "./adminNotifications.js";
import { createImageManager, renderProductImageBadge } from "./imageManager.js";

/* FIREBASE CONFIG */
const env = (typeof window !== "undefined" && window.__ENV__) ? window.__ENV__ : {};

const ADMIN_EMAIL = env.VITE_ADMIN_EMAIL || "admin@shop.com";

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: env.VITE_FIREBASE_APP_ID,
  measurementId: env.VITE_FIREBASE_MEASUREMENT_ID,
};

const requiredConfigKeys = [
  "apiKey",
  "authDomain",
  "projectId",
  "storageBucket",
  "messagingSenderId",
  "appId"
];

const missingConfigKeys = requiredConfigKeys.filter(
  (key) => !firebaseConfig[key] || !String(firebaseConfig[key]).trim()
);

if (missingConfigKeys.length > 0) {
  console.warn(
    `Missing Firebase configuration values: ${missingConfigKeys.join(", ")}. Add them to your .env file using VITE_FIREBASE_* variables.`
  );
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function inlineArg(value) {
  return escapeHtml(JSON.stringify(String(value ?? "")));
}

function reportWriteError(action, error) {
  console.error(`${action} failed:`, error);
  const message = error instanceof Error ? error.message : String(error);
  alert(`${action} failed: ${message}`);
}

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);
let ledgerUnsubscribe = null;

const imageManager = createImageManager({
  db,
  getInventory: () => inventoryCache,
  escapeHtml,
  firestoreHelpers: { doc, getDoc, setDoc, updateDoc },
  getAuthToken: async () => (auth.currentUser ? auth.currentUser.getIdToken() : null),
  getAuthStatus: () => ({
    signedIn: Boolean(auth.currentUser),
    emailVerified: Boolean(auth.currentUser?.emailVerified),
    isAdminEmail: auth.currentUser?.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase(),
  }),
});
if (document.getElementById("inventoryList") && document.getElementById("productImageModal")) {
  imageManager.init();
}
window.openProductImageModal = (id) => imageManager.openManageModal(id);
window.openImageMigrationModal = () => imageManager.openMigrationModal();

/* LOGIN */
window.login = () => {
  const email = document.getElementById("email")?.value.trim();
  const password = document.getElementById("password")?.value;
  if (!email || !password) {
    alert("Enter your admin email and password.");
    return;
  }

  signInWithEmailAndPassword(auth, email, password)
    .then(async ({ user }) => {
      if (user.email?.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
        await signOut(auth);
        throw new Error("This account is not authorized for the admin dashboard.");
      }
      location.href = "inventory.html";
    })
    .catch(err => alert(err.message));
};

/* LOGOUT */
window.logout = () => {
  signOut(auth)
    .then(() => {
      location.href = "login.html";
    })
    .catch((err) => {
      alert("Logout failed: " + err.message);
    });
};

/* CUSTOMER CACHE */
window._customersCache = [];
let unsubscribeCustomerCache = null;

onAuthStateChanged(auth, user => {
  if (unsubscribeCustomerCache) {
    unsubscribeCustomerCache();
    unsubscribeCustomerCache = null;
  }

  if (user?.email?.toLowerCase() !== ADMIN_EMAIL.toLowerCase() || !user.emailVerified) {
    window._customersCache = [];
    return;
  }

  unsubscribeCustomerCache = onSnapshot(collection(db, "customers"), snap => {
    window._customersCache = [];
    snap.forEach(d => {
      const data = d.data() || {};
      window._customersCache.push({ id: d.id, name: data.name || data.email || 'Customer' });
    });
  }, error => {
    console.error("Customer cache listener failed:", error);
  });
});

async function getCustomerProfileByEmail(email) {
  const targetEmail = String(email || '').trim().toLowerCase();
  if (!targetEmail) return null;

  try {
    const snapshot = await getDocs(collection(db, "customers"));
    const match = snapshot.docs.find(docSnap => {
      const data = docSnap.data() || {};
      const savedEmail = String(data.email || '').trim().toLowerCase();
      const savedContact = String(data.contact || '').trim().toLowerCase();
      return savedEmail === targetEmail || savedContact === targetEmail;
    });

    return match ? match.data() : null;
  } catch (error) {
    console.warn("Customer profile lookup failed:", error);
    return null;
  }
}

/* SEARCH SUGGESTIONS */
window.showCustomerSuggestions = function (inputEl) {
  const term = inputEl.value.toLowerCase();
  const rowId = inputEl.dataset.row;
  const box = document.getElementById("suggest-" + rowId);

  if (!term) { box.innerHTML = ""; return; }

  const matches = window._customersCache
    .filter(c => c.name.toLowerCase().includes(term))
    .slice(0, 5);

  box.innerHTML = matches.map(c => `
    <div onclick="selectCustomer(${inlineArg(rowId)},${inlineArg(c.id)},${inlineArg(c.name)})"
          style="background:white;border:1px solid #ddd;padding:6px;cursor:pointer">
      ${escapeHtml(c.name)}
    </div>`).join("");
};

window.selectCustomer = function (rowId, custId, custName) {
  const input = document.querySelector(`.custSearch[data-row='${rowId}']`);
  input.value = custName;
  input.dataset.custId = custId;
  document.getElementById("suggest-" + rowId).innerHTML = "";
};

/* CATEGORY MANAGEMENT & REALTIME LISTENERS */
window.categoriesCache = ["General"];
window.categoryDocsCache = [];

onSnapshot(collection(db, "categories"), snap => {
  const cats = new Set(["General"]);
  window.categoryDocsCache = [];
  snap.forEach(d => {
    const data = d.data() || {};
    if (data.name) {
      cats.add(data.name);
      window.categoryDocsCache.push({ id: d.id, name: data.name, isVisible: data.isVisible !== false });
    }
  });
  window.categoriesCache = Array.from(cats);
  updateCategoryDropdowns();
  if (typeof window.renderCategoryManager === "function") window.renderCategoryManager();
  if (typeof applyInventoryView === "function") {
    applyInventoryView();
  }
});

window.addCategory = async () => {
  const catInput = document.getElementById("newCatName");
  const catName = catInput?.value.trim();
  if (!catName) return alert("Please enter a category name");
  try {
    await addDoc(collection(db, "categories"), {
      name: catName,
      createdAt: new Date()
    });
    catInput.value = "";
  } catch (err) {
    alert("Error adding category: " + err.message);
  }
};

function updateCategoryDropdowns() {
  const pcategorySelect = document.getElementById("pcategory");
  const categoryFilterSelect = document.getElementById("categoryFilter");

  if (pcategorySelect) {
    const currVal = pcategorySelect.value;
    pcategorySelect.innerHTML = window.categoriesCache.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    if (window.categoriesCache.includes(currVal)) pcategorySelect.value = currVal;
  }

  if (categoryFilterSelect) {
    const currVal = categoryFilterSelect.value;
    categoryFilterSelect.innerHTML = `<option value="all">All Categories</option>` +
      window.categoriesCache.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    if (currVal && [...categoryFilterSelect.options].some(o => o.value === currVal)) {
      categoryFilterSelect.value = currVal;
    }
  }
}

/* CATEGORY DISPLAY / REMOVAL */
function normalizeCategoryName(value) {
  return String(value || "General").trim().toLowerCase();
}

window.renderCategoryManager = () => {
  const container = document.getElementById("categoryManagerGrid");
  if (!container) return;

  const names = new Set(["General", ...(window.categoriesCache || [])]);
  (inventoryCache || []).forEach(product => names.add(String(product.category || "General").trim()));

  // Keep the natural Firestore/product discovery order; no category ranking is imposed.
  const categories = Array.from(names).filter(Boolean);

  container.innerHTML = categories.map(category => {
    const docs = (window.categoryDocsCache || []).filter(item =>
      normalizeCategoryName(item.name) === normalizeCategoryName(category)
    );
    const isVisible = docs.length === 0 || docs.every(item => item.isVisible !== false);
    const safeCategory = escapeHtml(category);
    return `
      <div class="category-manager-item ${isVisible ? "" : "is-hidden"}">
        <label class="category-manager-label">
          <input type="checkbox" ${isVisible ? "checked" : ""}
            aria-label="Show ${safeCategory} on customer storefront"
            onchange="toggleCategoryVisibility(${inlineArg(category)}, this.checked)">
          <span>${safeCategory}</span>
        </label>
        ${normalizeCategoryName(category) !== "general" ? `
          <button type="button" class="category-remove-btn"
            aria-label="Remove category ${safeCategory}"
            title="Remove category ${safeCategory}"
            onclick="removeCategory(${inlineArg(category)})">Remove</button>
        ` : ""}
      </div>
    `;
  }).join("");
};

window.toggleCategoryVisibility = async (category, isVisible) => {
  try {
    const matches = (window.categoryDocsCache || []).filter(item =>
      normalizeCategoryName(item.name) === normalizeCategoryName(category)
    );

    if (matches.length) {
      for (let i = 0; i < matches.length; i += 450) {
        const batch = writeBatch(db);
        matches.slice(i, i + 450).forEach(item => {
          batch.update(doc(db, "categories", item.id), { isVisible, updatedAt: new Date() });
        });
        await batch.commit();
      }
    } else {
      const categoryId = `category_${encodeURIComponent(normalizeCategoryName(category))}`;
      await setDoc(doc(db, "categories", categoryId), {
        name: category, isVisible, createdAt: new Date(), updatedAt: new Date()
      }, { merge: true });
    }

    window.categoryDocsCache = (window.categoryDocsCache || []).map(item =>
      normalizeCategoryName(item.name) === normalizeCategoryName(category)
        ? { ...item, isVisible } : item
    );
    window.renderCategoryManager();
  } catch (error) {
    console.error("Category visibility update failed:", error);
    alert("Could not update category visibility: " + error.message);
    window.renderCategoryManager();
  }
};

window.removeCategory = async (category) => {
  if (normalizeCategoryName(category) === "general") {
    alert("The General category cannot be removed.");
    return;
  }

  const products = (inventoryCache || []).filter(product =>
    normalizeCategoryName(product.category) === normalizeCategoryName(category)
  );
  const confirmed = confirm(
    `Remove the category "${category}"?\n\n` +
    `${products.length} product(s) will be moved to General.\n` +
    "The products themselves will not be deleted."
  );
  if (!confirmed) return;

  try {
    // Move every product first. The category is only deleted after all moves succeed.
    for (let i = 0; i < products.length; i += 450) {
      const batch = writeBatch(db);
      products.slice(i, i + 450).forEach(product => {
        batch.update(doc(db, "inventory", product.id), { category: "General" });
      });
      await batch.commit();
    }

    const categoryDocs = (window.categoryDocsCache || []).filter(item =>
      normalizeCategoryName(item.name) === normalizeCategoryName(category)
    );
    for (let i = 0; i < categoryDocs.length; i += 450) {
      const batch = writeBatch(db);
      categoryDocs.slice(i, i + 450).forEach(item => {
        batch.delete(doc(db, "categories", item.id));
      });
      await batch.commit();
    }

    inventoryCache.forEach(product => {
      if (normalizeCategoryName(product.category) === normalizeCategoryName(category)) {
        product.category = "General";
      }
    });
    window.categoryDocsCache = (window.categoryDocsCache || []).filter(item =>
      normalizeCategoryName(item.name) !== normalizeCategoryName(category)
    );
    window.categoriesCache = (window.categoriesCache || []).filter(item =>
      normalizeCategoryName(item) !== normalizeCategoryName(category)
    );

    updateCategoryDropdowns();
    window.renderCategoryManager();
    applyInventoryView();
    alert(`Category "${category}" removed. Its products are now in General.`);
  } catch (error) {
    console.error("Category removal failed:", error);
    alert("Category removal did not finish. No products were intentionally deleted. Refresh the inventory and retry if needed. Details: " + error.message);
  }
};

/* WEIGHT / UNIT PRESETS: grams 100-1000 by 100; kg and nos 1-10 by 1. */

const WEIGHT_UNIT_CONFIG = {
  g: {
    label: "g",
    min: 100,
    max: 1000,
    step: 100,
    placeholder: "100-1000 grams",
    presets: Array.from({ length: 10 }, (_, i) => (i + 1) * 100)
  },
  kg: {
    label: "kg",
    min: 1,
    max: 10,
    step: 1,
    placeholder: "1-10 kg",
    presets: Array.from({ length: 10 }, (_, i) => i + 1)
  },
  mL: {
    label: "mL",
    min: 100,
    max: 1000,
    step: 100,
    placeholder: "100-1000 mL",
    presets: Array.from({ length: 10 }, (_, i) => (i + 1) * 100)
  },
  L: {
    label: "L",
    min: 1,
    max: 10,
    step: 1,
    placeholder: "1-10 litres",
    presets: Array.from({ length: 10 }, (_, i) => i + 1)
  },
  nos: {
    label: "nos",
    min: 1,
    max: 10,
    step: 1,
    placeholder: "1-10 numbers",
    presets: Array.from({ length: 10 }, (_, i) => i + 1)
  },
  pcs: {
    label: "pcs",
    min: 1,
    max: 10,
    step: 1,
    placeholder: "1-10 pieces",
    presets: Array.from({ length: 10 }, (_, i) => i + 1)
  }
};

const getWeightUnitLabel = (unit) =>
  WEIGHT_UNIT_CONFIG[unit]?.label || "g";

const formatProductWeight = (value, unit) =>
  `${Number(value)} ${getWeightUnitLabel(unit)}`;

function renderWeightRangeLabels(labelsEl, config, currentValue, onSelectAttr) {
  if (!labelsEl) return;
  const numericVal = Number(currentValue);
  labelsEl.innerHTML = config.presets
    .map(value => {
      const isActive = Number.isFinite(numericVal) && numericVal === value;
      const onclickAttr = onSelectAttr ? ` onclick="${onSelectAttr}(${value})"` : "";
      return `<span class="weight-range-label${isActive ? " is-active" : ""}" title="${value} ${config.label}"${onclickAttr}>${value}</span>`;
    })
    .join("");
}

function updateActiveWeightLabel(labelsEl, value) {
  if (!labelsEl) return;
  const numericVal = Number(value);
  labelsEl.querySelectorAll(".weight-range-label").forEach(el => {
    const isMatch = Number.isFinite(numericVal) && el.textContent.trim() === String(numericVal);
    el.classList.toggle("is-active", isMatch);
  });
}

function applyWeightPresets(unit, input, datalist, rangeInput, labelsEl, selectHandlerName) {
  const config = WEIGHT_UNIT_CONFIG[unit] || WEIGHT_UNIT_CONFIG.g;
  const isCountUnit = unit === "nos" || unit === "pcs";

  if (datalist) {
    datalist.innerHTML = config.presets
      .map(value => `<option value="${value}" label="${value} ${config.label}"></option>`)
      .join("");
  }

  if (input) {
    input.min = isCountUnit ? "1" : "0.01";
    input.removeAttribute("max");
    input.step = isCountUnit ? "1" : "any";
    input.placeholder = `Custom (${config.min}-${config.max})`;
    input.setCustomValidity("");
  }

  if (rangeInput) {
    rangeInput.min = String(config.min);
    rangeInput.max = String(config.max);
    rangeInput.step = String(config.step);

    const parsed = Number(input?.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      const clamped = Math.min(config.max, Math.max(config.min, parsed));
      rangeInput.value = String(clamped);
    } else {
      rangeInput.value = String(config.min);
    }
  }

  renderWeightRangeLabels(labelsEl, config, input?.value, selectHandlerName);
}

window.updateWeightPresets = () => {
  const unit = document.getElementById("pweightUnit")?.value || "g";
  const input = document.getElementById("pweight");
  const datalist = document.getElementById("weightPresets");
  const rangeInput = document.getElementById("pweightRange");
  const labelsEl = document.getElementById("pweightRangeLabels");

  applyWeightPresets(unit, input, datalist, rangeInput, labelsEl, "selectAddWeightPreset");
};

window.syncWeightInputFromRange = () => {
  const input = document.getElementById("pweight");
  const rangeInput = document.getElementById("pweightRange");
  const labelsEl = document.getElementById("pweightRangeLabels");
  if (input && rangeInput) {
    input.value = rangeInput.value;
    updateActiveWeightLabel(labelsEl, rangeInput.value);
  }
};

window.syncWeightRangeFromInput = () => {
  const unit = document.getElementById("pweightUnit")?.value || "g";
  const config = WEIGHT_UNIT_CONFIG[unit] || WEIGHT_UNIT_CONFIG.g;
  const input = document.getElementById("pweight");
  const rangeInput = document.getElementById("pweightRange");
  const labelsEl = document.getElementById("pweightRangeLabels");
  const val = Number(input?.value);
  if (rangeInput && Number.isFinite(val) && val > 0) {
    rangeInput.value = String(Math.min(config.max, Math.max(config.min, val)));
  }
  updateActiveWeightLabel(labelsEl, input?.value);
};

window.selectAddWeightPreset = (value) => {
  const input = document.getElementById("pweight");
  const rangeInput = document.getElementById("pweightRange");
  const labelsEl = document.getElementById("pweightRangeLabels");
  if (input) input.value = String(value);
  if (rangeInput) rangeInput.value = String(value);
  updateActiveWeightLabel(labelsEl, value);
};

window.updateManagedWeightPresets = (id) => {
  const unit = document.getElementById(`weight-unit-${id}`)?.value || "g";
  const input = document.getElementById(`weight-${id}`);
  const datalist = document.getElementById(`weight-presets-${id}`);
  const rangeInput = document.getElementById(`weight-range-${id}`);
  const labelsEl = document.getElementById(`weight-range-labels-${id}`);

  applyWeightPresets(unit, input, datalist, rangeInput, labelsEl, "");
  if (labelsEl) {
    labelsEl.querySelectorAll(".weight-range-label").forEach(el => {
      const presetVal = Number(el.textContent.trim());
      el.onclick = () => window.selectManagedWeightPreset(id, presetVal);
    });
  }
};

window.syncManagedWeightInputFromRange = (id) => {
  const input = document.getElementById(`weight-${id}`);
  const rangeInput = document.getElementById(`weight-range-${id}`);
  const labelsEl = document.getElementById(`weight-range-labels-${id}`);
  if (input && rangeInput) {
    input.value = rangeInput.value;
    updateActiveWeightLabel(labelsEl, rangeInput.value);
  }
};

window.syncManagedWeightRangeFromInput = (id) => {
  const unit = document.getElementById(`weight-unit-${id}`)?.value || "g";
  const config = WEIGHT_UNIT_CONFIG[unit] || WEIGHT_UNIT_CONFIG.g;
  const input = document.getElementById(`weight-${id}`);
  const rangeInput = document.getElementById(`weight-range-${id}`);
  const labelsEl = document.getElementById(`weight-range-labels-${id}`);
  const val = Number(input?.value);
  if (rangeInput && Number.isFinite(val) && val > 0) {
    rangeInput.value = String(Math.min(config.max, Math.max(config.min, val)));
  }
  updateActiveWeightLabel(labelsEl, input?.value);
};

window.selectManagedWeightPreset = (id, value) => {
  const input = document.getElementById(`weight-${id}`);
  const rangeInput = document.getElementById(`weight-range-${id}`);
  const labelsEl = document.getElementById(`weight-range-labels-${id}`);
  if (input) input.value = String(value);
  if (rangeInput) rangeInput.value = String(value);
  updateActiveWeightLabel(labelsEl, value);
};

function validateProductWeight(value, unit) {
  const config = WEIGHT_UNIT_CONFIG[unit];
  if (!config) return false;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return false;
  if ((unit === "nos" || unit === "pcs") && !Number.isInteger(amount)) return false;
  return true;
}

window.updateWeightPresets();


/* ADD PRODUCT */
window.addProduct = async () => {
  const pnameEl = document.getElementById("pname");
  const ppriceEl = document.getElementById("pprice");
  const pstockEl = document.getElementById("pstock");
  const pweightEl = document.getElementById("pweight");
  const pweightUnit = document.getElementById("pweightUnit")?.value || "g";
  const pcatEl = document.getElementById("pcategory");
  const pimageFileEl = document.getElementById("pimageFile");

  const name = pnameEl?.value.trim();
  const manualFile = pimageFileEl?.files?.[0] || null;
  const pcat = pcatEl?.value || "General";
  const price = Number(ppriceEl?.value) || 0;
  const stock = Number(pstockEl?.value) || 0;
  const pweight = Number(pweightEl?.value);

  if (!name) return alert("Please enter product name");
  if (!Number.isFinite(price) || price < 0) return alert("Please enter a valid price");
  if (!Number.isInteger(stock) || stock < 0) return alert("Please enter a valid stock quantity");
  if (!validateProductWeight(pweight, pweightUnit)) {
    return alert(
      pweightUnit === "nos" || pweightUnit === "pcs"
        ? `Enter a valid whole number greater than 0 for ${pweightUnit}.`
        : `Enter a valid positive ${pweightUnit} value (preset or custom).`
    );
  }
  const productData = {
    name: name,
    category: pcat,
    price: price,
    stock: stock,
    weight: formatProductWeight(pweight, pweightUnit),
    weightUnit: pweightUnit,
    weightValue: pweight,
    ...(pweightUnit === "g" ? { weightGrams: pweight } : {}),
    image_match_status: "missing",
    isVisible: true,
    lowStockThreshold: 5,
    createdAt: new Date()
  };
  try {
    const docRef = await addDoc(collection(db, "inventory"), productData);
    if (pnameEl) pnameEl.value = "";
    if (ppriceEl) ppriceEl.value = "";
    if (pstockEl) pstockEl.value = "";
    if (pweightEl) pweightEl.value = "";
    if (pimageFileEl) pimageFileEl.value = "";
    window.updateWeightPresets();

    // Non-blocking image upload or auto-lookup
    if (typeof imageManager?.handleNewProductCreated === "function") {
      imageManager.handleNewProductCreated(docRef.id, productData, manualFile);
    }
  } catch (err) {
    alert("Error adding product: " + err.message);
  }
};

/* SEED SAMPLE CATALOG */
window.seedSampleCatalog = async () => {
  const defaultItems = [
    { name: "Organic Red Bell Pepper (Capsicum)", category: "vegetables", price: 24, stock: 18, isVisible: true, lowStockThreshold: 5 },
    { name: "Pure Green Tea with Citrus Lemon", category: "beverages", price: 18.5, stock: 25, isVisible: true, lowStockThreshold: 5 },
    { name: "South African Meyer Yellow Lemons", category: "fruits", price: 12, stock: 14, isVisible: true, lowStockThreshold: 5 },
    { name: "Hass Fresh Creamy Avocados", category: "fruits", price: 16, stock: 9, isVisible: true, lowStockThreshold: 5 },
    { name: "Farm Fresh Free-Range Brown Eggs", category: "eggs", price: 9.5, stock: 30, isVisible: true, lowStockThreshold: 5 },
    { name: "Artisanal Sourdough Country Loaf", category: "baking", price: 8.5, stock: 6, isVisible: true, lowStockThreshold: 5 },
    { name: "Wild Alaskan Salmon Fillet", category: "seafood", price: 34, stock: 8, isVisible: true, lowStockThreshold: 5 },
    { name: "Organic Whole Alpine Milk", category: "dairy", price: 6.2, stock: 22, isVisible: true, lowStockThreshold: 5 },
    { name: "Dutch Aged Gouda Cheese Wedge", category: "cheese", price: 19.8, stock: 12, isVisible: true, lowStockThreshold: 5 },
    { name: "Grass-Fed Angus Beef Ribeye", category: "meat", price: 42, stock: 5, isVisible: true, lowStockThreshold: 5 }
  ];

  try {
    for (const item of defaultItems) {
      await addDoc(collection(db, "inventory"), {
        ...item,
        createdAt: new Date()
      });
    }
    const sampleCats = ["vegetables", "beverages", "fruits", "eggs", "baking", "seafood", "dairy", "cheese", "meat"];
    for (const cat of sampleCats) {
      await addDoc(collection(db, "categories"), { name: cat, createdAt: new Date() });
    }
    alert("Sample catalog seeded successfully!");
  } catch (err) {
    alert("Error seeding catalog: " + err.message);
  }
};

/* TOGGLE PRODUCT VISIBILITY (SHOW / HIDE) */
window.toggleProductVisibility = async (id, currentIsVisible) => {
  try {
    const nextStatus = currentIsVisible === false ? true : false;
    await updateDoc(doc(db, "inventory", id), {
      isVisible: nextStatus
    });
  } catch (err) {
    alert("Error updating visibility: " + err.message);
  }
};

/* BULK UPDATE ALL INVENTORY VISIBILITY (CUSTOMER STOREFRONT ONLY) */
window.setAllInventoryVisibility = async (visible) => {
  const targetVisible = Boolean(visible);
  const confirmMessage = targetVisible
    ? "Make ALL products visible on the customer storefront?"
    : "Hide ALL products from the customer storefront?\n\nAll items will remain visible here in the admin panel so you can still manage them.";

  if (!confirm(confirmMessage)) return;

  try {
    const snap = await getDocs(collection(db, "inventory"));
    if (snap.empty) {
      alert("Inventory is empty.");
      return;
    }

    const docsToUpdate = snap.docs.filter(docSnap => {
      const currentVisible = docSnap.data()?.isVisible !== false;
      return currentVisible !== targetVisible;
    });

    if (docsToUpdate.length === 0) {
      alert(
        targetVisible
          ? "All products are already visible to customers."
          : "All products are already hidden from customers."
      );
      return;
    }

    const CHUNK_SIZE = 450;
    for (let i = 0; i < docsToUpdate.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      docsToUpdate.slice(i, i + CHUNK_SIZE).forEach(docSnap => {
        batch.update(doc(db, "inventory", docSnap.id), { isVisible: targetVisible });
      });
      await batch.commit();
    }

    alert(
      targetVisible
        ? `All ${docsToUpdate.length} hidden product(s) are now visible on the customer storefront.`
        : `All ${docsToUpdate.length} product(s) are now hidden from the customer storefront.`
    );
  } catch (err) {
    reportWriteError("Bulk inventory visibility update", err);
    alert("Error updating inventory visibility: " + err.message);
  }
};

/* UPDATE PRODUCT CATEGORY INLINE */
window.updateProductCategory = async (id, newCategory) => {
  try {
    await updateDoc(doc(db, "inventory", id), {
      category: newCategory
    });
  } catch (err) {
    alert("Error updating product category: " + err.message);
  }
};

/* =========================
    INVENTORY REALTIME + SEARCH & FILTER
========================= */

const inventoryList = document.getElementById("inventoryList");
const productSearchInput = document.getElementById("productSearch");
const categoryFilterInput = document.getElementById("categoryFilter");

let inventoryCache = [];

function normalizeProduct(data) {
  return {
    ...data,
    category: data.category || "General",
    isVisible: data.isVisible !== false,
    lowStockThreshold: data.lowStockThreshold ?? 5
  };
}

function getInventoryProduct(id) {
  return inventoryCache.find(p => p.id === id);
}

function updateVisibilitySummary() {
  const summaryEl = document.getElementById("inventoryVisibilitySummary");
  if (!summaryEl) return;

  const total = inventoryCache.length;
  if (total === 0) {
    summaryEl.textContent = "0 products";
    summaryEl.style.background = "#f1f5f9";
    summaryEl.style.color = "#475569";
    summaryEl.style.borderColor = "#cbd5e1";
    return;
  }

  const visibleCount = inventoryCache.filter(p => p.isVisible !== false).length;
  if (visibleCount === 0) {
    summaryEl.textContent = `🙈 All ${total} hidden from customers`;
    summaryEl.style.background = "#fef2f2";
    summaryEl.style.color = "#991b1b";
    summaryEl.style.borderColor = "#fecaca";
  } else if (visibleCount === total) {
    summaryEl.textContent = `👁️ All ${total} visible to customers`;
    summaryEl.style.background = "#f0fdf4";
    summaryEl.style.color = "#166534";
    summaryEl.style.borderColor = "#bbf7d0";
  } else {
    summaryEl.textContent = `👁️ ${visibleCount}/${total} visible to customers`;
    summaryEl.style.background = "#fefce8";
    summaryEl.style.color = "#854d0e";
    summaryEl.style.borderColor = "#fde68a";
  }
}

function applyInventoryView() {
  updateVisibilitySummary();
  if (!inventoryList) return;
  let products = [...inventoryCache];

  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get("filter") === "lowstock") {
    products = products.filter(p => p.stock <= (p.lowStockThreshold ?? 5));
  }

  const term = productSearchInput?.value.toLowerCase().trim() || "";
  if (term) {
    products = products.filter(p => p.name.toLowerCase().includes(term));
  }

  const selectedCat = categoryFilterInput?.value || "all";
  if (selectedCat !== "all") {
    products = products.filter(p => (p.category || "General") === selectedCat);
  }

  renderInventory(products);
}

window.restockProduct = async (id, currentStock) => {
  const amountStr = prompt("Enter amount to restock:");
  if (!amountStr) return;

  const amount = parseInt(amountStr);
  if (isNaN(amount) || amount <= 0) {
    alert("Invalid amount");
    return;
  }

  await updateDoc(doc(db, "inventory", id), {
    stock: currentStock + amount
  });
};

/* DELETE PRODUCT */
window.deleteProduct = async (id) => {
  if (!confirm("Are you sure you want to delete this product?")) return;
  const productSnapshot = (inventoryCache || []).find(p => p.id === id) || null;
  try {
    await deleteDoc(doc(db, "inventory", id));
    if (productSnapshot && typeof imageManager?.handleProductDeleted === "function") {
      await imageManager.handleProductDeleted(productSnapshot);
    }
  } catch (err) {
    alert("Error deleting product: " + err.message);
  }
};

/* MANAGE WEIGHT / UNIT (each inventory document is one sellable variant) */
window.saveProductWeight = async (id) => {
  const input = document.getElementById(`weight-${id}`);
  const unitInput = document.getElementById(`weight-unit-${id}`);
  const weightValue = Number(input?.value);
  const weightUnit = unitInput?.value || "g";
  if (!validateProductWeight(weightValue, weightUnit)) {
    alert(
      weightUnit === "nos" || weightUnit === "pcs"
        ? `Enter a valid whole number greater than 0 for ${weightUnit}.`
        : `Enter a valid positive ${weightUnit} value (preset or custom).`
    );
    return;
  }
  try {
    await updateDoc(doc(db, "inventory", id), {
      weight: formatProductWeight(weightValue, weightUnit),
      weightUnit,
      weightValue,
      ...(weightUnit === "g" ? { weightGrams: weightValue } : { weightGrams: null }),
      updatedAt: new Date()
    });
  } catch (err) {
    alert("Error updating product weight: " + err.message);
  }
};

/* CLEAR / DELETE COMPLETE INVENTORY */
window.clearAllInventory = async () => {
  const confirmDelete = confirm("⚠️ Are you sure you want to completely DELETE ALL products in your inventory?\n\nThis will remove all items from the database and cannot be undone.");
  if (!confirmDelete) return;

  try {
    const snap = await getDocs(collection(db, "inventory"));
    if (snap.empty) {
      alert("Inventory is already empty.");
      return;
    }

    const total = snap.size;
    const deletedProducts = snap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const deletePromises = snap.docs.map(docSnap => deleteDoc(doc(db, "inventory", docSnap.id)));
    await Promise.all(deletePromises);

    if (typeof imageManager?.handleProductsDeleted === "function") {
      await imageManager.handleProductsDeleted(deletedProducts);
    }

    alert(`Successfully deleted all ${total} products from the inventory.`);
  } catch (err) {
    alert("Error deleting complete inventory: " + err.message);
  }
};

function renderSellControls(p) {
  return `
    <td style="position:relative">
      <input type="text"
        class="custSearch"
        placeholder="Search..."
        data-row="${escapeHtml(p.id)}"
        oninput="showCustomerSuggestions(this)">
      <div id="suggest-${escapeHtml(p.id)}"></div>
    </td>

    <td>
      <div class="qtyStepper">
        <button onclick="stepQty(${inlineArg(p.id)},-1)">−</button>
        <input id="qty-${escapeHtml(p.id)}" value="1">
        <button onclick="stepQty(${inlineArg(p.id)},1)">+</button>
      </div>
    </td>

    <td>
      <div style="display: inline-flex; align-items: center; gap: 4px;">
        <select id="pay-${escapeHtml(p.id)}">
          <option value="cash">💵 Cash</option>
          <option value="credit">📝 Credit</option>
        </select>
        <button onclick="sellProduct(${inlineArg(p.id)}, ${Number(p.stock) || 0})">Sell</button>
      </div>
    </td>`;
}

function renderInventory(products) {
  if (!inventoryList) return;

  if (!products || products.length === 0) {
    inventoryList.innerHTML = `
      <tr>
        <td colspan="12" style="padding: 30px 10px; color: #666; font-size: 13px; text-align: center;">
          📦 No products found in the database.
          <br>
          <button type="button" onclick="seedSampleCatalog()" style="margin-top: 10px; padding: 6px 14px; background: #152932; color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 12px;">
            ✨ Populate Sample Products (10 Items)
          </button>
        </td>
      </tr>
    `;
    return;
  }

  let html = "";

  products.forEach(p => {
    const threshold = p.lowStockThreshold ?? 5;
    const isLowStock = Number(p.stock) <= threshold;
    const rowClass = isLowStock ? "low-stock-row" : "";
    const isVisible = p.isVisible !== false;

    const currentCat = p.category || "General";
    const availableCats = Array.from(new Set([...window.categoriesCache, currentCat]));
    const catOptionsHTML = availableCats.map(c =>
      `<option value="${escapeHtml(c)}" ${c === currentCat ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join("");

    const imgInfo = renderProductImageBadge(p, escapeHtml);

    html += `
      <tr class="${rowClass}" data-product-id="${escapeHtml(p.id)}" style="${!isVisible ? 'opacity: 0.65; background: #fafafa;' : ''}">
        <td>
          <div class="inv-img-cell">
            ${imgInfo.thumbHtml}
            ${imgInfo.badgeHtml}
            <button type="button" class="inv-img-manage-btn" onclick="openProductImageModal(${inlineArg(p.id)})">Image</button>
          </div>
        </td>
        <td><strong>${escapeHtml(p.name)}</strong>${isLowStock ? ` <span class="low-stock-badge">Low</span>` : ""}</td>
        <td>
          <select onchange="updateProductCategory(${inlineArg(p.id)}, this.value)">
            ${catOptionsHTML}
          </select>
        </td>
        <td>₹${escapeHtml(p.price)}</td>
        <td class="${isLowStock ? "low-stock-cell" : ""}"><span class="stock-value">${escapeHtml(p.stock)}</span></td>
        <td>
          <div style="display: inline-flex; align-items: center; justify-content: center; gap: 4px;">
            <label class="switch" title="${isVisible ? 'Product is Visible to customers' : 'Product is Hidden from customers'}">
              <input type="checkbox" ${isVisible ? 'checked' : ''} onchange="toggleProductVisibility(${inlineArg(p.id)}, ${isVisible})">
              <span class="slider"></span>
            </label>
            <span style="font-size: 11px; font-weight: 600; color: ${isVisible ? '#28a745' : '#888'};">${isVisible ? 'Visible' : 'Hidden'}</span>
          </div>
        </td>
        <td><button onclick="restockProduct(${inlineArg(p.id)}, ${Number(p.stock) || 0})" style="background: #28a745;">Restock</button></td>
        ${renderSellControls(p)}
        <td>
          <div class="weight-manage-group">
            <div class="weight-manage-top">
              <select id="weight-unit-${escapeHtml(p.id)}" onchange="updateManagedWeightPresets(${inlineArg(p.id)})">
                <option value="g" ${(p.weightUnit || (String(p.weight || "").includes("g") ? "g" : "g")) === "g" ? "selected" : ""}>g</option>
                <option value="kg" ${p.weightUnit === "kg" ? "selected" : ""}>kg</option>
                <option value="mL" ${p.weightUnit === "mL" ? "selected" : ""}>mL</option>
                <option value="L" ${p.weightUnit === "L" ? "selected" : ""}>L</option>
                <option value="nos" ${p.weightUnit === "nos" ? "selected" : ""}>nos</option>
                <option value="pcs" ${p.weightUnit === "pcs" ? "selected" : ""}>pcs</option>
              </select>
              <input type="number" min="0.01" step="any" id="weight-${escapeHtml(p.id)}"
                value="${escapeHtml(p.weightValue ?? p.weightGrams ?? (parseFloat(p.weight) || ""))}" placeholder="val" list="weight-presets-${escapeHtml(p.id)}" oninput="syncManagedWeightRangeFromInput(${inlineArg(p.id)})">
              <button type="button" onclick="saveProductWeight(${inlineArg(p.id)})">Save</button>
            </div>
            <div class="weight-range-control">
              <input type="range" id="weight-range-${escapeHtml(p.id)}" class="weight-range-slider" min="100" max="1000" step="100" list="weight-presets-${escapeHtml(p.id)}" aria-label="Preset weight or count slider" oninput="syncManagedWeightInputFromRange(${inlineArg(p.id)})">
              <div id="weight-range-labels-${escapeHtml(p.id)}" class="weight-range-labels"></div>
            </div>
            <datalist id="weight-presets-${escapeHtml(p.id)}"></datalist>
          </div>
        </td>
        <td>
          <button onclick="deleteProduct(${inlineArg(p.id)})" style="background: #dc3545;">Remove</button>
        </td>
      </tr>`;
  });

  inventoryList.innerHTML = html;
  inventoryCache.forEach(product => window.updateManagedWeightPresets(product.id));
}

if (inventoryList) {
  onSnapshot(collection(db, "inventory"), snap => {
    inventoryCache = [];
    snap.forEach(d => {
      inventoryCache.push({ id: d.id, ...normalizeProduct(d.data()) });
    });
    applyInventoryView();
    if (typeof window.renderCategoryManager === "function") window.renderCategoryManager();
  }, (err) => {
    console.error("Error loading inventory:", err);
    inventoryList.innerHTML = `<tr><td colspan="10" style="padding: 20px; color: red;">Error loading inventory: ${escapeHtml(err.message)}</td></tr>`;
  });

  productSearchInput?.addEventListener("input", applyInventoryView);
  categoryFilterInput?.addEventListener("change", applyInventoryView);
}

window.stepQty = (id, delta) => {
  const el = document.getElementById("qty-" + id);
  if (el) {
    const val = Math.max(1, (parseInt(el.value) || 1) + delta);
    el.value = val;
  }
};

window.sellProduct = async (id, stock) => {

  const qty = Number(document.getElementById("qty-" + id).value);
  const custInput = document.querySelector(`.custSearch[data-row='${id}']`);
  const customerId = custInput?.dataset.custId;

  if (!customerId) return alert("Select customer");

  if (qty <= 0) return alert("Invalid quantity");

  if (qty > stock) return alert("Not enough stock available");

  const paymentType = document.getElementById("pay-" + id).value;

  const row = document.getElementById("qty-" + id).closest("tr");
  const productName = row.children[0].innerText;
  const price = Number(row.children[1].innerText);

  const itemTotal = qty * price;
  const inventoryRef = doc(db, "inventory", id);
  const ledgerRef = doc(collection(db, "customers", customerId, "ledger"));

  try {
    await runTransaction(db, async transaction => {
      const inventorySnap = await transaction.get(inventoryRef);
      if (!inventorySnap.exists()) throw new Error("Product no longer exists.");

      const currentStock = Number(inventorySnap.data().stock) || 0;
      if (qty > currentStock) throw new Error("Not enough stock available.");

      transaction.update(inventoryRef, { stock: currentStock - qty });
      transaction.set(ledgerRef, {
        productId: id,
        product: productName,
        qty,
        amount: itemTotal,
        paymentType,
        date: new Date(),
        status: "active"
      });
    });
  } catch (error) {
    reportWriteError("Sale", error);
  }

};
/* =========================
    LEDGER BILL CALCULATION
========================= */

function getEntryTimestamp(entry) {
  const d = entry.date || entry.rawDate;
  return d?.seconds ?? 0;
}

function getEntryPaymentType(entry) {
  return entry.paymentType || entry.type;
}

function computeBillBreakdown(entries, caller = "unknown") {
  const active = entries
    .filter(e => e.status !== "closed")
    .sort((a, b) => getEntryTimestamp(a) - getEntryTimestamp(b));

  let runningBalance = 0;
  let lastSettlementIndex = -1;
  const walkSteps = [];

  active.forEach((entry, index) => {
    const type = getEntryPaymentType(entry);
    const amount = Number(entry.amount) || 0;
    if (type === "credit") runningBalance += amount;
    else if (type === "advance") runningBalance -= amount;

    walkSteps.push({ index, type: type || "unknown", amount, runningBalance });

    if (runningBalance === 0) lastSettlementIndex = index;
  });

  const currentPeriod = lastSettlementIndex === -1
    ? active
    : active.slice(lastSettlementIndex + 1);

  let currentCharges = 0;
  let advanceApplied = 0;
  const currentCreditItems = [];

  currentPeriod.forEach(entry => {
    const type = getEntryPaymentType(entry);
    const amount = Number(entry.amount) || 0;
    if (type === "credit") {
      currentCharges += amount;
      currentCreditItems.push(entry);
    } else if (type === "advance") {
      advanceApplied += amount;
    }
  });

  const result = {
    pendingBalance: 0,
    currentCharges,
    advanceApplied,
    netOutstanding: currentCharges - advanceApplied,
    currentCreditItems,
    currentPeriod,
    hasEntries: active.length > 0,
    lastSettlementIndex,
    totalActiveEntries: active.length,
    currentPeriodSize: currentPeriod.length
  };

  // #region agent log
  fetch('http://127.0.0.1:7489/ingest/eeab04d1-0536-49e5-8079-220648491250',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'49c488'},body:JSON.stringify({sessionId:'49c488',location:'app.js:computeBillBreakdown',message:'bill breakdown computed',data:{caller,activeCount:active.length,lastSettlementIndex,walkSteps,result:{pendingBalance:result.pendingBalance,currentCharges:result.currentCharges,advanceApplied:result.advanceApplied,netOutstanding:result.netOutstanding,currentPeriodSize:result.currentPeriodSize,creditItemCount:result.currentCreditItems.length}},timestamp:Date.now(),hypothesisId:'H1-H5'})}).catch(()=>{});
  // #endregion

  return result;
}

/* =========================
    BILLING TABLE
========================= */

const billingTable = document.getElementById("billingTable");
const paidBillsTable = document.getElementById("paidBillsTable");

if (billingTable) {

  onSnapshot(collection(db, "customers"), snap => {

    snap.forEach(cDoc => {

      const cust = cDoc.data();
      const ledgerRef = collection(db, "customers", cDoc.id, "ledger");

      onSnapshot(ledgerRef, ledgerSnap => {

        const entries = [];
        ledgerSnap.forEach(l => entries.push(l.data()));

        const { netOutstanding: total, hasEntries } = computeBillBreakdown(entries, `billing:${cDoc.id}`);

        const rowId = "row-" + cDoc.id;
        const paidRowId = "paid-row-" + cDoc.id;
        const oldRow = document.getElementById(rowId);
        const oldPaidRow = document.getElementById(paidRowId);

        // 🔥 Customer is cleared or has advance balance
        if (total <= 0) {
          // Remove from outstanding table
          if (oldRow) oldRow.remove();

          // Add to paid bills table if they have ledger entries
          if (hasEntries && paidBillsTable) {
            const statusText = total === 0
              ? "✅ Cleared"
              : "✅ Cleared (Advance: ₹ " + Math.abs(total) + ")";

            const paidHtml = `
              <tr id="${escapeHtml(paidRowId)}" style="background-color:#e6ffe6;">
                <td>${escapeHtml(cust.name)}</td>
                <td>${statusText}</td>
                <td>
                  <button onclick="showCustomerLedger(${inlineArg(cDoc.id)},${inlineArg(cust.name)})">
                    Details
                  </button>
                </td>
              </tr>`;

            if (oldPaidRow) {
              oldPaidRow.outerHTML = paidHtml;
            } else {
              paidBillsTable.innerHTML += paidHtml;
            }
          }
          return;
        }

        // 🔥 Customer has outstanding balance — show in outstanding table
        // Remove from paid table if they reappear with outstanding
        if (oldPaidRow) oldPaidRow.remove();

        const highlightStyle = total > 500 
          ? 'style="background-color:#ffe5e5;color:#b30000;font-weight:bold;"' 
          : '';

        const html = `
          <tr id="${escapeHtml(rowId)}" ${highlightStyle}>
            <td>${escapeHtml(cust.name)}</td>
            <td>₹ ${total}</td>
            <td>
              <button onclick="showCustomerLedger(${inlineArg(cDoc.id)},${inlineArg(cust.name)})">
                Details
              </button>
            </td>
          </tr>`;

        if (oldRow) {
          oldRow.outerHTML = html;
        } else {
          billingTable.innerHTML += html;
        }

      });
    });
  });
}

/* =========================
    LEDGER MODAL + PDF + RETURN + FILTER
========================= */

let currentLedgerData = [];
let currentLedgerDocIds = [];
let currentCustomerId = "";
let currentCustomerName = "";

window.showCustomerLedger = async (custId, custName) => {

  currentCustomerId = custId;
  currentCustomerName = custName;

  const ledgerRef = collection(db, "customers", custId, "ledger");

  // 🔴 Important: old listener remove karo
  if (ledgerUnsubscribe) {
    ledgerUnsubscribe();
  }

  ledgerUnsubscribe = onSnapshot(ledgerRef, snap => {

    currentLedgerData = [];
    currentLedgerDocIds = [];

    let rowsHTML = "";

    // Collect all active entries first
    const allEntries = [];
    snap.forEach(d => {
      const r = d.data();
      if (r.status === "closed") return;
      allEntries.push({ id: d.id, data: r });
    });

    // Sort by date (oldest first)
    allEntries.sort((a, b) => {
      const aTime = a.data.date?.seconds ?? 0;
      const bTime = b.data.date?.seconds ?? 0;
      return bTime - aTime;
    });

    // Build data arrays and HTML from sorted entries
    allEntries.forEach(({ id, data: r }) => {

      const formattedDate = new Date(r.date.seconds * 1000)
        .toLocaleDateString("en-GB");

      currentLedgerDocIds.push(id);

      currentLedgerData.push({
        id,
        rawDate: r.date,
        date: formattedDate,
        product: r.product,
        qty: r.qty,
        amount: r.amount,
        type: r.paymentType
      });

      rowsHTML += `
        <tr data-type="${escapeHtml(r.paymentType)}">
          <td>${escapeHtml(formattedDate)}</td>
          <td>${escapeHtml(r.product)}</td>
          <td>${escapeHtml(r.qty)}</td>
          <td>${escapeHtml(r.amount)}</td>
          <td>${escapeHtml(r.paymentType)}</td>
          <td>
            ${r.qty > 0 
              ? `<button onclick="processReturn(${inlineArg(id)}, ${Number(r.qty) || 0}, ${inlineArg(r.product)})">Return</button>` 
              : "N/A"}
          </td>
        </tr>
      `;
    });

    const breakdown = computeBillBreakdown(
      currentLedgerData.map(d => ({
        date: d.rawDate,
        paymentType: d.type,
        amount: d.amount,
        status: "active",
        qty: d.qty,
        product: d.product
      })),
      `modal:${custId}`
    );

    // #region agent log
    fetch('http://127.0.0.1:7489/ingest/eeab04d1-0536-49e5-8079-220648491250',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'49c488'},body:JSON.stringify({sessionId:'49c488',location:'app.js:showCustomerLedger',message:'modal row vs period mismatch check',data:{custId,displayedRowCount:currentLedgerData.length,currentPeriodSize:breakdown.currentPeriod.length,displayedTotal:currentLedgerData.reduce((s,d)=>{if(d.type==='credit')return s+d.amount;if(d.type==='advance')return s-d.amount;return s;},0),breakdownNet:breakdown.netOutstanding},timestamp:Date.now(),hypothesisId:'H8'})}).catch(()=>{});
    // #endregion

    const net = breakdown.netOutstanding;
    const adjustedBill = net > 0 ? net : 0;
    const advanceBalance = net < 0 ? Math.abs(net) : 0;

    const summaryHTML = `
        <tr style="background:#f3eef8;font-weight:bold;">
          <td colspan="3">Current Bill: ₹ ${adjustedBill.toFixed(2)}</td>
          <td colspan="3">Advance Balance: ₹ ${advanceBalance.toFixed(2)}</td>
        </tr>`;

    document.getElementById("ledgerBody").innerHTML = summaryHTML + rowsHTML;

    document.getElementById("modalCustomerName").innerText =
      custName + " Ledger";

    document.getElementById("billModal").style.display = "block";
  });
};

/* FILTER FUNCTION */
window.filterLedger = () => {
  const filterValue = document.getElementById("ledgerFilter").value;
  const rows = document.querySelectorAll("#ledgerBody tbody tr");

  rows.forEach(row => {
    const type = row.getAttribute("data-type");
    if (filterValue === "all" || type === filterValue) {
      row.style.display = "";
    } else {
      row.style.display = "none";
    }
  });
};

window.processReturn = async (ledgerId, maxQty, productName) => {

  const pin = prompt("Enter Admin PIN to process return:");
  if (pin !== "25464091") {
    alert("Invalid PIN. Return cancelled.");
    return;
  }

  let qtyToReturn = prompt(`Enter quantity to return (max ${maxQty}):`, "1");
  qtyToReturn = Number(qtyToReturn);

  if (isNaN(qtyToReturn) || qtyToReturn < 1 || qtyToReturn > maxQty) {
    alert("Invalid quantity");
    return;
  }

  const ledgerDocRef = doc(db, "customers", currentCustomerId, "ledger", ledgerId);

  try {
    await runTransaction(db, async transaction => {
      const ledgerSnap = await transaction.get(ledgerDocRef);
      if (!ledgerSnap.exists()) throw new Error("Ledger entry not found.");

      const ledgerData = ledgerSnap.data();
      if (ledgerData.paymentType !== "credit") {
        throw new Error("Only sold items can be returned.");
      }
      if (qtyToReturn > ledgerData.qty) {
        throw new Error("Return quantity exceeds the remaining sold quantity.");
      }

      const inventoryDocRef = ledgerData.productId
        ? doc(db, "inventory", ledgerData.productId)
        : null;
      const inventorySnap = inventoryDocRef
        ? await transaction.get(inventoryDocRef)
        : null;

      if (inventorySnap?.exists()) {
        transaction.update(inventoryDocRef, {
          stock: (Number(inventorySnap.data().stock) || 0) + qtyToReturn
        });
      }

      if (qtyToReturn === ledgerData.qty) {
        transaction.update(ledgerDocRef, { status: "closed" });
      } else {
        const returnAmount = (ledgerData.amount / ledgerData.qty) * qtyToReturn;
        transaction.update(ledgerDocRef, {
          qty: ledgerData.qty - qtyToReturn,
          amount: ledgerData.amount - returnAmount
        });
      }
    });

    alert(`Returned ${qtyToReturn} of ${productName} successfully!`);
  } catch (error) {
    reportWriteError("Return", error);
  }
};

/* =========================
   Adding CUSTOMERS LIST (CUSTOMERS PAGE)
========================= */
window.addCustomer = async function () {

  const nameInput = document.getElementById("cname");

  const name = nameInput.value.trim();

  if (!name) {
    alert("Enter customer name");
    return;
  }

  try {
    await addDoc(collection(db, "customers"), { name });
    nameInput.value = "";
  } catch (error) {
    reportWriteError("Add customer", error);
  }

};

/* =========================
   CUSTOMERS LIST (CUSTOMERS PAGE)
========================= */
const customersTable = document.getElementById("customersTable");

window.customerRecords = new Map();

function customerMobile(record) {
  const phone = String(record?.phone || "").trim();
  const contact = String(record?.contact || "").trim();
  if (phone && !phone.includes("@")) return phone;
  if (contact && !contact.includes("@")) return contact;
  return "";
}

if (customersTable) {

  onSnapshot(collection(db, "customers"), snap => {

    let html = "";
    window.customerRecords = new Map();

    snap.forEach(d => {
      const c = d.data() || {};
      window.customerRecords.set(d.id, { id: d.id, ...c });
      const mobile = customerMobile(c);

      html += `
        <tr>
          <td>${escapeHtml(c.name || "—")}</td>
          <td>${escapeHtml(mobile || "—")}</td>
          <td>${escapeHtml(c.email || "—")}</td>
          <td>
            <button type="button" onclick="openCustomerEditor(${inlineArg(d.id)})">View / Update</button>
            <button type="button" onclick="deleteCustomer(${inlineArg(d.id)})">Remove</button>
          </td>
        </tr>`;
    });

    customersTable.innerHTML = html || `
      <tr>
        <td colspan="4" style="color:#64748b;">No customers yet.</td>
      </tr>`;
  }, (error) => {
    console.error("Error loading customers:", error);
    customersTable.innerHTML = `
      <tr>
        <td colspan="4" style="color:#b91c1c;">Unable to load customers (${escapeHtml(error.code || error.message)}).</td>
      </tr>`;
  });

}

window.openCustomerEditor = function (id) {
  const record = window.customerRecords?.get(id);
  const modal = document.getElementById("customerEditorModal");
  if (!record || !modal) return;

  document.getElementById("editCustomerId").value = record.id;
  document.getElementById("editCustomerName").value = record.name || "";
  document.getElementById("editCustomerEmail").value = record.email || "";
  document.getElementById("editCustomerMobile").value = customerMobile(record);
  document.getElementById("editCustomerAddress").value = record.address || record.deliveryAddress || "";
  modal.style.display = "flex";
};

window.closeCustomerEditor = function () {
  const modal = document.getElementById("customerEditorModal");
  if (modal) modal.style.display = "none";
};

window.saveCustomerDetails = async function (event) {
  event.preventDefault();
  const id = document.getElementById("editCustomerId")?.value;
  const name = document.getElementById("editCustomerName")?.value.trim();
  const email = document.getElementById("editCustomerEmail")?.value.trim();
  const mobile = document.getElementById("editCustomerMobile")?.value.trim();
  const address = document.getElementById("editCustomerAddress")?.value.trim();

  if (!id) return;
  if (!name) {
    alert("Enter the customer name.");
    return;
  }

  const payload = {
    name,
    email,
    phone: mobile,
    contact: mobile || email || "",
    address,
    updatedAt: new Date()
  };

  try {
    await updateDoc(doc(db, "customers", id), payload);
    window.closeCustomerEditor();
  } catch (error) {
    reportWriteError("Update customer", error);
  }
};

/* DELETE CUSTOMER */
window.deleteCustomer = async (id) => {
  if (!confirm("Delete this customer?")) return;
  try {
    await deleteDoc(doc(db, "customers", id));
  } catch (error) {
    reportWriteError("Delete customer", error);
  }
};

/* DELETE PRODUCT (PIN PROTECTED) */
window.deleteProduct = async (id) => {

  const pin = prompt("Enter Admin PIN to delete product:");

  if (pin !== "25464091") {
    alert("Invalid PIN. Product not deleted.");
    return;
  }

  if (!confirm("Delete this product permanently?")) return;

  try {
    const productSnapshot = (inventoryCache || []).find(p => p.id === id) || null;
    await deleteDoc(doc(db, "inventory", id));
    if (productSnapshot && typeof imageManager?.handleProductDeleted === "function") {
      await imageManager.handleProductDeleted(productSnapshot);
    }
    alert("Product deleted successfully");
  } catch (error) {
    reportWriteError("Delete product", error);
  }
};

/* QUANTITY STEPPER */
window.stepQty = (id, step) => {
  const qtyInput = document.getElementById("qty-" + id);
  let val = Number(qtyInput.value) + step;
  if (val < 1) val = 1;
  qtyInput.value = val;
};

window.generatePDF = function () {

  if (!currentLedgerData || currentLedgerData.length === 0) {
    alert("No data available to generate PDF.");
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  let y = 20;

  // 🔷 HEADER
  doc.setFillColor(43, 104, 126);
  doc.rect(0, 0, 210, 30, "F");

  doc.setTextColor(255, 255, 255);
  doc.setFontSize(22);
  doc.text("INVOICE", 15, 20);

  doc.setFontSize(12);
  doc.text("Gulati Traders", 150, 15);
  doc.text("Shiamgir", 150, 20);
  doc.text("Phone: xxx", 150, 25);

  doc.setTextColor(0, 0, 0);

  y = 40;

  doc.setFontSize(12);
  doc.text("Invoice No: " + Math.floor(Math.random() * 100000), 15, y);
  doc.text("Date: " + new Date().toLocaleDateString("en-GB"), 150, y);

  y += 10;

  doc.text("Bill To:", 15, y);
  y += 6;
  doc.text(currentCustomerName, 15, y);

  y += 15;

  // 🔷 TABLE HEADER
  doc.setFillColor(230, 230, 230);
  doc.rect(10, y - 5, 190, 8, "F");

  doc.setFontSize(11);
  doc.text("Date", 12, y);
  doc.text("Item", 40, y);
  doc.text("Qty", 120, y);
  doc.text("Rate", 140, y);
  doc.text("Amount", 165, y);

  y += 10;

  // let creditTotal = 0;
  // let paymentTotal = 0;

const breakdown = computeBillBreakdown(
  currentLedgerData.map(d => ({
    date: d.rawDate,
    paymentType: d.type,
    amount: d.amount,
    status: "active",
    qty: d.qty,
    product: d.product,
    dateLabel: d.date
  })),
  `pdf:${currentCustomerId}`
);

const { pendingBalance: previousBalance, currentCharges: currentBillTotal, advanceApplied: advanceCurrent, netOutstanding: netBalance, currentCreditItems } = breakdown;

currentCreditItems.forEach((item) => {
  const rate = item.qty > 0 ? item.amount / item.qty : 0;
  const dateStr = item.dateLabel
    || (item.date ? new Date(item.date.seconds * 1000).toLocaleDateString("en-GB") : "");

  doc.text(dateStr, 12, y);
  doc.text((item.product || "").substring(0, 25), 40, y);
  doc.text(String(item.qty), 120, y);
  doc.text("Rs " + rate.toFixed(2), 140, y);
  doc.text("Rs " + item.amount.toFixed(2), 165, y);

  y += 8;
});

y += 10;
doc.line(110, y - 5, 195, y - 5);
doc.setFontSize(11);

doc.text("Current Bill Total:", 120, y);
  doc.text("₹ " + currentBillTotal.toFixed(2), 165, y);
  y += 8;

  if (advanceCurrent > 0) {
    doc.text("Advance :", 120, y);
    doc.text("₹ -" + advanceCurrent.toFixed(2), 165, y);
    y += 8;
  }

  doc.line(120, y - 2, 195, y - 2);
  y += 8;
  doc.setFontSize(13);

  const adjustedBillPdf = netBalance > 0 ? netBalance : 0;
  const advanceBalancePdf = netBalance < 0 ? Math.abs(netBalance) : 0;

  doc.text("Current Bill:", 120, y);
  doc.text("₹ " + adjustedBillPdf.toFixed(2), 165, y);
  y += 8;

  doc.text("Advance Balance:", 120, y);
  doc.text("₹ " + advanceBalancePdf.toFixed(2), 165, y);
y += 20;
// 🔷 FOOTER
doc.setFillColor(43, 104, 126);
doc.rect(0, 280, 210, 15, "F");

doc.setTextColor(255, 255, 255);
doc.setFontSize(10);
doc.text("Thank you for your business!", 70, 290);

doc.save(currentCustomerName + "_Invoice.pdf");
};

window.generateFullLedgerPDF = function () {
  if (!currentLedgerData || currentLedgerData.length === 0) {
    alert("No data available to generate Ledger.");
    return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  let y = 20;

  // Header
  doc.setFillColor(43, 104, 126);
  doc.rect(0, 0, 210, 30, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(22);
  doc.text("FULL CUSTOMER LEDGER", 15, 20);
  doc.setFontSize(12);
  doc.text("Gulati Traders", 150, 15);
  doc.text("Shiamgir", 150, 20);
  doc.setTextColor(0, 0, 0);

  y = 40;
  doc.setFontSize(12);
  doc.text("Ledger For: " + currentCustomerName, 15, y);
  doc.text("Date: " + new Date().toLocaleDateString("en-GB"), 150, y);
  
  y += 15;
  
  // Table Header
  doc.setFillColor(230, 230, 230);
  doc.rect(10, y - 5, 190, 8, "F");
  doc.setFontSize(11);
  doc.text("Date", 12, y);
  doc.text("Item / Description", 40, y);
  doc.text("Type", 110, y);
  doc.text("Qty", 140, y);
  doc.text("Amount", 165, y);
  y += 10;

  let totalOutstanding = 0;
  
  currentLedgerData.sort((a, b) => a.rawDate.seconds - b.rawDate.seconds);
  currentLedgerData.forEach((item) => {
    doc.text(item.date, 12, y);
    doc.text(item.product.substring(0, 25), 40, y);

    if (item.type === "credit") {
      doc.text("Purchase", 110, y);
      doc.text(String(item.qty), 140, y);
      doc.text("₹ " + item.amount.toFixed(2), 165, y);
      totalOutstanding += item.amount;
    } else {
      doc.text("Payment", 110, y);
      doc.text("-", 140, y);
      doc.setTextColor(0, 128, 0);
      doc.text("₹ -" + item.amount.toFixed(2), 165, y);
      doc.setTextColor(0, 0, 0);
      totalOutstanding -= item.amount;
    }
    y += 8;

    // Handle page breaks
    if (y > 270) {
      doc.addPage();
      y = 20;
    }
  });

  y += 10;
  doc.line(110, y - 5, 195, y - 5);
  doc.setFontSize(13);
  
  const adjustedBillLedger = totalOutstanding > 0 ? totalOutstanding : 0;
  const advanceBalanceLedger = totalOutstanding < 0 ? Math.abs(totalOutstanding) : 0;

  doc.text("Current Bill:", 120, y);
  doc.text("₹ " + adjustedBillLedger.toFixed(2), 165, y);
  y += 8;

  doc.text("Advance Balance:", 120, y);
  doc.text("₹ " + advanceBalanceLedger.toFixed(2), 165, y);

  doc.save(currentCustomerName + "_Full_Ledger.pdf");
};

window.addPayment = async function () {

  const amountInput = prompt("Enter amount received from customer:");
  const amount = Number(amountInput);

  if (isNaN(amount) || amount <= 0) {
    alert("Invalid amount");
    return;
  }

  const ledgerRef = collection(db, "customers", currentCustomerId, "ledger");

  await addDoc(ledgerRef, {
    product: "Payment Received",
    qty: 0,
    amount: amount,
    paymentType: "advance",
    date: new Date(),
    status: "active"
  });

  alert("Payment recorded successfully");

};
// Attach Add Payment button event
const paymentBtn = document.getElementById("addPaymentBtn");

if (paymentBtn) {
  paymentBtn.addEventListener("click", async () => {
    await window.addPayment();
  });
}

function normalizeCustomerName(name, email) {
  const trimmedName = String(name || '').trim();
  const trimmedEmail = String(email || '').trim();

  if (trimmedName && trimmedName !== trimmedEmail && !trimmedName.includes('@')) {
    return trimmedName;
  }

  if (trimmedEmail) {
    const localPart = trimmedEmail.split('@')[0]?.trim();
    return localPart || 'Customer';
  }

  return trimmedName || 'Customer';
}

function normalizeOrderStatus(status) {
  const value = String(status || "").trim().toLowerCase();
  if (!value || value === "new" || value === "pending") return "pending";
  return value;
}

function formatOrderStatus(status) {
  const value = normalizeOrderStatus(status);
  return value
    .split("_")
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatOrderDate(value) {
  if (!value) return "N/A";

  if (value && typeof value.toDate === "function") {
    return value.toDate().toLocaleString();
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return "N/A";
  }

  return parsed.toLocaleString();
}

function formatCurrency(value) {
  return `₹ ${Number(value || 0).toFixed(2)}`;
}

function getSessionOrders() {
  try {
    const raw = sessionStorage.getItem("shop_session_test_orders");
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn("Unable to read fallback session orders:", error);
    return [];
  }
}

function getOrderTime(order) {
  const source = order.timestamp || order.createdAt || order.updatedAt;

  if (source && typeof source.toDate === "function") {
    return source.toDate().getTime();
  }

  if (source && typeof source === "object" && source.seconds !== undefined) {
    return new Date(source.seconds * 1000).getTime();
  }

  const parsed = new Date(source);
  return Number.isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

function syncSessionOrderStatus(orderId, status, extra = {}) {
  try {
    const raw = sessionStorage.getItem("shop_session_test_orders");
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    let changed = false;
    const updated = parsed.map(o => {
      if ((o.orderId || o.id) === orderId) {
        changed = true;
        return { ...o, orderStatus: status, ...extra };
      }
      return o;
    });
    if (changed) {
      sessionStorage.setItem("shop_session_test_orders", JSON.stringify(updated));
    }
  } catch {
    // Ignore sessionStorage sync errors
  }
}

const optimisticOrderStatus = new Map();

function orderCacheKey(orderOrId) {
  if (orderOrId && typeof orderOrId === "object") {
    return String(orderOrId.orderId || orderOrId.id || "");
  }
  return String(orderOrId || "");
}

function findCachedOrder(orderKey) {
  const key = String(orderKey || "");
  return (window.ordersCache || []).find(item => orderCacheKey(item) === key) || null;
}

function applyOptimisticOrderStatus(orderKey, status) {
  const key = String(orderKey || "");
  if (!key) return;
  optimisticOrderStatus.set(key, status);
  const order = findCachedOrder(key);
  if (order) order.orderStatus = status;
  syncSessionOrderStatus(key, status);
  syncOrdersUiAfterMutation();
}

function revertOptimisticOrderStatus(orderKey, previousStatus) {
  const key = String(orderKey || "");
  optimisticOrderStatus.delete(key);
  const order = findCachedOrder(key);
  if (order) order.orderStatus = previousStatus;
  syncSessionOrderStatus(key, previousStatus);
  syncOrdersUiAfterMutation();
}

function reconcileOptimisticStatuses(orders) {
  if (!optimisticOrderStatus.size) return orders;
  orders.forEach(order => {
    const key = orderCacheKey(order);
    if (!key || !optimisticOrderStatus.has(key)) return;
    const wantedRaw = optimisticOrderStatus.get(key);
    const wanted = normalizeOrderStatus(wantedRaw);
    const live = normalizeOrderStatus(order.orderStatus);
    if (live === wanted) {
      optimisticOrderStatus.delete(key);
      return;
    }
    if (live === "pending" && wanted !== "pending") {
      order.orderStatus = wantedRaw;
      return;
    }
    optimisticOrderStatus.delete(key);
  });
  return orders;
}

function mergeOrders(firestoreOrders = []) {
  const fallbackOrders = getSessionOrders();
  const deduped = new Map();

  // Seed with local fallback orders first, then let authoritative Firestore orders overwrite them
  const addOrder = (order) => {
    const key = order.orderId || order.id || `${order.customer?.contact || "customer"}-${getOrderTime(order)}`;
    deduped.set(key, {
      ...order,
      orderId: order.orderId || order.id || key,
      id: order.id || order.orderId || key,
      orderStatus: order.orderStatus || "new",
      customer: order.customer || {},
      items: Array.isArray(order.items) ? order.items : [],
      pricing: order.pricing || {}
    });
  };

  fallbackOrders.forEach(addOrder);
  firestoreOrders.forEach(addOrder);

  return Array.from(deduped.values()).sort((a, b) => getOrderTime(b) - getOrderTime(a));
}

window.closeOrderModal = function () {
  const modal = document.getElementById("orderDetailsModal");
  if (modal) modal.style.display = "none";
};

async function restoreInventoryForOrder(order) {
  if (!order || !Array.isArray(order.items) || !order.items.length) return;

  const inventorySnap = await getDocs(collection(db, "inventory"));
  const inventoryMap = new Map();

  inventorySnap.forEach(docSnap => {
    const data = docSnap.data() || {};
    inventoryMap.set(docSnap.id, { id: docSnap.id, ...data });
    inventoryMap.set(String(data.name || '').trim().toLowerCase(), { id: docSnap.id, ...data });
  });

  for (const item of order.items) {
    const quantity = Number(item.quantity || 0);
    if (quantity <= 0) continue;

    const inventoryItem = item.productId ? inventoryMap.get(item.productId) : null;
    const fallbackMatch = inventoryItem || inventoryMap.get(String(item.name || '').trim().toLowerCase());
    if (!fallbackMatch) continue;

    const inventoryRef = doc(db, "inventory", fallbackMatch.id);
    const snapshot = await getDoc(inventoryRef);
    if (!snapshot.exists()) continue;

    const currentStock = Number(snapshot.data()?.stock || 0);
    await updateDoc(inventoryRef, {
      stock: currentStock + quantity,
      updatedAt: new Date()
    });
  }
}

window.acceptOrder = async function (orderId) {
  const order = window.ordersCache.find(item => (item.orderId || item.id) === orderId);
  if (!order) return;

  const currentStatus = normalizeOrderStatus(order.orderStatus);
  if (currentStatus === "accepted" && order.inventoryDeducted === true) {
    alert("This order has already been accepted and inventory has been deducted.");
    return;
  }

  const previousStatus = order.orderStatus;
  const statusKey = order.orderId || order.id;
  applyOptimisticOrderStatus(statusKey, "accepted");

  try {
    const customer = order.customer || {};
    const customerName = normalizeCustomerName(customer.name, customer.email);
    const customerPhone = customer.contact || "";
    const customerEmail = customer.email || "";
    const customerAddress = customer.deliveryAddress || customer.address || "";

    const customerSnap = await getDocs(collection(db, "customers"));
    let targetCustomerId = null;

    customerSnap.forEach(docSnap => {
      const data = docSnap.data() || {};
      const matchesPhone = customerPhone && data.contact === customerPhone;
      const matchesEmail = customerEmail && data.email === customerEmail;
      if (matchesPhone || matchesEmail) {
        targetCustomerId = docSnap.id;
      }
    });

    const inventorySnap = await getDocs(collection(db, "inventory"));
    const inventoryMap = new Map();

    inventorySnap.forEach(docSnap => {
      const data = docSnap.data() || {};
      const record = { id: docSnap.id, ...data };
      inventoryMap.set(docSnap.id, record);
      const cleanName = String(data.name || "").trim().toLowerCase();
      if (cleanName) {
        inventoryMap.set(cleanName, record);
      }
    });

    const itemsToDeduct = new Map();
    const missingItems = [];

    for (const item of (Array.isArray(order.items) ? order.items : [])) {
      const quantity = Number(item.quantity || 0);
      if (quantity <= 0) continue;

      const matched = (item.productId ? inventoryMap.get(item.productId) : null) ||
                      inventoryMap.get(String(item.name || "").trim().toLowerCase());

      if (!matched) {
        missingItems.push(item.name || item.productId || "Unknown product");
        continue;
      }

      if (itemsToDeduct.has(matched.id)) {
        itemsToDeduct.get(matched.id).quantity += quantity;
      } else {
        itemsToDeduct.set(matched.id, {
          id: matched.id,
          ref: doc(db, "inventory", matched.id),
          name: matched.name || item.name || "Product",
          quantity: quantity
        });
      }
    }

    if (missingItems.length > 0) {
      revertOptimisticOrderStatus(statusKey, previousStatus);
      alert(`Cannot accept order: Product(s) not found in inventory (${missingItems.join(", ")}).`);
      return;
    }

    await runTransaction(db, async transaction => {
      // 1. Read phase: Order doc check
      const orderRef = order.id ? doc(db, "orders", order.id) : null;
      if (orderRef) {
        const orderDocSnap = await transaction.get(orderRef);
        if (orderDocSnap.exists()) {
          const liveOrder = orderDocSnap.data() || {};
          if (liveOrder.inventoryDeducted === true) {
            throw new Error("ORDER_ALREADY_DEDUCTED");
          }
        }
      }

      // 2. Read phase: Existing customer doc
      const customerRef = targetCustomerId
        ? doc(db, "customers", targetCustomerId)
        : doc(collection(db, "customers"));

      if (targetCustomerId) {
        await transaction.get(customerRef);
      }

      // 3. Read phase: Live stock check for all products
      const stockUpdates = [];
      for (const item of itemsToDeduct.values()) {
        const invSnap = await transaction.get(item.ref);
        if (!invSnap.exists()) {
          throw new Error(`Product "${item.name}" no longer exists in inventory.`);
        }
        const currentStock = Number(invSnap.data()?.stock || 0);
        if (currentStock < item.quantity) {
          throw new Error(`Insufficient stock for "${item.name}". Available: ${currentStock}, Required: ${item.quantity}`);
        }
        stockUpdates.push({
          ref: item.ref,
          newStock: currentStock - item.quantity
        });
      }

      // 4. Write phase: Deduct inventory stock
      for (const update of stockUpdates) {
        transaction.update(update.ref, {
          stock: update.newStock,
          updatedAt: new Date()
        });
      }

      // 5. Write phase: Create or update customer profile
      if (targetCustomerId) {
        transaction.update(customerRef, {
          name: customerName,
          contact: customerPhone,
          email: customerEmail,
          address: customerAddress,
          updatedAt: new Date()
        });
      } else {
        transaction.set(customerRef, {
          name: customerName,
          contact: customerPhone,
          email: customerEmail,
          address: customerAddress,
          createdAt: new Date(),
          source: "accepted_order"
        });
      }

      // 6. Write phase: Mark order accepted and inventoryDeducted: true
      if (orderRef) {
        transaction.update(orderRef, {
          orderStatus: "accepted",
          inventoryDeducted: true,
          acceptedAt: new Date(),
          acceptedBy: "admin",
          updatedAt: new Date()
        });
      }
    });

    order.orderStatus = "accepted";
    order.inventoryDeducted = true;
    syncSessionOrderStatus(order.orderId || order.id, "accepted", { inventoryDeducted: true });
    syncOrdersUiAfterMutation();
    alert("Order accepted and inventory deducted successfully.");
  } catch (error) {
    if (error.message === "ORDER_ALREADY_DEDUCTED") {
      order.orderStatus = "accepted";
      order.inventoryDeducted = true;
      syncSessionOrderStatus(order.orderId || order.id, "accepted", { inventoryDeducted: true });
      syncOrdersUiAfterMutation();
      alert("This order has already been accepted and inventory was deducted.");
    } else if (error.message && error.message.includes("Insufficient stock")) {
      revertOptimisticOrderStatus(statusKey, previousStatus);
      alert(`Cannot accept order: ${error.message}`);
    } else {
      revertOptimisticOrderStatus(statusKey, previousStatus);
      console.error("Failed to accept order:", error);
      alert(`Unable to accept this order: ${error.message || error}`);
    }
  }
};

window.rejectOrder = async function (orderId) {
  const order = window.ordersCache.find(item => (item.orderId || item.id) === orderId);
  if (!order) return;

  const orderLabel = order.orderId || order.id || "this order";
  const confirmed = window.confirm(
    `Mark ${orderLabel} as rejected? It will stay in Firestore with a rejected status and appear in the rejected log.`
  );
  if (!confirmed) return;

  const previousStatus = order.orderStatus;
  const statusKey = order.orderId || order.id;
  applyOptimisticOrderStatus(statusKey, "rejected");

  try {
    if (order.id) {
      const currentStatus = normalizeOrderStatus(order.orderStatus);
      if (currentStatus === "accepted" && order.inventoryDeducted !== false) {
        await restoreInventoryForOrder(order);
      }

      await updateDoc(doc(db, "orders", order.id), {
        orderStatus: "rejected",
        inventoryDeducted: false,
        rejectedAt: new Date(),
        rejectedBy: "admin",
        updatedAt: new Date()
      });
      order.orderStatus = "rejected";
      order.inventoryDeducted = false;
      syncSessionOrderStatus(order.orderId || order.id, "rejected", { inventoryDeducted: false });
      syncOrdersUiAfterMutation();
      alert("Order marked as rejected and inventory restored if it had already been reduced.");
    } else {
      order.orderStatus = "rejected";
      order.inventoryDeducted = false;
      syncSessionOrderStatus(order.orderId || order.id, "rejected", { inventoryDeducted: false });
      syncOrdersUiAfterMutation();
      alert("This local order was only marked as rejected in the admin view.");
    }
  } catch (error) {
    revertOptimisticOrderStatus(statusKey, previousStatus);
    console.error("Failed to reject order:", error);
    alert("Unable to update this order status to rejected.");
  }
};

window.removeOrder = function (orderId) {
  window.rejectOrder(orderId);
};

window.ordersCache = [];

window.showOrderDetails = function (orderId) {
  const order = window.ordersCache.find(item => (item.orderId || item.id) === orderId);

  if (!order) return;

  const modal = document.getElementById("orderDetailsModal");
  const content = document.getElementById("orderDetailsContent");
  if (!modal || !content) return;

  const statusLabel = formatOrderStatus(order.orderStatus);
  const itemRows = (order.items || []).map(item => `
    <tr>
      <td>${escapeHtml(item.name || "Product")}</td>
      <td>${escapeHtml(item.quantity || 0)}</td>
      <td>${formatCurrency(item.unitPrice || 0)}</td>
      <td>${formatCurrency(item.itemTotal || 0)}</td>
    </tr>
  `).join("") || '<tr><td colspan="4">No items</td></tr>';

  const displayCustomerName = normalizeCustomerName(order.customer?.name, order.customer?.email);
  document.getElementById("orderModalTitle").textContent = `${order.orderId} • ${statusLabel}`;
  content.innerHTML = `
    <div class="details-grid">
      <div class="detail-box">
        <h4>Customer</h4>
        <div>${escapeHtml(displayCustomerName)}</div>
      </div>
      <div class="detail-box">
        <h4>Contact</h4>
        <div>${escapeHtml(order.customer?.contact || "N/A")}</div>
      </div>
      <div class="detail-box">
        <h4>Placed</h4>
        <div>${escapeHtml(formatOrderDate(order.timestamp || order.createdAt || order.updatedAt))}</div>
      </div>
      <div class="detail-box">
        <h4>Status</h4>
        <div>${escapeHtml(statusLabel)}</div>
      </div>
    </div>

    <div class="detail-box" style="margin-bottom: 16px;">
      <h4>Delivery Address</h4>
      <div>${escapeHtml(order.customer?.deliveryAddress || "No address provided")}</div>
    </div>
    ${order.customer?.location ? (() => {
      const cDist = typeof order.customer.location.distanceKm === "number" ? order.customer.location.distanceKm : parseFloat(order.customer.location.distanceKm);
      const maxR = (typeof currentActiveShopSettings !== "undefined" && currentActiveShopSettings.radiusKm) || 5;
      const isOutOfZone = !isNaN(cDist) && cDist > maxR;
      const bg = isOutOfZone ? "#fef2f2" : "#f0fdf4";
      const border = isOutOfZone ? "#fecaca" : "#bbf7d0";
      const color = isOutOfZone ? "#991b1b" : "#166534";
      const title = isOutOfZone ? "⚠️ Delivery Boundary Warning" : "Verified GPS Distance";
      const label = isOutOfZone
        ? "⚠️ Out of Delivery Area (" + escapeHtml(cDist) + " km vs max " + maxR + " km)"
        : "📍 " + escapeHtml(cDist) + " km away from shop (Within Zone)";
      return `
    <div class="detail-box" style="margin-bottom: 16px; background: ${bg}; border: 1px solid ${border};">
      <h4 style="color: ${color};">${title}</h4>
      <div style="font-weight: 700; color: ${color};">${label}</div>
      <div style="font-size: 12px; color: ${isOutOfZone ? '#b91c1c' : '#15803d'}; margin-top: 3px;">Coords: ${escapeHtml(order.customer.location.lat?.toFixed ? order.customer.location.lat.toFixed(4) : order.customer.location.lat)}, ${escapeHtml(order.customer.location.lng?.toFixed ? order.customer.location.lng.toFixed(4) : order.customer.location.lng)}</div>
    </div>`;
    })() : ""}


    <table class="rows-table">
      <thead>
        <tr>
          <th>Item</th>
          <th>Qty</th>
          <th>Rate</th>
          <th>Amount</th>
        </tr>
      </thead>
      <tbody>${itemRows}</tbody>
    </table>

    <div class="amount-total">
      Total: ${formatCurrency(order.pricing?.grandTotal || 0)}
    </div>
  `;

  modal.style.display = "block";
};

let activeOrdersRenderer = null;
let activeOrdersErrorHandler = null;
let activeOrdersMessageHandler = null;

const adminNotifController = createAdminNotificationsController({
  escapeHtml,
  inlineArg,
  formatOrderDate,
  formatCurrency,
  normalizeCustomerName,
  onAcceptOrder: (orderKey) => window.acceptOrder(orderKey),
  onRejectOrder: (orderKey) => window.rejectOrder(orderKey),
});

function syncOrdersUiAfterMutation() {
  adminNotifController.updateOrders(window.ordersCache);
  if (typeof activeOrdersRenderer === "function") {
    activeOrdersRenderer(window.ordersCache);
  }
}

function initOrdersPage() {
  const pendingTableBody = document.getElementById("pendingOrdersTableBody");
  const acceptedTableBody = document.getElementById("acceptedOrdersTableBody");
  const rejectedTableBody = document.getElementById("rejectedOrdersTableBody");
  const tabButtons = document.querySelectorAll(".tab-btn");

  if (!pendingTableBody || !acceptedTableBody || !rejectedTableBody) return;

  const switchTab = (targetId) => {
    const containers = document.querySelectorAll(".table-container");
    containers.forEach(container => {
      container.classList.toggle("active", container.id === targetId);
    });

    tabButtons.forEach(button => {
      button.classList.toggle("active", button.dataset.target === targetId);
    });
  };

  tabButtons.forEach(button => {
    button.addEventListener("click", () => switchTab(button.dataset.target));
  });

  const renderOrderRows = (orders, tableBody, statusFilter) => {
    const filteredOrders = orders.filter(order => normalizeOrderStatus(order.orderStatus) === statusFilter);

    if (filteredOrders.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="7" style="text-align: center; padding: 24px; color: #64748b;">
            No ${escapeHtml(statusFilter)} orders in the log.
          </td>
        </tr>
      `;
      return;
    }

    tableBody.innerHTML = filteredOrders.map(order => {
      const status = formatOrderStatus(order.orderStatus);
      const displayCustomerName = normalizeCustomerName(order.customer?.name, order.customer?.email);
      const statusColor = {
        "Pending": "#e0f2fe",
        "Accepted": "#dcfce7",
        "Rejected": "#fee2e2"
      };

      const textColor = {
        "Pending": "#075985",
        "Accepted": "#166534",
        "Rejected": "#991b1b"
      };

      const style = `background:${statusColor[status] || '#e2e8f0'}; color:${textColor[status] || '#334155'};`;
      const orderKey = order.orderId || order.id;
      const isAccepted = normalizeOrderStatus(order.orderStatus) === "accepted";
      const isRejected = normalizeOrderStatus(order.orderStatus) === "rejected";

      return `
        <tr>
          <td>${escapeHtml(orderKey)}</td>
          <td>${escapeHtml(displayCustomerName)}</td>
          <td>${escapeHtml(order.customer?.contact || "N/A")}</td>
          <td>${escapeHtml(formatOrderDate(order.timestamp || order.createdAt || order.updatedAt))}</td>
          <td><span class="status-pill" style="${style}">${escapeHtml(status)}</span></td>
          <td>${formatCurrency(order.pricing?.grandTotal || 0)}</td>
          <td>
            <button class="action-btn" onclick="showOrderDetails(${inlineArg(orderKey)})">View</button>
            ${statusFilter === "pending" ? `
              <button class="action-btn" onclick="acceptOrder(${inlineArg(orderKey)})" ${isAccepted ? 'disabled' : ''}>Accept</button>
              <button class="action-btn delete" onclick="rejectOrder(${inlineArg(orderKey)})" ${isRejected ? 'disabled' : ''}>Reject</button>
            ` : ""}
          </td>
        </tr>
      `;
    }).join("");
  };

  const renderOrders = (orders) => {
    window.ordersCache = orders;
    renderOrderRows(orders, pendingTableBody, "pending");
    renderOrderRows(orders, acceptedTableBody, "accepted");
    renderOrderRows(orders, rejectedTableBody, "rejected");
  };

  const orderTables = [pendingTableBody, acceptedTableBody, rejectedTableBody];
  const showOrdersMessage = (message, color = "#64748b") => {
    orderTables.forEach(tableBody => {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 7;
      cell.style.cssText = `text-align:center;padding:24px;color:${color};`;
      cell.textContent = message;
      row.appendChild(cell);
      tableBody.replaceChildren(row);
    });
  };

  activeOrdersRenderer = renderOrders;
  activeOrdersMessageHandler = showOrdersMessage;
  activeOrdersErrorHandler = (error) => {
    showOrdersMessage(
      `Unable to load orders (${error.code || "unknown Firestore error"}). Check Firestore rules and the selected database.`,
      "#b91c1c"
    );
  };

  renderOrders(mergeOrders([]));
}

if (document.getElementById("pendingOrdersTableBody")) {
  initOrdersPage();
}

function initSharedAdminOrdersListener() {
  if (!document.querySelector("header nav")) return;

  const normalizeExistingOrderNames = async (orders) => {
    const updates = orders
      .filter(order => !!order.id && String(order.customer?.email || '').trim())
      .map(async order => {
        try {
          const matchingCustomer = await getCustomerProfileByEmail(order.customer?.email || '');
          const customerName = matchingCustomer?.name || normalizeCustomerName(order.customer?.name, order.customer?.email);
          const currentName = String(order.customer?.name || '').trim();

          if (!matchingCustomer && currentName === customerName) return;
          if (matchingCustomer && currentName === customerName) return;

          await updateDoc(doc(db, 'orders', order.id), {
            customer: {
              ...(order.customer || {}),
              name: customerName
            },
            updatedAt: new Date()
          });
        } catch (error) {
          console.warn('Order customer name sync skipped:', error);
        }
      });

    if (updates.length) {
      await Promise.allSettled(updates);
    }
  };

  let unsubscribeOrders = null;
  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (unsubscribeOrders) {
      unsubscribeOrders();
      unsubscribeOrders = null;
    }

    if (!user) {
      window.ordersCache = mergeOrders([]);
      adminNotifController.updateOrders(window.ordersCache);
      activeOrdersMessageHandler?.("Sign in to load orders.");
      return;
    }

    unsubscribeOrders = onSnapshot(collection(db, "orders"), (snapshot) => {
      const firestoreOrders = snapshot.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
      const merged = reconcileOptimisticStatuses(mergeOrders(firestoreOrders));
      window.ordersCache = merged;
      adminNotifController.updateOrders(merged);
      activeOrdersRenderer?.(merged);

      if (document.getElementById("pendingOrdersTableBody")) {
        normalizeExistingOrderNames(firestoreOrders).catch(() => {});
      }
    }, (error) => {
      console.error("Orders snapshot failed:", error);
      activeOrdersErrorHandler?.(error);
    });
  });

  window.addEventListener("pagehide", () => {
    unsubscribeAuth();
    if (unsubscribeOrders) unsubscribeOrders();
    adminNotifController.destroy();
  }, { once: true });
}

initSharedAdminOrdersListener();

/* ================= SHOP LOCATION & GEOFENCE SETTINGS ================= */
const DEFAULT_SHOP_LAT = parseFloat(window.__ENV__?.VITE_SHOP_LAT) || 28.6139;
const DEFAULT_SHOP_LNG = parseFloat(window.__ENV__?.VITE_SHOP_LNG) || 77.2090;
const DEFAULT_SHOP_RADIUS = parseFloat(window.__ENV__?.VITE_DELIVERY_RADIUS_KM) || 5;

let currentActiveShopSettings = {
  lat: DEFAULT_SHOP_LAT,
  lng: DEFAULT_SHOP_LNG,
  radiusKm: DEFAULT_SHOP_RADIUS,
  address: "Shop Physical Store"
};

let unsubscribeShopSettings = null;
function initShopLocationSettings() {
  const shopLatInput = document.getElementById("shopLat");
  const shopLngInput = document.getElementById("shopLng");
  const shopRadiusInput = document.getElementById("shopRadius");
  const shopAddressInput = document.getElementById("shopAddress");
  const statusEl = document.getElementById("shopLocationStatus");
  if (!shopLatInput && !shopRadiusInput) return;
  const shopDocRef = doc(db, "settings", "shop");
  unsubscribeShopSettings = onSnapshot(shopDocRef, (docSnap) => {
    if (docSnap.exists()) {
      const data = docSnap.data();
      currentActiveShopSettings = {
        lat: typeof data.lat === "number" ? data.lat : DEFAULT_SHOP_LAT,
        lng: typeof data.lng === "number" ? data.lng : DEFAULT_SHOP_LNG,
        radiusKm: typeof data.radiusKm === "number" ? data.radiusKm : DEFAULT_SHOP_RADIUS,
        address: data.address || ""
      };
      if (shopLatInput && data.lat !== undefined) shopLatInput.value = data.lat;
      if (shopLngInput && data.lng !== undefined) shopLngInput.value = data.lng;
      if (shopRadiusInput && data.radiusKm !== undefined) shopRadiusInput.value = data.radiusKm;
      if (shopAddressInput && data.address !== undefined) shopAddressInput.value = data.address;
      if (statusEl) {
        statusEl.style.color = "#16a34a";
        statusEl.textContent = "📍 Active boundary: " + (data.radiusKm || DEFAULT_SHOP_RADIUS) + " km around (" + data.lat + ", " + data.lng + ")";
        const badge = document.getElementById("activeBoundaryBadge");
        if (badge) badge.textContent = "Active: " + (data.radiusKm || DEFAULT_SHOP_RADIUS) + " km radius";
      }
    } else {
      if (shopLatInput && !shopLatInput.value) shopLatInput.value = DEFAULT_SHOP_LAT;
      if (shopLngInput && !shopLngInput.value) shopLngInput.value = DEFAULT_SHOP_LNG;
      if (shopRadiusInput && !shopRadiusInput.value) shopRadiusInput.value = DEFAULT_SHOP_RADIUS;
      if (statusEl) {
        statusEl.style.color = "#152932";
        statusEl.textContent = "📍 Using default location (" + DEFAULT_SHOP_LAT + ", " + DEFAULT_SHOP_LNG + ", " + DEFAULT_SHOP_RADIUS + " km). Save to update.";
      }
    }
  }, (err) => {
    console.warn("Unable to load shop location settings:", err);
  });

  // Automatically autofill address when user enters or edits both latitude and longitude
  let coordDebounceTimer = null;
  const handleCoordInput = () => {
    clearTimeout(coordDebounceTimer);
    coordDebounceTimer = setTimeout(() => {
      const latVal = parseFloat(shopLatInput?.value);
      const lngVal = parseFloat(shopLngInput?.value);
      if (!isNaN(latVal) && !isNaN(lngVal) && latVal >= -90 && latVal <= 90 && lngVal >= -180 && lngVal <= 180) {
        window.reverseGeocodeAdminCoords(latVal, lngVal, false);
      }
    }, 600);
  };
  shopLatInput?.addEventListener("change", handleCoordInput);
  shopLngInput?.addEventListener("change", handleCoordInput);
}

window.reverseGeocodeAdminCoords = async function (customLat, customLng, showAlert = true) {
  const addressInput = document.getElementById("shopAddress");
  const latInput = document.getElementById("shopLat");
  const lngInput = document.getElementById("shopLng");
  const statusEl = document.getElementById("shopLocationStatus");

  const lat = customLat !== undefined ? parseFloat(customLat) : parseFloat(latInput?.value);
  const lng = customLng !== undefined ? parseFloat(customLng) : parseFloat(lngInput?.value);

  if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    if (showAlert) alert("Please enter valid numerical latitude (-90 to 90) and longitude (-180 to 180).");
    return;
  }

  if (statusEl) {
    statusEl.style.color = "#0284c7";
    statusEl.textContent = "🔍 Resolving address from coordinates (" + lat + ", " + lng + ")...";
  }

  const cacheKey = "rev_" + Number(lat).toFixed(4).replace(/\./g, "p") + "_" + Number(lng).toFixed(4).replace(/\./g, "p");

  try {
    let resolvedAddress = null;

    // 1. Query Mapbox if token configured
    const token = window.__ENV__?.VITE_MAPBOX_TOKEN;
    if (token) {
      try {
        const resp = await fetch(
          "https://api.mapbox.com/geocoding/v5/mapbox.places/" +
            lng +
            "," +
            lat +
            ".json?access_token=" +
            token +
            "&limit=1"
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data.features && data.features.length > 0) {
            resolvedAddress = data.features[0].place_name;
          }
        }
      } catch (err) {
        console.warn("Mapbox reverse geocode error:", err);
      }
    }

    // 2. Fallback to Nominatim
    if (!resolvedAddress) {
      const resp = await fetch(
        "https://nominatim.openstreetmap.org/reverse?format=json&lat=" +
          lat +
          "&lon=" +
          lng +
          "&zoom=18&addressdetails=1",
        {
          headers: {
            Accept: "application/json"
          }
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.display_name) {
          resolvedAddress = data.display_name;
        }
      }
    }

    if (!resolvedAddress) {
      resolvedAddress = lat.toFixed(5) + ", " + lng.toFixed(5);
    }

    if (addressInput) {
      addressInput.value = resolvedAddress;
    }

    if (statusEl) {
      statusEl.style.color = "#16a34a";
      statusEl.textContent = "📍 Address autofilled: " + resolvedAddress;
    }
  } catch (err) {
    console.error("Reverse geocode failed:", err);
    if (statusEl) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = "❌ Could not autofill address: " + err.message;
    }
  }
};

window.geocodeAdminAddress = async function () {
  const addressInput = document.getElementById("shopAddress");
  const latInput = document.getElementById("shopLat");
  const lngInput = document.getElementById("shopLng");
  const statusEl = document.getElementById("shopLocationStatus");
  const address = addressInput?.value?.trim();
  if (!address) {
    alert("Please enter a shop address or landmark to locate.");
    return;
  }
  if (statusEl) {
    statusEl.style.color = "#0284c7";
    statusEl.textContent = "🔍 Geocoding shop address...";
  }

  let hash = 0;
  for (let i = 0; i < address.length; i++) {
    hash = (hash << 5) - hash + address.charCodeAt(i);
    hash |= 0;
  }
  const safePrefix = address.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 24).replace(/^_+|_+$/g, "") || "geo";
  const cacheKey = "fwd_" + safePrefix + "_" + Math.abs(hash).toString(36);

  try {
    let resolved = null;

    // 1. Query Mapbox if token configured
    const token = window.__ENV__?.VITE_MAPBOX_TOKEN;
    if (token) {
      try {
        const resp = await fetch(
          "https://api.mapbox.com/geocoding/v5/mapbox.places/" +
            encodeURIComponent(address) +
            ".json?access_token=" +
            token +
            "&limit=1"
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data.features && data.features.length > 0) {
            resolved = {
              lat: data.features[0].center[1],
              lng: data.features[0].center[0],
              address: data.features[0].place_name,
            };
          }
        }
      } catch (err) {
        console.warn("Mapbox lookup error:", err);
      }
    }

    // 3. Fallback to Nominatim
    if (!resolved) {
      const resp = await fetch(
        "https://nominatim.openstreetmap.org/search?format=json&q=" +
          encodeURIComponent(address) +
          "&limit=1"
      );
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data) && data.length > 0) {
          resolved = {
            lat: parseFloat(data[0].lat),
            lng: parseFloat(data[0].lon),
            address: data[0].display_name,
          };
        }
      }
    }

    if (!resolved || isNaN(resolved.lat) || isNaN(resolved.lng)) {
      throw new Error("No coordinates found for the given address.");
    }

    const latRounded = Math.round(resolved.lat * 100000) / 100000;
    const lngRounded = Math.round(resolved.lng * 100000) / 100000;
    if (latInput) latInput.value = latRounded;
    if (lngInput) lngInput.value = lngRounded;
    if (addressInput && resolved.address) addressInput.value = resolved.address;

    if (statusEl) {
      statusEl.style.color = "#16a34a";
      statusEl.textContent = "✅ Address located: (" + latRounded + ", " + lngRounded + ")";
    }
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = "❌ Geocode Error: " + err.message;
    }
  }
};

window.detectAdminGPS = function () {
  const statusEl = document.getElementById("shopLocationStatus");
  if (!navigator.geolocation) {
    alert("Geolocation is not supported by your browser.");
    return;
  }
  if (statusEl) {
    statusEl.style.color = "#0284c7";
    statusEl.textContent = "📡 Detecting device GPS coordinates...";
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = Math.round(pos.coords.latitude * 100000) / 100000;
      const lng = Math.round(pos.coords.longitude * 100000) / 100000;
      const latEl = document.getElementById("shopLat");
      const lngEl = document.getElementById("shopLng");
      if (latEl) latEl.value = lat;
      if (lngEl) lngEl.value = lng;
      if (statusEl) {
        statusEl.style.color = "#16a34a";
        statusEl.textContent = "✅ GPS coordinates detected: " + lat + ", " + lng + ". Autofilling address...";
      }
      // Automatically autofill shop address from detected coordinates
      window.reverseGeocodeAdminCoords(lat, lng, false);
    },
    (err) => {
      if (statusEl) {
        statusEl.style.color = "#dc2626";
        statusEl.textContent = "❌ GPS Error: " + err.message;
      }
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

window.saveShopLocation = async function () {
  const statusEl = document.getElementById("shopLocationStatus");
  let lat = parseFloat(document.getElementById("shopLat")?.value);
  let lng = parseFloat(document.getElementById("shopLng")?.value);
  let radiusKm = parseFloat(document.getElementById("shopRadius")?.value);
  const address = document.getElementById("shopAddress")?.value?.trim() || "";

  // If radius is not specified or invalid, default to DEFAULT_SHOP_RADIUS (5 km)
  if (isNaN(radiusKm) || radiusKm <= 0) {
    radiusKm = DEFAULT_SHOP_RADIUS || 5;
    const radiusInput = document.getElementById("shopRadius");
    if (radiusInput) radiusInput.value = radiusKm;
  }

  // If coordinates are missing or not numbers but an address was entered, auto-locate address first
  if ((isNaN(lat) || isNaN(lng)) && address) {
    if (statusEl) {
      statusEl.style.color = "#0284c7";
      statusEl.textContent = "🔍 Locating address coordinates before saving...";
    }
    await window.geocodeAdminAddress();
    lat = parseFloat(document.getElementById("shopLat")?.value);
    lng = parseFloat(document.getElementById("shopLng")?.value);
  }

  if (isNaN(lat) || isNaN(lng)) {
    if (statusEl) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = "❌ Please enter a shop address or numerical coordinates.";
    }
    alert("Please enter a shop address to locate or enter valid numerical coordinates.");
    return;
  }

  // Verify admin session before writing to Firestore
  if (!auth.currentUser) {
    const msg = "You are not logged in. Please open login.html and sign in with the admin email (" + ADMIN_EMAIL + ") for this database.";
    if (statusEl) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = "❌ " + msg;
    }
    alert(msg);
    return;
  }

  if (statusEl) {
    statusEl.style.color = "#0284c7";
    statusEl.textContent = "💾 Saving shop boundary settings...";
  }
  try {
    const shopDocRef = doc(db, "settings", "shop");
    await setDoc(shopDocRef, {
      lat,
      lng,
      radiusKm,
      address,
      updatedAt: new Date().toISOString(),
      updatedBy: auth.currentUser?.email || ADMIN_EMAIL
    }, { merge: true });
    if (statusEl) {
      statusEl.style.color = "#16a34a";
      statusEl.textContent = "✅ Shop location & " + radiusKm + " km delivery boundary saved successfully!";
    }
  } catch (err) {
    console.error("Save shop location failed:", err);
    const currentUserEmail = auth.currentUser?.email || "none (unauthenticated)";
    let friendlyMsg = err.message;

    if (err.code === "permission-denied" || err.message?.includes("insufficient permissions")) {
      friendlyMsg = "Missing permissions. Signed in as '" + currentUserEmail + "'. Ensure you are logged in as '" + ADMIN_EMAIL + "' and that your Firestore Security Rules in Firebase Console allow writes to /settings/shop.";
    }

    if (statusEl) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = "❌ Failed to save: " + friendlyMsg;
    }
    alert("Save Shop Location failed: " + friendlyMsg);
  }
};

if (document.getElementById("shopLat") || document.getElementById("shopRadius")) {
  initShopLocationSettings();
}
