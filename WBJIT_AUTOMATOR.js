// ==UserScript==
// @name         WBJIT Bill Print, Submit, Auto-Refresh & Failed Beneficiary Suite
// @namespace    http://tampermonkey.net/
// @version      2.6
// @description  Four-module WBJIT tool: BILL PRINT, BILL SUBMIT, background-safe AUTO REFRESH, and FAILED BENF (extract & export failed beneficiary CSV)
// @match        *://*.wbifms.gov.in/*
// @match        *://wbifms.gov.in/*
// @match        *://*.wb.gov.in/*
// @match        *://*/*/ebilling/*
// @match        *://*/ebilling/*
// @require      https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    console.log('[WBJIT Suite] Script v2.6 loaded on:', window.location.href);

    const TARGET_OPTIONS = [
        'TR 26A PDF',
        'SANCTION DETAILS',
        'ECS',
        'VOUCHER DETAILS'
    ];

    const PDF_TIMEOUT_MS = 20000;
    const PDF_TIMEOUT_RETRIES = 2;
    const PAGE_TIMEOUT_MS = 12000;
    const STEP_TIMEOUT_MS = 15000;
    const STEP_DELAY_MS = 600;
    const DOWNLOAD_GAP_MS = 450; // Gap between separate file downloads
    const DEFAULT_REFRESH_SEC = 30;
    const MIN_REFRESH_SEC = 5;
    const REFRESH_STORAGE_KEY = 'wbjit-suite.refresh-interval';
    const PRINT_MODE_STORAGE_KEY = 'wbjit-suite.print-mode';

    let activeTab = 'print'; // 'print' | 'submit' | 'refresh' | 'failed'
    let isRunning = false;
    let shouldStop = false;
    let captureResolver = null;
    let isCapturing = false;
    let scannedBills = [];

    // BILL PRINT state
    let fetchedPdfs = new Map();
    let batchOrder = [];
    let failedPrintItems = [];
    let lastMergedUrl = null;

    // BILL SUBMIT state
    let failedSubmitBills = [];

    // FAILED BENEFICIARY EXPORT state
    let failedBeneficiaryRows = [];

    // =========================================================
    // 1. INTERCEPT NEW-TAB PDF OPENS (window.open & <a>.click)
    // =========================================================
    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const originalWindowOpen = win.open.bind(win);
    const originalAnchorClick = HTMLAnchorElement.prototype.click;

    function handleCapturedUrl(url) {
        if (!isCapturing || !captureResolver || !url) return;
        const resolve = captureResolver;
        captureResolver = null;
        resolve(url);
    }

    win.open = function (url, target, features) {
        if (isCapturing) {
            if (url && url !== 'about:blank' && url !== '') {
                handleCapturedUrl(url);
            }
            const mockLocation = {
                _href: '',
                set href(val) {
                    this._href = val;
                    handleCapturedUrl(val);
                },
                get href() { return this._href; },
                assign(val) { handleCapturedUrl(val); },
                replace(val) { handleCapturedUrl(val); }
            };
            return {
                location: mockLocation,
                focus: () => { },
                close: () => { },
                closed: false,
                document: { write: () => { }, close: () => { } }
            };
        }
        return originalWindowOpen(url, target, features);
    };

    HTMLAnchorElement.prototype.click = function () {
        if (isCapturing && this.href && (this.href.startsWith('blob:') || this.target === '_blank' || this.download)) {
            handleCapturedUrl(this.href);
            return;
        }
        return originalAnchorClick.apply(this, arguments);
    };

    // =========================================================
    // 2. COMMON, BACKGROUND TIMER & SIDEBAR HELPERS
    // =========================================================
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const pdfKey = (billNo, optName) => `${billNo}::${optName}`;

    function getSavedPrintMode() {
        try {
            const val = localStorage.getItem(PRINT_MODE_STORAGE_KEY);
            if (val === 'separate' || val === 'merged') return val;
        } catch (_) { }
        return 'merged';
    }

    function getCurrentPrintMode() {
        const checked = document.querySelector('input[name="wbjit-print-mode"]:checked');
        const mode = checked?.value === 'separate' ? 'separate' : 'merged';
        try {
            localStorage.setItem(PRINT_MODE_STORAGE_KEY, mode);
        } catch (_) { }
        return mode;
    }

    function getSavedRefreshInterval() {
        try {
            const val = parseInt(localStorage.getItem(REFRESH_STORAGE_KEY), 10);
            if (!isNaN(val) && val >= MIN_REFRESH_SEC) return val;
        } catch (_) { }
        return DEFAULT_REFRESH_SEC;
    }

    function getCurrentRefreshInterval() {
        const input = document.getElementById('wbjit-refresh-interval');
        const parsed = parseInt(input?.value, 10);
        const safeVal = !isNaN(parsed) && parsed >= MIN_REFRESH_SEC ? parsed : DEFAULT_REFRESH_SEC;
        if (input && String(safeVal) !== input.value) {
            input.value = String(safeVal);
        }
        try {
            localStorage.setItem(REFRESH_STORAGE_KEY, String(safeVal));
        } catch (_) { }
        return safeVal;
    }

    // Web Worker timer avoids Chrome/Edge throttling in background tabs or minimized windows
    function backgroundWaitSeconds(totalSec, onTick) {
        return new Promise((resolve) => {
            let remaining = totalSec;
            if (onTick) onTick(remaining);

            let worker = null;
            let blobUrl = null;
            let fallbackTimer = null;

            const cleanup = () => {
                if (worker) { worker.terminate(); worker = null; }
                if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
                if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
                resolve();
            };

            const handleTick = () => {
                if (shouldStop) return cleanup();
                remaining--;
                if (remaining <= 0) return cleanup();
                if (onTick) onTick(remaining);
            };

            try {
                const code = `setInterval(function() { self.postMessage('tick'); }, 1000);`;
                const blob = new Blob([code], { type: 'application/javascript' });
                blobUrl = URL.createObjectURL(blob);
                worker = new Worker(blobUrl);
                worker.onmessage = handleTick;
                worker.onerror = () => {
                    if (worker) { worker.terminate(); worker = null; }
                    fallbackTimer = setInterval(handleTick, 1000);
                };
            } catch (_) {
                fallbackTimer = setInterval(handleTick, 1000);
            }
        });
    }

    function isLoaderVisible() {
        const overlay = document.querySelector('ngx-ui-loader .ngx-overlay');
        if (!overlay) return false;
        if (overlay.classList.contains('loading-foreground')) return true;
        const style = window.getComputedStyle(overlay);
        return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity || '0') > 0.1;
    }

    async function waitForLoaderDone(timeoutMs = STEP_TIMEOUT_MS) {
        await sleep(250);
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            if (!isLoaderVisible()) {
                await sleep(250);
                if (!isLoaderVisible()) return true;
            }
            await sleep(150);
        }
        return false;
    }

    async function waitForElement(selectorOrFn, timeoutMs = STEP_TIMEOUT_MS) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const el = typeof selectorOrFn === 'function'
                ? selectorOrFn()
                : document.querySelector(selectorOrFn);
            if (el) return el;
            await sleep(150);
        }
        return null;
    }

    async function navigateViaSidebar(sidebarAriaLabel, submenuHref, fallbackText) {
        const sidebarBtn = await waitForElement(`button.sidebar-icon-btn[aria-label="${sidebarAriaLabel}"]`, 8000);
        if (!sidebarBtn) throw new Error(`Sidebar "${sidebarAriaLabel}" button not found`);
        sidebarBtn.click();

        const link = await waitForElement(() => {
            return document.querySelector(`a.submenu-link[href="${submenuHref}"]`) ||
                Array.from(document.querySelectorAll('.floating-submenu a.submenu-link')).find(
                    a => a.textContent.trim().toLowerCase().includes(fallbackText.toLowerCase())
                );
        }, 6000);
        if (!link) throw new Error(`Submenu "${fallbackText}" link not found`);
        link.click();

        await waitForLoaderDone(STEP_TIMEOUT_MS);
        await sleep(500);
    }

    async function navigateToGeneratedBillList() {
        await navigateViaSidebar('JIT-Billing', '/ebilling/generated-jit-bill', 'Bill List');
        const table = await waitForElement('ebilling-generated-bills table.p-datatable-table', STEP_TIMEOUT_MS);
        if (!table) throw new Error('Generated Bill List table did not load');
        await waitForLoaderDone(STEP_TIMEOUT_MS);
        await sleep(500);
    }

    /**
     * Navigates to the failed bill/beneficiary report via Report -> Payments -> Bill Wise Failed Report
     * (supporting direct links and legacy Report -> Beneficiary fallback).
     */
    async function navigateToFailedBeneficiaryReport() {
        const sidebarBtn = await waitForElement('button.sidebar-icon-btn[aria-label="Report"]', 8000);
        if (!sidebarBtn) throw new Error('Sidebar "Report" button not found');
        sidebarBtn.click();

        const findReportLink = () => {
            return document.querySelector('a.submenu-link[href="/ebilling/failed-transaction-beneficiary-report"]') ||
                Array.from(document.querySelectorAll('.floating-submenu a.submenu-link')).find((a) => {
                    const text = a.textContent.trim().toLowerCase();
                    return text.includes('bill wise failed report') ||
                        text.includes('failed transaction beneficiary report');
                });
        };

        const firstMatch = await waitForElement(() => {
            const directLink = findReportLink();
            if (directLink) return { type: 'link', el: directLink };
            const parents = Array.from(document.querySelectorAll('.floating-submenu div.submenu-link.submenu-link--parent'));
            const parent = parents.find(el => el.textContent.trim().toLowerCase().includes('payments')) ||
                parents.find(el => el.textContent.trim().toLowerCase().includes('beneficiary'));
            return parent ? { type: 'parent', el: parent } : null;
        }, 6000);
        if (!firstMatch) throw new Error('Submenu "Payments" / "Bill Wise Failed Report" not found');

        let reportLink = firstMatch.type === 'link' ? firstMatch.el : null;
        if (firstMatch.type === 'parent') {
            firstMatch.el.click();
            reportLink = await waitForElement(findReportLink, 6000);
        }
        if (!reportLink) throw new Error('Submenu "Bill Wise Failed Report" link not found');
        reportLink.click();

        const table = await waitForElement('jitbilling-failed-transaction-beneficiary-report table.p-datatable-table', STEP_TIMEOUT_MS);
        if (!table) throw new Error('Bill Wise Failed Report table did not load');
        await waitForLoaderDone(STEP_TIMEOUT_MS);
        await sleep(500);
    }

    function resolveScopeElement(scope = 'ebilling-generated-bills') {
        if (typeof scope === 'string') return document.querySelector(scope);
        return scope;
    }

    function getPaginator(scope = 'ebilling-generated-bills') {
        const root = resolveScopeElement(scope);
        return root ? root.querySelector('p-paginator') : null;
    }

    function getCurrentPageState(scope = 'ebilling-generated-bills') {
        const root = resolveScopeElement(scope);
        const paginator = getPaginator(root);
        const report = paginator?.querySelector('.p-paginator-current')?.textContent.trim() || '';
        const firstRow = root?.querySelector('tbody.p-datatable-tbody > tr')?.textContent.trim() || '';
        return `${report}|${firstRow}`;
    }

    function isButtonDisabled(btn) {
        return !btn || btn.disabled || btn.classList.contains('p-disabled');
    }

    async function waitForPageChange(prevState, scope = 'ebilling-generated-bills') {
        const start = Date.now();
        while (Date.now() - start < PAGE_TIMEOUT_MS) {
            await sleep(150);
            if (isLoaderVisible()) continue;
            if (getCurrentPageState(scope) !== prevState) {
                await sleep(300);
                return true;
            }
        }
        return false;
    }

    async function goToFirstPage(scope = 'ebilling-generated-bills') {
        const paginator = getPaginator(scope);
        if (!paginator) return;
        const firstBtn = paginator.querySelector('.p-paginator-first');
        if (!isButtonDisabled(firstBtn)) {
            const prevState = getCurrentPageState(scope);
            firstBtn.click();
            await waitForPageChange(prevState, scope);
        }
    }

    async function goToNextPage(scope = 'ebilling-generated-bills') {
        const paginator = getPaginator(scope);
        if (!paginator) return false;
        const nextBtn = paginator.querySelector('.p-paginator-next');
        if (isButtonDisabled(nextBtn)) return false;

        const prevState = getCurrentPageState(scope);
        nextBtn.click();
        await waitForPageChange(prevState, scope);
        return true;
    }

    function getCurrentPageRows() {
        const rows = document.querySelectorAll('ebilling-generated-bills table.p-datatable-table tbody.p-datatable-tbody > tr');
        const bills = [];
        rows.forEach((tr) => {
            const tds = tr.querySelectorAll('td');
            if (tds.length < 8) return;
            const refNo = tr.querySelector('.ref-number')?.textContent.trim() || '';
            const billNo = tds[2]?.textContent.trim() || '';
            const billDate = tds[3]?.textContent.trim() || '';
            const dropdown = tr.querySelector('p-dropdown.bill-action-dropdown .p-dropdown');
            const ellipsisBtn = tr.querySelector('button.jit-btn.elipsis');
            if (billNo) {
                bills.push({ refNo, billNo, billDate, tr, dropdown, ellipsisBtn });
            }
        });
        return bills;
    }

    /**
     * Fetches a PDF URL with an abort timeout and validates its %PDF- header.
     */
    async function fetchPdfBytes(url, timeoutMs = PDF_TIMEOUT_MS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, { credentials: 'include', signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const buffer = await res.arrayBuffer();
            const header = new TextDecoder().decode(buffer.slice(0, 5));
            if (!header.startsWith('%PDF-')) {
                throw new Error('Response is not a valid PDF');
            }
            return buffer;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                throw new Error('Timed out downloading PDF');
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function waitForCapturedPdf(timeoutMs) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (captureResolver) {
                    captureResolver = null;
                    reject(new Error('Timed out waiting for PDF'));
                }
            }, timeoutMs);

            captureResolver = (url) => {
                clearTimeout(timer);
                resolve(url);
            };
        });
    }

    async function waitForDropdownItems(timeoutMs = 5000) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const items = document.querySelectorAll('body > div.p-dropdown-panel li.p-dropdown-item, .p-overlay li.p-dropdown-item');
            if (items.length > 0) return Array.from(items);
            await sleep(100);
        }
        return [];
    }

    function triggerBrowserDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        originalAnchorClick.call(a);
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // =========================================================
    // 3. FLOATING DRAGGABLE UI (STARTS MINIMIZED + LIVE STATUS DOT)
    // =========================================================
    function createUI() {
        if (document.getElementById('wbjit-suite-box')) return;

        const savedInterval = getSavedRefreshInterval();
        const savedPrintMode = getSavedPrintMode();

        const docCheckboxesHtml = TARGET_OPTIONS.map((opt) => `
            <label class="wbjit-doc-item">
                <input type="checkbox" class="wbjit-doc-cb" value="${opt}" checked>
                <span>${opt}</span>
            </label>
        `).join('');

        const box = document.createElement('div');
        box.id = 'wbjit-suite-box';
        box.innerHTML = `
            <style>
                #wbjit-suite-box {
                    position: fixed; top: 80px; right: 20px; width: 410px;
                    max-width: calc(100vw - 24px); box-sizing: border-box;
                    background: #1e293b; color: #f8fafc; border-radius: 10px;
                    box-shadow: 0 10px 25px rgba(0,0,0,0.4); z-index: 999999;
                    font-family: system-ui, -apple-system, sans-serif; font-size: 13px;
                    border: 1px solid #334155; overflow: hidden;
                }
                #wbjit-suite-box *, #wbjit-suite-box *::before, #wbjit-suite-box *::after {
                    box-sizing: border-box;
                }
                #wbjit-suite-box button {
                    font-family: inherit; box-shadow: none; min-width: 0; margin: 0;
                    text-transform: none; letter-spacing: normal;
                }
                #wbjit-header {
                    background: #0f172a; padding: 9px 12px; cursor: move;
                    display: flex; justify-content: space-between; align-items: center;
                    font-weight: 600; border-bottom: 1px solid #334155; user-select: none;
                }
                .wbjit-header-title {
                    display: flex; align-items: center; gap: 8px;
                }
                #wbjit-live-dot {
                    width: 9px; height: 9px; border-radius: 50%;
                    background: #475569; display: inline-block; flex-shrink: 0;
                    transition: background 0.2s ease;
                }
                #wbjit-live-dot.running {
                    background: #22c55e;
                    box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.7);
                    animation: wbjit-pulse 1.5s infinite;
                }
                @keyframes wbjit-pulse {
                    0%   { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.75); }
                    70%  { box-shadow: 0 0 0 7px rgba(34, 197, 94, 0); }
                    100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0); }
                }
                #wbjit-suite-box #wbjit-tabs {
                    display: none; grid-template-columns: repeat(4, minmax(0, 1fr));
                    width: 100%; background: #0f172a; border-bottom: 1px solid #334155;
                }
                #wbjit-suite-box #wbjit-tabs button.wbjit-tab {
                    width: 100%; padding: 8px 2px; border: none; border-radius: 0;
                    background: transparent; color: #94a3b8; font-weight: 600;
                    font-size: 10.5px; line-height: 1.2; cursor: pointer;
                    border-bottom: 2px solid transparent; transition: all 0.15s;
                    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                }
                #wbjit-suite-box #wbjit-tabs button.wbjit-tab:hover {
                    color: #e2e8f0; background: rgba(255,255,255,0.04);
                }
                #wbjit-suite-box #wbjit-tabs button.wbjit-tab.active {
                    color: #fff; background: #1e293b; border-bottom: 2px solid #ea580c;
                }
                #wbjit-body { display: none; padding: 10px 12px; }
                .wbjit-section-label {
                    font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px;
                    color: #94a3b8; margin-bottom: 5px; font-weight: 600;
                }
                #wbjit-doc-grid {
                    display: grid; grid-template-columns: 1fr 1fr; gap: 5px 8px;
                    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
                    padding: 7px 8px; margin-bottom: 8px;
                }
                .wbjit-doc-item {
                    display: flex; align-items: center; gap: 6px;
                    font-size: 11.5px; cursor: pointer; color: #e2e8f0;
                }
                #wbjit-mode-box {
                    display: flex; flex-direction: column; gap: 5px;
                    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
                    padding: 7px 8px; margin-bottom: 8px;
                }
                .wbjit-mode-item {
                    display: flex; align-items: center; gap: 6px;
                    font-size: 11.5px; cursor: pointer; color: #e2e8f0;
                }
                #wbjit-search {
                    width: 100%; box-sizing: border-box; margin-top: 6px;
                    padding: 6px 8px; border-radius: 6px; border: 1px solid #334155;
                    background: #0f172a; color: #f8fafc; font-size: 12px; outline: none;
                }
                #wbjit-search:focus { border-color: #ea580c; }
                #wbjit-search::placeholder { color: #64748b; }
                #wbjit-bill-list {
                    max-height: 170px; overflow-y: auto; background: #0f172a;
                    border: 1px solid #334155; border-radius: 6px; padding: 6px;
                    margin: 6px 0 8px 0;
                }
                .wbjit-bill-item {
                    display: flex; align-items: center; gap: 8px;
                    padding: 4px 2px; border-bottom: 1px solid #1e293b; cursor: pointer;
                }
                .wbjit-bill-item:last-child { border-bottom: none; }
                .wbjit-bill-item.wbjit-hidden { display: none; }
                .wbjit-page-tag {
                    margin-left: auto; font-size: 10px; background: #334155;
                    color: #cbd5e1; padding: 1px 5px; border-radius: 4px;
                }
                .wbjit-btn-row { display: flex; gap: 6px; margin-top: 8px; }
                #wbjit-suite-box .wbjit-btn {
                    flex: 1; padding: 7px 10px; border: none; border-radius: 6px;
                    font-weight: 600; cursor: pointer; font-size: 12px; color: #fff;
                }
                #wbjit-suite-box #wbjit-scan {
                    background: #2563eb;
                    flex: 0 0 auto;
                    width: auto;
                    padding: 4px 10px;
                    white-space: nowrap;
                }
                #wbjit-suite-box #wbjit-start-print { background: #ea580c; }
                #wbjit-suite-box #wbjit-retry-print { background: #d97706; display: none; }
                #wbjit-suite-box #wbjit-start-submit { background: #16a34a; }
                #wbjit-suite-box #wbjit-retry-submit { background: #d97706; display: none; }
                #wbjit-suite-box #wbjit-start-refresh { background: #0891b2; }
                #wbjit-suite-box #wbjit-start-failed { background: #7c3aed; }
                #wbjit-suite-box #wbjit-download-failed-csv { background: #0284c7; display: none; }
                #wbjit-suite-box #wbjit-stop { background: #dc2626; display: none; }
                #wbjit-output-row { display: none; margin-top: 6px; }
                #wbjit-suite-box #wbjit-open-pdf { background: #16a34a; }
                #wbjit-suite-box #wbjit-download-pdf { background: #0284c7; }
                #wbjit-suite-box #wbjit-toggle { background: none; border: none; border-radius: 4px; color: #94a3b8; cursor: pointer; font-size: 16px; line-height: 1; padding: 0 4px; }
                #wbjit-status {
                    margin-top: 8px; font-size: 11.5px; color: #cbd5e1;
                    background: #0f172a; padding: 6px 8px; border-radius: 6px;
                    min-height: 36px; max-height: 120px; overflow-y: auto; white-space: pre-wrap;
                }
                .wbjit-controls-top {
                    display: flex; justify-content: space-between; align-items: center;
                    font-size: 12px; color: #94a3b8;
                }
                .wbjit-controls-top label { cursor: pointer; display: flex; align-items: center; gap: 5px; }
                .wbjit-info-box {
                    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
                    padding: 8px; font-size: 11.5px; color: #94a3b8; line-height: 1.45;
                }
                .wbjit-refresh-setting {
                    display: flex; align-items: center; justify-content: space-between;
                    margin-top: 8px; background: #0f172a; border: 1px solid #334155;
                    border-radius: 6px; padding: 6px 8px; font-size: 12px; color: #e2e8f0;
                }
                #wbjit-refresh-interval {
                    width: 72px; padding: 4px 6px; border-radius: 5px;
                    border: 1px solid #475569; background: #1e293b; color: #f8fafc;
                    font-size: 12px; text-align: center; outline: none;
                }
                #wbjit-refresh-interval:focus { border-color: #0891b2; }
            </style>
            <div id="wbjit-header">
                <div class="wbjit-header-title">
                    <span id="wbjit-live-dot" title="Idle"></span>
                    <span>WBJIT Bill Suite (v2.6)</span>
                </div>
                <button id="wbjit-toggle" title="Expand/Minimize">+</button>
            </div>
            <div id="wbjit-tabs">
                <button id="tab-print" class="wbjit-tab active">BILL PRINT</button>
                <button id="tab-submit" class="wbjit-tab">BILL SUBMIT</button>
                <button id="tab-refresh" class="wbjit-tab">AUTO REFRESH</button>
                <button id="tab-failed" class="wbjit-tab">FAILED BENF</button>
            </div>
            <div id="wbjit-body">
                <!-- Shared Bill Selector (hidden on AUTO REFRESH tab) -->
                <div id="wbjit-shared-selector">
                    <div class="wbjit-controls-top">
                        <label><input type="checkbox" id="wbjit-select-all" checked> Select All (<span id="wbjit-count">0</span>)</label>
                        <button id="wbjit-scan" class="wbjit-btn">Scan All Pages</button>
                    </div>
                    <input type="text" id="wbjit-search" placeholder="Search bill no, date, or page (e.g. P2)..." autocomplete="off">
                    <div id="wbjit-bill-list">Click "Scan All Pages" when ready.</div>
                </div>

                <!-- BILL PRINT Controls -->
                <div id="wbjit-panel-print">
                    <div class="wbjit-section-label">PDF Types & Order</div>
                    <div id="wbjit-doc-grid">${docCheckboxesHtml}</div>

                    <div class="wbjit-section-label">Output Mode</div>
                    <div id="wbjit-mode-box">
                        <label class="wbjit-mode-item">
                            <input type="radio" name="wbjit-print-mode" value="merged" ${savedPrintMode === 'merged' ? 'checked' : ''}>
                            <span>Single Merged PDF (with blank separator)</span>
                        </label>
                        <label class="wbjit-mode-item">
                            <input type="radio" name="wbjit-print-mode" value="separate" ${savedPrintMode === 'separate' ? 'checked' : ''}>
                            <span>Separate PDF per Bill (<code>&lt;BillNo&gt;.pdf</code> in Downloads)</span>
                        </label>
                    </div>

                    <div class="wbjit-btn-row">
                        <button id="wbjit-start-print" class="wbjit-btn">${savedPrintMode === 'separate' ? 'Download Bill PDFs' : 'Merge & Open PDF'}</button>
                        <button id="wbjit-retry-print" class="wbjit-btn">Retry Failed (0)</button>
                    </div>
                    <div id="wbjit-output-row" class="wbjit-btn-row">
                        <button id="wbjit-open-pdf" class="wbjit-btn">Open Merged PDF</button>
                        <button id="wbjit-download-pdf" class="wbjit-btn">Download PDF</button>
                    </div>
                </div>

                <!-- BILL SUBMIT Controls -->
                <div id="wbjit-panel-submit" style="display:none;">
                    <div class="wbjit-btn-row">
                        <button id="wbjit-start-submit" class="wbjit-btn">Submit Selected Bills</button>
                        <button id="wbjit-retry-submit" class="wbjit-btn">Retry Failed (0)</button>
                    </div>
                </div>

                <!-- AUTO REFRESH Controls -->
                <div id="wbjit-panel-refresh" style="display:none;">
                    <div class="wbjit-info-box">
                        Starts with <b>BT Report → Received FTO</b>, then alternates <b>Bill List ↔ Received FTO</b> silently — even in background tabs or minimized windows.
                    </div>
                    <div class="wbjit-refresh-setting">
                        <label for="wbjit-refresh-interval">Interval (seconds, min ${MIN_REFRESH_SEC}):</label>
                        <input type="number" id="wbjit-refresh-interval" min="${MIN_REFRESH_SEC}" max="600" value="${savedInterval}">
                    </div>
                    <div class="wbjit-btn-row">
                        <button id="wbjit-start-refresh" class="wbjit-btn">Start Auto Refresh</button>
                    </div>
                </div>

                <!-- FAILED BENF Controls -->
                <div id="wbjit-panel-failed" style="display:none;">
                    <div class="wbjit-info-box">
                        Opens <b>Report → Payments → Bill Wise Failed Report</b>, collects all failed Bill Numbers across every page, searches each in <b>Bill/FTO Search</b>, extracts failed beneficiary details, and exports a single <b>CSV</b>.
                    </div>
                    <div class="wbjit-btn-row">
                        <button id="wbjit-start-failed" class="wbjit-btn">Fetch &amp; Export CSV</button>
                        <button id="wbjit-download-failed-csv" class="wbjit-btn">Download CSV</button>
                    </div>
                </div>

                <!-- Shared Stop & Status -->
                <div class="wbjit-btn-row">
                    <button id="wbjit-stop" class="wbjit-btn">Stop</button>
                </div>
                <div id="wbjit-status">Ready.</div>
            </div>
        `;
        document.body.appendChild(box);

        // Update print button label when output mode changes
        box.querySelectorAll('input[name="wbjit-print-mode"]').forEach((radio) => {
            radio.addEventListener('change', () => {
                const mode = getCurrentPrintMode();
                box.querySelector('#wbjit-start-print').textContent =
                    mode === 'separate' ? 'Download Bill PDFs' : 'Merge & Open PDF';
            });
        });

        // Save refresh interval on change
        box.querySelector('#wbjit-refresh-interval').addEventListener('change', getCurrentRefreshInterval);

        // Draggable
        const header = box.querySelector('#wbjit-header');
        let offsetX = 0, offsetY = 0, dragging = false;
        header.addEventListener('mousedown', (e) => {
            if (e.target.id === 'wbjit-toggle') return;
            dragging = true;
            offsetX = e.clientX - box.getBoundingClientRect().left;
            offsetY = e.clientY - box.getBoundingClientRect().top;
        });
        document.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            box.style.left = `${e.clientX - offsetX}px`;
            box.style.top = `${e.clientY - offsetY}px`;
            box.style.right = 'auto';
        });
        document.addEventListener('mouseup', () => { dragging = false; });

        // Minimize/Expand (starts minimized)
        const body = box.querySelector('#wbjit-body');
        const tabsBar = box.querySelector('#wbjit-tabs');
        const toggleBtn = box.querySelector('#wbjit-toggle');
        toggleBtn.addEventListener('click', () => {
            const hidden = body.style.display === 'none' || getComputedStyle(body).display === 'none';
            body.style.display = hidden ? 'block' : 'none';
            tabsBar.style.display = hidden ? 'grid' : 'none';
            toggleBtn.textContent = hidden ? '−' : '+';
        });

        // Tab Switching
        function switchTab(tab) {
            if (isRunning) return;
            activeTab = tab;
            box.querySelector('#tab-print').classList.toggle('active', tab === 'print');
            box.querySelector('#tab-submit').classList.toggle('active', tab === 'submit');
            box.querySelector('#tab-refresh').classList.toggle('active', tab === 'refresh');
            box.querySelector('#tab-failed').classList.toggle('active', tab === 'failed');

            const showBillSelector = tab === 'print' || tab === 'submit';
            box.querySelector('#wbjit-shared-selector').style.display = showBillSelector ? 'block' : 'none';
            box.querySelector('#wbjit-panel-print').style.display = tab === 'print' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-submit').style.display = tab === 'submit' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-refresh').style.display = tab === 'refresh' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-failed').style.display = tab === 'failed' ? 'block' : 'none';
        }
        box.querySelector('#tab-print').addEventListener('click', () => switchTab('print'));
        box.querySelector('#tab-submit').addEventListener('click', () => switchTab('submit'));
        box.querySelector('#tab-refresh').addEventListener('click', () => switchTab('refresh'));
        box.querySelector('#tab-failed').addEventListener('click', () => switchTab('failed'));

        // Live search filter
        const searchInput = box.querySelector('#wbjit-search');
        const selectAllCb = box.querySelector('#wbjit-select-all');

        function applySearchFilter() {
            const q = searchInput.value.trim().toLowerCase();
            const items = box.querySelectorAll('.wbjit-bill-item');
            let visibleCount = 0;
            let visibleChecked = 0;

            items.forEach((item) => {
                const text = item.getAttribute('data-search') || '';
                const matches = !q || text.includes(q);
                item.classList.toggle('wbjit-hidden', !matches);
                if (matches) {
                    visibleCount++;
                    if (item.querySelector('.wbjit-bill-cb')?.checked) visibleChecked++;
                }
            });

            selectAllCb.checked = visibleCount > 0 && visibleChecked === visibleCount;
            selectAllCb.indeterminate = visibleChecked > 0 && visibleChecked < visibleCount;
        }

        searchInput.addEventListener('input', applySearchFilter);

        selectAllCb.addEventListener('change', () => {
            box.querySelectorAll('.wbjit-bill-item:not(.wbjit-hidden) .wbjit-bill-cb').forEach((cb) => {
                cb.checked = selectAllCb.checked;
            });
            selectAllCb.indeterminate = false;
        });

        box.querySelector('#wbjit-bill-list').addEventListener('change', (e) => {
            if (e.target.classList.contains('wbjit-bill-cb')) applySearchFilter();
        });

        // Action Buttons
        box.querySelector('#wbjit-scan').addEventListener('click', scanAllPages);
        box.querySelector('#wbjit-start-print').addEventListener('click', () => runPrintBatch(false));
        box.querySelector('#wbjit-retry-print').addEventListener('click', () => runPrintBatch(true));
        box.querySelector('#wbjit-start-submit').addEventListener('click', () => runSubmitBatch(false));
        box.querySelector('#wbjit-retry-submit').addEventListener('click', () => runSubmitBatch(true));
        box.querySelector('#wbjit-start-refresh').addEventListener('click', runAutoRefresh);
        box.querySelector('#wbjit-start-failed').addEventListener('click', runFailedBeneficiaryExport);
        box.querySelector('#wbjit-download-failed-csv').addEventListener('click', () => {
            if (failedBeneficiaryRows.length > 0) {
                downloadFailedBeneficiaryCsv(failedBeneficiaryRows);
            }
        });
        box.querySelector('#wbjit-stop').addEventListener('click', () => {
            shouldStop = true;
            setStatus('Stopping...');
        });

        box.querySelector('#wbjit-open-pdf').addEventListener('click', () => {
            if (lastMergedUrl) originalWindowOpen(lastMergedUrl, '_blank');
        });
        box.querySelector('#wbjit-download-pdf').addEventListener('click', () => {
            if (!lastMergedUrl) return;
            const today = new Date().toISOString().slice(0, 10);
            const a = document.createElement('a');
            a.href = lastMergedUrl;
            a.download = `WBJIT_Merged_Bills_${today}.pdf`;
            document.body.appendChild(a);
            originalAnchorClick.call(a);
            a.remove();
        });
    }

    function setStatus(msg) {
        const el = document.getElementById('wbjit-status');
        if (el) el.textContent = msg;
    }

    function setLiveDot(active, tooltipText = 'Idle') {
        const dot = document.getElementById('wbjit-live-dot');
        if (!dot) return;
        dot.classList.toggle('running', active);
        dot.title = tooltipText;
    }

    function updateRetryButtons() {
        const rp = document.getElementById('wbjit-retry-print');
        if (rp) {
            rp.style.display = failedPrintItems.length > 0 && !isRunning ? 'block' : 'none';
            rp.textContent = `Retry Failed (${failedPrintItems.length})`;
        }
        const rs = document.getElementById('wbjit-retry-submit');
        if (rs) {
            rs.style.display = failedSubmitBills.length > 0 && !isRunning ? 'block' : 'none';
            rs.textContent = `Retry Failed (${failedSubmitBills.length})`;
        }
        const df = document.getElementById('wbjit-download-failed-csv');
        if (df) {
            df.style.display = failedBeneficiaryRows.length > 0 && !isRunning ? 'block' : 'none';
            df.textContent = `Download CSV (${failedBeneficiaryRows.length})`;
        }
    }

    function setRunningUI(running, jobLabel = 'Running...') {
        isRunning = running;
        document.getElementById('wbjit-start-print').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-submit').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-refresh').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-failed').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-stop').style.display = running ? 'block' : 'none';
        setLiveDot(running, running ? jobLabel : 'Idle');
        updateRetryButtons();
    }

    // =========================================================
    // 4. MANUAL SCAN ALL PAGES INTO CHECKLIST
    // =========================================================
    async function scanAllPages() {
        if (isRunning) return;
        if (!document.querySelector('ebilling-generated-bills')) {
            alert('Please go to the Generated Bills list page to scan.');
            return;
        }
        isRunning = true;
        setLiveDot(true, 'Scanning bills...');
        scannedBills = [];

        const listEl = document.getElementById('wbjit-bill-list');
        const countEl = document.getElementById('wbjit-count');
        const selectAllCb = document.getElementById('wbjit-select-all');
        const searchInput = document.getElementById('wbjit-search');
        if (searchInput) searchInput.value = '';

        try {
            setStatus('Navigating to Page 1...');
            await goToFirstPage();

            let pageNum = 1;
            const seen = new Set();

            while (true) {
                setStatus(`Scanning Page ${pageNum}...`);
                const rows = getCurrentPageRows();
                for (const r of rows) {
                    if (!seen.has(r.billNo)) {
                        seen.add(r.billNo);
                        scannedBills.push({
                            billNo: r.billNo,
                            billDate: r.billDate,
                            refNo: r.refNo,
                            page: pageNum
                        });
                    }
                }

                const moved = await goToNextPage();
                if (!moved) break;
                pageNum++;
            }

            await goToFirstPage();

            countEl.textContent = scannedBills.length;
            if (scannedBills.length === 0) {
                listEl.innerHTML = '<div style="color:#94a3b8; padding:6px;">No bills found.</div>';
                setStatus('No bills found.');
                return;
            }

            listEl.innerHTML = scannedBills.map((b) => {
                const searchStr = `${b.billNo} ${b.billDate} ${b.refNo} p${b.page}`.toLowerCase();
                return `
                    <label class="wbjit-bill-item" data-search="${searchStr}">
                        <input type="checkbox" class="wbjit-bill-cb" data-billno="${b.billNo}" checked>
                        <span><b>${b.billNo}</b> <small style="color:#94a3b8;">(${b.billDate})</small></span>
                        <span class="wbjit-page-tag">P${b.page}</span>
                    </label>
                `;
            }).join('');
            selectAllCb.checked = true;
            selectAllCb.indeterminate = false;
            setStatus(`Scanned ${scannedBills.length} bills across ${pageNum} page(s).`);
        } finally {
            isRunning = false;
            setLiveDot(false, 'Idle');
        }
    }

    // =========================================================
    // 5. MODULE 1: BILL PRINT (SINGLE MERGED OR SEPARATE FILES)
    // =========================================================
    function getGroupedFetchedBills() {
        const billsInOrder = [];
        const groupedByBill = new Map();
        for (const item of batchOrder) {
            if (!fetchedPdfs.has(pdfKey(item.billNo, item.optName))) continue;
            if (!groupedByBill.has(item.billNo)) {
                groupedByBill.set(item.billNo, []);
                billsInOrder.push(item.billNo);
            }
            groupedByBill.get(item.billNo).push(item.optName);
        }
        return { billsInOrder, groupedByBill };
    }

    async function buildAndOpenMergedPdf() {
        const mergedPdf = await PDFLib.PDFDocument.create();
        let mergedCount = 0;
        const { billsInOrder, groupedByBill } = getGroupedFetchedBills();

        for (let bIdx = 0; bIdx < billsInOrder.length; bIdx++) {
            const billNo = billsInOrder[bIdx];
            const opts = groupedByBill.get(billNo);
            let lastPageSize = [595.28, 841.89];

            for (const optName of opts) {
                const bytes = fetchedPdfs.get(pdfKey(billNo, optName));
                if (!bytes) continue;
                const srcDoc = await PDFLib.PDFDocument.load(bytes);
                const copiedPages = await mergedPdf.copyPages(srcDoc, srcDoc.getPageIndices());
                copiedPages.forEach((page) => {
                    mergedPdf.addPage(page);
                    const { width, height } = page.getSize();
                    lastPageSize = [width, height];
                });
                mergedCount++;
            }

            if (bIdx < billsInOrder.length - 1) {
                mergedPdf.addPage(lastPageSize);
            }
        }

        let popupOpened = false;
        if (mergedCount > 0) {
            if (lastMergedUrl) URL.revokeObjectURL(lastMergedUrl);
            const mergedBytes = await mergedPdf.save();
            const blob = new Blob([mergedBytes], { type: 'application/pdf' });
            lastMergedUrl = URL.createObjectURL(blob);

            document.getElementById('wbjit-output-row').style.display = 'flex';

            isCapturing = false;
            const openedWin = originalWindowOpen(lastMergedUrl, '_blank');
            popupOpened = Boolean(openedWin);
        }
        return { mergedCount, popupOpened };
    }

    async function buildAndDownloadSeparatePdfs(onlyBillsSet = null) {
        const { billsInOrder, groupedByBill } = getGroupedFetchedBills();
        isCapturing = false;
        let downloadedBills = 0;

        for (const billNo of billsInOrder) {
            if (onlyBillsSet && !onlyBillsSet.has(billNo)) continue;
            const opts = groupedByBill.get(billNo);
            if (!opts || opts.length === 0) continue;

            setStatus(`Saving ${billNo}.pdf (${downloadedBills + 1}/${onlyBillsSet ? onlyBillsSet.size : billsInOrder.length})...`);
            const billPdf = await PDFLib.PDFDocument.create();

            for (const optName of opts) {
                const bytes = fetchedPdfs.get(pdfKey(billNo, optName));
                if (!bytes) continue;
                const srcDoc = await PDFLib.PDFDocument.load(bytes);
                const copiedPages = await billPdf.copyPages(srcDoc, srcDoc.getPageIndices());
                copiedPages.forEach((page) => billPdf.addPage(page));
            }

            const pdfBytes = await billPdf.save();
            const blob = new Blob([pdfBytes], { type: 'application/pdf' });
            const safeName = `${billNo.replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
            triggerBrowserDownload(blob, safeName);
            downloadedBills++;
            await sleep(DOWNLOAD_GAP_MS);
        }

        return downloadedBills;
    }

    /**
     * Fetches a single bill PDF option, retrying up to PDF_TIMEOUT_RETRIES times on timeout.
     */
    async function fetchBillOptionPdfWithRetry(bill, optName, statusBase) {
        const maxAttempts = 1 + PDF_TIMEOUT_RETRIES;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const retryLabel = attempt > 1 ? ` (Auto-retry ${attempt - 1}/${PDF_TIMEOUT_RETRIES})` : '';
            setStatus(`${statusBase}\nFetching: ${optName}${retryLabel}...`);

            if (attempt > 1 && isLoaderVisible()) {
                await waitForLoaderDone(5000);
            }

            // Close any leftover dropdown panel before reopening for this attempt
            if (document.querySelector('body > div.p-dropdown-panel, .p-overlay .p-dropdown-panel')) {
                document.body.click();
                await sleep(150);
            }

            bill.dropdown.scrollIntoView({ block: 'center' });
            bill.dropdown.click();

            const items = await waitForDropdownItems();
            const matchOption = (li, label) => {
                const text = li.textContent.trim().toUpperCase();
                const aria = (li.getAttribute('aria-label') || '').trim().toUpperCase();
                return text.includes(label) || aria.includes(label);
            };
            let targetItem = items.find(li => matchOption(li, optName));
            if (!targetItem && optName === 'SANCTION DETAILS') {
                targetItem = items.find(li => matchOption(li, 'BILL DETAILS'));
            }

            if (!targetItem) {
                document.body.click();
                throw new Error('Option not found');
            }

            try {
                captureResolver = null;
                const pdfUrlPromise = waitForCapturedPdf(PDF_TIMEOUT_MS);
                targetItem.click();

                const pdfUrl = await pdfUrlPromise;
                return await fetchPdfBytes(pdfUrl, PDF_TIMEOUT_MS);
            } catch (err) {
                captureResolver = null;
                const isTimeout = err && /timed out/i.test(err.message);
                if (!isTimeout || attempt >= maxAttempts || shouldStop) {
                    throw err;
                }
                setStatus(`${statusBase}\n${optName} timed out — retrying (${attempt}/${PDF_TIMEOUT_RETRIES})...`);
                await sleep(STEP_DELAY_MS);
                if (shouldStop) throw err;
            }
        }
    }

    async function runPrintBatch(isRetryMode) {
        if (isRunning) return;
        if (!document.querySelector('ebilling-generated-bills')) {
            alert('Please go to the Generated Bills list page first.');
            return;
        }

        const printMode = getCurrentPrintMode();
        const tasksByBill = new Map();

        if (isRetryMode) {
            if (failedPrintItems.length === 0) return;
            for (const f of failedPrintItems) {
                if (!tasksByBill.has(f.billNo)) tasksByBill.set(f.billNo, []);
                tasksByBill.get(f.billNo).push(f.optName);
            }
        } else {
            const selectedDocTypes = Array.from(document.querySelectorAll('.wbjit-doc-cb:checked')).map(cb => cb.value);
            if (selectedDocTypes.length === 0) {
                alert('Please select at least one PDF type to include.');
                return;
            }
            const checkedBillNos = Array.from(document.querySelectorAll('.wbjit-bill-cb:checked')).map(cb => cb.getAttribute('data-billno'));
            if (checkedBillNos.length === 0) {
                alert('Please select at least one bill.');
                return;
            }

            fetchedPdfs = new Map();
            batchOrder = [];
            document.getElementById('wbjit-output-row').style.display = 'none';
            for (const billNo of checkedBillNos) {
                tasksByBill.set(billNo, [...selectedDocTypes]);
                for (const optName of selectedDocTypes) {
                    batchOrder.push({ billNo, optName });
                }
            }
        }

        shouldStop = false;
        isCapturing = true;
        setRunningUI(true, 'BILL PRINT running');

        const newFailures = [];
        const processedBills = new Set();
        const recoveredBills = new Set();
        const totalBillsToVisit = tasksByBill.size;
        let newlyFetched = 0;

        try {
            setStatus(isRetryMode ? 'Retrying failed PDFs — going to Page 1...' : 'Going to Page 1...');
            await goToFirstPage();

            let pageNum = 1;

            while (!shouldStop && processedBills.size < totalBillsToVisit) {
                const pageRows = getCurrentPageRows();
                const matchingRows = pageRows.filter(r => tasksByBill.has(r.billNo) && !processedBills.has(r.billNo));

                for (const bill of matchingRows) {
                    if (shouldStop) break;
                    processedBills.add(bill.billNo);
                    const optsToFetch = tasksByBill.get(bill.billNo);

                    for (const optName of optsToFetch) {
                        if (shouldStop) break;
                        const prefix = isRetryMode ? 'RETRY | ' : '';
                        const statusBase = `${prefix}Page ${pageNum} | Bill ${processedBills.size}/${totalBillsToVisit}: ${bill.billNo}`;

                        try {
                            const pdfBytes = await fetchBillOptionPdfWithRetry(bill, optName, statusBase);
                            fetchedPdfs.set(pdfKey(bill.billNo, optName), pdfBytes);
                            recoveredBills.add(bill.billNo);
                            newlyFetched++;
                        } catch (err) {
                            newFailures.push({ billNo: bill.billNo, optName, reason: err.message });
                        }

                        await sleep(STEP_DELAY_MS);
                    }
                }

                if (shouldStop || processedBills.size >= totalBillsToVisit) break;

                setStatus(`Moving to Page ${pageNum + 1}...`);
                const moved = await goToNextPage();
                if (!moved) break;
                pageNum++;
            }

            for (const [billNo, opts] of tasksByBill.entries()) {
                if (!processedBills.has(billNo)) {
                    for (const optName of opts) {
                        newFailures.push({ billNo, optName, reason: 'Bill not found in table' });
                    }
                }
            }

            failedPrintItems = newFailures;

            if (fetchedPdfs.size > 0) {
                let finalMsg = '';

                if (printMode === 'separate') {
                    const billsToSave = isRetryMode ? recoveredBills : null;
                    const savedCount = await buildAndDownloadSeparatePdfs(billsToSave);
                    finalMsg = `Done! Downloaded ${savedCount} separate bill PDF(s) to Downloads.`;
                } else {
                    setStatus(`Merging ${fetchedPdfs.size} PDF(s) with blank separators...`);
                    const { mergedCount, popupOpened } = await buildAndOpenMergedPdf();
                    finalMsg = `Done! Merged ${mergedCount} PDF(s) total`;
                    if (isRetryMode) finalMsg += ` (+${newlyFetched} recovered)`;
                    finalMsg += '.';
                    if (!popupOpened) {
                        finalMsg += '\nPop-up blocked — click "Open Merged PDF" or "Download PDF" above.';
                    }
                }

                if (failedPrintItems.length > 0) {
                    finalMsg += `\nFailed (${failedPrintItems.length}):\n` +
                        failedPrintItems.map(f => `${f.billNo} - ${f.optName} (${f.reason})`).join('\n');
                }
                setStatus(finalMsg);
            } else {
                setStatus('No PDFs were captured.\n' +
                    failedPrintItems.map(f => `${f.billNo} - ${f.optName} (${f.reason})`).join('\n'));
            }
        } finally {
            isCapturing = false;
            setRunningUI(false);
        }
    }

    // =========================================================
    // 6. MODULE 2: BILL SUBMIT (VERIFY STEPS 2-6 & FORWARD)
    // =========================================================
    async function findBillRowAcrossPages(targetBillNo) {
        await goToFirstPage();
        while (!shouldStop) {
            const rows = getCurrentPageRows();
            const match = rows.find(r => r.billNo === targetBillNo);
            if (match) return match;
            const moved = await goToNextPage();
            if (!moved) return null;
        }
        return null;
    }

    async function clickVerificationStep(stepNum) {
        const steps = Array.from(document.querySelectorAll('app-process-advice .workflow-sidebar .workflow-step'));
        const targetStep = steps.find(step => {
            const numEl = step.querySelector('.step-number');
            return numEl && numEl.textContent.trim() === String(stepNum);
        });
        if (!targetStep) throw new Error(`Step ${stepNum} not found`);

        const numEl = targetStep.querySelector('.step-number') || targetStep;
        numEl.scrollIntoView({ block: 'center' });
        numEl.click();

        const activated = await waitForElement(() => targetStep.classList.contains('active'), STEP_TIMEOUT_MS);
        if (!activated) throw new Error(`Step ${stepNum} did not activate`);
        await waitForLoaderDone(STEP_TIMEOUT_MS);
    }

    async function runSubmitBatch(isRetryMode) {
        if (isRunning) return;
        if (!document.querySelector('ebilling-generated-bills')) {
            alert('Please go to the Generated Bills list page first.');
            return;
        }

        let targetBillNos = [];
        if (isRetryMode) {
            if (failedSubmitBills.length === 0) return;
            targetBillNos = failedSubmitBills.map(f => f.billNo);
        } else {
            targetBillNos = Array.from(document.querySelectorAll('.wbjit-bill-cb:checked'))
                .map(cb => cb.getAttribute('data-billno'));
            if (targetBillNos.length === 0) {
                alert('Please select at least one bill to submit.');
                return;
            }
            if (!confirm(`Submit and Forward ${targetBillNos.length} selected bill(s) to Treasury?`)) {
                return;
            }
        }

        shouldStop = false;
        isCapturing = false;
        setRunningUI(true, 'BILL SUBMIT running');

        const newFailures = [];
        let submittedCount = 0;

        try {
            for (let i = 0; i < targetBillNos.length; i++) {
                if (shouldStop) break;
                const billNo = targetBillNos[i];
                const prefix = `[${i + 1}/${targetBillNos.length}] ${billNo}`;

                try {
                    if (!document.querySelector('ebilling-generated-bills')) {
                        setStatus(`${prefix}\nOpening Bill List via sidebar...`);
                        await navigateToGeneratedBillList();
                    }

                    setStatus(`${prefix}\nSearching bill in list...`);
                    const billRow = await findBillRowAcrossPages(billNo);
                    if (!billRow || !billRow.ellipsisBtn) {
                        throw new Error('Bill not found in table');
                    }

                    setStatus(`${prefix}\nOpening action menu...`);
                    billRow.ellipsisBtn.scrollIntoView({ block: 'center' });
                    billRow.ellipsisBtn.click();

                    const viewBtn = await waitForElement(() => {
                        const btns = Array.from(document.querySelectorAll('button.jit-btn.view'));
                        return btns.find(b => b.offsetParent !== null && b.textContent.toLowerCase().includes('view bill'));
                    }, 6000);
                    if (!viewBtn) throw new Error('"View Bill" button not found');
                    viewBtn.click();

                    setStatus(`${prefix}\nLoading bill details page...`);
                    const advicePage = await waitForElement('app-process-advice .workflow-sidebar .workflow-step', STEP_TIMEOUT_MS);
                    if (!advicePage) throw new Error('Bill details page did not load');
                    await waitForLoaderDone(STEP_TIMEOUT_MS);

                    for (const stepNum of [2, 3, 4, 5, 6]) {
                        if (shouldStop) throw new Error('Stopped by user');
                        setStatus(`${prefix}\nVerifying Step ${stepNum} of 6...`);
                        await clickVerificationStep(stepNum);
                    }

                    setStatus(`${prefix}\nWaiting for Forward To Treasury...`);
                    const forwardBtn = await waitForElement(() => {
                        return document.querySelector('app-process-advice button[label="Forward To Treasury"]') ||
                            Array.from(document.querySelectorAll('app-process-advice button')).find(
                                b => b.textContent.trim().toLowerCase().includes('forward to treasury')
                            );
                    }, STEP_TIMEOUT_MS);
                    if (!forwardBtn) throw new Error('"Forward To Treasury" button not found');
                    forwardBtn.scrollIntoView({ block: 'center' });
                    forwardBtn.click();

                    setStatus(`${prefix}\nConfirming Forward to Treasury...`);
                    const confirmBtn = await waitForElement(() => {
                        const btn = document.querySelector('button.swal2-confirm');
                        return btn && btn.offsetParent !== null ? btn : null;
                    }, 8000);
                    if (!confirmBtn) throw new Error('Confirmation popup did not appear');
                    confirmBtn.click();

                    setStatus(`${prefix}\nWaiting for success confirmation...`);
                    await waitForLoaderDone(STEP_TIMEOUT_MS);
                    const okBtn = await waitForElement(() => {
                        return document.querySelector('jitbilling-bill-success-modal button[label="OK"]') ||
                            Array.from(document.querySelectorAll('jitbilling-bill-success-modal button')).find(
                                b => b.textContent.trim().toUpperCase() === 'OK'
                            );
                    }, 20000);
                    if (!okBtn) throw new Error('Success modal OK button did not appear');
                    okBtn.click();

                    submittedCount++;

                    const cb = document.querySelector(`.wbjit-bill-cb[data-billno="${billNo}"]`);
                    if (cb) cb.checked = false;

                    setStatus(`${prefix}\nSubmitted! Returning to Bill List via sidebar...`);
                    await sleep(600);
                    await waitForLoaderDone(STEP_TIMEOUT_MS);
                    await navigateToGeneratedBillList();
                } catch (err) {
                    newFailures.push({ billNo, reason: err.message });
                    try {
                        setStatus(`${prefix}\nFailed (${err.message}). Returning to Bill List...`);
                        await navigateToGeneratedBillList();
                    } catch (_) { }
                }
            }

            failedSubmitBills = newFailures;

            let finalMsg = `Submit Done! Forwarded ${submittedCount}/${targetBillNos.length} bill(s).`;
            if (failedSubmitBills.length > 0) {
                finalMsg += `\nFailed (${failedSubmitBills.length}):\n` +
                    failedSubmitBills.map(f => `${f.billNo} (${f.reason})`).join('\n');
            }
            setStatus(finalMsg);
        } finally {
            setRunningUI(false);
        }
    }

    // =========================================================
    // 7. MODULE 3: AUTO REFRESH (BACKGROUND-SAFE LOOP)
    // =========================================================
    async function runAutoRefresh() {
        if (isRunning) return;
        shouldStop = false;
        isCapturing = false;
        setRunningUI(true, 'AUTO REFRESH active');

        let cycle = 0;

        try {
            setStatus('Auto Refresh: Opening BT Report...');
            await navigateViaSidebar('Report', '/ebilling/bt-report', 'BT Report');
            if (shouldStop) return;

            setStatus('Auto Refresh: Opening Received FTO...');
            await navigateViaSidebar('JIT-Billing', '/ebilling/receive-advice', 'Received FTO');
            if (shouldStop) return;

            while (!shouldStop) {
                cycle++;

                const waitSec1 = getCurrentRefreshInterval();
                await backgroundWaitSeconds(waitSec1, (sec) => {
                    setStatus(`Auto Refresh (Cycle #${cycle})\nNext: Bill List in ${sec}s...`);
                });
                if (shouldStop) break;

                try {
                    setStatus(`Auto Refresh (Cycle #${cycle})\nOpening Bill List...`);
                    await navigateViaSidebar('JIT-Billing', '/ebilling/generated-jit-bill', 'Bill List');
                } catch (err) {
                    setStatus(`Auto Refresh warning: ${err.message}. Retrying next tick...`);
                }
                if (shouldStop) break;

                const waitSec2 = getCurrentRefreshInterval();
                await backgroundWaitSeconds(waitSec2, (sec) => {
                    setStatus(`Auto Refresh (Cycle #${cycle})\nNext: Received FTO in ${sec}s...`);
                });
                if (shouldStop) break;

                try {
                    setStatus(`Auto Refresh (Cycle #${cycle})\nOpening Received FTO...`);
                    await navigateViaSidebar('JIT-Billing', '/ebilling/receive-advice', 'Received FTO');
                } catch (err) {
                    setStatus(`Auto Refresh warning: ${err.message}. Retrying next tick...`);
                }
            }

            setStatus(`Auto Refresh stopped after ${cycle} cycle(s).`);
        } catch (err) {
            setStatus(`Auto Refresh stopped with error: ${err.message}`);
        } finally {
            setRunningUI(false);
        }
    }

    // =========================================================
    // 8. MODULE 4: FAILED TRANSACTION BENEFICIARY CSV EXPORT
    // =========================================================
    function setAngularInputValue(inputEl, value) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        inputEl.focus();
        if (setter) {
            setter.call(inputEl, value);
        } else {
            inputEl.value = value;
        }
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function escapeCsvCell(val) {
        const str = String(val ?? '').replace(/\r?\n/g, ' ').trim();
        if (/[",]/.test(str)) {
            return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
    }

    function escapeCsvTextId(val) {
        const str = String(val ?? '').replace(/\r?\n/g, ' ').trim();
        if (!str) return '';
        if (/^\d+$/.test(str)) {
            return `"=""${str.replace(/"/g, '""')}"""`;
        }
        return escapeCsvCell(str);
    }

    function downloadFailedBeneficiaryCsv(rows) {
        const headers = [
            'Bill Number',
            'Bill Reference No',
            'Beneficiary Name',
            'Failed Reason Description',
            'Failed Amount'
        ];
        const lines = [headers.map(escapeCsvCell).join(',')];
        for (const r of rows) {
            lines.push([
                escapeCsvTextId(r.billNo),
                escapeCsvTextId(r.billRefNo),
                escapeCsvCell(r.beneficiaryName),
                escapeCsvCell(r.failedReason),
                escapeCsvCell(r.failedAmount)
            ].join(','));
        }
        const csvContent = '\uFEFF' + lines.join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const today = new Date().toISOString().slice(0, 10);
        triggerBrowserDownload(blob, `WBJIT_Failed_Beneficiaries_${today}.csv`);
    }

    async function collectFailedReportBillNumbers() {
        const reportSelector = 'jitbilling-failed-transaction-beneficiary-report';
        await goToFirstPage(reportSelector);

        const billNos = [];
        const seen = new Set();
        let pageNum = 1;

        while (!shouldStop) {
            setStatus(`Failed Benf: Scanning report Page ${pageNum}...`);
            const rows = document.querySelectorAll(`${reportSelector} table.p-datatable-table tbody.p-datatable-tbody > tr`);
            rows.forEach((tr) => {
                const billSpan = tr.querySelector('td:first-child span.font-bold');
                const billNo = billSpan?.textContent.trim() || '';
                if (billNo && !seen.has(billNo)) {
                    seen.add(billNo);
                    billNos.push(billNo);
                }
            });

            const moved = await goToNextPage(reportSelector);
            if (!moved) break;
            pageNum++;
        }

        return billNos;
    }

    function findFailedBeneficiaryDialog() {
        return Array.from(document.querySelectorAll('div[role="dialog"].p-dialog')).find((dlg) => {
            if (dlg.offsetParent === null) return false;
            const title = dlg.querySelector('.p-dialog-title')?.textContent.trim().toLowerCase() || '';
            return title.includes('failed beneficiary list');
        }) || null;
    }

    async function extractFailedDialogRows(dialogEl, billNo) {
        const table = await waitForElement(() => dialogEl.querySelector('table.p-datatable-table'), STEP_TIMEOUT_MS);
        if (!table) throw new Error('Failed Beneficiary List table did not load');
        await waitForLoaderDone(STEP_TIMEOUT_MS);
        await waitForElement(() => dialogEl.querySelector('table.p-datatable-table tbody.p-datatable-tbody > tr'), 8000);

        const headers = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent.trim().toLowerCase());
        const findColIdx = (needle, fallbackIdx) => {
            const idx = headers.findIndex(h => h.includes(needle));
            return idx !== -1 ? idx : fallbackIdx;
        };
        const refIdx = findColIdx('bill reference', 0);
        const nameIdx = findColIdx('beneficiary name', 1);
        const reasonIdx = findColIdx('failed reason', 6);
        const amountIdx = findColIdx('failed amount', 7);

        await goToFirstPage(dialogEl);

        const extracted = [];
        let pageNum = 1;

        while (!shouldStop) {
            const trs = dialogEl.querySelectorAll('table.p-datatable-table tbody.p-datatable-tbody > tr');
            trs.forEach((tr) => {
                const tds = tr.querySelectorAll('td');
                if (tds.length < 4) return;
                const refCell = tds[refIdx];
                const billRefNo = refCell?.querySelector('.ref-number')?.textContent.trim() || refCell?.textContent.trim() || '';
                const beneficiaryName = tds[nameIdx]?.textContent.trim() || '';
                const failedReason = tds[reasonIdx]?.textContent.trim() || '';
                const failedAmount = tds[amountIdx]?.textContent.trim() || '';

                if (billRefNo || beneficiaryName || failedReason || failedAmount) {
                    extracted.push({
                        billNo,
                        billRefNo,
                        beneficiaryName,
                        failedReason,
                        failedAmount
                    });
                }
            });

            const moved = await goToNextPage(dialogEl);
            if (!moved) break;
            pageNum++;
        }

        return extracted;
    }

    async function closeFailedBeneficiaryDialog(dialogEl) {
        if (!dialogEl) return;
        const closeBtn = dialogEl.querySelector('button.p-dialog-header-close');
        if (closeBtn) {
            closeBtn.click();
            await waitForElement(() => !findFailedBeneficiaryDialog(), 5000);
            await sleep(250);
        }
    }

    async function ensureBillSearchReady() {
        const backBtn = document.querySelector('jitbilling-bill-fto-search button.back-to-category');
        if (backBtn && !backBtn.classList.contains('hidden') && backBtn.offsetParent !== null) {
            backBtn.click();
            await waitForLoaderDone(STEP_TIMEOUT_MS);
            await sleep(300);
        }

        const searchInput = await waitForElement(() => {
            const inp = document.querySelector('jitbilling-bill-fto-search input.bill-search-input');
            return inp && inp.offsetParent !== null ? inp : null;
        }, 5000);

        if (!searchInput) {
            await navigateViaSidebar('JIT-Billing', '/ebilling/bill-fto-search', 'Bill/FTO Search');
            await waitForElement('jitbilling-bill-fto-search input.bill-search-input', STEP_TIMEOUT_MS);
        }
    }

    async function runFailedBeneficiaryExport() {
        if (isRunning) return;
        if (!document.querySelector('app-sidebar-menu')) {
            alert('Please log in to the JIT-Billing portal first.');
            return;
        }

        shouldStop = false;
        isCapturing = false;
        failedBeneficiaryRows = [];
        setRunningUI(true, 'FAILED BENF running');

        const failedBills = [];

        try {
            // 1. Open Report -> Payments -> Bill Wise Failed Report
            setStatus('Failed Benf: Opening Bill Wise Failed Report...');
            await navigateToFailedBeneficiaryReport();
            if (shouldStop) return;

            // 2. Collect all Bill Numbers across all pages
            const billNos = await collectFailedReportBillNumbers();
            if (shouldStop) return;
            if (billNos.length === 0) {
                setStatus('Failed Benf: No failed bills found in the report table.');
                return;
            }

            // 3. Open JIT-Billing -> Bill/FTO Search
            setStatus(`Failed Benf: Found ${billNos.length} bill(s). Opening Bill/FTO Search...`);
            await navigateViaSidebar('JIT-Billing', '/ebilling/bill-fto-search', 'Bill/FTO Search');
            const searchReady = await waitForElement('jitbilling-bill-fto-search input.bill-search-input', STEP_TIMEOUT_MS);
            if (!searchReady) throw new Error('Bill/FTO Search page did not load');

            // 4. Process each Bill Number one by one
            for (let i = 0; i < billNos.length; i++) {
                if (shouldStop) break;
                const billNo = billNos[i];
                const prefix = `[${i + 1}/${billNos.length}] ${billNo}`;

                try {
                    await ensureBillSearchReady();

                    // Select "Bill No" toggle button
                    setStatus(`${prefix}\nSelecting "Bill No" & entering bill number...`);
                    const billNoBtn = await waitForElement(() => {
                        return document.querySelector('jitbilling-bill-fto-search button.btn1') ||
                            Array.from(document.querySelectorAll('jitbilling-bill-fto-search .bill-type-toggle button'))
                                .find(b => b.textContent.trim().toLowerCase().includes('bill no'));
                    }, 6000);
                    if (!billNoBtn) throw new Error('"Bill No" toggle button not found');
                    billNoBtn.click();

                    // Paste Bill Number into search input
                    const inputEl = await waitForElement('jitbilling-bill-fto-search input.bill-search-input', 6000);
                    if (!inputEl) throw new Error('Bill search input box not found');
                    setAngularInputValue(inputEl, '');
                    await sleep(80);
                    setAngularInputValue(inputEl, billNo);

                    // Wait for Search button to become enabled, then click
                    const searchBtn = await waitForElement(() => {
                        const btn = document.querySelector('jitbilling-bill-fto-search p-button[icon="pi pi-search"] button');
                        if (!btn || btn.disabled) return null;
                        const wrapper = btn.closest('p-button');
                        if (wrapper && wrapper.classList.contains('p-disabled')) return null;
                        return btn;
                    }, 6000);
                    if (!searchBtn) throw new Error('Search button stayed disabled');
                    searchBtn.click();

                    // Wait for BILL LIST table row with matching Bill Number
                    setStatus(`${prefix}\nSearching bill...`);
                    await waitForLoaderDone(STEP_TIMEOUT_MS);
                    const matchingRow = await waitForElement(() => {
                        const rows = Array.from(document.querySelectorAll('jitbilling-bill-fto-search .table-card table.p-datatable-table tbody.p-datatable-tbody > tr'));
                        return rows.find(tr => {
                            const tds = tr.querySelectorAll('td');
                            return tds.length >= 2 && tds[1].textContent.trim() === billNo;
                        }) || null;
                    }, STEP_TIMEOUT_MS);
                    if (!matchingRow) throw new Error('Bill row not found in search results');

                    // Click Track button
                    setStatus(`${prefix}\nOpening bill tracking...`);
                    const trackBtn = matchingRow.querySelector('button[label="Track"]') ||
                        Array.from(matchingRow.querySelectorAll('button')).find(b => b.textContent.trim().toLowerCase() === 'track');
                    if (!trackBtn) throw new Error('"Track" button not found');
                    trackBtn.scrollIntoView({ block: 'center' });
                    trackBtn.click();
                    await waitForLoaderDone(STEP_TIMEOUT_MS);

                    // Find Failure Beneficiary List panel and click "View List"
                    setStatus(`${prefix}\nOpening Failure Beneficiary List...`);
                    const viewListBtn = await waitForElement(() => {
                        const panels = Array.from(document.querySelectorAll('jitbilling-bill-fto-search p-panel'));
                        const failPanel = panels.find(p =>
                            p.querySelector('.p-panel-header')?.textContent.toLowerCase().includes('failure beneficiary list')
                        );
                        if (!failPanel) return null;
                        return failPanel.querySelector('p-button[label="View List"] button') ||
                            Array.from(failPanel.querySelectorAll('button')).find(b => b.textContent.trim().toLowerCase().includes('view list'));
                    }, STEP_TIMEOUT_MS);
                    if (!viewListBtn) throw new Error('"View List" button not found in Failure Beneficiary List');
                    viewListBtn.scrollIntoView({ block: 'center' });
                    viewListBtn.click();

                    // Wait for Failed Beneficiary List dialog & extract all pages
                    setStatus(`${prefix}\nExtracting failed beneficiary rows...`);
                    const dialogEl = await waitForElement(findFailedBeneficiaryDialog, STEP_TIMEOUT_MS);
                    if (!dialogEl) throw new Error('"Failed Beneficiary List" popup did not open');

                    const rows = await extractFailedDialogRows(dialogEl, billNo);
                    failedBeneficiaryRows.push(...rows);

                    await closeFailedBeneficiaryDialog(dialogEl);
                    await sleep(STEP_DELAY_MS);
                } catch (err) {
                    failedBills.push({ billNo, reason: err.message });
                    try {
                        const openDlg = findFailedBeneficiaryDialog();
                        if (openDlg) await closeFailedBeneficiaryDialog(openDlg);
                    } catch (_) { }
                }
            }

            if (failedBeneficiaryRows.length > 0) {
                downloadFailedBeneficiaryCsv(failedBeneficiaryRows);
            }

            let summary = `${shouldStop ? 'Stopped' : 'Done'}! Extracted ${failedBeneficiaryRows.length} failed beneficiary record(s) across ${billNos.length} bill(s).`;
            if (failedBeneficiaryRows.length > 0) {
                summary += '\nCSV downloaded to Downloads.';
            }
            if (failedBills.length > 0) {
                summary += `\nErrors (${failedBills.length}):\n` +
                    failedBills.map(f => `${f.billNo} (${f.reason})`).join('\n');
            }
            setStatus(summary);
        } catch (err) {
            setStatus(`Failed Benf stopped with error: ${err.message}`);
        } finally {
            setRunningUI(false);
        }
    }

    // =========================================================
    // 9. KEEP UI ALIVE ACROSS ALL LOGGED-IN JIT BILLING PAGES
    // =========================================================
    function syncUI() {
        const onAppPage = document.querySelector('app-sidebar-menu') ||
            document.querySelector('ebilling-generated-bills') ||
            document.querySelector('app-process-advice');
        const box = document.getElementById('wbjit-suite-box');

        if (onAppPage && !box) {
            createUI();
        } else if (!onAppPage && box && !isRunning) {
            box.remove();
        }
    }

    syncUI();
    const observer = new MutationObserver(syncUI);
    observer.observe(document.body, { childList: true, subtree: true });
    setInterval(syncUI, 1000);
})();