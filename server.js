require("dotenv").config();
const express = require("express");
const axios = require("axios");
const cors = require("cors");
const crypto = require("crypto");
const { google } = require("googleapis");

const app = express();
const allowedOrigins = new Set(
  (process.env.WEB_ORIGINS || "https://menzshops.com,https://www.menzshops.com")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "100kb" }));

function constantTimeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue || ""));
  const right = Buffer.from(String(rightValue || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function signSession(username, expiresAt) {
  const payload = Buffer.from(JSON.stringify({ sub: username, exp: expiresAt })).toString("base64url");
  const signature = crypto.createHmac("sha256", process.env.SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function readSession(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !process.env.SESSION_SECRET) return null;

  const [payload, signature] = parts;
  const expected = crypto.createHmac("sha256", process.env.SESSION_SECRET).update(payload).digest("base64url");
  if (!constantTimeEqual(signature, expected)) return null;

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (claims.sub !== process.env.ADMIN_USERNAME || !Number.isFinite(claims.exp) || claims.exp <= Date.now()) return null;
    return claims;
  } catch (_) {
    return null;
  }
}

function requireAdmin(req, res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.get("authorization") || "");
  const claims = match && readSession(match[1]);
  if (!claims) return res.status(401).json({ ok: false, error: "กรุณาเข้าสู่ระบบใหม่" });
  req.adminUsername = claims.sub;
  next();
}

app.get("/", (req, res) => {
  res.send("Google Sheet Backend is running ✅");
});

app.post("/admin/login", (req, res) => {
  const { username, password } = req.body || {};
  const configured = process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD && process.env.SESSION_SECRET;
  if (!configured || process.env.SESSION_SECRET.length < 32) {
    return res.status(503).json({ ok: false, error: "Admin login is not configured on the server" });
  }

  if (!constantTimeEqual(username, process.env.ADMIN_USERNAME) || !constantTimeEqual(password, process.env.ADMIN_PASSWORD)) {
    return res.status(401).json({ ok: false, error: "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง" });
  }

  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  return res.json({ ok: true, token: signSession(process.env.ADMIN_USERNAME, expiresAt), expiresAt });
});

function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function columnLetters(index) {
  let number = index + 1;
  let result = "";
  while (number > 0) {
    const remainder = (number - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    number = Math.floor((number - 1) / 26);
  }
  return result;
}

function normalizeHeader(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

let sheetsClient;
function getSheetsClient() {
  if (sheetsClient) return sheetsClient;

  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  const privateKey = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!clientEmail || !privateKey) throw new Error("Google service-account credentials are not configured");

  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: clientEmail, private_key: privateKey },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"]
  });
  sheetsClient = google.sheets({ version: "v4", auth });
  return sheetsClient;
}

app.post("/update-tracking", requireAdmin, async (req, res) => {
  const orderNumber = String((req.body || {}).orderNumber || "").trim();
  const trackingNumber = String((req.body || {}).trackingNumber || "").trim();
  if (!/^\d+$/.test(orderNumber)) {
    return res.status(400).json({ ok: false, sheetSaved: false, error: "เลขคำสั่งซื้อไม่ถูกต้อง" });
  }
  if (!/^[A-Za-z0-9]{6,30}$/.test(trackingNumber)) {
    return res.status(400).json({ ok: false, sheetSaved: false, error: "เลขพัสดุไม่ถูกต้อง" });
  }
  if (!process.env.SHEET_ID) {
    return res.status(503).json({ ok: false, sheetSaved: false, error: "SHEET_ID is not configured" });
  }

  const sheetName = process.env.SHEET_NAME || "orders";
  const trackingHeader = process.env.TRACK_HEADER || "trackingNumber";
  const orderColumn = Number(process.env.ORDER_COLUMN || 0);
  const range = `${quoteSheetName(sheetName)}!A:ZZ`;

  try {
    const sheets = getSheetsClient();
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range
    });
    const rows = result.data.values || [];
    if (rows.length < 2) {
      return res.status(404).json({ ok: false, sheetSaved: false, error: "ไม่พบรายการคำสั่งซื้อในชีต" });
    }

    const headers = rows[0].map((value) => String(value || "").trim());
    const orderAliases = new Set([
      "ordernumber", "order number", "order_number", "เลขคำสั่งซื้อ", "เลขออเดอร์", "orderid", "order id"
    ]);
    let orderCol = orderColumn > 0 ? orderColumn - 1 : headers.findIndex((header) => orderAliases.has(normalizeHeader(header)));
    if (orderCol < 0 || orderCol >= headers.length) {
      return res.status(422).json({ ok: false, sheetSaved: false, error: "หาคอลัมน์เลขคำสั่งซื้อไม่เจอ" });
    }

    const rowIndex = rows.findIndex((row, index) => index > 0 && String(row[orderCol] || "").trim() === orderNumber);
    if (rowIndex < 0) {
      return res.status(404).json({ ok: false, sheetSaved: false, error: `ไม่พบคำสั่งซื้อ ${orderNumber}` });
    }

    let trackingCol = headers.findIndex((header) => normalizeHeader(header) === normalizeHeader(trackingHeader));
    if (trackingCol < 0) {
      trackingCol = headers.length;
      await sheets.spreadsheets.values.update({
        spreadsheetId: process.env.SHEET_ID,
        range: `${quoteSheetName(sheetName)}!${columnLetters(trackingCol)}1`,
        valueInputOption: "RAW",
        requestBody: { values: [[trackingHeader]] }
      });
    }

    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `${quoteSheetName(sheetName)}!${columnLetters(trackingCol)}${rowIndex + 1}`,
      valueInputOption: "RAW",
      requestBody: { values: [[trackingNumber]] }
    });

    return res.json({ ok: true, sheetSaved: true });
  } catch (error) {
    console.error("Error updating tracking number:", error.message);
    return res.status(500).json({ ok: false, sheetSaved: false, error: error.message });
  }
});

// Keep the existing order-creation route intact.
app.post("/save-order", async (req, res) => {
  if (!process.env.APPSCRIPT_URL) {
    return res.status(503).json({ status: "Failed to save", error: "APPSCRIPT_URL is not configured" });
  }
  try {
    const response = await axios.post(process.env.APPSCRIPT_URL, req.body);
    return res.status(200).json({ status: "Saved to sheet", data: response.data });
  } catch (error) {
    console.error("Error sending order to Apps Script:", error.message);
    return res.status(500).json({ status: "Failed to save", error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
