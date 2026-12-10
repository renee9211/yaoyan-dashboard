// app.js (Static-site friendly, imports ONLY from ./firebase.js)
console.log("✅ app.js loaded");

import {
  db,
  watchAuth,
  loginWithGoogle,
  logout,
  getUserAccess,
  hasPermission,
  ensureUserDoc,
  handleRedirectResult
} from "./firebase.js";
import { logAction } from "./audit.js";
import { subscribeCollection, createRenderScheduler } from "./data-store.js";
import {
  bindUiControlMemory,
  forgetUiControls,
  rememberedTab,
  rememberTab,
  restoreUiControls
} from "./ui-state.js?v=phase3-v14-1";
import {
  confirmedQuotationForProject,
  latestConfirmedChangeOrders,
  latestQuotationForProject,
  projectQuotationNumber,
  signedQuotationAmount
} from "./relation-utils.js?v=phase3-v14";
import {
  normalizeTaxMode,
  taxedToUntaxed,
  projectRevenueUntaxed,
  projectTotalTaxed,
  expenseUntaxed,
  isCapitalExpense,
  createFinanceCalculator
} from "./finance-calculations.js?v=phase3-v14";

import {
  collection, doc, addDoc, updateDoc, deleteDoc,
  query, serverTimestamp, getDocs, writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";

/* =========================================================
   0) Helpers
========================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $all = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function downloadCsv(filename, headers, rows) {
  const csv = [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const source = String(text || "").replace(/^\ufeff/, "");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += char;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows.filter(values => values.some(value => String(value).trim()));
}

function csvRecords(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map(value => String(value).trim());
  return rows.slice(1).map((values, index) => ({
    __line: index + 2,
    ...Object.fromEntries(headers.map((header, column) => [header, String(values[column] ?? "").trim()]))
  }));
}
function pad2(n) { return String(n).padStart(2, "0"); }
function toISODate(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }

function statusLabel(v) {
  const map = {
    planning: "規劃中",
    confirmed: "已成案",
    executing: "執行中",
    closed: "已結案",
    lost: "流標 / 未成案"
  };
  return map[v] || v || "";
}

function isGoogleCalendarProject(project) {
  return project?.calendarSource === "google_calendar";
}

function calendarSyncLabel(project) {
  if (!isGoogleCalendarProject(project)) return "";
  return project?.calendarSyncStatus === "cancelled" ? "行事曆已刪除" : "Google Calendar";
}

const PROJECT_STATUSES = ["planning", "confirmed", "executing", "closed", "lost"];
const PROJECTS_PER_PAGE = 20;
const EQUIPMENT_PER_PAGE = 20;

function parseIntSafe(v) {
  if (v === "" || v === null || v === undefined) return 0;
  const n = Number(String(v).replace(/,/g, "").trim());
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.trunc(n));
}

function formatMoney(n) {
  if (n === "" || n === null || n === undefined) return "";
  const num = Number(String(n).replace(/,/g, "").trim());
  if (Number.isNaN(num)) return "";
  return num.toLocaleString("zh-TW");
}

/* =========================================================
   1) Tax mode (含稅/未稅) + Revenue(未稅) 計算
========================================================= */
function toUntaxedFromTaxed(taxedInt) {
  return taxedToUntaxed(taxedInt);
}

function getTaxModeFromProject(p) { return normalizeTaxMode(p?.quoteTaxMode); }
function getTaxModeFromForm() { return normalizeTaxMode(dom.projectQuoteTaxMode()?.value); }

function getRevenueUntaxed(p) {
  return projectRevenueUntaxed(p);
}

function getProjectTotalTaxed(p) {
  return projectTotalTaxed(p);
}

function financeCalculator() {
  return createFinanceCalculator(state);
}

function getReceiptRows(payment) {
  return financeCalculator().receiptRows(payment);
}

function getPaymentReceived(payment) {
  return financeCalculator().receivedForPayment(payment);
}

function getProjectPaymentSummary(projectId, projectTotalTaxed = 0) {
  const project = state.projects.find(item => item.id === projectId)
    || { id: projectId, quote: projectTotalTaxed, quoteTaxMode: "taxed" };
  return financeCalculator().projectPaymentSummary(project);
}

function getProjectExpenses(projectId) {
  return financeCalculator().projectExpenses(projectId);
}

function getExpenseUntaxed(expense) {
  return expenseUntaxed(expense);
}

function getCompanyExpenseUntaxed(expense) {
  return expenseUntaxed(expense);
}

function isCompanyCapitalExpense(expense) {
  return isCapitalExpense(expense);
}

function getProjectExternalCost(project) {
  return financeCalculator().projectExternalCost(project);
}

function equipmentDailyDepreciation(equipment) {
  const purchasePrice = parseIntSafe(equipment?.unitPurchasePrice);
  const residualValue = parseIntSafe(equipment?.residualValue);
  const years = Math.max(0, Number(equipment?.depreciationYears) || 0);
  const annualUsageDays = Math.max(0, Number(equipment?.annualUsageDays) || 0);
  if (!purchasePrice || !years || !annualUsageDays || residualValue >= purchasePrice) return null;
  return Math.round((purchasePrice - residualValue) / years / annualUsageDays);
}

function inclusiveProjectDays(project) {
  const start = new Date(`${project?.startDate || ""}T00:00:00`);
  const end = new Date(`${project?.endDate || ""}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 1;
  return Math.floor((end - start) / 86400000) + 1;
}

function projectEquipmentCostEstimate(project) {
  const used = (Array.isArray(project?.equipmentsUsed) ? project.equipmentsUsed : []).filter(item => item?.name && parseIntSafe(item.qty));
  const days = inclusiveProjectDays(project);
  let amount = 0;
  let configured = 0;
  used.forEach(item => {
    const equipment = equipmentForUsage(item);
    const daily = equipmentDailyDepreciation(equipment);
    if (daily === null) return;
    configured += 1;
    amount += daily * parseIntSafe(item.qty) * days;
  });
  return { amount, configured, total: used.length, days };
}

function syncRevenueFromQuoteToInput() {
  const quote = parseIntSafe(dom.projectQuote()?.value);
  const mode = getTaxModeFromForm();

  const untaxed = quote
    ? (mode === "taxed" ? toUntaxedFromTaxed(quote) : quote)
    : 0;

  if (dom.projectRevenue()) dom.projectRevenue().value = quote ? formatMoney(untaxed) : "";
}

function bindMoneyAutoFormat(inputEl) {
  if (!inputEl) return;
  inputEl.addEventListener("blur", () => {
    const n = parseIntSafe(inputEl.value);
    inputEl.value = n ? formatMoney(n) : "";
  });
}

/* =========================================================
   2) DOM
========================================================= */
const dom = {
  todayLabel: () => $("#todayLabel"),
  topbarRight: () =>
    document.querySelector(".topbar-right") ||
    document.querySelector(".topbar") ||
    document.body,

  tabButtons: () => $all(".tab-button"),
  tabPanels: () => $all(".tab-panel"),

  projectForm: () => $("#project-form"),
  projectReset: () => $("#projectReset"),
  projectOpenCreate: () => $("#projectOpenCreate"),
  projectDrawer: () => $("#projectDrawer"),
  projectDrawerTitle: () => $("#projectDrawerTitle"),
  projectDrawerClose: () => $("#projectDrawerClose"),

  projectId: () => $("#projectId"),
  projectCustomerId: () => $("#projectCustomerId"),
  projectName: () => $("#projectName"),
  projectClient: () => $("#projectClient"),
  projectLocation: () => $("#projectLocation"),
  projectStart: () => $("#projectStart"),
  projectEnd: () => $("#projectEnd"),
  projectStatus: () => $("#projectStatus"),
  projectCalendarNotice: () => $("#projectCalendarNotice"),

  projectQuote: () => $("#projectQuote"),
  projectQuoteTaxMode: () => $("#projectQuoteTaxMode"),
  projectRevenue: () => $("#projectRevenue"),
  projectCost: () => $("#projectCost"),
  projectNote: () => $("#projectNote"),

  equipUsageBody: () => $("#equipUsageBody"),
  addEquipUsage: () => $("#addEquipUsage"),
  equipUsageCount: () => $("#equipUsageCount"),
  projectSearch: () => $("#projectSearch"),
  projectMonthFilter: () => $("#projectMonthFilter"),
  projectStatusFilter: () => $("#projectStatusFilter"),
  projectClearFilters: () => $("#projectClearFilters"),
  projectSortBy: () => $("#projectSortBy"),
  projectTableBody: () => $("#projectTableBody"),
  projectResultCount: () => $("#projectResultCount"),
  projectPagination: () => $("#projectPagination"),
  projectBatchBar: () => $("#projectBatchBar"),
  projectBatchCount: () => $("#projectBatchCount"),
  projectBatchStatus: () => $("#projectBatchStatus"),
  projectBatchApply: () => $("#projectBatchApply"),
  projectBatchClear: () => $("#projectBatchClear"),
  projectSelectAll: () => $("#projectSelectAll"),

  equipmentForm: () => $("#equipment-form"),
  equipmentReset: () => $("#equipmentReset"),
  equipmentOpenCreate: () => $("#equipmentOpenCreate"),
  equipmentDrawer: () => $("#equipmentDrawer"),
  equipmentDrawerTitle: () => $("#equipmentDrawerTitle"),
  equipmentDrawerClose: () => $("#equipmentDrawerClose"),
  equipmentId: () => $("#equipmentId"),
  equipmentName: () => $("#equipmentName"),
  equipmentCategory: () => $("#equipmentCategory"),
  equipmentQty: () => $("#equipmentQty"),
  equipmentNote: () => $("#equipmentNote"),
  equipmentPurchasePrice: () => $("#equipmentPurchasePrice"),
  equipmentAcquisitionDate: () => $("#equipmentAcquisitionDate"),
  equipmentDepreciationYears: () => $("#equipmentDepreciationYears"),
  equipmentResidualValue: () => $("#equipmentResidualValue"),
  equipmentAnnualUsageDays: () => $("#equipmentAnnualUsageDays"),
  equipmentSearch: () => $("#equipmentSearch"),
  equipmentExportCsv: () => $("#equipmentExportCsv"),
  equipmentImportCsv: () => $("#equipmentImportCsv"),
  equipmentImportFile: () => $("#equipmentImportFile"),
  equipmentTableBody: () => $("#equipmentTableBody"),
  equipmentResultCount: () => $("#equipmentResultCount"),
  equipmentPagination: () => $("#equipmentPagination"),

  calendarMonth: () => $("#calendarMonth"),
  calendarGrid: () => $("#calendarGrid"),
  calendarHint: () => $("#calendarHint"),
  calendarLegend: () => $("#calendarLegend"),
  calendarViewButtons: () => $all("[data-calendar-view]"),

  reportMonth: () => $("#reportMonth"),
  exportCsv: () => $("#exportCsv"),
  reportTableBody: () => $("#reportTableBody"),
  reportTotalRevenue: () => $("#reportTotalRevenue"),
  reportTotalCost: () => $("#reportTotalCost"),
  reportTotalProfit: () => $("#reportTotalProfit"),
  reportTotalInvoiced: () => $("#reportTotalInvoiced"),
  reportTotalUnbilled: () => $("#reportTotalUnbilled"),
  reportTotalReceived: () => $("#reportTotalReceived"),
  reportTotalReceivable: () => $("#reportTotalReceivable"),
  reportTotalOutstanding: () => $("#reportTotalOutstanding"),
  reportCompanyOperatingExpense: () => $("#reportCompanyOperatingExpense"),
  reportCompanyCapitalExpense: () => $("#reportCompanyCapitalExpense"),
  reportOperatingBalance: () => $("#reportOperatingBalance"),

  // KPI (左大右小)
  kpiMonthRevenue: () => $("#kpiMonthRevenue"),
  kpiMonthProfit: () => $("#kpiMonthProfit"),
  kpiConfirmedQuote: () => $("#kpiConfirmedQuote"),
  kpiReceivedAmount: () => $("#kpiReceivedAmount"),
  kpiClosedRevenue: () => $("#kpiClosedRevenue"),
  kpiMonthProjects: () => $("#kpiMonthProjects"),

  overuseModal: () => $("#overuseModal"),
  overuseModalTitle: () => $("#overuseModalTitle"),
  overuseModalBody: () => $("#overuseModalBody"),
  overuseModalClose: () => $("#overuseModalClose")
};

/* =========================================================
   3) Firestore Collections
========================================================= */
const projectsCol = collection(db, "projects");
const equipmentCol = collection(db, "equipment");
const paymentsCol = collection(db, "payments");
const receiptsCol = collection(db, "receipts");
const quotationsCol = collection(db, "quotations");
const expensesCol = collection(db, "expenses");
const companyExpensesCol = collection(db, "companyExpenses");

/* =========================================================
   4) State
========================================================= */
let currentUser = null;
let currentRole = null;
let currentAccess = null;
let realtimeUnsubscribers = [];
let state = { projects: [], customers: [], equipments: [], payments: [], receipts: [], quotations: [], quotationItems: [], expenses: [], companyExpenses: [] };
let selectedProjectStatus = "all";
const selectedProjectIds = new Set();
let projectCurrentPage = 1;
let equipmentCurrentPage = 1;
let equipmentSort = { key: "name", direction: "asc" };
let projectFormDirty = false;
let equipmentFormDirty = false;
let equipmentDrawerReturnFocus = null;
const openProjectIds = new Set();
const CALENDAR_VIEW_STORAGE_KEY = "yaoyan-calendar-view";
let calendarView = (() => {
  try {
    return localStorage.getItem(CALENDAR_VIEW_STORAGE_KEY) === "projects" ? "projects" : "equipment";
  } catch (_) {
    return "equipment";
  }
})();

/* =========================================================
   5) Auth UI
========================================================= */
let authEls = { btn: null, rolePill: null, who: null };

function ensureAuthUI() {
  let host = dom.topbarRight();

  if (!document.querySelector(".topbar-right")) {
    let floating = document.getElementById("auth-fallback");
    if (!floating) {
      floating = document.createElement("div");
      floating.id = "auth-fallback";
      floating.style.position = "fixed";
      floating.style.top = "12px";
      floating.style.right = "12px";
      floating.style.zIndex = "9999";
      document.body.appendChild(floating);
    }
    host = floating;
  }

  if (!host) return;
  if (authEls.btn && authEls.rolePill && authEls.who) return;

  const wrap = document.createElement("div");
  wrap.style.display = "inline-flex";
  wrap.style.flexDirection = "column";
  wrap.style.alignItems = "flex-end";
  wrap.style.gap = "6px";

  const row = document.createElement("div");
  row.style.display = "inline-flex";
  row.style.alignItems = "center";
  row.style.gap = "8px";
  row.style.justifyContent = "flex-end";

  const rolePill = document.createElement("span");
  rolePill.className = "tag";
  rolePill.textContent = "未登入";

  const btn = document.createElement("button");
  btn.className = "btn ghost small";
  btn.type = "button";
  btn.textContent = "Google 登入";

  const who = document.createElement("div");
  who.style.fontSize = "12px";
  who.style.color = "#6b7280";
  who.textContent = "";

  row.appendChild(rolePill);
  row.appendChild(btn);
  wrap.appendChild(row);
  wrap.appendChild(who);

  const existing = Array.from(host.childNodes);
  host.innerHTML = "";
  host.appendChild(wrap);
  existing.forEach(n => host.appendChild(n));

  authEls = { btn, rolePill, who };

  btn.addEventListener("click", async () => {
    try {
      if (currentUser) await logout();
      else await loginWithGoogle();
    } catch (e) {
      console.error(e);
      alert("登入/登出失敗，請看 Console");
    }
  });
}

function updateAuthUI() {
  ensureAuthUI();
  if (!authEls.btn) return;

  if (!currentUser) {
    authEls.rolePill.textContent = "未登入";
    authEls.who.textContent = "請先登入（admin/editor 才能新增）";
    authEls.btn.textContent = "Google 登入";
  } else {
    const approved = currentAccess?.approved === true;
    authEls.rolePill.textContent = approved ? (currentRole || "viewer").toUpperCase() : "待核准";
    authEls.who.textContent = approved
      ? (currentUser.email || "(unknown)")
      : `${currentUser.email || "(unknown)"}｜請聯絡 admin 核准`;
    authEls.btn.textContent = "登出";
  }

  const approvalGate = $("#approvalGate");
  if (approvalGate) approvalGate.classList.toggle("hidden", !currentUser || currentAccess?.approved === true);

  const createBtn = dom.projectOpenCreate();
  if (createBtn) {
    createBtn.disabled = !canCreateProject();
    createBtn.title = canCreateProject() ? "新增專案" : "目前沒有新增專案權限";
  }
  const equipmentCreate = dom.equipmentOpenCreate();
  if (equipmentCreate) {
    equipmentCreate.disabled = !canCreateEquipment();
    equipmentCreate.title = canCreateEquipment() ? "新增設備" : "目前沒有新增設備權限";
  }
  const equipmentImport = dom.equipmentImportCsv();
  if (equipmentImport) {
    const allowed = canCreateEquipment() || canUpdateEquipment();
    equipmentImport.disabled = !allowed;
    equipmentImport.title = allowed ? "匯入設備與常用報價 CSV" : "目前沒有新增或編輯設備權限";
  }
}

/* =========================================================
   6) Permissions
========================================================= */
function canCreateProject() { return hasPermission(currentAccess, "createProjects"); }
function canUpdateProject() { return hasPermission(currentAccess, "editProjects"); }
function canCreateEquipment() { return hasPermission(currentAccess, "createEquipment"); }
function canUpdateEquipment() { return hasPermission(currentAccess, "editEquipment"); }
function canManageCatalog() { return hasPermission(currentAccess, "manageCatalog"); }
function canManageQuotations() { return hasPermission(currentAccess, "manageQuotations"); }
function canDelete() { return currentRole === "admin"; }

/* =========================================================
   7) Segmented Toggle (報價模式) - UI sync
========================================================= */
function setupQuoteTaxModeSegmented() {
  const seg = document.querySelector('[data-seg="quoteTaxMode"]');
  const sel = dom.projectQuoteTaxMode();
  if (!seg || !sel) return;

  function renderSegState() {
    const v = sel.value || "taxed";
    seg.querySelectorAll("button[data-value]").forEach(b => {
      b.classList.toggle("active", b.dataset.value === v);
    });
  }

  renderSegState();

  seg.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-value]");
    if (!btn) return;
    sel.value = btn.dataset.value;
    renderSegState();
    syncRevenueFromQuoteToInput();
  });

  sel.addEventListener("change", () => {
    renderSegState();
    syncRevenueFromQuoteToInput();
  });

  setupQuoteTaxModeSegmented.render = renderSegState;
}

/* =========================================================
   8) Customer / equipment relationship helpers
========================================================= */
function customerForProject(project) {
  if (!project) return null;
  if (project.customerId) {
    const linked = state.customers.find(customer => customer.id === project.customerId);
    if (linked) return linked;
  }
  const client = String(project.client || "").trim().toLocaleLowerCase("zh-Hant");
  return client ? state.customers.find(customer => String(customer.name || "").trim().toLocaleLowerCase("zh-Hant") === client) || null : null;
}

function projectClientName(project) {
  return customerForProject(project)?.name || project?.client || "";
}

function refreshProjectCustomerOptions() {
  const list = $("#projectCustomerOptions");
  if (!list) return;
  list.innerHTML = state.customers
    .filter(customer => customer.name)
    .sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-Hant"))
    .map(customer => `<option value="${escapeHtml(customer.name)}"></option>`)
    .join("");
}

function syncProjectCustomerSelection() {
  const input = dom.projectClient();
  const idInput = dom.projectCustomerId();
  if (!input || !idInput) return;
  const name = input.value.trim().toLocaleLowerCase("zh-Hant");
  const customer = state.customers.find(item => String(item.name || "").trim().toLocaleLowerCase("zh-Hant") === name);
  idInput.value = customer?.id || "";
}

function equipmentForUsage(item) {
  if (!item) return null;
  if (item.equipmentId) {
    const linked = state.equipments.find(equipment => equipment.id === item.equipmentId);
    if (linked) return linked;
  }
  const name = String(item.name || "").trim();
  return name ? state.equipments.find(equipment => String(equipment.name || "").trim() === name) || null : null;
}

function equipmentUsageName(item) {
  return equipmentForUsage(item)?.name || item?.name || "";
}

function buildEquipNameSelect(item = {}) {
  const sel = document.createElement("select");
  sel.className = "select equip-name";

  const opt0 = document.createElement("option");
  opt0.value = "";
  opt0.textContent = "請選擇設備";
  sel.appendChild(opt0);

  const linked = equipmentForUsage(item);
  const legacyName = String(item?.name || "").trim();
  const selectedValue = linked?.id || (legacyName ? `legacy:${legacyName}` : "");

  if (legacyName && !linked) {
    const optMissing = document.createElement("option");
    optMissing.value = selectedValue;
    optMissing.textContent = `${legacyName}（已刪除）`;
    sel.appendChild(optMissing);
  }

  const groups = new Map();
  (state.equipments || [])
    .filter(equipment => String(equipment?.name || "").trim())
    .sort((a, b) => String(a.category || "未分類").localeCompare(String(b.category || "未分類"), "zh-Hant") || String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant"))
    .forEach(equipment => {
      const category = String(equipment.category || "未分類").trim() || "未分類";
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(equipment);
    });
  groups.forEach((equipments, category) => {
    const group = document.createElement("optgroup");
    group.label = category;
    equipments.forEach(equipment => {
      const opt = document.createElement("option");
      opt.value = equipment.id;
      opt.textContent = equipment.name;
      group.appendChild(opt);
    });
    sel.appendChild(group);
  });

  sel.value = selectedValue || "";
  return sel;
}

function refreshEquipUsageDropdowns() {
  const body = dom.equipUsageBody();
  if (!body) return;

  const rows = $all(".equip-usage-row", body);
  rows.forEach(r => {
    const currentNameEl = r.querySelector(".equip-name");
    if (!currentNameEl) return;

    const currentValue = (currentNameEl.value || "").trim();
    const currentEquipment = state.equipments.find(equipment => equipment.id === currentValue);
    const legacyName = currentValue.startsWith("legacy:") ? currentValue.slice(7) : currentNameEl.selectedOptions?.[0]?.textContent || "";
    const newSel = buildEquipNameSelect(currentEquipment ? { equipmentId: currentEquipment.id, name: currentEquipment.name } : { name: legacyName.replace(/（已刪除）$/, "") });
    currentNameEl.replaceWith(newSel);
  });
}

/* =========================================================
   9) Equip usage rows (dynamic, max 10)
========================================================= */
function updateEquipUsageControls() {
  const count = $all(".equip-usage-row", dom.equipUsageBody()).length;
  if (dom.equipUsageCount()) dom.equipUsageCount().textContent = `${count} / 10`;
  if (dom.addEquipUsage()) dom.addEquipUsage().disabled = count >= 10;
}

function addEquipUsageRow(item = {}) {
  const body = dom.equipUsageBody();
  if (!body || $all(".equip-usage-row", body).length >= 10) return;

  const row = document.createElement("div");
  row.className = "equip-usage-row";

  const nameSel = buildEquipNameSelect(item);
  const qtyInput = document.createElement("input");
  qtyInput.className = "equip-qty";
  qtyInput.type = "number";
  qtyInput.min = "0";
  qtyInput.step = "1";
  qtyInput.placeholder = "數量";
  qtyInput.value = String(item?.qty ?? "");

  const removeBtn = document.createElement("button");
  removeBtn.className = "remove-equip-row";
  removeBtn.type = "button";
  removeBtn.dataset.act = "remove-equip-row";
  removeBtn.setAttribute("aria-label", "移除設備");
  removeBtn.textContent = "✕";

  row.appendChild(nameSel);
  row.appendChild(qtyInput);
  row.appendChild(removeBtn);
  body.appendChild(row);
  updateEquipUsageControls();
}

function renderEquipUsageRows(project = null) {
  const body = dom.equipUsageBody();
  if (!body) return;

  body.innerHTML = "";
  const used = Array.isArray(project?.equipmentsUsed) ? project.equipmentsUsed : [];
  (used.length ? used.slice(0, 10) : [{}]).forEach(addEquipUsageRow);
  updateEquipUsageControls();
}

function readEquipUsageRows() {
  const body = dom.equipUsageBody();
  if (!body) return [];

  const rows = $all(".equip-usage-row", body);
  const result = [];

  rows.forEach(r => {
    const selection = (r.querySelector(".equip-name")?.value || "").trim();
    const qtyRaw = r.querySelector(".equip-qty")?.value ?? "";
    const qty = Math.max(0, Math.trunc(Number(qtyRaw) || 0));
    if (!selection) return;
    if (selection.startsWith("legacy:")) {
      result.push({ equipmentId: "", name: selection.slice(7), qty });
      return;
    }
    const equipment = state.equipments.find(item => item.id === selection);
    if (equipment) result.push({ equipmentId: equipment.id, name: equipment.name || "", qty });
  });

  return result;
}

/* =========================================================
   10) Forms
========================================================= */
function resetProjectForm() {
  dom.projectId() && (dom.projectId().value = "");
  dom.projectCustomerId() && (dom.projectCustomerId().value = "");
  dom.projectName() && (dom.projectName().value = "");
  dom.projectClient() && (dom.projectClient().value = "");
  dom.projectLocation() && (dom.projectLocation().value = "");
  dom.projectStart() && (dom.projectStart().value = "");
  dom.projectEnd() && (dom.projectEnd().value = "");
  dom.projectStatus() && (dom.projectStatus().value = "planning");

  dom.projectQuote() && (dom.projectQuote().value = "");
  dom.projectQuoteTaxMode() && (dom.projectQuoteTaxMode().value = "taxed");
  dom.projectCost() && (dom.projectCost().value = "");
  dom.projectRevenue() && (dom.projectRevenue().value = "");
  dom.projectNote() && (dom.projectNote().value = "");

  renderEquipUsageRows(null);

  syncRevenueFromQuoteToInput();
  setupQuoteTaxModeSegmented.render?.();
  projectFormDirty = false;
  setCalendarManagedFields(false);
}

function setCalendarManagedFields(isManaged, isCancelled = false) {
  [dom.projectName(), dom.projectLocation(), dom.projectStart(), dom.projectEnd()].forEach(field => {
    if (!field) return;
    field.readOnly = Boolean(isManaged);
    field.classList.toggle("calendar-managed-field", Boolean(isManaged));
    field.title = isManaged ? "此欄位由 Google 日曆管理，請回 Google 日曆修改" : "";
  });
  if (dom.projectCalendarNotice()) {
    dom.projectCalendarNotice().classList.toggle("hidden", !isManaged);
    dom.projectCalendarNotice().textContent = isManaged
      ? `${isCancelled ? "此活動已從 Google 日曆刪除；" : ""}專案名稱、地點與日期由 Google 日曆管理，請回日曆修改。Dashboard 只管理客戶、案況、設備與財務資料。`
      : "";
  }
}

function fillProjectForm(p) {
  dom.projectId().value = p.id;
  const linkedCustomer = customerForProject(p);
  dom.projectCustomerId().value = linkedCustomer?.id || p.customerId || "";
  dom.projectName().value = p.name ?? "";
  dom.projectClient().value = linkedCustomer?.name || p.client || "";
  dom.projectLocation().value = p.location ?? "";
  dom.projectStart().value = p.startDate ?? "";
  dom.projectEnd().value = p.endDate ?? "";
  dom.projectStatus().value = p.status ?? "planning";

  dom.projectQuote().value = formatMoney(parseIntSafe(p.quote)) || "";
  dom.projectQuoteTaxMode().value = getTaxModeFromProject(p);
  dom.projectCost().value = formatMoney(parseIntSafe(p.cost)) || "";
  dom.projectNote().value = p.note ?? "";

  renderEquipUsageRows(p);

  syncRevenueFromQuoteToInput();
  setupQuoteTaxModeSegmented.render?.();
  setCalendarManagedFields(isGoogleCalendarProject(p), p.calendarSyncStatus === "cancelled");
  projectFormDirty = false;
}

function openProjectDrawer(project = null, { duplicate = false } = {}) {
  if (!project && !canCreateProject()) return alert("你目前沒有新增專案權限");

  if (project) fillProjectForm(project);
  else resetProjectForm();

  if (duplicate) {
    dom.projectId().value = "";
    dom.projectName().value = `${project.name || "未命名專案"}（複製）`;
    setCalendarManagedFields(false);
  }

  dom.projectDrawerTitle().textContent = project && !duplicate ? "編輯專案" : "新增專案";
  dom.projectDrawer().classList.remove("hidden");
  dom.projectDrawer().setAttribute("aria-hidden", "false");
  document.body.classList.add("drawer-open");
  projectFormDirty = false;
  setTimeout(() => dom.projectName()?.focus(), 80);
}

function closeProjectDrawer({ force = false } = {}) {
  if (!force && projectFormDirty && !confirm("表單尚未儲存，確定要關閉嗎？")) return false;
  dom.projectDrawer()?.classList.add("hidden");
  dom.projectDrawer()?.setAttribute("aria-hidden", "true");
  document.body.classList.remove("drawer-open");
  resetProjectForm();
  return true;
}

function resetEquipmentForm() {
  dom.equipmentId() && (dom.equipmentId().value = "");
  dom.equipmentName() && (dom.equipmentName().value = "");
  dom.equipmentCategory() && (dom.equipmentCategory().value = "");
  dom.equipmentQty() && (dom.equipmentQty().value = "");
  dom.equipmentNote() && (dom.equipmentNote().value = "");
  dom.equipmentPurchasePrice() && (dom.equipmentPurchasePrice().value = "");
  dom.equipmentAcquisitionDate() && (dom.equipmentAcquisitionDate().value = "");
  dom.equipmentDepreciationYears() && (dom.equipmentDepreciationYears().value = "6");
  dom.equipmentResidualValue() && (dom.equipmentResidualValue().value = "");
  dom.equipmentAnnualUsageDays() && (dom.equipmentAnnualUsageDays().value = "");
}

function fillEquipmentForm(e) {
  dom.equipmentId().value = e.id;
  dom.equipmentName().value = e.name ?? "";
  dom.equipmentCategory().value = e.category ?? "";
  dom.equipmentQty().value = Number(e.qty ?? 0) || 0;
  dom.equipmentNote().value = e.note ?? "";
  dom.equipmentPurchasePrice().value = formatMoney(parseIntSafe(e.unitPurchasePrice)) || "";
  dom.equipmentAcquisitionDate().value = e.acquisitionDate || "";
  dom.equipmentDepreciationYears().value = Number(e.depreciationYears) || 6;
  dom.equipmentResidualValue().value = formatMoney(parseIntSafe(e.residualValue)) || "";
  dom.equipmentAnnualUsageDays().value = Number(e.annualUsageDays) || "";
}

function openEquipmentDrawer(equipment = null) {
  if (equipment) {
    if (!canUpdateEquipment()) return alert("你目前沒有編輯設備的權限");
    fillEquipmentForm(equipment);
  } else {
    if (!canCreateEquipment()) return alert("你目前沒有新增設備的權限");
    resetEquipmentForm();
  }

  equipmentDrawerReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dom.equipmentDrawerTitle().textContent = equipment ? "編輯設備" : "新增設備";
  dom.equipmentDrawer().classList.remove("hidden");
  dom.equipmentDrawer().setAttribute("aria-hidden", "false");
  document.body.classList.add("drawer-open");
  equipmentFormDirty = false;
  setTimeout(() => dom.equipmentName()?.focus(), 80);
}

function closeEquipmentDrawer({ force = false } = {}) {
  if (!force && equipmentFormDirty && !confirm("表單尚未儲存，確定要關閉嗎？")) return false;
  dom.equipmentDrawer()?.classList.add("hidden");
  dom.equipmentDrawer()?.setAttribute("aria-hidden", "true");
  if (!document.querySelector(".drawer:not(.hidden)")) document.body.classList.remove("drawer-open");
  resetEquipmentForm();
  equipmentFormDirty = false;
  const returnFocus = equipmentDrawerReturnFocus;
  equipmentDrawerReturnFocus = null;
  setTimeout(() => returnFocus?.focus?.(), 0);
  return true;
}

/* =========================================================
   10.5) Sync equipment rename -> projects.equipmentsUsed[].name
========================================================= */
async function syncEquipmentNameInProjects(equipmentId, oldName, newName) {
  equipmentId = String(equipmentId || "").trim();
  oldName = String(oldName || "").trim();
  newName = String(newName || "").trim();
  if (!oldName || !newName || oldName === newName) return;

  // 讀取所有專案，找到 equipmentsUsed 內 name=oldName 的就改成 newName
  const snap = await getDocs(query(projectsCol));

  for (const docSnap of snap.docs) {
    const p = docSnap.data();
    const used = Array.isArray(p.equipmentsUsed) ? p.equipmentsUsed : [];
    if (!used.length) continue;

    let changed = false;
    const updated = used.map(item => {
      if (!item) return item;
      const nm = String(item.name || "").trim();
      if (item.equipmentId === equipmentId || (!item.equipmentId && nm === oldName)) {
        changed = true;
        return { ...item, equipmentId, name: newName };
      }
      return item;
    });

    if (changed) {
      await updateDoc(doc(db, "projects", docSnap.id), {
        equipmentsUsed: updated,
        updatedAt: serverTimestamp()
      });
    }
  }
}

/* =========================================================
   11) CRUD
========================================================= */
async function upsertProjectFromForm() {
  if (!currentUser) return alert("請先登入再儲存（右上角 Google 登入）");

  const id = dom.projectId().value.trim();
  if (id) {
    if (!canUpdateProject()) return alert("你目前沒有編輯既有專案的權限");
  } else {
    if (!canCreateProject()) return alert("你目前沒有新增專案的權限");
  }

  const existingProject = id ? state.projects.find(project => project.id === id) : null;
  let name = dom.projectName().value.trim();
  syncProjectCustomerSelection();
  const customerId = dom.projectCustomerId()?.value || "";
  const customer = state.customers.find(item => item.id === customerId);
  const client = customer?.name || dom.projectClient().value.trim();
  let location = dom.projectLocation().value.trim();
  let startDate = dom.projectStart().value;
  let endDate = dom.projectEnd().value;
  const status = dom.projectStatus().value;

  if (isGoogleCalendarProject(existingProject)) {
    name = existingProject.name || name;
    location = existingProject.location || "";
    startDate = existingProject.startDate || "";
    endDate = existingProject.endDate || startDate;
  }

  const quote = parseIntSafe(dom.projectQuote().value);
  const quoteTaxMode = getTaxModeFromForm();
  const revenue = quote ? (quoteTaxMode === "taxed" ? toUntaxedFromTaxed(quote) : quote) : 0;

  const cost = parseIntSafe(dom.projectCost().value);
  const equipmentsUsed = readEquipUsageRows();
  const note = dom.projectNote().value.trim();

  if (!name) return alert("請填寫專案名稱");
  if (!startDate || !endDate) return alert("請填寫專案期間");
  if (endDate < startDate) return alert("結束日期不能早於開始日期");

  const payload = {
    name, client, customerId, location,
    startDate, endDate, status,
    quote,
    quoteTaxMode,
    revenue,
    cost,
    equipmentsUsed,
    note,
    updatedAt: serverTimestamp()
  };

  if (status === "closed" && existingProject?.status !== "closed") {
    const closeIssues = getProjectCloseIssues({ ...existingProject, ...payload, id: id || existingProject?.id || "" });
    if (closeIssues.length) {
      const checklist = closeIssues.map((issue, index) => `${index + 1}. ${issue}`).join("\n");
      if (currentRole !== "admin") {
        return alert(`目前不能結案，請先完成以下項目：\n\n${checklist}\n\n完成後再將狀態改為「已結案」。`);
      }
      const reason = prompt(`結案檢查尚有 ${closeIssues.length} 項未完成：\n\n${checklist}\n\nadmin 如需強制結案，請輸入原因；取消或留白則不結案。`);
      if (!String(reason || "").trim()) return;
      payload.forcedCloseReason = String(reason).trim();
    } else {
      payload.forcedCloseReason = "";
    }
    payload.closeCheckIssues = closeIssues;
    payload.closedAt = serverTimestamp();
    payload.closedBy = currentUser.uid;
  } else if (existingProject?.status === "closed" && status !== "closed") {
    payload.reopenedAt = serverTimestamp();
    payload.reopenedBy = currentUser.uid;
  }

  try {
    if (id) {
      await updateDoc(doc(db, "projects", id), payload);
      await logAction({ action: "update", module: "projects", targetType: "project", targetId: id, targetName: name, summary: `更新專案｜${statusLabel(status)}` });
    } else {
      const ref = await addDoc(projectsCol, { ...payload, createdAt: serverTimestamp() });
      await logAction({ action: "create", module: "projects", targetType: "project", targetId: ref.id, targetName: name, summary: `新增專案｜${statusLabel(status)}` });
    }
    projectFormDirty = false;
    closeProjectDrawer({ force: true });
  } catch (e) {
    console.error(e);
    alert("儲存失敗：權限不足或資料不符合 Firestore rules");
  }
}

async function deleteProject(projectId) {
  if (!currentUser) return alert("請先登入");
  if (!canDelete()) return alert("只有 admin 可以刪除");
  const project = state.projects.find(item => item.id === projectId);
  if (isGoogleCalendarProject(project) && project?.calendarSyncStatus !== "cancelled") {
    return alert("此專案仍連結 Google 日曆。請先從 Google 日曆刪除活動並等待同步標示為『行事曆已刪除』，否則下一次同步會重新建立。");
  }
  const dependencies = projectDeleteDependencies(projectId);
  if (dependencies.length) {
    return alert(`此專案仍有關聯資料，不能永久刪除：\n\n${dependencies.join("\n")}\n\n請保留專案並改為「流標／未成案」或「已結案」；款項、報價及支出請使用作廢保留歷史。`);
  }
  if (!confirm(`確定永久刪除「${project?.name || "這個專案"}」？此動作只允許用在完全沒有關聯資料的專案。`)) return;
  try {
    await deleteDoc(doc(db, "projects", projectId));
    await logAction({ action: "delete", module: "projects", targetType: "project", targetId: projectId, targetName: project?.name || "", summary: "永久刪除專案" });
  }
  catch (e) { console.error(e); alert("刪除失敗：請確認權限"); }
}

function projectDeleteDependencies(projectId) {
  const paymentIds = new Set(state.payments.filter(item => item.projectId === projectId).map(item => item.id));
  const counts = [
    ["報價", state.quotations.filter(item => item.projectId === projectId).length],
    ["請款／款項", paymentIds.size],
    ["收款", state.receipts.filter(item => item.projectId === projectId || paymentIds.has(item.paymentId)).length],
    ["外部支出", state.expenses.filter(item => item.projectId === projectId).length]
  ];
  return counts.filter(([, count]) => count > 0).map(([label, count]) => `• ${label} ${count} 筆`);
}

function getProjectCloseIssues(project) {
  const issues = [];
  const total = getProjectTotalTaxed(project);
  const summary = getProjectPaymentSummary(project.id, total);
  const expenses = getProjectExpenses(project.id);
  const unpaidExpenses = expenses.filter(expense => expense.payableTracked === true && !expense.paidDate);
  if (!total) issues.push("專案價尚未確認");
  if (total && summary.unbilled > 0) issues.push(`尚未請款 ${formatMoney(summary.unbilled)} 元`);
  if (summary.receivable > 0) issues.push(`應收帳款 ${formatMoney(summary.receivable)} 元尚未收回`);
  if (total && summary.scheduled > total) issues.push(`排定款項超過專案價 ${formatMoney(summary.scheduled - total)} 元`);
  if (unpaidExpenses.length) issues.push(`仍有 ${unpaidExpenses.length} 筆廠商款項尚未付款`);
  if (parseIntSafe(project.cost) > 0 && !expenses.length) issues.push(`外部支出仍為手動合計 ${formatMoney(project.cost)} 元，尚未轉為逐筆明細`);
  if (parseIntSafe(project.cost) > 0 && expenses.length && !expenses.some(expense => expense.legacyManualCost === true)) {
    issues.push("手動外部支出與逐筆明細同時存在，成本基準尚未確認");
  }
  if (project.calendarSyncStatus === "cancelled") issues.push("Google 日曆活動已刪除，專案狀態尚待確認");
  return issues;
}

function projectBatchPayload(project, nextStatus) {
  const payload = { status: nextStatus, updatedAt: serverTimestamp() };
  if (nextStatus === "closed") {
    payload.forcedCloseReason = "";
    payload.closeCheckIssues = [];
    payload.closedAt = serverTimestamp();
    payload.closedBy = currentUser.uid;
  } else if (project.status === "closed") {
    payload.reopenedAt = serverTimestamp();
    payload.reopenedBy = currentUser.uid;
  }
  return payload;
}

async function applyProjectBatchStatus() {
  if (!canUpdateProject()) return alert("你目前沒有編輯既有專案的權限");
  const nextStatus = dom.projectBatchStatus()?.value || "";
  if (!PROJECT_STATUSES.includes(nextStatus)) return alert("請先選擇要套用的專案狀態");
  const selected = state.projects.filter(project => selectedProjectIds.has(project.id));
  const changed = selected.filter(project => project.status !== nextStatus);
  if (!changed.length) return alert("選取的專案目前已經是這個狀態");

  if (nextStatus === "closed") {
    const blocked = changed
      .map(project => ({ project, issues: getProjectCloseIssues(project) }))
      .filter(item => item.issues.length);
    if (blocked.length) {
      const details = blocked.slice(0, 8)
        .map(({ project, issues }) => `• ${project.name || "未命名專案"}：${issues.join("、")}`)
        .join("\n");
      const more = blocked.length > 8 ? `\n…另有 ${blocked.length - 8} 筆` : "";
      return alert(`以下專案未通過結案檢查，因此本次沒有修改任何資料：\n\n${details}${more}\n\n請先完成檢查項目；admin 若需強制結案，請使用單筆編輯並填寫原因。`);
    }
  }

  const names = changed.slice(0, 5).map(project => project.name || "未命名專案").join("、");
  if (!confirm(`確定將「${names}${changed.length > 5 ? "…" : ""}」共 ${changed.length} 筆專案改為「${statusLabel(nextStatus)}」？`)) return;

  const applyButton = dom.projectBatchApply();
  if (applyButton) applyButton.disabled = true;
  try {
    for (let offset = 0; offset < changed.length; offset += 400) {
      const batch = writeBatch(db);
      changed.slice(offset, offset + 400).forEach(project => {
        batch.update(doc(db, "projects", project.id), projectBatchPayload(project, nextStatus));
      });
      await batch.commit();
    }
    await logAction({
      action: "batch_update",
      module: "projects",
      targetType: "projectBatch",
      targetId: "",
      targetName: `${changed.length} 個專案`,
      summary: `批次修改狀態為「${statusLabel(nextStatus)}」｜${changed.map(project => project.name || "未命名專案").join("、")}`
    });
    selectedProjectIds.clear();
    if (dom.projectBatchStatus()) dom.projectBatchStatus().value = "";
    renderProjectsTable();
    alert(`已完成 ${changed.length} 筆專案狀態更新。`);
  } catch (error) {
    console.error(error);
    alert("批次更新失敗：請確認專案編輯權限與網路狀態");
    renderProjectsTable();
  }
}

async function upsertEquipmentFromForm() {
  if (!currentUser) return alert("請先登入再儲存（右上角 Google 登入）");

  const id = dom.equipmentId().value.trim();
  if (id) {
    if (!canUpdateEquipment()) return alert("你目前沒有編輯既有設備的權限");
  } else {
    if (!canCreateEquipment()) return alert("你目前沒有新增設備的權限");
  }

  // ✅ 先抓舊名（改名同步用）
  const oldName = id ? (state.equipments.find(x => x.id === id)?.name || "") : "";

  const name = dom.equipmentName().value.trim();
  const category = dom.equipmentCategory().value.trim();
  const qty = Math.max(0, Math.trunc(Number(dom.equipmentQty().value) || 0));
  const note = dom.equipmentNote().value.trim();
  const unitPurchasePrice = parseIntSafe(dom.equipmentPurchasePrice().value);
  const acquisitionDate = dom.equipmentAcquisitionDate().value;
  const depreciationYears = Math.max(1, Math.trunc(Number(dom.equipmentDepreciationYears().value) || 6));
  const residualValue = parseIntSafe(dom.equipmentResidualValue().value);
  const annualUsageDays = Math.max(0, Math.trunc(Number(dom.equipmentAnnualUsageDays().value) || 0));

  if (!name) return alert("請填寫設備名稱");
  const duplicateName = state.equipments.find(item => item.id !== id && String(item.name || "").trim().toLocaleLowerCase("zh-Hant") === name.toLocaleLowerCase("zh-Hant"));
  if (duplicateName) return alert(`設備名稱「${name}」已存在，請直接編輯原設備，避免庫存與檔期分成兩筆。`);
  if (unitPurchasePrice && residualValue >= unitPurchasePrice) return alert("預估殘值必須小於購入價");
  if (id && oldName.trim() !== name.trim() && !canUpdateProject()) return alert("設備改名會同步更新所有專案，因此還需要『編輯專案』權限；你仍可修改數量、備註與資產資料。");

  const payload = { name, category, qty, note, unitPurchasePrice, acquisitionDate, depreciationYears, residualValue, annualUsageDays, updatedAt: serverTimestamp() };

  try {
    if (id) {
      await updateDoc(doc(db, "equipment", id), payload);

      // ✅ 如果是改名：同步更新所有專案 equipmentsUsed[].name
      const newName = name;
      if (String(oldName || "").trim() && String(newName || "").trim() && oldName.trim() !== newName.trim()) {
        await syncEquipmentNameInProjects(id, oldName, newName);
      }
      await logAction({ action: "update", module: "equipment", targetType: "equipment", targetId: id, targetName: name, summary: oldName && oldName !== name ? `設備更名：${oldName} → ${name}` : `${category || "未分類"}｜更新數量為 ${qty}` });
    } else {
      const ref = await addDoc(equipmentCol, { ...payload, createdAt: serverTimestamp() });
      await logAction({ action: "create", module: "equipment", targetType: "equipment", targetId: ref.id, targetName: name, summary: `新增設備｜${category || "未分類"}｜數量 ${qty}` });
    }

    equipmentFormDirty = false;
    closeEquipmentDrawer({ force: true });
  } catch (e) {
    console.error(e);
    alert("儲存失敗：權限不足或資料不符合 Firestore rules");
  }
}

const EQUIPMENT_CSV_HEADERS = ["設備ID", "設備類別", "設備名稱", "庫存數量", "購入單價", "購入日期", "折舊年限", "預估殘值", "年使用天數", "設備備註", "報價項目ID", "報價類別", "報價項目名稱", "報價單價", "報價單位", "計價方式", "續日%", "套用計價至PDF", "報價備註"];
const EQUIPMENT_CSV_CALC_LABELS = { auto50: "次日起50%", daily: "每日原價", custom: "自訂比例", manual: "人工小計", included: "免費／已含" };

function equipmentCsvCalcMode(value) {
  const key = String(value || "").trim().replaceAll(" ", "").toLocaleLowerCase("zh-Hant");
  return ({ auto50: "auto50", "次日起50%": "auto50", "次日起50％": "auto50", daily: "daily", 每日原價: "daily", custom: "custom", 自訂比例: "custom", manual: "manual", 人工小計: "manual", included: "included", "免費／已含": "included", "免費/已含": "included" })[key] || "";
}

function equipmentCsvBoolean(value, fallback = false) {
  const key = String(value ?? "").trim().toLocaleLowerCase("zh-Hant");
  if (["1", "true", "yes", "y", "是", "勾選"].includes(key)) return true;
  if (["0", "false", "no", "n", "否", "不勾選"].includes(key)) return false;
  return fallback;
}

async function exportEquipmentCsv() {
  try {
    const [equipmentSnapshot, quoteItemSnapshot] = await Promise.all([
      getDocs(query(equipmentCol)),
      getDocs(query(collection(db, "quotationItems")))
    ]);
    const equipments = equipmentSnapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    const quoteItems = quoteItemSnapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    if (!equipments.length && !quoteItems.length) return alert("資料庫目前沒有設備或常用報價資料可匯出");
    const usedQuoteIds = new Set();
    const equipmentRows = [...equipments]
      .sort((a, b) => String(a.category || "").localeCompare(String(b.category || ""), "zh-Hant", { numeric: true }) || String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", { numeric: true }))
      .flatMap(equipment => {
        const linked = quoteItems.filter(item => item.equipmentId === equipment.id || (!item.equipmentId && String(item.equipmentName || "").trim() === String(equipment.name || "").trim()));
        return (linked.length ? linked : [null]).map(item => {
          if (item) usedQuoteIds.add(item.id);
          const applyPricing = item && (typeof item.applyPricingToPdf === "boolean" ? item.applyPricingToPdf : true);
          return [equipment.id, equipment.category || "", equipment.name || "", equipment.qty ?? 0, equipment.unitPurchasePrice || "", equipment.acquisitionDate || "", equipment.depreciationYears || 6, equipment.residualValue || "", equipment.annualUsageDays || "", equipment.note || "", item?.id || "", item?.category || "", item?.name || "", item?.unitPrice || "", item?.unit || "", item ? (EQUIPMENT_CSV_CALC_LABELS[item.calcMode] || item.calcMode || "次日起50%") : "", item?.continuationRate ?? (item ? 50 : ""), item ? (applyPricing ? "是" : "否") : "", item?.note || ""];
        });
      });
    const standaloneQuoteRows = quoteItems
      .filter(item => !usedQuoteIds.has(item.id))
      .map(item => ["", "", "", "", "", "", "", "", "", "", item.id, item.category || "", item.name || "", item.unitPrice || "", item.unit || "", EQUIPMENT_CSV_CALC_LABELS[item.calcMode] || item.calcMode || "次日起50%", item.continuationRate ?? 50, (typeof item.applyPricingToPdf === "boolean" ? item.applyPricingToPdf : false) ? "是" : "否", item.note || ""]);
    downloadCsv(`設備與報價整合_${toISODate(new Date())}.csv`, EQUIPMENT_CSV_HEADERS, [...equipmentRows, ...standaloneQuoteRows]);
  } catch (error) {
    console.error(error);
    alert("無法讀取完整設備與報價資料，請確認登入狀態與查看權限後再試一次。");
  }
}

async function importEquipmentCsv(file) {
  if (!file) return;
  if (!canCreateEquipment() && !canUpdateEquipment()) return alert("你目前沒有新增或編輯設備的權限");
  const records = csvRecords(await file.text());
  if (!records.length) return alert("CSV 沒有可匯入的資料");
  const requiredHeaders = EQUIPMENT_CSV_HEADERS;
  const missingHeaders = requiredHeaders.filter(header => !(header in records[0]));
  if (missingHeaders.length) return alert(`CSV 缺少欄位：${missingHeaders.join("、")}\n\n請先從系統匯出最新範本，再於 Excel 修改。`);

  let equipmentSnapshot;
  let quoteItemSnapshot;
  try {
    [equipmentSnapshot, quoteItemSnapshot] = await Promise.all([
      getDocs(query(equipmentCol)),
      getDocs(query(collection(db, "quotationItems")))
    ]);
  } catch (error) {
    console.error(error);
    return alert("無法讀取現有設備與報價資料，請確認登入狀態與權限後再試一次。");
  }
  const existingEquipments = equipmentSnapshot.docs.map(item => ({ id: item.id, ...item.data() }));
  const existingQuoteItems = quoteItemSnapshot.docs.map(item => ({ id: item.id, ...item.data() }));
  const existingById = new Map(existingEquipments.map(item => [item.id, item]));
  const existingByName = new Map(existingEquipments.map(item => [String(item.name || "").trim().toLocaleLowerCase("zh-Hant"), item]));
  const quoteById = new Map(existingQuoteItems.map(item => [item.id, item]));
  const quoteByKey = new Map(existingQuoteItems.map(item => [`${String(item.category || "").trim().toLocaleLowerCase("zh-Hant")}\n${String(item.name || "").trim().toLocaleLowerCase("zh-Hant")}`, item]));
  const equipmentTargets = new Map();
  const quoteTargets = [];
  const errors = [];
  const usedQuoteTargets = new Set();
  records.forEach(record => {
    const line = record.__line;
    const suppliedId = String(record["設備ID"] || "").trim();
    const name = String(record["設備名稱"] || "").trim();
    let equipmentKey = "";
    if (suppliedId || name) {
      if (!name) { errors.push(`第 ${line} 列：有設備 ID 時，設備名稱不可空白`); return; }
      const current = suppliedId ? existingById.get(suppliedId) : existingByName.get(name.toLocaleLowerCase("zh-Hant"));
      if (suppliedId && !current) { errors.push(`第 ${line} 列：找不到設備 ID ${suppliedId}`); return; }
      equipmentKey = current?.id || `new:${name.toLocaleLowerCase("zh-Hant")}`;
      const payload = {
        category: String(record["設備類別"] || "").trim(), name,
        qty: parseIntSafe(record["庫存數量"]), unitPurchasePrice: parseIntSafe(record["購入單價"]),
        acquisitionDate: String(record["購入日期"] || "").trim(), depreciationYears: Math.max(1, parseIntSafe(record["折舊年限"]) || 6),
        residualValue: parseIntSafe(record["預估殘值"]), annualUsageDays: parseIntSafe(record["年使用天數"]),
        note: String(record["設備備註"] || "").trim()
      };
      if (payload.unitPurchasePrice && payload.residualValue >= payload.unitPurchasePrice) errors.push(`第 ${line} 列：預估殘值必須小於購入單價`);
      const prior = equipmentTargets.get(equipmentKey);
      if (prior && JSON.stringify(prior.payload) !== JSON.stringify(payload)) errors.push(`第 ${line} 列：同一設備重複列的設備資料不一致`);
      else if (!prior) equipmentTargets.set(equipmentKey, { current, payload, line });
    }

    const quoteId = String(record["報價項目ID"] || "").trim();
    const quoteName = String(record["報價項目名稱"] || "").trim();
    const hasQuoteData = quoteId || quoteName || String(record["報價單價"] || "").trim() || String(record["報價單位"] || "").trim();
    if (!hasQuoteData) return;
    if (!quoteName) { errors.push(`第 ${line} 列：報價項目名稱不可空白`); return; }
    const quoteCategory = String(record["報價類別"] || record["設備類別"] || "").trim();
    const currentQuote = quoteId ? quoteById.get(quoteId) : quoteByKey.get(`${quoteCategory.toLocaleLowerCase("zh-Hant")}\n${quoteName.toLocaleLowerCase("zh-Hant")}`);
    if (quoteId && !currentQuote) { errors.push(`第 ${line} 列：找不到報價項目 ID ${quoteId}`); return; }
    const quoteKey = currentQuote?.id || `new:${quoteCategory}\n${quoteName}`.toLocaleLowerCase("zh-Hant");
    if (usedQuoteTargets.has(quoteKey)) { errors.push(`第 ${line} 列：同一報價項目在 CSV 中重複出現`); return; }
    usedQuoteTargets.add(quoteKey);
    const calcMode = equipmentCsvCalcMode(record["計價方式"] || "次日起50%");
    if (!calcMode) errors.push(`第 ${line} 列：計價方式不正確`);
    quoteTargets.push({ current: currentQuote, equipmentKey, line, payload: {
      category: quoteCategory, name: quoteName, unitPrice: parseIntSafe(record["報價單價"]), unit: String(record["報價單位"] || "").trim(),
      calcMode: calcMode || "auto50", continuationRate: Number(String(record["續日%"] || "50").replace(/,/g, "")) || 0,
      applyPricingToPdf: equipmentCsvBoolean(record["套用計價至PDF"], Boolean(equipmentKey)), note: String(record["報價備註"] || "").trim()
    }});
  });

  const finalNames = new Map();
  existingEquipments.forEach(item => finalNames.set(item.id, String(item.name || "").trim().toLocaleLowerCase("zh-Hant")));
  equipmentTargets.forEach((target, key) => finalNames.set(target.current?.id || key, target.payload.name.toLocaleLowerCase("zh-Hant")));
  const nameOwners = new Map();
  finalNames.forEach((name, id) => {
    if (!name) return;
    if (nameOwners.has(name)) errors.push(`設備名稱重複：${[...equipmentTargets.values()].find(target => target.payload.name.toLocaleLowerCase("zh-Hant") === name)?.payload.name || name}`);
    else nameOwners.set(name, id);
  });
  const targets = [...equipmentTargets.values()];
  const creates = targets.filter(target => !target.current);
  const updates = targets.filter(target => target.current);
  const quoteCreates = quoteTargets.filter(target => !target.current);
  const quoteUpdates = quoteTargets.filter(target => target.current);
  if (creates.length && !canCreateEquipment()) errors.push("目前帳號沒有新增設備權限");
  if (updates.length && !canUpdateEquipment()) errors.push("目前帳號沒有編輯設備權限");
  if (quoteTargets.length && !canManageCatalog()) errors.push("目前帳號沒有管理常用報價項目的權限");
  const renames = updates.filter(target => String(target.current.name || "").trim() !== target.payload.name);
  if (renames.length && !canUpdateProject()) errors.push("批次更名會同步專案設備名稱，目前帳號缺少編輯專案權限");
  if (errors.length) return alert(`匯入前檢查未通過：\n\n${[...new Set(errors)].slice(0, 15).map(error => `• ${error}`).join("\n")}`);
  if (!confirm(`將一次匯入設備與報價資料：\n\n• 設備：新增 ${creates.length}、更新 ${updates.length}\n• 常用報價：新增 ${quoteCreates.length}、更新 ${quoteUpdates.length}\n\n未出現在 CSV 的既有資料不會被刪除。確定繼續？`)) return;

  try {
    const resolvedEquipment = new Map();
    equipmentTargets.forEach((target, key) => resolvedEquipment.set(key, { ...target, ref: target.current ? doc(db, "equipment", target.current.id) : doc(equipmentCol) }));
    const operations = [...resolvedEquipment.values()].map(target => ({ ref: target.ref, data: { ...target.payload, updatedAt: serverTimestamp(), ...(target.current ? {} : { createdAt: serverTimestamp() }) } }));
    const renameByEquipmentId = new Map([...resolvedEquipment.values()].filter(target => target.current && target.current.name !== target.payload.name).map(target => [target.current.id, { oldName: target.current.name, newName: target.payload.name, category: target.payload.category }]));
    quoteTargets.forEach(target => {
      const equipment = target.equipmentKey ? resolvedEquipment.get(target.equipmentKey) : null;
      operations.push({
        ref: target.current ? doc(db, "quotationItems", target.current.id) : doc(collection(db, "quotationItems")),
        data: {
          ...target.payload,
          equipmentId: equipment?.ref.id || "", equipmentName: equipment?.payload.name || "", equipmentCategory: equipment?.payload.category || "",
          updatedAt: serverTimestamp(), updatedBy: currentUser?.uid || "",
          ...(target.current ? {} : { createdAt: serverTimestamp(), createdBy: currentUser?.uid || "" })
        }
      });
    });
    state.projects.forEach(project => {
      let changed = false;
      const equipmentsUsed = (project.equipmentsUsed || []).map(item => {
        const rename = renameByEquipmentId.get(item.equipmentId) || [...renameByEquipmentId.entries()].find(([, value]) => !item.equipmentId && String(item.name || "").trim() === String(value.oldName || "").trim())?.[1];
        if (!rename) return item;
        changed = true;
        const equipmentId = item.equipmentId || [...renameByEquipmentId.entries()].find(([, value]) => value === rename)?.[0] || "";
        return { ...item, equipmentId, name: rename.newName };
      });
      if (changed) operations.push({ ref: doc(db, "projects", project.id), data: { equipmentsUsed, updatedAt: serverTimestamp() } });
    });
    const updatedQuoteIds = new Set(quoteTargets.map(target => target.current?.id).filter(Boolean));
    state.quotationItems.forEach(item => {
      const rename = renameByEquipmentId.get(item.equipmentId);
      if (rename && !updatedQuoteIds.has(item.id)) operations.push({ ref: doc(db, "quotationItems", item.id), data: { equipmentName: rename.newName, equipmentCategory: rename.category, updatedAt: serverTimestamp() } });
    });
    for (let offset = 0; offset < operations.length; offset += 350) {
      const batch = writeBatch(db);
      operations.slice(offset, offset + 350).forEach(operation => batch.set(operation.ref, operation.data, { merge: true }));
      await batch.commit();
    }
    await logAction({ action: "batch_update", module: "equipment", targetType: "equipmentQuoteImport", targetId: "", targetName: "設備＋報價整合 CSV", summary: `設備新增 ${creates.length}／更新 ${updates.length}｜報價新增 ${quoteCreates.length}／更新 ${quoteUpdates.length}` });
    alert(`匯入完成：設備新增 ${creates.length}、更新 ${updates.length}；常用報價新增 ${quoteCreates.length}、更新 ${quoteUpdates.length}。`);
  } catch (error) {
    console.error(error);
    alert("設備與報價匯入失敗，資料未能完整寫入；請確認權限與網路狀態後重試。");
  }
}

async function deleteEquipment(equipmentId) {
  if (!currentUser) return alert("請先登入");
  if (!canDelete()) return alert("只有 admin 可以刪除");
  const equipment = state.equipments.find(item => item.id === equipmentId);
  const linkedProjects = state.projects.filter(project => (project.equipmentsUsed || []).some(item => item.equipmentId === equipmentId || (!item.equipmentId && String(item.name || "").trim() === String(equipment?.name || "").trim())));
  const linkedPurchases = state.companyExpenses.filter(expense => expense.equipmentId === equipmentId);
  const linkedQuoteItems = state.quotationItems.filter(item => item.equipmentId === equipmentId);
  if (linkedProjects.length || linkedPurchases.length || linkedQuoteItems.length) {
    return alert(`此設備仍有關聯資料，不能永久刪除：\n\n• 專案使用 ${linkedProjects.length} 筆\n• 常用報價項目 ${linkedQuoteItems.length} 筆\n• 採購支出 ${linkedPurchases.length} 筆\n\n請將庫存數量改為 0 並保留設備主檔。`);
  }
  if (!confirm(`確定永久刪除設備「${equipment?.name || ""}」？`)) return;
  try {
    await deleteDoc(doc(db, "equipment", equipmentId));
    await logAction({ action: "delete", module: "equipment", targetType: "equipment", targetId: equipmentId, targetName: equipment?.name || "", summary: "永久刪除設備" });
  }
  catch (e) { console.error(e); alert("刪除失敗：請確認權限"); }
}

/* =========================================================
   12) Renders - Projects / Equipments (Master-Detail)
========================================================= */
function statusToBadgeClass(statusKey) {
  if (statusKey === "closed") return "green";
  if (statusKey === "confirmed") return "orange";
  if (statusKey === "executing") return "blue";
  if (statusKey === "lost") return "red";
  return "neutral";
}

function renderEquipmentsUsedHtml(p) {
  const list = Array.isArray(p.equipmentsUsed) ? p.equipmentsUsed : [];
  const items = list
    .filter(x => x && String(x.name || "").trim())
    .map(x => `${escapeHtml(String(equipmentUsageName(x)).trim())} × <b>${escapeHtml(String(x.qty ?? 0))}</b>`);
  if (!items.length) return "—";
  return items.join("<br>");
}

function quotationStatusLabel(status) {
  return ({ draft: "草稿", sent: "已寄出", confirmed: "已確認", void: "已作廢" })[status] || status || "—";
}

function quotationStatusBadge(status) {
  return ({ draft: "neutral", sent: "blue", confirmed: "green", void: "red" })[status] || "neutral";
}

function paymentTypeLabel(type) {
  return ({ deposit: "訂金", balance: "尾款", full: "全額款", other: "其他" })[type] || "其他";
}

function paymentRecordStatus(payment) {
  if (payment.voided) return { key: "void", label: "已作廢", badge: "red" };
  const amount = parseIntSafe(payment.amount);
  const received = getPaymentReceived(payment);
  if (amount > 0 && received >= amount) return { key: "paid", label: "已收款", badge: "green" };
  if (payment.requestDate && payment.expectedPaymentDate && payment.expectedPaymentDate < toISODate(new Date())) {
    return { key: "overdue", label: "逾期未收", badge: "red" };
  }
  if (received > 0) return { key: "partial", label: "部分收款", badge: "blue" };
  if (payment.requestDate) return { key: "requested", label: "已請款待收", badge: "orange" };
  return { key: "pending", label: "待請款", badge: "neutral" };
}

function timestampValue(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  const date = typeof value.toDate === "function" ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function timestampDateText(value) {
  if (!value) return "—";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = typeof value.toDate === "function" ? value.toDate() : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return toISODate(date);
}

function projectQuotations(projectId) {
  return state.quotations
    .filter(quotation => quotation.projectId === projectId)
    .sort((a, b) => {
      const numberCompare = String(b.number || "").localeCompare(String(a.number || ""), "zh-Hant", { numeric: true });
      if (numberCompare) return numberCompare;
      const versionCompare = Number(b.version || 1) - Number(a.version || 1);
      return versionCompare || timestampValue(b.updatedAt || b.createdAt) - timestampValue(a.updatedAt || a.createdAt);
    });
}

function projectChangeOrderBreakdown(project) {
  const rows = latestConfirmedChangeOrders(state.quotations, project?.id);
  const additionTaxed = rows.reduce((sum, quotation) => {
    const amount = signedQuotationAmount(quotation, "adjustmentTotalTaxed") || signedQuotationAmount(quotation, "projectPriceTaxed");
    return sum + Math.max(0, amount);
  }, 0);
  const reductionTaxed = rows.reduce((sum, quotation) => {
    const amount = signedQuotationAmount(quotation, "adjustmentTotalTaxed") || signedQuotationAmount(quotation, "projectPriceTaxed");
    return sum + Math.max(0, -amount);
  }, 0);
  const netTaxed = additionTaxed - reductionTaxed;
  const currentTaxed = getProjectTotalTaxed(project);
  const baseTaxed = project?.baseQuoteTaxed !== undefined
    ? Number(project.baseQuoteTaxed) || 0
    : Math.max(0, currentTaxed - netTaxed);
  return { rows, baseTaxed, additionTaxed, reductionTaxed, netTaxed, currentTaxed };
}

function formattedQuotationAmount(quotation) {
  if (quotation?.quotationKind !== "change_order") return formatMoney(parseIntSafe(quotation?.projectPriceTaxed));
  const amount = signedQuotationAmount(quotation, "adjustmentTotalTaxed") || signedQuotationAmount(quotation, "projectPriceTaxed");
  return `${amount >= 0 ? "+" : "−"}${formatMoney(Math.abs(amount))}`;
}

function projectCollectionStatus(project, paymentSummary) {
  const rows = state.payments.filter(payment => payment.projectId === project.id && !payment.voided);
  if (!rows.length) return { label: "尚未建立款項", badge: "neutral", sub: "可先收訂金或結案後一次請款" };
  if (paymentSummary.received >= getProjectTotalTaxed(project) && getProjectTotalTaxed(project) > 0) {
    return { label: "已收款", badge: "green", sub: `共 ${rows.length} 筆款項` };
  }
  if (rows.some(payment => paymentRecordStatus(payment).key === "overdue")) {
    return { label: "逾期未收", badge: "red", sub: `應收帳款 ${formatMoney(paymentSummary.receivable)}` };
  }
  if (paymentSummary.received > 0) {
    return { label: "部分收款", badge: "blue", sub: `應收帳款 ${formatMoney(paymentSummary.receivable)}` };
  }
  if (paymentSummary.invoiced > 0) {
    return { label: "已請款待收", badge: "orange", sub: `已請款 ${formatMoney(paymentSummary.invoiced)}` };
  }
  return { label: "待請款", badge: "neutral", sub: `已排定 ${formatMoney(paymentSummary.scheduled)}` };
}

function renderProjectQuotationsHtml(projectId) {
  const rows = projectQuotations(projectId);
  if (!rows.length) return `<div class="project-detail-empty">尚未建立或連結報價。</div>`;

  return `<div class="project-detail-table-scroll"><table class="project-detail-table quotation-history-table">
    <thead><tr><th>報價編號</th><th>類型</th><th>版本</th><th>狀態</th><th class="num">金額（含稅）</th><th>更新日</th></tr></thead>
    <tbody>${rows.map((quotation, index) => `<tr>
      <td><b>${escapeHtml(quotation.number || "—")}</b></td>
      <td><span class="badge ${quotation.quotationKind === "change_order" ? "blue" : "neutral"}">${quotation.quotationKind === "change_order" ? "追加減" : "一般"}</span></td>
      <td>V${escapeHtml(quotation.version || 1)}${index === 0 ? '<span class="detail-latest-tag">最新</span>' : ""}</td>
      <td><span class="badge ${quotationStatusBadge(quotation.status)}">${escapeHtml(quotationStatusLabel(quotation.status))}</span></td>
      <td class="num">${escapeHtml(formattedQuotationAmount(quotation))}</td>
      <td>${escapeHtml(timestampDateText(quotation.updatedAt || quotation.createdAt))}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function renderProjectPaymentsHtml(projectId) {
  const rows = state.payments
    .filter(payment => payment.projectId === projectId)
    .sort((a, b) => String(a.requestDate || a.expectedPaymentDate || "").localeCompare(String(b.requestDate || b.expectedPaymentDate || "")) || timestampValue(a.createdAt) - timestampValue(b.createdAt));
  if (!rows.length) return `<div class="project-detail-empty">尚未建立款項。可依實際情況新增訂金、尾款或全額款。</div>`;

  return `<div class="project-detail-table-scroll"><table class="project-detail-table project-payment-history-table">
    <thead><tr><th>款項</th><th class="num">請款金額</th><th>請款／發票</th><th>預計收款</th><th>實際收款紀錄</th><th class="num">應收餘額</th><th>狀態</th></tr></thead>
    <tbody>${rows.map(payment => {
      const status = paymentRecordStatus(payment);
      const receipts = getReceiptRows(payment).sort((a, b) => String(a.receivedDate || "").localeCompare(String(b.receivedDate || "")));
      const received = getPaymentReceived(payment);
      const remaining = Math.max(0, parseIntSafe(payment.amount) - received);
      return `<tr class="${payment.voided ? "project-payment-void" : ""}">
        <td><b>${escapeHtml(payment.label || paymentTypeLabel(payment.paymentType))}</b><div class="table-sub">${escapeHtml(paymentTypeLabel(payment.paymentType))}</div></td>
        <td class="num">${escapeHtml(formatMoney(parseIntSafe(payment.amount)))}</td>
        <td>${escapeHtml(payment.requestDate || "—")}<div class="table-sub">發票：${escapeHtml(payment.invoiceNumber || "—")}${payment.invoiceDate ? `｜${escapeHtml(payment.invoiceDate)}` : ""}</div></td>
        <td>${escapeHtml(payment.expectedPaymentDate || "—")}</td>
        <td>${receipts.length ? receipts.map(receipt => `<div><b>${escapeHtml(receipt.receivedDate || "—")}</b>｜${escapeHtml(formatMoney(receipt.amount))}${receipt.legacy ? '<span class="table-sub">｜舊版紀錄</span>' : ""}</div>`).join("") : '<span class="table-sub">尚無入帳</span>'}<div class="table-sub">累計 ${escapeHtml(formatMoney(received))}</div></td>
        <td class="num">${escapeHtml(formatMoney(remaining))}</td>
        <td><span class="badge ${status.badge}">${escapeHtml(status.label)}</span></td>
      </tr>`;
    }).join("")}</tbody>
  </table></div>`;
}

function expenseCategoryLabel(value) {
  return ({ outsourcing_equipment: "外包設備", temporary_staff: "臨時人力", transport: "運輸", consumables: "耗材", venue: "場租／其他場地費", other: "其他" })[value] || "其他";
}

function renderProjectExpensesHtml(project) {
  const rows = getProjectExpenses(project.id).sort((a, b) => String(b.expenseDate || "").localeCompare(String(a.expenseDate || "")));
  if (!rows.length) {
    const legacy = parseIntSafe(project.cost);
    return `<div class="project-detail-empty">${legacy ? `目前沿用專案手動外部支出合計 ${escapeHtml(formatMoney(legacy))} 元；尚無逐筆明細。` : "尚未登記外部支出；設備折舊及固定費用也尚未納入。"}</div>`;
  }
  const ambiguousLegacyCost = parseIntSafe(project.cost) > 0 && !rows.some(expense => expense.legacyManualCost === true);
  const warning = ambiguousLegacyCost
    ? `<div class="calendar-managed-notice">此專案同時有手動外部支出 ${escapeHtml(formatMoney(project.cost))} 元與逐筆明細。報表目前採逐筆明細；請確認後將手動合計改為 0，或另建一筆「期初外部支出」。</div>`
    : "";
  return `${warning}<div class="project-detail-table-scroll"><table class="project-detail-table project-expense-history-table">
    <thead><tr><th>日期</th><th>類別</th><th>廠商／收款方</th><th class="num">支出金額</th><th>稅別</th><th class="num">未稅成本</th><th>備註</th></tr></thead>
    <tbody>${rows.map(expense => `<tr><td>${escapeHtml(expense.expenseDate || "—")}</td><td>${escapeHtml(expenseCategoryLabel(expense.category))}</td><td>${escapeHtml(expense.vendor || "—")}</td><td class="num">${escapeHtml(formatMoney(expense.amount))}</td><td>${expense.taxMode === "untaxed" ? "未稅" : "含稅"}</td><td class="num"><b>${escapeHtml(formatMoney(getExpenseUntaxed(expense)))}</b></td><td>${escapeHtml(expense.note || "—")}</td></tr>`).join("")}</tbody>
  </table></div>`;
}

function toggleProjectDetails(projectId, forceOpen) {
  const body = dom.projectTableBody();
  if (!body) return;

  const row = body.querySelector(`tr.project-row[data-id="${CSS.escape(projectId)}"]`);
  const detail = body.querySelector(`tr.details-row[data-details-for="${CSS.escape(projectId)}"]`);
  if (!row || !detail) return;

  const isOpen = detail.style.display !== "none";
  const nextOpen = typeof forceOpen === "boolean" ? forceOpen : !isOpen;

  detail.style.display = nextOpen ? "" : "none";
  row.classList.toggle("is-open", nextOpen);
  if (nextOpen) openProjectIds.add(projectId);
  else openProjectIds.delete(projectId);

  if (nextOpen) row.scrollIntoView({ behavior: "smooth", block: "center" });
}

function updateProjectFilterUi() {
  const hasFilters = Boolean(
    dom.projectSearch()?.value.trim() ||
    dom.projectMonthFilter()?.value ||
    selectedProjectStatus !== "all"
  );
  dom.projectClearFilters()?.classList.toggle("hidden", !hasFilters);
}

function getProjectDateFilterRange() {
  const month = dom.projectMonthFilter()?.value || "";
  if (!/^\d{4}-\d{2}$/.test(month)) return null;
  const [year, monthNumber] = month.split("-").map(Number);
  const start = `${month}-01`;
  const end = toISODate(new Date(year, monthNumber, 0));
  return { start, end };
}

function getFilteredSortedProjects() {
  const keyword = (dom.projectSearch()?.value || "").trim().toLocaleLowerCase("zh-Hant");
  const dateRange = getProjectDateFilterRange();

  const list = state.projects.filter(p => {
    if (keyword) {
      const haystack = [p.name, projectClientName(p), p.location].join(" ").toLocaleLowerCase("zh-Hant");
      if (!haystack.includes(keyword)) return false;
    }
    if (selectedProjectStatus !== "all" && p.status !== selectedProjectStatus) return false;
    if (dateRange) {
      if (!p.startDate || !p.endDate) return false;
      if (p.endDate < dateRange.start || p.startDate > dateRange.end) return false;
    }
    return true;
  });

  const sortBy = dom.projectSortBy()?.value ?? "updatedDesc";
  if (sortBy === "startAsc" || sortBy === "startDesc") {
    const direction = sortBy === "startAsc" ? 1 : -1;
    list.sort((a, b) => {
      if (!a.startDate && !b.startDate) return 0;
      if (!a.startDate) return 1;
      if (!b.startDate) return -1;
      return a.startDate.localeCompare(b.startDate) * direction;
    });
  }
  return list;
}

function renderProjectPagination(totalItems) {
  const host = dom.projectPagination();
  if (!host) return;
  const totalPages = Math.max(1, Math.ceil(totalItems / PROJECTS_PER_PAGE));
  projectCurrentPage = Math.min(Math.max(1, projectCurrentPage), totalPages);
  if (totalPages <= 1) {
    host.innerHTML = "";
    return;
  }

  const visiblePages = new Set([1, totalPages]);
  for (let page = projectCurrentPage - 2; page <= projectCurrentPage + 2; page += 1) {
    if (page >= 1 && page <= totalPages) visiblePages.add(page);
  }
  const pageButtons = [...visiblePages].sort((a, b) => a - b).map((page, index, pages) => {
    const gap = index > 0 && page - pages[index - 1] > 1 ? `<span class="pagination-ellipsis" aria-hidden="true">…</span>` : "";
    return `${gap}<button class="page-number ${page === projectCurrentPage ? "active" : ""}" type="button" data-page="${page}" ${page === projectCurrentPage ? 'aria-current="page"' : ""}>${page}</button>`;
  }).join("");
  const pageOptions = Array.from({ length: totalPages }, (_, index) => index + 1)
    .map(page => `<option value="${page}" ${page === projectCurrentPage ? "selected" : ""}>${page}</option>`).join("");

  host.innerHTML = `
    <button class="page-direction" type="button" data-page="${projectCurrentPage - 1}" ${projectCurrentPage === 1 ? "disabled" : ""}>上一頁</button>
    <div class="pagination-pages">${pageButtons}</div>
    <span class="pagination-summary">第 ${projectCurrentPage} / ${totalPages} 頁</span>
    <label class="pagination-jump"><span>跳至</span><select data-page-select aria-label="選擇專案頁數">${pageOptions}</select><span>頁</span></label>
    <button class="page-direction" type="button" data-page="${projectCurrentPage + 1}" ${projectCurrentPage === totalPages ? "disabled" : ""}>下一頁</button>
  `;
}

function renderEquipmentPagination(totalItems) {
  const host = dom.equipmentPagination();
  if (!host) return;
  const totalPages = Math.max(1, Math.ceil(totalItems / EQUIPMENT_PER_PAGE));
  equipmentCurrentPage = Math.min(Math.max(1, equipmentCurrentPage), totalPages);
  if (totalPages <= 1) return void (host.innerHTML = "");
  const visiblePages = new Set([1, totalPages]);
  for (let page = equipmentCurrentPage - 2; page <= equipmentCurrentPage + 2; page += 1) if (page >= 1 && page <= totalPages) visiblePages.add(page);
  const pageButtons = [...visiblePages].sort((a, b) => a - b).map((page, index, pages) => {
    const gap = index && page - pages[index - 1] > 1 ? `<span class="pagination-ellipsis" aria-hidden="true">…</span>` : "";
    return `${gap}<button class="page-number ${page === equipmentCurrentPage ? "active" : ""}" type="button" data-page="${page}" ${page === equipmentCurrentPage ? 'aria-current="page"' : ""}>${page}</button>`;
  }).join("");
  const pageOptions = Array.from({ length: totalPages }, (_, index) => index + 1)
    .map(page => `<option value="${page}" ${page === equipmentCurrentPage ? "selected" : ""}>${page}</option>`).join("");
  host.innerHTML = `<button class="page-direction" type="button" data-page="${equipmentCurrentPage - 1}" ${equipmentCurrentPage === 1 ? "disabled" : ""}>上一頁</button><div class="pagination-pages">${pageButtons}</div><span class="pagination-summary">第 ${equipmentCurrentPage} / ${totalPages} 頁</span><label class="pagination-jump"><span>跳至</span><select data-page-select aria-label="選擇設備頁數">${pageOptions}</select><span>頁</span></label><button class="page-direction" type="button" data-page="${equipmentCurrentPage + 1}" ${equipmentCurrentPage === totalPages ? "disabled" : ""}>下一頁</button>`;
}

function projectWorkflowState(project, confirmedQuotation, paymentSummary, collectionStatus) {
  const quotationDone = Boolean(confirmedQuotation);
  const syncedAmount = confirmedQuotation ? parseIntSafe(confirmedQuotation.projectPriceTaxed) : 0;
  const priceSynced = quotationDone && (
    project.confirmedQuotationId === confirmedQuotation.id
    || (project.confirmedQuotationNumber && project.confirmedQuotationNumber === confirmedQuotation.number && parseIntSafe(project.quote) === syncedAmount)
  );
  const billed = paymentSummary.invoiced > 0;
  const paid = getProjectTotalTaxed(project) > 0 && paymentSummary.totalOutstanding <= 1;
  const closed = project.status === "closed";
  const steps = [
    { label: "專案", done: true },
    { label: "報價確認", done: quotationDone },
    { label: "金額同步", done: priceSynced },
    { label: "已請款", done: billed },
    { label: "已收清", done: paid },
    { label: "已結案", done: closed }
  ];
  const warnings = [];
  if (["confirmed", "executing", "closed"].includes(project.status) && !quotationDone) warnings.push("專案已成案，但尚無已確認報價");
  if (quotationDone && !priceSynced) warnings.push("已確認報價尚未同步專案金額");
  if (collectionStatus?.badge === "red") warnings.push("有逾期未收款項");
  if (closed && paymentSummary.totalOutstanding > 1) warnings.push("專案已結案，但仍有待收款");
  return { steps, warnings };
}

function renderProjectsTable() {
  const body = dom.projectTableBody();
  if (!body) return;

  updateProjectFilterUi();
  const list = getFilteredSortedProjects();
  const totalPages = Math.max(1, Math.ceil(list.length / PROJECTS_PER_PAGE));
  projectCurrentPage = Math.min(projectCurrentPage, totalPages);
  const startIndex = (projectCurrentPage - 1) * PROJECTS_PER_PAGE;
  const pageList = list.slice(startIndex, startIndex + PROJECTS_PER_PAGE);
  const existingIds = new Set(state.projects.map(project => project.id));
  [...selectedProjectIds].forEach(id => { if (!existingIds.has(id)) selectedProjectIds.delete(id); });

  if (dom.projectResultCount()) {
    const range = list.length ? `（顯示 ${startIndex + 1}–${Math.min(startIndex + PROJECTS_PER_PAGE, list.length)}）` : "";
    dom.projectResultCount().textContent = `共 ${list.length} 個專案${range}`;
  }
  renderProjectPagination(list.length);
  body.innerHTML = "";

  if (!pageList.length) {
    body.innerHTML = `<tr><td colspan="6"><div class="empty-state">找不到符合條件的專案</div></td></tr>`;
    updateProjectBatchUi([]);
    return;
  }

  pageList.forEach(p => {
    const period = `${p.startDate || ""} ~ ${p.endDate || ""}`;
    const revenueUntaxed = getRevenueUntaxed(p);
    const cost = getProjectExternalCost(p);
    const profit = revenueUntaxed - cost;
    const equipmentCostEstimate = projectEquipmentCostEstimate(p);
    const hasConfirmedPrice = parseIntSafe(p.quote) > 0;
    const projectTotalTaxed = getProjectTotalTaxed(p);
    const changeOrder = projectChangeOrderBreakdown(p);
    const paymentSummary = getProjectPaymentSummary(p.id, projectTotalTaxed);
    const collectionStatus = projectCollectionStatus(p, paymentSummary);
    const relatedQuotations = projectQuotations(p.id);
    const latestQuotation = latestQuotationForProject(p, state.quotations);
    const confirmedQuotation = confirmedQuotationForProject(p, state.quotations);
    const workflow = projectWorkflowState(p, confirmedQuotation, paymentSummary, collectionStatus);
    const quoteStatus = confirmedQuotation
      ? {
          label: "已確認",
          badge: "green",
          sub: `${confirmedQuotation.number || "報價"} V${confirmedQuotation.version || 1}${latestQuotation && latestQuotation.id !== confirmedQuotation.id ? `｜另有 ${quotationStatusLabel(latestQuotation.status)} V${latestQuotation.version || 1}` : ""}`
        }
      : latestQuotation
        ? { label: quotationStatusLabel(latestQuotation.status), badge: quotationStatusBadge(latestQuotation.status), sub: `${latestQuotation.number || "報價"} V${latestQuotation.version || 1}` }
        : { label: "尚未建立", badge: "neutral", sub: "尚無連結報價" };

    const badgeClass = statusToBadgeClass(p.status);
    const statusText = statusLabel(p.status);
    const calendarLabel = calendarSyncLabel(p);
    const calendarBadge = calendarLabel
      ? `<span class="badge ${p.calendarSyncStatus === "cancelled" ? "red" : "blue"}">${escapeHtml(calendarLabel)}</span>`
      : "";

    const trMain = document.createElement("tr");
    trMain.className = "project-row";
    trMain.dataset.id = p.id;

    trMain.innerHTML = `
      <td class="batch-checkbox-cell"><input class="batch-checkbox project-select" type="checkbox" value="${escapeHtml(p.id)}" aria-label="選取專案 ${escapeHtml(p.name || "未命名專案")}" ${selectedProjectIds.has(p.id) ? "checked" : ""} ${canUpdateProject() ? "" : "disabled"} /></td>
      <td>
        <div class="project-title">
          <div class="name">${escapeHtml(p.name || "")}${p.note ? '<span class="note-dot" title="有備註">備註</span>' : ""}${calendarBadge}</div>
          <div class="client">${escapeHtml(projectClientName(p) || "—")}</div>
        </div>
      </td>
      <td><div class="period">${escapeHtml(period)}</div><div class="table-sub">${escapeHtml(p.location || "—")}</div></td>
      <td><span class="badge ${badgeClass}">${escapeHtml(statusText)}</span></td>
      <td class="money">
        <div class="big ${hasConfirmedPrice ? "" : "pending-value"}">${hasConfirmedPrice ? escapeHtml(formatMoney(profit)) : "待確認"}</div>
        <div class="muted">營收 ${hasConfirmedPrice ? escapeHtml(formatMoney(revenueUntaxed)) : "待確認"}｜外部支出 ${escapeHtml(formatMoney(cost))}</div>
      </td>
      <td style="width:56px; text-align:right;">
        <button class="expand-btn" type="button" data-act="toggle" data-id="${escapeHtml(p.id)}" aria-label="展開">
          <span class="chev">⌄</span>
        </button>
      </td>
    `;

    const trDetail = document.createElement("tr");
    trDetail.className = "details-row";
    trDetail.dataset.detailsFor = p.id;
    trDetail.style.display = openProjectIds.has(p.id) ? "" : "none";
    trMain.classList.toggle("is-open", openProjectIds.has(p.id));

    trDetail.innerHTML = `
      <td colspan="6">
        <div class="details-panel">
          <div class="project-detail-heading">
          <div class="project-detail-title"><span>完整專案狀態</span><h3>${escapeHtml(p.name || "未命名專案")}</h3></div>
            <div class="project-sync-badges">${calendarBadge}<span class="badge ${badgeClass}">${escapeHtml(statusText)}</span></div>
          </div>

          <div class="project-status-cards">
            <div class="project-status-card"><span>案況</span><b><span class="badge ${badgeClass}">${escapeHtml(statusText)}</span></b><small>${escapeHtml(p.startDate || "日期未填")}～${escapeHtml(p.endDate || "日期未填")}</small></div>
            <div class="project-status-card"><span>報價狀態</span><b><span class="badge ${quoteStatus.badge}">${escapeHtml(quoteStatus.label)}</span></b><small>${escapeHtml(quoteStatus.sub)}</small></div>
            <div class="project-status-card"><span>請款進度</span><b>${escapeHtml(formatMoney(paymentSummary.invoiced))}</b><small>${paymentSummary.scheduled ? `已排定 ${escapeHtml(formatMoney(paymentSummary.scheduled))}` : "尚未建立款項"}</small></div>
            <div class="project-status-card"><span>收款狀態</span><b><span class="badge ${collectionStatus.badge}">${escapeHtml(collectionStatus.label)}</span></b><small>${escapeHtml(collectionStatus.sub)}</small></div>
          </div>

          <div class="project-workflow" aria-label="專案流程進度">
            <div class="project-workflow-steps">
              ${workflow.steps.map(step => `<span class="project-workflow-step ${step.done ? "done" : "pending"}"><i aria-hidden="true">${step.done ? "✓" : "○"}</i>${escapeHtml(step.label)}</span>`).join("")}
            </div>
            ${workflow.warnings.length ? `<div class="project-workflow-warnings">${workflow.warnings.map(warning => `<span>⚠ ${escapeHtml(warning)}</span>`).join("")}</div>` : ""}
          </div>

          <section class="project-detail-section">
            <h4>基本資料</h4>
            <div class="details-grid">
              <div>
                <div class="kv"><div class="k">客戶</div><div class="v">${escapeHtml(projectClientName(p) || "—")}</div></div>
                <div class="kv"><div class="k">活動日期</div><div class="v">${escapeHtml(p.startDate || "—")}～${escapeHtml(p.endDate || "—")}</div></div>
              </div>
              <div>
                <div class="kv"><div class="k">地點</div><div class="v">${escapeHtml(p.location || "—")}</div></div>
                <div class="kv"><div class="k">案況</div><div class="v">${escapeHtml(statusText)}</div></div>
                ${isGoogleCalendarProject(p) ? `<div class="kv"><div class="k">建立來源</div><div class="v">${escapeHtml(calendarLabel)}</div></div>` : ""}
              </div>
            </div>
          </section>

          <section class="project-detail-section">
            <h4>金額總覽</h4>
            <div class="project-finance-grid">
              <div><span>原始專案價（含稅）</span><b>${hasConfirmedPrice ? escapeHtml(formatMoney(changeOrder.baseTaxed)) : '<em class="pending-value">待確認</em>'}</b></div>
              <div><span>累計追加</span><b class="positive-value">${escapeHtml(`+${formatMoney(changeOrder.additionTaxed)}`)}</b></div>
              <div><span>累計減項</span><b class="negative-value">${escapeHtml(`−${formatMoney(changeOrder.reductionTaxed)}`)}</b></div>
              <div><span>目前專案總價（含稅）</span><b>${hasConfirmedPrice ? escapeHtml(formatMoney(projectTotalTaxed)) : '<em class="pending-value">待確認</em>'}</b><small>${changeOrder.rows.length ? `已確認 ${changeOrder.rows.length} 張追加減` : "尚無已確認追加減"}</small></div>
              <div><span>營收（未稅）</span><b>${hasConfirmedPrice ? escapeHtml(formatMoney(revenueUntaxed)) : '<em class="pending-value">待確認</em>'}</b></div>
              <div><span>外部支出</span><b>${escapeHtml(formatMoney(cost))}</b></div>
              <div><span>案件毛利</span><b>${hasConfirmedPrice ? escapeHtml(formatMoney(profit)) : '<em class="pending-value">待確認</em>'}</b><small>未扣設備折舊及固定費用</small></div>
              <div><span>設備分攤估算</span><b>${equipmentCostEstimate.configured ? escapeHtml(formatMoney(equipmentCostEstimate.amount)) : '<em class="pending-value">尚未估算</em>'}</b><small>${equipmentCostEstimate.total ? `已設定 ${equipmentCostEstimate.configured}/${equipmentCostEstimate.total} 項｜${equipmentCostEstimate.days} 天；不列入案件毛利` : "專案未使用設備"}</small></div>
              <div><span>已請款</span><b>${escapeHtml(formatMoney(paymentSummary.invoiced))}</b></div>
              <div><span>尚未請款</span><b>${hasConfirmedPrice ? escapeHtml(formatMoney(paymentSummary.unbilled)) : "—"}</b></div>
              <div><span>已收款</span><b>${escapeHtml(formatMoney(paymentSummary.received))}</b></div>
              <div class="outstanding"><span>應收帳款</span><b>${escapeHtml(formatMoney(paymentSummary.receivable))}</b></div>
              <div><span>全案待收</span><b>${escapeHtml(formatMoney(paymentSummary.totalOutstanding))}</b></div>
            </div>
          </section>

          <section class="project-detail-section">
            <div class="project-detail-section-head"><h4>報價紀錄</h4><div class="inline-actions"><button class="btn-sm" type="button" data-change-order-project="${escapeHtml(p.id)}" ${canManageQuotations() ? "" : "disabled"} title="${hasConfirmedPrice ? "" : "尚未同步原始專案價，點擊後會顯示處理方式"}">＋新增追加減</button><button class="btn-sm" type="button" data-quotation-project="${escapeHtml(p.id)}">建立／查看報價</button></div></div>
            ${renderProjectQuotationsHtml(p.id)}
          </section>

          <section class="project-detail-section">
            <div class="project-detail-section-head"><h4>請款、發票與收款</h4><button class="btn-sm" type="button" data-payment-project="${escapeHtml(p.id)}">管理款項</button></div>
            ${renderProjectPaymentsHtml(p.id)}
          </section>

          <section class="project-detail-section">
            <div class="project-detail-section-head"><h4>外部支出</h4><button class="btn-sm" type="button" data-finance-project="${escapeHtml(p.id)}">管理外部支出</button></div>
            ${renderProjectExpensesHtml(p)}
          </section>

          <section class="project-detail-section project-detail-last">
            <h4>執行資訊</h4>
            <div class="details-grid">
              <div><div class="kv"><div class="k">設備</div><div class="v">${renderEquipmentsUsedHtml(p)}</div></div></div>
              <div><div class="kv note-kv"><div class="k">備註</div><div class="v note-text">${escapeHtml(p.note || "—")}</div></div></div>
            </div>
          </section>

          <div class="details-actions">
            <button class="btn-sm primary" type="button" data-act="edit" data-id="${escapeHtml(p.id)}" ${canUpdateProject() ? "" : "disabled"}>編輯</button>
            <button class="btn-sm" type="button" data-act="duplicate" data-id="${escapeHtml(p.id)}" ${canCreateProject() ? "" : "disabled"}>複製專案</button>
            <button class="btn-sm" type="button" data-act="del" data-id="${escapeHtml(p.id)}" ${canDelete() ? "" : "disabled"}>刪除</button>
            <button class="btn-sm" type="button" data-act="collapse" data-id="${escapeHtml(p.id)}">收合</button>
          </div>
        </div>
      </td>
    `;

    body.appendChild(trMain);
    body.appendChild(trDetail);
  });
  updateProjectBatchUi(pageList);
}

function updateProjectBatchUi(pageList = []) {
  const allowed = canUpdateProject();
  dom.projectBatchBar()?.classList.toggle("hidden", !allowed);
  const selectedCount = selectedProjectIds.size;
  if (dom.projectBatchCount()) dom.projectBatchCount().textContent = `已選 ${selectedCount} 筆`;
  if (dom.projectBatchStatus()) dom.projectBatchStatus().disabled = !allowed || !selectedCount;
  if (dom.projectBatchApply()) dom.projectBatchApply().disabled = !allowed || !selectedCount || !dom.projectBatchStatus()?.value;
  if (dom.projectBatchClear()) dom.projectBatchClear().disabled = !allowed || !selectedCount;
  const pageIds = pageList.map(project => project.id);
  const selectedOnPage = pageIds.filter(id => selectedProjectIds.has(id)).length;
  const selectAll = dom.projectSelectAll();
  if (selectAll) {
    selectAll.disabled = !allowed || !pageIds.length;
    selectAll.checked = Boolean(pageIds.length) && selectedOnPage === pageIds.length;
    selectAll.indeterminate = selectedOnPage > 0 && selectedOnPage < pageIds.length;
  }
}

function renderEquipmentsTable() {
  const body = dom.equipmentTableBody();
  if (!body) return;

  body.innerHTML = "";
  const keyword = (dom.equipmentSearch()?.value || "").trim().toLocaleLowerCase("zh-Hant");
  const list = state.equipments
    .filter(e => !keyword || [e.category, e.name, e.note].join(" ").toLocaleLowerCase("zh-Hant").includes(keyword))
    .sort((a, b) => {
      let result;
      if (equipmentSort.key === "qty") result = (Number(a.qty) || 0) - (Number(b.qty) || 0);
      else if (equipmentSort.key === "category") result = String(a.category || "未分類").localeCompare(String(b.category || "未分類"), "zh-Hant", { numeric: true, sensitivity: "base" });
      else result = String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", { numeric: true, sensitivity: "base" });
      if (!result && equipmentSort.key !== "name") result = String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", { numeric: true, sensitivity: "base" });
      return equipmentSort.direction === "asc" ? result : -result;
    });
  const totalPages = Math.max(1, Math.ceil(list.length / EQUIPMENT_PER_PAGE));
  equipmentCurrentPage = Math.min(Math.max(1, equipmentCurrentPage), totalPages);
  const startIndex = (equipmentCurrentPage - 1) * EQUIPMENT_PER_PAGE;
  const pageList = list.slice(startIndex, startIndex + EQUIPMENT_PER_PAGE);
  if (dom.equipmentResultCount()) dom.equipmentResultCount().textContent = list.length ? `共 ${list.length} 筆（顯示 ${startIndex + 1}–${Math.min(startIndex + EQUIPMENT_PER_PAGE, list.length)}）` : "共 0 筆";
  renderEquipmentPagination(list.length);

  $all("[data-equipment-sort]").forEach(btn => {
    const active = btn.dataset.equipmentSort === equipmentSort.key;
    btn.classList.toggle("active", active);
    const indicator = btn.querySelector("span");
    if (indicator) indicator.textContent = active ? (equipmentSort.direction === "asc" ? "↑" : "↓") : "";
  });

  if (!list.length) {
    body.innerHTML = `<tr><td colspan="7"><div class="empty-state">找不到符合條件的設備</div></td></tr>`;
    return;
  }

  pageList.forEach(e => {
    const linkedQuoteItems = state.quotationItems
      .filter(item => item.equipmentId === e.id || (!item.equipmentId && String(item.equipmentName || "").trim() === String(e.name || "").trim()))
      .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant", { numeric: true, sensitivity: "base" }));
    const linkedQuotePriceHtml = linkedQuoteItems.length
      ? linkedQuoteItems.map((item, index) => `<div${index ? ' class="table-sub"' : ""}><b>${escapeHtml(formatMoney(item.unitPrice || 0))}</b>${item.unit ? `／${escapeHtml(item.unit)}` : ""}${linkedQuoteItems.length > 1 ? `｜${escapeHtml(item.name || "未命名項目")}` : ""}</div>`).join("")
      : '<span class="pending-value">尚未連結</span>';
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><span class="badge neutral">${escapeHtml(e.category || "未分類")}</span></td>
      <td>${escapeHtml(e.name)}</td>
      <td class="num">${escapeHtml(String(e.qty ?? 0))}</td>
      <td>${parseIntSafe(e.unitPurchasePrice) ? `購入價 ${escapeHtml(formatMoney(e.unitPurchasePrice))}<div class="table-sub">${escapeHtml(e.acquisitionDate || "購入日未填")}｜${escapeHtml(String(e.depreciationYears || 6))} 年｜殘值 ${escapeHtml(formatMoney(e.residualValue || 0))}</div>` : '<span class="pending-value">尚未設定</span>'}</td>
      <td class="num">${linkedQuotePriceHtml}</td>
      <td>${escapeHtml(e.note ?? "")}</td>
      <td>
        <div class="row-actions">
          <button class="btn ghost small" type="button" data-act="catalog-eq" data-id="${escapeHtml(e.id)}" ${canManageCatalog() ? "" : "disabled"}>建立報價項目</button>
          <button class="btn ghost small" type="button" data-act="edit-eq" data-id="${escapeHtml(e.id)}" ${canUpdateEquipment() ? "" : "disabled"}>編輯</button>
          <button class="btn ghost small" type="button" data-act="del-eq" data-id="${escapeHtml(e.id)}" ${canDelete() ? "" : "disabled"}>刪除</button>
        </div>
      </td>
    `;
    body.appendChild(tr);
  });
}

/* =========================================================
   13) Calendar overuse
========================================================= */
function isBetweenInclusive(dateISO, startISO, endISO) {
  return dateISO >= startISO && dateISO <= endISO;
}
function getProjectsForDate(dateISO) {
  const statusOrder = { executing: 0, confirmed: 1, planning: 2, closed: 3, lost: 4 };
  return state.projects
    .filter(p => {
      const start = p.startDate || "";
      const end = p.endDate || start;
      return start && isBetweenInclusive(dateISO, start, end);
    })
    .sort((a, b) => {
      const byStatus = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
      if (byStatus) return byStatus;
      const byStart = String(a.startDate || "").localeCompare(String(b.startDate || ""));
      if (byStart) return byStart;
      return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant");
    });
}
function buildInventoryMap() {
  const map = new Map();
  state.equipments.forEach(e => {
    const name = String(e.name || "").trim();
    if (name) map.set(name, Number(e.qty) || 0);
  });
  return map;
}
function computeUsageForDate(dateISO) {
  const usage = new Map();
  const activeProjects = getProjectsForDate(dateISO);
  const equipmentProjects = activeProjects.filter(project =>
    ["planning", "confirmed", "executing"].includes(project.status) &&
    project.calendarSyncStatus !== "cancelled"
  );

  equipmentProjects.forEach(p => {
    (p.equipmentsUsed || []).forEach(item => {
      const ename = String(equipmentUsageName(item) || "").trim();
      const qty = Number(item.qty) || 0;
      if (!ename || qty <= 0) return;

      if (!usage.has(ename)) usage.set(ename, { required: 0, projects: [] });
      const u = usage.get(ename);
      u.required += qty;
      u.projects.push({ projectName: p.name || "(未命名)", qty, projectId: p.id });
    });
  });

  return { usage, activeProjects, equipmentProjects };
}

let monthOveruseCache = { month: "", byDate: new Map() };

function buildMonthOveruse(monthValue) {
  const inv = buildInventoryMap();
  const byDate = new Map();

  const [y, m] = monthValue.split("-").map(Number);
  if (!y || !m) return { byDate };

  const first = new Date(y, m - 1, 1);
  const last = new Date(y, m, 0);

  for (let d = new Date(first); d <= last; d.setDate(d.getDate() + 1)) {
    const dateISO = toISODate(d);
    const { usage } = computeUsageForDate(dateISO);

    const overList = [];
    for (const [equip, u] of usage.entries()) {
      const available = inv.has(equip) ? inv.get(equip) : 0;
      if (u.required > available) {
        overList.push({ equip, required: u.required, available, projects: u.projects });
      }
    }
    if (overList.length) byDate.set(dateISO, { over: overList });
  }

  return { byDate };
}

function setCalendarView(nextView) {
  calendarView = nextView === "projects" ? "projects" : "equipment";
  try { localStorage.setItem(CALENDAR_VIEW_STORAGE_KEY, calendarView); } catch (_) {}
  renderCalendar();
}

function renderCalendarLegend() {
  const legend = dom.calendarLegend();
  if (!legend) return;
  if (calendarView === "projects") {
    legend.innerHTML = `
      <span class="calendar-legend-item"><i class="calendar-legend-dot planning"></i>規劃中</span>
      <span class="calendar-legend-item"><i class="calendar-legend-dot confirmed"></i>已成案</span>
      <span class="calendar-legend-item"><i class="calendar-legend-dot executing"></i>執行中</span>
      <span class="calendar-legend-item"><i class="calendar-legend-dot closed"></i>已結案</span>
      <span class="calendar-legend-item"><i class="calendar-legend-dot lost"></i>流標／未成案</span>
    `;
  } else {
    legend.innerHTML = `
      <span class="calendar-legend-item"><i class="calendar-legend-dot scheduled"></i>設備已有排程</span>
      <span class="calendar-legend-item"><i class="calendar-legend-dot overbooked"></i>需求超過庫存</span>
    `;
  }
}

function renderCalendar() {
  const grid = dom.calendarGrid();
  const monthInput = dom.calendarMonth();
  if (!grid || !monthInput) return;

  const monthValue = monthInput.value;
  if (!monthValue) return;

  dom.calendarViewButtons().forEach(btn => {
    const isActive = btn.dataset.calendarView === calendarView;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
  grid.dataset.view = calendarView;
  if (dom.calendarHint()) {
    dom.calendarHint().textContent = calendarView === "projects"
      ? "查看每日專案、案況與客戶；跨日專案會在檔期內每天連續顯示。"
      : "設備只計入規劃中、已成案與執行中的專案；已結案、流標及 Google 日曆已刪除案件不占庫存。";
  }
  renderCalendarLegend();

  monthOveruseCache.month = monthValue;
  monthOveruseCache.byDate = calendarView === "equipment"
    ? buildMonthOveruse(monthValue).byDate
    : new Map();

  const [y, m] = monthValue.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const last = new Date(y, m, 0);

  grid.innerHTML = "";
  const startDow = first.getDay();

  for (let i = 0; i < startDow; i++) {
    const pad = document.createElement("div");
    pad.className = "calendar-day muted";
    grid.appendChild(pad);
  }

  for (let day = 1; day <= last.getDate(); day++) {
    const d = new Date(y, m - 1, day);
    const dateISO = toISODate(d);

    const { usage, activeProjects } = computeUsageForDate(dateISO);
    const hasOver = calendarView === "equipment" && monthOveruseCache.byDate.has(dateISO);

    const cell = document.createElement("div");
    cell.className = "calendar-day" + (hasOver ? " overbooked" : "");
    cell.dataset.date = dateISO;

    let badge = "";
    let action = "";
    let entries = "";
    let more = "";

    if (calendarView === "projects") {
      badge = activeProjects.length
        ? `<span class="calendar-badge project-count">${escapeHtml(String(activeProjects.length))} 案</span>`
        : "";
      entries = activeProjects.slice(0, 6).map(p => {
        const projectEnd = p.endDate || p.startDate;
        const rangePoint = p.startDate === dateISO && projectEnd === dateISO
          ? "單日"
          : p.startDate === dateISO
            ? "開始"
            : projectEnd === dateISO ? "結束" : "進行中";
        const meta = [rangePoint, statusLabel(p.status), calendarSyncLabel(p), projectClientName(p) || "未填客戶"].filter(Boolean).join("｜");
        const title = [p.name || "未命名專案", projectClientName(p), `${p.startDate || ""}～${projectEnd || ""}`, statusLabel(p.status), calendarSyncLabel(p)].filter(Boolean).join("｜");
        return `<div class="calendar-project status-${escapeHtml(p.status || "planning")}" title="${escapeHtml(title)}"><span class="calendar-project-name">${escapeHtml(p.name || "未命名專案")}</span><span class="calendar-project-meta">${escapeHtml(meta)}</span></div>`;
      }).join("");
      more = activeProjects.length > 6
        ? `<div class="calendar-more">另有 ${escapeHtml(String(activeProjects.length - 6))} 個專案</div>`
        : "";
      if (!activeProjects.length) entries = `<div class="calendar-empty">無專案檔期</div>`;
    } else {
      const inventory = buildInventoryMap();
      const equipmentRows = Array.from(usage.entries()).sort(([a], [b]) => a.localeCompare(b, "zh-Hant"));
      badge = hasOver
        ? `<span class="calendar-badge">超用</span>`
        : equipmentRows.length ? `<span class="calendar-badge ok">OK</span>` : "";
      action = hasOver
        ? `<button type="button" class="btn ghost small overuse-btn" data-date="${escapeHtml(dateISO)}">查看超用</button>`
        : "";
      entries = equipmentRows.slice(0, 6).map(([name, detail]) => {
        const available = inventory.has(name) ? inventory.get(name) : 0;
        const isOver = detail.required > available;
        const title = (detail.projects || []).map(p => `${p.projectName} × ${p.qty}`).join("、");
        return `<div class="calendar-equipment${isOver ? " over" : ""}" title="${escapeHtml(title)}"><b>${escapeHtml(name)}</b><span>${escapeHtml(String(detail.required))} / ${escapeHtml(String(available))}</span></div>`;
      }).join("");
      more = equipmentRows.length > 6
        ? `<div class="calendar-more">另有 ${escapeHtml(String(equipmentRows.length - 6))} 項設備</div>`
        : "";
      if (!equipmentRows.length) entries = `<div class="calendar-empty">無設備排程</div>`;
    }

    cell.innerHTML = `
      <div class="calendar-day-header">
        <span>${day}</span>
        <span style="display:flex; align-items:center; gap:6px;">
          ${badge}
          ${action}
        </span>
      </div>
      ${entries}
      ${more}
    `;
    grid.appendChild(cell);
  }
}

/* =========================================================
   14) Modal
========================================================= */
function closeOveruseModal() { dom.overuseModal()?.classList.add("hidden"); }

function openOveruseModal(dateISO) {
  const modal = dom.overuseModal();
  const title = dom.overuseModalTitle();
  const body = dom.overuseModalBody();
  if (!modal || !title || !body) return;

  const data = monthOveruseCache.byDate.get(dateISO);
  title.textContent = `設備超用明細｜${dateISO}`;

  if (!data || !data.over?.length) {
    body.innerHTML = `<p>此日期沒有設備超用。</p>`;
  } else {
    body.innerHTML = data.over.map(o => {
      const shortage = o.required - o.available;
      const projLines = (o.projects || []).map(p => `
        <li style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
          <span>${escapeHtml(p.projectName)}：<b>${escapeHtml(String(p.qty))}</b></span>
          <button type="button" class="btn ghost small jump-project-btn" data-project-id="${escapeHtml(p.projectId)}">前往調整</button>
        </li>
      `).join("");

      return `
        <div class="card" style="border:1px solid #e5e7eb; padding:12px; border-radius:12px;">
          <div style="font-weight:950; font-size:16px;">${escapeHtml(o.equip)}</div>
          <div style="color:#6b7280; font-size:13px; margin-top:4px;">
            需求：<b>${escapeHtml(String(o.required))}</b>　可用：<b>${escapeHtml(String(o.available))}</b>
            　<span style="color:#b91c1c; font-weight:950;">缺口：${escapeHtml(String(shortage))}</span>
          </div>
          <div style="margin-top:10px;">
            <div style="font-weight:900; margin-bottom:6px;">使用場次（專案 → 數量）</div>
            <ul style="margin:0; padding-left:18px; line-height:1.8;">
              ${projLines || "<li>（沒有明細）</li>"}
            </ul>
          </div>
        </div>
      `;
    }).join("");
  }

  modal.classList.remove("hidden");
}

/* =========================================================
   15) Report + CSV (欄位順序已調整)
========================================================= */
function renderReport() {
  const body = dom.reportTableBody();
  const monthInput = dom.reportMonth();
  if (!body || !monthInput) return;

  const mv = monthInput.value;
  if (!mv) return;

  const calculator = financeCalculator();
  const monthly = calculator.monthlySummary(mv);
  const list = monthly.projects;
  body.innerHTML = "";

  let totalInvoiced = 0, totalUnbilled = 0, totalReceived = 0, totalReceivable = 0, totalOutstanding = 0;

  list.forEach(p => {
    const revenueUntaxed = p.reportingRevenueUntaxed ?? getRevenueUntaxed(p);
    const projectTotalTaxed = getProjectTotalTaxed(p);
    const paymentSummary = calculator.projectPaymentSummary(p);
    const cost = p.reportingExternalCost ?? getProjectExternalCost(p);
    const profit = revenueUntaxed - cost;
    totalInvoiced += paymentSummary.invoiced;
    totalUnbilled += paymentSummary.unbilled;
    totalReceived += paymentSummary.received;
    totalReceivable += paymentSummary.receivable;
    totalOutstanding += paymentSummary.totalOutstanding;

    const period = `${p.startDate || ""} ~ ${p.endDate || ""}`;
    const quoteModeLabel = getTaxModeFromProject(p) === "taxed" ? "含稅" : "未稅";
    const quotationNumber = p.reportingQuotationNumber || p.confirmedQuotationNumber || projectQuotationNumber(p, state.quotations);

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(p.name)}</td>
      <td>${escapeHtml(quotationNumber || "—")}</td>
      <td>${escapeHtml(projectClientName(p))}</td>
      <td>${escapeHtml(p.location || "")}</td>
      <td>${escapeHtml(period)}</td>
      <td>${escapeHtml(statusLabel(p.status))}</td>
      <td class="num">${escapeHtml(formatMoney(p.reportingQuoteTaxed ?? p.quote ?? 0))}</td>
      <td>${escapeHtml(quoteModeLabel)}</td>
      <td class="num">${escapeHtml(formatMoney(paymentSummary.invoiced))}</td>
      <td class="num">${projectTotalTaxed ? escapeHtml(formatMoney(paymentSummary.unbilled)) : "—"}</td>
      <td class="num">${escapeHtml(formatMoney(paymentSummary.received))}</td>
      <td class="num">${escapeHtml(formatMoney(paymentSummary.receivable))}</td>
      <td class="num">${projectTotalTaxed
        ? escapeHtml(formatMoney(paymentSummary.totalOutstanding))
        : `${escapeHtml(formatMoney(paymentSummary.totalOutstanding))}<div class="table-sub">總價待確認</div>`}</td>
      <td class="num">${escapeHtml(formatMoney(revenueUntaxed || 0))}</td>
      <td class="num">${escapeHtml(formatMoney(cost || 0))}</td>
      <td class="num">${escapeHtml(formatMoney(profit))}</td>
    `;
    body.appendChild(tr);
  });

  // 表格合計
  dom.reportTotalRevenue().textContent = formatMoney(monthly.revenue);
  dom.reportTotalCost().textContent = formatMoney(monthly.externalCost);
  dom.reportTotalProfit().textContent = formatMoney(monthly.profit);
  dom.reportTotalInvoiced() && (dom.reportTotalInvoiced().textContent = formatMoney(totalInvoiced));
  dom.reportTotalUnbilled() && (dom.reportTotalUnbilled().textContent = formatMoney(totalUnbilled));
  dom.reportTotalReceived() && (dom.reportTotalReceived().textContent = formatMoney(totalReceived));
  dom.reportTotalReceivable() && (dom.reportTotalReceivable().textContent = formatMoney(totalReceivable));
  dom.reportTotalOutstanding() && (dom.reportTotalOutstanding().textContent = formatMoney(totalOutstanding));

  // KPI（左大右小）
  dom.kpiMonthRevenue() && (dom.kpiMonthRevenue().textContent = formatMoney(monthly.revenue));
  dom.kpiMonthProfit() && (dom.kpiMonthProfit().textContent = formatMoney(monthly.profit));
  dom.kpiConfirmedQuote() && (dom.kpiConfirmedQuote().textContent = formatMoney(monthly.invoiced));
  dom.kpiReceivedAmount() && (dom.kpiReceivedAmount().textContent = formatMoney(monthly.received));
  dom.kpiClosedRevenue() && (dom.kpiClosedRevenue().textContent = formatMoney(monthly.closedRevenue));
  dom.kpiMonthProjects() && (dom.kpiMonthProjects().textContent = String(list.length));
  dom.reportCompanyOperatingExpense() && (dom.reportCompanyOperatingExpense().textContent = formatMoney(monthly.companyOperatingExpense));
  dom.reportCompanyCapitalExpense() && (dom.reportCompanyCapitalExpense().textContent = formatMoney(monthly.companyCapitalExpense));
  if (dom.reportOperatingBalance()) {
    dom.reportOperatingBalance().textContent = Math.round(monthly.operatingBalance).toLocaleString("zh-TW");
    dom.reportOperatingBalance().classList.toggle("negative-value", monthly.operatingBalance < 0);
  }
}

function exportReportCsv() {
  const mv = dom.reportMonth()?.value;
  if (!mv) return alert("請先選擇月份");

  const list = financeCalculator().monthlySummary(mv).projects;

  // ✅ 欄位順序：期間/狀態 在前；報價/模式 靠近營收前
  const rows = [[
    "專案","報價編號","客戶","地點",
    "期間","狀態",
    "報價金額","報價模式",
    "累計已請款(含稅)","尚未請款(含稅)","累計已收款(含稅)","應收帳款(含稅)","全案待收(含稅)",
    "檔期專案金額(未稅)","外部支出(未稅)","案件毛利(未扣設備折舊及固定費用)","備註"
  ]];

  list.forEach(p => {
    const revenueUntaxed = p.reportingRevenueUntaxed ?? getRevenueUntaxed(p);
    const mode = getTaxModeFromProject(p) === "taxed" ? "含稅" : "未稅";
    const period = `${p.startDate || ""} ~ ${p.endDate || ""}`;
    const cost = p.reportingExternalCost ?? getProjectExternalCost(p);
    const profit = revenueUntaxed - cost;
    const projectTotalTaxed = getProjectTotalTaxed(p);
    const paymentSummary = getProjectPaymentSummary(p.id, projectTotalTaxed);

    rows.push([
      p.name || "",
      p.reportingQuotationNumber || p.confirmedQuotationNumber || projectQuotationNumber(p, state.quotations),
      projectClientName(p),
      p.location || "",
      period,
      statusLabel(p.status),
      String(p.reportingQuoteTaxed ?? parseIntSafe(p.quote)),
      mode,
      String(paymentSummary.invoiced),
      projectTotalTaxed ? String(paymentSummary.unbilled) : "專案總價待確認",
      String(paymentSummary.received),
      String(paymentSummary.receivable),
      projectTotalTaxed
        ? String(paymentSummary.totalOutstanding)
        : `${paymentSummary.totalOutstanding}（專案總價待確認）`,
      String(revenueUntaxed),
      String(cost),
      String(profit),
      p.note || ""
    ]);
  });

  const companyRows = state.companyExpenses
    .filter(expense => !expense.voided && String(expense.expenseDate || "").startsWith(mv))
    .sort((a, b) => String(b.expenseDate || "").localeCompare(String(a.expenseDate || "")));
  rows.push([]);
  rows.push(["公司支出明細"]);
  rows.push(["日期", "性質", "類別", "支出項目", "廠商／收款方", "支出金額", "稅別", "未稅金額", "發票／憑證", "連結設備", "備註"]);
  companyRows.forEach(expense => rows.push([
    expense.expenseDate || "",
    isCompanyCapitalExpense(expense) ? "資本支出" : "營運支出",
    ({ rent: "房租／倉租", utilities: "水電／網路／電話", payroll: "薪資／勞務／獎金", insurance: "保險／勞健保", software: "軟體／訂閱", equipment_purchase: "設備購買", equipment_maintenance: "設備維修／保養", office: "辦公／行政", marketing: "行銷／業務", professional: "專業服務／稅務", other: "其他" })[expense.category] || "其他",
    expense.name || "",
    expense.vendor || "",
    String(parseIntSafe(expense.amount)),
    expense.taxMode === "untaxed" ? "未稅" : "含稅",
    String(getCompanyExpenseUntaxed(expense)),
    expense.receiptNumber || "",
    expense.equipmentName || "",
    expense.note || ""
  ]));

  const csv = "\uFEFF" + rows.map(r =>
    r.map(x => `"${String(x).replaceAll('"', '""')}"`).join(",")
  ).join("\n");

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  const a = document.createElement("a");
  a.href = url;
  a.download = `月報表_${mv}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* =========================================================
   16) Tabs + Today
========================================================= */
function bindTabs() {
  const activateTab = btn => {
    if (!btn) return;
    dom.tabButtons().forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    $all(".tab-group").forEach(group => group.classList.toggle("has-active", group.contains(btn)));

    const tab = btn.dataset.tab;
    dom.tabPanels().forEach(p => p.classList.remove("active"));
    $(`#tab-${tab}`)?.classList.add("active");
    rememberTab(tab);

    if (tab === "calendar") renderCalendar();
    if (tab === "report") renderReport();
  };
  dom.tabButtons().forEach(btn => {
    btn.addEventListener("click", () => activateTab(btn));
  });
  const remembered = dom.tabButtons().find(btn => btn.dataset.tab === rememberedTab() && !btn.classList.contains("hidden"));
  activateTab(remembered || dom.tabButtons().find(btn => btn.classList.contains("active")) || dom.tabButtons()[0]);
}

function renderToday() {
  const el = dom.todayLabel();
  if (!el) return;
  const now = new Date();
  el.textContent = `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())}`;
}

/* =========================================================
   17) Realtime
========================================================= */
function detachListeners() {
  realtimeUnsubscribers.forEach(unsubscribe => unsubscribe());
  realtimeUnsubscribers = [];

  state.projects = [];
  state.customers = [];
  state.equipments = [];
  state.payments = [];
  state.receipts = [];
  state.quotations = [];
  state.quotationItems = [];
  state.expenses = [];
  state.companyExpenses = [];
  openProjectIds.clear();
  selectedProjectIds.clear();
  renderAll();
}

const scheduleRenderAll = createRenderScheduler(renderAll);

function attachRealtimeListeners() {
  const listen = (name, target, errorMessage) => {
    realtimeUnsubscribers.push(subscribeCollection(name, rows => {
      state[target] = rows;
      scheduleRenderAll();
    }, { onError: () => alert(errorMessage) }));
  };
  listen("projects", "projects", "讀取專案失敗：請確認 Firestore 權限與登入狀態");
  listen("customers", "customers", "讀取客戶失敗：請確認 Firestore Rules 已包含 customers 權限");
  listen("equipment", "equipments", "讀取設備失敗：請確認 Firestore 權限與登入狀態");
  listen("payments", "payments", "讀取請款／收款失敗：請先更新 Firestore Rules");
  listen("receipts", "receipts", "讀取實際收款紀錄失敗：請先更新新版 Firestore Rules");
  listen("quotations", "quotations", "讀取報價狀態失敗：請確認 Firestore Rules 已包含 quotations 權限");
  listen("quotationItems", "quotationItems", "讀取常用報價項目失敗：請確認 Firestore Rules 已包含 quotationItems 權限");
  listen("expenses", "expenses", "讀取外部支出失敗：請先更新第三階段 Firestore Rules");
  listen("companyExpenses", "companyExpenses", "讀取公司支出失敗：請先更新新版 Firestore Rules");
}

function renderAll() {
  refreshProjectCustomerOptions();
  renderProjectsTable();
  renderEquipmentsTable();
  renderCalendar();
  renderReport();
  refreshEquipUsageDropdowns();
}

/* =========================================================
   18) Bind events
========================================================= */
function bindEvents() {
  if (dom.projectRevenue()) {
    dom.projectRevenue().setAttribute("readonly", "readonly");
    dom.projectRevenue().setAttribute("title", "營收（未稅）會依報價(含稅/未稅)自動換算");
  }

  bindMoneyAutoFormat(dom.projectQuote());
  bindMoneyAutoFormat(dom.projectCost());
  bindMoneyAutoFormat(dom.equipmentPurchasePrice());
  bindMoneyAutoFormat(dom.equipmentResidualValue());

  dom.projectQuote()?.addEventListener("input", syncRevenueFromQuoteToInput);
  dom.projectQuote()?.addEventListener("change", syncRevenueFromQuoteToInput);
  dom.projectQuoteTaxMode()?.addEventListener("change", syncRevenueFromQuoteToInput);
  dom.projectClient()?.addEventListener("input", syncProjectCustomerSelection);
  dom.projectClient()?.addEventListener("change", syncProjectCustomerSelection);

  dom.projectOpenCreate()?.addEventListener("click", () => openProjectDrawer());
  dom.projectDrawerClose()?.addEventListener("click", () => closeProjectDrawer());
  dom.projectDrawer()?.querySelector("[data-drawer-close]")?.addEventListener("click", () => closeProjectDrawer());
  dom.projectReset()?.addEventListener("click", () => {
    resetProjectForm();
    projectFormDirty = true;
    dom.projectName()?.focus();
  });
  dom.equipmentOpenCreate()?.addEventListener("click", () => openEquipmentDrawer());
  dom.equipmentDrawerClose()?.addEventListener("click", () => closeEquipmentDrawer());
  dom.equipmentDrawer()?.querySelector("[data-equipment-close]")?.addEventListener("click", () => closeEquipmentDrawer());
  dom.equipmentReset()?.addEventListener("click", () => {
    resetEquipmentForm();
    equipmentFormDirty = true;
    dom.equipmentName()?.focus();
  });

  dom.projectForm()?.addEventListener("submit", (e) => {
    e.preventDefault();
    upsertProjectFromForm();
  });
  dom.projectForm()?.addEventListener("input", () => { projectFormDirty = true; });
  dom.projectForm()?.addEventListener("change", () => { projectFormDirty = true; });

  dom.addEquipUsage()?.addEventListener("click", () => {
    addEquipUsageRow();
    projectFormDirty = true;
  });
  dom.equipUsageBody()?.addEventListener("click", (e) => {
    const btn = e.target.closest('[data-act="remove-equip-row"]');
    if (!btn) return;
    const rows = $all(".equip-usage-row", dom.equipUsageBody());
    if (rows.length === 1) {
      rows[0].querySelector(".equip-name").value = "";
      rows[0].querySelector(".equip-qty").value = "";
    } else {
      btn.closest(".equip-usage-row")?.remove();
    }
    updateEquipUsageControls();
    projectFormDirty = true;
  });

  const resetProjectPageAndRender = () => {
    projectCurrentPage = 1;
    renderProjectsTable();
  };
  dom.projectSearch()?.addEventListener("input", resetProjectPageAndRender);
  dom.projectMonthFilter()?.addEventListener("change", resetProjectPageAndRender);
  dom.projectSortBy()?.addEventListener("change", resetProjectPageAndRender);
  dom.projectStatusFilter()?.addEventListener("change", (e) => {
    selectedProjectStatus = e.target.value || "all";
    resetProjectPageAndRender();
  });
  dom.projectClearFilters()?.addEventListener("click", () => {
    dom.projectSearch().value = "";
    dom.projectMonthFilter().value = "";
    selectedProjectStatus = "all";
    dom.projectStatusFilter().value = "all";
    forgetUiControls(["projectSearch", "projectMonthFilter", "projectStatusFilter"]);
    resetProjectPageAndRender();
  });
  dom.projectPagination()?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-page]");
    if (!btn || btn.disabled) return;
    projectCurrentPage = Number(btn.dataset.page) || 1;
    renderProjectsTable();
    document.querySelector("#tab-projects .project-toolbar")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  dom.projectPagination()?.addEventListener("change", (e) => {
    const select = e.target.closest("select[data-page-select]");
    if (!select) return;
    projectCurrentPage = Number(select.value) || 1;
    renderProjectsTable();
    document.querySelector("#tab-projects .project-toolbar")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  dom.projectSelectAll()?.addEventListener("change", (e) => {
    $all(".project-select", dom.projectTableBody()).forEach(input => {
      if (input.disabled) return;
      input.checked = e.target.checked;
      if (e.target.checked) selectedProjectIds.add(input.value);
      else selectedProjectIds.delete(input.value);
    });
    const list = getFilteredSortedProjects();
    updateProjectBatchUi(list.slice((projectCurrentPage - 1) * PROJECTS_PER_PAGE, projectCurrentPage * PROJECTS_PER_PAGE));
  });
  dom.projectBatchStatus()?.addEventListener("change", () => {
    const list = getFilteredSortedProjects();
    updateProjectBatchUi(list.slice((projectCurrentPage - 1) * PROJECTS_PER_PAGE, projectCurrentPage * PROJECTS_PER_PAGE));
  });
  dom.projectBatchApply()?.addEventListener("click", applyProjectBatchStatus);
  dom.projectBatchClear()?.addEventListener("click", () => {
    selectedProjectIds.clear();
    if (dom.projectBatchStatus()) dom.projectBatchStatus().value = "";
    renderProjectsTable();
  });
  dom.projectTableBody()?.addEventListener("change", (e) => {
    const input = e.target.closest(".project-select");
    if (!input) return;
    if (input.checked) selectedProjectIds.add(input.value);
    else selectedProjectIds.delete(input.value);
    const list = getFilteredSortedProjects();
    updateProjectBatchUi(list.slice((projectCurrentPage - 1) * PROJECTS_PER_PAGE, projectCurrentPage * PROJECTS_PER_PAGE));
  });

  dom.projectTableBody()?.addEventListener("click", (e) => {
    if (e.target.closest(".project-select")) return;
    const btn = e.target.closest("button[data-act]");
    if (!btn) {
      const row = e.target.closest("tr.project-row[data-id]");
      if (row) toggleProjectDetails(row.dataset.id);
      return;
    }

    const act = btn.dataset.act;
    const id = btn.dataset.id;
    if (!id) return;

    if (act === "toggle") return toggleProjectDetails(id);
    if (act === "collapse") return toggleProjectDetails(id, false);

    if (act === "edit") {
      const p = state.projects.find(x => x.id === id);
      if (p) openProjectDrawer(p);
      return;
    }
    if (act === "duplicate") {
      const p = state.projects.find(x => x.id === id);
      if (p) openProjectDrawer(p, { duplicate: true });
      return;
    }
    if (act === "del") return deleteProject(id);
  });

  dom.equipmentForm()?.addEventListener("submit", (e) => {
    e.preventDefault();
    upsertEquipmentFromForm();
  });
  dom.equipmentForm()?.addEventListener("input", () => { equipmentFormDirty = true; });
  dom.equipmentForm()?.addEventListener("change", () => { equipmentFormDirty = true; });
  dom.equipmentExportCsv()?.addEventListener("click", exportEquipmentCsv);
  dom.equipmentImportCsv()?.addEventListener("click", () => dom.equipmentImportFile()?.click());
  dom.equipmentImportFile()?.addEventListener("change", async event => {
    const file = event.target.files?.[0];
    event.target.value = "";
    await importEquipmentCsv(file);
  });

  dom.equipmentTableBody()?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    if (!id) return;

    if (act === "edit-eq") {
      const eq = state.equipments.find(x => x.id === id);
      if (eq) openEquipmentDrawer(eq);
    } else if (act === "catalog-eq") {
      const eq = state.equipments.find(x => x.id === id);
      if (!eq || !canManageCatalog()) return;
      window.dispatchEvent(new CustomEvent("yaoyan:create-quote-item-from-equipment", { detail: { equipmentId: id } }));
    } else if (act === "del-eq") {
      deleteEquipment(id);
    }
  });
  dom.equipmentSearch()?.addEventListener("input", () => { equipmentCurrentPage = 1; renderEquipmentsTable(); });
  $all("[data-equipment-sort]").forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.equipmentSort;
      if (equipmentSort.key === key) equipmentSort.direction = equipmentSort.direction === "asc" ? "desc" : "asc";
      else equipmentSort = { key, direction: key === "qty" ? "desc" : "asc" };
      equipmentCurrentPage = 1;
      renderEquipmentsTable();
    });
  });
  dom.equipmentPagination()?.addEventListener("click", (e) => {
    const button = e.target.closest("button[data-page]");
    if (!button || button.disabled) return;
    equipmentCurrentPage = Number(button.dataset.page) || 1;
    renderEquipmentsTable();
    document.querySelector("#tab-equipments .panel-head")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  dom.equipmentPagination()?.addEventListener("change", (e) => {
    const select = e.target.closest("select[data-page-select]");
    if (!select) return;
    equipmentCurrentPage = Number(select.value) || 1;
    renderEquipmentsTable();
  });

  const cm = dom.calendarMonth();
  if (cm) {
    const now = new Date();
    cm.value = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
    cm.addEventListener("change", renderCalendar);
  }
  dom.calendarViewButtons().forEach(btn => {
    btn.addEventListener("click", () => setCalendarView(btn.dataset.calendarView));
  });

  const rm = dom.reportMonth();
  if (rm) {
    const now = new Date();
    rm.value = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
    rm.addEventListener("change", renderReport);
  }

  dom.exportCsv()?.addEventListener("click", (e) => {
    e.preventDefault();
    exportReportCsv();
  });

  dom.calendarGrid()?.addEventListener("click", (e) => {
    const btn = e.target.closest(".overuse-btn");
    if (!btn) return;
    openOveruseModal(btn.dataset.date);
  });

  dom.overuseModalClose()?.addEventListener("click", closeOveruseModal);
  dom.overuseModal()?.addEventListener("click", (e) => {
    if (e.target === dom.overuseModal()) closeOveruseModal();
  });

  dom.overuseModalBody()?.addEventListener("click", (e) => {
    const btn = e.target.closest(".jump-project-btn");
    if (!btn) return;

    const pid = btn.dataset.projectId;
    if (!pid) return;

    const p = state.projects.find(x => x.id === pid);
    if (!p) return;

    closeOveruseModal();
    document.querySelector(`button.tab-button[data-tab="projects"]`)?.click();
    openProjectDrawer(p);

    setTimeout(() => {
      dom.equipUsageBody()?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dom.projectDrawer()?.classList.contains("hidden")) closeProjectDrawer();
    if (e.key === "Escape" && !dom.equipmentDrawer()?.classList.contains("hidden")) closeEquipmentDrawer();
  });
  window.addEventListener("beforeunload", (e) => {
    const projectIsDirty = projectFormDirty && !dom.projectDrawer()?.classList.contains("hidden");
    const equipmentIsDirty = equipmentFormDirty && !dom.equipmentDrawer()?.classList.contains("hidden");
    if (!projectIsDirty && !equipmentIsDirty) return;
    e.preventDefault();
    e.returnValue = "";
  });
}

/* =========================================================
   19) Init
========================================================= */
async function init() {
  renderToday();
  ensureAuthUI();
  restoreUiControls(["projectSearch", "projectMonthFilter", "projectStatusFilter", "projectSortBy", "equipmentSearch"]);
  selectedProjectStatus = dom.projectStatusFilter()?.value || "all";
  bindUiControlMemory(["projectSearch", "projectMonthFilter", "projectStatusFilter", "projectSortBy", "equipmentSearch"]);
  bindTabs();
  renderEquipUsageRows(null);

  setupQuoteTaxModeSegmented();

  bindEvents();
  syncRevenueFromQuoteToInput();

  try { await handleRedirectResult?.(); } catch (_) {}

  watchAuth(async (user) => {
    currentUser = user;

    if (!user) {
      currentRole = null;
      currentAccess = null;
      updateAuthUI();
      detachListeners();
      return;
    }

    try { await ensureUserDoc(user); } catch (e) { console.error("❌ ensureUserDoc", e); }

    try {
      currentAccess = await getUserAccess(user);
      currentRole = currentAccess.role;
    }
    catch (e) {
      console.error(e);
      currentRole = "viewer";
      currentAccess = { role: "viewer", approved: false, permissions: {} };
    }

    updateAuthUI();
    detachListeners();
    if (currentAccess.approved) attachRealtimeListeners();
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
