# WBJIT Bill Print, Submit, Auto-Refresh & Failed Beneficiary Suite (`WBJIT_AUTOMATOR.js`)

A Tampermonkey userscript (**v2.6**) for automating repetitive billing workflows, exporting failed beneficiary reports, and keeping sessions active on the **West Bengal IFMS (WBIFMS) JIT-Billing / e-Billing** portal. It provides a floating, draggable, tabbed control panel (which **starts minimized** with a **live status dot**) with four modules: **BILL PRINT**, **BILL SUBMIT**, **AUTO REFRESH**, and **FAILED BENF**.

---

## Features

### Shared Bill Scanner & Selector
- **Scan All Pages**: Automatically paginates through the **Generated Bills** table (`ebilling-generated-bills`) from Page 1 to the last page, indexing every bill's **Bill No**, **Bill Date**, **Reference No**, and **Page Tag** (`P1`, `P2`, ...), then returns to Page 1.
- **Live Search & Filtering**: Filter scanned bills in real time by bill number, date, reference number, or page tag (e.g., `P2`).
- **Smart Select All**: Toggling **Select All** applies to currently visible (filtered) bills and reflects indeterminate state when partially selected.
- **Stop Anytime**: A shared **Stop** button halts the active batch cleanly after the current step finishes.
- **SPA-Aware Floating UI (Starts Minimized + Live Status Dot)**: Mounts across all logged-in JIT-Billing pages (`app-sidebar-menu`, `ebilling-generated-bills`, and `app-process-advice`) and starts collapsed (`+` to expand) so it stays out of the way until needed. A header status dot stays visible even when minimized—gray when idle, pulsing green with a task tooltip (`Scanning bills...`, `BILL PRINT running`, `BILL SUBMIT running`, `AUTO REFRESH active`, `FAILED BENF running`) while active. Scoped CSS isolates all buttons and tabs from host portal styles.

### Module 1: `BILL PRINT` (Merged or Separate Bill PDFs)
- **Configurable Document Types**: Choose which PDFs to include per bill:
  - `TR 26A PDF`
  - `BILL DETAILS`
  - `ECS`
  - `VOUCHER DETAILS`
