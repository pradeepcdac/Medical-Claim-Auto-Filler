function parseCSV(text) {
  const [headerLine, ...lines] = text.trim().split("\n");
  const headers = headerLine.split(",");

  return lines.map((line) => {
    const values = line.split(",");
    return Object.fromEntries(headers.map((h, i) => [h, values[i] || ""]));
  });
}

function getDependentNames(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(
      tabId,
      { type: "GET_DEPENDENT_NAMES" },
      (response) => {
        if (chrome.runtime.lastError)
          return reject(chrome.runtime.lastError.message);
        resolve((response && response.names) || []);
      },
    );
  });
}

// Simple in-memory store to avoid race between incoming image messages and waiters
const imageCompletionStore = new Map();

// Listen for progress updates from the content script and render in popup
chrome.runtime.onMessage.addListener((msg) => {
  try {
    const statusEl = document.getElementById("status");
    if (!statusEl) return;

    if (msg.type === "AUTOFILL_PROGRESS") {
      statusEl.innerText = `Processing ${msg.processed}/${msg.total}...`;
    } else if (msg.type === "AUTOFILL_COMPLETE") {
      statusEl.innerText = `Completed ${msg.total} bills.`;
    } else if (msg.type === "AUTOFILL_FAILED") {
      statusEl.innerText = `Failed at ${msg.failedAt}: ${msg.error}`;
    } else if (msg.type === "AUTOFILL_IMAGE_COMPLETE") {
      statusEl.innerText = `Completed image ${msg.imageIndex}/${msg.totalImages}.`;
      imageCompletionStore.set(msg.imageIndex, { ok: true, msg });
    } else if (msg.type === "AUTOFILL_IMAGE_FAILED") {
      statusEl.innerText = `Image ${msg.imageIndex} failed: ${msg.error || msg.reason}`;
      imageCompletionStore.set(msg.imageIndex, { ok: false, msg });
    }
  } catch (e) {
    console.warn("[autofill popup] Could not handle runtime message:", e);
  }
});

// Promise helper to wait for per-image completion messages
function waitForImageCompletion(imageIndex, timeout = 60000) {
  return new Promise((resolve, reject) => {
    // Fast-path: message already received
    if (imageCompletionStore.has(imageIndex)) {
      const st = imageCompletionStore.get(imageIndex);
      console.log(
        `[autofill popup] Fast-path: completion already present for image ${imageIndex}`,
        st,
      );
      if (st.ok) return resolve(st.msg);
      return reject(st.msg);
    }

    const handler = (msg) => {
      if (
        msg &&
        msg.type === "AUTOFILL_IMAGE_COMPLETE" &&
        msg.imageIndex === imageIndex
      ) {
        chrome.runtime.onMessage.removeListener(handler);
        clearTimeout(timer);
        // store for later queries
        imageCompletionStore.set(imageIndex, { ok: true, msg });
        resolve(msg);
      }
      if (
        msg &&
        msg.type === "AUTOFILL_IMAGE_FAILED" &&
        msg.imageIndex === imageIndex
      ) {
        chrome.runtime.onMessage.removeListener(handler);
        clearTimeout(timer);
        imageCompletionStore.set(imageIndex, { ok: false, msg });
        reject(msg);
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(handler);
      reject(new Error("timeout waiting for image completion"));
    }, timeout);
  });
}

