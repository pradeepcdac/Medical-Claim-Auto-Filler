chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_DEPENDENT_NAMES") {
    const cmb = document.getElementById("cmbMemberName");
    if (!cmb) {
      sendResponse({ names: [] });
      return true;
    }
    const names = Array.from(cmb.options)
      .filter((o) => o.value !== "-1" && o.text && o.text.trim() !== "")
      .map((o) => o.text.trim());
    sendResponse({ names });
    return true;
  }

  if (msg.type === "START_AUTOFILL") {
    if (!validatePage()) return;
    processBills(msg.bills, msg.delayMs || 0);
  }

  if (msg.type === "START_IMAGE_AUTOFILL") {
    console.log("[autofill content] START_IMAGE_AUTOFILL received:", {
      imageIndex: msg.imageIndex,
      totalImages: msg.totalImages,
      filename: msg.filename,
      billsCount: Array.isArray(msg.bills) ? msg.bills.length : 0,
    });
    if (!validatePage()) {
      if (sendResponse) sendResponse({ ack: false, reason: "invalid page" });
      return;
    }
    // ack immediately so popup knows the message reached content
    if (sendResponse) sendResponse({ ack: true });
    // process bills for a single image; no delay, send image context so completion message can be sent
    processBills(msg.bills, 0, {
      imageIndex: msg.imageIndex,
      totalImages: msg.totalImages,
      filename: msg.filename,
    });
    return true;
  }
});

function validatePage() {
  const requiredIds = [
    "txtBillno",
    "txtBillDate",
    "txtBillAmount",
    "cmbBillType",
    "txtBillIssuer",
    "Save232",
  ];

  const missing = requiredIds.filter((id) => !document.getElementById(id));
  if (missing.length) {
    alert("❌ Wrong page. Missing fields: " + missing.join(", "));
    return false;
  }
  return true;
}

function formatDateToDDMMYYYY(dateStr) {
  if (!dateStr) return "";
  dateStr = String(dateStr).trim();
  // Already correct
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(dateStr)) return dateStr;

  // YYYY-MM-DD or YYYY/MM/DD
  let m;
  if ((m = dateStr.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/))) {
    const [, y, mm, dd] = m;
    return `${dd.padStart(2, "0")}/${mm.padStart(2, "0")}/${y}`;
  }

  // MM/DD/YYYY or DD/MM/YYYY (both use / or -)
  if ((m = dateStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/))) {
    let [, p1, p2, y] = m;
    const n1 = parseInt(p1, 10);
    // If first part > 12 assume it's day (DD/MM/YYYY)
    if (n1 > 12) {
      return `${String(p1).padStart(2, "0")}/${String(p2).padStart(2, "0")}/${y}`;
    }
    // Otherwise assume MM/DD/YYYY and swap
    return `${String(p2).padStart(2, "0")}/${String(p1).padStart(2, "0")}/${y}`;
  }

  // Fallback: try Date parsing (handles 'Jan 1 2020', etc.)
  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const y = d.getFullYear();
    return `${dd}/${mm}/${y}`;
  }

  throw new Error("Date should be in DD/MM/YYYY format only.");
}

