// ==UserScript==
// @name         WBJIT Bill Print & Submit Suite
// @namespace    http://tampermonkey.net/
// @version      2.1
// @description  Two-module WBJIT tool: BILL PRINT (merge 4 PDFs with blank separator) and BILL SUBMIT (auto-verify steps 2-6, Forward to Treasury, and return via sidebar)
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

    console.log('[WBJIT Suite] Script v2.1 loaded on:', window.location.href);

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

    let activeTab = 'print'; // 'print' | 'submit'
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
    let failedSubmitBills = []; // [{ billNo, reason }]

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
                focus: () => {},
                close: () => {},
                closed: false,
                document: { write: () => {}, close: () => {} }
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
    // 2. COMMON & PAGINATION HELPERS
    // =========================================================
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const pdfKey = (billNo, optName) => `${billNo}::${optName}`;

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

    async function navigateToGeneratedBillList() {
        const sidebarBtn = await waitForElement('button.sidebar-icon-btn[aria-label="JIT-Billing"]', 8000);
        if (!sidebarBtn) throw new Error('Sidebar "JIT-Billing" button not found');
        sidebarBtn.click();

        const billListLink = await waitForElement(() => {
            return document.querySelector('a.submenu-link[href="/ebilling/generated-jit-bill"]') ||
                Array.from(document.querySelectorAll('.floating-submenu a.submenu-link')).find(
                    a => a.textContent.trim().toLowerCase().includes('bill list')
                );
        }, 6000);
        if (!billListLink) throw new Error('Submenu "Bill List" link not found');
        billListLink.click();

        const table = await waitForElement('ebilling-generated-bills table.p-datatable-table', STEP_TIMEOUT_MS);
        if (!table) throw new Error('Generated Bill List table did not load');
        await waitForLoaderDone(STEP_TIMEOUT_MS);
        await sleep(600);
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

    // =========================================================
    // 3. FLOATING DRAGGABLE UI (TABBED: BILL PRINT | BILL SUBMIT)
    // =========================================================
    function createUI() {
        if (document.getElementById('wbjit-suite-box')) return;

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
                    position: fixed; top: 80px; right: 20px; width: 355px;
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
                #wbjit-tabs {
                    display: flex; background: #0f172a; border-bottom: 1px solid #334155;
                }
                .wbjit-tab {
                    flex: 1; padding: 8px 6px; border: none; background: transparent;
                    color: #94a3b8; font-weight: 600; font-size: 12px; cursor: pointer;
                    border-bottom: 2px solid transparent; transition: all 0.15s;
                }
                .wbjit-tab.active {
                    color: #fff; background: #1e293b; border-bottom-color: #ea580c;
                }
                #wbjit-body { padding: 10px 12px; }
                .wbjit-section-label {
                    font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px;
                    color: #94a3b8; margin-bottom: 5px; font-weight: 600;
                }
                #wbjit-doc-grid {
                    display: grid; grid-template-columns: 1fr 1fr; gap: 5px 8px;
                    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
                    padding: 7px 8px; margin-bottom: 10px;
                }
                .wbjit-doc-item {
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
                    max-height: 185px; overflow-y: auto; background: #0f172a;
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
                #wbjit-stop { background: #dc2626; display: none; }
                #wbjit-output-row { display: none; margin-top: 6px; }
                #wbjit-open-pdf { background: #16a34a; }
                #wbjit-download-pdf { background: #0284c7; }
                #wbjit-toggle { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 15px; }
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
            </style>
            <div id="wbjit-header">
                <span>WBJIT Bill Suite (v2.1)</span>
                <button id="wbjit-toggle" title="Minimize/Expand">−</button>
            </div>
            <div id="wbjit-tabs">
                <button id="tab-print" class="wbjit-tab active">BILL PRINT</button>
                <button id="tab-submit" class="wbjit-tab">BILL SUBMIT</button>
            </div>
            <div id="wbjit-body">
                <!-- Shared Bill Selector -->
                <div class="wbjit-controls-top">
                    <label><input type="checkbox" id="wbjit-select-all" checked> Select All (<span id="wbjit-count">0</span>)</label>
                    <button id="wbjit-scan" class="wbjit-btn" style="flex:0; padding:3px 8px;">Scan All Pages</button>
                </div>
                <input type="text" id="wbjit-search" placeholder="Search bill no, date, or page (e.g. P2)..." autocomplete="off">
                <div id="wbjit-bill-list">Click "Scan All Pages" when ready.</div>

                <!-- BILL PRINT Controls -->
                <div id="wbjit-panel-print">
                    <div class="wbjit-section-label">PDF Types & Order</div>
                    <div id="wbjit-doc-grid">${docCheckboxesHtml}</div>
                    <div class="wbjit-btn-row">
                        <button id="wbjit-start-print" class="wbjit-btn">Merge & Open PDF</button>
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

                <!-- Shared Stop & Status -->
                <div class="wbjit-btn-row">
                    <button id="wbjit-stop" class="wbjit-btn">Stop</button>
                </div>
                <div id="wbjit-status">Ready. Click "Scan All Pages" to load bills.</div>
            </div>
        `;
        document.body.appendChild(box);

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

        // Minimize/Expand
        const body = box.querySelector('#wbjit-body');
        const tabsBar = box.querySelector('#wbjit-tabs');
        const toggleBtn = box.querySelector('#wbjit-toggle');
        toggleBtn.addEventListener('click', () => {
            const hidden = body.style.display === 'none';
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
            box.querySelector('#wbjit-panel-print').style.display = tab === 'print' ? 'block' : 'none';
            box.querySelector('#wbjit-panel-submit').style.display = tab === 'submit' ? 'block' : 'none';
        }
        box.querySelector('#tab-print').addEventListener('click', () => switchTab('print'));
        box.querySelector('#tab-submit').addEventListener('click', () => switchTab('submit'));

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
        box.querySelector('#wbjit-stop').addEventListener('click', () => {
            shouldStop = true;
            setStatus('Stopping after current step...');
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

    function setRunningUI(running) {
        isRunning = running;
        document.getElementById('wbjit-start-print').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-start-submit').style.display = running ? 'none' : 'block';
        document.getElementById('wbjit-stop').style.display = running ? 'block' : 'none';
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
        }
    }

    // =========================================================
    // 5. MODULE 1: BILL PRINT (MERGE & OPEN PDF)
    // =========================================================
    async function buildAndOpenMergedPdf() {
        const mergedPdf = await PDFLib.PDFDocument.create();
        let mergedCount = 0;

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

    async function runPrintBatch(isRetryMode) {
        if (isRunning) return;
        if (!document.querySelector('ebilling-generated-bills')) {
            alert('Please go to the Generated Bills list page first.');
            return;
        }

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
        setRunningUI(true);

        const newFailures = [];
        const processedBills = new Set();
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
                setStatus(`Merging ${fetchedPdfs.size} PDF(s) with blank separators...`);
                const { mergedCount, popupOpened } = await buildAndOpenMergedPdf();

                let finalMsg = `Done! Merged ${mergedCount} PDF(s) total`;
                if (isRetryMode) finalMsg += ` (+${newlyFetched} recovered)`;
                finalMsg += '.';
                if (!popupOpened) {
                    finalMsg += '\nPop-up blocked — click "Open Merged PDF" or "Download PDF" above.';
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
        setRunningUI(true);

        const newFailures = [];
        let submittedCount = 0;

        try {
            for (let i = 0; i < targetBillNos.length; i++) {
                if (shouldStop) break;
                const billNo = targetBillNos[i];
                const prefix = `[${i + 1}/${targetBillNos.length}] ${billNo}`;

                try {
                    // Ensure we are on the Generated Bills list before searching
                    if (!document.querySelector('ebilling-generated-bills')) {
                        setStatus(`${prefix}\nOpening Bill List via sidebar...`);
                        await navigateToGeneratedBillList();
                    }

                    setStatus(`${prefix}\nSearching bill in list...`);
                    const billRow = await findBillRowAcrossPages(billNo);
                    if (!billRow || !billRow.ellipsisBtn) {
                        throw new Error('Bill not found in table');
                    }

                    // 1. Click ellipsis (...) button
                    setStatus(`${prefix}\nOpening action menu...`);
                    billRow.ellipsisBtn.scrollIntoView({ block: 'center' });
                    billRow.ellipsisBtn.click();

                    // 2. Click "View Bill" button
                    const viewBtn = await waitForElement(() => {
                        const btns = Array.from(document.querySelectorAll('button.jit-btn.view'));
                        return btns.find(b => b.offsetParent !== null && b.textContent.toLowerCase().includes('view bill'));
                    }, 6000);
                    if (!viewBtn) throw new Error('"View Bill" button not found');
                    viewBtn.click();

                    // 3. Wait for Bill Verification Page (app-process-advice)
                    setStatus(`${prefix}\nLoading bill details page...`);
                    const advicePage = await waitForElement('app-process-advice .workflow-sidebar .workflow-step', STEP_TIMEOUT_MS);
                    if (!advicePage) throw new Error('Bill details page did not load');
                    await waitForLoaderDone(STEP_TIMEOUT_MS);

                    // 4. Click Steps 2 -> 3 -> 4 -> 5 -> 6 sequentially
                    for (const stepNum of [2, 3, 4, 5, 6]) {
                        if (shouldStop) throw new Error('Stopped by user');
                        setStatus(`${prefix}\nVerifying Step ${stepNum} of 6...`);
                        await clickVerificationStep(stepNum);
                    }

                    // 5. Wait for Sub Voucher Details & Forward To Treasury button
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

                    // 6. Click SweetAlert2 Confirmation ("Yes, Forward to Treasury")
                    setStatus(`${prefix}\nConfirming Forward to Treasury...`);
                    const confirmBtn = await waitForElement(() => {
                        const btn = document.querySelector('button.swal2-confirm');
                        return btn && btn.offsetParent !== null ? btn : null;
                    }, 8000);
                    if (!confirmBtn) throw new Error('Confirmation popup did not appear');
                    confirmBtn.click();

                    // 7. Wait for Success Modal & click OK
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

                    // Uncheck the submitted bill in the checklist
                    const cb = document.querySelector(`.wbjit-bill-cb[data-billno="${billNo}"]`);
                    if (cb) cb.checked = false;

                    // 8. Navigate back to Generated Bills list via sidebar (JIT-Billing -> Bill List)
                    setStatus(`${prefix}\nSubmitted! Returning to Bill List via sidebar...`);
                    await sleep(600);
                    await waitForLoaderDone(STEP_TIMEOUT_MS);
                    await navigateToGeneratedBillList();
                } catch (err) {
                    newFailures.push({ billNo, reason: err.message });

                    // Recover back to Generated Bills list via sidebar before next bill
                    try {
                        setStatus(`${prefix}\nFailed (${err.message}). Returning to Bill List...`);
                        await navigateToGeneratedBillList();
                    } catch (_) {}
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
    // 7. KEEP UI ALIVE ON BOTH BILL LIST & VIEW BILL PAGES
    // =========================================================
    function syncUI() {
        const onValidPage = document.querySelector('ebilling-generated-bills') || document.querySelector('app-process-advice');
        const box = document.getElementById('wbjit-suite-box');

        if (onValidPage && !box) {
            createUI();
        } else if (!onValidPage && box && !isRunning) {
            box.remove();
        }
    }

    syncUI();
    const observer = new MutationObserver(syncUI);
    observer.observe(document.body, { childList: true, subtree: true });
    setInterval(syncUI, 1000);
})();