document.getElementById("startBtn").onclick = async () => {
  const fileInput = document.getElementById("imageFiles");
  if (!fileInput.files.length) {
    document.getElementById("status").innerText =
      "Please select one or more image files.";
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  document.getElementById("status").innerText =
    "Extracting dependent names from page...";
  let names = [];
  try {
    names = await getDependentNames(tab.id);
  } catch (e) {
    document.getElementById("status").innerText =
      "Failed to get dependent names: " + e;
    return;
  }

  // Upload and process files one-by-one
  const files = Array.from(fileInput.files);
  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx];
    const fd = new FormData();
    fd.append("files", f, f.name);
    for (const n of names) fd.append("names", n);

    console.log("[autofill] Uploading file:", f.name);
    document.getElementById("status").innerText =
      `Uploading image ${idx + 1}/${files.length}: ${f.name}`;

    try {
      const resp = await fetch("http://10.208.23.158:8000/v1/analyze", {
        method: "POST",
        body: fd,
      });

      console.log("[autofill] Response status:", resp.status, "ok:", resp.ok);
      const contentType = resp.headers.get("content-type") || "";
      console.log("[autofill] Response content-type:", contentType);

      let rawText = null;
      try {
        rawText = await resp.clone().text();
        console.log(
          "[autofill] Response raw text (first 2k chars):",
          rawText.slice(0, 2000),
        );
      } catch (e) {
        console.warn("[autofill] Could not read raw text from response:", e);
      }

      if (!resp.ok) throw new Error("Server responded with " + resp.status);

      let json;
      try {
        json = await resp.json();
        console.log("[autofill] Parsed JSON:", json);
      } catch (e) {
        console.warn(
          "[autofill] JSON parse failed, will fall back to raw text if present:",
          e,
        );
        if (rawText && rawText.trim()) json = rawText;
        else throw e;
      }

      let bills = [];
      if (Array.isArray(json)) {
        bills = json;
        console.log(
          "[autofill] Detected response as array; length:",
          bills.length,
        );
      } else if (json.rows && Array.isArray(json.rows)) {
        bills = json.rows;
        console.log("[autofill] Detected response.rows; length:", bills.length);
      } else if (json.data && Array.isArray(json.data)) {
        bills = json.data;
        console.log("[autofill] Detected response.data; length:", bills.length);
      } else if (json.results && Array.isArray(json.results)) {
        console.log(
          "[autofill] Detected response.results; length:",
          json.results.length,
        );
        console.log(
          "[autofill] Results details:",
          json.results.map((r) => ({
            filename: r && r.filename,
            success: r && r.success,
          })),
        );
        bills = json.results
          .map((r) => (r && r.data ? r.data : r || null))
          .filter(Boolean);
        console.log(
          "[autofill] Extracted data objects from results; length:",
          bills.length,
          "sample:",
          bills.slice(0, 2),
        );
      } else if (typeof json === "string") {
        console.log(
          "[autofill] Response is string; attempting CSV parse. sample:",
          json.slice(0, 200),
        );
        try {
          bills = parseCSV(json);
          console.log(
            "[autofill] Parsed CSV into rows:",
            bills.length,
            bills.slice(0, 2),
          );
        } catch (e) {
          console.warn("[autofill] CSV parse failed:", e);
          bills = [];
        }
      } else {
        console.warn("[autofill] Unrecognized response shape:", json);
      }

      // Normalization used to prepare bills for page autofill
      function formatToDDMMYYYYForPopup(dateInput) {
        if (!dateInput) {
          const d = new Date();
          return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
        }
        let formatted = String(dateInput).trim();
        try {
          if (/^\d{2}\/\d{2}\/\d{4}$/.test(formatted)) {
            // already correct
          } else {
            const d = new Date(formatted.replace(/-/g, "/"));
            if (!isNaN(d.getTime())) {
              formatted = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
            } else {
              const t = new Date();
              formatted = `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}/${t.getFullYear()}`;
            }
          }
        } catch (e) {
          const t = new Date();
          formatted = `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}/${t.getFullYear()}`;
        }

        // Range: after 31-Mar-2025 and not in future
        const parts = formatted.split("/");
        const dt = new Date(
          Number(parts[2]),
          Number(parts[1]) - 1,
          Number(parts[0]),
        );
        const min = new Date(2025, 3, 1);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (isNaN(dt.getTime()) || dt < min || dt > today) {
          const t = new Date();
          return `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}/${t.getFullYear()}`;
        }
        return formatted;
      }

      function normalizeBill(b) {
        const bill = Object.assign({}, b);
        if (
          bill.patient_name &&
          String(bill.patient_name).trim().toLowerCase() === "other"
        )
          bill.patient_name = "Self";
        if (!bill.bill_number || String(bill.bill_number).trim() === "") {
          bill.bill_number = "DummyBill_serial_number";
        } else {
          let s = String(bill.bill_number).trim();
          s = s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
          if (!s) s = "DummyBill_serial_number";
          bill.bill_number = s;
        }
        bill.bill_date = formatToDDMMYYYYForPopup(bill.bill_date);
        if (!bill.bill_type || String(bill.bill_type).trim() === "")
          bill.bill_type = "Others";
        let amt = String(bill.amount || "").replace(/[^0-9.-]/g, "");
        let num = parseFloat(amt);
        if (isNaN(num)) num = 0;
        bill.amount = num.toFixed(2);
        if (!bill.issuer || String(bill.issuer).trim() === "")
          bill.issuer = "None";
        return bill;
      }

      bills = bills.map(normalizeBill);
      console.log(
        "[autofill] Normalized bills count:",
        bills.length,
        "sample:",
        bills.slice(0, 2),
      );

      if (!bills.length) {
        console.error("[autofill] No bills returned for file:", f.name, {
          rawText: rawText && rawText.slice(0, 2000),
          parsedJson: json,
        });
        document.getElementById("status").innerText =
          `No bills returned for image ${idx + 1}/${files.length}: ${f.name}`;
        continue;
      }

      // Send bills for this image to the page and wait for completion
      document.getElementById("status").innerText =
        `Processing image ${idx + 1}/${files.length}: ${f.name}`;
      chrome.tabs.sendMessage(
        tab.id,
        {
          type: "START_IMAGE_AUTOFILL",
          bills,
          imageIndex: idx + 1,
          totalImages: files.length,
          filename: f.name,
        },
        (resp) => {
          if (chrome.runtime.lastError) {
            console.warn(
              "[autofill] START_IMAGE_AUTOFILL sendMessage error:",
              chrome.runtime.lastError.message,
            );
          } else {
            console.log("[autofill] START_IMAGE_AUTOFILL ack:", resp);
          }
        },
      );

      // Wait for completion message from content script
      try {
        await waitForImageCompletion(idx + 1, 60000);
        document.getElementById("status").innerText =
          `Completed image ${idx + 1}/${files.length}: ${f.name}`;
      } catch (e) {
        document.getElementById("status").innerText =
          `Image ${idx + 1} failed: ${e}`;
        console.error("[autofill] Image processing failed:", e);
        break;
      }
    } catch (e) {
      document.getElementById("status").innerText = "Upload failed: " + e;
      console.error("[autofill] Upload failed for file:", f.name, e);
      break;
    }
  }

  document.getElementById("status").innerText =
    `All images processed (${files.length})`;
};
