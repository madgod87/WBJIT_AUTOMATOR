// ==UserScript==
// @name         WBJIT Bill Print, Submit & Auto-Refresh Suite
// @namespace    http://tampermonkey.net/
// @version      2.5
// @description  Three-module WBJIT tool: BILL PRINT (Single Merged PDF or Separate <BillNo>.pdf downloads), BILL SUBMIT, and background-safe AUTO REFRESH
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

    console.log('[WBJIT Suite] Script v2.5 loaded on:', window.location.href);

    const TARGET_OPTIONS = [
        'TR 26A PDF',
        'BILL DETAILS',
        'ECS',
        'VOUCHER DETAILS'
    ];

    const PDF_TIMEOUT_MS = 20000;
    const PAGE_TIMEOUT_MS = 12000;
    const STEP_TIMEOUT_MS = 15000;
    const STEP_DELAY_MS = 600;
    const DOWNLOAD_GAP_MS = 450; // Gap between separate file downloads
    const DEFAULT_REFRESH_SEC = 30;
    const MIN_REFRESH_SEC = 5;
    const REFRESH_STORAGE_KEY = 'wbjit-suite.refresh-interval';
    const PRINT_MODE_STORAGE_KEY = 'wbjit-suite.print-mode';

    let activeTab = 'print'; // 'print' | 'submit' | 'refresh'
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

    function getPaginator() {
        return document.querySelector('ebilling-generated-bills p-paginator');
    }

    function getCurrentPageState() {
        const paginator = getPaginator();
        const report = paginator?.querySelector('.p-paginator-current')?.textContent.trim() || '';
        const firstBill = document.querySelector('ebilling-generated-bills tbody.p-datatable-tbody > tr td:nth-child(3)')?.textContent.trim() || '';
        return `${report}|${firstBill}`;
    }

    function isButtonDisabled(btn) {
        return !btn || btn.disabled || btn.classList.contains('p-disabled');
    }

    async function waitForPageChange(prevState) {
        const start = Date.now();
        while (Date.now() - start < PAGE_TIMEOUT_MS) {
            await sleep(150);
            if (isLoaderVisible()) continue;
            if (getCurrentPageState() !== prevState) {
                await sleep(300);
                return true;
            }
        }
        return false;
    }

    async function goToFirstPage() {
        const paginator = getPaginator();
        if (!paginator) return;
        const firstBtn = paginator.querySelector('.p-paginator-first');
        if (!isButtonDisabled(firstBtn)) {
            const prevState = getCurrentPageState();
            firstBtn.click();
            await waitForPageChange(prevState);
        }
    }

    async function goToNextPage() {
        const paginator = getPaginator();
        if (!paginator) return false;
        const nextBtn = paginator.querySelector('.p-paginator-next');
        if (isButtonDisabled(nextBtn)) return false;

        const prevState = getCurrentPageState();
        nextBtn.click();
        await waitForPageChange(prevState);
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

    async function fetchPdfBytes(url) {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = await res.arrayBuffer();
        const header = new TextDecoder().decode(buffer.slice(0, 5));
        if (!header.startsWith('%PDF-')) {
            throw new Error('Response is not a valid PDF');
        }
        return buffer;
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
                    position: fixed; top: 80px; right: 20px; width: 360px;
                    background: #1e293b; color: #f8fafc; border-radius: 10px;
                    box-shadow: 0 10px 25px rgba(0,0,0,0.4); z-index: 999999;
                    font-family: system-ui, -apple-system, sans-serif; font-size: 13px;
                    border: 1px solid #334155; overflow: hidden;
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
                #wbjit-tabs {
                    display: none; background: #0f172a; border-bottom: 1px solid #334155;
                }
                .wbjit-tab {
                    flex: 1; padding: 8px 4px; border: none; background: transparent;
                    color: #94a3b8; font-weight: 600; font-size: 11px; cursor: pointer;
                    border-bottom: 2px solid transparent; transition: all 0.15s;
                }
                .wbjit-tab.active {
                    color: #fff; background: #1e293b; border-bottom-color: #ea580c;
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
                .wbjit-btn {
                    flex: 1; padding: 7px 10px; border: none; border-radius: 6px;
                    font-weight: 600; cursor: pointer; font-size: 12px; color: #fff;
                }
                #wbjit-scan { background: #2563eb; }
                #wbjit-start-print { background: #ea580c; }
                #wbjit-retry-print { background: #d97706; display: none; }
                #wbjit-start-submit { background: #16a34a; }
                #wbjit-retry-submit { background: #d97706; display: none; }
                #wbjit-start-refresh { background: #0891b2; }
                #wbjit-stop { background: #dc2626; display: none; }
                #wbjit-output-row { display: none; margin-top: 6px; }
                #wbjit-open-pdf { background: #16a34a; }
                #wbjit-download-pdf { background: #0284c7; }
                #wbjit-toggle { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 16px; line-height: 1; padding: 0 4px; }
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
                    <span>WBJIT Bill Suite (v2.5)</span>
                </div>
                <button id="wbjit-toggle" title="Expand/Minimize">+</button>
            </div>
            <div id="wbjit-tabs">
                <button id="tab-print" class="wbjit-tab active">BILL PRINT</button>
                <button id="tab-submit" class="wbjit-tab">BILL SUBMIT</button>
                <button id="tab-refresh" class="wbjit-tab">AUTO REFRESH</button>
            </div>
            <div id="wbjit-body">
                <!-- Shared Bill Selector (hidden on AUTO REFRESH tab) -->
                <div id="wbjit-shared-selector">
                    <div class="wbjit-controls-top">
                        <label><input type="checkbox" id="wbjit-select-all" checked> Select All (<span id="wbjit-count">0</span>)</label>
                        <button id="wbjit-scan" class="wbjit-btn" style="flex:0; padding:3px 8px;">Scan All Pages</button>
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
            tabsBar.style.display = hidden ? 'flex' : 'none';
            toggleBtn.textContent = hidden ? '−' : '+';
        });

        // Tab Switching
        function switchTab(tab) {
            if (isRunning) return;
            activeTab = tab;
            box.querySelector('#tab-print').classList.toggle('active', tab === 'print');
            box.querySelector('#tab-submit').classList.toggle('active', tab === 'submit');
            box.querySelector('#tab-refresh').classList.toggle('active', tab === 'refresh');

            box.querySelector('#wbjit-shared-selector').style.display = tab === 'refresh' ? 'none' : 'block';
            box.querySelector('#wbjit-panel-print').style.display = tab === 'print' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-submit').style.display = tab === 'submit' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-refresh').style.display = tab === 'refresh' ? 'block' : 'none';
        }
        box.querySelector('#tab-print').addEventListener('click', () => switchTab('print'));
        box.querySelector('#tab-submit').addEventListener('click', () => switchTab('submit'));
        box.querySelector('#tab-refresh').addEventListener('click', () => switchTab('refresh'));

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
    }

    function setRunningUI(running, jobLabel = 'Running...') {
        isRunning = running;
        document.getElementById('wbjit-start-print').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-submit').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-refresh').style.display = running ? 'none' : 'block';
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
                        setStatus(`${prefix}Page ${pageNum} | Bill ${processedBills.size}/${totalBillsToVisit}: ${bill.billNo}\nFetching: ${optName}...`);

                        try {
                            bill.dropdown.scrollIntoView({ block: 'center' });
                            bill.dropdown.click();

                            const items = await waitForDropdownItems();
                            const targetItem = items.find(li => li.textContent.trim().toUpperCase().includes(optName));

                            if (!targetItem) {
                                document.body.click();
                                newFailures.push({ billNo: bill.billNo, optName, reason: 'Option not found' });
                                await sleep(STEP_DELAY_MS);
                                continue;
                            }

                            const pdfUrlPromise = waitForCapturedPdf(PDF_TIMEOUT_MS);
                            targetItem.click();

                            const pdfUrl = await pdfUrlPromise;
                            const pdfBytes = await fetchPdfBytes(pdfUrl);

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
    // 8. KEEP UI ALIVE ACROSS ALL LOGGED-IN JIT BILLING PAGES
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