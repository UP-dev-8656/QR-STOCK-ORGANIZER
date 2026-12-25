/**
 * QR-Stock Organizer Website QR Scanner Module
 *
 * Uses the native browser BarcodeDetector API with getUserMedia camera preview
 * when available, and gracefully falls back to manual QR / UUID entry so the
 * dashboard works reliably across all browsers without external CDN scripts.
 */
(function (global) {
  "use strict";

  const QR_PREFIX = "QRSTK:LOC:";
  let activeStream = null;
  let scanTimer = null;
  let lastPayload = "";
  let lastScanAt = 0;

  function extractLocationUuid(rawValue) {
    const cleaned = String(rawValue || "").replace(/[\r\n\t]+/g, "").trim();
    if (!cleaned) return "";
    if (cleaned.toUpperCase().startsWith(QR_PREFIX)) {
      return cleaned.slice(QR_PREFIX.length).trim();
    }
    return cleaned;
  }

  function isCameraScanningSupported() {
    return Boolean(
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      typeof global.BarcodeDetector === "function"
    );
  }

  function stopScanner(videoEl) {
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (activeStream) {
      activeStream.getTracks().forEach(function (track) { track.stop(); });
      activeStream = null;
    }
    if (videoEl) {
      videoEl.srcObject = null;
    }
  }

  async function startScanner(videoEl, onDetect, onStatus) {
    stopScanner(videoEl);
    if (!isCameraScanningSupported()) {
      if (onStatus) {
        onStatus("warn", "Live camera QR decoding is unavailable in this browser. Paste or enter a location QR / UUID below.");
      }
      return false;
    }

    try {
      const detector = new global.BarcodeDetector({ formats: ["qr_code"] });
      activeStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false
      });
      videoEl.srcObject = activeStream;
      await videoEl.play();
      if (onStatus) {
        onStatus("info", "Camera active. Point at a QR-Stock location label.");
      }

      scanTimer = setInterval(async function () {
        if (!videoEl || videoEl.readyState < 2) return;
        try {
          const codes = await detector.detect(videoEl);
          if (!codes || !codes.length) return;
          const raw = String(codes[0].rawValue || "").trim();
          if (!raw) return;
          const now = Date.now();
          if (raw === lastPayload && now - lastScanAt < 2500) return;
          lastPayload = raw;
          lastScanAt = now;
          const uuid = extractLocationUuid(raw);
          if (uuid && onDetect) {
            onDetect(raw, uuid);
          }
        } catch (_) {
          // Ignore transient frame decoding errors.
        }
      }, 300);
      return true;
    } catch (err) {
      stopScanner(videoEl);
      if (onStatus) {
        onStatus("error", "Camera permission denied or unavailable. Use manual QR / UUID lookup below.");
      }
      return false;
    }
  }

  global.QrStockScanner = {
    extractLocationUuid: extractLocationUuid,
    isCameraScanningSupported: isCameraScanningSupported,
    startScanner: startScanner,
    stopScanner: stopScanner
  };
})(window);