- **Two Persistent Output Modes** (saved to `localStorage` under `wbjit-suite.print-mode`):
  - **Single Merged PDF (with blank separator)**: Merges all captured documents in bill-by-bill order using [`pdf-lib`](https://pdf-lib.js.org/), inserting a blank separator page (sized to match the last page of the preceding bill, defaulting to A4) between consecutive bills for convenient duplex printing. Automatically opens the merged PDF in a new tab and provides **Open Merged PDF** and **Download PDF** (`WBJIT_Merged_Bills_YYYY-MM-DD.pdf`) buttons in case pop-ups are blocked.
  - **Separate PDF per Bill (`<BillNo>.pdf` in Downloads)**: Merges each bill's selected PDFs into its own `<BillNo>.pdf` file (sanitizing unsupported filename characters) and downloads them sequentially with a `450ms` gap (`DOWNLOAD_GAP_MS`).
- **Silent New-Tab Interception**: Temporarily intercepts `window.open` and `HTMLAnchorElement.prototype.click` during capture so PDFs are fetched in the background with your active session (`credentials: 'include'`) without spawning dozens of browser tabs.
- **PDF Validation**: Validates the `%PDF-` header on each response before merging.
- **Retry Failed**: Automatically retries timed-out PDF waits/downloads up to 2 additional times (`PDF_TIMEOUT_RETRIES`, 20s timeout per attempt), and tracks any remaining failed PDF fetches with their failure reason so you can re-run only the failed items (re-merging the full batch or downloading only the recovered bills in separate mode).

### Module 2: `BILL SUBMIT` (Verify Steps 2–6 & Forward)
- **Confirmation Prompt**: Prompts for confirmation before submitting the selected bills.
- **End-to-End Per-Bill Workflow**:
  1. Locates the bill across paginated table pages.
  2. Opens the row action menu (`...`) and clicks **View Bill**.
  3. Waits for the verification view (`app-process-advice`) and loader (`ngx-ui-loader`) to finish.
  4. Sequentially clicks and verifies workflow steps **2 → 3 → 4 → 5 → 6**.
  5. Clicks **Forward To Treasury**, confirms the SweetAlert2 dialog, and dismisses the success modal (**OK**).
  6. Unchecks the submitted bill in the checklist and returns to the **Bill List** via the sidebar (`JIT-Billing` → `Bill List`).
- **Error Recovery & Retry**: If a bill fails mid-flow, the script logs the reason, attempts to navigate back to the Bill List before continuing to the next bill, and enables **Retry Failed (N)** for failed bills.

### Module 3: `AUTO REFRESH` (Background-Safe Session & List Loop)
- **Web Worker Background Timer**: Uses an inline `Worker` (`backgroundWaitSeconds`, with `setInterval` fallback) so countdowns are not throttled by Chrome/Edge in background tabs or minimized windows.
- **Configurable & Persistent Interval**: Set the refresh interval directly in the UI (default `30s`, minimum `5s`, UI max `600s`), automatically saved to `localStorage` (`wbjit-suite.refresh-interval`).
- **Automated Navigation Sequence**:
  1. Opens **Report → BT Report** (`/ebilling/bt-report`).
  2. Opens **JIT-Billing → Received FTO** (`/ebilling/receive-advice`).
  3. Continuously alternates **Bill List** (`/ebilling/generated-jit-bill`) `↔` **Received FTO** (`/ebilling/receive-advice`) at the configured interval, logging any transient navigation warnings and retrying on the next cycle.
- **Clean UI**: Automatically hides the bill scanner/checklist when the **AUTO REFRESH** tab is selected.

### Module 4: `FAILED BENF` (Failed Transaction Beneficiary CSV Export)
- **Automated Report & Search Pipeline**:
  1. Opens **Report → Beneficiary → Failed Transaction Beneficiary Report** (`/ebilling/failed-transaction-beneficiary-report`).
  2. Paginates through all pages of the report table and collects every unique **Bill Number**.
  3. Opens **JIT-Billing → Bill/FTO Search** (`/ebilling/bill-fto-search`).
  4. For each collected Bill Number: selects **Bill No**, enters the Bill Number into the search input, clicks **Search**, opens **Track** on the matching row, clicks **View List** in the **Failure Beneficiary List** panel, and paginates through all rows inside the **Failed Beneficiary List** dialog.
- **Excel-Safe CSV Export (`WBJIT_Failed_Beneficiaries_YYYY-MM-DD.csv`)**:
  - Exports **Bill Number**, **Bill Reference No**, **Beneficiary Name**, **Failed Reason Description**, and **Failed Amount** into a single UTF-8 BOM CSV file.
  - Preserves leading zeros (e.g., `01000437875`) and prevents scientific notation for all-digit IDs using RFC-4180 escaped text formulas (`"=""01000437875"""`).
  - Automatically downloads the CSV on completion and provides a **Download CSV (N)** button if stopped early or for re-downloading.

---

## Installation

1. Install a userscript manager extension in your browser (e.g., **Tampermonkey** for Chrome, Edge, or Firefox).
2. Create a new userscript in Tampermonkey and paste the contents of [`WBJIT_AUTOMATOR.js`](./WBJIT_AUTOMATOR.js) (or import it directly).
3. Save the script.

### Script Metadata & Dependencies
- **Target URLs (`@match`)**:
  - `*://*.wbifms.gov.in/*`
  - `*://wbifms.gov.in/*`
  - `*://*.wb.gov.in/*`
  - `*://*/*/ebilling/*`
  - `*://*/ebilling/*`
- **External Library (`@require`)**: `https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js` (`pdf-lib@1.17.1`)
- **Permissions (`@grant`)**: `unsafeWindow` (used to intercept `window.open` during PDF capture)

---

## Usage

1. Log in to the WBIFMS portal and open any logged-in JIT-Billing page (e.g., **JIT-Billing → Bill List** at `/ebilling/generated-jit-bill`).
2. The **WBJIT Bill Suite (v2.6)** header bar will appear minimized in the top-right corner (with a live status dot indicating idle/active state); click `+` to expand it (you can drag it by its header or minimize it with `−`).
3. For **BILL PRINT** or **BILL SUBMIT**, click **Scan All Pages** on the Bill List page to load all bills across every page into the checklist, then optionally filter and select the bills to process.

### Printing / Downloading Bill PDFs
1. Switch to the **BILL PRINT** tab.
2. Check the PDF types you want to include (`TR 26A PDF`, `BILL DETAILS`, `ECS`, `VOUCHER DETAILS`).
3. Choose an **Output Mode**:
   - **Single Merged PDF (with blank separator)** → click **Merge & Open PDF**, then view in the opened tab or use **Open Merged PDF** / **Download PDF**.
   - **Separate PDF per Bill** → click **Download Bill PDFs** to save each bill as `<BillNo>.pdf` in your Downloads folder.
4. If any items fail, click **Retry Failed** to fetch the missing PDFs and rebuild/download them.

### Submitting Bills to Treasury
1. Switch to the **BILL SUBMIT** tab.
2. Select the bills to forward and click **Submit Selected Bills**.
3. Confirm the prompt to begin automated verification and forwarding.
4. Review the status log when finished; use **Retry Failed** if any bills encountered errors or timeouts.

### Auto-Refreshing / Keeping Session Active
1. Switch to the **AUTO REFRESH** tab.
2. Adjust the **Interval (seconds, min 5)** if desired (defaults to `30s` and persists across reloads).
3. Click **Start Auto Refresh**.
4. The script will open **BT Report → Received FTO**, then alternate between **Bill List** and **Received FTO** at your configured interval — even if the tab is in the background or the browser window is minimized.
5. Click **Stop** whenever you want to halt the loop.

### Exporting Failed Transaction Beneficiaries
1. Switch to the **FAILED BENF** tab from any logged-in JIT-Billing page.
2. Click **Fetch & Export CSV**.
3. Wait while the script collects all failed Bill Numbers, looks up each bill in **Bill/FTO Search**, and extracts every failed beneficiary row across all modal pages.
4. Once complete, `WBJIT_Failed_Beneficiaries_YYYY-MM-DD.csv` is downloaded automatically (or click **Download CSV** to save again / export partial results if stopped early).

---

## Configuration

Timing and document options are defined at the top of [`WBJIT_AUTOMATOR.js`](./WBJIT_AUTOMATOR.js):

| Constant | Default | Description |
| --- | --- | --- |
| `TARGET_OPTIONS` | `['TR 26A PDF', 'BILL DETAILS', 'ECS', 'VOUCHER DETAILS']` | PDF dropdown options to fetch and merge |
| `PDF_TIMEOUT_MS` | `20000` | Timeout (ms) waiting for each PDF URL/blob capture and download |
| `PDF_TIMEOUT_RETRIES` | `2` | Automatic retries per PDF option when a wait/download times out |
| `PAGE_TIMEOUT_MS` | `12000` | Timeout (ms) waiting for table pagination |
| `STEP_TIMEOUT_MS` | `15000` | Timeout (ms) waiting for UI elements, steps, and loaders |
| `STEP_DELAY_MS` | `600` | Delay (ms) between consecutive PDF fetches / failed bill lookups |
| `DOWNLOAD_GAP_MS` | `450` | Delay (ms) between separate `<BillNo>.pdf` downloads |
| `DEFAULT_REFRESH_SEC` | `30` | Default interval (seconds) between **AUTO REFRESH** page switches |
| `MIN_REFRESH_SEC` | `5` | Minimum allowed **AUTO REFRESH** interval (seconds) |
| `REFRESH_STORAGE_KEY` | `'wbjit-suite.refresh-interval'` | `localStorage` key used to persist the refresh interval |
| `PRINT_MODE_STORAGE_KEY` | `'wbjit-suite.print-mode'` | `localStorage` key used to persist the **BILL PRINT** output mode |

---

## Disclaimer

This tool automates UI interactions on the WBIFMS e-Billing portal. Always verify a single bill first after portal updates, and review your bills before confirming batch submission to Treasury.
