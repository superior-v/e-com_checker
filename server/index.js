// index.js
import express from "express";
import cors from "cors";
import * as cheerio from "cheerio";
import { z } from "zod";
import { chromium } from "playwright";
import multer from "multer";
import sharp from "sharp";
import Tesseract from "tesseract.js";

// ---------------- App setup ----------------
const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const upload = multer(); // in-memory uploads
const PORT = process.env.PORT || 3001;

// ---------------- Shared helpers ----------------
const ALLOW_RE = [/(\.|^)amazon\.in$/i, /(\.|^)flipkart\.com$/i, /(\.|^)myntra\.com$/i];
const isAllowedHost = (host) => ALLOW_RE.some((re) => re.test(host));

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const COMMON_HEADERS = {
  "User-Agent": UA,
  "Accept-Language": "en-IN,en;q=0.9",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Upgrade-Insecure-Requests": "1",
};

// Node 18+ has global fetch; if on Node <18, install node-fetch and import it.
const fetchWithTimeout = async (url, opts = {}, ms = 12000) => {
  const ac = new AbortController();
  const id = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(id);
  }
};

const normalizePrice = (val) => {
  if (val == null) return null;
  if (typeof val === "number") return val;
  const n = Number(String(val).replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const platformFromHost = (host) =>
  host.includes("amazon")
    ? "Amazon"
    : host.includes("flipkart")
    ? "Flipkart"
    : host.includes("myntra")
    ? "Myntra"
    : "Unknown";

const minimalOk = (d) => !!(d?.productName || d?.brand || d?.price || d?.image);

const avgConfidence = (words) => {
  if (!words?.length) return 0;
  const sum = words.reduce((a, w) => a + (w.confidence || 0), 0);
  return Math.round((sum / words.length) * 10) / 10;
};

// --------- Light parser for Legal Metrology fields from OCR text ---------
function parseFields(fullText) {
  const text = (fullText || "").replace(/\s+/g, " ").toUpperCase();

  const mMrp = text.match(
    /(MRP|M\.R\.P)[^0-9]*([₹R]?\s?\d{1,3}(?:[ ,]?\d{3})*(?:\.\d{1,2})?)/
  );
  const mNet = text.match(
    /(?:NET\s*(?:QTY|QUANTITY|WT|WEIGHT)[^0-9A-Z]*)?(\d+(?:\.\d+)?\s?(?:ML|L|G|KG|GM))/
  );
  const mBest = text.match(
    /BEST\s+BEFORE[^A-Z0-9]*([0-9]{1,2}\s*(?:MONTH|MONTHS|YEAR|YEARS)|\d+\s*DAYS)/
  );
  const mOrigin = text.match(/COUNTRY\s+OF\s+ORIGIN[^A-Z0-9]*([A-Z]+)/);
  const mManu = text.match(
    /(?:MFD\s+BY|MANUFACTURER|MFRD\s+BY|MFG\s+BY)[^A-Z0-9]*([A-Z0-9&\-\., ]{6,})/
  );
  const mCare = text.match(
    /(?:CONSUMER\s*CARE|CUSTOMER\s*CARE)[^0-9]*(\d{3,}[-\s]?\d{3,}[-\s]?\d{3,}|\d{10,})/
  );
  const mName = text.match(
    /([A-Z][A-Z0-9 \-\+]{6,})\s*(?:HONEY|TEA|OIL|RICE|BISCUIT|MILK|JUICE|POWDER)?/
  );

  return {
    productName: { text: mName?.[1] || null, confidence: 80, compliant: !!mName },
    netQuantity: { text: mNet?.[1] || null, confidence: 85, compliant: !!mNet },
    mrp: { text: mMrp?.[2] || null, confidence: 85, compliant: !!mMrp },
    manufacturer: { text: mManu?.[1]?.trim() || null, confidence: 70, compliant: !!mManu },
    countryOfOrigin: { text: mOrigin?.[1] || null, confidence: 70, compliant: !!mOrigin },
    consumerCare: { text: mCare?.[1] || null, confidence: 70, compliant: !!mCare },
    bestBefore: { text: mBest?.[1] || null, confidence: 65, compliant: !!mBest },
  };
}

// ---------------- SANDBOX product fixtures ----------------
const SANDBOX = {
  amazon: {
    B07WNS52H2: {
      productName:
        "NAKPRO Micronised Creatine Monohydrate 250g, Unflavoured (83 Servings)",
      brand: "NAKPRO",
      price: 499,
      currency: "INR",
      image: "https://via.placeholder.com/400x400.png?text=NAKPRO+Creatine",
      rating: 4.2,
      ratingCount: 2971,
    },
  },
  flipkart: {
    "example-sku-1": {
      productName: "Organic Honey – 500g",
      brand: "Forest Gold",
      price: 349,
      currency: "INR",
      image: "https://via.placeholder.com/400x400.png?text=Flipkart+Honey",
      rating: 4.1,
      ratingCount: 812,
    },
  },
  myntra: {
    "example-sku-2": {
      productName: "Organic Green Tea – 100g",
      brand: "Teawise",
      price: 249,
      currency: "INR",
      image: "https://via.placeholder.com/400x400.png?text=Myntra+Tea",
      rating: 4.4,
      ratingCount: 122,
    },
  },
};

function extractSandboxKey(u) {
  const host = u.hostname.toLowerCase();

  if (host.endsWith("amazon.in")) {
    let m = u.pathname.match(/\/dp\/([A-Z0-9]{10})/i);
    if (m) return { vendor: "amazon", key: m[1].toUpperCase() };
    m = u.pathname.match(/\/gp\/product\/([A-Z0-9]{10})/i);
    if (m) return { vendor: "amazon", key: m[1].toUpperCase() };
    const asin = u.searchParams.get("ASIN") || u.searchParams.get("asin");
    if (asin && /^[A-Z0-9]{10}$/i.test(asin))
      return { vendor: "amazon", key: asin.toUpperCase() };
  }

  if (host.endsWith("flipkart.com")) return { vendor: "flipkart", key: "example-sku-1" };
  if (host.endsWith("myntra.com")) return { vendor: "myntra", key: "example-sku-2" };
  return null;
}

function sandboxLookup(u) {
  const info = extractSandboxKey(u);
  if (!info) return null;
  const item = SANDBOX[info.vendor]?.[info.key];
  if (!item) return null;
  return {
    platform: platformFromHost(u.hostname),
    url: u.href,
    productName: item.productName,
    brand: item.brand,
    price: item.price,
    currency: item.currency || "INR",
    image: item.image || null,
    rating: item.rating ?? null,
    ratingCount: item.ratingCount ?? null,
  };
}

// ---------------- HTML extraction (fast path) ----------------
function extractFromHtml(html, finalUrl) {
  const $ = cheerio.load(html);
  const host = new URL(finalUrl).hostname.toLowerCase();

  const t = (sel) => $(sel).first().text()?.trim() || null;
  const attr = (sel, a) => $(sel).first().attr(a) || null;
  const meta = (p) => $(`meta[property="${p}"]`).attr("content") || null;

  let productName = null,
    brand = null,
    price = null,
    currency = "INR",
    image = null,
    rating = null,
    ratingCount = null;

  // JSON-LD
  const jsonld = $('script[type="application/ld+json"]')
    .toArray()
    .map((s) => {
      try {
        return JSON.parse($(s).text());
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .flatMap((n) => (Array.isArray(n) ? n : [n]));

  const productNode =
    jsonld.find((n) => n?.["@type"] === "Product" || n?.["@type"]?.includes?.("Product")) ||
    null;

  if (productNode) {
    productName ||= productNode.name || null;
    brand ||= typeof productNode.brand === "string"
      ? productNode.brand
      : productNode.brand?.name || null;
    image ||= Array.isArray(productNode.image) ? productNode.image[0] : productNode.image || null;
    const offers = Array.isArray(productNode.offers) ? productNode.offers[0] : productNode.offers;
    if (offers) {
      price ||= offers.price || null;
      currency = offers.priceCurrency || currency;
    }
    const agg = productNode.aggregateRating || null;
    if (agg) {
      rating = agg.ratingValue ?? rating;
      ratingCount = agg.ratingCount ?? agg.reviewCount ?? ratingCount;
    }
  }

  // Domain fallbacks
  if (host.endsWith("amazon.in")) {
    productName ||= t("#productTitle") || t("span#title") || meta("og:title") || $("title").text().trim();
    if (productName && /: Amazon\.in/i.test(productName)) {
      productName = productName.replace(/\s*: Amazon\.in.*$/i, "").trim();
    }
    brand ||= t("#bylineInfo") || t("a#bylineInfo") || t("tr.po-brand td.a-span9 span") || t(".po-brand .a-span9 .a-size-base");
    price ||= t(".a-price .a-offscreen") || t("#priceblock_ourprice") || t("#priceblock_dealprice")
      || t(".apexPriceToPay .a-offscreen") || t("span.a-price-whole") || meta("product:price:amount");
    image ||= meta("og:image") || attr("#landingImage","data-old-hires") || attr("#landingImage","src") || attr("#imgTagWrapperId img","src");
  } else if (host.endsWith("flipkart.com")) {
    productName ||= t("span.B_NuCI") || meta("og:title") || $("title").text().trim();
    brand ||= t("span.G6XhRU") || $("._2whKao").first().text();
    price ||= t("div._30jeq3._16Jk6d") || $("._25b18c ._30jeq3").first().text() || $("div._30jeq3").first().text() || meta("product:price:amount");
    image ||= meta("og:image") || attr("img._396cs4._2amPTt._3qGmMb","src") || attr("img._396cs4","src");
  } else if (host.endsWith("myntra.com")) {
    productName ||= [t("h1.pdp-title"), t("h1.pdp-name")].filter(Boolean).join(" ") || meta("og:title") || $("title").text().trim();
    brand ||= t("h1.pdp-title");
    price ||= t(".pdp-discounted-price") || t(".pdp-price") || $("span.pdp-price").first().text() || meta("product:price:amount");
    image ||= meta("og:image") || attr(".image-grid-container img, .image-grid img","src");
  }

  return {
    platform: platformFromHost(host),
    url: finalUrl,
    productName,
    brand,
    price: normalizePrice(price),
    currency,
    image,
    rating: rating != null ? Number(rating) : null,
    ratingCount: ratingCount != null ? Number(ratingCount) : null,
  };
}

// ---------------- Playwright fallback ----------------
async function extractWithBrowser(startUrl) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent: UA,
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      viewport: { width: 1366, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForTimeout(900);

    const finalUrl = page.url();
    const host = new URL(finalUrl).hostname.toLowerCase();
    if (!isAllowedHost(host)) throw new Error(`Final domain not allowed: ${host}`);

    // JSON-LD try
    const prod = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      for (const s of nodes) {
        try {
          const val = JSON.parse(s.textContent || "null");
          const arr = Array.isArray(val) ? val : [val];
          const p = arr.find(
            (n) =>
              n &&
              (n["@type"] === "Product" ||
                (Array.isArray(n["@type"]) && n["@type"].includes("Product")))
          );
          if (p) return p;
        } catch {}
      }
      return null;
    });

    let productName = null,
      brand = null,
      price = null,
      image = null,
      rating = null,
      ratingCount = null,
      currency = "INR";

    if (prod) {
      productName = prod.name || null;
      brand = typeof prod.brand === "string" ? prod.brand : prod.brand?.name || null;
      image = Array.isArray(prod.image) ? prod.image[0] : prod.image || null;
      const offers = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers;
      if (offers) {
        price = offers.price || null;
        currency = offers.priceCurrency || currency;
      }
      if (prod.aggregateRating) {
        rating = prod.aggregateRating.ratingValue ?? null;
        ratingCount =
          prod.aggregateRating.ratingCount ?? prod.aggregateRating.reviewCount ?? null;
      }
    }

    // Domain fallbacks
    if (host.endsWith("amazon.in")) {
      productName ||= (await page
        .locator("#productTitle, span#title")
        .first()
        .textContent()
        .catch(() => null))
        ?.trim() || null;
      if (productName && /: Amazon\.in/i.test(productName))
        productName = productName.replace(/\s*: Amazon\.in.*$/i, "").trim();

      brand ||= (await page
        .locator(
          "#bylineInfo, a#bylineInfo, tr.po-brand td.a-span9 span, .po-brand .a-span9 .a-size-base"
        )
        .first()
        .textContent()
        .catch(() => null))
        ?.trim() || null;

      const priceText = await page
        .locator(
          ".a-price .a-offscreen, #priceblock_ourprice, #priceblock_dealprice, .apexPriceToPay .a-offscreen, span.a-price-whole"
        )
        .first()
        .textContent()
        .catch(() => null);
      price ||= priceText?.trim() || null;

      image ||=
        (await page
          .locator("#landingImage, #imgTagWrapperId img")
          .first()
          .getAttribute("src")
          .catch(() => null)) || null;
    } else if (host.endsWith("flipkart.com")) {
      productName ||= (await page
        .locator("span.B_NuCI")
        .first()
        .textContent()
        .catch(() => null))
        ?.trim() || null;
      brand ||= (await page
        .locator("span.G6XhRU, ._2whKao")
        .first()
        .textContent()
        .catch(() => null))
        ?.trim() || null;
      const priceText = await page
        .locator("div._30jeq3._16Jk6d, ._25b18c ._30jeq3, div._30jeq3")
        .first()
        .textContent()
        .catch(() => null);
      price ||= priceText?.trim() || null;
      image ||= await page
        .locator("img._396cs4._2amPTt._3qGmMb, img._396cs4")
        .first()
        .getAttribute("src")
        .catch(() => null);
    } else if (host.endsWith("myntra.com")) {
      const t1 = await page.locator("h1.pdp-title").first().textContent().catch(() => null);
      const t2 = await page.locator("h1.pdp-name").first().textContent().catch(() => null);
      productName ||= [t1?.trim(), t2?.trim()].filter(Boolean).join(" ") || null;
      brand ||= t1?.trim() || null;
      const priceText = await page
        .locator(".pdp-discounted-price, .pdp-price, span.pdp-price")
        .first()
        .textContent()
        .catch(() => null);
      price ||= priceText?.trim() || null;
      image ||= await page
        .locator(".image-grid-container img, .image-grid img")
        .first()
        .getAttribute("src")
        .catch(() => null);
    }

    return {
      platform: platformFromHost(host),
      url: finalUrl,
      productName,
      brand,
      price: normalizePrice(price),
      currency,
      image,
      rating: rating != null ? Number(rating) : null,
      ratingCount: ratingCount != null ? Number(ratingCount) : null,
    };
  } finally {
    await chromium.closeAll().catch(() => {});
  }
}

// ---------------- Image proxy (for client OCR previews) ----------------
app.get("/api/proxy-image", async (req, res) => {
  try {
    const url = z.string().url().parse(req.query.url);
    const resp = await fetch(url);
    if (!resp.ok) return res.status(resp.status).end();
    const ct = resp.headers.get("content-type") || "image/jpeg";
    const buf = Buffer.from(await resp.arrayBuffer());
    res.setHeader("Content-Type", ct);
    res.send(buf);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Proxy error";
    res.status(500).json({ error: msg });
  }
});

// ---------------- HIGH-QUALITY SERVER OCR ----------------
// POST /api/ocr
// - multipart/form-data with field "image"  OR  JSON { url: "https://..." }
// - optional: body.lang = "eng" | "eng+hin"
app.post("/api/ocr", upload.single("image"), async (req, res) => {
  try {
    const lang = typeof req.body?.lang === "string" ? req.body.lang : "eng";

    let inputBuffer = null;

    if (req.file?.buffer) {
      inputBuffer = req.file.buffer;
    } else if (req.body?.url) {
      const url = z.string().url().parse(req.body.url);
      const r = await fetch(url);
      if (!r.ok) return res.status(400).json({ error: "Could not fetch image URL" });
      inputBuffer = Buffer.from(await r.arrayBuffer());
    } else {
      return res.status(400).json({ error: "Provide an image file or url" });
    }

    // Preprocess with Sharp (grayscale, upscale, normalize, sharpen, threshold)
    const TARGET_W = 2000;
    let img = sharp(inputBuffer)
      .grayscale()
      .resize({ width: TARGET_W, withoutEnlargement: false, fit: "inside" })
      .normalise()
      .sharpen(1);
    try {
      img = img.threshold(128);
    } catch (_) {}
    const preprocessed = await img.png().toBuffer();

    // Two passes: general + numeric-friendly whitelist
    const [gen, num] = await Promise.all([
      Tesseract.recognize(preprocessed, lang, {
        tessedit_pageseg_mode: 6,
        preserve_interword_spaces: "1",
      }),
      Tesseract.recognize(preprocessed, "eng", {
        tessedit_pageseg_mode: 6,
        tessedit_char_whitelist:
          "0123456789 .,/:-₹kgKgGmMlLMRPmrpNETQtyQTYWTwtRsINR",
      }),
    ]);

    const text1 = (gen?.data?.text || "").trim();
    const text2 = (num?.data?.text || "").trim();
    const fullText = [text1, text2].join("\n");

    const words = (gen?.data?.words || []).concat(num?.data?.words || []);
    const confidence = avgConfidence(words);

    const detectedFields = parseFields(fullText);
    const extractedText = fullText ? fullText.split(/\n+/).filter(Boolean) : [];

    return res.json({
      confidence,
      extractedText,
      detectedFields,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "OCR error";
    console.error("[/api/ocr] error:", msg);
    return res.status(500).json({ error: msg });
  }
});

// ---------------- Product info route ----------------
app.get("/api/product-info", async (req, res) => {
  try {
    const inputUrl = z.string().url().parse(req.query.url);
    const mode = String(req.query.mode || "auto"); // sandbox | auto | html | browser

    const u0 = new URL(inputUrl);
    if (!isAllowedHost(u0.hostname)) {
      return res.status(400).json({ error: `Domain not allowed: ${u0.hostname}` });
    }

    console.log(`[product-info] mode=${mode} url=${inputUrl}`);

    // SANDBOX
    if (mode === "sandbox") {
      const data = sandboxLookup(u0);
      if (!data) {
        console.warn("[sandbox] no fixture for", u0.href);
        return res.status(404).json({
          error: "Sandbox has no fixture for this URL/ID. Add a mock in SANDBOX map.",
        });
      }
      return res.json(data);
    }

    // HTML fast path
    const tryHtml = async () => {
      const resp = await fetchWithTimeout(inputUrl, { redirect: "follow", headers: COMMON_HEADERS });
      if (!resp.ok) throw new Error(`Upstream returned ${resp.status}`);
      const finalUrl = resp.url || inputUrl;
      const u = new URL(finalUrl);
      if (!isAllowedHost(u.hostname)) throw new Error(`Final domain not allowed: ${u.hostname}`);
      const html = await resp.text();
      if (/robot|captcha|unusual\s+traffic|automated\s+access/i.test(html)) {
        console.warn("[html] robot/captcha detected; falling back to browser");
        return null;
      }
      return extractFromHtml(html, finalUrl);
    };

    if (mode === "html") {
      const data = await tryHtml();
      if (!data || !minimalOk(data)) return res.status(451).json({ error: "Extraction incomplete (html)." });
      return res.json(data);
    }

    if (mode === "browser") {
      const data = await extractWithBrowser(inputUrl);
      if (!minimalOk(data)) return res.status(451).json({ error: "Extraction incomplete (browser)." });
      return res.json(data);
    }

    // AUTO
    let data = await tryHtml();
    if (!data || !minimalOk(data)) {
      data = await extractWithBrowser(inputUrl);
      if (!minimalOk(data)) return res.status(451).json({ error: "Could not extract product details (auto)." });
    }
    return res.json(data);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Something went wrong";
    console.error("[product-info] error:", msg);
    return res.status(500).json({ error: msg });
  }
});

// ---------------- Start ----------------
app.listen(PORT, () => {
  console.log(`Backend running at http://localhost:${PORT}`);
});