function fillBill(bill) {
  // Data normalization & validation rules
  // 1) Patient 'Other' -> 'Self'
  if (
    bill.patient_name &&
    String(bill.patient_name).trim().toLowerCase() === "other"
  ) {
    bill.patient_name = "Self";
  }

  // 2) Bill number can't be null
  if (!bill.bill_number || String(bill.bill_number).trim() === "") {
    bill.bill_number = "DummyBill_serial_number";
  } else {
    let s = String(bill.bill_number).trim();
    // Replace any run of non-alphanumeric characters with a single '-'
    s = s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!s) s = "DummyBill_serial_number";
    bill.bill_number = s;
  }

  // 3) Bill amount must be numeric
  {
    let amt = String(bill.amount || "").replace(/[^0-9.-]/g, "");
    let num = parseFloat(amt);
    if (isNaN(num)) num = 0;
    bill.amount = num.toFixed(2);
  }

  // 4) Bill type fallback
  if (!bill.bill_type || String(bill.bill_type).trim() === "") {
    bill.bill_type = "Others";
  }

  // 5) Issuer fallback
  if (!bill.issuer || String(bill.issuer).trim() === "") {
    bill.issuer = "None";
  }

  // Normalize date to DD/MM/YYYY and enforce date range (after 31-Mar-2025 and not future)
  let formattedDate;
  try {
    formattedDate = formatDateToDDMMYYYY(bill.bill_date || "");
    const [dd, mm, yyyy] = formattedDate.split("/");
    const d = new Date(Number(yyyy), Number(mm) - 1, Number(dd));
    const minDate = new Date(2025, 3, 1);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (isNaN(d.getTime()) || d < minDate || d > today) {
      const t = new Date();
      formattedDate = `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}/${t.getFullYear()}`;
    }
  } catch (e) {
    const t = new Date();
    formattedDate = `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}/${t.getFullYear()}`;
  }

  // Handle patient selection: 'self' -> Self radio, otherwise Dependent and select matching name.
  const patient = (bill.patient_name || "").trim();
  if (patient) {
    const rdSelf = document.getElementById("rdSelfOrDependentMemberSelf");
    const rdDep = document.getElementById("rdSelfOrDependentMemberDependent");
    const cmbMember = document.getElementById("cmbMemberName");
    if (!rdSelf || !rdDep || !cmbMember)
      throw new Error("Missing patient fields on page");

    if (patient.toLowerCase() === "self") {
      rdSelf.checked = true;
      rdSelf.dispatchEvent(new Event("change", { bubbles: true }));
      // ensure dependent select is disabled when self is chosen
      cmbMember.disabled = true;
      cmbMember.value = "-1";
      cmbMember.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      rdDep.checked = true;
      rdDep.dispatchEvent(new Event("change", { bubbles: true }));
      cmbMember.disabled = false;

      const name = patient;
      let matched = false;
      // Try exact match first
      for (const opt of Array.from(cmbMember.options)) {
        if (opt.text.trim().toLowerCase() === name.toLowerCase()) {
          cmbMember.value = opt.value;
          matched = true;
          break;
        }
      }
      // Try partial match next
      if (!matched) {
        for (const opt of Array.from(cmbMember.options)) {
          if (opt.text.trim().toLowerCase().includes(name.toLowerCase())) {
            cmbMember.value = opt.value;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        console.warn(
          `Patient name \"${name}\" not found in Dependent list; leaving --Select--.`,
        );
      }
      cmbMember.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  // Map remaining CSV columns to page fields and set values, firing events so the page picks them up.
  const map = {
    txtBillno: bill.bill_number || "",
    txtBillDate: formattedDate,
    txtBillAmount: bill.amount || "",
    cmbBillType: bill.bill_type || "",
    txtBillIssuer: bill.issuer || "",
  };

  for (const [id, value] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing field on page: ${id}`);

    if (id === "cmbBillType") {
      // Match Bill Type by option value, then by exact text, then by partial text. Fallback to "Others".
      const select = el;
      let setValue = null;
      const v = (value || "").toString().trim();
      if (v) {
        // direct value match
        for (const opt of Array.from(select.options)) {
          if (opt.value === v) {
            setValue = opt.value;
            break;
          }
        }
        // exact text match
        if (!setValue) {
          for (const opt of Array.from(select.options)) {
            if (opt.text.trim().toLowerCase() === v.toLowerCase()) {
              setValue = opt.value;
              break;
            }
          }
        }
        // partial text match
        if (!setValue) {
          for (const opt of Array.from(select.options)) {
            if (opt.text.trim().toLowerCase().includes(v.toLowerCase())) {
              setValue = opt.value;
              break;
            }
          }
        }
      }
      if (!setValue) {
        const others = Array.from(select.options).find(
          (o) => o.text.trim().toLowerCase() === "others" || o.value === "5",
        );
        setValue = others ? others.value : select.value;
      }
      select.value = setValue;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      continue;
    }

    if (el.tagName === "SELECT") {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      el.value = value;
      // ensure page validation sees the new value
      el.dispatchEvent(new Event("input", { bubbles: true }));
      // some pages validate on blur, so fire it for the date field
      if (id === "txtBillDate")
        el.dispatchEvent(new Event("blur", { bubbles: true }));
    }
  }
}

/**
 * Wait for the page/form to reset after clicking Save.
 * Resolves when the bill number field becomes empty or changes from its initial value.
 */
function waitForReset(timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const el = document.getElementById("txtBillno");
    const initial = el ? el.value : null;
    console.log(
      "[autofill] waitForReset start; initial=",
      initial,
      "timeout=",
      timeout,
    );
    const interval = setInterval(() => {
      const cur = el ? el.value : null;
      // log changes occasionally for debugging
      if (Date.now() - start < 2000 && cur !== initial)
        console.log("[autofill] waitForReset observed immediate change: ", cur);
      if (cur === "" || cur !== initial) {
        console.log("[autofill] waitForReset resolved; cur=", cur);
        clearInterval(interval);
        resolve();
      } else if (Date.now() - start > timeout) {
        console.warn("[autofill] waitForReset timeout; last cur=", cur);
        clearInterval(interval);
        reject("timeout waiting for form reset");
      }
    }, 200);
  });
}

async function processBills(bills, delayMs = 0, opts = {}) {
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  let failed = false;
  let processedCount = 0;
  for (let i = 0; i < bills.length; i++) {
    try {
      fillBill(bills[i]);
      document.getElementById("Save232").click();
      await waitForReset();
      processedCount = i + 1;
      console.log(`✅ Saved ${processedCount}/${bills.length}`);
      // Send progress message to popup
      try {
        chrome.runtime.sendMessage({
          type: "AUTOFILL_PROGRESS",
          processed: processedCount,
          total: bills.length,
        });
      } catch (e) {
        console.warn("[autofill] Could not send progress message:", e);
      }

      if (i < bills.length - 1 && delayMs > 0) {
        console.log(`[autofill] Waiting ${delayMs}ms before next bill`);
        await sleep(delayMs);
      }
    } catch (e) {
      failed = true;
      alert(`❌ Failed at row ${i + 1}: ${e}`);
      try {
        if (opts && typeof opts.imageIndex !== "undefined") {
          console.log(
            `[autofill] Sending AUTOFILL_IMAGE_FAILED for image ${opts.imageIndex}`,
            { failedAt: i + 1, error: String(e) },
          );
          chrome.runtime.sendMessage(
            {
              type: "AUTOFILL_IMAGE_FAILED",
              imageIndex: opts.imageIndex,
              failedAt: i + 1,
              error: String(e),
            },
            (resp) => {
              if (chrome.runtime.lastError)
                console.warn(
                  "[autofill] AUTOFILL_IMAGE_FAILED sendMessage error:",
                  chrome.runtime.lastError.message,
                );
              else
                console.log(
                  "[autofill] AUTOFILL_IMAGE_FAILED acknowledged by receiver",
                  resp,
                );
            },
          );
        } else {
          console.log("[autofill] Sending AUTOFILL_FAILED", {
            failedAt: i + 1,
            error: String(e),
          });
          chrome.runtime.sendMessage({
            type: "AUTOFILL_FAILED",
            failedAt: i + 1,
            error: String(e),
          });
        }
      } catch (ex) {
        console.warn("[autofill] Could not send failure message:", ex);
      }
      break;
    }
  }

  if (!failed) {
    try {
      if (opts && typeof opts.imageIndex !== "undefined") {
        console.log(
          `[autofill] Sending AUTOFILL_IMAGE_COMPLETE for image ${opts.imageIndex}`,
          { processed: processedCount, totalImages: opts.totalImages },
        );
        chrome.runtime.sendMessage(
          {
            type: "AUTOFILL_IMAGE_COMPLETE",
            imageIndex: opts.imageIndex,
            totalImages: opts.totalImages || null,
            processed: processedCount,
          },
          (resp) => {
            if (chrome.runtime.lastError)
              console.warn(
                "[autofill] AUTOFILL_IMAGE_COMPLETE sendMessage error:",
                chrome.runtime.lastError.message,
              );
            else
              console.log(
                "[autofill] AUTOFILL_IMAGE_COMPLETE acknowledged by receiver",
                resp,
              );
          },
        );
      } else {
        console.log("[autofill] Sending AUTOFILL_COMPLETE", {
          total: bills.length,
        });
        chrome.runtime.sendMessage({
          type: "AUTOFILL_COMPLETE",
          total: bills.length,
        });
      }
    } catch (e) {
      console.warn("[autofill] Could not send completion message:", e);
    }
  }
}
