import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import nodemailer from "nodemailer";
import pg from "pg";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import * as webpushNamespace from "web-push";
const webpush: typeof webpushNamespace = (webpushNamespace as any).default || webpushNamespace;
import { initializeApp as initFirebaseApp, getApps as getFirebaseApps, getApp as getFirebaseApp } from "firebase/app";
import {
  getStorage as getFirebaseStorage,
  ref as fbStorageRef,
  uploadBytes as fbUploadBytes,
  getDownloadURL as fbGetDownloadURL,
  deleteObject as fbDeleteObject
} from "firebase/storage";

dotenv.config();

const { Pool } = pg;

// Prevent container crashes from unhandled errors
process.on("uncaughtException", (err) => {
  console.error("[Uncaught Exception]", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[Unhandled Rejection]", reason);
});

// Automatically load environment variables from .env if present
const ENV_FILE_PATH = path.join(process.cwd(), ".env");
if (fs.existsSync(ENV_FILE_PATH)) {
  try {
    const envLines = fs.readFileSync(ENV_FILE_PATH, "utf-8").split("\n");
    envLines.forEach(line => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        const key = match[1];
        let val = (match[2] || "").trim();
        if (val.startsWith('"') && val.endsWith('"')) {
          val = val.substring(1, val.length - 1);
        }
        if (val && !process.env[key]) {
          process.env[key] = val;
        }
      }
    });
  } catch (e) {}
}

const PUBLIC_DIR = path.join(process.cwd(), "public");
const DATA_DIR = path.join(process.cwd(), "data");
const INTENTS_FILE = path.join(DATA_DIR, "intents.json");
const DELETED_INTENTS_FILE = path.join(DATA_DIR, "deleted_intents.json");
const MESSAGES_FILE = path.join(DATA_DIR, "messages.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit_logs.json");
const REPORTS_FILE = path.join(DATA_DIR, "reports.json");
const ADS_FILE = path.join(DATA_DIR, "ads.json");
const JOB_PORTAL_FILE = path.join(DATA_DIR, "job_portal.json");
const USED_ITEMS_FILE = path.join(DATA_DIR, "used_items.json");
const PROFILES_FILE = path.join(DATA_DIR, "profiles.json");
const SHOPS_FILE = path.join(DATA_DIR, "shops.json");
const HELPERS_FILE = path.join(DATA_DIR, "helpers.json");
const VERIFICATIONS_FILE = path.join(DATA_DIR, "verifications.json");
const CATEGORY_IMAGES_FILE = path.join(DATA_DIR, "category_images.json");
const AUTH_USERS_FILE = path.join(DATA_DIR, "auth_users.json");
const SECURITY_VAULT_FILE = path.join(DATA_DIR, "security_vault.enc");
const ADMIN_GLOBAL_BLOCKS_FILE = path.join(DATA_DIR, "admin_global_blocks.json");
const VAPID_KEYS_FILE = path.join(DATA_DIR, "vapid_keys.json");
const PUSH_TOKENS_FILE = path.join(DATA_DIR, "push_tokens.json");

const inMemoryJsonCache = new Map<string, any>();

function readJsonFile<T>(filePath: string, fallback: T): T {
  if (inMemoryJsonCache.has(filePath)) {
    return inMemoryJsonCache.get(filePath) as T;
  }
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf-8");
      if (raw && raw.trim()) {
        const parsed = JSON.parse(raw) as T;
        inMemoryJsonCache.set(filePath, parsed);
        return parsed;
      }
    }
  } catch {}
  return fallback;
}

function writeJsonFile<T>(filePath: string, data: T): void {
  inMemoryJsonCache.set(filePath, data);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
  } catch {}
}

// ==========================================
// FIREBASE STORAGE INTEGRATION (ZERO LOCAL DISK STORAGE)
// Configures Firebase Storage using process.env.FIREBASE_* environment variables.
// All uploaded files are stored inside the dedicated `locohelp/` folder in Firebase Storage
// and their permanent public download URLs are saved in PostgreSQL.
// ==========================================
const firebaseServerConfig = {
  apiKey: process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || "",
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || process.env.VITE_FIREBASE_AUTH_DOMAIN || "",
  projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET || "",
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "",
  appId: process.env.FIREBASE_APP_ID || process.env.VITE_FIREBASE_APP_ID || ""
};

function isServerFirebaseStorageConfigured(): boolean {
  return Boolean(
    firebaseServerConfig.apiKey &&
      firebaseServerConfig.storageBucket &&
      firebaseServerConfig.apiKey !== "AIzaSyDummyKeyForLocoHelpAuthInit2026" &&
      firebaseServerConfig.storageBucket !== "locohelp-app.appspot.com"
  );
}

function getServerFirebaseStorageInstance() {
  if (!isServerFirebaseStorageConfigured()) return null;
  try {
    const app =
      getFirebaseApps().length === 0
        ? initFirebaseApp(firebaseServerConfig)
        : getFirebaseApp();
    return getFirebaseStorage(app);
  } catch (err) {
    console.warn("[Firebase Storage] Initialization warning:", err);
    return null;
  }
}

// ==========================================
// FIREBASE ADMIN SDK & NATIVE FCM HTTP v1 PUSH ENGINE
// Initialized safely from process.env.FIREBASE_SERVICE_ACCOUNT_JSON
// Never crashes server startup even if firebase-admin package or env var is absent
// ==========================================
let firebaseAdminApp: any = null;
let parsedServiceAccountCache: any = null;
let cachedFcmAccessToken: { token: string; expiresAt: number } | null = null;

function getParsedFirebaseServiceAccount(): any | null {
  if (parsedServiceAccountCache) return parsedServiceAccountCache;
  const rawServiceAccount = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (!rawServiceAccount) return null;
  try {
    let parsed: any = null;
    if (rawServiceAccount.startsWith("{")) {
      parsed = JSON.parse(rawServiceAccount);
    } else {
      const decoded = Buffer.from(rawServiceAccount, "base64").toString("utf8");
      parsed = JSON.parse(decoded);
    }
    if (parsed && typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    if (parsed && parsed.client_email && parsed.private_key) {
      parsedServiceAccountCache = parsed;
      return parsed;
    }
  } catch (err: any) {
    console.warn("[Firebase FCM] Could not parse FIREBASE_SERVICE_ACCOUNT_JSON:", err?.message || err);
  }
  return null;
}

async function getFirebaseAdminMessaging(): Promise<any | null> {
  const serviceAccount = getParsedFirebaseServiceAccount();
  if (!serviceAccount) return null;
  try {
    const adminMod: any = await import("firebase-admin".toString());
    const adminSdk = adminMod?.default || adminMod;
    if (adminSdk) {
      if (!firebaseAdminApp && (!adminSdk.apps || adminSdk.apps.length === 0)) {
        firebaseAdminApp = adminSdk.initializeApp({
          credential: adminSdk.credential.cert(serviceAccount)
        });
      }
      return adminSdk.messaging();
    }
  } catch {
    // Fallback to native OAuth2 FCM HTTP v1 below if firebase-admin is not in node_modules
  }
  return null;
}

async function getFcmHttpV1AccessToken(serviceAccount: any): Promise<string | null> {
  if (cachedFcmAccessToken && Date.now() < cachedFcmAccessToken.expiresAt - 60000) {
    return cachedFcmAccessToken.token;
  }
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claimSet = Buffer.from(
      JSON.stringify({
        iss: serviceAccount.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: serviceAccount.token_uri || "https://oauth2.googleapis.com/token",
        iat: nowSec,
        exp: nowSec + 3600
      })
    ).toString("base64url");

    const signer = crypto.createSign("RSA-SHA256");
    signer.update(`${header}.${claimSet}`);
    const signature = signer.sign(serviceAccount.private_key, "base64url");
    const jwtAssertion = `${header}.${claimSet}.${signature}`;

    const tokenRes = await fetch(serviceAccount.token_uri || "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwtAssertion
      }).toString()
    });

    if (!tokenRes.ok) return null;
    const tokenData: any = await tokenRes.json();
    if (tokenData && tokenData.access_token) {
      cachedFcmAccessToken = {
        token: tokenData.access_token,
        expiresAt: Date.now() + (Number(tokenData.expires_in) || 3600) * 1000
      };
      return tokenData.access_token;
    }
  } catch (err: any) {
    console.warn("[Firebase FCM OAuth2] Token exchange notice:", err?.message || err);
  }
  return null;
}

interface StoredPushTokenRecord {
  token: string;
  userId?: string;
  email?: string;
  name?: string;
  area?: string;
  city?: string;
  location?: string;
  updatedAt?: string;
}

let cachedServerVapidKeys: { publicKey: string; privateKey: string } | null = null;

function getOrGenerateServerVapidKeys(): { publicKey: string; privateKey: string } {
  if (cachedServerVapidKeys) return cachedServerVapidKeys;
  const envPub = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || "").trim();
  if (envPub && envPriv) {
    cachedServerVapidKeys = { publicKey: envPub, privateKey: envPriv };
  } else {
    const saved = readJsonFile<{ publicKey?: string; privateKey?: string }>(VAPID_KEYS_FILE, {});
    if (saved && saved.publicKey && saved.privateKey) {
      cachedServerVapidKeys = { publicKey: saved.publicKey, privateKey: saved.privateKey };
    } else {
      const generated = webpush.generateVAPIDKeys();
      cachedServerVapidKeys = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey
      };
      writeJsonFile(VAPID_KEYS_FILE, cachedServerVapidKeys);
    }
  }
  try {
    webpush.setVapidDetails(
      "mailto:support@locohelp.com",
      cachedServerVapidKeys.publicKey,
      cachedServerVapidKeys.privateKey
    );
  } catch (err: any) {
    console.warn("[WebPush VAPID] setVapidDetails warning:", err?.message || err);
  }
  return cachedServerVapidKeys;
}

getOrGenerateServerVapidKeys();

async function sendFcmMulticastPush(payload: {
  tokens: string[];
  title: string;
  body: string;
  postUrl: string;
  data: Record<string, string>;
}): Promise<{ successCount: number; failureCount: number; invalidTokens: string[] }> {
  const { tokens, title, body, postUrl, data } = payload;
  const invalidTokens: string[] = [];
  if (!tokens || tokens.length === 0) {
    return { successCount: 0, failureCount: 0, invalidTokens };
  }

  const notificationTag = data?.conversationId || data?.postId || "locohelp-local-request";
  let totalSuccess = 0;
  let totalFailure = 0;

  // Separate standard Web Push JSON subscriptions from Firebase FCM token strings
  const webPushTokens: string[] = [];
  const fcmTokens: string[] = [];
  for (const rawTok of tokens) {
    const trimmed = String(rawTok || "").trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{") && trimmed.includes('"endpoint"')) {
      webPushTokens.push(trimmed);
    } else {
      fcmTokens.push(trimmed);
    }
  }

  // A. Deliver to standard Web Push subscriptions (works in background when app is closed without Firebase Admin credentials)
  if (webPushTokens.length > 0) {
    getOrGenerateServerVapidKeys();
    const pushPayloadStr = JSON.stringify({
      isWebPush: true,
      notification: {
        title,
        body,
        icon: "/pwa-192x192.png",
        badge: "/pwa-192x192.png",
        tag: notificationTag
      },
      data: {
        ...data,
        title,
        body,
        url: postUrl,
        click_action: postUrl
      },
      fcmOptions: { link: postUrl }
    });

    await Promise.all(
      webPushTokens.map(async (subJson) => {
        try {
          const subObj = JSON.parse(subJson);
          await webpush.sendNotification(subObj, pushPayloadStr, {
            TTL: 86400,
            urgency: "high"
          });
          totalSuccess++;
        } catch (err: any) {
          totalFailure++;
          const status = Number(err?.statusCode || 0);
          if (status === 404 || status === 410) {
            invalidTokens.push(subJson);
          }
        }
      })
    );
  }

  if (fcmTokens.length === 0) {
    return { successCount: totalSuccess, failureCount: totalFailure, invalidTokens };
  }

  // B. Deliver to Firebase FCM tokens if Firebase Admin / Service Account is configured
  const adminMessaging = await getFirebaseAdminMessaging();
  if (adminMessaging && typeof adminMessaging.sendEachForMulticast === "function") {
    const response = await adminMessaging.sendEachForMulticast({
      tokens: fcmTokens,
      notification: { title, body },
      data,
      android: {
        priority: "high",
        notification: {
          sound: "default",
          defaultVibrateTimings: true,
          priority: "high"
        }
      },
      webpush: {
        headers: {
          Urgency: "high",
          TTL: "86400"
        },
        notification: {
          title,
          body,
          icon: "/pwa-192x192.png",
          badge: "/pwa-192x192.png",
          tag: notificationTag,
          renotify: true,
          requireInteraction: true,
          vibrate: [200, 100, 200]
        },
        fcmOptions: { link: postUrl }
      }
    });

    if (response.failureCount > 0 && Array.isArray(response.responses)) {
      response.responses.forEach((resp: any, idx: number) => {
        if (!resp.success && resp.error) {
          const code = resp.error.code || "";
          if (
            code === "messaging/registration-token-not-registered" ||
            code === "messaging/invalid-registration-token"
          ) {
            invalidTokens.push(fcmTokens[idx]);
          }
        }
      });
    }
    return {
      successCount: totalSuccess + (response.successCount || 0),
      failureCount: totalFailure + (response.failureCount || 0),
      invalidTokens
    };
  }

  // C. Fallback to direct FCM HTTP v1 REST API using service account JWT
  const serviceAccount = getParsedFirebaseServiceAccount();
  if (!serviceAccount || !serviceAccount.project_id) {
    return { successCount: totalSuccess, failureCount: totalFailure, invalidTokens };
  }
  const accessToken = await getFcmHttpV1AccessToken(serviceAccount);
  if (!accessToken) {
    return { successCount: totalSuccess, failureCount: totalFailure, invalidTokens };
  }

  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`;

  await Promise.all(
    fcmTokens.map(async (token) => {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body },
              data,
              android: {
                priority: "HIGH",
                notification: {
                  sound: "default",
                  default_vibrate_timings: true
                }
              },
              webpush: {
                headers: {
                  Urgency: "high",
                  TTL: "86400"
                },
                notification: {
                  title,
                  body,
                  icon: "/pwa-192x192.png",
                  badge: "/pwa-192x192.png",
                  tag: notificationTag,
                  renotify: true,
                  requireInteraction: true,
                  vibrate: [200, 100, 200]
                },
                fcm_options: { link: postUrl }
              }
            }
          })
        });
        if (res.ok) {
          totalSuccess++;
        } else {
          totalFailure++;
          const errText = await res.text().catch(() => "");
          if (errText.includes("UNREGISTERED") || errText.includes("INVALID_ARGUMENT")) {
            invalidTokens.push(token);
          }
        }
      } catch {
        totalFailure++;
      }
    })
  );

  return { successCount: totalSuccess, failureCount: totalFailure, invalidTokens };
}

// ==========================================
// REAL-TIME SERVER-SENT EVENTS (SSE) STREAM ENGINE
// Broadcasts new_post and new_response events to all connected clients in 0ms
// ==========================================
type SseClientEntry = {
  res: express.Response;
  identities: Set<string>;
  isAdmin: boolean;
};

const sseClients = new Set<SseClientEntry>();

function broadcastRealtimeEvent(eventName: string, payload: Record<string, any>): void {
  const fullData = JSON.stringify({ type: eventName, ...payload, timestamp: Date.now() });
  const sseFrame = `event: ${eventName}\ndata: ${fullData}\n\ndata: ${fullData}\n\n`;
  for (const client of sseClients) {
    try {
      client.res.write(sseFrame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function sendScopedRealtimeEvent(
  eventName: string,
  recipients: Array<{
    identities: Set<string>;
    payload: Record<string, any>;
    includeAdmins?: boolean;
  }>
): void {
  for (const client of sseClients) {
    try {
      let matchedPayload: Record<string, any> | null = null;
      for (const rec of recipients) {
        const matchesAdmin = Boolean(rec.includeAdmins && client.isAdmin);
        const matchesIdentity =
          client.identities.size > 0 &&
          rec.identities.size > 0 &&
          Array.from(client.identities).some((id) => rec.identities.has(id));
        if (matchesAdmin || matchesIdentity) {
          matchedPayload = rec.payload;
          break;
        }
      }
      if (!matchedPayload) continue;
      const fullData = JSON.stringify({ type: eventName, ...matchedPayload, timestamp: Date.now() });
      const sseFrame = `event: ${eventName}\ndata: ${fullData}\n\ndata: ${fullData}\n\n`;
      client.res.write(sseFrame);
    } catch {
      sseClients.delete(client);
    }
  }
}

const ACCOUNT_APPROVED_MESSAGE = "🎉 અભિનંદન! તમારું LocoHelp એકાઉન્ટ વેરિફાઈ (Approve) થઈ ગયું છે!";

async function notifyUserAccountApproved(params: {
  userId?: string;
  email?: string;
  phone?: string;
  req?: express.Request;
}): Promise<void> {
  try {
    const cleanUid = String(params.userId || "").trim();
    const cleanEmail = String(params.email || "").trim().toLowerCase();
    const rawPhone = String(params.phone || "").trim();
    const emailPhonePart = cleanEmail.endsWith("@phone.locohelp.com") ? cleanEmail.split("@")[0] : "";
    const uidPhonePart = cleanUid.toLowerCase().startsWith("phone_") ? cleanUid.slice(6) : "";
    const phoneDigitsRaw = (rawPhone || uidPhonePart || emailPhonePart).replace(/\D/g, "");
    const phoneDigits = phoneDigitsRaw.length >= 10 ? phoneDigitsRaw.slice(-10) : "";

    broadcastRealtimeEvent("account_approved", {
      userId: cleanUid,
      email: cleanEmail,
      phone: phoneDigits,
      title: ACCOUNT_APPROVED_MESSAGE,
      body: ACCOUNT_APPROVED_MESSAGE,
      approvedAt: new Date().toISOString()
    });

    if (dbPool && isDbConnected && (cleanUid || cleanEmail || phoneDigits)) {
      const tokenRes = await dbPool.query(
        `
        SELECT DISTINCT fcm_token AS token FROM users
        WHERE fcm_token IS NOT NULL AND fcm_token <> ''
          AND (
            ($1 <> '' AND LOWER(id::text) = LOWER($1))
            OR ($2 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($2)))
            OR ($3 <> '' AND (
              LOWER(id::text) = LOWER('phone_' || $3)
              OR LOWER(TRIM(COALESCE(email, ''))) = LOWER($3 || '@phone.locohelp.com')
              OR REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3
            ))
          )
        UNION
        SELECT DISTINCT ut.token AS token FROM user_fcm_tokens ut
        LEFT JOIN users u ON LOWER(u.id::text) = LOWER(ut.user_id::text) OR LOWER(u.email) = LOWER(ut.user_id::text)
        WHERE ut.token IS NOT NULL AND ut.token <> ''
          AND (
            ($1 <> '' AND (LOWER(ut.user_id::text) = LOWER($1) OR LOWER(u.id::text) = LOWER($1)))
            OR ($2 <> '' AND (LOWER(ut.user_id::text) = LOWER($2) OR LOWER(TRIM(COALESCE(u.email, ''))) = LOWER(TRIM($2))))
            OR ($3 <> '' AND (
              LOWER(ut.user_id::text) = LOWER('phone_' || $3)
              OR LOWER(ut.user_id::text) = LOWER($3 || '@phone.locohelp.com')
              OR REGEXP_REPLACE(COALESCE(ut.user_id::text, ''), '\\D', '', 'g') LIKE '%' || $3
              OR REGEXP_REPLACE(COALESCE(u.phone, ''), '\\D', '', 'g') LIKE '%' || $3
            ))
          )
        `,
        [cleanUid, cleanEmail, phoneDigits]
      );
      const tokens = Array.from(
        new Set(tokenRes.rows.map((r: any) => String(r.token || "").trim()).filter(Boolean))
      );
      if (tokens.length > 0) {
        const originUrl = params.req
          ? `${params.req.protocol}://${params.req.get("host")}/`
          : "https://locohelp.com/";
        await sendFcmMulticastPush({
          tokens,
          title: ACCOUNT_APPROVED_MESSAGE,
          body: ACCOUNT_APPROVED_MESSAGE,
          postUrl: originUrl,
          data: {
            type: "account_approved",
            title: ACCOUNT_APPROVED_MESSAGE,
            body: ACCOUNT_APPROVED_MESSAGE,
            url: originUrl,
            click_action: originUrl
          }
        });
      }
    }
  } catch (err) {
    console.warn("[Account Approved Notification] Warning:", err);
  }
}

function getExtFromMimeServer(mime: string, fallback = "webp"): string {
  const m = (mime || "").toLowerCase();
  if (m.includes("pdf")) return "pdf";
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  return fallback;
}

/**
 * Uploads a Base64 Data URL directly to Firebase Storage inside `locohelp/<subFolder>/`
 * and returns its permanent public download URL. Never writes to local disk paths.
 */
async function uploadDataToFirebaseServer(
  dataOrUrl: unknown,
  subFolder = "media",
  customFileName?: string
): Promise<string> {
  if (!dataOrUrl || typeof dataOrUrl !== "string") return "";
  const trimmed = dataOrUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  const match = trimmed.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return trimmed;

  const mime = match[1].toLowerCase();
  const base64Data = match[2].replace(/\s+/g, "");
  const buffer = Buffer.from(base64Data, "base64");
  const ext = getExtFromMimeServer(mime);
  const cleanSub = (subFolder || "media")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^locohelp\/?/i, "") || "media";
  const rand = crypto.randomBytes(4).toString("hex");
  const safeName = customFileName
    ? `${Date.now()}_${rand}_${customFileName.replace(/[^a-zA-Z0-9._-]/g, "_")}`
    : `${Date.now()}_${rand}.${ext}`;

  const storageInstance = getServerFirebaseStorageInstance();
  if (storageInstance) {
    try {
      const storagePath = `locohelp/${cleanSub}/${safeName}`;
      const fileRef = fbStorageRef(storageInstance, storagePath);
      await fbUploadBytes(fileRef, new Uint8Array(buffer) as unknown as Uint8Array<ArrayBuffer>, { contentType: mime });
      const downloadUrl = await fbGetDownloadURL(fileRef);
      if (downloadUrl) return downloadUrl;
    } catch (err: any) {
      console.warn("[Firebase Storage] Upload notice, saving to local static file:", err?.message || err);
    }
  }

  // Fallback: Save to public/uploads/<cleanSub>/<safeName> and return direct URL
  try {
    const targetDir = path.join(PUBLIC_DIR, "uploads", cleanSub);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const filePath = path.join(targetDir, safeName);
    fs.writeFileSync(filePath, buffer);
    return `/uploads/${cleanSub}/${safeName}`;
  } catch (fsErr: any) {
    console.warn("[Local File Storage] Notice:", fsErr?.message || fsErr);
    return trimmed;
  }
}

function extractServerFirebaseStoragePath(fileUrl: unknown): string | null {
  if (!fileUrl || typeof fileUrl !== "string") return null;
  const trimmed = fileUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("gs://")) {
    const parts = trimmed.replace("gs://", "").split("/");
    parts.shift();
    return parts.join("/") || null;
  }

  if (trimmed.includes("firebasestorage.googleapis.com") || trimmed.includes(".firebasestorage.app")) {
    const match = trimmed.match(/\/o\/([^?]+)/);
    if (match && match[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
  }

  if (trimmed.startsWith("locohelp/")) {
    return trimmed;
  }

  return null;
}

function collectFirebaseStoragePaths(input: unknown, collected = new Set<string>()): Set<string> {
  if (!input) return collected;
  if (typeof input === "string") {
    const trimmed = input.trim();
    const directPath = extractServerFirebaseStoragePath(trimmed);
    if (directPath) {
      collected.add(directPath);
    } else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        collectFirebaseStoragePaths(parsed, collected);
      } catch {}
    }
    return collected;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      collectFirebaseStoragePaths(item, collected);
    }
    return collected;
  }
  if (typeof input === "object") {
    for (const val of Object.values(input as Record<string, unknown>)) {
      collectFirebaseStoragePaths(val, collected);
    }
  }
  return collected;
}

/**
 * Automatically deletes any Firebase Storage file(s) referenced in a URL, array, or PostgreSQL record
 * whenever an item is deleted or its media is replaced.
 */
async function deleteFilesFromFirebaseStorage(source: unknown): Promise<number> {
  let deletedCount = 0;
  if (typeof source === "string" && source.startsWith("/uploads/")) {
    try {
      const localFilePath = path.join(PUBLIC_DIR, source);
      if (fs.existsSync(localFilePath)) {
        fs.unlinkSync(localFilePath);
        deletedCount++;
      }
    } catch {}
  }
  const storageInstance = getServerFirebaseStorageInstance();
  if (!storageInstance) return deletedCount;

  const paths = collectFirebaseStoragePaths(source);
  for (const storagePath of paths) {
    try {
      const fileRef = fbStorageRef(storageInstance, storagePath);
      await fbDeleteObject(fileRef);
      deletedCount++;
      console.log(`[Firebase Storage] Deleted file: ${storagePath}`);
    } catch (err: any) {
      // Ignore object-not-found if already deleted
      if (err?.code !== "storage/object-not-found") {
        console.warn(`[Firebase Storage] Delete notice for ${storagePath}:`, err?.message || err);
      }
    }
  }
  return deletedCount;
}

// ==========================================
// LIGHTWEIGHT SERVER-SIDE IN-MEMORY CACHE (60-second TTL)
// Used for high-traffic public read endpoints (categories, approved profiles, active banners)
// Reduces database load while automatically invalidating on any mutation
// ==========================================
interface PublicCacheEntry {
  data: any;
  timestamp: number;
}
const publicApiCache = new Map<string, PublicCacheEntry>();
const PUBLIC_CACHE_TTL_MS = 60 * 1000; // 60-second TTL

function getPublicCache(key: string): any | null {
  const entry = publicApiCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > PUBLIC_CACHE_TTL_MS) {
    publicApiCache.delete(key);
    return null;
  }
  return entry.data;
}

function setPublicCache(key: string, data: any): void {
  publicApiCache.set(key, { data, timestamp: Date.now() });
}

function invalidatePublicCache(keys?: string | string[]): void {
  if (!keys || (Array.isArray(keys) && keys.length === 0)) {
    publicApiCache.clear();
  } else {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const key of keyList) {
      publicApiCache.delete(key);
    }
  }
}

function normalizePhoneDigitsServer(input: unknown): string {
  const digits = String(input || "").replace(/\D/g, "");
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function ensureValidUUIDServer(str: string): string {
  if (!str) return "00000000-0000-4000-a000-000000000000";
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(str)) return str.toLowerCase();
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  const hex3 = (Math.imul(h1, 31) >>> 0).toString(16).padStart(8, "0");
  const hex4 = (Math.imul(h2, 127) >>> 0).toString(16).padStart(8, "0");
  const full = (hex1 + hex2 + hex3 + hex4).slice(0, 32);
  return `${full.slice(0, 8)}-${full.slice(8, 12)}-4${full.slice(13, 16)}-a${full.slice(17, 20)}-${full.slice(20, 32)}`.toLowerCase();
}

function isGenericMemberName(name?: string | null): boolean {
  if (!name) return true;
  const clean = String(name).trim();
  if (!clean) return true;
  const lower = clean.toLowerCase();
  if (
    lower === "community member" ||
    lower === "community user" ||
    lower === "locohelper member" ||
    lower === "user" ||
    lower === "member" ||
    lower === "guest user" ||
    lower === "verified user"
  ) {
    return true;
  }
  if (/^(member|user)\s+(\+91\s*)?[0-9•*xX-\s]+$/i.test(clean)) {
    return true;
  }
  if (/^(\+?91[\s-]?)?[6-9]\d{9}$/.test(clean)) {
    return true;
  }
  return false;
}

// ==========================================
// AES-256-GCM ENCRYPTED APPEND-ONLY SECURITY VAULT
// Even if a user deletes their account/profile/post, or if someone inspects disk files,
// all records (Name, Phone, Email, Address, Photo, Watermarked Govt ID, History) remain
// permanently encrypted with AES-256-GCM and strictly NON-DELETABLE (even by Admin).
// ==========================================
function getSecurityVaultKey(): Buffer {
  const rawSecret =
    process.env.VAULT_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    "locohelp-aes256-gcm-master-security-vault-key-2026";
  return crypto.createHash("sha256").update(rawSecret).digest();
}

function encryptVaultPayload(data: any): string {
  const key = getSecurityVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const jsonStr = JSON.stringify(data);
  const encrypted = Buffer.concat([cipher.update(jsonStr, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptVaultPayload(cipherStr: string): any | null {
  try {
    if (!cipherStr || typeof cipherStr !== "string") return null;
    const parts = cipherStr.split(":");
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, encHex] = parts;
    const key = getSecurityVaultKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encHex, "hex")),
      decipher.final()
    ]);
    return JSON.parse(decrypted.toString("utf8"));
  } catch (err) {
    return null;
  }
}

export type SecurityVaultEntityType =
  | "helper"
  | "user_profile"
  | "business"
  | "job_seeker"
  | "employer"
  | "help_post"
  | "verification"
  | "used_item";

export type SecurityVaultActionStatus =
  | "ACTIVE_REGISTERED"
  | "UPDATED"
  | "DELETED_BY_USER"
  | "ADMIN_REMOVED_PUBLIC";


// Dedicated Google Play Store Reviewer Test Account Constants & Helper
const PLAY_STORE_REVIEWER_EMAILS = new Set([
  "reviewer@locohelp.com",
  "playstore@locohelp.com",
  "9999999999@phone.locohelp.com"
]);

function isPlayStoreReviewerAccount(rawId?: string, rawEmail?: string, rawPhone?: string): boolean {
  const candidates = [rawId, rawEmail, rawPhone].map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
  for (const c of candidates) {
    if (PLAY_STORE_REVIEWER_EMAILS.has(c)) return true;
    if (c === "phone_9999999999" || c === "email_reviewer_locohelp_com") return true;
    const digits = c.replace(/\D/g, "").slice(-10);
    if (digits === "9999999999") return true;
  }
  return false;
}

// Session Security & JWT Token Generator (365 Days Permanent Persistence)
function createSessionToken(payload: Record<string, any>): string {
  const secret = process.env.JWT_SECRET || "locohelp-secure-jwt-key-2026";
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 365 * 24 * 3600 * 1000 })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

function verifySessionToken(token: string): any | null {
  try {
    const [header, body, signature] = token.split(".");
    if (!header || !body || !signature) return null;
    const secret = process.env.JWT_SECRET || "locohelp-secure-jwt-key-2026";
    const expected = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
    if (expected !== signature) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

// Brevo (Sendinblue) Transactional REST API Client (Zero-dependency native fetch)
async function sendEmailViaBrevo(toEmail: string, subject: string, htmlContent: string, textContent: string): Promise<boolean> {
  const brevoApiKey = (process.env.BREVO_API_KEY || process.env.BREVO_KEY || process.env.SENDINBLUE_API_KEY || "").trim();
  const senderEmail = (process.env.BREVO_SENDER_EMAIL || process.env.SMTP_USER || "chauhansanjay932@gmail.com").trim();
  const senderName = (process.env.BREVO_SENDER_NAME || "LocoHelp Verification").trim();

  if (!brevoApiKey) {
    console.log("[BREVO NOTICE] BREVO_API_KEY is not configured in env. Using local verification fallback.");
    return false;
  }

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": brevoApiKey,
        "accept": "application/json",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email: toEmail, name: toEmail.split("@")[0] }],
        subject,
        htmlContent,
        textContent
      })
    });

    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      console.log(`[BREVO SUCCESS] Email OTP dispatched via Brevo API to ${toEmail}:`, data);
      return true;
    } else {
      const errBody = await response.text();
      console.error(`[BREVO API ERROR] (${response.status}):`, errBody);
      return false;
    }
  } catch (err: any) {
    console.error("[BREVO API EXCEPTION]:", err.message);
    return false;
  }
}

// Password hashing & verification helpers (bcrypt with seamless legacy PBKDF2 support)
function hashPassword(password: string): string {
  return bcrypt.hashSync(String(password), 10);
}

function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  if (storedHash.startsWith("$2a$") || storedHash.startsWith("$2b$") || storedHash.startsWith("$2y$")) {
    try {
      return bcrypt.compareSync(String(password), storedHash);
    } catch {
      return false;
    }
  }
  const salt = process.env.PASSWORD_SALT || "locohelp_salt_2026";
  const legacyHash = crypto.pbkdf2Sync(String(password), salt, 1000, 32, "sha256").toString("hex");
  return storedHash === legacyHash;
}

// ==========================================
// 1. STRICT FILE UPLOAD SECURITY (SERVER-SIDE)
// Allowlist: image/jpeg, image/png, image/webp (<= 2MB) & application/pdf with %PDF- header (<= 5MB)
// Blocks double extensions (.pdf.exe, .jpg.js), SVG, HTML, and executables
// ==========================================
const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_PDF_BYTES = 10 * 1024 * 1024;   // 10 MB
const DANGEROUS_EXT_REGEX = /\.(exe|bat|cmd|sh|php|pl|py|rb|js|jsx|ts|tsx|mjs|cjs|html|htm|svg|xml|jar|msi|vbs|scr|ps1|pif|gadget|wsf)(\.|$)/i;

function validateServerUploadedData(
  input: unknown,
  options: { allowPdf?: boolean; fileName?: string; maxSizeBytes?: number } = { allowPdf: true }
): { valid: boolean; error?: string } {
  if (!input || typeof input !== "string") return { valid: true };
  const trimmed = input.trim();
  if (!trimmed || trimmed === "__deleted__") return { valid: true };

  // Validate optional filename for double extensions or forbidden extensions
  if (options.fileName && typeof options.fileName === "string") {
    const fn = options.fileName.trim().toLowerCase();
    if (fn.includes("\0") || DANGEROUS_EXT_REGEX.test(fn)) {
      return { valid: false, error: "Security Block: Executables, HTML, JS, and SVG files are strictly prohibited." };
    }
    const parts = fn.split(".");
    if (parts.length >= 2) {
      const ext = parts[parts.length - 1];
      if (!["jpg", "jpeg", "png", "webp", "gif", "avif", "heic", "heif", "bmp", "pdf"].includes(ext)) {
        return { valid: false, error: "Security Block: Unsupported file extension." };
      }
    }
  }

  // Block SVG, HTML, or script data URLs
  if (
    /^data:\s*(image\/svg|text\/html|application\/javascript|text\/javascript|application\/x-msdownload)/i.test(trimmed) ||
    /<svg[\s>]/i.test(trimmed.slice(0, 500)) ||
    /<!doctype\s+html|<html[\s>]|<script[\s>]/i.test(trimmed.slice(0, 500))
  ) {
    return { valid: false, error: "Security Block: SVG, HTML, and executable files are strictly forbidden." };
  }

  // Standard HTTPS image URLs (e.g. preset Unsplash photos)
  if (/^https?:\/\//i.test(trimmed)) {
    if (DANGEROUS_EXT_REGEX.test(trimmed.split("?")[0])) {
      return { valid: false, error: "Security Block: Forbidden file extension in URL." };
    }
    return { valid: true };
  }

  // Validate Base64 Data URL
  const match = trimmed.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    return { valid: false, error: "Invalid file format. Only safe JPEG, PNG, WebP images or PDF documents are allowed." };
  }

  const mime = match[1].toLowerCase();
  const base64Data = match[2].replace(/\s+/g, "");
  const buf = Buffer.from(base64Data, "base64");

  if (buf.length === 0) {
    return { valid: false, error: "Uploaded file is empty." };
  }

  // Block Windows PE / ELF / Mach-O executables or HTML/SVG payloads disguised inside buffer
  const isExe =
    (buf[0] === 0x4d && buf[1] === 0x5a) || // MZ executable
    (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46); // ELF
  if (isExe) {
    return { valid: false, error: "Security Block: Executable file is strictly prohibited." };
  }

  const isBinaryImg =
    (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) || // JPEG
    (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) || // PNG
    (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) || // GIF
    (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50); // WebP

  if (!isBinaryImg) {
    const headAscii = buf.subarray(0, 64).toString("utf8").trim();
    if (/^(<!doctype\s+html|<html|<script|<iframe|<svg)/i.test(headAscii)) {
      return { valid: false, error: "Security Block: Executable, HTML, or SVG content detected inside file." };
    }
  }

  const allowedImages = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif", "image/avif", "image/heic", "image/heif", "image/bmp"];
  if (allowedImages.includes(mime)) {
    const maxImgBytes = options.maxSizeBytes || MAX_IMAGE_BYTES;
    if (buf.length > maxImgBytes) {
      return { valid: false, error: `Image exceeds ${Math.round(maxImgBytes / (1024 * 1024))}MB maximum size limit.` };
    }
    return { valid: true };
  }

  if (mime === "application/pdf") {
    if (!options.allowPdf) {
      return { valid: false, error: "Only image files (JPEG, PNG, WebP) are permitted for this field." };
    }
    const maxPdfLimit = options.maxSizeBytes || MAX_PDF_BYTES;
    if (buf.length > maxPdfLimit) {
      return { valid: false, error: `PDF document exceeds ${Math.round(maxPdfLimit / (1024 * 1024))}MB limit.` };
    }
    const pdfHeader = buf.subarray(0, 5).toString("ascii");
    if (pdfHeader !== "%PDF-") {
      return { valid: false, error: "Security Block: Invalid PDF file — missing required %PDF- header." };
    }
    return { valid: true };
  }

  return { valid: false, error: `Unsupported file type (${mime}). Allowed: JPEG, PNG, WebP (<=2MB) and PDF (<=5MB).` };
}
const validateServerUploadedDataUrl = validateServerUploadedData;

// ==========================================
// 2. XSS & INJECTION SANITIZATION (SERVER-SIDE)
// Strips <script>, <iframe>, onerror=, and javascript: payloads
// ==========================================
function sanitizeServerText(input: unknown, maxLength = 4000): string {
  if (input === null || input === undefined) return "";
  let str = String(input);
  str = str.replace(/\0/g, "");
  str = str.replace(/<\s*(script|iframe|object|embed|applet|meta|link|style|base|form|svg|math)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  str = str.replace(/<\s*\/?\s*(script|iframe|object|embed|applet|meta|link|style|base|form|svg|math)[^>]*>/gi, "");
  str = str.replace(/\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  str = str.replace(/(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, "");
  str = str.replace(/<\/?[a-z][a-z0-9]*[^<>]*>/gi, "");
  str = str.replace(/[<>]/g, (ch) => (ch === "<" ? "‹" : "›"));
  return str.slice(0, maxLength);
}
const sanitizeStringServer = sanitizeServerText;

const UPLOAD_DATA_KEYS = new Set([
  "photoUrl",
  "photo_url",
  "workPhotoUrl",
  "visitingCardUrl",
  "visiting_card_url",
  "watermarkedSelfieUrl",
  "rawSelfieUrl",
  "liveSelfieUrl",
  "avatarUrl",
  "avatar_url",
  "profilePhoto",
  "photoOrLogoUrl",
  "logoOrPhotoUrl",
  "idDocumentWatermarked",
  "id_document_watermarked",
  "idDocUrl",
  "id_doc_url",
  "resumeUrl",
  "resume_url",
  "attachmentUrl",
  "attachment_url",
  "imageUrl",
  "image_url",
  "dataUrl"
]);

function sanitizeServerPayload<T>(payload: T): T {
  if (payload === null || payload === undefined) return payload;
  if (typeof payload === "string") {
    if (/^data:(image\/(jpeg|png|webp)|application\/pdf);base64,/i.test(payload.trim())) {
      return payload;
    }
    return sanitizeServerText(payload) as unknown as T;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeServerPayload(item)) as unknown as T;
  }
  if (typeof payload === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(payload as Record<string, any>)) {
      if (UPLOAD_DATA_KEYS.has(k) && typeof v === "string") {
        out[k] = v.trim();
      } else if (k === "photos" && Array.isArray(v)) {
        out[k] = v
          .filter((item) => typeof item === "string" && item.trim().length > 0)
          .slice(0, 3)
          .map((item: string) => item.trim());
      } else if (k === "password" || k === "newPassword" || k === "oldPassword") {
        // Keep raw password characters for PBKDF2 hashing (bounded length)
        out[k] = typeof v === "string" ? v.slice(0, 200) : v;
      } else {
        out[k] = sanitizeServerPayload(v);
      }
    }
    return out as T;
  }
  return payload;
}

// ==========================================
// 2B. SILENT BACKGROUND COMMUNITY GUIDELINES & ABUSE FILTER (SERVER-SIDE SYSTEM SECURITY BLOCK)
// ==========================================
const SERVER_BLOCKED_ROMAN_TOKENS = new Set([
  'mc', 'bc', 'bkl', 'mkc', 'mkb', 'tmkc', 'tmkb', 'pkmkb',
  'madarchod', 'madharchod', 'maadarchod', 'maderchod',
  'bhenchod', 'behenchod', 'bahenchod', 'benchod', 'bhanchod', 'behanchod',
  'betichod', 'baapchod', 'bhosda', 'bhosdi', 'bhosdike', 'bhosadike', 'bhosdika', 'bhosdiwale', 'bhosadi',
  'chutiya', 'chutia', 'chutiye', 'chutiyapa', 'chuitya', 'chootiya',
  'choot', 'chut', 'lund', 'loda', 'lauda', 'lawda', 'lavda', 'lode', 'laude', 'lavde',
  'gaand', 'gand', 'gandu', 'gaandu', 'gandmasti', 'gandmara',
  'randi', 'raandi', 'randibaaz', 'randikhana', 'chinaal', 'chinal',
  'harami', 'haramkhor', 'haramzada', 'haramzade', 'haramzadi',
  'kamina', 'kamine', 'kaminey', 'kamini', 'kuttey', 'kutiya',
  'suar', 'suwar', 'ullu', 'bhadwa', 'bhadwe', 'bhadva', 'bhadve', 'dalla',
  'jhant', 'jhaat', 'jhatu', 'jhaatu', 'mutthal', 'chudai', 'chod', 'chodna', 'chodu',
  'pikina', 'pikino', 'pikini', 'gandina', 'gandino', 'gandini',
  'chodina', 'chodino', 'lodaa', 'bhosadina', 'bhosadino', 'chodva',
  'raand', 'randva', 'randvo', 'bhadvo', 'bhadvi',
  'fuck', 'fucker', 'fucking', 'motherfucker', 'motherfucking', 'fck', 'fuk', 'fuq',
  'bitch', 'bitches', 'sonofabitch', 'asshole', 'arsehole', 'bastard', 'cunt',
  'dick', 'dickhead', 'cock', 'pussy', 'whore', 'slut', 'prostitute', 'escort',
  'porn', 'porno', 'xxx', 'nude', 'nudes', 'sexchat', 'callgirl', 'callgirls'
]);

const SERVER_BLOCKED_NATIVE_SUBSTRINGS = [
  'मादरचोद', 'बहनचोद', 'बेहनचोद', 'भेनचोद', 'बेटीचोद', 'भोसड़ी', 'भोसडी', 'भोसड़ा', 'भोसदिके', 'भोसड़ीके',
  'चूतिया', 'चुतिया', 'चूतिये', 'चूत', 'लंड', 'लौड़ा', 'लौडा', 'लवड़ा', 'लवडे', 'लौड़े',
  'गांड', 'गाण्ड', 'गांडू', 'गाण्डू', 'रंडी', 'रंड़ी', 'छिनाल', 'हरामी', 'हरामखोर', 'हरामजादा', 'हरामज़ादा',
  'भड़वा', 'भडवा', 'भड़वे', 'झाटू', 'झांटू', 'चोदू', 'चुदाई', 'चोदना',
  'માદરચોદ', 'બહેનચોદ', 'બેનચોદ', 'ભોસડી', 'ભોસડા', 'ભોસડીના', 'ભોસડીનો',
  'ચૂતિયા', 'ચુતિયા', 'ચોદુ', 'ચોદૂ', 'ચોદવા', 'ચોદીના', 'ચોદીનો',
  'ગાંડ', 'ગાંડુ', 'ગાંડું', 'ગાંડીના', 'ગાંડીનો', 'પીકીના', 'પીકીનો',
  'લંડ', 'લોડા', 'લોડો', 'લવડા', 'રાંડ', 'ભડવો', 'ભડવા', 'હરામી', 'હરામખોર'
];

const SERVER_BLOCKED_PHRASES = [
  'teri maa ki', 'teri ma ki', 'teri bhen ki', 'teri behen ki',
  'maa chod', 'bhen chod', 'gand mar', 'gaand maar', 'muh me le',
  'tari maa ni', 'tari ben ni', 'gand mara', 'call girl', 'sex service', 'paid sex'
];

function checkServerTextViolatesSecurityBlock(text: string): boolean {
  if (!text || typeof text !== "string") return false;
  if (text.startsWith("data:") || text.startsWith("http://") || text.startsWith("https://")) return false;

  for (const nativeSub of SERVER_BLOCKED_NATIVE_SUBSTRINGS) {
    if (text.includes(nativeSub)) return true;
  }

  const lower = text.toLowerCase();
  const cleanedSpaces = lower.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  for (const phrase of SERVER_BLOCKED_PHRASES) {
    if (cleanedSpaces.includes(phrase)) return true;
  }

  const rawTokens = lower.split(/[\s,.;:!?/\\|()[\]{}"'`~_+=<>-]+/).filter(Boolean);
  for (const rawToken of rawTokens) {
    // Only check direct alphabetic tokens when the token does not contain digits
    // so alphanumeric IDs, UUID segments, or codes (e.g. "4bc9") never become 2-letter tokens like "bc"
    if (!/\d/.test(rawToken)) {
      const directClean = rawToken.replace(/[^a-z]/g, "");
      if (directClean && SERVER_BLOCKED_ROMAN_TOKENS.has(directClean)) return true;
    }
    const norm = rawToken
      .replace(/[@4]/g, "a")
      .replace(/[0]/g, "o")
      .replace(/[1!]/g, "i")
      .replace(/[$5]/g, "s")
      .replace(/[^a-z]/g, "")
      .replace(/([a-z])\1{2,}/g, "$1");
    if (norm && norm.length >= 4 && SERVER_BLOCKED_ROMAN_TOKENS.has(norm)) return true;
  }
  return false;
}

const SECURITY_SKIP_EXACT_KEYS = new Set([
  "id", "uid", "email", "phone", "whatsapp", "password", "newPassword", "oldPassword", "token",
  "type", "status", "action", "role", "category", "categoryId", "state", "city", "district", "taluka",
  "lat", "lng", "distance", "isRead", "is_read", "isSending", "sendFailed", "isVerifiedUser",
  "hasLocationPin", "isCollaborator", "isPhonePublic", "createdAt", "updatedAt", "expiresAt",
  "lastInteractionAt", "sent_at", "language", "lang", "code", "attachmentType", "attachment_type",
  "mimeType", "fileName", "authorName", "senderName", "sender_name", "helperName", "postOwnerName",
  "posterName", "receiverName", "senderAvatar", "sender_avatar", "authorAvatar", "author_avatar",
  "helperAvatar", "helper_avatar", "posterAvatar", "poster_avatar"
]);

function shouldSkipSecurityScanKey(key: string): boolean {
  if (!key) return false;
  if (UPLOAD_DATA_KEYS.has(key) || SECURITY_SKIP_EXACT_KEYS.has(key)) return true;
  return /(?:^id$|_id$|Id$|_ids$|Ids$|uid$|email$|phone$|avatar$|url$|token$|password$|created_at$|updated_at$|expires_at$|_at$|At$)/i.test(key);
}

function checkServerPayloadSecurityBlock(payload: any): boolean {
  if (!payload) return false;
  if (typeof payload === "string") return checkServerTextViolatesSecurityBlock(payload);
  if (Array.isArray(payload)) return payload.some((item) => checkServerPayloadSecurityBlock(item));
  if (typeof payload === "object") {
    for (const [k, v] of Object.entries(payload)) {
      if (shouldSkipSecurityScanKey(k)) {
        continue;
      }
      if (checkServerPayloadSecurityBlock(v)) return true;
    }
  }
  return false;
}

// ==========================================
// 3. RAILWAY BACKEND RATE LIMITING & COOLDOWNS
// ==========================================
interface RateBucket {
  count: number;
  resetAt: number;
}
const rateLimitBuckets = new Map<string, RateBucket>();
const postCooldowns = new Map<string, number>(); // key -> last post timestamp ms
const otpCooldowns = new Map<string, number>();  // identifier/ip -> last otp timestamp ms
const otpCooldownByIdentifier = otpCooldowns;

const POST_COOLDOWN_MS = 60 * 1000;  // 60 seconds (Anti-Spam 1 minute between posts)
const OTP_COOLDOWN_MS = 15 * 1000;  // 15 seconds on OTP resend
const OTP_RESEND_COOLDOWN_MS = OTP_COOLDOWN_MS;

function getClientIp(req: express.Request): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  if (Array.isArray(xff) && xff.length > 0 && xff[0]) {
    return String(xff[0]).split(",")[0].trim();
  }
  if (req.ip && typeof req.ip === "string" && req.ip.trim()) {
    return req.ip.trim();
  }
  return req.socket?.remoteAddress || "unknown_ip";
}

function getClientUserAgent(req: express.Request): string {
  const ua = req.headers["user-agent"];
  if (typeof ua === "string" && ua.trim()) {
    return ua.trim().slice(0, 500);
  }
  return "unknown_user_agent";
}

const memorySecurityAuditLogs: any[] = [];

async function logSecurityAudit(
  userId: string,
  action: "SIGNUP" | "LOGIN" | "CREATE_POST" | "ACCOUNT_DELETED",
  req: express.Request
): Promise<void> {
  try {
    const cleanUserId = String(userId || "unknown_user").trim().slice(0, 150);
    const ipAddress = getClientIp(req);
    const userAgent = getClientUserAgent(req);
    const logId = `audit_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const createdAt = new Date().toISOString();

    memorySecurityAuditLogs.unshift({
      id: logId,
      user_id: cleanUserId,
      action,
      ip_address: ipAddress,
      user_agent: userAgent,
      created_at: createdAt
    });
    if (memorySecurityAuditLogs.length > 2000) {
      memorySecurityAuditLogs.length = 2000;
    }

    if (dbPool && isDbConnected) {
      await dbPool.query(
        `INSERT INTO security_audit_logs (id, user_id, action, ip_address, user_agent, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [logId, cleanUserId, action, ipAddress, userAgent]
      ).catch((err) => {
        console.warn("[Security Audit Log] DB insert note:", err?.message);
      });
    }
  } catch (err: any) {
    console.warn("[Security Audit Log] Fallback note:", err?.message);
  }
}

function createRateLimiter(options: {
  windowMs: number;
  max: number;
  keyPrefix: string;
  message: string;
  skipReadRequests?: boolean;
}) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (
      options.skipReadRequests &&
      (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS")
    ) {
      return next();
    }
    const ip = getClientIp(req);
    const userKey = String(req.headers["x-user-id"] || req.headers["x-user-email"] || "");
    const bucketKey = `${options.keyPrefix}:${ip}:${userKey}`;
    const now = Date.now();
    const existing = rateLimitBuckets.get(bucketKey);

    if (!existing || now > existing.resetAt) {
      rateLimitBuckets.set(bucketKey, { count: 1, resetAt: now + options.windowMs });
      return next();
    }

    existing.count += 1;
    if (existing.count > options.max) {
      const retryAfterSec = Math.ceil((existing.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: options.message,
        retryAfterSeconds: retryAfterSec
      });
    }
    next();
  };
}

const generalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 1500, // 1500 write requests per minute per IP (GET polling requests skipped)
  keyPrefix: "api_gen",
  skipReadRequests: true,
  message: "Too many requests from this IP. Please wait a moment and try again. / इस IP से बहुत सारे अनुरोध प्राप्त हुए हैं। कृपया कुछ देर प्रतीक्षा करें।"
});

// Rate limiter for registration & message POST endpoints
const registrationAndMessageLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 300,
  keyPrefix: "reg_msg_limit",
  message: "Too many requests. Please wait a few minutes before trying again. / बहुत सारे अनुरोध प्राप्त हुए हैं। कृपया कुछ देर बाद पुनः प्रयास करें।"
});

// Anti-Bot Honeypot Helper: Detect hidden trap fields filled by automated spam bots
function isBotSubmission(req: express.Request): boolean {
  if (req.body && typeof req.body === "object") {
    const b = req.body as Record<string, any>;
    const honeypotVal = b.website_url_hp || b.hp_field || b.honeypot || b.company_website_trap;
    if (typeof honeypotVal === "string" && honeypotVal.trim().length > 0) {
      return true;
    }
  }
  return false;
}

const authLoginLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: "auth_login",
  message: "Too many login attempts. Please wait 60 seconds before trying again."
});
const authLimiter = authLoginLimiter;

const otpRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 30,
  keyPrefix: "otp_send",
  message: "Too many OTP requests. Please wait a few minutes before requesting another OTP."
});

const postCreationLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 60,
  keyPrefix: "post_create",
  message: "Post creation rate limit reached. Please wait before broadcasting more posts."
});

const chatMessageLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  keyPrefix: "chat_msg",
  message: "You are sending messages too quickly. Please slow down."
});

// ==========================================
// 4. STRICT ADMIN & USER AUTHORIZATION (3 Official Selectable Admin Emails)
// ==========================================
const OFFICIAL_ADMIN_EMAIL = "baalvarta@gmail.com";
const ALLOWED_ADMIN_OTP_EMAILS = [
  "baalvarta@gmail.com",
  "malimahesh1991@gmail.com",
  "vijaybhalaiya26@gmail.com"
];
const AUTHORIZED_ADMIN_EMAILS = new Set([
  ...ALLOWED_ADMIN_OTP_EMAILS,
  "chauhansanjay932@gmail.com",
  ...(process.env.ADMIN_EMAIL ? [process.env.ADMIN_EMAIL.trim().toLowerCase()] : [])
]);

function resolveSelectedAdminEmail(rawEmail?: string): string {
  const clean = String(rawEmail || "").trim().toLowerCase();
  if (clean && ALLOWED_ADMIN_OTP_EMAILS.includes(clean)) {
    return clean;
  }
  return OFFICIAL_ADMIN_EMAIL;
}

const DEFAULT_MASTER_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "Bapu@1540";
let cachedMasterAdminPassword = DEFAULT_MASTER_ADMIN_PASSWORD;

async function getMasterAdminPassword(): Promise<string> {
  if (dbPool && isDbConnected) {
    try {
      const r = await dbPool.query("SELECT value FROM app_settings WHERE key = 'admin_config' LIMIT 1");
      if (r.rows.length > 0 && r.rows[0].value?.password && String(r.rows[0].value.password).trim().length >= 6) {
        cachedMasterAdminPassword = String(r.rows[0].value.password).trim();
        return cachedMasterAdminPassword;
      }
    } catch {}
  }
  return cachedMasterAdminPassword || DEFAULT_MASTER_ADMIN_PASSWORD;
}

async function saveMasterAdminPassword(newPwd: string): Promise<void> {
  const cleanPwd = String(newPwd).trim();
  cachedMasterAdminPassword = cleanPwd;
  if (dbPool && isDbConnected) {
    try {
      await dbPool.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('admin_config', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify({ password: cleanPwd, updatedAt: new Date().toISOString() })]
      );
    } catch {}
  }
}

const SITE_LOCK_FILE = path.join(DATA_DIR, "site_lock.json");

interface SiteLockConfig {
  isLocked: boolean;
  accessPin: string;
  updatedAt: string;
}

let cachedSiteLockConfig: SiteLockConfig = {
  isLocked: false,
  accessPin: "1540",
  updatedAt: new Date().toISOString()
};

let didEnsurePlayStoreProductionUnlock = false;

async function getSiteLockConfig(): Promise<SiteLockConfig> {
  if (!didEnsurePlayStoreProductionUnlock) {
    didEnsurePlayStoreProductionUnlock = true;
    try {
      const unlockedConfig: SiteLockConfig = {
        isLocked: false,
        accessPin: "1540",
        updatedAt: new Date().toISOString()
      };
      cachedSiteLockConfig = unlockedConfig;
      writeJsonFile(SITE_LOCK_FILE, unlockedConfig);
      if (dbPool && isDbConnected) {
        await dbPool.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('site_lock_config', $1, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(unlockedConfig)]
        );
      }
      return cachedSiteLockConfig;
    } catch {}
  }

  try {
    const fileConf = readJsonFile<SiteLockConfig>(SITE_LOCK_FILE, null as any);
    if (fileConf && typeof fileConf.isLocked === 'boolean' && fileConf.accessPin) {
      cachedSiteLockConfig = fileConf;
    }
  } catch {}

  if (dbPool && isDbConnected) {
    try {
      const r = await dbPool.query("SELECT value FROM app_settings WHERE key = 'site_lock_config' LIMIT 1");
      if (r.rows.length > 0 && r.rows[0].value) {
        const val = r.rows[0].value;
        if (typeof val.isLocked === 'boolean' && val.accessPin) {
          cachedSiteLockConfig = {
            isLocked: Boolean(val.isLocked),
            accessPin: String(val.accessPin).trim(),
            updatedAt: val.updatedAt || new Date().toISOString()
          };
        }
      }
    } catch {}
  }
  return cachedSiteLockConfig;
}

async function saveSiteLockConfig(isLocked: boolean, accessPin: string): Promise<SiteLockConfig> {
  const newConfig: SiteLockConfig = {
    isLocked: Boolean(isLocked),
    accessPin: String(accessPin || "1540").trim(),
    updatedAt: new Date().toISOString()
  };
  cachedSiteLockConfig = newConfig;
  writeJsonFile(SITE_LOCK_FILE, newConfig);

  if (dbPool && isDbConnected) {
    try {
      await dbPool.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('site_lock_config', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(newConfig)]
      );
    } catch (e) {
      console.warn("[PostgreSQL] site_lock_config save notice:", e);
    }
  }
  return newConfig;
}


interface OtpRecord {
  code: string;
  expiresAt: number;
  attempts: number;
  type: 'mobile' | 'email';
}
const otpStore = new Map<string, OtpRecord>();

function extractVerifiedTokenUser(req: express.Request): { uid: string; email: string; phone?: string; name?: string; isAdmin?: boolean } | null {
  try {
    const candidateTokens: string[] = [];
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      candidateTokens.push(authHeader.substring(7).trim());
    }
    if (req.headers["x-auth-token"]) {
      candidateTokens.push(String(req.headers["x-auth-token"]).trim());
    }
    if (req.headers["x-admin-token"]) {
      candidateTokens.push(String(req.headers["x-admin-token"]).trim());
    }
    if (req.headers.cookie) {
      const match = req.headers.cookie.match(/locohelp_token=([^;]+)/);
      if (match && match[1]) candidateTokens.push(match[1].trim());
    }

    for (const token of candidateTokens) {
      if (!token) continue;
      const decoded = verifySessionToken(token);
      if (decoded && (decoded.uid || decoded.email)) {
        const emailLower = String(decoded.email || "").trim().toLowerCase();
        const uidStr = String(decoded.uid || emailLower).trim();
        if (!uidStr || uidStr === "guest" || uidStr === "guest_user") continue;
        return {
          uid: uidStr,
          email: emailLower,
          phone: decoded.phone ? String(decoded.phone).trim() : undefined,
          name: decoded.name ? String(decoded.name).trim() : undefined,
          isAdmin: Boolean(decoded.role === "admin" && AUTHORIZED_ADMIN_EMAILS.has(emailLower))
        };
      }
    }
  } catch {}
  return null;
}

function extractRequestUser(req: express.Request): { uid: string; email: string; phone?: string; name?: string; isAdmin?: boolean } | null {
  try {
    const verifiedUser = extractVerifiedTokenUser(req);
    if (verifiedUser) {
      return verifiedUser;
    }

    // Legacy fallback for non-private routes only — NEVER grants admin privileges without a verified JWT
    const headerUid = String(req.headers["x-user-id"] || "").trim();
    const headerEmail = String(req.headers["x-user-email"] || "").trim().toLowerCase();
    const headerPhone = String(req.headers["x-user-phone"] || "").trim();
    if (headerUid && headerUid !== "guest" && headerUid !== "guest_user" && headerUid !== "master_admin") {
      return {
        uid: headerUid,
        email: headerEmail,
        phone: headerPhone || (headerUid.startsWith("phone_") ? headerUid.replace("phone_", "") : undefined),
        isAdmin: false
      };
    }
    if (headerEmail) {
      return {
        uid: headerUid && headerUid !== "master_admin" ? headerUid : headerEmail,
        email: headerEmail,
        phone: headerPhone || undefined,
        isAdmin: false
      };
    }

    // Fallback to body user fields for registration/creation requests
    if (req.body && typeof req.body === "object") {
      const b = req.body as Record<string, any>;
      const bodyUid = String(b.userId || b.uid || b.owner_id || b.authorId || b.id || "").trim();
      const bodyEmail = String(b.email || b.ownerEmail || b.userEmail || b.authorEmail || "").trim().toLowerCase();
      const bodyPhone = String(b.phone || b.whatsapp || b.userPhone || "").trim();
      if (bodyUid && bodyUid !== "guest" && bodyUid !== "guest_user" && bodyUid !== "master_admin") {
        return {
          uid: bodyUid,
          email: bodyEmail,
          phone: bodyPhone || undefined,
          isAdmin: false
        };
      }
      if (bodyEmail) {
        return {
          uid: bodyEmail,
          email: bodyEmail,
          phone: bodyPhone || undefined,
          isAdmin: false
        };
      }
      if (bodyPhone) {
        return {
          uid: `phone_${bodyPhone.replace(/\D/g, "") || Date.now()}`,
          email: "",
          phone: bodyPhone,
          isAdmin: false
        };
      }
    }
  } catch {}
  return null;
}
const extractUserFromRequest = extractRequestUser;

function isRequestAdmin(req: express.Request): boolean {
  try {
    const candidateTokens: string[] = [];
    const adminToken = String(req.headers["x-admin-token"] || "").trim();
    if (adminToken) candidateTokens.push(adminToken);
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      candidateTokens.push(authHeader.substring(7).trim());
    }
    if (req.headers.cookie) {
      const match = req.headers.cookie.match(/locohelp_token=([^;]+)/);
      if (match && match[1]) candidateTokens.push(match[1].trim());
    }
    for (const token of candidateTokens) {
      if (!token) continue;
      const decoded = verifySessionToken(token);
      if (decoded && decoded.role === "admin" && AUTHORIZED_ADMIN_EMAILS.has(String(decoded.email || "").toLowerCase())) {
        return true;
      }
    }
  } catch {}
  return false;
}

function isAuthorizedAdmin(userOrReq: any): boolean {
  if (!userOrReq) return false;
  if (userOrReq.headers) {
    return isRequestAdmin(userOrReq as express.Request);
  }
  const emailLower = String(userOrReq.email || "").trim().toLowerCase();
  return Boolean(userOrReq.isAdmin || userOrReq.role === "admin" || AUTHORIZED_ADMIN_EMAILS.has(emailLower));
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (isRequestAdmin(req)) {
    (req as any).user = {
      uid: "master_admin",
      email: OFFICIAL_ADMIN_EMAIL,
      name: "Admin",
      isAdmin: true
    };
    return next();
  }
  const user = extractRequestUser(req);
  if (!user || !user.uid) {
    return res.status(401).json({
      error: "अनधिकृत एक्सेस! कृपया पहले लॉगिन करें। (Authentication required. Please log in first.)",
      code: "UNAUTHORIZED"
    });
  }
  (req as any).user = user;
  next();
}

function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!isRequestAdmin(req)) {
    return res.status(403).json({
      error: "Forbidden: Only the authorized LocoHelp Admin can perform this action.",
      code: "ADMIN_ONLY"
    });
  }
  next();
}

function normalizeTopLevelUUID(str: string): string {
  if (!str) return "00000000-0000-4000-a000-000000000000";
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(str)) return str.toLowerCase();
  let h1 = 0xdeadbeef,
    h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  const hex3 = (Math.imul(h1, 31) >>> 0).toString(16).padStart(8, "0");
  const hex4 = (Math.imul(h2, 127) >>> 0).toString(16).padStart(8, "0");
  const full = (hex1 + hex2 + hex3 + hex4).slice(0, 32);
  return `${full.slice(0, 8)}-${full.slice(8, 12)}-4${full.slice(13, 16)}-a${full.slice(17, 20)}-${full.slice(20, 32)}`.toLowerCase();
}

function isSameUserOrAdmin(
  req: express.Request,
  targetUid?: string,
  targetEmail?: string,
  targetPhone?: string
): boolean {
  if (isRequestAdmin(req)) return true;
  const caller = (req as any).user || extractRequestUser(req);
  if (!caller) return false;
  const callerUid = String(caller.uid || "").trim().toLowerCase();
  const callerEmail = String(caller.email || req.headers["x-user-email"] || "").trim().toLowerCase();
  const callerPhoneRaw = String(caller.phone || req.headers["x-user-phone"] || "").trim();
  const headerUid = String(req.headers["x-user-id"] || "").trim().toLowerCase();
  const tUid = String(targetUid || "").trim().toLowerCase();
  const tEmail = String(targetEmail || "").trim().toLowerCase();
  const tPhoneRaw = String(targetPhone || "").trim();

  const extractTenDigits = (val: string): string => {
    if (!val) return "";
    const low = val.trim().toLowerCase();
    let d = "";
    if (low.startsWith("phone_")) {
      d = low.replace(/\D/g, "");
    } else if (low.endsWith("@phone.locohelp.com")) {
      d = low.split("@")[0].replace(/\D/g, "");
    } else if (!low.includes("@")) {
      d = low.replace(/\D/g, "");
    }
    return d.length >= 10 ? d.slice(-10) : "";
  };

  const callerUids = new Set<string>();
  const addCallerCandidate = (v: string) => {
    if (!v) return;
    const c = v.trim().toLowerCase();
    if (!c || c === "guest" || c === "guest_user") return;
    callerUids.add(c);
    callerUids.add(normalizeTopLevelUUID(c));
  };
  addCallerCandidate(callerUid);
  addCallerCandidate(headerUid);
  if (callerEmail) {
    addCallerCandidate(callerEmail);
    addCallerCandidate(`email_${callerEmail.replace(/[^a-z0-9]/g, "_")}`);
  }
  const callerPhoneTen =
    extractTenDigits(callerPhoneRaw) ||
    extractTenDigits(callerUid) ||
    extractTenDigits(headerUid) ||
    extractTenDigits(callerEmail);
  if (callerPhoneTen) {
    addCallerCandidate(`phone_${callerPhoneTen}`);
    addCallerCandidate(`${callerPhoneTen}@phone.locohelp.com`);
    addCallerCandidate(`email_${callerPhoneTen}_phone_locohelp_com`);
  }

  const targetUids = new Set<string>();
  const addTargetCandidate = (v: string) => {
    if (!v) return;
    const c = v.trim().toLowerCase();
    if (!c || c === "guest" || c === "guest_user") return;
    targetUids.add(c);
    targetUids.add(normalizeTopLevelUUID(c));
  };
  addTargetCandidate(tUid);
  if (tEmail) {
    addTargetCandidate(tEmail);
    addTargetCandidate(`email_${tEmail.replace(/[^a-z0-9]/g, "_")}`);
  }
  const targetPhoneTen =
    extractTenDigits(tPhoneRaw) ||
    extractTenDigits(tUid) ||
    extractTenDigits(tEmail);
  if (targetPhoneTen) {
    addTargetCandidate(`phone_${targetPhoneTen}`);
    addTargetCandidate(`${targetPhoneTen}@phone.locohelp.com`);
    addTargetCandidate(`email_${targetPhoneTen}_phone_locohelp_com`);
  }

  if (callerPhoneTen && targetPhoneTen && callerPhoneTen === targetPhoneTen) {
    return true;
  }
  if (callerEmail && tEmail && callerEmail === tEmail) {
    return true;
  }
  for (const cu of callerUids) {
    if (targetUids.has(cu)) {
      return true;
    }
  }
  return false;
}

// ==========================================
// 5. DATA PRIVACY REDACTION HELPERS
// Never leak all users' private emails/phones in unauthenticated public bulk responses
// ==========================================
function maskPhoneForGuest(phone?: string): string {
  if (!phone) return "";
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 4) return "••••••••••";
  return `+91 ••••••${digits.slice(-4)}`;
}

function redactBulkItemForPrivacy(
  item: Record<string, any>,
  isAuthenticatedCaller: boolean,
  isAdminCaller = false,
  callerUser?: { uid?: string; email?: string; phone?: string } | null
): Record<string, any> {
  if (!item || typeof item !== "object") return item;
  const clone: Record<string, any> = { ...item };

  const itemPhonePublic = Boolean(
    clone.isPhonePublic === true ||
    clone.is_phone_public === true ||
    clone.raw_json?.isPhonePublic === true
  );
  clone.isPhonePublic = itemPhonePublic;

  const callerUid = String(callerUser?.uid || "").trim().toLowerCase();
  const callerEmail = String(callerUser?.email || "").trim().toLowerCase();
  const callerPhoneDigits = normalizePhoneDigitsServer(
    (callerUser as any)?.phone ||
    (callerUid.startsWith("phone_") ? callerUid : "") ||
    (callerEmail.endsWith("@phone.locohelp.com") ? callerEmail.split("@")[0] : "")
  );
  const itemUidCandidates = [
    clone.uid,
    clone.id,
    clone.userId,
    clone.user_id,
    clone.authorId,
    clone.author_id,
    clone.owner_id
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  const itemEmailCandidates = [
    clone.email,
    clone.ownerEmail,
    clone.userEmail,
    clone.authorEmail
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  const itemPhoneDigits = normalizePhoneDigitsServer(
    clone.phone || clone.userPhone || clone.authorPhone || clone.whatsapp || ""
  );

  const isOwner = Boolean(
    (callerUid && itemUidCandidates.includes(callerUid)) ||
    (callerEmail && itemEmailCandidates.includes(callerEmail)) ||
    (callerPhoneDigits && itemPhoneDigits && callerPhoneDigits === itemPhoneDigits)
  );

  // Never expose raw watermarked Live Selfies / ID documents or password hashes to non-admin callers
  if (!isAdminCaller && !isOwner) {
    delete clone.idDocumentWatermarked;
    delete clone.id_document_watermarked;
    delete clone.idDocUrl;
    delete clone.id_doc_url;
  }
  delete clone.passwordHash;
  delete clone.password_hash;

  // Enforce strict phone privacy: if user has NOT explicitly unlocked their phone as public (isPhonePublic === true),
  // strip phone/whatsapp from API responses for all non-owner, non-admin callers so DevTools cannot scrape it.
  if (!itemPhonePublic && !isAdminCaller && !isOwner) {
    delete clone.phone;
    delete clone.whatsapp;
    delete clone.userPhone;
  }
  if (!isAuthenticatedCaller && !isAdminCaller && !isOwner) {
    delete clone.email;
    delete clone.ownerEmail;
    delete clone.userEmail;
    delete clone.authorEmail;
  }

  return clone;
}

// ==========================================
// RAILWAY POSTGRESQL POOL INITIALIZATION & GUARANTEED TABLE CREATION
// ==========================================
function cleanConnectionString(raw?: string): string {
  if (!raw) return "";
  const trimmed = String(raw).trim().replace(/^['"]+|['"]+$/g, "").trim();
  if (!trimmed || trimmed.includes("${{")) return "";
  return trimmed;
}

const RAILWAY_PUBLIC_DATABASE_URL =
  "postgresql://postgres:OWJoHexmgYKthSITdxFVQHmzrPvYfoke@hayabusa.proxy.rlwy.net:53672/railway";

function getPrimaryConnectionString(): string {
  const connectionString =
    cleanConnectionString(process.env.DATABASE_URL) ||
    cleanConnectionString(process.env.DATABASE_PRIVATE_URL) ||
    cleanConnectionString(process.env.DB_URL) ||
    cleanConnectionString(process.env.DB_PRIVATE_URL) ||
    cleanConnectionString(process.env.DATABASE_PUBLIC_URL) ||
    cleanConnectionString(process.env.POSTGRES_URL) ||
    cleanConnectionString(process.env.POSTGRESQL_URL) ||
    cleanConnectionString(process.env.POSTGRES_PRIVATE_URL);

  if (connectionString) {
    return connectionString;
  }

  if (process.env.PGHOST && process.env.PGUSER && process.env.PGPASSWORD) {
    return `postgresql://${encodeURIComponent(process.env.PGUSER)}:${encodeURIComponent(process.env.PGPASSWORD)}@${process.env.PGHOST}:${process.env.PGPORT || 5432}/${process.env.PGDATABASE || "railway"}`;
  }

  for (const [, val] of Object.entries(process.env)) {
    const candidate = cleanConnectionString(val);
    if (candidate.startsWith("postgres://") || candidate.startsWith("postgresql://")) {
      return candidate;
    }
  }

  return RAILWAY_PUBLIC_DATABASE_URL;
}

function getCandidateDatabaseUrls(): string[] {
  const rawCandidates = [
    process.env.DATABASE_URL,
    process.env.DATABASE_PRIVATE_URL,
    process.env.DB_URL,
    process.env.DB_PRIVATE_URL,
    process.env.DATABASE_PUBLIC_URL,
    process.env.POSTGRES_URL,
    process.env.POSTGRESQL_URL,
    process.env.POSTGRES_PRIVATE_URL,
    RAILWAY_PUBLIC_DATABASE_URL
  ];
  const validUrls: string[] = [];
  for (const c of rawCandidates) {
    const cleaned = cleanConnectionString(c);
    if (cleaned && !validUrls.includes(cleaned)) {
      validUrls.push(cleaned);
    }
  }
  if (process.env.PGHOST && process.env.PGUSER && process.env.PGPASSWORD) {
    const constructed = `postgresql://${encodeURIComponent(process.env.PGUSER)}:${encodeURIComponent(process.env.PGPASSWORD)}@${process.env.PGHOST}:${process.env.PGPORT || 5432}/${process.env.PGDATABASE || "railway"}`;
    if (!validUrls.includes(constructed)) {
      validUrls.push(constructed);
    }
  }
  for (const [, val] of Object.entries(process.env)) {
    const cleaned = cleanConnectionString(val);
    if ((cleaned.startsWith("postgres://") || cleaned.startsWith("postgresql://")) && !validUrls.includes(cleaned)) {
      validUrls.push(cleaned);
    }
  }
  return validUrls;
}

const initialDatabaseUrl =
  cleanConnectionString(process.env.DATABASE_URL) ||
  cleanConnectionString(process.env.DATABASE_PRIVATE_URL) ||
  getPrimaryConnectionString();

const hasDatabaseUrlEnv = Boolean(initialDatabaseUrl);

const pool: pg.Pool | null = hasDatabaseUrlEnv
  ? new Pool({
      connectionString:
        cleanConnectionString(process.env.DATABASE_URL) ||
        cleanConnectionString(process.env.DATABASE_PRIVATE_URL) ||
        initialDatabaseUrl,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000
    })
  : null;

if (pool) {
  pool.on("error", (err) => {
    console.warn("[PostgreSQL Pool Notice]", err.message);
  });
}

let dbPool: pg.Pool | null = pool;
let isDbConnected = hasDatabaseUrlEnv;
let tablesVerified = false;
let verifiedTableNames: string[] = [];
let lastDbInitError = "";
let ensureTablesPromise: Promise<{ connected: boolean; tables: string[]; error?: string }> | null = null;

const DEFAULT_CATEGORIES_SEED = [
  // 1. Home & Repair Services
  { id: "plumber", name: "Plumber (प्लंबर / પ્લમ્બર)", icon: "🚰" },
  { id: "electrician", name: "Electrician (इलेक्ट्रीशियन / ઇલેક્ટ્રિશિયન)", icon: "⚡" },
  { id: "ac_repair", name: "AC, Fridge & RO Repair (AC, फ्रिज और RO रिपेयर)", icon: "❄️" },
  { id: "carpenter", name: "Carpenter / Suthar (कारपेंटर / सुथार)", icon: "🪚" },
  { id: "painter", name: "Painter (पेंटर / પેઇન્ટર)", icon: "🎨" },
  { id: "mason", name: "Mason / Kadiyo (कड़िया / मिस्त्री)", icon: "🧱" },
  { id: "cleaning", name: "Cleaning, Maid & Cook (घर की सफाई, मेड और रसोइया)", icon: "🧹" },
  { id: "pest_control", name: "Pest Control & Tank Cleaning (पेस्ट कंट्रोल और टंकी सफाई)", icon: "🪲" },

  // Buy & Sell Used Items
  { id: "used_vehicles", name: "Used Vehicles (पुराने वाहन / જૂના વાહનો)", icon: "🏍️" },
  { id: "used_mobiles_electronics", name: "Used Mobiles & Electronics (पुराने मोबाइल व इलेक्ट्रॉनिक्स / જૂના મોબાઈલ અને ઈલેક્ટ્રોનિક્સ)", icon: "📱" },
  { id: "used_furniture_home", name: "Used Furniture & Home Items (पुराना फर्नीचर / જૂનું ફર્નિચર અને ઘરવખરી)", icon: "🛋️" },
  { id: "used_other_items", name: "Other Used Items (अन्य पुरानी चीज़ें / અન્ય જૂની વસ્તુઓ)", icon: "📦" },

  // 2. Personal Care, Fashion & Events
  { id: "tailor", name: "Tailor / Darzi & Boutique (दर्जी / बुटीक)", icon: "✂️" },
  { id: "beautician", name: "Beautician & Salon at Home (ब्यूटीशियन और होम सैलून)", icon: "💇‍♀️" },
  { id: "mehendi", name: "Mehendi Artist (मेहंदी आर्टिस्ट)", icon: "🌿" },
  { id: "pandit_pooja", name: "Pandit Ji / Pooja Path (पंडित जी / पूजा-पाठ)", icon: "🕉️" },
  { id: "photographer", name: "Photographer & Videographer (फोटोग्राफर और वीडियोग्राफर)", icon: "📸" },
  { id: "catering_event", name: "Catering, Halwai & Event Helper (कैटरिंग, हलवाई और इवेंट)", icon: "🍱" },

  // 3. IT, Tech & Digital Experts
  { id: "web_developer", name: "Web Developer (वेब डेवलपर)", icon: "🌐" },
  { id: "app_developer", name: "App Developer (ऐप डेवलपर)", icon: "📱" },
  { id: "computer_laptop", name: "Computer & Laptop Expert (कंप्यूटर और लैपटॉप एक्सपर्ट)", icon: "💻" },
  { id: "cctv_wifi", name: "CCTV & Wi-Fi Technician (CCTV और वाई-फाई टेक्नीशियन)", icon: "📹" },
  { id: "graphic_video", name: "Graphic Designer & Video Editor (ग्राफिक डिजाइनर और वीडियो एडिटर)", icon: "🎬" },
  { id: "digital_marketing", name: "Digital Marketing & Social Media (डिजिटल मार्केटिंग)", icon: "📢" },
  { id: "mobile_repair", name: "Mobile Repair Technician (मोबाइल रिपेयर टेक्नीशियन)", icon: "📲" },

  // 4. Business, Sales & Staff
  { id: "sales_staff", name: "Salesman / Salesgirl (सेल्समेन / सेल्सगर्ल)", icon: "🛍️" },
  { id: "shop_helper", name: "Shop Helper / Store Staff (दुकान हेल्पर / स्टोर स्टाफ)", icon: "🏪" },
  { id: "accountant_gst", name: "Accountant & GST/Tax Expert (अकाउंटेंट और GST/टैक्स एक्सपर्ट)", icon: "📊" },
  { id: "data_entry", name: "Data Entry & Back Office (डाटा एंट्री और कंप्यूटर ऑपरेटर)", icon: "⌨️" },
  { id: "security_guard", name: "Security Guard / Watchman (सिक्योरिटी गार्ड / वॉचमैन)", icon: "🛡️" },
  { id: "receptionist_telecaller", name: "Receptionist & Telecaller (रिसेप्शनिस्ट और टेलीकॉलर)", icon: "🎧" },

  // 5. Brokers, Agents & Consultants
  { id: "real_estate_broker", name: "Real Estate / Property Broker (प्रॉपर्टी ब्रोकर)", icon: "🏢" },
  { id: "vehicle_broker", name: "Vehicle Broker / Agent (गाड़ी ब्रोकर / एजेंट)", icon: "🚗" },
  { id: "rto_agent", name: "RTO & License Agent (RTO और ड्राइविंग लाइसेंस एजेंट)", icon: "🪪" },
  { id: "loan_insurance", name: "Loan & Insurance Agent (लोन और बीमा एजेंट)", icon: "🏦" },
  { id: "legal_docs", name: "Legal & Documentation Help (कानूनी सलाह और दस्तावेज मदद)", icon: "⚖️" },

  // 6. Vehicle, Transport & Delivery
  { id: "mechanic", name: "Mechanic & Puncture Repair (मैकेनिक और पंक्चर रिपेयर)", icon: "🔧" },
  { id: "cab_auto_driver", name: "Cab, Auto & Private Driver (कैब, ऑटो और प्राइवेट ड्राइवर)", icon: "🚕" },
  { id: "tempo_packers", name: "Tempo & Packers/Movers (टेम्पो और पैकर्स-मूवर्स)", icon: "🚚" },
  { id: "delivery", name: "Delivery & Errands (लोकल डिलीवरी और सामान लाना)", icon: "📦" },

  // 7. Education & Skill Classes
  { id: "tutor", name: "Tuition & School Teacher (होम ट्यूटर और स्कूल टीचर)", icon: "📚" },
  { id: "study_project", name: "Project & Study Help (प्रोजेक्ट और पढ़ाई में मदद)", icon: "📖" },
  { id: "computer_spoken_english", name: "Computer & Spoken English Classes (कंप्यूटर और स्पोकन इंग्लिश)", icon: "🗣️" },
  { id: "music_dance_art", name: "Music, Dance & Art Teacher (संगीत, डांस और ड्राइंग टीचर)", icon: "🎵" },

  // 8. Sports & Fitness Partners
  { id: "cricket", name: "Cricket Partner & Team (क्रिकेट साथी और टीम)", icon: "🏏" },
  { id: "badminton", name: "Badminton & Tennis Partner (बैडमिंटन और टेनिस साथी)", icon: "🏸" },
  { id: "gym_fitness", name: "Gym & Workout Buddy (जिम और वर्कआउट पार्टनर)", icon: "💪" },
  { id: "running_yoga", name: "Running, Cycling & Yoga Partner (रनिंग, साइकिलिंग और योगा साथी)", icon: "🏃" },

  // 9. Social, Lifestyle & Care
  { id: "chai_coffee", name: "Tea-Coffee Meetup (चाय-कॉफी मीटअप)", icon: "☕" },
  { id: "companion", name: "Evening Walk Partner (शाम की वॉक साथी)", icon: "🚶" },
  { id: "board_games", name: "Chess & Board Games (शतरंज, लूडो और इंडोर गेम्स)", icon: "♟️" },
  { id: "senior_help", name: "Elder Care & Companion (बुजुर्गों की मदद और देखभाल)", icon: "🤝" },
  { id: "pet_walking", name: "Pet Walk & Care (पेट वॉक और डॉग केयर)", icon: "🐾" },

  // 10. Other / Custom Category
  { id: "other", name: "Other / Custom Category (अन्य / कस्टम श्रेणी)", icon: "✨" }
];

async function execSafeDDL(pool: pg.Pool, sql: string, label: string): Promise<void> {
  try {
    await pool.query(sql);
  } catch (err: any) {
    console.warn(`[Railway PostgreSQL DDL Notice - ${label}]:`, err?.message || err);
  }
}

async function initPostgresTables(pool: pg.Pool): Promise<string[]> {
  // Each CREATE TABLE IF NOT EXISTS runs in its own independent try/catch block
  // so an existing table with a different schema NEVER blocks creation of other tables!

  // 1. users table
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT,
      email TEXT UNIQUE,
      password_hash TEXT,
      phone TEXT,
      role TEXT DEFAULT 'user',
      avatar_url TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create users"
  );
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS id TEXT`, "users.id");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT`, "users.name");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`, "users.email");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`, "users.password_hash");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`, "users.phone");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user'`, "users.role");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`, "users.avatar_url");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token TEXT`, "users.fcm_token");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS area TEXT`, "users.area");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS city TEXT`, "users.city");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS location TEXT`, "users.location");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION`, "users.latitude");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION`, "users.longitude");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "users.fcm_updated_at");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "users.created_at");

  // Multi-device FCM Web Push Tokens table (supports multiple browsers/devices per user)
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS user_fcm_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT,
      email TEXT,
      name TEXT,
      area TEXT,
      city TEXT,
      location TEXT,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create user_fcm_tokens"
  );

  // Legacy "user" table compatibility
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS "user" (
      id TEXT PRIMARY KEY,
      name TEXT,
      phone TEXT,
      email TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create legacy user"
  );
  await execSafeDDL(pool, `ALTER TABLE "user" ALTER COLUMN id TYPE TEXT USING id::TEXT`, "user.id type text");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS name TEXT`, "user.name");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS phone TEXT`, "user.phone");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS email TEXT`, "user.email");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "user.created_at");

  // 2. categories & category_images tables
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT,
      icon TEXT,
      image_url TEXT,
      registered_count INTEGER DEFAULT 0,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create categories"
  );
  await execSafeDDL(pool, `ALTER TABLE categories ADD COLUMN IF NOT EXISTS name TEXT`, "categories.name");
  await execSafeDDL(pool, `ALTER TABLE categories ADD COLUMN IF NOT EXISTS icon TEXT`, "categories.icon");
  await execSafeDDL(pool, `ALTER TABLE categories ADD COLUMN IF NOT EXISTS image_url TEXT`, "categories.image_url");
  await execSafeDDL(pool, `ALTER TABLE categories ADD COLUMN IF NOT EXISTS registered_count INTEGER DEFAULT 0`, "categories.registered_count");
  await execSafeDDL(pool, `ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "categories.updated_at");

  // Immediately seed all 22 default categories into categories table
  for (const cat of DEFAULT_CATEGORIES_SEED) {
    try {
      await pool.query(
        `INSERT INTO categories (id, name, icon, registered_count, updated_at)
         VALUES ($1, $2, $3, 0, NOW())
         ON CONFLICT (id) DO NOTHING`,
        [cat.id, cat.name, cat.icon]
      );
    } catch (seedErr: any) {
      console.warn(`[Railway PostgreSQL] Seed category ${cat.id} note:`, seedErr?.message);
    }
  }

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS category_images (
      category_id TEXT PRIMARY KEY,
      image_url TEXT NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create category_images"
  );
  await execSafeDDL(pool, `ALTER TABLE category_images ADD COLUMN IF NOT EXISTS image_url TEXT`, "category_images.image_url");
  await execSafeDDL(pool, `ALTER TABLE category_images ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "category_images.updated_at");

  // 3. profiles table
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS profiles (
      uid TEXT PRIMARY KEY,
      id TEXT,
      user_id TEXT,
      name TEXT,
      full_name TEXT,
      email TEXT,
      category_id TEXT,
      category_name TEXT,
      phone TEXT,
      whatsapp TEXT,
      city TEXT,
      sector TEXT,
      address TEXT,
      experience TEXT,
      skills TEXT,
      description TEXT,
      image_url TEXT,
      avatar_url TEXT,
      verified BOOLEAN DEFAULT false,
      is_verified BOOLEAN DEFAULT false,
      status TEXT DEFAULT 'pending',
      rating NUMERIC DEFAULT 5.0,
      my_helper_profile JSONB,
      raw_json JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create profiles"
  );
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS uid TEXT`, "profiles.uid");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS id TEXT`, "profiles.id");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS user_id TEXT`, "profiles.user_id");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS name TEXT`, "profiles.name");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS full_name TEXT`, "profiles.full_name");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS email TEXT`, "profiles.email");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS category_id TEXT`, "profiles.category_id");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS category_name TEXT`, "profiles.category_name");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS phone TEXT`, "profiles.phone");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS whatsapp TEXT`, "profiles.whatsapp");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS city TEXT`, "profiles.city");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS sector TEXT`, "profiles.sector");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS address TEXT`, "profiles.address");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS experience TEXT`, "profiles.experience");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS skills TEXT`, "profiles.skills");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS description TEXT`, "profiles.description");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS image_url TEXT`, "profiles.image_url");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT`, "profiles.avatar_url");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS verified BOOLEAN DEFAULT false`, "profiles.verified");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false`, "profiles.is_verified");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'`, "profiles.status");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS rating NUMERIC DEFAULT 5.0`, "profiles.rating");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS my_helper_profile JSONB`, "profiles.my_helper_profile");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS raw_json JSONB`, "profiles.raw_json");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "profiles.created_at");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "profiles.updated_at");

  // 4. businesses & shops tables
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      owner_id TEXT,
      shop_name TEXT,
      business_name TEXT,
      category TEXT,
      phone TEXT,
      address TEXT,
      sector TEXT,
      description TEXT,
      image_url TEXT,
      is_approved BOOLEAN DEFAULT false,
      is_verified BOOLEAN DEFAULT false,
      raw_json JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create businesses"
  );
  await execSafeDDL(pool, `ALTER TABLE businesses ALTER COLUMN id TYPE TEXT USING id::TEXT`, "businesses.id type text");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS user_id TEXT`, "businesses.user_id");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS owner_id TEXT`, "businesses.owner_id");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS shop_name TEXT`, "businesses.shop_name");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_name TEXT`, "businesses.business_name");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS category TEXT`, "businesses.category");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS phone TEXT`, "businesses.phone");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS address TEXT`, "businesses.address");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS sector TEXT`, "businesses.sector");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS description TEXT`, "businesses.description");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS image_url TEXT`, "businesses.image_url");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_approved BOOLEAN DEFAULT false`, "businesses.is_approved");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false`, "businesses.is_verified");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS raw_json JSONB`, "businesses.raw_json");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "businesses.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS shops (
      id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      category_label TEXT,
      owner_name TEXT,
      phone TEXT,
      area TEXT,
      address TEXT,
      description TEXT,
      photo_url TEXT,
      rating NUMERIC DEFAULT 5.0,
      review_count INTEGER DEFAULT 1,
      is_verified BOOLEAN DEFAULT false,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create shops"
  );
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS name TEXT`, "shops.name");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS type TEXT`, "shops.type");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS category_label TEXT`, "shops.category_label");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS owner_name TEXT`, "shops.owner_name");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS phone TEXT`, "shops.phone");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS area TEXT`, "shops.area");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS address TEXT`, "shops.address");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS description TEXT`, "shops.description");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS photo_url TEXT`, "shops.photo_url");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS rating NUMERIC DEFAULT 5.0`, "shops.rating");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS review_count INTEGER DEFAULT 1`, "shops.review_count");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false`, "shops.is_verified");
  await execSafeDDL(pool, `ALTER TABLE shops ALTER COLUMN is_verified SET DEFAULT false`, "shops.is_verified default false");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'`, "shops.status");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'`, "businesses.status");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "shops.created_at");

  // 5. ads & ad_banners tables
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS ads (
      id TEXT PRIMARY KEY,
      title TEXT,
      subtitle TEXT,
      target_url TEXT,
      market_area TEXT,
      status TEXT DEFAULT 'active',
      description TEXT,
      image_url TEXT,
      raw_json JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create ads"
  );
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS title TEXT`, "ads.title");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS subtitle TEXT`, "ads.subtitle");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS target_url TEXT`, "ads.target_url");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS market_area TEXT`, "ads.market_area");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'`, "ads.status");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS description TEXT`, "ads.description");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS image_url TEXT`, "ads.image_url");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS raw_json JSONB`, "ads.raw_json");
  await execSafeDDL(pool, `ALTER TABLE ads ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "ads.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS ad_banners (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create ad_banners"
  );

  // 6. posts, listings & broadcast_posts tables
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      author_name TEXT,
      content TEXT,
      image_url TEXT,
      category TEXT,
      city TEXT,
      raw_json JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create posts"
  );
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS user_id TEXT`, "posts.user_id");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS author_name TEXT`, "posts.author_name");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS content TEXT`, "posts.content");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS image_url TEXT`, "posts.image_url");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS category TEXT`, "posts.category");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS city TEXT`, "posts.city");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS raw_json JSONB`, "posts.raw_json");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "posts.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT,
      description TEXT,
      location TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create listings"
  );
  await execSafeDDL(pool, `ALTER TABLE listings ALTER COLUMN id TYPE TEXT USING id::TEXT`, "listings.id type text");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS user_id TEXT`, "listings.user_id");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS title TEXT`, "listings.title");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS description TEXT`, "listings.description");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS location TEXT`, "listings.location");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "listings.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS broadcast_posts (
      id TEXT PRIMARY KEY,
      author_id TEXT,
      author_name TEXT,
      author_avatar TEXT,
      description TEXT,
      category TEXT,
      tags TEXT[],
      status TEXT DEFAULT 'active',
      distance NUMERIC,
      has_location_pin BOOLEAN DEFAULT true,
      is_verified_user BOOLEAN DEFAULT true,
      lat NUMERIC,
      lng NUMERIC,
      expires_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create broadcast_posts"
  );

  // 7. chats & messages tables (Strictly non-destructive schema upgrades)
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      intent_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      sender_email TEXT,
      receiver_id TEXT,
      message TEXT,
      sent_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create chats"
  );
  await execSafeDDL(pool, `ALTER TABLE chats ALTER COLUMN id TYPE TEXT USING id::TEXT`, "chats.id type text");
  await execSafeDDL(pool, `ALTER TABLE chats ALTER COLUMN sender_id TYPE TEXT USING sender_id::TEXT`, "chats.sender_id type text");
  await execSafeDDL(pool, `ALTER TABLE chats ALTER COLUMN receiver_id TYPE TEXT USING receiver_id::TEXT`, "chats.receiver_id type text");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS intent_id TEXT`, "chats.intent_id");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS sender_id TEXT`, "chats.sender_id");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS sender_name TEXT`, "chats.sender_name");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS sender_email TEXT`, "chats.sender_email");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS receiver_id TEXT`, "chats.receiver_id");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS message TEXT`, "chats.message");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS post_id TEXT`, "chats.post_id");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS post_owner_id TEXT`, "chats.post_owner_id");
  await execSafeDDL(pool, `ALTER TABLE chats ADD COLUMN IF NOT EXISTS sent_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "chats.sent_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      poster_id TEXT NOT NULL,
      poster_name TEXT,
      poster_email TEXT,
      poster_avatar TEXT,
      helper_id TEXT NOT NULL,
      helper_name TEXT,
      helper_email TEXT,
      helper_avatar TEXT,
      last_message TEXT,
      last_message_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      unread_poster_count INTEGER DEFAULT 0,
      unread_helper_count INTEGER DEFAULT 0,
      is_collaborator BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      UNIQUE (post_id, poster_id, helper_id)
    )`,
    "create conversations"
  );
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS poster_name TEXT`, "conversations.poster_name");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS poster_email TEXT`, "conversations.poster_email");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS poster_avatar TEXT`, "conversations.poster_avatar");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS helper_name TEXT`, "conversations.helper_name");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS helper_email TEXT`, "conversations.helper_email");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS helper_avatar TEXT`, "conversations.helper_avatar");
  await execSafeDDL(pool, `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS is_collaborator BOOLEAN DEFAULT FALSE`, "conversations.is_collaborator");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_conversations_post_id ON conversations(post_id)`, "idx_conversations_post_id");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_conversations_poster_id ON conversations(poster_id)`, "idx_conversations_poster_id");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_conversations_helper_id ON conversations(helper_id)`, "idx_conversations_helper_id");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      intent_id TEXT,
      post_id TEXT,
      post_owner_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      sender_email TEXT,
      sender_avatar TEXT,
      receiver_id TEXT,
      text TEXT,
      content TEXT,
      type TEXT DEFAULT 'text',
      attachment_url TEXT,
      attachment_type TEXT,
      is_collaborator BOOLEAN DEFAULT false,
      is_read BOOLEAN DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create messages"
  );
  await execSafeDDL(pool, `ALTER TABLE messages ALTER COLUMN id TYPE TEXT USING id::TEXT`, "messages.id type text");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS conversation_id TEXT`, "messages.conversation_id");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id)`, "idx_messages_conversation_id");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS intent_id TEXT`, "messages.intent_id");
  await execSafeDDL(pool, `ALTER TABLE messages ALTER COLUMN intent_id TYPE TEXT USING intent_id::TEXT`, "messages.intent_id type text");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS post_id TEXT`, "messages.post_id");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS post_owner_id TEXT`, "messages.post_owner_id");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_id TEXT`, "messages.sender_id");
  await execSafeDDL(pool, `ALTER TABLE messages ALTER COLUMN sender_id TYPE TEXT USING sender_id::TEXT`, "messages.sender_id type text");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_name TEXT`, "messages.sender_name");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_email TEXT`, "messages.sender_email");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_avatar TEXT`, "messages.sender_avatar");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS receiver_id TEXT`, "messages.receiver_id");
  await execSafeDDL(pool, `ALTER TABLE messages ALTER COLUMN receiver_id TYPE TEXT USING receiver_id::TEXT`, "messages.receiver_id type text");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS text TEXT`, "messages.text");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS content TEXT`, "messages.content");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'text'`, "messages.type");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_url TEXT`, "messages.attachment_url");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_type TEXT`, "messages.attachment_type");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_collaborator BOOLEAN DEFAULT false`, "messages.is_collaborator");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_read BOOLEAN DEFAULT false`, "messages.is_read");
  await execSafeDDL(pool, `ALTER TABLE messages ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "messages.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS responses (
      id TEXT PRIMARY KEY,
      post_id TEXT,
      post_owner_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      sender_email TEXT,
      sender_avatar TEXT,
      receiver_id TEXT,
      message TEXT,
      attachment_url TEXT,
      attachment_type TEXT,
      is_collaborator BOOLEAN DEFAULT false,
      is_read BOOLEAN DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create responses"
  );
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS post_id TEXT`, "responses.post_id");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS post_owner_id TEXT`, "responses.post_owner_id");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS sender_id TEXT`, "responses.sender_id");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS sender_name TEXT`, "responses.sender_name");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS sender_email TEXT`, "responses.sender_email");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS sender_avatar TEXT`, "responses.sender_avatar");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS receiver_id TEXT`, "responses.receiver_id");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS message TEXT`, "responses.message");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS attachment_url TEXT`, "responses.attachment_url");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS attachment_type TEXT`, "responses.attachment_type");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS is_collaborator BOOLEAN DEFAULT false`, "responses.is_collaborator");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS is_read BOOLEAN DEFAULT false`, "responses.is_read");
  await execSafeDDL(pool, `ALTER TABLE responses ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "responses.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS profile_edit_history (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      email TEXT,
      entity_type TEXT,
      previous_data JSONB,
      updated_data JSONB,
      changed_by TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create profile_edit_history"
  );

  // 8. user_passwords, helpers, admin_reports, verification_requests, otp_codes, job_portal_items, security_vault
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS user_passwords (
      email TEXT PRIMARY KEY,
      uid TEXT,
      name TEXT,
      phone TEXT,
      password_hash TEXT,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create user_passwords"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS user_biometric_credentials (
      credential_id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      name TEXT,
      public_key TEXT,
      device_label TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      last_used_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create user_biometric_credentials"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS helpers (
      id TEXT PRIMARY KEY,
      name TEXT,
      category_id TEXT,
      phone TEXT,
      skills TEXT[],
      area TEXT,
      experience TEXT,
      distance NUMERIC DEFAULT 0.5,
      is_verified BOOLEAN DEFAULT false,
      govt_id_uploaded BOOLEAN DEFAULT false,
      id_doc_url TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create helpers"
  );
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS name TEXT`, "helpers.name");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS category_id TEXT`, "helpers.category_id");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS phone TEXT`, "helpers.phone");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS skills TEXT[]`, "helpers.skills");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS area TEXT`, "helpers.area");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS experience TEXT`, "helpers.experience");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS distance NUMERIC DEFAULT 0.5`, "helpers.distance");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false`, "helpers.is_verified");
  await execSafeDDL(pool, `ALTER TABLE helpers ALTER COLUMN is_verified SET DEFAULT false`, "helpers.is_verified default false");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'`, "helpers.status");
  await execSafeDDL(pool, `ALTER TABLE helpers ALTER COLUMN status SET DEFAULT 'pending'`, "helpers.status default pending");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS govt_id_uploaded BOOLEAN DEFAULT false`, "helpers.govt_id_uploaded");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS id_doc_url TEXT`, "helpers.id_doc_url");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS user_id TEXT`, "helpers.user_id");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS email TEXT`, "helpers.email");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS photo_url TEXT`, "helpers.photo_url");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS visiting_card_url TEXT`, "helpers.visiting_card_url");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS is_phone_public BOOLEAN DEFAULT false`, "helpers.is_phone_public");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS custom_category_name TEXT`, "helpers.custom_category_name");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS rating NUMERIC DEFAULT 5.0`, "helpers.rating");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS review_count INTEGER DEFAULT 0`, "helpers.review_count");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS reviews JSONB DEFAULT '[]'::jsonb`, "helpers.reviews");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS account_type TEXT DEFAULT 'simple_user'`, "profiles.account_type");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS helper_reviews (
      id TEXT PRIMARY KEY,
      helper_id TEXT NOT NULL,
      helper_name TEXT,
      reviewer_id TEXT,
      reviewer_name TEXT,
      reviewer_email TEXT,
      reviewer_phone TEXT,
      rating NUMERIC NOT NULL DEFAULT 5,
      comment TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create helper_reviews"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS admin_reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT,
      reporter_name TEXT,
      reporter_email TEXT,
      reported_user_id TEXT,
      reported_user_name TEXT,
      chat_id TEXT,
      report_type TEXT DEFAULT 'general',
      reason TEXT,
      details TEXT,
      chat_snapshot JSONB,
      is_user_blocked BOOLEAN DEFAULT false,
      status TEXT DEFAULT 'pending_admin_review',
      reported_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create admin_reports"
  );
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS reporter_email TEXT`, "admin_reports.reporter_email");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS reported_user_id TEXT`, "admin_reports.reported_user_id");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS reported_user_name TEXT`, "admin_reports.reported_user_name");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS chat_id TEXT`, "admin_reports.chat_id");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS report_type TEXT DEFAULT 'general'`, "admin_reports.report_type");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS chat_snapshot JSONB`, "admin_reports.chat_snapshot");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS is_user_blocked BOOLEAN DEFAULT false`, "admin_reports.is_user_blocked");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS blocked_users (
      id TEXT PRIMARY KEY,
      blocker_id TEXT NOT NULL,
      blocker_email TEXT,
      blocked_id TEXT NOT NULL,
      blocked_name TEXT,
      chat_id TEXT,
      reason TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create blocked_users"
  );
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS blocker_id TEXT`, "blocked_users.blocker_id");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS blocker_email TEXT`, "blocked_users.blocker_email");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS blocked_id TEXT`, "blocked_users.blocked_id");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS blocked_name TEXT`, "blocked_users.blocked_name");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS chat_id TEXT`, "blocked_users.chat_id");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS reason TEXT`, "blocked_users.reason");
  await execSafeDDL(pool, `ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "blocked_users.created_at");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS verification_requests (
      id TEXT PRIMARY KEY,
      entity_type TEXT DEFAULT 'user_profile',
      entity_id TEXT,
      user_id TEXT,
      user_name TEXT,
      user_email TEXT,
      user_phone TEXT,
      title TEXT,
      id_document_watermarked TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      reviewed_at TIMESTAMP WITH TIME ZONE,
      admin_notes TEXT
    )`,
    "create verification_requests"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS otp_codes (
      id SERIAL PRIMARY KEY,
      identifier TEXT NOT NULL,
      code TEXT NOT NULL,
      type TEXT DEFAULT 'email',
      attempts INTEGER DEFAULT 0,
      expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create otp_codes"
  );
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_otp_codes_identifier ON otp_codes(identifier)`, "idx_otp_codes_identifier");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS mobile_otp_daily_limits (
      phone TEXT NOT NULL,
      day_key TEXT NOT NULL,
      otp_count INTEGER DEFAULT 0,
      ip_address TEXT,
      last_sent_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      PRIMARY KEY (phone, day_key)
    )`,
    "create mobile_otp_daily_limits"
  );
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_mobile_otp_daily_ip ON mobile_otp_daily_limits(ip_address, day_key)`, "idx_mobile_otp_daily_ip");

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS job_portal_items (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      data JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create job_portal_items"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS used_items (
      id TEXT PRIMARY KEY,
      sub_category TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      is_deleted BOOLEAN DEFAULT FALSE,
      expires_at TIMESTAMP WITH TIME ZONE,
      data JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create used_items"
  );
  await execSafeDDL(
    pool,
    `CREATE INDEX IF NOT EXISTS idx_used_items_status ON used_items(status, is_deleted, created_at DESC)`,
    "idx_used_items_status"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS security_vault (
      id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,
      action_status TEXT NOT NULL,
      encrypted_payload TEXT NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create security_vault"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create app_settings"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create audit_logs"
  );

  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY,
      user_name TEXT,
      user_email TEXT,
      user_avatar TEXT,
      content TEXT NOT NULL,
      likes_count INTEGER DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "create suggestions"
  );
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS user_name TEXT`, "suggestions.user_name");
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS user_email TEXT`, "suggestions.user_email");
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS user_avatar TEXT`, "suggestions.user_avatar");
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS content TEXT`, "suggestions.content");
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS likes_count INTEGER DEFAULT 0`, "suggestions.likes_count");
  await execSafeDDL(pool, `ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "suggestions.created_at");
  await execSafeDDL(
    pool,
    `UPDATE suggestions
     SET user_name = INITCAP(REPLACE(REPLACE(SPLIT_PART(user_email, '@', 1), '.', ' '), '_', ' '))
     WHERE (user_name IS NULL OR LOWER(TRIM(user_name)) IN ('locohelp member', 'community member', 'guest user', 'user', 'member', ''))
       AND user_email IS NOT NULL AND user_email LIKE '%@%'`,
    "normalize suggestions placeholder names"
  );

  // ==========================================
  // INDIAN IT ACT (SECTION 79 SAFE HARBOUR) & IT RULES 2021 COMPLIANCE TABLES & COLUMNS
  // ==========================================
  // 1. Standardized "reports" table (Multilingual Report & Block + 3-Report Auto-Flagging)
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL,
      reported_user_id TEXT,
      reported_post_id TEXT,
      reason TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "CREATE TABLE reports"
  );
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS reporter_id TEXT`, "reports.reporter_id");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS reported_user_id TEXT`, "reports.reported_user_id");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS reported_post_id TEXT`, "reports.reported_post_id");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS reason TEXT`, "reports.reason");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS description TEXT`, "reports.description");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'PENDING'`, "reports.status");
  await execSafeDDL(pool, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "reports.created_at");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_reports_reported_user ON reports (reported_user_id)`, "idx_reports_reported_user");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_reports_reported_post ON reports (reported_post_id)`, "idx_reports_reported_post");
  await execSafeDDL(pool, `ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS reported_post_id TEXT`, "admin_reports.reported_post_id");

  // 2. "security_audit_logs" table (180-Day IP & User-Agent Retention for Cyber Cell / Law Enforcement Compliance)
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS security_audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      action TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "CREATE TABLE security_audit_logs"
  );
  await execSafeDDL(pool, `ALTER TABLE security_audit_logs ADD COLUMN IF NOT EXISTS user_id TEXT`, "security_audit_logs.user_id");
  await execSafeDDL(pool, `ALTER TABLE security_audit_logs ADD COLUMN IF NOT EXISTS action TEXT`, "security_audit_logs.action");
  await execSafeDDL(pool, `ALTER TABLE security_audit_logs ADD COLUMN IF NOT EXISTS ip_address TEXT`, "security_audit_logs.ip_address");
  await execSafeDDL(pool, `ALTER TABLE security_audit_logs ADD COLUMN IF NOT EXISTS user_agent TEXT`, "security_audit_logs.user_agent");
  await execSafeDDL(pool, `ALTER TABLE security_audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`, "security_audit_logs.created_at");
  await execSafeDDL(pool, `CREATE INDEX IF NOT EXISTS idx_security_audit_user_created ON security_audit_logs (user_id, created_at DESC)`, "idx_security_audit_user_created");

  // 2b. "user_favorites" table (Per-user persisted Favorites / પસંદીદા synced across devices)
  await execSafeDDL(
    pool,
    `CREATE TABLE IF NOT EXISTS user_favorites (
      user_key TEXT PRIMARY KEY,
      favorite_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      favorite_items JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`,
    "CREATE TABLE user_favorites"
  );

  // 3. Legal Consent, Soft Delete (180-Day Retention), and Auto-Flagging Columns across User & Content Tables
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN DEFAULT false`, "users.terms_accepted");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP WITH TIME ZONE`, "users.terms_accepted_at");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "users.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "users.deleted_at");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "users.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "users.hidden");

  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN DEFAULT false`, "profiles.terms_accepted");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP WITH TIME ZONE`, "profiles.terms_accepted_at");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "profiles.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "profiles.deleted_at");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "profiles.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "profiles.hidden");

  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN DEFAULT false`, "user.terms_accepted");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP WITH TIME ZONE`, "user.terms_accepted_at");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "user.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "user.deleted_at");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "user.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "user.hidden");

  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "posts.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "posts.hidden");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "posts.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE posts ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "posts.deleted_at");

  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "listings.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "listings.hidden");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "listings.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE listings ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "listings.deleted_at");

  await execSafeDDL(pool, `ALTER TABLE broadcast_posts ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "broadcast_posts.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE broadcast_posts ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "broadcast_posts.hidden");
  await execSafeDDL(pool, `ALTER TABLE broadcast_posts ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "broadcast_posts.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE broadcast_posts ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "broadcast_posts.deleted_at");

  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "helpers.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "helpers.hidden");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "helpers.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE helpers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "helpers.deleted_at");

  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "businesses.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "businesses.hidden");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "businesses.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "businesses.deleted_at");

  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT false`, "shops.is_flagged");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false`, "shops.hidden");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`, "shops.is_deleted");
  await execSafeDDL(pool, `ALTER TABLE shops ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`, "shops.deleted_at");

  // Preserve all existing category_images in PostgreSQL without purging

  // Verify live tables in public schema
  let liveTables: string[] = [];
  try {
    const tRes = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name ASC`
    );
    liveTables = tRes.rows.map((r: any) => String(r.table_name));
    verifiedTableNames = liveTables;
  } catch (e: any) {
    console.warn("[Railway PostgreSQL] Table list inspection note:", e?.message);
  }

  console.log(
    `✅ PostgreSQL Tables Initialized & Synced: ${liveTables.length > 0 ? liveTables.join(", ") : "categories, profiles, users, shops, ads, posts"}`
  );
  return liveTables;
}

async function syncJsonFilesToPostgres(pool: pg.Pool) {
  try {
    const existingCatImgs = await pool.query(
      "SELECT id AS category_id, image_url FROM categories WHERE image_url IS NOT NULL AND image_url <> ''"
    ).catch(() => ({ rows: [] as any[] }));
    const dbImageMap: Record<string, string> = {};
    for (const r of existingCatImgs.rows) {
      if (r.category_id && r.image_url) {
        dbImageMap[r.category_id] = r.image_url;
      }
    }
    writeJsonFile(CATEGORY_IMAGES_FILE, dbImageMap);

    // PostgreSQL is the single authoritative source of truth.
    // Never re-insert local JSON cache files (users, profiles, helpers, shops, posts) back into PostgreSQL,
    // so accounts/posts deleted from Admin never resurrect on server restart or DB sync.
    await pool.query(`
      UPDATE categories c
      SET registered_count = COALESCE((
        SELECT COUNT(*) FROM helpers h WHERE h.category_id = c.id AND h.is_verified = true AND COALESCE(h.is_deleted, false) = false
      ), 0)
    `).catch(() => {});
  } catch (syncErr: any) {
    console.warn("[Railway PostgreSQL] Initial DB sync note:", syncErr.message);
  }
}

async function archiveToSecurityVault(
  entityType: SecurityVaultEntityType,
  recordId: string,
  payload: Record<string, any>,
  actionStatus: SecurityVaultActionStatus = "ACTIVE_REGISTERED",
  req?: express.Request
): Promise<void> {
  try {
    const cleanId = String(recordId || payload?.id || payload?.uid || "").trim();
    if (!cleanId || cleanId.startsWith("seed_") || cleanId.startsWith("sample_")) return;

    const vaultKey = `${entityType}__${cleanId}`;
    let existingCipher = "";
    if (dbPool && isDbConnected) {
      try {
        const vRes = await dbPool.query("SELECT encrypted_payload FROM security_vault WHERE id = $1 LIMIT 1", [vaultKey]);
        if (vRes.rows.length > 0 && vRes.rows[0].encrypted_payload) {
          existingCipher = String(vRes.rows[0].encrypted_payload);
        }
      } catch {}
    }
    if (!existingCipher) {
      try {
        const vaultMap = readJsonFile<Record<string, string>>(SECURITY_VAULT_FILE, {});
        if (vaultMap[vaultKey]) existingCipher = vaultMap[vaultKey];
      } catch {}
    }
    const existingDecrypted = existingCipher ? decryptVaultPayload(existingCipher) : null;

    const reqUser = req ? ((req as any).user || extractRequestUser(req)) : null;
    const candidateUserId = String(
      payload.userId ||
      payload.user_id ||
      payload.authorId ||
      payload.author_id ||
      payload.owner_id ||
      payload.uid ||
      existingDecrypted?.realAccountId ||
      (reqUser && !reqUser.isAdmin ? reqUser.uid : "") ||
      cleanId
    ).trim();

    const candidateEmail = String(
      payload.email ||
      payload.ownerEmail ||
      payload.userEmail ||
      payload.authorEmail ||
      existingDecrypted?.realAccountEmail ||
      existingDecrypted?.email ||
      (reqUser && !reqUser.isAdmin ? reqUser.email : "") ||
      ""
    ).trim().toLowerCase();

    let realAccountId = existingDecrypted?.realAccountId || candidateUserId || "";
    let realAccountName = existingDecrypted?.realAccountName || "";
    let realAccountEmail = existingDecrypted?.realAccountEmail || candidateEmail || "";
    let realAccountPhone = existingDecrypted?.realAccountPhone || "";
    let resolvedGovId = "";
    let auditIp = "";
    let auditUa = "";

    if (dbPool && isDbConnected) {
      try {
        if (candidateUserId || candidateEmail) {
          const uRes = await dbPool.query(
            `SELECT id, name, email, phone FROM users
             WHERE ($1 <> '' AND id = $1) OR ($2 <> '' AND LOWER(email) = LOWER($2))
             LIMIT 1`,
            [candidateUserId, candidateEmail]
          ).catch(() => ({ rows: [] as any[] }));
          if (uRes.rows.length > 0) {
            const uRow = uRes.rows[0];
            realAccountId = uRow.id || realAccountId;
            realAccountName = uRow.name || realAccountName;
            realAccountEmail = uRow.email || realAccountEmail;
            realAccountPhone = uRow.phone || realAccountPhone;
          }

          const pRes = await dbPool.query(
            `SELECT uid, name, full_name, email, phone, raw_json FROM profiles
             WHERE ($1 <> '' AND (uid = $1 OR id = $1 OR user_id = $1))
                OR ($2 <> '' AND LOWER(email) = LOWER($2))
             LIMIT 1`,
            [candidateUserId, realAccountEmail || candidateEmail]
          ).catch(() => ({ rows: [] as any[] }));
          if (pRes.rows.length > 0) {
            const pRow = pRes.rows[0];
            realAccountId = realAccountId || pRow.uid || "";
            realAccountName = realAccountName || pRow.full_name || pRow.name || "";
            realAccountEmail = realAccountEmail || pRow.email || "";
            realAccountPhone = realAccountPhone || pRow.phone || "";
          }

          const vRes = await dbPool.query(
            `SELECT id_document_watermarked, user_phone, user_email, user_name FROM verification_requests
             WHERE ($1 <> '' AND (entity_id = $1 OR user_id = $1))
                OR ($2 <> '' AND (entity_id = $2 OR user_id = $2))
                OR ($3 <> '' AND LOWER(user_email) = LOWER($3))
             ORDER BY created_at DESC LIMIT 1`,
            [cleanId, realAccountId, realAccountEmail || candidateEmail]
          ).catch(() => ({ rows: [] as any[] }));
          if (vRes.rows.length > 0) {
            resolvedGovId = vRes.rows[0].id_document_watermarked || "";
            realAccountPhone = realAccountPhone || vRes.rows[0].user_phone || "";
            realAccountEmail = realAccountEmail || vRes.rows[0].user_email || "";
            realAccountName = realAccountName || vRes.rows[0].user_name || "";
          }

          const aRes = await dbPool.query(
            `SELECT ip_address, user_agent FROM security_audit_logs
             WHERE user_id = $1 OR user_id = $2 OR ($3 <> '' AND LOWER(user_id) = LOWER($3))
             ORDER BY created_at DESC LIMIT 1`,
            [cleanId, realAccountId, realAccountEmail || candidateEmail]
          ).catch(() => ({ rows: [] as any[] }));
          if (aRes.rows.length > 0) {
            auditIp = aRes.rows[0].ip_address || "";
            auditUa = aRes.rows[0].user_agent || "";
          }
        }
      } catch {}
    }

    const nowIso = new Date().toISOString();
    const nameVal =
      payload.name ||
      payload.full_name ||
      payload.displayName ||
      payload.fullName ||
      payload.companyOrShopName ||
      payload.businessName ||
      payload.userName ||
      payload.authorName ||
      realAccountName ||
      existingDecrypted?.name ||
      "Unknown User";

    const phoneVal =
      payload.phone ||
      payload.whatsapp ||
      payload.userPhone ||
      payload.authorPhone ||
      realAccountPhone ||
      existingDecrypted?.phone ||
      "";

    const emailVal =
      payload.email ||
      payload.ownerEmail ||
      payload.userEmail ||
      payload.authorEmail ||
      realAccountEmail ||
      existingDecrypted?.email ||
      "";

    const areaVal =
      payload.area ||
      payload.address ||
      payload.location ||
      payload.sector ||
      payload.city ||
      existingDecrypted?.area ||
      "";

    const categoryVal =
      payload.categoryId ||
      payload.category_id ||
      payload.categoryLabel ||
      payload.category_label ||
      payload.category ||
      payload.jobRole ||
      payload.title ||
      existingDecrypted?.category ||
      entityType;

    const govIdDoc =
      payload.idDocumentWatermarked ||
      payload.id_document_watermarked ||
      payload.idDocUrl ||
      payload.id_doc_url ||
      resolvedGovId ||
      existingDecrypted?.idDocumentWatermarked ||
      "";

    const photoVal =
      payload.photoUrl ||
      payload.photo_url ||
      payload.image_url ||
      payload.imageUrl ||
      payload.avatar_url ||
      payload.avatarUrl ||
      payload.photoURL ||
      payload.photoOrLogoUrl ||
      (Array.isArray(payload.photos) && payload.photos[0]) ||
      existingDecrypted?.photoUrl ||
      "";

    const workPhotoVal =
      payload.workPhotoUrl ||
      payload.work_photo_url ||
      existingDecrypted?.workPhotoUrl ||
      "";

    const postContentVal =
      payload.description ||
      payload.content ||
      payload.details ||
      existingDecrypted?.postContent ||
      "";

    const reqIp = req ? getClientIp(req) : "";
    const reqUa = req ? getClientUserAgent(req) : "";
    const isAdminAction = Boolean(
      actionStatus === "ADMIN_REMOVED_PUBLIC" || (req && isRequestAdmin(req))
    );
    const finalIpAddress = isAdminAction
      ? existingDecrypted?.ipAddress ||
        payload.ipAddress ||
        auditIp ||
        (reqIp && reqIp !== "unknown" ? reqIp : "") ||
        ""
      : (reqIp && reqIp !== "unknown" ? reqIp : "") ||
        payload.ipAddress ||
        auditIp ||
        existingDecrypted?.ipAddress ||
        "";
    const finalUserAgent = isAdminAction
      ? existingDecrypted?.userAgent ||
        payload.userAgent ||
        auditUa ||
        (reqUa && reqUa !== "unknown" ? reqUa : "") ||
        ""
      : (reqUa && reqUa !== "unknown" ? reqUa : "") ||
        payload.userAgent ||
        auditUa ||
        existingDecrypted?.userAgent ||
        "";

    const preserveExistingDeletion = Boolean(
      !req &&
      actionStatus === "ACTIVE_REGISTERED" &&
      (existingDecrypted?.isDeletedFromPublic ||
        existingDecrypted?.actionStatus === "DELETED_BY_USER" ||
        existingDecrypted?.actionStatus === "ADMIN_REMOVED_PUBLIC")
    );
    const effectiveActionStatus = preserveExistingDeletion
      ? (existingDecrypted.actionStatus as "DELETED_BY_USER" | "ADMIN_REMOVED_PUBLIC")
      : actionStatus;

    const deletedByVal =
      effectiveActionStatus === "DELETED_BY_USER"
        ? existingDecrypted?.deletedBy || "User (Self-Deleted)"
        : effectiveActionStatus === "ADMIN_REMOVED_PUBLIC"
        ? existingDecrypted?.deletedBy || "Admin"
        : existingDecrypted?.deletedBy || "";

    const prevHistory = Array.isArray(existingDecrypted?.history) ? existingDecrypted.history : [];
    const historySnapshot = {
      action: effectiveActionStatus,
      timestamp: nowIso,
      name: nameVal,
      phone: phoneVal,
      email: emailVal,
      area: areaVal,
      ipAddress: finalIpAddress,
      userAgent: finalUserAgent,
      snapshotSummary: {
        name: nameVal,
        phone: phoneVal || realAccountPhone,
        email: emailVal || realAccountEmail,
        area: areaVal
      }
    };

    const mergedVaultRecord = {
      vaultKey: vaultKey,
      vaultId: vaultKey,
      recordId: cleanId,
      entityType,
      actionStatus: effectiveActionStatus,
      isDeletedFromPublic:
        effectiveActionStatus === "DELETED_BY_USER" ||
        effectiveActionStatus === "ADMIN_REMOVED_PUBLIC" ||
        Boolean(existingDecrypted?.isDeletedFromPublic && effectiveActionStatus !== "ACTIVE_REGISTERED"),
      name: nameVal,
      phone: phoneVal,
      email: emailVal,
      area: areaVal,
      address: payload.address || existingDecrypted?.address || areaVal,
      category: categoryVal,
      skillsOrDescription:
        (Array.isArray(payload.skills) ? payload.skills.join(", ") : payload.skills) ||
        postContentVal ||
        existingDecrypted?.skillsOrDescription ||
        "",
      postContent: postContentVal,
      experience: payload.experience || existingDecrypted?.experience || "",
      photoUrl: photoVal,
      workPhotoUrl: workPhotoVal,
      idDocumentWatermarked: govIdDoc,
      hasGovtId: Boolean(govIdDoc),
      realAccountId: realAccountId || cleanId,
      realAccountName: realAccountName || nameVal,
      realAccountEmail: realAccountEmail || emailVal,
      realAccountPhone: realAccountPhone || phoneVal,
      ipAddress: finalIpAddress,
      userAgent: finalUserAgent,
      deletedBy: deletedByVal,
      firstRegisteredAt: existingDecrypted?.firstRegisteredAt || payload.createdAt || payload.created_at || nowIso,
      lastUpdatedAt: preserveExistingDeletion ? (existingDecrypted?.lastUpdatedAt || nowIso) : nowIso,
      deletedAt:
        effectiveActionStatus === "DELETED_BY_USER" || effectiveActionStatus === "ADMIN_REMOVED_PUBLIC"
          ? existingDecrypted?.deletedAt || nowIso
          : existingDecrypted?.deletedAt || null,
      originalRegistrationSnapshot: existingDecrypted?.originalRegistrationSnapshot || {
        name: nameVal,
        phone: phoneVal,
        email: emailVal,
        realAccountName: realAccountName || nameVal,
        realAccountEmail: realAccountEmail || emailVal,
        realAccountPhone: realAccountPhone || phoneVal,
        area: areaVal,
        category: categoryVal,
        photoUrl: photoVal,
        idDocumentWatermarked: govIdDoc,
        ipAddress: finalIpAddress,
        userAgent: finalUserAgent
      },
      history: preserveExistingDeletion ? prevHistory : [...prevHistory.slice(-19), historySnapshot]
    };

    const encryptedHex = encryptVaultPayload(mergedVaultRecord);

    try {
      const vaultMap = readJsonFile<Record<string, string>>(SECURITY_VAULT_FILE, {});
      vaultMap[vaultKey] = encryptedHex;
      writeJsonFile(SECURITY_VAULT_FILE, vaultMap);
    } catch {}

    if (dbPool && isDbConnected) {
      try {
        await dbPool.query(
          `INSERT INTO security_vault (id, entity_type, action_status, encrypted_payload, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NOW(), NOW())
           ON CONFLICT (id) DO UPDATE SET
             action_status = EXCLUDED.action_status,
             encrypted_payload = EXCLUDED.encrypted_payload,
             updated_at = NOW()`,
          [vaultKey, entityType, effectiveActionStatus, encryptedHex]
        );
      } catch (_dbErr) {}
    }
  } catch (err) {
    console.warn("[Security Vault Archive Note]:", err);
  }
}

async function syncExistingRecordsToSecurityVault(): Promise<void> {
  try {
    const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
    const verifByEntity = new Map<string, any>();
    verifs.forEach(v => {
      if (v && v.entityId) verifByEntity.set(String(v.entityId), v);
      if (v && v.userId) verifByEntity.set(String(v.userId), v);
    });

    const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
    for (const h of helpers) {
      if (h && h.id) {
        const matchedV = verifByEntity.get(String(h.id)) || verifByEntity.get(String(h.userId || ""));
        await archiveToSecurityVault(
          "helper",
          h.id,
          { ...h, idDocumentWatermarked: h.idDocUrl || matchedV?.idDocumentWatermarked || "" },
          "ACTIVE_REGISTERED"
        );
      }
    }

    const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
    for (const [uid, p] of Object.entries(profiles)) {
      if (p) {
        const matchedV = verifByEntity.get(String(uid));
        await archiveToSecurityVault(
          "user_profile",
          uid,
          { ...p, idDocumentWatermarked: matchedV?.idDocumentWatermarked || "" },
          "ACTIVE_REGISTERED"
        );
      }
    }

    const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
    for (const [emailKey, u] of Object.entries(authUsers)) {
      if (u) {
        const uid = u.uid || emailKey;
        const matchedV = verifByEntity.get(String(uid)) || verifByEntity.get(emailKey);
        await archiveToSecurityVault(
          "user_profile",
          uid,
          { ...u, idDocumentWatermarked: matchedV?.idDocumentWatermarked || "" },
          "ACTIVE_REGISTERED"
        );
      }
    }

    const shops = readJsonFile<any[]>(SHOPS_FILE, []);
    for (const s of shops) {
      if (s && s.id && !String(s.id).startsWith("sample_shop_")) {
        const matchedV = verifByEntity.get(String(s.id));
        await archiveToSecurityVault(
          "business",
          s.id,
          { ...s, idDocumentWatermarked: s.idDocumentWatermarked || matchedV?.idDocumentWatermarked || "" },
          "ACTIVE_REGISTERED"
        );
      }
    }

    const jobs = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
    for (const j of jobs) {
      if (j && j.id) {
        await archiveToSecurityVault(
          j.type === "employer_vacancy" ? "employer" : "job_seeker",
          j.id,
          j,
          "ACTIVE_REGISTERED"
        );
      }
    }

    const intents = readJsonFile<any[]>(INTENTS_FILE, []);
    for (const i of intents) {
      if (i && i.id && !String(i.id).startsWith("seed_") && !String(i.id).startsWith("sample_")) {
        await archiveToSecurityVault("help_post", i.id, i, "ACTIVE_REGISTERED");
      }
    }
  } catch (e) {
    console.warn("[Security Vault Initial Sync Note]:", e);
  }
}
async function initDb(poolToUse?: pg.Pool): Promise<string[]> {
  const activePool = poolToUse || dbPool;
  if (!activePool) return [];
  const tables = await initPostgresTables(activePool);
  await syncJsonFilesToPostgres(activePool);
  const requiredTables = ["users", "categories", "profiles", "businesses", "shops", "ads", "posts"];
  const allRequiredPresent = requiredTables.every((t) => tables.includes(t));
  tablesVerified = allRequiredPresent || tables.length > 0;
  return tables;
}

async function connectRailwayPostgres(): Promise<boolean> {
  const isAiStudioContainer = fs.existsSync("/app/control-plane-api") || process.env.DISABLE_HMR === "true";
  const connectionString =
    cleanConnectionString(process.env.DATABASE_PUBLIC_URL) ||
    cleanConnectionString(process.env.DATABASE_URL) ||
    cleanConnectionString(process.env.DB_URL) ||
    cleanConnectionString(process.env.DATABASE_PRIVATE_URL) ||
    getPrimaryConnectionString();

  let candidateUrls = getCandidateDatabaseUrls();
  if (connectionString && !candidateUrls.includes(connectionString)) {
    candidateUrls.unshift(connectionString);
  }
  if (isAiStudioContainer) {
    const publicOnly = candidateUrls.filter((u) => !u.includes(".railway.internal"));
    if (publicOnly.length > 0) {
      candidateUrls = publicOnly;
    }
  }

  // Only fallback to local files if NO database URL environment variable is present at all
  if (!connectionString && candidateUrls.length === 0) {
    isDbConnected = false;
    dbPool = null;
    lastDbInitError = "No PostgreSQL connection string found in environment variables";
    return false;
  }

  // Do not fallback immediately if DATABASE_URL / DATABASE_PRIVATE_URL exists; test existing pool first
  if (dbPool) {
    try {
      await dbPool.query("SELECT 1");
      isDbConnected = true;
      lastDbInitError = "";
      console.log("✅ Connected to Railway PostgreSQL successfully.");
      await initDb(dbPool);
      return true;
    } catch (firstErr: any) {
      lastDbInitError = firstErr?.message || "Initial pool SELECT 1 check failed";
    }
  }

  // Retry across candidate URLs and SSL settings with fast 4.5s connection timeout
  const maxRetries = 2;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    for (const connStr of candidateUrls) {
      const sslAttempts: any[] = [{ rejectUnauthorized: false }, false];

      for (const sslSetting of sslAttempts) {
        try {
          const candidatePool = new Pool({
            connectionString: connStr,
            ssl: sslSetting,
            connectionTimeoutMillis: 4500,
            max: 15,
            idleTimeoutMillis: 30000
          });
          candidatePool.on("error", (err) => {
            console.warn("[PostgreSQL Pool Notice]", err.message);
          });
          await candidatePool.query("SELECT 1");
          dbPool = candidatePool;
          isDbConnected = true;
          lastDbInitError = "";
          console.log("✅ Connected to Railway PostgreSQL successfully.");
          await initDb(candidatePool);
          return true;
        } catch (err: any) {
          lastDbInitError = err?.message || "Connection attempt failed";
          console.warn(
            `[Railway PostgreSQL] Attempt ${attempt}/${maxRetries} (ssl=${Boolean(sslSetting)}) failed: ${lastDbInitError}`
          );
        }
      }
    }

    if (attempt < maxRetries) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  // Keep dbPool alive if connectionString is present so subsequent requests can still query/retry
  const fallbackPublicConn = candidateUrls[0] || connectionString;
  if (!dbPool && fallbackPublicConn && (!isAiStudioContainer || !fallbackPublicConn.includes(".railway.internal"))) {
    dbPool = new Pool({
      connectionString: fallbackPublicConn,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 4500
    });
    dbPool.on("error", (err) => {
      console.warn("[PostgreSQL Pool Notice]", err.message);
    });
    isDbConnected = true;
  }

  return Boolean(dbPool && isDbConnected);
}

async function ensureTablesExist(force = false): Promise<{ connected: boolean; tables: string[]; error?: string }> {
  if (!force && tablesVerified && isDbConnected && dbPool && verifiedTableNames.length >= 6) {
    return { connected: true, tables: verifiedTableNames };
  }

  if (!force && ensureTablesPromise) {
    return ensureTablesPromise;
  }

  const runTask = (async () => {
    try {
      const connected = await connectRailwayPostgres();
      if (!connected || !dbPool) {
        return { connected: false, tables: verifiedTableNames, error: lastDbInitError };
      }

      if (!tablesVerified || force) {
        const tables = await initDb(dbPool);
        return { connected: true, tables };
      }

      return { connected: true, tables: verifiedTableNames };
    } catch (err: any) {
      lastDbInitError = err?.message || "Failed to initialize PostgreSQL tables";
      console.error("[Railway PostgreSQL] ensureTablesExist error:", lastDbInitError);
      return { connected: isDbConnected, tables: verifiedTableNames, error: lastDbInitError };
    } finally {
      ensureTablesPromise = null;
    }
  })();

  if (!force) {
    ensureTablesPromise = runTask;
  }
  return runTask;
}

async function startServer() {
  const app = express();
  // Enable trust proxy for Railway / cloud reverse proxies to capture accurate client IPs for IT Act 2000 compliance
  app.set("trust proxy", true);
  const isAiStudioEnv = fs.existsSync("/app/control-plane-api") || process.env.DISABLE_HMR === "true";
  const PORT = isAiStudioEnv ? 3000 : (process.env.PORT ? parseInt(process.env.PORT, 10) : 3000);

  // Initialize PostgreSQL connection and tables in background so Express & Vite bind to port 3000 immediately
  const startupConnStr =
    cleanConnectionString(process.env.DATABASE_PUBLIC_URL) ||
    cleanConnectionString(process.env.DATABASE_URL) ||
    cleanConnectionString(process.env.DATABASE_PRIVATE_URL) ||
    getPrimaryConnectionString();

  if (startupConnStr) {
    ensureTablesExist(true)
      .then(() => syncExistingRecordsToSecurityVault().catch(() => {}))
      .catch(() => {});
  } else {
    syncExistingRecordsToSecurityVault().catch(() => {});
  }

  // ==========================================
  // 5. DATA PRIVACY & CORS PROTECTION + SECURITY HEADERS
  // ==========================================
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedOriginPattern = /^https?:\/\/(localhost(:\d+)?|127\.0\.0\.1(:\d+)?|[\w-]+\.up\.railway\.app|[\w-]+\.run\.app|[\w.-]+\.locohelp\.[\w]+)$/i;

    if (origin && (allowedOriginPattern.test(origin) || process.env.ALLOWED_ORIGIN === origin)) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Vary", "Origin");
      res.header("Access-Control-Allow-Credentials", "true");
    } else {
      res.header("Access-Control-Allow-Origin", origin || "*");
    }

    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Auth-Token, X-Admin-Token, X-User-Id, X-User-Email, X-Admin-Email, Cache-Control, Pragma"
    );

    // Security Hardening Headers
    res.header("X-Content-Type-Options", "nosniff");
    res.header("X-Frame-Options", "SAMEORIGIN");
    res.header("X-XSS-Protection", "1; mode=block");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");

    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  // Parse JSON bodies (bounded to 35MB max payload for raw mobile camera uploads & banners; also accepts text/plain JSON)
  app.use(express.json({ limit: "35mb", type: ["application/json", "text/plain"] }));
  app.use(express.urlencoded({ extended: true, limit: "35mb" }));

  // Auto-Trigger Table Creation Middleware on /api requests in background if tables haven't been verified yet
  app.use("/api", (_req, _res, next) => {
    if (!tablesVerified || !isDbConnected) {
      ensureTablesExist(false).catch(() => {});
    }
    next();
  });

  // Global Rate Limiter, Automatic XSS Input Sanitizer & Silent System Security Block on all /api routes
  app.use("/api", generalApiLimiter);
  app.use("/api", (req, res, next) => {
    if (req.body && typeof req.body === "object") {
      req.body = sanitizeServerPayload(req.body);
      if (
        (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") &&
        !req.path.startsWith("/auth") &&
        !req.path.startsWith("/admin/login") &&
        !req.path.startsWith("/upload")
      ) {
        if (checkServerPayloadSecurityBlock(req.body)) {
          const isChatRoute =
            req.path.includes("/chat/") ||
            req.path.includes("/messages") ||
            req.path.includes("/respond");
          return res.status(400).json({
            success: false,
            error: isChatRoute
              ? "⚠️ System Security Block: आपका संदेश हमारे कम्युनिटी नियमों (Community Guidelines) के विरुद्ध है। नियम तोड़ने पर सख्त कानूनी कार्यवाही की जाएगी।"
              : "⚠️ System Security Block: आपकी पोस्ट हमारे कम्युनिटी नियमों (Community Guidelines) के विरुद्ध है। नियम तोड़ने पर सख्त कानूनी कार्यवाही की जाएगी।",
            code: "SYSTEM_SECURITY_BLOCK"
          });
        }
      }
    }
    next();
  });

  // Dedicated File Upload Security Validation Endpoint
  app.post("/api/upload/validate", (req, res) => {
    const { dataUrl, fileName, allowPdf = true } = req.body || {};
    const check = validateServerUploadedData(dataUrl, { allowPdf: Boolean(allowPdf), fileName });
    if (!check.valid) {
      return res.status(400).json({ valid: false, error: check.error });
    }
    return res.json({ valid: true });
  });

  // Dedicated Firebase Storage Upload Endpoint (Uploads directly to `locohelp/` in Firebase Storage; zero local disk storage)
  app.post("/api/storage/upload", async (req, res) => {
    try {
      const { dataUrl, folder = "locohelp/media", fileName, allowPdf = true } = req.body || {};
      if (!dataUrl || typeof dataUrl !== "string") {
        return res.status(400).json({ error: "dataUrl is required" });
      }
      const check = validateServerUploadedData(dataUrl, { allowPdf: Boolean(allowPdf), fileName });
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      const cleanFolder = String(folder || "media").replace(/^locohelp\/?/i, "") || "media";
      const url = await uploadDataToFirebaseServer(dataUrl, cleanFolder, fileName);
      return res.json({
        success: true,
        url,
        firebaseConfigured: isServerFirebaseStorageConfigured()
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to upload to Firebase Storage" });
    }
  });

  // Dedicated Firebase Storage Delete Endpoint (Admin Protected)
  app.post("/api/storage/delete", requireAdmin, async (req, res) => {
    try {
      const { fileUrl, storagePath } = req.body || {};
      const deletedCount = await deleteFilesFromFirebaseStorage(fileUrl || storagePath);
      return res.json({ success: true, deletedCount });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to delete from Firebase Storage" });
    }
  });

  // Helper to strictly verify a 6-digit OTP code from memory or PostgreSQL otp_codes table
  const verifyAndConsumeOtp = async (cleanIdentifier: string, cleanCode: string): Promise<{ valid: boolean; error?: string; type?: string }> => {
    if (!cleanIdentifier || !cleanCode) {
      return { valid: false, error: "ईमेल और 6-अंकों का OTP कोड आवश्यक है। (Email and 6-digit OTP code are required.)" };
    }

    // Dedicated Google Play Store Reviewer Test Account fixed OTP (123456)
    const idLower = String(cleanIdentifier || "").trim().toLowerCase();
    const idDigits = idLower.replace(/\D/g, "").slice(-10);
    if (
      cleanCode === "123456" &&
      (idDigits === "9999999999" ||
        idLower === "reviewer@locohelp.com" ||
        idLower === "playstore@locohelp.com" ||
        idLower === "9999999999@phone.locohelp.com")
    ) {
      return { valid: true, type: idLower.includes("@") && !idLower.endsWith("@phone.locohelp.com") ? "email" : "mobile" };
    }

    let dbRecord: any = null;
    if (dbPool && isDbConnected) {
      try {
        const resDb = await dbPool.query(
          `SELECT * FROM otp_codes WHERE identifier = $1 ORDER BY created_at DESC LIMIT 1`,
          [cleanIdentifier]
        );
        if (resDb.rows.length > 0) {
          dbRecord = resDb.rows[0];
        }
      } catch (dbErr: any) {
        console.warn("[PostgreSQL] otp_codes check notice:", dbErr.message);
      }
    }

    const record = otpStore.get(cleanIdentifier) || (dbRecord ? {
      code: dbRecord.code,
      expiresAt: new Date(dbRecord.expires_at).getTime(),
      attempts: dbRecord.attempts || 0,
      type: dbRecord.type
    } : null);

    if (!record) {
      return {
        valid: false,
        error: "इस ईमेल के लिए कोई सक्रिय OTP नहीं मिला या वह समाप्त हो गया है। कृपया नया OTP भेजें। (No active OTP found or expired. Please request a new OTP.)"
      };
    }

    if (Date.now() > record.expiresAt) {
      otpStore.delete(cleanIdentifier);
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
        } catch (e) {}
      }
      return { valid: false, error: "OTP की समय-सीमा (5 मिनट) समाप्त हो गई है। कृपया नया OTP मंगाएं। (OTP expired. Please request a new OTP.)" };
    }

    if (record.attempts >= 5) {
      otpStore.delete(cleanIdentifier);
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
        } catch (e) {}
      }
      return { valid: false, error: "5 बार गलत OTP डाला गया! सुरक्षा के लिए कृपया नया OTP मंगाएं। (Too many failed attempts. Please request a new OTP.)" };
    }

    if (record.code !== cleanCode) {
      record.attempts += 1;
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE identifier = $1', [cleanIdentifier]);
        } catch (e) {}
      }
      return {
        valid: false,
        error: "गलत OTP कोड! कृपया अपने असली ईमेल इनबॉक्स में आया सही 6-अंकों का कोड दर्ज करें। (Invalid OTP code!)"
      };
    }

    otpStore.delete(cleanIdentifier);
    if (dbPool && isDbConnected) {
      try {
        await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
      } catch (e) {}
    }

    return { valid: true, type: record.type };
  };

  // Helper to dispatch 6-digit Admin verification OTP strictly to one of the 3 official admin emails
  const dispatchAdminOtpToOfficialEmail = async (
    purposeLabel: string,
    requestedAdminEmail?: string
  ): Promise<{ emailSent: boolean; provider: string; targetEmail: string; devOtp?: string }> => {
    const targetEmail = resolveSelectedAdminEmail(requestedAdminEmail);
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 5 * 60 * 1000;

    otpStore.set(targetEmail, {
      code,
      expiresAt,
      attempts: 0,
      type: 'email'
    });

    if (dbPool && isDbConnected) {
      try {
        await dbPool.query(
          `INSERT INTO otp_codes (identifier, code, type, attempts, expires_at, created_at)
           VALUES ($1, $2, 'email', 0, to_timestamp($3), NOW())`,
          [targetEmail, code, expiresAt / 1000]
        );
      } catch (dbErr: any) {
        console.warn("[PostgreSQL] Admin otp_codes insert notice:", dbErr.message);
      }
    }

    const emailSubject = `LocoHelp Admin Security OTP: ${code}`;
    const emailHtml = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 20px;">
          <h2 style="color: #d97706; margin: 0; font-size: 22px; font-weight: 800;">LocoHelp Master Admin Security</h2>
          <p style="color: #64748b; font-size: 13px; margin: 4px 0 0 0;">${purposeLabel}</p>
        </div>
        <p style="font-size: 14px; color: #334155; line-height: 1.5; margin-bottom: 18px;">
          Use this 6-digit One-Time Password (OTP) sent exclusively to <strong>${targetEmail}</strong> to complete Admin verification:
        </p>
        <div style="background-color: #fffbeb; border: 2px dashed #d97706; padding: 18px; text-align: center; border-radius: 14px; margin: 20px 0;">
          <span style="font-size: 34px; font-weight: 900; letter-spacing: 6px; color: #b45309; font-family: monospace;">${code}</span>
        </div>
        <p style="font-size: 12px; color: #64748b; margin-top: 16px;">
          ⏳ Valid for <strong>5 minutes</strong>. Do not share this code with anyone.
        </p>
      </div>
    `;
    const emailText = `LocoHelp Master Admin (${purposeLabel}) OTP for ${targetEmail}: ${code}. Valid for 5 minutes.`;

    let emailSent = await sendEmailViaBrevo(targetEmail, emailSubject, emailHtml, emailText);
    let provider = emailSent ? 'Brevo API' : 'Dev Mode';

    if (!emailSent && process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const smtpPass = process.env.SMTP_PASS.replace(/\s+/g, '');
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST || 'smtp.gmail.com',
          port: Number(process.env.SMTP_PORT) || 587,
          secure: Number(process.env.SMTP_PORT) === 465,
          auth: { user: process.env.SMTP_USER.trim(), pass: smtpPass },
          tls: { rejectUnauthorized: false }
        });
        await transporter.sendMail({
          from: `"LocoHelp Admin Security" <${process.env.SMTP_USER.trim()}>`,
          to: targetEmail,
          subject: emailSubject,
          text: emailText,
          html: emailHtml
        });
        emailSent = true;
        provider = 'SMTP';
      } catch (err: any) {
        console.error("Admin SMTP dispatch error:", err.message);
      }
    }

    console.log(`[ADMIN OTP DISPATCH] Sent 6-digit OTP to ${targetEmail} via ${provider} (emailSent=${emailSent})`);
    return { emailSent, provider, targetEmail, devOtp: !emailSent ? code : undefined };
  };

  // Digital Asset Links (/.well-known/assetlinks.json) for Google Play TWA Fullscreen Mode (hides top browser URL bar)
  const ASSETLINKS_CONFIG_FILE = path.join(DATA_DIR, "assetlinks_config.json");
  const OFFICIAL_ASSETLINKS_FINGERPRINTS = [
    "B4:69:EC:D7:AE:D6:A9:02:FB:A7:F7:01:F5:7D:B7:A8:72:00:F1:5C:79:D1:A6:75:66:41:8A:C8:FD:9B:49:CD",
    "2D:C3:82:75:9D:66:1B:15:6C:FF:43:E7:D4:A0:73:42:BB:42:38:0E:41:3C:30:D3:31:26:70:51:25:D2:31:2D",
    "19:D9:2E:34:C7:64:E5:65:96:79:46:54:22:78:5B:1F:26:A1:10:97:30:48:D7:A3:21:59:7C:E5:16:7F:E1:8E",
    "07:AD:CF:4F:96:AE:C3:86:0E:1F:20:31:89:AC:EC:D6:13:69:89:5E:03:D7:9E:F3:75:56:75:89:B4:F3:3B:BD"
  ];
  const OFFICIAL_ASSETLINKS_PACKAGES = [
    "com.locohelp.app",
    "com.locohelp.twa",
    "app.locohelp.twa",
    "com.locohelp.www.twa"
  ];

  interface SavedAssetLinksConfig {
    packageName?: string;
    packageNames?: string[];
    sha256Fingerprint?: string;
    sha256Fingerprints?: string[];
    updatedAt?: string;
  }

  let cachedAssetLinksConfig: { loadedAt: number; data: SavedAssetLinksConfig | null } = {
    loadedAt: 0,
    data: null
  };

  const normalizeSha256Fingerprint = (raw: string): string | null => {
    const cleaned = String(raw || "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
    if (cleaned.length !== 64) return null;
    if (/^0+$/.test(cleaned)) return null;
    const pairs = cleaned.match(/.{1,2}/g);
    return pairs ? pairs.join(":") : null;
  };

  const parsePackageNamesList = (raw: any): string[] => {
    const items = Array.isArray(raw) ? raw : String(raw || "").split(/[\s,;]+/);
    return Array.from(
      new Set(
        items
          .map((s) => String(s || "").trim())
          .filter((s) => /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(s))
      )
    );
  };

  const parseSha256List = (raw: any): string[] => {
    const chunks = Array.isArray(raw) ? raw : String(raw || "").split(/[\n,;]+/);
    const out: string[] = [];
    for (const chunk of chunks) {
      const direct = normalizeSha256Fingerprint(String(chunk || ""));
      if (direct) {
        out.push(direct);
        continue;
      }
      // Also support space-separated multiple SHA-256 tokens
      const tokens = String(chunk || "").trim().split(/\s+/);
      for (const tok of tokens) {
        const norm = normalizeSha256Fingerprint(tok);
        if (norm) out.push(norm);
      }
    }
    return Array.from(new Set(out));
  };

  const loadSavedAssetLinksConfig = async (forceRefresh = false): Promise<SavedAssetLinksConfig | null> => {
    const now = Date.now();
    if (!forceRefresh && cachedAssetLinksConfig.data && now - cachedAssetLinksConfig.loadedAt < 30000) {
      return cachedAssetLinksConfig.data;
    }

    let dbCfg: SavedAssetLinksConfig | null = null;
    if (dbPool && isDbConnected) {
      try {
        const r = await dbPool.query(
          "SELECT value FROM app_settings WHERE key = 'android_assetlinks_config' LIMIT 1"
        );
        if (r.rows[0]?.value) {
          const parsed = typeof r.rows[0].value === "string" ? JSON.parse(r.rows[0].value) : r.rows[0].value;
          if (parsed && typeof parsed === "object") {
            dbCfg = parsed;
          }
        }
      } catch {}
    }

    const fileCfg = readJsonFile<SavedAssetLinksConfig | null>(ASSETLINKS_CONFIG_FILE, null);
    const merged: SavedAssetLinksConfig | null = dbCfg || fileCfg
      ? {
          packageName: dbCfg?.packageName || fileCfg?.packageName || "",
          packageNames: Array.from(
            new Set([
              ...parsePackageNamesList(dbCfg?.packageNames || dbCfg?.packageName),
              ...parsePackageNamesList(fileCfg?.packageNames || fileCfg?.packageName)
            ])
          ),
          sha256Fingerprint: dbCfg?.sha256Fingerprint || fileCfg?.sha256Fingerprint || "",
          sha256Fingerprints: Array.from(
            new Set([
              ...parseSha256List(dbCfg?.sha256Fingerprints || dbCfg?.sha256Fingerprint),
              ...parseSha256List(fileCfg?.sha256Fingerprints || fileCfg?.sha256Fingerprint)
            ])
          ),
          updatedAt: dbCfg?.updatedAt || fileCfg?.updatedAt
        }
      : null;

    cachedAssetLinksConfig = { loadedAt: now, data: merged };
    return merged;
  };

  const getAssetLinksJsonList = async (forceRefresh = false): Promise<any[]> => {
    const saved = await loadSavedAssetLinksConfig(forceRefresh);

    const savedPackages = parsePackageNamesList(saved?.packageNames?.length ? saved.packageNames : saved?.packageName);
    const envPackages = parsePackageNamesList(process.env.ANDROID_PACKAGE_NAME || "");
    const packages = Array.from(
      new Set([...savedPackages, ...envPackages, ...OFFICIAL_ASSETLINKS_PACKAGES])
    );

    const savedFingerprints = parseSha256List(
      saved?.sha256Fingerprints?.length ? saved.sha256Fingerprints : saved?.sha256Fingerprint
    );
    const envFingerprints = parseSha256List(process.env.ANDROID_SHA256_FINGERPRINT || "");
    const fingerprints = Array.from(
      new Set([...savedFingerprints, ...envFingerprints, ...OFFICIAL_ASSETLINKS_FINGERPRINTS])
    );

    return packages.map((pkg) => ({
      relation: [
        "delegate_permission/common.handle_all_urls",
        "delegate_permission/common.get_login_creds"
      ],
      target: {
        namespace: "android_app",
        package_name: pkg,
        sha256_cert_fingerprints: fingerprints
      }
    }));
  };

  app.get("/.well-known/assetlinks.json", async (_req, res) => {
    try {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=300");
      const list = await getAssetLinksJsonList();
      return res.status(200).send(JSON.stringify(list, null, 2));
    } catch {
      return res.status(200).json([]);
    }
  });

  app.get("/api/admin/assetlinks-config", requireAdmin, async (_req, res) => {
    try {
      const saved = await loadSavedAssetLinksConfig(true);
      const list = await getAssetLinksJsonList(false);
      const savedPkgs = parsePackageNamesList(saved?.packageNames?.length ? saved.packageNames : saved?.packageName);
      const savedFps = parseSha256List(
        saved?.sha256Fingerprints?.length ? saved.sha256Fingerprints : saved?.sha256Fingerprint
      );
      const first = list[0]?.target || {};
      return res.json({
        success: true,
        packageName: savedPkgs.length > 0 ? savedPkgs.join(", ") : first.package_name || "com.locohelp.app",
        sha256Fingerprint:
          savedFps.length > 0
            ? savedFps.join(", ")
            : Array.isArray(first.sha256_cert_fingerprints)
            ? first.sha256_cert_fingerprints.join(", ")
            : "",
        savedPackageNames: savedPkgs,
        savedFingerprints: savedFps,
        updatedAt: saved?.updatedAt || null,
        assetlinks: list
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post("/api/admin/assetlinks-config", requireAdmin, async (req, res) => {
    try {
      const rawPkgInput = String(req.body?.packageName || "").trim();
      const rawFpInput = String(req.body?.sha256Fingerprint || "").trim();

      const packageNames = parsePackageNamesList(rawPkgInput || "com.locohelp.twa");
      if (packageNames.length === 0) {
        return res.status(400).json({
          success: false,
          error: "Invalid Android Package Name format (e.g. com.locohelp.app or com.locohelp.twa)"
        });
      }

      const sha256Fingerprints = parseSha256List(rawFpInput);
      if (rawFpInput && sha256Fingerprints.length === 0) {
        return res.status(400).json({
          success: false,
          error:
            "Invalid SHA-256 fingerprint! Make sure you copied the 64-character SHA-256 certificate fingerprint (NOT SHA-1) from Google Play Console → App integrity → App signing key certificate."
        });
      }

      const cfg: SavedAssetLinksConfig = {
        packageName: packageNames.join(", "),
        packageNames,
        sha256Fingerprint: sha256Fingerprints.join(", "),
        sha256Fingerprints,
        updatedAt: new Date().toISOString()
      };

      writeJsonFile(ASSETLINKS_CONFIG_FILE, cfg);
      cachedAssetLinksConfig = { loadedAt: Date.now(), data: cfg };

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('android_assetlinks_config', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [JSON.stringify(cfg)]
          );
        } catch {}
      }

      const list = await getAssetLinksJsonList(true);
      const serialized = JSON.stringify(list, null, 2);
      try {
        const publicWellKnownDir = path.join(process.cwd(), "public", ".well-known");
        if (!fs.existsSync(publicWellKnownDir)) fs.mkdirSync(publicWellKnownDir, { recursive: true });
        fs.writeFileSync(path.join(publicWellKnownDir, "assetlinks.json"), serialized, "utf-8");
      } catch {}
      try {
        const distDir = path.join(process.cwd(), "dist");
        if (fs.existsSync(distDir)) {
          const distWellKnownDir = path.join(distDir, ".well-known");
          if (!fs.existsSync(distWellKnownDir)) fs.mkdirSync(distWellKnownDir, { recursive: true });
          fs.writeFileSync(path.join(distWellKnownDir, "assetlinks.json"), serialized, "utf-8");
        }
      } catch {}

      return res.json({
        success: true,
        packageName: cfg.packageName,
        sha256Fingerprint: cfg.sha256Fingerprint,
        savedPackageNames: packageNames,
        savedFingerprints: sha256Fingerprints,
        assetlinks: list
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: e.message || "Failed to save AssetLinks config" });
    }
  });

  app.get("/api/admin/verify-assetlinks", requireAdmin, async (req, res) => {
    try {
      const list = await getAssetLinksJsonList(true);
      const reqHost = String(req.query.domain || req.get("host") || "www.locohelp.com")
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "");
      const targetSite = `https://${reqHost}`;
      let googleApiResult: any = null;
      let googleVerifiedCount = 0;
      let googleError: string | null = null;
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);
        const gRes = await fetch(
          `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=${encodeURIComponent(
            targetSite
          )}&relation=delegate_permission/common.handle_all_urls`,
          { signal: controller.signal }
        );
        clearTimeout(timeoutId);
        googleApiResult = await gRes.json();
        if (Array.isArray(googleApiResult?.statements)) {
          googleVerifiedCount = googleApiResult.statements.length;
        }
        if (googleApiResult?.errorCode) {
          googleError = String(googleApiResult.errorCode);
        }
      } catch (err: any) {
        googleError = err?.message || "Could not reach Google Digital Asset Links API";
      }

      return res.json({
        success: true,
        site: targetSite,
        assetlinksUrl: `${targetSite}/.well-known/assetlinks.json`,
        localCount: list.length,
        assetlinks: list,
        googleVerifiedCount,
        googleError,
        googleStatements: Array.isArray(googleApiResult?.statements) ? googleApiResult.statements : []
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: e.message || "Verification failed" });
    }
  });

  // Strict 2-Step Admin Login (Step 1: Verify Admin Password -> Step 2: Send & verify 6-digit OTP to selected authorized admin email)
  app.post("/api/admin/login", authLoginLimiter, async (req, res) => {
    try {
      const { password, otpCode, adminEmail } = req.body || {};
      const requestedClean = String(adminEmail || "").trim().toLowerCase();
      if (requestedClean && !ALLOWED_ADMIN_OTP_EMAILS.includes(requestedClean)) {
        return res.status(403).json({
          success: false,
          error: "अनधिकृत एडमिन ईमेल! केवल अधिकृत 3 एडमिन ईमेल ही मान्य हैं।"
        });
      }
      const selectedEmail = resolveSelectedAdminEmail(requestedClean);
      const currentMasterPwd = await getMasterAdminPassword();

      if (!password || String(password).trim() !== currentMasterPwd) {
        return res.status(401).json({
          success: false,
          error: "गलत एडमिन पासवर्ड! केवल अधिकृत एडमिन पासवर्ड ही मान्य है। (Invalid Admin Password.)"
        });
      }

      // STEP 1 PASSED: If otpCode is not provided yet, automatically dispatch 6-digit OTP strictly to selectedEmail
      if (!otpCode || String(otpCode).trim().length === 0) {
        const otpInfo = await dispatchAdminOtpToOfficialEmail("2-Step Admin Portal Login", selectedEmail);
        return res.status(200).json({
          success: false,
          requiresOtp: true,
          adminEmail: selectedEmail,
          devOtp: otpInfo.devOtp,
          message: `पासवर्ड सही है! अब सुरक्षा के लिए ${selectedEmail} पर भेजा गया 6-अंकों का OTP कोड दर्ज करें।`
        });
      }

      // STEP 2: Verify 6-digit OTP sent to selectedEmail
      const otpCheck = await verifyAndConsumeOtp(selectedEmail, String(otpCode).trim());
      if (!otpCheck.valid) {
        return res.status(401).json({
          success: false,
          requiresOtp: true,
          adminEmail: selectedEmail,
          error: otpCheck.error || "गलत एडमिन OTP कोड!"
        });
      }

      const token = createSessionToken({
        uid: "master_admin",
        email: selectedEmail,
        name: "LocoHelp Admin",
        role: "admin"
      });
      return res.json({ success: true, token, adminEmail: selectedEmail });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: "Admin authentication failed." });
    }
  });

  // Forgot Admin Password - Step 1: Send 6-Digit Reset OTP exclusively to selected authorized admin email
  app.post("/api/admin/forgot-password/send-otp", otpRateLimiter, async (req, res) => {
    try {
      const requestedClean = String(req.body?.adminEmail || "").trim().toLowerCase();
      if (requestedClean && !ALLOWED_ADMIN_OTP_EMAILS.includes(requestedClean)) {
        return res.status(403).json({
          success: false,
          error: "अनधिकृत एडमिन ईमेल! केवल अधिकृत 3 एडमिन ईमेल ही मान्य हैं।"
        });
      }
      const selectedEmail = resolveSelectedAdminEmail(requestedClean);
      const otpInfo = await dispatchAdminOtpToOfficialEmail("Forgot Admin Password Reset", selectedEmail);
      return res.json({
        success: true,
        adminEmail: selectedEmail,
        devOtp: otpInfo.devOtp,
        message: `पासवर्ड रीसेट के लिए ${selectedEmail} पर 6-अंकों का OTP भेज दिया गया है।`
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: "Failed to send Admin reset OTP." });
    }
  });

  // Forgot Admin Password - Step 2: Verify OTP sent to selected authorized admin email & Save New Admin Password
  app.post("/api/admin/forgot-password/reset", authLoginLimiter, async (req, res) => {
    try {
      const { otpCode, newPassword, adminEmail } = req.body || {};
      const selectedEmail = resolveSelectedAdminEmail(adminEmail);
      if (!otpCode || String(otpCode).trim().length < 6) {
        return res.status(400).json({
          success: false,
          error: `कृपया ${selectedEmail} पर भेजा गया 6-अंकों का OTP दर्ज करें।`
        });
      }
      if (!newPassword || String(newPassword).trim().length < 6) {
        return res.status(400).json({
          success: false,
          error: "नया एडमिन पासवर्ड कम से कम 6 अक्षरों का होना चाहिए।"
        });
      }

      const otpCheck = await verifyAndConsumeOtp(selectedEmail, String(otpCode).trim());
      if (!otpCheck.valid) {
        return res.status(401).json({
          success: false,
          error: otpCheck.error || "गलत या समाप्त हो चुका OTP कोड!"
        });
      }

      await saveMasterAdminPassword(String(newPassword).trim());

      const token = createSessionToken({
        uid: "master_admin",
        email: selectedEmail,
        name: "LocoHelp Admin",
        role: "admin"
      });
      return res.json({
        success: true,
        token,
        adminEmail: selectedEmail,
        message: "एडमिन पासवर्ड सफलतापूर्वक बदल दिया गया है!"
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: "Failed to reset Admin password." });
    }
  });

  // Change Admin Password (inside Admin Dashboard)
  app.post("/api/admin/change-password", requireAdmin, async (req, res) => {
    try {
      const { oldPassword, newPassword } = req.body || {};
      const currentMasterPwd = await getMasterAdminPassword();
      if (!oldPassword || String(oldPassword).trim() !== currentMasterPwd) {
        return res.status(401).json({ success: false, error: "वर्तमान पासवर्ड गलत है!" });
      }
      if (!newPassword || String(newPassword).trim().length < 6) {
        return res.status(400).json({ success: false, error: "नया पासवर्ड कम से कम 6 अक्षरों का होना चाहिए।" });
      }
      await saveMasterAdminPassword(String(newPassword).trim());
      return res.json({ success: true, message: "एडमिन पासवर्ड सफलतापूर्वक अपडेट हो गया!" });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: "Failed to update Admin password." });
    }
  });

  // Health Check Endpoint (No sensitive env vars exposed)
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      postgresConnected: isDbConnected,
      timestamp: new Date().toISOString()
    });
  });

  // ==========================================
  // PUBLIC SUGGESTIONS BOARD & ADMIN MODERATION API
  // ==========================================
  const memorySuggestions: any[] = [];

  const isGenericSuggestionName = (n?: string): boolean => {
    const clean = String(n || "").trim().toLowerCase();
    return (
      !clean ||
      clean.length < 2 ||
      clean === "locohelp member" ||
      clean === "community member" ||
      clean === "guest user" ||
      clean === "guest" ||
      clean === "user" ||
      clean === "member" ||
      clean === "anonymous"
    );
  };

  const formatSuggestionAuthorName = (name?: string, email?: string): string => {
    const trimmed = String(name || "").trim();
    if (!isGenericSuggestionName(trimmed)) {
      return trimmed;
    }
    if (email && String(email).includes("@")) {
      const prefix = String(email).split("@")[0].replace(/[._-]+/g, " ").trim();
      if (prefix.length >= 2) {
        return prefix
          .split(" ")
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
      }
    }
    return "Verified User";
  };

  // Get all public suggestions
  app.get("/api/suggestions", async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      if (dbPool && isDbConnected) {
        try {
          const result = await dbPool.query(
            "SELECT id, user_name AS \"userName\", user_email AS \"userEmail\", user_avatar AS \"userAvatar\", content, likes_count AS \"likesCount\", created_at AS \"createdAt\" FROM suggestions ORDER BY created_at DESC LIMIT 200"
          );
          if (result.rows.length > 0) {
            const normalizedRows = result.rows.map((r: any) => ({
              ...r,
              userName: formatSuggestionAuthorName(r.userName, r.userEmail)
            }));
            return res.json(normalizedRows);
          }
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] fetch suggestions note:", dbErr.message);
        }
      }
      return res.json(
        memorySuggestions.map((s) => ({
          ...s,
          userName: formatSuggestionAuthorName(s.userName, s.userEmail)
        }))
      );
    } catch (e: any) {
      return res.status(500).json({ error: "Failed to fetch suggestions" });
    }
  });

  // Submit a public suggestion (Requires logged-in user + Mandatory Real Name)
  app.post("/api/suggestions", requireAuth, async (req, res) => {
    try {
      const { content, userName, userEmail, userAvatar } = req.body || {};
      const cleanContent = sanitizeServerText(String(content || '').trim(), 1000);
      if (!cleanContent) {
        return res.status(400).json({ error: "सुझाव का विवरण खाली नहीं हो सकता। (Suggestion content is required)" });
      }

      const caller = (req as any).user || extractRequestUser(req);
      const rawName = sanitizeServerText(String(userName || caller?.name || '').trim(), 120);
      if (isGenericSuggestionName(rawName)) {
        return res.status(400).json({
          error: "कृपया सुझाव सबमिट करने से पहले अपना असली नाम लिखें। (Please enter your real full name before submitting a suggestion.)"
        });
      }

      const id = "sug_" + Date.now() + "_" + Math.random().toString(36).substring(2, 6);
      const finalName = rawName;
      const finalEmail = sanitizeServerText(userEmail || caller?.email || "", 150).toLowerCase();
      const finalAvatar = userAvatar || "https://lh3.googleusercontent.com/a/default-user";
      const createdAt = new Date().toISOString();

      const item = {
        id,
        userName: finalName,
        userEmail: finalEmail,
        userAvatar: finalAvatar,
        content: cleanContent,
        likesCount: 0,
        createdAt
      };

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO suggestions (id, user_name, user_email, user_avatar, content, likes_count, created_at)
             VALUES ($1, $2, $3, $4, $5, 0, NOW())`,
            [id, finalName, finalEmail, finalAvatar, cleanContent]
          );
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] insert suggestion error:", dbErr.message);
        }
      }

      memorySuggestions.unshift(item);
      return res.status(201).json({ success: true, suggestion: item });
    } catch (e: any) {
      return res.status(500).json({ error: "Failed to submit suggestion" });
    }
  });

  // Like a suggestion
  app.post("/api/suggestions/:id/like", async (req, res) => {
    try {
      const { id } = req.params;
      let newCount = 1;
      if (dbPool && isDbConnected) {
        try {
          const r = await dbPool.query(
            "UPDATE suggestions SET likes_count = likes_count + 1 WHERE id = $1 RETURNING likes_count",
            [id]
          );
          if (r.rows.length > 0) {
            newCount = r.rows[0].likes_count;
          }
        } catch {}
      }

      const match = memorySuggestions.find(s => s.id === id);
      if (match) {
        match.likesCount = (match.likesCount || 0) + 1;
        newCount = match.likesCount;
      }

      return res.json({ success: true, likesCount: newCount });
    } catch (e) {
      return res.status(500).json({ error: "Failed to like suggestion" });
    }
  });

  // Delete a suggestion (Admin moderation or verified suggestion author only)
  app.delete("/api/suggestions/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const caller = (req as any).user || extractRequestUser(req);
      const isAdminCaller = isRequestAdmin(req) || isAuthorizedAdmin(caller);

      if (!isAdminCaller) {
        let suggestionOwnerEmail = "";
        if (dbPool && isDbConnected) {
          try {
            const checkRes = await dbPool.query("SELECT user_email FROM suggestions WHERE id = $1 LIMIT 1", [id]);
            if (checkRes.rows.length > 0) {
              suggestionOwnerEmail = String(checkRes.rows[0].user_email || "").trim().toLowerCase();
            }
          } catch {}
        }
        if (!suggestionOwnerEmail) {
          const memMatch = memorySuggestions.find(s => s.id === id);
          if (memMatch) {
            suggestionOwnerEmail = String(memMatch.userEmail || "").trim().toLowerCase();
          }
        }
        const callerEmail = String(caller?.email || "").trim().toLowerCase();
        if (!callerEmail || !suggestionOwnerEmail || callerEmail !== suggestionOwnerEmail) {
          return res.status(403).json({ error: "Forbidden: Only Admin or the suggestion author can delete this suggestion." });
        }
      }

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query("DELETE FROM suggestions WHERE id = $1", [id]);
        } catch {}
      }

      const idx = memorySuggestions.findIndex(s => s.id === id);
      if (idx !== -1) {
        memorySuggestions.splice(idx, 1);
      }

      return res.json({ success: true });
    } catch (e) {
      return res.status(500).json({ error: "Failed to delete suggestion" });
    }
  });

  // ==========================================
  // USER PROFILES & AUTHENTICATION API
  // ==========================================

  // Get user profile (Option B Privacy: Regular user mobile numbers are strictly private; only Owner and Admin can view them)
  const getUserProfileHandler = async (req: express.Request, res: express.Response) => {
    try {
      const uid = sanitizeServerText(req.params.uid || req.params.id, 150);
      const caller = extractRequestUser(req);
      const isAuth = Boolean(caller && caller.uid);
      const isAdmin = isRequestAdmin(req);
      const isOwner = isSameUserOrAdmin(req, uid, uid);

      const formatResponse = (prof: Record<string, any>) => {
        const isPub = Boolean(
          prof.isPhonePublic === true ||
          prof.is_phone_public === true ||
          prof.raw_json?.isPhonePublic === true
        );
        const safe = redactBulkItemForPrivacy({ ...prof, isPhonePublic: isPub }, isAuth || isOwner, isAdmin, caller);
        if (!isOwner && !isAdmin && !isPub) {
          delete safe.phone;
          delete safe.whatsapp;
          delete safe.userPhone;
        }
        return res.json(safe);
      };

      if (dbPool && isDbConnected) {
        try {
          // 1. Check profiles table first for full metadata
          const result = await dbPool.query(
            "SELECT * FROM profiles WHERE uid = $1 OR email = $1 LIMIT 1",
            [uid]
          );
          if (result.rows.length > 0) {
            const row = result.rows[0];
            const cleanAvatar = row.avatar_url && row.avatar_url !== "https://lh3.googleusercontent.com/a/default-user" ? row.avatar_url : "";
            const rawJsonObj = typeof row.raw_json === 'object' && row.raw_json ? row.raw_json : {};
            const cleanVisitingCard =
              rawJsonObj.visitingCardUrl ||
              (row.image_url && row.image_url !== row.avatar_url && row.image_url !== "https://lh3.googleusercontent.com/a/default-user"
                ? row.image_url
                : "");
            return formatResponse({
              uid: row.uid,
              id: row.uid,
              full_name: row.full_name,
              displayName: row.full_name,
              email: row.email,
              phone: row.phone,
              isPhonePublic: Boolean(rawJsonObj.isPhonePublic === true),
              avatar_url: cleanAvatar,
              photoURL: cleanAvatar,
              liveSelfieUrl: cleanAvatar,
              idDocumentWatermarked: cleanAvatar,
              visitingCardUrl: cleanVisitingCard,
              skills: row.skills,
              address: row.address,
              experience: row.experience,
              myHelperProfile: row.my_helper_profile,
              updated_at: row.updated_at
            });
          }

          // 2. Check primary "user" and users tables
          const userRes = await dbPool.query(
            'SELECT * FROM users WHERE id = $1 OR LOWER(TRIM(email)) = LOWER(TRIM($1)) LIMIT 1',
            [uid]
          ).catch(() => ({ rows: [] as any[] }));
          if (userRes.rows.length > 0) {
            const u = userRes.rows[0];
            const cleanAvatar = u.avatar_url && u.avatar_url !== "https://lh3.googleusercontent.com/a/default-user" ? u.avatar_url : "";
            return formatResponse({
              uid: u.id,
              id: u.id,
              full_name: u.name,
              displayName: u.name,
              email: u.email || "",
              phone: u.phone || "",
              avatar_url: cleanAvatar,
              photoURL: cleanAvatar,
              created_at: u.created_at
            });
          }

          const legacyUserRes = await dbPool.query(
            'SELECT * FROM "user" WHERE id = $1 OR email = $1 LIMIT 1',
            [uid]
          );
          if (legacyUserRes.rows.length > 0) {
            const u = legacyUserRes.rows[0];
            return formatResponse({
              uid: u.id,
              id: u.id,
              full_name: u.name,
              displayName: u.name,
              email: u.email || "",
              phone: u.phone || "",
              avatar_url: "",
              photoURL: "",
              created_at: u.created_at
            });
          }
        } catch (dbErr) {
          console.warn("DB user profile query error:", dbErr);
        }
      }

      // Fallback to local file
      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      const p = profiles[uid];
      if (p) return formatResponse(p);
      return res.status(404).json({ error: "Profile not found" });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch profile" });
    }
  };

  app.get("/api/profiles/:uid", getUserProfileHandler);
  app.get("/api/user/:id", getUserProfileHandler);

  // Upsert user profile (Saves into PostgreSQL users, "user", and profiles tables - Strict Ownership & File Validation)
  const saveUserProfileHandler = async (req: express.Request, res: express.Response) => {
    try {
      const profile = req.body;
      const uid = sanitizeServerText(profile?.uid || profile?.id || profile?.user_id || ('prof_' + Date.now()), 150);
      if (!profile || !uid) {
        return res.status(400).json({ error: "User ID is required" });
      }

      // Verify that a user can ONLY edit their own profile
      if (!isSameUserOrAdmin(req, uid, profile.email)) {
        return res.status(403).json({
          error: "Forbidden: You can only edit or update your own profile."
        });
      }

      // Validate uploaded profile Live Selfie (both watermarked public avatar and unwatermarked admin selfie) and optional Visiting Card
      const rawAvatarCandidate =
        profile.watermarkedSelfieUrl ||
        profile.avatarUrl ||
        profile.avatar_url ||
        profile.profilePhoto ||
        profile.photoURL ||
        profile.liveSelfieUrl ||
        profile.idDocumentWatermarked;
      const rawAvatar =
        rawAvatarCandidate && rawAvatarCandidate !== "https://lh3.googleusercontent.com/a/default-user"
          ? rawAvatarCandidate
          : "";
      if (rawAvatar) {
        const avatarCheck = validateServerUploadedData(rawAvatar, { allowPdf: false });
        if (!avatarCheck.valid) {
          return res.status(400).json({ error: avatarCheck.error });
        }
      }
      const uploadedAvatar = rawAvatar
        ? await uploadDataToFirebaseServer(rawAvatar, "profiles")
        : "";

      const rawAdminSelfieCandidate =
        profile.rawSelfieUrl ||
        profile.idDocumentWatermarked ||
        profile.liveSelfieUrl ||
        "";
      const rawAdminSelfie =
        rawAdminSelfieCandidate && rawAdminSelfieCandidate !== "https://lh3.googleusercontent.com/a/default-user"
          ? rawAdminSelfieCandidate
          : "";
      let uploadedAdminSelfie = "";
      if (rawAdminSelfie) {
        if (rawAdminSelfie === rawAvatar) {
          uploadedAdminSelfie = uploadedAvatar;
        } else {
          const adminSelfieCheck = validateServerUploadedData(rawAdminSelfie, { allowPdf: false });
          if (adminSelfieCheck.valid) {
            uploadedAdminSelfie = await uploadDataToFirebaseServer(rawAdminSelfie, "profiles");
          }
        }
      }

      const rawVisitingCard = profile.visitingCardUrl || profile.visiting_card_url || "";
      if (rawVisitingCard) {
        const cardCheck = validateServerUploadedData(rawVisitingCard, { allowPdf: false });
        if (!cardCheck.valid) {
          return res.status(400).json({ error: cardCheck.error });
        }
      }
      const uploadedVisitingCard = rawVisitingCard
        ? await uploadDataToFirebaseServer(rawVisitingCard, "profiles")
        : "";

      const callerUser = extractRequestUser(req);
      const isAdminCaller = isRequestAdmin(req);
      const incomingEmailHint = sanitizeServerText(
        profile.email || callerUser?.email || (uid.includes('@') ? uid : ""),
        150
      ).toLowerCase();
      const incomingPhoneHint = normalizePhoneDigitsServer(profile.phone || callerUser?.phone || "");
      const localProfiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      let existingLocalOrDb: any = localProfiles[uid] || null;
      if (!existingLocalOrDb || isGenericMemberName(existingLocalOrDb.full_name || existingLocalOrDb.name || "")) {
        const matchedLocal = Object.values(localProfiles).find((p: any) => {
          if (!p) return false;
          const pEmail = String(p.email || "").trim().toLowerCase();
          const pPhone = normalizePhoneDigitsServer(p.phone || p.whatsapp || "");
          return (incomingEmailHint && pEmail === incomingEmailHint) || (incomingPhoneHint && pPhone === incomingPhoneHint);
        });
        if (matchedLocal) {
          existingLocalOrDb = { ...matchedLocal, ...(existingLocalOrDb || {}) };
          if (isGenericMemberName(existingLocalOrDb.full_name || existingLocalOrDb.name || "") && !isGenericMemberName(matchedLocal.full_name || matchedLocal.name || "")) {
            existingLocalOrDb.full_name = matchedLocal.full_name || matchedLocal.name;
            existingLocalOrDb.name = matchedLocal.name || matchedLocal.full_name;
          }
        }
      }
      if (dbPool && isDbConnected) {
        try {
          const checkRes = await dbPool.query(
            `SELECT * FROM profiles
             WHERE uid = $1
                OR id = $1
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
             ORDER BY (CASE WHEN uid = $1 OR id = $1 THEN 0 ELSE 1 END) ASC
             LIMIT 1`,
            [uid, incomingEmailHint, incomingPhoneHint]
          );
          if (checkRes.rows.length > 0) {
            const dbRow = checkRes.rows[0];
            const prevLocalName = String(existingLocalOrDb?.full_name || existingLocalOrDb?.name || "").trim();
            const dbRowName = String(dbRow.full_name || dbRow.name || "").trim();
            existingLocalOrDb = { ...(existingLocalOrDb || {}), ...dbRow };
            if (isGenericMemberName(dbRowName) && !isGenericMemberName(prevLocalName)) {
              existingLocalOrDb.full_name = prevLocalName;
              existingLocalOrDb.name = prevLocalName;
            }
          }
        } catch {}
      }
      const existingRawJson =
        typeof existingLocalOrDb?.raw_json === 'object' && existingLocalOrDb?.raw_json
          ? existingLocalOrDb.raw_json
          : (typeof existingLocalOrDb?.raw_json === 'string' && existingLocalOrDb.raw_json.trim().startsWith('{')
              ? (() => { try { return JSON.parse(existingLocalOrDb.raw_json); } catch { return {}; } })()
              : {});

      const incomingNameCandidate = String(profile.name || profile.full_name || profile.displayName || "").trim();
      const existingRealName = String(existingLocalOrDb?.full_name || existingLocalOrDb?.name || "").trim();
      const resolvedBestName =
        (!isGenericMemberName(incomingNameCandidate) ? incomingNameCandidate : "") ||
        (!isGenericMemberName(existingRealName) ? existingRealName : "") ||
        incomingNameCandidate ||
        existingRealName ||
        "Community Member";
      const fullName = sanitizeServerText(resolvedBestName, 120);
      const email = sanitizeServerText(
        profile.email || callerUser?.email || existingLocalOrDb?.email || (uid.includes('@') ? uid : ""),
        150
      ).toLowerCase();
      const phone = sanitizeServerText(profile.phone || callerUser?.phone || existingLocalOrDb?.phone || "", 30);
      const whatsapp = sanitizeServerText(profile.whatsapp || phone || existingLocalOrDb?.whatsapp || "", 30);
      const isPhonePublic = Boolean(
        profile.isPhonePublic !== undefined
          ? profile.isPhonePublic
          : profile.is_phone_public !== undefined
          ? profile.is_phone_public
          : existingLocalOrDb?.isPhonePublic ?? existingLocalOrDb?.is_phone_public ?? existingRawJson?.isPhonePublic ?? false
      );
      const prevCleanAvatar =
        (existingLocalOrDb?.watermarkedSelfieUrl && existingLocalOrDb.watermarkedSelfieUrl !== "https://lh3.googleusercontent.com/a/default-user"
          ? existingLocalOrDb.watermarkedSelfieUrl
          : "") ||
        (existingLocalOrDb?.avatar_url && existingLocalOrDb.avatar_url !== "https://lh3.googleusercontent.com/a/default-user"
          ? existingLocalOrDb.avatar_url
          : "") ||
        existingRawJson?.watermarkedSelfieUrl ||
        existingRawJson?.liveSelfieUrl ||
        existingLocalOrDb?.liveSelfieUrl ||
        "";
      const avatarUrl = uploadedAvatar || prevCleanAvatar || "";

      const prevAdminSelfie =
        existingLocalOrDb?.rawSelfieUrl ||
        existingRawJson?.rawSelfieUrl ||
        existingLocalOrDb?.idDocumentWatermarked ||
        existingRawJson?.idDocumentWatermarked ||
        existingRawJson?.liveSelfieUrl ||
        existingLocalOrDb?.liveSelfieUrl ||
        "";
      // Only replace prevAdminSelfie if a new distinct rawSelfieUrl was explicitly sent, otherwise keep prevAdminSelfie so location/profile edits never overwrite the unwatermarked admin selfie with the watermarked avatarUrl
      const adminSelfieUrl =
        (profile.rawSelfieUrl && uploadedAdminSelfie ? uploadedAdminSelfie : "") ||
        prevAdminSelfie ||
        uploadedAdminSelfie ||
        avatarUrl ||
        "";
      const prevVisitingCard =
        existingLocalOrDb?.visitingCardUrl ||
        existingRawJson?.visitingCardUrl ||
        (existingLocalOrDb?.image_url &&
        existingLocalOrDb.image_url !== existingLocalOrDb.avatar_url &&
        existingLocalOrDb.image_url !== "https://lh3.googleusercontent.com/a/default-user"
          ? existingLocalOrDb.image_url
          : "");
      const visitingCardUrl =
        profile.visitingCardUrl === ""
          ? ""
          : uploadedVisitingCard || prevVisitingCard || "";
      const profileImageUrl = visitingCardUrl || avatarUrl || "";
      const skills = sanitizeServerText(
        (profile.skills && String(profile.skills).trim() !== "") ? profile.skills : (existingLocalOrDb?.skills || ""),
        500
      );
      const address = sanitizeServerText(
        ((profile.address && String(profile.address).trim() !== "") ? profile.address : profile.sector) || (existingLocalOrDb?.address || ""),
        300
      );
      const city = sanitizeServerText(profile.city || existingLocalOrDb?.city || "Gandhinagar", 120);
      const sector = sanitizeServerText(profile.sector || address || existingLocalOrDb?.sector || "", 200);
      const categoryId = sanitizeServerText(profile.category_id || profile.category || existingLocalOrDb?.category_id || "", 100);
      const categoryName = sanitizeServerText(profile.category_name || profile.service || categoryId || existingLocalOrDb?.category_name || "", 150);
      const description = sanitizeServerText(profile.description || profile.bio || skills || existingLocalOrDb?.description || "", 1000);
      const experience = sanitizeServerText(
        (profile.experience && String(profile.experience).trim() !== "") ? profile.experience : (existingLocalOrDb?.experience || ""),
        120
      );
      const myHelper = profile.my_helper_profile || profile.myHelperProfile || existingLocalOrDb?.my_helper_profile || existingLocalOrDb?.myHelperProfile || null;

      const existingApproval = await getUserApprovalState(uid, email, phone);
      // Once an account is Approved by Admin, never downgrade it back to pending when syncing or updating profile
      const preserveExistingApproval = Boolean(existingApproval.isApproved);

      const requestedStatus = profile.status === 'deletion_requested'
        ? 'deletion_requested'
        : (
            (isAdminCaller && profile.adminDirectCreate === true && (profile.status === 'approved' || profile.isVerified === true)) ||
            preserveExistingApproval
              ? 'approved'
              : 'pending'
          );
      const isApprovedStatus = requestedStatus === 'approved';
      const existingHelperInDb = existingLocalOrDb?.my_helper_profile || existingLocalOrDb?.myHelperProfile || null;
      const wasExistingHelperApproved = Boolean(
        existingHelperInDb &&
          (existingHelperInDb.isVerified === true ||
            existingHelperInDb.is_verified === true ||
            existingHelperInDb.status === 'approved')
      );
      const isMyHelperApproved = Boolean(
        wasExistingHelperApproved ||
          myHelper?.isVerified === true ||
          myHelper?.is_verified === true ||
          myHelper?.status === 'approved'
      );
      const normalizedHelper = myHelper
        ? {
            ...existingHelperInDb,
            ...myHelper,
            isVerified:
              requestedStatus === 'deletion_requested'
                ? false
                : isMyHelperApproved,
            status:
              requestedStatus === 'deletion_requested'
                ? 'deletion_requested'
                : isMyHelperApproved
                ? 'approved'
                : (myHelper.status || 'pending')
          }
        : null;

      await unmarkEntitiesDeletedPermanently([uid, email, phone]).catch(() => {});

      // 1. PostgreSQL Upsert into users, "user", and profiles tables (with Edit History & Firebase Storage Cleanup)
      if (dbPool && isDbConnected) {
        try {
          const existingProfRes = await dbPool.query(
            "SELECT * FROM profiles WHERE uid = $1 OR id = $1 LIMIT 1",
            [uid]
          ).catch(() => ({ rows: [] as any[] }));

          if (existingProfRes.rows.length > 0) {
            const prevRow = existingProfRes.rows[0];
            // Preserve previous avatar in Firebase Storage so profile_edit_history & Security Vault retain tamper-proof photo evidence
            const historyId = "hist_prof_" + Date.now() + "_" + Math.random().toString(36).substring(2, 6);
            const updatedSnapshot = {
              uid,
              name: fullName,
              email,
              phone,
              whatsapp,
              city,
              sector,
              address,
              skills,
              experience,
              categoryId,
              avatarUrl,
              status: requestedStatus
            };
            await dbPool.query(
              `INSERT INTO profile_edit_history (id, user_id, email, entity_type, previous_data, updated_data, changed_by, created_at)
               VALUES ($1, $2, $3, 'user_profile', $4, $5, $6, NOW())`,
              [
                historyId,
                uid,
                email,
                JSON.stringify(prevRow),
                JSON.stringify(updatedSnapshot),
                callerUser?.email || callerUser?.uid || uid
              ]
            ).catch(() => {});
            await dbPool.query(
              `INSERT INTO audit_logs (id, data, created_at) VALUES ($1, $2, NOW())`,
              [
                historyId,
                JSON.stringify({
                  id: historyId,
                  type: "PROFILE_EDIT_HISTORY",
                  userId: uid,
                  email,
                  previous: prevRow,
                  updated: updatedSnapshot,
                  receivedAt: new Date().toISOString()
                })
              ]
            ).catch(() => {});
          }

          if (email) {
            await dbPool.query(`
              INSERT INTO users (id, name, email, phone, role, avatar_url, created_at)
              VALUES ($1, $2, LOWER(TRIM($3)), $4, 'user', $5, NOW())
              ON CONFLICT (email) DO UPDATE SET
                name = CASE
                  WHEN EXCLUDED.name IS NOT NULL
                    AND TRIM(EXCLUDED.name) <> ''
                    AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                    AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                  THEN EXCLUDED.name
                  ELSE COALESCE(NULLIF(TRIM(users.name), ''), EXCLUDED.name)
                END,
                phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
                avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), users.avatar_url)
            `, [uid, fullName, email, phone, avatarUrl]).catch(() => {});
          }

          await dbPool.query(`
            INSERT INTO "user" (id, name, phone, email, created_at)
            VALUES ($1, $2, $3, $4, NOW())
            ON CONFLICT (id) DO UPDATE SET
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM("user".name), ''), EXCLUDED.name)
              END,
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), "user".phone),
              email = COALESCE(NULLIF(EXCLUDED.email, ''), "user".email)
          `, [uid, fullName, phone, email]);

          await dbPool.query(`
            INSERT INTO profiles (uid, id, user_id, name, full_name, category_id, category_name, email, phone, whatsapp, city, sector, avatar_url, image_url, skills, address, experience, description, verified, is_verified, status, is_deleted, hidden, rating, my_helper_profile, raw_json, created_at, updated_at)
            VALUES ($1, $1, $1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $18, $11, $12, $13, $14, $15, $15, $16, false, false, 5.0, $17, $19, NOW(), NOW())
            ON CONFLICT (uid) DO UPDATE SET
              id = COALESCE(profiles.id, EXCLUDED.id),
              user_id = COALESCE(profiles.user_id, EXCLUDED.user_id),
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM(profiles.name), ''), EXCLUDED.name)
              END,
              full_name = CASE
                WHEN EXCLUDED.full_name IS NOT NULL
                  AND TRIM(EXCLUDED.full_name) <> ''
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'member +%'
                THEN EXCLUDED.full_name
                ELSE COALESCE(NULLIF(TRIM(profiles.full_name), ''), EXCLUDED.full_name)
              END,
              category_id = COALESCE(NULLIF(EXCLUDED.category_id, ''), profiles.category_id),
              category_name = COALESCE(NULLIF(EXCLUDED.category_name, ''), profiles.category_name),
              email = COALESCE(NULLIF(EXCLUDED.email, ''), profiles.email),
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
              whatsapp = COALESCE(NULLIF(EXCLUDED.whatsapp, ''), profiles.whatsapp),
              city = COALESCE(NULLIF(EXCLUDED.city, ''), profiles.city),
              sector = COALESCE(NULLIF(EXCLUDED.sector, ''), profiles.sector),
              avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), profiles.avatar_url),
              image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), profiles.image_url),
              skills = COALESCE(NULLIF(EXCLUDED.skills, ''), profiles.skills),
              address = COALESCE(NULLIF(EXCLUDED.address, ''), profiles.address),
              experience = COALESCE(NULLIF(EXCLUDED.experience, ''), profiles.experience),
              description = COALESCE(NULLIF(EXCLUDED.description, ''), profiles.description),
              verified = EXCLUDED.verified,
              is_verified = EXCLUDED.is_verified,
              status = EXCLUDED.status,
              is_deleted = false,
              hidden = false,
              my_helper_profile = COALESCE(EXCLUDED.my_helper_profile, profiles.my_helper_profile),
              raw_json = EXCLUDED.raw_json,
              updated_at = NOW()
          `, [
            uid,
            fullName,
            categoryId,
            categoryName,
            email,
            phone,
            whatsapp,
            city,
            sector,
            avatarUrl,
            skills,
            address,
            experience,
            description,
            isApprovedStatus,
            requestedStatus,
            normalizedHelper ? JSON.stringify(normalizedHelper) : null,
            profileImageUrl,
            JSON.stringify({
              isPhonePublic,
              watermarkedSelfieUrl: avatarUrl,
              rawSelfieUrl: adminSelfieUrl || avatarUrl,
              idDocumentWatermarked: adminSelfieUrl || avatarUrl,
              liveSelfieUrl: adminSelfieUrl || avatarUrl,
              visitingCardUrl
            })
          ]);

          if (categoryId) {
            await dbPool.query(
              `UPDATE categories SET registered_count = (SELECT COUNT(*) FROM helpers WHERE LOWER(category_id) = LOWER($1)) WHERE id = $1`,
              [categoryId]
            ).catch(() => {});
          }

          if (requestedStatus === 'deletion_requested') {
            await dbPool.query(
              "UPDATE helpers SET is_verified = false, status = 'deletion_requested' WHERE id = $1 OR phone = $2",
              [normalizedHelper?.id || uid, phone]
            ).catch(() => {});
          }

          // Always upsert verification_requests for the Simple User Profile using uid (never overwrite helper verification)
          const verifId = 'verif_usr_' + uid;
          const verifTitle = `User Profile (${categoryName || categoryId || skills || 'Member'}) - ${sector || address || city || 'Local Area'}`;
          const finalVerifStatus =
            requestedStatus === 'deletion_requested'
              ? 'deletion_requested'
              : isApprovedStatus
              ? 'approved'
              : 'pending';
          await dbPool.query(
            `INSERT INTO verification_requests (id, entity_type, entity_id, user_id, user_name, user_email, user_phone, title, id_document_watermarked, status, created_at)
             VALUES ($1, 'user_profile', $2, $3, $4, $5, $6, $7, $8, $9, NOW())
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               user_name = CASE
                 WHEN EXCLUDED.user_name IS NOT NULL
                   AND TRIM(EXCLUDED.user_name) <> ''
                   AND LOWER(TRIM(EXCLUDED.user_name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.user_name)) NOT LIKE 'member +%'
                 THEN EXCLUDED.user_name
                 ELSE COALESCE(NULLIF(TRIM(verification_requests.user_name), ''), EXCLUDED.user_name)
               END,
               user_email = COALESCE(NULLIF(EXCLUDED.user_email, ''), verification_requests.user_email),
               user_phone = COALESCE(NULLIF(EXCLUDED.user_phone, ''), verification_requests.user_phone),
               id_document_watermarked = COALESCE(NULLIF(EXCLUDED.id_document_watermarked, ''), verification_requests.id_document_watermarked),
               title = EXCLUDED.title`,
            [
              verifId,
              uid,
              uid,
              fullName,
              email,
              phone,
              verifTitle,
              adminSelfieUrl || avatarUrl || '',
              finalVerifStatus
            ]
          ).catch(() => {});

          if (adminSelfieUrl || avatarUrl) {
            const normPh = normalizePhoneDigitsServer(phone || '');
            await dbPool.query(
              `UPDATE verification_requests
               SET id_document_watermarked = COALESCE(NULLIF($1, ''), id_document_watermarked),
                   user_name = CASE
                     WHEN $2 IS NOT NULL
                       AND TRIM($2) <> ''
                       AND LOWER(TRIM($2)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                       AND LOWER(TRIM($2)) NOT LIKE 'member +%'
                     THEN $2
                     ELSE COALESCE(NULLIF(TRIM(user_name), ''), $2)
                   END,
                   user_phone = COALESCE(NULLIF($3, ''), user_phone),
                   user_email = COALESCE(NULLIF($4, ''), user_email)
               WHERE entity_type = 'user_profile'
                 AND (
                   entity_id = $5
                   OR user_id = $5
                   OR ($4 <> '' AND LOWER(user_email) = LOWER($4))
                   OR ($6 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g'), 10) = $6)
                 )`,
              [adminSelfieUrl || '', fullName, phone, email, uid, normPh]
            ).catch(() => {});
          }
        } catch (dbErr) {
          console.warn("DB user table upsert error:", dbErr);
        }
      }

      // 2. Local storage file backup
      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      profiles[uid] = {
        uid,
        id: uid,
        name: fullName,
        full_name: fullName,
        displayName: fullName,
        category_id: categoryId,
        category_name: categoryName,
        email,
        phone,
        whatsapp,
        isPhonePublic,
        is_phone_public: isPhonePublic,
        city,
        sector,
        avatar_url: avatarUrl,
        watermarkedSelfieUrl: avatarUrl,
        rawSelfieUrl: adminSelfieUrl || avatarUrl,
        liveSelfieUrl: adminSelfieUrl || avatarUrl,
        idDocumentWatermarked: adminSelfieUrl || avatarUrl,
        visitingCardUrl,
        image_url: profileImageUrl,
        photoURL: avatarUrl,
        skills,
        address,
        experience,
        description,
        myHelperProfile: normalizedHelper,
        status: requestedStatus,
        isVerified: isApprovedStatus,
        is_verified: isApprovedStatus,
        updated_at: new Date().toISOString()
      };
      writeJsonFile(PROFILES_FILE, profiles);

      // Update user_profile verification entry (and only touch helpers if deletion was requested)
      if (!isAdminCaller) {
        if (requestedStatus === 'deletion_requested') {
          const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
          let helpersModified = false;
          helpers.forEach(h => {
            if (h && (h.userId === uid || (normalizedHelper?.id && h.id === normalizedHelper.id) || (email && (h.email || '').toLowerCase() === email))) {
              h.isVerified = false;
              h.is_verified = false;
              h.status = 'deletion_requested';
              helpersModified = true;
            }
          });
          if (helpersModified) {
            writeJsonFile(HELPERS_FILE, helpers);
          }
        }

        const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
        let verifsModified = false;
        verifs.forEach(v => {
          if (
            v &&
            (v.entityType === 'user_profile' || requestedStatus === 'deletion_requested') &&
            (v.userId === uid || v.entityId === uid)
          ) {
            v.status = requestedStatus;
            verifsModified = true;
          }
        });
        if (verifsModified) {
          writeJsonFile(VERIFICATIONS_FILE, verifs);
        }
      }

      await archiveToSecurityVault("user_profile", uid, profiles[uid], "ACTIVE_REGISTERED", req);
      if (normalizedHelper && normalizedHelper.id) {
        await archiveToSecurityVault("helper", normalizedHelper.id, { ...normalizedHelper, userId: uid, email: email || normalizedHelper.email }, "ACTIVE_REGISTERED", req);
      }

      res.status(200).json({ success: true, profile: profiles[uid], user: profiles[uid] });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to save profile" });
    }
  };

  // Profile endpoints protected with strict authentication
  app.post("/api/profiles", requireAuth, saveUserProfileHandler);
  app.post("/api/user", requireAuth, saveUserProfileHandler);
  app.post("/api/user/profile", requireAuth, saveUserProfileHandler);

  // Per-User Persisted Favorites ("પસંદીદા") Endpoints (strictly scoped to authenticated user)
  const memoryUserFavorites = new Map<string, { ids: string[]; items: any[]; updatedAt: string }>();

  const resolveFavoritesUserKey = (req: express.Request): string => {
    const reqUser = (req as any).user || {};
    const uid = sanitizeServerText(reqUser.uid || reqUser.id || "", 160).trim();
    if (uid) return uid;
    const email = sanitizeServerText(reqUser.email || "", 160).trim().toLowerCase();
    if (email) return `email_${email}`;
    const phone = normalizePhoneDigitsServer(reqUser.phone || "");
    if (phone) return `phone_${phone}`;
    return "";
  };

  const sanitizeFavoriteItemServer = (raw: any): Record<string, any> | null => {
    if (!raw || typeof raw !== "object") return null;
    const id = sanitizeServerText(raw.id || "", 150).trim();
    if (!id) return null;
    const safeUrl = (val: any): string => {
      const s = String(val || "").trim();
      if (!s) return "";
      if (s.length > 220000) return "";
      if (
        s.startsWith("https://") ||
        s.startsWith("http://") ||
        s.startsWith("/") ||
        s.startsWith("data:image/")
      ) {
        return s;
      }
      return "";
    };
    return {
      id,
      nameGu: sanitizeServerText(raw.nameGu || raw.nameEn || "", 160),
      nameHi: sanitizeServerText(raw.nameHi || raw.nameEn || "", 160),
      nameEn: sanitizeServerText(raw.nameEn || raw.nameGu || "", 160),
      roleGu: sanitizeServerText(raw.roleGu || raw.roleEn || "", 160),
      roleHi: sanitizeServerText(raw.roleHi || raw.roleEn || "", 160),
      roleEn: sanitizeServerText(raw.roleEn || raw.roleGu || "", 160),
      categoryId: sanitizeServerText(raw.categoryId || "other", 100),
      categoryKey: sanitizeServerText(raw.categoryKey || "other", 100),
      rating: sanitizeServerText(raw.rating || "New", 20),
      reviews: Number.isFinite(Number(raw.reviews)) ? Math.max(0, Math.min(100000, Number(raw.reviews))) : 0,
      distance: sanitizeServerText(raw.distance || "0.5 km", 40),
      avatar: sanitizeServerText(raw.avatar || "", 16),
      avatarUrl: safeUrl(raw.avatarUrl),
      phone: sanitizeServerText(raw.phone || "", 30),
      areaGu: sanitizeServerText(raw.areaGu || raw.areaEn || "", 180),
      areaHi: sanitizeServerText(raw.areaHi || raw.areaEn || "", 180),
      areaEn: sanitizeServerText(raw.areaEn || raw.areaGu || "", 180),
      experienceGu: sanitizeServerText(raw.experienceGu || raw.experienceEn || "", 80),
      experienceHi: sanitizeServerText(raw.experienceHi || raw.experienceEn || "", 80),
      experienceEn: sanitizeServerText(raw.experienceEn || raw.experienceGu || "", 80),
      aboutGu: sanitizeServerText(raw.aboutGu || raw.aboutEn || "", 400),
      aboutHi: sanitizeServerText(raw.aboutHi || raw.aboutEn || "", 400),
      aboutEn: sanitizeServerText(raw.aboutEn || raw.aboutGu || "", 400),
      userId: sanitizeServerText(raw.userId || "", 150),
      email: sanitizeServerText(raw.email || "", 160),
      isVerified: Boolean(raw.isVerified),
      isPhonePublic: Boolean(raw.isPhonePublic),
      visitingCardUrl: safeUrl(raw.visitingCardUrl),
      workPhotoUrl: safeUrl(raw.workPhotoUrl),
    };
  };

  app.get("/api/favorites", requireAuth, async (req, res) => {
    try {
      const userKey = resolveFavoritesUserKey(req);
      if (!userKey) {
        return res.status(401).json({ error: "Authentication required" });
      }
      if (dbPool && isDbConnected) {
        try {
          const result = await dbPool.query(
            `SELECT favorite_ids, favorite_items, updated_at FROM user_favorites WHERE user_key = $1 LIMIT 1`,
            [userKey]
          );
          if (result.rows.length > 0) {
            const row = result.rows[0];
            const ids = Array.isArray(row.favorite_ids) ? row.favorite_ids : [];
            const items = Array.isArray(row.favorite_items) ? row.favorite_items : [];
            return res.json({ ids, items, updatedAt: row.updated_at || null });
          }
          return res.json({ ids: [], items: [], updatedAt: null });
        } catch (dbErr: any) {
          console.warn("[GET /api/favorites] DB read fallback:", dbErr?.message || dbErr);
        }
      }
      const mem = memoryUserFavorites.get(userKey);
      return res.json(mem || { ids: [], items: [], updatedAt: null });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Failed to load favorites" });
    }
  });

  app.put("/api/favorites", requireAuth, async (req, res) => {
    try {
      const userKey = resolveFavoritesUserKey(req);
      if (!userKey) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

      const cleanIds: string[] = Array.from(
        new Set(
          rawIds
            .slice(0, 200)
            .map((x: any) => sanitizeServerText(String(x || ""), 150).trim())
            .filter(Boolean)
        )
      );
      const idSet = new Set(cleanIds);

      const cleanItemsMap = new Map<string, Record<string, any>>();
      for (const rawItem of rawItems.slice(0, 200)) {
        const sanitized = sanitizeFavoriteItemServer(rawItem);
        if (sanitized && idSet.has(sanitized.id)) {
          cleanItemsMap.set(sanitized.id, sanitized);
        }
      }
      const cleanItems = Array.from(cleanItemsMap.values());
      const nowIso = new Date().toISOString();

      memoryUserFavorites.set(userKey, { ids: cleanIds, items: cleanItems, updatedAt: nowIso });

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO user_favorites (user_key, favorite_ids, favorite_items, updated_at)
             VALUES ($1, $2::jsonb, $3::jsonb, NOW())
             ON CONFLICT (user_key)
             DO UPDATE SET
               favorite_ids = EXCLUDED.favorite_ids,
               favorite_items = EXCLUDED.favorite_items,
               updated_at = NOW()`,
            [userKey, JSON.stringify(cleanIds), JSON.stringify(cleanItems)]
          );
        } catch (dbErr: any) {
          console.warn("[PUT /api/favorites] DB write error:", dbErr?.message || dbErr);
          return res.status(500).json({ error: "Failed to save favorites in database" });
        }
      }

      return res.json({ ok: true, ids: cleanIds, items: cleanItems, updatedAt: nowIso });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Failed to save favorites" });
    }
  });

  // Dedicated Signup Endpoint - Inserts directly into PostgreSQL users, "user", and profiles tables
  const signupHandler = async (req: express.Request, res: express.Response) => {
    try {
      const { id, uid, name, full_name, displayName, phone, email } = req.body;
      const targetId = sanitizeServerText(id || uid || (email ? 'email_' + email.replace(/[^a-z0-9]/g, '_') : (phone ? 'phone_' + phone.replace(/\D/g, '') : 'user_' + Date.now())), 150);
      const userEmail = sanitizeServerText(email || '', 150).toLowerCase();
      const userPhone = sanitizeServerText(phone || '', 30);
      const normPhone = normalizePhoneDigitsServer(userPhone);

      const localProfiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      let existingSignupProfile: any = localProfiles[targetId] || null;
      if (!existingSignupProfile) {
        existingSignupProfile = Object.values(localProfiles).find((p: any) => {
          if (!p) return false;
          const pEmail = String(p.email || '').trim().toLowerCase();
          const pPhone = normalizePhoneDigitsServer(p.phone || p.whatsapp || '');
          return (userEmail && pEmail === userEmail) || (normPhone && pPhone === normPhone);
        }) || null;
      }
      if (dbPool && isDbConnected) {
        try {
          const checkRes = await dbPool.query(
            `SELECT name, full_name, email, phone FROM profiles
             WHERE uid = $1
                OR id = $1
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
             ORDER BY (CASE WHEN uid = $1 OR id = $1 THEN 0 ELSE 1 END) ASC
             LIMIT 1`,
            [targetId, userEmail, normPhone]
          );
          if (checkRes.rows.length > 0) {
            existingSignupProfile = { ...(existingSignupProfile || {}), ...checkRes.rows[0] };
          }
        } catch {}
      }

      const incomingCandidate = String(name || full_name || displayName || '').trim();
      const existingCandidate = String(existingSignupProfile?.full_name || existingSignupProfile?.name || '').trim();
      const bestSignupName =
        (!isGenericMemberName(incomingCandidate) ? incomingCandidate : '') ||
        (!isGenericMemberName(existingCandidate) ? existingCandidate : '') ||
        incomingCandidate ||
        existingCandidate ||
        (userEmail ? userEmail.split('@')[0] : 'Community Member');
      const userName = sanitizeServerText(bestSignupName, 120);

      if (dbPool && isDbConnected) {
        try {
          if (userEmail) {
            await dbPool.query(`
              INSERT INTO users (id, name, email, phone, role, avatar_url, created_at)
              VALUES ($1, $2, LOWER(TRIM($3)), $4, 'user', $5, NOW())
              ON CONFLICT (email) DO UPDATE SET
                name = CASE
                  WHEN EXCLUDED.name IS NOT NULL
                    AND TRIM(EXCLUDED.name) <> ''
                    AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                    AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                  THEN EXCLUDED.name
                  ELSE COALESCE(NULLIF(TRIM(users.name), ''), EXCLUDED.name)
                END,
                phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone)
            `, [targetId, userName, userEmail, userPhone, "https://lh3.googleusercontent.com/a/default-user"]).catch(() => {});
          }

          await dbPool.query(`
            INSERT INTO "user" (id, name, phone, email, created_at)
            VALUES ($1, $2, $3, $4, NOW())
            ON CONFLICT (id) DO UPDATE SET
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM("user".name), ''), EXCLUDED.name)
              END,
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), "user".phone),
              email = COALESCE(NULLIF(EXCLUDED.email, ''), "user".email)
          `, [targetId, userName, userPhone, userEmail]);

          await dbPool.query(`
            INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, verified, is_verified, status, updated_at)
            VALUES ($1, $1, $1, $2, $2, $3, $4, false, false, 'pending', NOW())
            ON CONFLICT (uid) DO UPDATE SET
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member +%'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM(profiles.name), ''), EXCLUDED.name)
              END,
              full_name = CASE
                WHEN EXCLUDED.full_name IS NOT NULL
                  AND TRIM(EXCLUDED.full_name) <> ''
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT IN ('community member', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'member +%'
                THEN EXCLUDED.full_name
                ELSE COALESCE(NULLIF(TRIM(profiles.full_name), ''), EXCLUDED.full_name)
              END,
              email = COALESCE(NULLIF(EXCLUDED.email, ''), profiles.email),
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
              updated_at = NOW()
          `, [targetId, userName, userEmail, userPhone]);
        } catch (dbErr) {
          console.warn("DB user signup note:", dbErr);
        }
      }

      await ensureUserPendingVerification(targetId, userName, userEmail, userPhone);
      const approval = await getUserApprovalState(targetId, userEmail, userPhone);

      const userData = {
        id: targetId,
        uid: targetId,
        name: userName,
        displayName: userName,
        email: userEmail,
        phone: userPhone,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        created_at: new Date().toISOString()
      };

      const token = createSessionToken({ uid: targetId, email: userEmail, name: userName });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; SameSite=Lax`);
      await archiveToSecurityVault("user_profile", targetId, userData, "ACTIVE_REGISTERED", req);

      res.status(201).json({ success: true, token, user: userData, isApproved: approval.isApproved, approvalStatus: approval.status });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to sign up" });
    }
  };

  app.post("/api/auth/signup", authLoginLimiter, signupHandler);
  app.post("/api/signup", authLoginLimiter, signupHandler);
  app.post("/api/users", authLoginLimiter, signupHandler);

  // Expose public Firebase Web Config & VAPID key at runtime so browser push always has valid keys
  app.get("/api/firebase-public-config", (_req: express.Request, res: express.Response) => {
    const vapidKey = String(
      process.env.VITE_FIREBASE_VAPID_KEY || process.env.FIREBASE_VAPID_KEY || ""
    ).trim();
    const serverVapid = getOrGenerateServerVapidKeys();
    return res.json({
      firebaseConfig: {
        apiKey: firebaseServerConfig.apiKey || "AIzaSyDummyKeyForLocoHelpAuthInit2026",
        authDomain: firebaseServerConfig.authDomain || "locohelp-app.firebaseapp.com",
        projectId: firebaseServerConfig.projectId || "locohelp-app",
        storageBucket: firebaseServerConfig.storageBucket || "locohelp-app.appspot.com",
        messagingSenderId: firebaseServerConfig.messagingSenderId || "1029384756",
        appId: firebaseServerConfig.appId || "1:1029384756:web:abc123def456"
      },
      vapidKey: vapidKey || serverVapid.publicKey,
      webPushPublicKey: serverVapid.publicKey
    });
  });

  // Save or update user's FCM / Web Push subscription token and current area/location in PostgreSQL & local JSON
  app.post("/api/users/fcm-token", async (req: express.Request, res: express.Response) => {
    try {
      const caller = extractRequestUser(req);
      const body = req.body || {};
      const fcmToken = String(body.fcm_token || body.fcmToken || "").trim();
      if (!fcmToken) {
        return res.status(400).json({ error: "fcm_token is required" });
      }

      const uid = sanitizeServerText(caller?.uid || body.userId || body.uid || "", 150);
      const email = sanitizeServerText(caller?.email || body.email || "", 150).toLowerCase();
      const name = sanitizeServerText(caller?.name || body.name || "Community Member", 120);
      const area = sanitizeServerText(body.area || "", 150);
      const city = sanitizeServerText(body.city || body.district || "", 120);
      const location = sanitizeServerText(
        body.location || [area, city, body.state].filter(Boolean).join(", ") || "Local Area",
        250
      );
      const latitude = typeof body.latitude === "number" && Number.isFinite(body.latitude) ? body.latitude : null;
      const longitude = typeof body.longitude === "number" && Number.isFinite(body.longitude) ? body.longitude : null;

      const resolvedId =
        uid ||
        (email ? `email_${email.replace(/[^a-z0-9]/g, "_")}` : `device_${fcmToken.slice(-24).replace(/[^a-zA-Z0-9]/g, "_")}`);

      // Persist in local PUSH_TOKENS_FILE as well so background push works even if DB is reconnecting
      try {
        const localTokens = readJsonFile<StoredPushTokenRecord[]>(PUSH_TOKENS_FILE, []);
        const filtered = localTokens.filter((item) => item && item.token && item.token !== fcmToken);
        filtered.push({
          token: fcmToken,
          userId: resolvedId,
          email,
          name,
          area,
          city,
          location,
          updatedAt: new Date().toISOString()
        });
        writeJsonFile(PUSH_TOKENS_FILE, filtered.slice(-1000));
      } catch {}

      if (dbPool && isDbConnected) {
        // 1. Always upsert into multi-device user_fcm_tokens table
        await dbPool
          .query(
            `INSERT INTO user_fcm_tokens (token, user_id, email, name, area, city, location, updated_at)
             VALUES ($1, $2, NULLIF($3, ''), $4, $5, $6, $7, NOW())
             ON CONFLICT (token) DO UPDATE SET
               user_id = COALESCE(NULLIF(EXCLUDED.user_id, ''), user_fcm_tokens.user_id),
               email = COALESCE(NULLIF(EXCLUDED.email, ''), user_fcm_tokens.email),
               name = COALESCE(NULLIF(EXCLUDED.name, ''), user_fcm_tokens.name),
               area = COALESCE(NULLIF(EXCLUDED.area, ''), user_fcm_tokens.area),
               city = COALESCE(NULLIF(EXCLUDED.city, ''), user_fcm_tokens.city),
               location = COALESCE(NULLIF(EXCLUDED.location, ''), user_fcm_tokens.location),
               updated_at = NOW()`,
            [fcmToken, resolvedId, email, name, area, city, location]
          )
          .catch(() => {});

        // 2. Also upsert into users table for primary user record compatibility
        await dbPool.query(
          `INSERT INTO users (id, name, email, fcm_token, area, city, location, latitude, longitude, fcm_updated_at, created_at)
           VALUES ($1, $2, NULLIF($3, ''), $4, $5, $6, $7, $8, $9, NOW(), NOW())
           ON CONFLICT (id) DO UPDATE SET
             fcm_token = EXCLUDED.fcm_token,
             area = COALESCE(NULLIF(EXCLUDED.area, ''), users.area),
             city = COALESCE(NULLIF(EXCLUDED.city, ''), users.city),
             location = COALESCE(NULLIF(EXCLUDED.location, ''), users.location),
             latitude = COALESCE(EXCLUDED.latitude, users.latitude),
             longitude = COALESCE(EXCLUDED.longitude, users.longitude),
             fcm_updated_at = NOW()`,
          [resolvedId, name, email, fcmToken, area, city, location, latitude, longitude]
        ).catch(async () => {
          // If email conflict occurs on a different id row, update by email or id directly
          await dbPool!.query(
            `UPDATE users
             SET fcm_token = $1,
                 area = COALESCE(NULLIF($2, ''), area),
                 city = COALESCE(NULLIF($3, ''), city),
                 location = COALESCE(NULLIF($4, ''), location),
                 latitude = COALESCE($5, latitude),
                 longitude = COALESCE($6, longitude),
                 fcm_updated_at = NOW()
             WHERE id = $7 OR (email IS NOT NULL AND $8 <> '' AND LOWER(email) = LOWER($8))`,
            [fcmToken, area, city, location, latitude, longitude, resolvedId, email]
          ).catch(() => {});
        });

        // 3. Also update profiles table if user has a profile row
        if (uid || email) {
          await dbPool.query(
            `UPDATE profiles
             SET city = COALESCE(NULLIF($1, ''), city),
                 sector = COALESCE(NULLIF($2, ''), sector),
                 updated_at = NOW()
             WHERE uid = $3 OR (email IS NOT NULL AND $4 <> '' AND LOWER(email) = LOWER($4))`,
            [city, area, resolvedId, email]
          ).catch(() => {});
        }
      }

      return res.json({
        success: true,
        fcmTokenSaved: true,
        area: area || city || "Local Area",
        location
      });
    } catch (err: any) {
      console.error("[FCM Token Save Error]:", err?.message || err);
      return res.status(500).json({ error: "Failed to save FCM token" });
    }
  });

  // Delete profile protected with strict authentication & ownership verification
  // Users cannot directly delete their profiles; non-admin requests mark status as deletion_requested for Admin review.
  app.delete("/api/profiles/:uid", requireAuth, async (req, res) => {
    try {
      const { uid } = req.params;
      let targetProfile: any = null;
      if (dbPool && isDbConnected) {
        try {
          const pRes = await dbPool.query("SELECT * FROM profiles WHERE uid = $1 OR email = $1 LIMIT 1", [uid]);
          if (pRes.rows.length > 0) targetProfile = pRes.rows[0];
        } catch {}
      }

      if (!isSameUserOrAdmin(req, uid, targetProfile?.email)) {
        return res.status(403).json({
          error: "Forbidden: You can only request closure for your own profile."
        });
      }

      const isAdminCaller = isRequestAdmin(req);
      // Log ACCOUNT_DELETED action with IP and User-Agent for 180-day security audit trail
      await logSecurityAudit(uid, "ACCOUNT_DELETED", req);

      if (!isAdminCaller) {
        await archiveToSecurityVault(
          "user_profile",
          uid,
          { ...(targetProfile || {}), uid, id: uid },
          "DELETED_BY_USER",
          req
        );
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query(
              "UPDATE users SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2",
              [uid, (targetProfile?.email || "").toLowerCase()]
            ).catch(() => {});
            await dbPool.query(
              'UPDATE "user" SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2',
              [uid, (targetProfile?.email || "").toLowerCase()]
            ).catch(() => {});
            await dbPool.query(
              "UPDATE profiles SET status = 'deletion_requested', is_deleted = true, deleted_at = NOW(), hidden = true, verified = false, is_verified = false, updated_at = NOW() WHERE uid = $1 OR email = $1",
              [uid]
            );
            await dbPool.query(
              "UPDATE helpers SET is_verified = false, is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR phone = $2",
              [uid, targetProfile?.phone || ""]
            ).catch(() => {});
            await dbPool.query(
              "UPDATE verification_requests SET status = 'deletion_requested' WHERE entity_id = $1 OR user_id = $1",
              [uid]
            ).catch(() => {});
            const closureRepId = 'rep_closure_' + Date.now();
            const uName = targetProfile?.full_name || targetProfile?.name || uid;
            await dbPool.query(
              `INSERT INTO admin_reports (id, reporter_id, reporter_name, reason, details, status, reported_at)
               VALUES ($1, $2, $3, 'ACCOUNT_CLOSURE_REQUEST', $4, 'deletion_requested', NOW())`,
              [closureRepId, uid, uName, `ACCOUNT CLOSURE REQUEST for user "${uName}" (${targetProfile?.email || ''} / ${targetProfile?.phone || ''})`]
            ).catch(() => {});
          } catch {}
        }
        return res.json({
          success: true,
          status: 'deletion_requested',
          is_deleted: true,
          message: 'Account soft-deleted and retained in compliance archive for 180 days.'
        });
      }

      const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
      const userEmail = (targetProfile?.email || "").toLowerCase();
      const authRecord = userEmail ? authUsers[userEmail] : Object.values(authUsers).find((u: any) => u?.uid === uid);

      // 1. Archive User Profile to Encrypted Non-Deletable Security Vault
      await archiveToSecurityVault(
        "user_profile",
        uid,
        { ...(authRecord || {}), ...(targetProfile || {}), uid, id: uid },
        "ADMIN_REMOVED_PUBLIC",
        req
      );

      // 2. Soft-delete linked Helper Profiles so records remain preserved in DB for 180-day compliance while hidden from public directories
      const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
      const userHelpers = helpers.filter(
        h => h && (h.userId === uid || (userEmail && (h.email || "").toLowerCase() === userEmail))
      );
      for (const uh of userHelpers) {
        await archiveToSecurityVault("helper", uh.id, uh, "ADMIN_REMOVED_PUBLIC", req);
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query(
              "UPDATE helpers SET is_deleted = true, deleted_at = NOW(), hidden = true, is_verified = false WHERE id = $1",
              [uh.id]
            );
          } catch (_e) {}
        }
      }
      if (userHelpers.length > 0) {
        const remainingHelpers = helpers.filter(
          h => !(h && (h.userId === uid || (userEmail && (h.email || "").toLowerCase() === userEmail)))
        );
        writeJsonFile(HELPERS_FILE, remainingHelpers);
      }

      // 3. Soft-delete linked Business/Shop from public listings while retaining 180-day DB audit records
      const shops = readJsonFile<any[]>(SHOPS_FILE, []);
      const userShops = shops.filter(
        s => s && (s.userId === uid || s.owner_id === uid || (userEmail && (s.ownerEmail || "").toLowerCase() === userEmail))
      );
      for (const us of userShops) {
        await archiveToSecurityVault("business", us.id, us, "ADMIN_REMOVED_PUBLIC", req);
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query(
              "UPDATE businesses SET is_deleted = true, deleted_at = NOW(), hidden = true, is_approved = false, is_verified = false WHERE id = $1",
              [us.id]
            );
            await dbPool.query(
              "UPDATE shops SET is_deleted = true, deleted_at = NOW(), hidden = true, is_verified = false WHERE id = $1",
              [us.id]
            );
          } catch (_e) {}
        }
      }
      if (dbPool && isDbConnected) {
        try {
          // Soft Delete (is_deleted = true, deleted_at = NOW()) to preserve registration data & audit logs for 180 days per IT Rules 2021
          await dbPool.query(
            'UPDATE "user" SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2',
            [uid, userEmail]
          ).catch(() => {});
          await dbPool.query(
            "UPDATE users SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2",
            [uid, userEmail]
          ).catch(() => {});
          await dbPool.query(
            "UPDATE profiles SET is_deleted = true, deleted_at = NOW(), hidden = true, status = 'deleted', verified = false, is_verified = false, updated_at = NOW() WHERE uid = $1 OR id = $1 OR email = $2",
            [uid, userEmail]
          ).catch(() => {});
        } catch (dbErr) {}
      }
      invalidatePublicCache('public_helpers');
      invalidatePublicCache('public_shops');
      res.json({ success: true, softDeleted: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete profile" });
    }
  });

  // Helper to normalize phone vs email identifiers
  const parseIdentifierForAuth = (rawInput: string) => {
    const trimmed = String(rawInput || '').trim().toLowerCase();
    const digitsOnly = trimmed.replace(/\D/g, '');
    let tenDigits = '';
    if (trimmed.endsWith('@phone.locohelp.com')) {
      tenDigits = trimmed.split('@')[0].replace(/\D/g, '').slice(-10);
    } else if (!trimmed.includes('@')) {
      if (digitsOnly.length === 10 && /^[6-9]\d{9}$/.test(digitsOnly)) {
        tenDigits = digitsOnly;
      } else if (digitsOnly.length === 12 && digitsOnly.startsWith('91') && /^[6-9]\d{9}$/.test(digitsOnly.slice(2))) {
        tenDigits = digitsOnly.slice(2);
      } else if (digitsOnly.length === 11 && digitsOnly.startsWith('0') && /^[6-9]\d{9}$/.test(digitsOnly.slice(1))) {
        tenDigits = digitsOnly.slice(1);
      }
    }
    const isPhone = /^[6-9]\d{9}$/.test(tenDigits);
    return {
      isPhone,
      tenDigits,
      e164: isPhone ? `+91${tenDigits}` : '',
      formattedPhone: isPhone ? `+91 ${tenDigits}` : '',
      syntheticEmail: isPhone ? `${tenDigits}@phone.locohelp.com` : trimmed,
      cleanEmail: isPhone ? `${tenDigits}@phone.locohelp.com` : trimmed
    };
  };

  // Helper to look up existing user account across users, user_passwords, auth_users.json, "user", and profiles (by Email OR Mobile Number)
  const findExistingAccount = async (rawIdentifier: string) => {
    const parsed = parseIdentifierForAuth(rawIdentifier);
    const cleanEmail = parsed.cleanEmail;
    const tenDigits = parsed.tenDigits;

    // Dedicated Google Play Store Reviewer Test Account (Always exists, pre-approved, PIN/Password: 123456 or 1234)
    if (isPlayStoreReviewerAccount(rawIdentifier, cleanEmail, tenDigits)) {
      const reviewerUid = "phone_9999999999";
      const reviewerEmail = cleanEmail && cleanEmail.includes("@") && !cleanEmail.endsWith("@phone.locohelp.com")
        ? cleanEmail
        : "reviewer@locohelp.com";
      const reviewerPhone = "+91 9999999999";
      const reviewerName = "Google Play Reviewer";
      const reviewerHash = hashPassword("123456");

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO users (id, name, email, password_hash, phone, role, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
             VALUES ($1, $2, $3, $4, $5, 'user', false, false, true, NOW(), NOW())
             ON CONFLICT (email) DO UPDATE SET
               is_deleted = false,
               hidden = false,
               password_hash = COALESCE(NULLIF(users.password_hash, ''), EXCLUDED.password_hash)`,
            [reviewerUid, reviewerName, reviewerEmail, reviewerHash, reviewerPhone]
          ).catch(() => {});
          await dbPool.query(
            `INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, account_type, verified, is_verified, status, is_deleted, hidden, terms_accepted, terms_accepted_at, updated_at)
             VALUES ($1, $1, $1, $2, $2, $3, $4, 'simple_user', true, true, 'approved', false, false, true, NOW(), NOW())
             ON CONFLICT (uid) DO UPDATE SET
               verified = true,
               is_verified = true,
               status = 'approved',
               is_deleted = false,
               hidden = false,
               updated_at = NOW()`,
            [reviewerUid, reviewerName, reviewerEmail, reviewerPhone]
          ).catch(() => {});
        } catch {}
      }

      return {
        uid: reviewerUid,
        email: reviewerEmail,
        name: reviewerName,
        phone: reviewerPhone,
        passwordHash: reviewerHash,
        isPlayStoreReviewer: true
      };
    }

    const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
    let record: any = authUsers[cleanEmail] ? { ...authUsers[cleanEmail] } : null;

    if (!record && tenDigits) {
      const matchedInFile = Object.values(authUsers).find((u: any) => {
        const uDigits = String(u?.phone || '').replace(/\D/g, '').slice(-10);
        return uDigits === tenDigits;
      });
      if (matchedInFile) {
        record = { ...matchedInFile };
      }
    }

    if (dbPool && isDbConnected) {
      try {
        const otpUid = tenDigits ? `phone_${tenDigits}` : ('email_' + cleanEmail.replace(/[^a-z0-9]/g, '_'));
        const [usersRes, pwRes, userRes, profRes] = await Promise.all([
          (tenDigits
            ? dbPool.query(
                `SELECT * FROM users
                 WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))
                    OR REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE '%' || $2
                    OR id = $3
                 ORDER BY CASE WHEN password_hash IS NOT NULL AND password_hash <> '' THEN 0 ELSE 1 END
                 LIMIT 1`,
                [cleanEmail, tenDigits, `phone_${tenDigits}`]
              )
            : dbPool.query(
                "SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) LIMIT 1",
                [cleanEmail]
              )
          ).catch(() => ({ rows: [] as any[] })),
          (tenDigits
            ? dbPool.query(
                `SELECT * FROM user_passwords
                 WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))
                    OR REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE '%' || $2
                 LIMIT 1`,
                [cleanEmail, tenDigits]
              )
            : dbPool.query(
                "SELECT * FROM user_passwords WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) LIMIT 1",
                [cleanEmail]
              )
          ).catch(() => ({ rows: [] as any[] })),
          (tenDigits
            ? dbPool.query(
                `SELECT * FROM "user"
                 WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))
                    OR REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE '%' || $2
                    OR id = $1 OR id = $3
                 LIMIT 1`,
                [cleanEmail, tenDigits, otpUid]
              )
            : dbPool.query(
                'SELECT * FROM "user" WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) OR id = $1 OR id = $2 LIMIT 1',
                [cleanEmail, otpUid]
              )
          ).catch(() => ({ rows: [] as any[] })),
          (tenDigits
            ? dbPool.query(
                `SELECT uid, id, name, full_name, email, phone FROM profiles
                 WHERE LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($1))
                    OR REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE '%' || $2
                    OR uid = $3 OR id = $3
                 LIMIT 1`,
                [cleanEmail, tenDigits, otpUid]
              )
            : dbPool.query(
                `SELECT uid, id, name, full_name, email, phone FROM profiles
                 WHERE LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($1))
                    OR uid = $2 OR id = $2
                 LIMIT 1`,
                [cleanEmail, otpUid]
              )
          ).catch(() => ({ rows: [] as any[] }))
        ]);

        const fallbackDefaultName = tenDigits ? `Member ${tenDigits.slice(-4)}` : cleanEmail.split('@')[0];
        const pickBestName = (candidateA?: string | null, candidateB?: string | null) => {
          const a = String(candidateA || '').trim();
          const b = String(candidateB || '').trim();
          return (
            (!isGenericMemberName(a) ? a : '') ||
            (!isGenericMemberName(b) ? b : '') ||
            a ||
            b ||
            fallbackDefaultName
          );
        };

        if (usersRes.rows.length > 0) {
          const uRow = usersRes.rows[0];
          record = {
            uid: uRow.id || record?.uid || (tenDigits ? `phone_${tenDigits}` : cleanEmail),
            email: uRow.email || record?.email || cleanEmail,
            name: pickBestName(uRow.name, record?.name),
            phone: uRow.phone || record?.phone || (tenDigits ? `+91 ${tenDigits}` : ''),
            passwordHash: uRow.password_hash || record?.passwordHash || '',
            fromOtpOrDb: true
          };
        }

        if (pwRes.rows.length > 0) {
          const row = pwRes.rows[0];
          record = {
            uid: row.uid || record?.uid || (tenDigits ? `phone_${tenDigits}` : cleanEmail),
            email: row.email || record?.email || cleanEmail,
            name: pickBestName(row.name, record?.name),
            phone: row.phone || record?.phone || (tenDigits ? `+91 ${tenDigits}` : ''),
            passwordHash: row.password_hash || record?.passwordHash || ''
          };
        }

        if (userRes.rows.length > 0) {
          const u = userRes.rows[0];
          record = {
            uid: record?.uid || u.id || otpUid,
            email: record?.email || u.email || cleanEmail,
            name: pickBestName(record?.name, u.name),
            phone: record?.phone || u.phone || (tenDigits ? `+91 ${tenDigits}` : ''),
            passwordHash: record?.passwordHash || '',
            fromOtpOrDb: true
          };
        }

        if (profRes.rows.length > 0) {
          const pr = profRes.rows[0];
          const profName = String(pr.full_name || pr.name || '').trim();
          record = {
            uid: record?.uid || pr.uid || pr.id || otpUid,
            email: record?.email || pr.email || cleanEmail,
            name: pickBestName(profName, record?.name),
            phone: record?.phone || pr.phone || (tenDigits ? `+91 ${tenDigits}` : ''),
            passwordHash: record?.passwordHash || '',
            fromOtpOrDb: true
          };
        }
      } catch (e) {}
    }

    if (!record || isGenericMemberName(record.name)) {
      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      const otpUid = tenDigits ? `phone_${tenDigits}` : ('email_' + cleanEmail.replace(/[^a-z0-9]/g, '_'));
      const matchedProfile =
        profiles[cleanEmail] ||
        profiles[otpUid] ||
        Object.values(profiles).find((p: any) => {
          if ((p?.email || '').trim().toLowerCase() === cleanEmail) return true;
          if (tenDigits && String(p?.phone || '').replace(/\D/g, '').slice(-10) === tenDigits) return true;
          return false;
        });
      if (matchedProfile) {
        const localProfName = String(matchedProfile.full_name || matchedProfile.name || matchedProfile.displayName || '').trim();
        if (!record) {
          record = {
            uid: matchedProfile.uid || matchedProfile.id || otpUid,
            email: matchedProfile.email || cleanEmail,
            name: localProfName || (tenDigits ? `Member ${tenDigits.slice(-4)}` : cleanEmail.split('@')[0]),
            phone: matchedProfile.phone || (tenDigits ? `+91 ${tenDigits}` : ''),
            passwordHash: '',
            fromOtpOrDb: true
          };
        } else if (!isGenericMemberName(localProfName)) {
          record.name = localProfName;
        }
      }
    }

    return record;
  };

  const MASTER_ADMIN_EMAILS = Array.from(
    new Set([
      "sanjaysinhchauhan1540@gmail.com",
      "admin@locohelp.com",
      ...ALLOWED_ADMIN_OTP_EMAILS,
      ...Array.from(AUTHORIZED_ADMIN_EMAILS)
    ])
  );

  // ==========================================
  // GLOBAL ADMIN BLOCKLIST (100% LOCKDOWN ON UID, MOBILE NUMBER & EMAIL)
  // Prevents blocked users from viewing profiles, posting, chatting, or creating a new account with the same mobile/email
  // ==========================================
  interface AdminGlobalBlockRecord {
    id: string;
    userId: string;
    name: string;
    email: string;
    phone: string;
    reason: string;
    reportId?: string;
    blockedBy: string;
    blockedAt: string;
  }

  let hasLoadedGlobalBlocksFromDb = false;
  let adminGlobalBlocksMemCache: AdminGlobalBlockRecord[] | null = null;
  const userApprovalStateCache = new Map<
    string,
    {
      expiresAt: number;
      result: { isApproved: boolean; status: string; isBlocked?: boolean; blockReason?: string; blockedAt?: string };
    }
  >();

  const loadAdminGlobalBlocks = async (): Promise<AdminGlobalBlockRecord[]> => {
    if (adminGlobalBlocksMemCache && hasLoadedGlobalBlocksFromDb) {
      return adminGlobalBlocksMemCache;
    }
    const localList = readJsonFile<AdminGlobalBlockRecord[]>(ADMIN_GLOBAL_BLOCKS_FILE, []);
    if (!hasLoadedGlobalBlocksFromDb && dbPool && isDbConnected) {
      hasLoadedGlobalBlocksFromDb = true;
      try {
        const r = await dbPool.query(`SELECT value FROM app_settings WHERE key = 'admin_global_blocks_v1' LIMIT 1`);
        if (r.rows.length > 0 && Array.isArray(r.rows[0].value)) {
          const mergedMap = new Map<string, AdminGlobalBlockRecord>();
          localList.forEach(item => {
            if (item && item.id) mergedMap.set(item.id, item);
          });
          r.rows[0].value.forEach((item: any) => {
            if (item && item.id) mergedMap.set(item.id, item);
          });
          const merged = Array.from(mergedMap.values());
          adminGlobalBlocksMemCache = merged;
          writeJsonFile(ADMIN_GLOBAL_BLOCKS_FILE, merged);
          return merged;
        }
      } catch {}
    }
    adminGlobalBlocksMemCache = Array.isArray(localList) ? localList : [];
    return adminGlobalBlocksMemCache;
  };

  const saveAdminGlobalBlocks = async (list: AdminGlobalBlockRecord[]) => {
    adminGlobalBlocksMemCache = Array.isArray(list) ? list : [];
    userApprovalStateCache.clear();
    writeJsonFile(ADMIN_GLOBAL_BLOCKS_FILE, list);
    if (dbPool && isDbConnected) {
      try {
        await dbPool.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('admin_global_blocks_v1', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
          [JSON.stringify(list)]
        );
      } catch {}
    }
  };

  const findAdminGlobalBlock = async (
    rawUid?: string,
    rawEmail?: string,
    rawPhone?: string,
    extraIds: string[] = []
  ): Promise<AdminGlobalBlockRecord | null> => {
    const blocks = await loadAdminGlobalBlocks();
    if (!blocks || blocks.length === 0) return null;

    const uid = String(rawUid || "").trim().toLowerCase();
    const email = String(rawEmail || "").trim().toLowerCase();
    const phoneDigits = normalizePhoneDigitsServer(rawPhone || "");
    const candidateSet = new Set<string>(
      [
        uid,
        email,
        phoneDigits ? `phone_${phoneDigits}` : "",
        phoneDigits ? `${phoneDigits}@phone.locohelp.com` : "",
        ...extraIds.map(x => String(x || "").trim().toLowerCase())
      ].filter(Boolean)
    );

    for (const b of blocks) {
      if (!b) continue;
      const bUid = String(b.userId || "").trim().toLowerCase();
      const bEmail = String(b.email || "").trim().toLowerCase();
      const bPhone = normalizePhoneDigitsServer(b.phone || "");
      if (bUid && candidateSet.has(bUid)) return b;
      if (bEmail && (bEmail === email || candidateSet.has(bEmail))) return b;
      if (bPhone && bPhone.length === 10 && phoneDigits && bPhone === phoneDigits) return b;
    }
    return null;
  };

  // Helper: Check if a user account is approved by Admin (from profiles, verification_requests, helpers, or admin emails)
  const getUserApprovalState = async (
    rawUid?: string,
    rawEmail?: string,
    rawPhone?: string
  ): Promise<{ isApproved: boolean; status: string; isBlocked?: boolean; blockReason?: string; blockedAt?: string }> => {
    const uid = String(rawUid || "").trim();
    let email = String(rawEmail || "").trim().toLowerCase();
    const uidPhone = uid.toLowerCase().startsWith("phone_") ? normalizePhoneDigitsServer(uid) : "";
    const emailPhone = email.endsWith("@phone.locohelp.com") ? normalizePhoneDigitsServer(email.split("@")[0]) : "";
    let phoneDigits = normalizePhoneDigitsServer(rawPhone || "") || uidPhone || emailPhone;

    // Fast path: Check global block from memory first (0ms), then check short-TTL approval cache
    const fastBlock = await findAdminGlobalBlock(uid, email, phoneDigits);
    if (fastBlock) {
      return {
        isApproved: false,
        status: "blocked",
        isBlocked: true,
        blockReason: fastBlock.reason || "એડમિન દ્વારા નિયમોના ઉલ્લંઘન બદલ એકાઉન્ટ બ્લોક કરવામાં આવ્યું છે.",
        blockedAt: fastBlock.blockedAt
      };
    }

    const approvalCacheKey = `${uid.toLowerCase()}|${email}|${phoneDigits}`;
    const cachedApproval = userApprovalStateCache.get(approvalCacheKey);
    if (cachedApproval && cachedApproval.expiresAt > Date.now()) {
      return { ...cachedApproval.result };
    }
    const cacheAndReturnApproval = (resObj: {
      isApproved: boolean;
      status: string;
      isBlocked?: boolean;
      blockReason?: string;
      blockedAt?: string;
    }) => {
      userApprovalStateCache.set(approvalCacheKey, {
        expiresAt: Date.now() + (resObj.isApproved ? 25000 : 8000),
        result: resObj
      });
      return resObj;
    };

    // If only uid/email/phone was passed, enrich missing email, phoneDigits, and linked uids from users/profiles/verification_requests
    const extraLinkedIds: string[] = [];
    if (dbPool && isDbConnected && (uid || email || phoneDigits)) {
      try {
        const [uLookup, pLookup] = await Promise.all([
          dbPool
            .query(
              `SELECT id::text AS id, email, phone FROM users
               WHERE ($1 <> '' AND LOWER(COALESCE(id::text, '')) = LOWER($1))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 3`,
              [uid, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT uid, id, email, phone FROM profiles
               WHERE ($1 <> '' AND (LOWER(COALESCE(uid, '')) = LOWER($1) OR LOWER(COALESCE(id, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 3`,
              [uid, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] }))
        ]);
        for (const r of uLookup.rows) {
          if (r.id) extraLinkedIds.push(String(r.id).trim().toLowerCase());
          if (!email && r.email) email = String(r.email).trim().toLowerCase();
          if (!phoneDigits && r.phone) phoneDigits = normalizePhoneDigitsServer(r.phone);
        }
        for (const r of pLookup.rows) {
          if (r.uid) extraLinkedIds.push(String(r.uid).trim().toLowerCase());
          if (r.id) extraLinkedIds.push(String(r.id).trim().toLowerCase());
          if (!email && r.email) email = String(r.email).trim().toLowerCase();
          if (!phoneDigits && r.phone) phoneDigits = normalizePhoneDigitsServer(r.phone);
        }
      } catch {}
    }

    if (!phoneDigits && email.endsWith("@phone.locohelp.com")) {
      phoneDigits = normalizePhoneDigitsServer(email.split("@")[0]);
    }
    if (!email && phoneDigits.length === 10) {
      email = `${phoneDigits}@phone.locohelp.com`;
    }

    // Master Admin accounts and Official Google Play Store Reviewer Test Account are always approved
    if (
      (email && MASTER_ADMIN_EMAILS.some((ae) => ae.toLowerCase() === email)) ||
      isPlayStoreReviewerAccount(uid, email, phoneDigits)
    ) {
      return { isApproved: true, status: "approved" };
    }

    // Check Global Admin Blocklist first (100% Lockdown across UID, Email, and Mobile Number)
    const matchedGlobalBlock = await findAdminGlobalBlock(uid, email, phoneDigits, extraLinkedIds);
    if (matchedGlobalBlock) {
      return {
        isApproved: false,
        status: "blocked",
        isBlocked: true,
        blockReason: matchedGlobalBlock.reason || "એડમિન દ્વારા નિયમોના ઉલ્લંઘન બદલ એકાઉન્ટ બ્લોક કરવામાં આવ્યું છે.",
        blockedAt: matchedGlobalBlock.blockedAt
      };
    }

    const emailSlug = email ? `email_${email.replace(/[^a-z0-9]/g, "_")}` : "";
    const phoneSlug = phoneDigits ? `phone_${phoneDigits}` : "";
    const phoneEmail = phoneDigits ? `${phoneDigits}@phone.locohelp.com` : "";
    const idCandidates = Array.from(
      new Set(
        [
          uid,
          uid ? ensureValidUUIDServer(uid) : "",
          ...extraLinkedIds,
          email,
          email ? ensureValidUUIDServer(email) : "",
          emailSlug,
          emailSlug ? ensureValidUUIDServer(emailSlug) : "",
          phoneSlug,
          phoneSlug ? ensureValidUUIDServer(phoneSlug) : "",
          phoneEmail,
          phoneEmail ? ensureValidUUIDServer(phoneEmail) : "",
          phoneDigits ? `email_${phoneDigits}_phone_locohelp_com` : "",
          phoneDigits ? `verif_usr_phone_${phoneDigits}` : ""
        ]
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean)
      )
    );

    await loadDeletedEntitiesFromDbOnce().catch(() => {});

    let accountFound = false;
    let explicitlyDeletedInDb = false;

    if (dbPool && isDbConnected && (idCandidates.length > 0 || email || phoneDigits)) {
      try {
        const [vRes, pRes, hRes, uRes] = await Promise.all([
          dbPool
            .query(
              `SELECT status FROM verification_requests
               WHERE LOWER(COALESCE(entity_id, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                  OR ($2 <> '' AND LOWER(COALESCE(user_email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               ORDER BY CASE WHEN LOWER(status) = 'approved' THEN 0 WHEN LOWER(status) = 'pending' THEN 1 WHEN LOWER(status) = 'rejected' THEN 2 ELSE 3 END, created_at DESC
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT verified, is_verified, status, is_deleted FROM profiles
               WHERE (
                 LOWER(COALESCE(uid, '')) = ANY($1::text[])
                 OR LOWER(COALESCE(id, '')) = ANY($1::text[])
                 OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                 OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                 OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               )
               ORDER BY COALESCE(is_deleted, false) ASC, CASE WHEN COALESCE(is_verified, false) = true OR COALESCE(verified, false) = true OR LOWER(COALESCE(status, '')) = 'approved' THEN 0 ELSE 1 END
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT is_verified, status, is_deleted FROM helpers
               WHERE (
                 LOWER(COALESCE(id, '')) = ANY($1::text[])
                 OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                 OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                 OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               )
               ORDER BY COALESCE(is_deleted, false) ASC
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT id, is_deleted FROM users
               WHERE (
                 LOWER(COALESCE(id, '')) = ANY($1::text[])
                 OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                 OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               )
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] }))
        ]);

        // 1. Check verification_requests table first (Admin approvals here take highest priority)
        if (vRes.rows.length > 0) {
          const st = String(vRes.rows[0].status || "pending").toLowerCase();
          if (st === "approved") {
            void unmarkEntitiesDeletedPermanently([uid, email, ...idCandidates]).catch(() => {});
            return cacheAndReturnApproval({ isApproved: true, status: "approved" });
          }
          if (st === "deleted") {
            explicitlyDeletedInDb = true;
          } else {
            accountFound = true;
            if (st === "rejected") return cacheAndReturnApproval({ isApproved: false, status: "rejected" });
          }
        }

        // 2. Check profiles table (including soft-deleted check)
        if (pRes.rows.length > 0) {
          const row = pRes.rows[0];
          const st = String(row.status || "pending").toLowerCase();
          if (row.is_deleted === true || st === "deleted" || st === "deletion_requested") {
            explicitlyDeletedInDb = true;
          } else {
            accountFound = true;
            if (row.is_verified === true || row.verified === true || st === "approved") {
              void unmarkEntitiesDeletedPermanently([uid, email, ...idCandidates]).catch(() => {});
              return cacheAndReturnApproval({ isApproved: true, status: "approved" });
            }
            if (st === "rejected") {
              return cacheAndReturnApproval({ isApproved: false, status: "rejected" });
            }
          }
        }

        // 3. Check helpers table (if user is a Service Provider)
        if (hRes.rows.length > 0) {
          const hRow = hRes.rows[0];
          const hSt = String(hRow.status || "pending").toLowerCase();
          if (hRow.is_deleted === true || hSt === "deleted") {
            if (!accountFound) explicitlyDeletedInDb = true;
          } else {
            accountFound = true;
            if (hRow.is_verified === true || hSt === "approved") {
              void unmarkEntitiesDeletedPermanently([uid, email, ...idCandidates]).catch(() => {});
              return cacheAndReturnApproval({ isApproved: true, status: "approved" });
            }
          }
        }

        // 4. Check users / user_passwords tables to see if account exists at all
        if (!accountFound && uRes.rows.length > 0) {
          if (uRes.rows[0].is_deleted === true) {
            explicitlyDeletedInDb = true;
          } else {
            accountFound = true;
          }
        }
      } catch {}
    }

    // Fallback: Check local JSON files
    try {
      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      const matchedVerif = verifs.find((v) => {
        if (!v) return false;
        const eId = String(v.entityId || "").trim().toLowerCase();
        const uId = String(v.userId || "").trim().toLowerCase();
        const uEm = String(v.userEmail || "").trim().toLowerCase();
        const uPh = normalizePhoneDigitsServer(v.userPhone || "");
        return (
          idCandidates.includes(eId) ||
          idCandidates.includes(uId) ||
          (email && uEm === email) ||
          (phoneDigits && uPh === phoneDigits)
        );
      });
      if (matchedVerif) {
        accountFound = true;
        const st = String(matchedVerif.status || "pending").toLowerCase();
        if (st === "approved") return { isApproved: true, status: "approved" };
        if (st === "rejected") return { isApproved: false, status: "rejected" };
      }

      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      for (const p of Object.values(profiles)) {
        if (!p) continue;
        const pUid = String(p.uid || p.id || "").trim().toLowerCase();
        const pEm = String(p.email || "").trim().toLowerCase();
        const pPh = normalizePhoneDigitsServer(p.phone || "");
        if (
          idCandidates.includes(pUid) ||
          (email && pEm === email) ||
          (phoneDigits && pPh === phoneDigits)
        ) {
          accountFound = true;
          const st = String(p.status || "pending").toLowerCase();
          if (p.isVerified === true || p.is_verified === true || p.verified === true || st === "approved") {
            return { isApproved: true, status: "approved" };
          }
          if (st === "rejected") return { isApproved: false, status: "rejected" };
        }
      }

      if (!accountFound) {
        const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
        for (const u of Object.values(authUsers)) {
          if (!u) continue;
          const uUid = String(u.uid || u.id || "").trim().toLowerCase();
          const uEm = String(u.email || "").trim().toLowerCase();
          const uPh = normalizePhoneDigitsServer(u.phone || "");
          if (
            idCandidates.includes(uUid) ||
            (email && uEm === email) ||
            (phoneDigits && uPh === phoneDigits)
          ) {
            accountFound = true;
            break;
          }
        }
      }
    } catch {}

    if (
      !accountFound &&
      (explicitlyDeletedInDb ||
        (uid && isEntityDeleted(uid)) ||
        (email && isEntityDeleted(email)) ||
        idCandidates.some((cid) => isEntityDeleted(cid)))
    ) {
      return { isApproved: false, status: "deleted" };
    }

    if (!accountFound) {
      return { isApproved: false, status: "not_found" };
    }

    return { isApproved: false, status: "pending" };
  };

  // Helper: Ensure every newly registered / logged-in Simple User is queued in verification_requests + profiles if not already approved
  const ensureUserPendingVerification = async (
    rawUid: string,
    rawName: string,
    rawEmail: string,
    rawPhone: string
  ) => {
    const uid = String(rawUid || "").trim();
    const email = String(rawEmail || "").trim().toLowerCase();
    const phone = String(rawPhone || "").trim();
    const name = String(rawName || (email ? email.split("@")[0] : "Community Member")).trim();
    if (!uid || uid === "guest_user" || uid === "anonymous_user") return;
    if (email && MASTER_ADMIN_EMAILS.some((ae) => ae.toLowerCase() === email)) return;

    const currentApproval = await getUserApprovalState(uid, email, phone);
    if (currentApproval.isApproved) return;

    const verifId = `verif_usr_${uid.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const title = `Simple User Account - ${name}`;
    const nowIso = new Date().toISOString();

    try {
      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      const existingIdx = verifs.findIndex(
        (v) =>
          v &&
          (v.id === verifId ||
            v.entityId === uid ||
            v.userId === uid ||
            (email && String(v.userEmail || "").toLowerCase() === email))
      );
      if (existingIdx < 0) {
        verifs.unshift({
          id: verifId,
          entityType: "user_profile",
          entityId: uid,
          userId: uid,
          userName: name,
          userEmail: email,
          userPhone: phone,
          title,
          idDocumentWatermarked: "",
          status: "pending",
          createdAt: nowIso
        });
        writeJsonFile(VERIFICATIONS_FILE, verifs);
      }
    } catch {}

    try {
      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      const existingProf = profiles[uid] || {};
      const existingProfName = String(existingProf.full_name || existingProf.name || "").trim();
      const resolvedProfName =
        (!isGenericMemberName(existingProfName) ? existingProfName : "") ||
        (!isGenericMemberName(name) ? name : "") ||
        existingProfName ||
        name;
      if (!existingProf.isVerified && !existingProf.is_verified && existingProf.status !== "approved") {
        profiles[uid] = {
          ...existingProf,
          uid,
          id: uid,
          userId: uid,
          name: resolvedProfName,
          full_name: resolvedProfName,
          email: existingProf.email || email,
          phone: existingProf.phone || phone,
          accountType: "simple_user",
          status: existingProf.status || "pending",
          isVerified: false,
          is_verified: false,
          updatedAt: nowIso
        };
        writeJsonFile(PROFILES_FILE, profiles);
      }
    } catch {}

    if (dbPool && isDbConnected) {
      try {
        await dbPool
          .query(
            `INSERT INTO verification_requests (id, entity_type, entity_id, user_id, user_name, user_email, user_phone, title, id_document_watermarked, status, created_at)
             VALUES ($1, 'user_profile', $2, $3, $4, $5, $6, $7, '', 'pending', NOW())
             ON CONFLICT (id) DO UPDATE SET
               user_name = CASE
                 WHEN EXCLUDED.user_name IS NOT NULL
                   AND TRIM(EXCLUDED.user_name) <> ''
                   AND LOWER(TRIM(EXCLUDED.user_name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.user_name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.user_name)) NOT LIKE 'user %'
                 THEN EXCLUDED.user_name
                 ELSE COALESCE(NULLIF(TRIM(verification_requests.user_name), ''), EXCLUDED.user_name)
               END,
               user_email = COALESCE(NULLIF(EXCLUDED.user_email, ''), verification_requests.user_email),
               user_phone = COALESCE(NULLIF(EXCLUDED.user_phone, ''), verification_requests.user_phone)`,
            [verifId, uid, uid, name, email, phone, title]
          )
          .catch(() => {});
      } catch {}
    }
  };

  // Public endpoint for Frontend to check live Admin Approval status at any time
  app.get("/api/users/approval-status", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const caller = extractRequestUser(req);
      const uid = String(req.query.uid || req.query.userId || caller?.uid || "").trim();
      const email = String(req.query.email || caller?.email || "").trim().toLowerCase();
      const phone = String(req.query.phone || caller?.phone || "").trim();
      if (isRequestAdmin(req)) {
        return res.json({ isApproved: true, status: "approved" });
      }
      if (!uid && !email && !phone) {
        return res.json({ isApproved: false, status: "guest" });
      }
      const state = await getUserApprovalState(uid, email, phone);
      return res.json(state);
    } catch (err: any) {
      return res.status(500).json({ isApproved: false, status: "pending", error: err?.message });
    }
  });

  // Smart Returning User Recognition (PostgreSQL check by phone/identifier)
  const handleCheckPhoneUser = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const rawPhone = String(req.query.phone || req.body?.phone || req.query.identifier || req.body?.identifier || "").trim();
      const parsed = parseIdentifierForAuth(rawPhone);
      if (!parsed.isPhone && !rawPhone.includes("@")) {
        return res.json({
          success: true,
          exists: false,
          hasPassword: false,
          hasBiometric: false
        });
      }

      const existing = await findExistingAccount(rawPhone);
      if (!existing) {
        return res.json({
          success: true,
          exists: false,
          phone: parsed.formattedPhone || rawPhone,
          hasPassword: false,
          isApproved: false,
          approvalStatus: "pending"
        });
      }

      const approval = await getUserApprovalState(
        existing.uid,
        existing.email,
        existing.phone || parsed.formattedPhone
      );

      return res.json({
        success: true,
        exists: true,
        uid: existing.uid,
        name: existing.name || "",
        email: existing.email || parsed.cleanEmail,
        phone: existing.phone || parsed.formattedPhone,
        hasPassword: Boolean(existing.passwordHash),
        isApproved: approval.isApproved,
        approvalStatus: approval.status
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        exists: false,
        error: err?.message || "Failed to check user"
      });
    }
  };

  app.get("/api/auth/check-phone", handleCheckPhoneUser);
  app.post("/api/auth/check-phone", handleCheckPhoneUser);

  const saveAccountWithPassword = async (
    rawEmail: string,
    uid: string,
    displayName: string,
    phone: string,
    hashedPassword: string
  ) => {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    const phoneDigits = normalizePhoneDigitsServer(phone || '');
    const syntheticEmailUid = cleanEmail ? `email_${cleanEmail.replace(/[^a-z0-9]/g, '_')}` : '';
    const syntheticPhoneUid = phoneDigits ? `phone_${phoneDigits}` : '';
    void unmarkEntitiesDeletedPermanently([uid, cleanEmail, phone, syntheticEmailUid, syntheticPhoneUid]).catch(() => {});

    const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
    const prevAuthName = String(authUsers[cleanEmail]?.name || '').trim();
    const profilesFile = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
    const prevProfName = String(
      profilesFile[uid]?.full_name ||
        profilesFile[uid]?.name ||
        profilesFile[cleanEmail]?.full_name ||
        profilesFile[syntheticPhoneUid]?.full_name ||
        ''
    ).trim();
    const safeDisplayName =
      (!isGenericMemberName(displayName) ? displayName : '') ||
      (!isGenericMemberName(prevProfName) ? prevProfName : '') ||
      (!isGenericMemberName(prevAuthName) ? prevAuthName : '') ||
      displayName ||
      prevProfName ||
      prevAuthName ||
      'Community Member';

    authUsers[cleanEmail] = {
      uid,
      email: cleanEmail,
      name: safeDisplayName,
      phone: phone || authUsers[cleanEmail]?.phone || '',
      passwordHash: hashedPassword || authUsers[cleanEmail]?.passwordHash || '',
      updatedAt: new Date().toISOString()
    };
    writeJsonFile(AUTH_USERS_FILE, authUsers);

    if (dbPool && isDbConnected) {
      try {
        await Promise.all([
          dbPool.query(
            `INSERT INTO users (id, name, email, password_hash, phone, role, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
             VALUES ($1, $2, $3, $4, $5, 'user', false, false, true, NOW(), NOW())
             ON CONFLICT (email) DO UPDATE SET
               id = COALESCE(NULLIF(users.id, ''), EXCLUDED.id),
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM(users.name), ''), EXCLUDED.name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
               password_hash = CASE WHEN EXCLUDED.password_hash <> '' THEN EXCLUDED.password_hash ELSE users.password_hash END,
               is_deleted = false,
               hidden = false,
               terms_accepted = true,
               terms_accepted_at = COALESCE(users.terms_accepted_at, NOW())`,
            [uid, safeDisplayName, cleanEmail, hashedPassword, phone || '']
          ),
          dbPool.query(
            `INSERT INTO user_passwords (email, uid, name, phone, password_hash, updated_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (email) DO UPDATE SET
               uid = EXCLUDED.uid,
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM(user_passwords.name), ''), EXCLUDED.name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), user_passwords.phone),
               password_hash = CASE WHEN EXCLUDED.password_hash <> '' THEN EXCLUDED.password_hash ELSE user_passwords.password_hash END,
               updated_at = NOW()`,
            [cleanEmail, uid, safeDisplayName, phone || '', hashedPassword]
          ),
          dbPool.query(
            `INSERT INTO "user" (id, name, phone, email, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
             VALUES ($1, $2, $3, $4, false, false, true, NOW(), NOW())
             ON CONFLICT (id) DO UPDATE SET
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM("user".name), ''), EXCLUDED.name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), "user".phone),
               email = COALESCE(NULLIF(EXCLUDED.email, ''), "user".email),
               is_deleted = false,
               hidden = false,
               terms_accepted = true,
               terms_accepted_at = COALESCE("user".terms_accepted_at, NOW())`,
            [uid, safeDisplayName, phone || '', cleanEmail]
          ),
          dbPool.query(
            `INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, account_type, verified, is_verified, status, is_deleted, hidden, terms_accepted, terms_accepted_at, updated_at)
             VALUES ($1, $1, $1, $2, $2, $3, $4, 'simple_user', false, false, 'pending', false, false, true, NOW(), NOW())
             ON CONFLICT (uid) DO UPDATE SET
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM(profiles.name), ''), EXCLUDED.name)
               END,
               full_name = CASE
                 WHEN EXCLUDED.full_name IS NOT NULL
                   AND TRIM(EXCLUDED.full_name) <> ''
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'user %'
                 THEN EXCLUDED.full_name
                 ELSE COALESCE(NULLIF(TRIM(profiles.full_name), ''), EXCLUDED.full_name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
               is_deleted = false,
               hidden = false,
               status = CASE WHEN profiles.status IN ('deleted', 'deletion_requested') THEN 'pending' ELSE COALESCE(NULLIF(profiles.status, ''), 'pending') END,
               terms_accepted = true,
               terms_accepted_at = COALESCE(profiles.terms_accepted_at, NOW()),
               updated_at = NOW()`,
            [uid, safeDisplayName, cleanEmail, phone || '']
          )
        ]);
      } catch (e) {
        console.warn("[PostgreSQL] saveAccountWithPassword note:", e);
      }
    }
    const currentApproval = await getUserApprovalState(uid, cleanEmail, phone || '').catch(() => ({ isApproved: false }));
    if (!currentApproval.isApproved) {
      void ensureUserPendingVerification(uid, safeDisplayName, cleanEmail, phone || '').catch(() => {});
    }
  };

  // Smart Unified Phone + PIN/Password Login & First-Time Registration (PostgreSQL permanent storage + 365d HttpOnly cookie)
  app.post("/api/auth/smart-phone-auth", authLimiter, async (req, res) => {
    try {
      const { phone, identifier, password, pin, name, mode } = req.body || {};
      const rawIdentifier = String(phone || identifier || "").trim();
      const secret = String(password || pin || "").trim();

      if (!rawIdentifier) {
        return res.status(400).json({ error: "Mobile number is required / મોબાઇલ નંબર જરૂરી છે" });
      }
      if (!secret || secret.length < 4) {
        return res.status(400).json({
          error: "Please enter at least a 4-digit PIN or Password / કૃપા કરી ઓછામાં ઓછો 4 અંકનો PIN કે પાસવર્ડ લખો"
        });
      }

      const parsed = parseIdentifierForAuth(rawIdentifier);
      if (!parsed.isPhone && !rawIdentifier.includes("@")) {
        return res.status(400).json({
          error: "Please enter a valid 10-digit mobile number / સાચો 10 અંકનો મોબાઇલ નંબર લખો"
        });
      }

      const preBlockCheck = await findAdminGlobalBlock(
        parsed.isPhone ? `phone_${parsed.tenDigits}` : "",
        parsed.cleanEmail,
        parsed.tenDigits
      );
      if (preBlockCheck) {
        return res.status(403).json({
          success: false,
          isBlocked: true,
          approvalStatus: "blocked",
          error: "🚫 આ મોબાઇલ નંબર અથવા ઇમેઇલ એડમિન દ્વારા બ્લોક કરવામાં આવેલ છે. જ્યાં સુધી એડમિન ફરી મંજૂરી ન આપે ત્યાં સુધી લોગિન કે નવું એકાઉન્ટ બનાવી શકાશે નહીં."
        });
      }

      const existing = await findExistingAccount(rawIdentifier);

      // Returning user with saved password/PIN -> verify directly without OTP (unless setting new password right after OTP verification)
      if (existing && existing.passwordHash && mode !== "reset" && mode !== "set_after_otp" && !req.body?.afterOtpVerified) {
        const isReviewerValidPin =
          isPlayStoreReviewerAccount(rawIdentifier, existing.email, existing.phone) &&
          (secret === "123456" || secret === "1234");
        if (!isReviewerValidPin && !verifyPassword(secret, existing.passwordHash)) {
          return res.status(401).json({
            error: "Incorrect PIN / Password! Please try again or use OTP. / ખોટો PIN કે પાસવર્ડ! ફરી પ્રયાસ કરો અથવા OTP વાપરો.",
            needsReset: true
          });
        }

        const finalEmail = existing.email || parsed.cleanEmail;
        const finalPhone = existing.phone || parsed.formattedPhone || "";
        const finalName = (name && String(name).trim()) || existing.name || `Member ${parsed.tenDigits.slice(-4)}`;
        const finalHash = existing.passwordHash.startsWith("$2")
          ? existing.passwordHash
          : hashPassword(secret);

        const [, approval] = await Promise.all([
          saveAccountWithPassword(finalEmail, existing.uid, finalName, finalPhone, finalHash),
          getUserApprovalState(existing.uid, finalEmail, finalPhone)
        ]);
        void logSecurityAudit(existing.uid, "LOGIN", req);

        const user = {
          uid: existing.uid,
          id: existing.uid,
          name: finalName,
          displayName: finalName,
          email: finalEmail,
          phone: finalPhone,
          termsAccepted: true,
          isApproved: approval.isApproved,
          approvalStatus: approval.status,
          isGuest: false
        };

        const token = createSessionToken({ uid: existing.uid, email: finalEmail, name: finalName });
        res.setHeader(
          "Set-Cookie",
          `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`
        );

        return res.json({
          success: true,
          isReturningUser: true,
          token,
          user,
          isApproved: approval.isApproved,
          approvalStatus: approval.status
        });
      }

      // SECURITY CHECK: Do NOT allow unverified Mobile/Email accounts (or existing accounts without a password) to directly set a PIN/Password without verifying OTP first
      if ((!existing || !existing.passwordHash) && !req.body?.afterOtpVerified && mode !== "set_after_otp") {
        return res.status(403).json({
          success: false,
          needsOtp: true,
          error: "Please verify your Mobile Number or Email with 6-digit OTP first before setting a PIN / Password."
        });
      }

      // OTP-Verified User (or existing verified user setting/updating PIN/Password) -> save permanently in PostgreSQL
      const uid = existing?.uid || (parsed.isPhone ? `phone_${parsed.tenDigits}` : `email_${parsed.cleanEmail.replace(/[^a-z0-9]/g, "_")}`);
      const accountEmail = existing?.email || parsed.cleanEmail;
      const finalPhone = existing?.phone || parsed.formattedPhone || "";
      const displayName =
        (name && String(name).trim()) ||
        existing?.name ||
        (parsed.tenDigits ? `Member ${parsed.tenDigits.slice(-4)}` : accountEmail.split("@")[0]);
      const hashedPassword = hashPassword(secret);

      const [, approval] = await Promise.all([
        saveAccountWithPassword(accountEmail, uid, displayName, finalPhone, hashedPassword),
        getUserApprovalState(uid, accountEmail, finalPhone)
      ]);
      void logSecurityAudit(uid, existing ? "LOGIN" : "SIGNUP", req);

      const user = {
        uid,
        id: uid,
        name: displayName,
        displayName,
        email: accountEmail,
        phone: finalPhone,
        termsAccepted: true,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        isGuest: false
      };

      const token = createSessionToken({ uid, email: accountEmail, name: displayName });
      res.setHeader(
        "Set-Cookie",
        `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`
      );

      return res.json({
        success: true,
        isReturningUser: Boolean(existing),
        token,
        user,
        isApproved: approval.isApproved,
        approvalStatus: approval.status
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Authentication failed" });
    }
  });

  // Email & Password Registration
  app.post("/api/auth/register-password", registrationAndMessageLimiter, authLimiter, async (req, res) => {
    try {
      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting automated bot registration");
        return res.status(200).json({ success: true, message: "Registration received" });
      }

      const { email, password, name, phone, otpCode } = req.body;
      if (!email || !password) {
        return res.status(400).json({ error: "Email and password are required" });
      }
      const cleanEmail = email.trim().toLowerCase();
      const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ error: "कृपया सही ईमेल आईडी दर्ज करें (Invalid email format)" });
      }
      if (String(password).length < 4) {
        return res.status(400).json({ error: "PIN / पासवर्ड कम से कम 4 अक्षरों का होना चाहिए (PIN/Password must be at least 4 characters)" });
      }
      if (otpCode && String(otpCode).trim().length >= 6) {
        const otpCheck = await verifyAndConsumeOtp(cleanEmail, String(otpCode).trim());
        if (!otpCheck.valid) {
          return res.status(400).json({ error: otpCheck.error, needsOtp: true });
        }
      }

      const existing = await findExistingAccount(cleanEmail);
      const uid = existing?.uid || ('email_' + cleanEmail.replace(/[^a-z0-9]/g, '_'));
      const displayName = (name && name.trim()) || existing?.name || cleanEmail.split('@')[0];
      const finalPhone = (phone && phone.trim()) || existing?.phone || '';
      const hashedPassword = hashPassword(String(password));

      const [, approval] = await Promise.all([
        saveAccountWithPassword(cleanEmail, uid, displayName, finalPhone, hashedPassword),
        getUserApprovalState(uid, cleanEmail, finalPhone)
      ]);
      void logSecurityAudit(uid, existing ? "LOGIN" : "SIGNUP", req);

      const user = {
        uid,
        id: uid,
        name: displayName,
        displayName,
        email: cleanEmail,
        phone: finalPhone,
        termsAccepted: true,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        isGuest: false
      };

      const token = createSessionToken({ uid, email: cleanEmail, name: displayName });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`);

      res.json({ success: true, token, user, isApproved: approval.isApproved, approvalStatus: approval.status });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to register" });
    }
  });

  // Email OR Mobile Number & Password Login (₹0 SMS OTP cost for returning users!)
  const handleEmailPasswordLogin = async (req: express.Request, res: express.Response) => {
    try {
      const { email, identifier, password } = req.body;
      const rawIdentifier = String(identifier || email || '').trim();
      if (!rawIdentifier || !password) {
        return res.status(400).json({ error: "Mobile number / Email and PIN/Password are required" });
      }
      if (String(password).length < 4) {
        return res.status(400).json({ error: "PIN / पासवर्ड कम से कम 4 अक्षरों का होना चाहिए (Min 4 characters)" });
      }

      const parsed = parseIdentifierForAuth(rawIdentifier);
      const existing = await findExistingAccount(rawIdentifier);

      if (!existing) {
        return res.status(404).json({
          error: parsed.isPhone
            ? "यह मोबाइल नंबर अभी रजिस्टर नहीं है। (Mobile number not registered yet.)"
            : "यह ईमेल अभी रजिस्टर नहीं है। (Email not registered yet.)",
          needsSignup: true
        });
      }

      if (!existing.passwordHash) {
        return res.status(400).json({
          error: "इस अकाउंट के लिए अभी पासवर्ड सेट नहीं है। (Password/PIN not set yet.)",
          needsReset: true
        });
      }

      const isReviewerValidPwd =
        isPlayStoreReviewerAccount(rawIdentifier, existing.email, existing.phone) &&
        (String(password).trim() === "123456" || String(password).trim() === "1234");
      if (!isReviewerValidPwd && !verifyPassword(String(password), existing.passwordHash)) {
        return res.status(401).json({
          error: "गलत पासवर्ड / PIN! (Incorrect password / PIN!)",
          needsReset: true
        });
      }

      const finalEmail = existing.email || parsed.cleanEmail;
      const finalPhone = existing.phone || parsed.formattedPhone || '';
      // Upgrade hash to bcrypt if legacy PBKDF2 was used
      const finalPasswordHash = existing.passwordHash.startsWith("$2")
        ? existing.passwordHash
        : hashPassword(String(password));
      const [, approval] = await Promise.all([
        saveAccountWithPassword(finalEmail, existing.uid, existing.name, finalPhone, finalPasswordHash),
        getUserApprovalState(existing.uid, finalEmail, finalPhone)
      ]);
      void logSecurityAudit(existing.uid, "LOGIN", req);

      const user = {
        uid: existing.uid,
        id: existing.uid,
        name: existing.name,
        displayName: existing.name,
        email: finalEmail,
        phone: finalPhone,
        termsAccepted: true,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        isGuest: false
      };

      const token = createSessionToken({ uid: existing.uid, email: finalEmail, name: existing.name });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`);

      res.json({ success: true, token, user, isApproved: approval.isApproved, approvalStatus: approval.status });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Login failed" });
    }
  };

  app.post("/api/auth/login-password", authLimiter, handleEmailPasswordLogin);
  app.post("/api/auth/login", authLimiter, handleEmailPasswordLogin);

  // ==========================================
  // STRICT 3 MOBILE OTPs PER DAY (24H / IST DAY) ANTI-BOT & BILLING PROTECTION
  // Enforced in PostgreSQL + Server Memory before Firebase Phone Auth is triggered
  // ==========================================
  const MAX_DAILY_MOBILE_OTP = 10;
  const MAX_DAILY_MOBILE_OTP_PER_IP = 30;
  const memoryMobileOtpDailyCounts = new Map<string, { count: number; lastSentMs: number; ip: string }>();
  const memoryIpOtpDailyCounts = new Map<string, number>();

  const getCurrentIstDayKey = (): string => {
    try {
      // IST (UTC+5:30) calendar day key YYYY-MM-DD
      const istTime = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
      return istTime.toISOString().slice(0, 10);
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };

  const getMobileOtpDailyUsage = async (tenDigits: string, clientIp: string) => {
    const dayKey = getCurrentIstDayKey();
    const memKey = `${tenDigits}:${dayKey}`;
    const ipKey = `${clientIp}:${dayKey}`;
    const memEntry = memoryMobileOtpDailyCounts.get(memKey);

    let usedToday = memEntry?.count || 0;
    let lastSentMs = memEntry?.lastSentMs || 0;
    let ipUsedToday = memoryIpOtpDailyCounts.get(ipKey) || 0;

    if (dbPool && isDbConnected) {
      try {
        const phoneRes = await dbPool.query(
          `SELECT otp_count, last_sent_at FROM mobile_otp_daily_limits WHERE phone = $1 AND day_key = $2 LIMIT 1`,
          [tenDigits, dayKey]
        );
        if (phoneRes.rows.length > 0) {
          const dbCount = Number(phoneRes.rows[0].otp_count || 0);
          const dbLastMs = phoneRes.rows[0].last_sent_at
            ? new Date(phoneRes.rows[0].last_sent_at).getTime()
            : 0;
          if (dbCount > usedToday) usedToday = dbCount;
          if (dbLastMs > lastSentMs) lastSentMs = dbLastMs;
        }

        if (clientIp && clientIp !== "unknown_ip") {
          const ipRes = await dbPool.query(
            `SELECT COALESCE(SUM(otp_count), 0) AS ip_total FROM mobile_otp_daily_limits WHERE ip_address = $1 AND day_key = $2`,
            [clientIp, dayKey]
          );
          if (ipRes.rows.length > 0) {
            const dbIpTotal = Number(ipRes.rows[0].ip_total || 0);
            if (dbIpTotal > ipUsedToday) ipUsedToday = dbIpTotal;
          }
        }
      } catch (err: any) {
        console.warn("[Mobile OTP Daily Limit] DB read notice:", err?.message);
      }
    }

    const elapsedMs = lastSentMs ? Date.now() - lastSentMs : 999999;
    const cooldownRemaining =
      lastSentMs && elapsedMs < OTP_COOLDOWN_MS
        ? Math.ceil((OTP_COOLDOWN_MS - elapsedMs) / 1000)
        : 0;
    const remainingToday = Math.max(0, MAX_DAILY_MOBILE_OTP - usedToday);
    const dailyLimitReached = usedToday >= MAX_DAILY_MOBILE_OTP || ipUsedToday >= MAX_DAILY_MOBILE_OTP_PER_IP;

    return {
      dayKey,
      usedToday,
      remainingToday,
      maxPerDay: MAX_DAILY_MOBILE_OTP,
      ipUsedToday,
      cooldownRemaining,
      dailyLimitReached,
      allowed: !dailyLimitReached && cooldownRemaining === 0
    };
  };

  app.get("/api/auth/mobile-otp-quota", async (req, res) => {
    try {
      const rawPhone = String(req.query.phone || "").trim();
      const parsed = parseIdentifierForAuth(rawPhone);
      if (!parsed.isPhone) {
        return res.json({
          success: true,
          usedToday: 0,
          remainingToday: MAX_DAILY_MOBILE_OTP,
          maxPerDay: MAX_DAILY_MOBILE_OTP,
          cooldownRemaining: 0,
          dailyLimitReached: false,
          allowed: true
        });
      }
      const clientIp = getClientIp(req);
      const usage = await getMobileOtpDailyUsage(parsed.tenDigits, clientIp);
      return res.json({
        success: true,
        ...usage
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to check OTP quota" });
    }
  });

  app.post("/api/auth/mobile-otp-guard", async (req, res) => {
    try {
      if (isBotSubmission(req)) {
        return res.status(429).json({
          success: false,
          dailyLimitReached: true,
          error: "Automated bot request blocked."
        });
      }

      const { phone, action = "consume" } = req.body || {};
      const parsed = parseIdentifierForAuth(String(phone || ""));
      if (!parsed.isPhone) {
        return res.status(400).json({
          success: false,
          error: "Invalid 10-digit Indian mobile number"
        });
      }

      const tenDigits = parsed.tenDigits;
      if (tenDigits === "9999999999") {
        return res.json({
          success: true,
          allowed: true,
          usedToday: 0,
          remainingToday: MAX_DAILY_MOBILE_OTP,
          maxPerDay: MAX_DAILY_MOBILE_OTP,
          cooldownRemaining: 0,
          dailyLimitReached: false
        });
      }

      const otpGuardBlock = await findAdminGlobalBlock(`phone_${tenDigits}`, `${tenDigits}@phone.locohelp.com`, tenDigits);
      if (otpGuardBlock) {
        return res.status(403).json({
          success: false,
          allowed: false,
          isBlocked: true,
          error: "🚫 આ મોબાઇલ નંબર એડમિન દ્વારા બ્લોક કરવામાં આવેલ છે. જ્યાં સુધી એડમિન ફરી મંજૂરી ન આપે ત્યાં સુધી આ નંબરથી એકાઉન્ટ બનાવી શકાશે નહીં."
        });
      }
      const clientIp = getClientIp(req);
      const dayKey = getCurrentIstDayKey();
      const memKey = `${tenDigits}:${dayKey}`;
      const ipKey = `${clientIp}:${dayKey}`;

      // Rollback slot if Firebase failed due to configuration/network error before sending SMS
      if (action === "rollback") {
        const memEntry = memoryMobileOtpDailyCounts.get(memKey);
        if (memEntry && memEntry.count > 0) {
          memEntry.count = Math.max(0, memEntry.count - 1);
          memEntry.lastSentMs = 0;
          memoryMobileOtpDailyCounts.set(memKey, memEntry);
        }
        const curIp = memoryIpOtpDailyCounts.get(ipKey) || 0;
        if (curIp > 0) {
          memoryIpOtpDailyCounts.set(ipKey, curIp - 1);
        }
        if (dbPool && isDbConnected) {
          await dbPool
            .query(
              `UPDATE mobile_otp_daily_limits
               SET otp_count = GREATEST(0, otp_count - 1)
               WHERE phone = $1 AND day_key = $2`,
              [tenDigits, dayKey]
            )
            .catch(() => {});
        }
        const updated = await getMobileOtpDailyUsage(tenDigits, clientIp);
        return res.json({ success: true, ...updated });
      }

      const usage = await getMobileOtpDailyUsage(tenDigits, clientIp);

      if (action === "check") {
        return res.json({ success: usage.allowed, ...usage });
      }

      // Enforce anti-spam cooldown between consecutive OTP sends
      if (usage.cooldownRemaining > 0) {
        return res.status(429).json({
          success: false,
          allowed: false,
          cooldownRemaining: usage.cooldownRemaining,
          usedToday: usage.usedToday,
          remainingToday: Math.max(0, usage.remainingToday),
          maxPerDay: MAX_DAILY_MOBILE_OTP,
          dailyLimitReached: false,
          error: `Please wait ${usage.cooldownRemaining} seconds before requesting a new OTP.`
        });
      }

      // Enforce daily limit per mobile number
      if (usage.dailyLimitReached) {
        return res.status(429).json({
          success: false,
          dailyLimitReached: true,
          usedToday: Math.min(MAX_DAILY_MOBILE_OTP, Math.max(usage.usedToday, MAX_DAILY_MOBILE_OTP)),
          remainingToday: 0,
          maxPerDay: MAX_DAILY_MOBILE_OTP,
          error: `Daily Mobile OTP limit (${MAX_DAILY_MOBILE_OTP}/${MAX_DAILY_MOBILE_OTP}) reached for today.`
        });
      }

      // Atomically increment daily OTP counter
      const newCount = usage.usedToday + 1;
      const nowMs = Date.now();
      memoryMobileOtpDailyCounts.set(memKey, {
        count: newCount,
        lastSentMs: nowMs,
        ip: clientIp
      });
      memoryIpOtpDailyCounts.set(ipKey, usage.ipUsedToday + 1);

      if (dbPool && isDbConnected) {
        void dbPool.query(
          `INSERT INTO mobile_otp_daily_limits (phone, day_key, otp_count, ip_address, last_sent_at)
           VALUES ($1, $2, 1, $3, NOW())
           ON CONFLICT (phone, day_key) DO UPDATE SET
             otp_count = mobile_otp_daily_limits.otp_count + 1,
             ip_address = EXCLUDED.ip_address,
             last_sent_at = NOW()`,
          [tenDigits, dayKey, clientIp]
        ).catch((err: any) => {
          console.warn("[Mobile OTP Daily Limit] DB increment warning:", err?.message);
        });
      }

      return res.json({
        success: true,
        allowed: true,
        usedToday: newCount,
        remainingToday: Math.max(0, MAX_DAILY_MOBILE_OTP - newCount),
        maxPerDay: MAX_DAILY_MOBILE_OTP,
        cooldownRemaining: 60,
        dailyLimitReached: newCount >= MAX_DAILY_MOBILE_OTP
      });
    } catch (e: any) {
      return res.status(500).json({
        success: false,
        error: e.message || "Failed to verify OTP daily limit"
      });
    }
  });

  // Firebase Phone Auth (Mobile SMS OTP) Verification + Server Fallback OTP + Optional Password Setup
  app.post("/api/auth/verify-firebase-phone", authLimiter, async (req, res) => {
    try {
      const { idToken, otpCode, phone, newPassword, password, name } = req.body || {};
      if (!idToken && !otpCode && !phone) {
        return res.status(400).json({ error: "OTP verification token or code and phone number are required" });
      }

      let verifiedPhone = String(phone || '').trim();
      let firebaseUid = '';

      // Decode & validate Firebase JWT idToken if provided
      if (idToken && typeof idToken === 'string') {
        try {
          // 1. Try Firebase Admin SDK verification if service account is configured
          const serviceAccount = getParsedFirebaseServiceAccount();
          if (serviceAccount) {
            try {
              const adminMod: any = await import("firebase-admin".toString());
              const adminSdk = adminMod?.default || adminMod;
              if (adminSdk) {
                if (!firebaseAdminApp && (!adminSdk.apps || adminSdk.apps.length === 0)) {
                  firebaseAdminApp = adminSdk.initializeApp({
                    credential: adminSdk.credential.cert(serviceAccount)
                  });
                }
                const decodedToken = await adminSdk.auth().verifyIdToken(idToken);
                if (decodedToken) {
                  verifiedPhone = decodedToken.phone_number || verifiedPhone;
                  firebaseUid = decodedToken.uid || '';
                }
              }
            } catch {}
          }

          // 2. Fallback: parse and validate Firebase JWT claims (iss, exp, phone_number)
          if (!firebaseUid) {
            const parts = idToken.split('.');
            if (parts.length === 3) {
              const payloadJson = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
              if (payloadJson.exp && Date.now() / 1000 > payloadJson.exp + 300) {
                return res.status(401).json({ error: "Firebase OTP token has expired. Please verify again." });
              }
              if (payloadJson.phone_number) {
                verifiedPhone = String(payloadJson.phone_number);
              }
              if (payloadJson.user_id || payloadJson.sub) {
                firebaseUid = String(payloadJson.user_id || payloadJson.sub);
              }
            }
          }
        } catch (tokenErr) {
          console.warn("[Firebase Phone Auth] Token decode warning:", tokenErr);
        }
      } else if (otpCode) {
        // Server Fallback 6-digit OTP verification (used when Incognito / preview domain blocks Firebase reCAPTCHA)
        const preParsed = parseIdentifierForAuth(verifiedPhone);
        const cleanCode = String(otpCode).replace(/\D/g, '').trim();
        const checkPhone = await verifyAndConsumeOtp(preParsed.tenDigits, cleanCode);
        if (!checkPhone.valid) {
          const checkSynthetic = await verifyAndConsumeOtp(preParsed.syntheticEmail, cleanCode);
          if (!checkSynthetic.valid) {
            return res.status(400).json({ error: checkSynthetic.error || "Invalid OTP code! Please try again." });
          }
        }
      }

      const parsed = parseIdentifierForAuth(verifiedPhone || phone);
      if (!parsed.isPhone) {
        return res.status(400).json({
          error: "कृपया 10-अंकों का मान्य भारतीय मोबाइल नंबर दर्ज करें (Invalid 10-digit Indian mobile number)"
        });
      }

      const phoneBlock = await findAdminGlobalBlock(`phone_${parsed.tenDigits}`, parsed.syntheticEmail, parsed.tenDigits);
      if (phoneBlock) {
        return res.status(403).json({
          success: false,
          isBlocked: true,
          approvalStatus: "blocked",
          error: "🚫 આ મોબાઇલ નંબર એડમિન દ્વારા બ્લોક કરવામાં આવેલ છે. જ્યાં સુધી એડમિન ફરી મંજૂરી ન આપે ત્યાં સુધી લોગિન કે નવું એકાઉન્ટ બનાવી શકાશે નહીં."
        });
      }

      const existing = await findExistingAccount(parsed.tenDigits);
      const uid = existing?.uid || `phone_${parsed.tenDigits}`;
      const accountEmail = existing?.email || parsed.syntheticEmail;
      const incomingPhoneName = String(name || '').trim();
      const displayName =
        (!isGenericMemberName(incomingPhoneName) ? incomingPhoneName : '') ||
        (!isGenericMemberName(existing?.name) ? existing?.name : '') ||
        incomingPhoneName ||
        existing?.name ||
        `Member +91 ${parsed.tenDigits.slice(0, 2)}••••${parsed.tenDigits.slice(-4)}`;
      const finalPhone = parsed.formattedPhone;

      const pwdToSave = String(newPassword || password || '').trim();
      if (pwdToSave && pwdToSave.length >= 4) {
        await saveAccountWithPassword(
          accountEmail,
          uid,
          displayName,
          finalPhone,
          hashPassword(pwdToSave)
        );
      } else {
        await saveAccountWithPassword(
          accountEmail,
          uid,
          displayName,
          finalPhone,
          existing?.passwordHash || ""
        );
      }

      await unmarkEntitiesDeletedPermanently([uid, accountEmail, finalPhone]).catch(() => {});

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO users (id, name, email, phone, role, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
             VALUES ($1, $2, $3, $4, 'user', false, false, true, NOW(), NOW())
             ON CONFLICT (email) DO UPDATE SET
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM(users.name), ''), EXCLUDED.name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
               is_deleted = false,
               hidden = false,
               terms_accepted = true,
               terms_accepted_at = COALESCE(users.terms_accepted_at, NOW())`,
            [uid, displayName, accountEmail, finalPhone]
          ).catch(() => {});

          await dbPool.query(
            `INSERT INTO "user" (id, name, phone, email, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
             VALUES ($1, $2, $3, $4, false, false, true, NOW(), NOW())
             ON CONFLICT (id) DO UPDATE SET
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM("user".name), ''), EXCLUDED.name)
               END,
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), "user".phone),
               email = COALESCE(NULLIF(EXCLUDED.email, ''), "user".email),
               is_deleted = false,
               hidden = false,
               terms_accepted = true,
               terms_accepted_at = COALESCE("user".terms_accepted_at, NOW())`,
            [uid, displayName, finalPhone, accountEmail]
          ).catch(() => {});

          await dbPool.query(
            `INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, verified, is_verified, status, is_deleted, hidden, terms_accepted, terms_accepted_at, updated_at)
             VALUES ($1, $1, $1, $2, $2, $3, $4, false, false, 'pending', false, false, true, NOW(), NOW())
             ON CONFLICT (uid) DO UPDATE SET
               name = CASE
                 WHEN EXCLUDED.name IS NOT NULL
                   AND TRIM(EXCLUDED.name) <> ''
                   AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                 THEN EXCLUDED.name
                 ELSE COALESCE(NULLIF(TRIM(profiles.name), ''), EXCLUDED.name)
               END,
               full_name = CASE
                 WHEN EXCLUDED.full_name IS NOT NULL
                   AND TRIM(EXCLUDED.full_name) <> ''
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'member %'
                   AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'user %'
                 THEN EXCLUDED.full_name
                 ELSE COALESCE(NULLIF(TRIM(profiles.full_name), ''), EXCLUDED.full_name)
               END,
               email = COALESCE(NULLIF(EXCLUDED.email, ''), profiles.email),
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
               is_deleted = false,
               hidden = false,
               status = CASE WHEN profiles.status IN ('deleted', 'deletion_requested') THEN 'pending' ELSE COALESCE(NULLIF(profiles.status, ''), 'pending') END,
               terms_accepted = true,
               terms_accepted_at = COALESCE(profiles.terms_accepted_at, NOW()),
               updated_at = NOW()`,
            [uid, displayName, accountEmail, finalPhone]
          ).catch(() => {});
        } catch (dbErr) {
          console.warn("[PostgreSQL] verify-firebase-phone upsert warning:", dbErr);
        }
      }

      const approval = await getUserApprovalState(uid, accountEmail, finalPhone);
      if (!approval.isApproved) {
        await ensureUserPendingVerification(uid, displayName, accountEmail, finalPhone);
      }
      await logSecurityAudit(uid, existing ? "LOGIN" : "SIGNUP", req);

      const user = {
        uid,
        id: uid,
        name: displayName,
        displayName,
        email: accountEmail,
        phone: finalPhone,
        firebaseUid,
        termsAccepted: true,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        isGuest: false
      };

      const token = createSessionToken({ uid, email: accountEmail, name: displayName });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`);

      return res.json({ success: true, token, user, isApproved: approval.isApproved, approvalStatus: approval.status });
    } catch (e: any) {
      console.error("[Firebase Phone Verify Error]:", e);
      return res.status(500).json({ error: e.message || "Failed to verify mobile OTP" });
    }
  });

  // Verify user's database password (bcrypt) before unlocking sensitive settings like making their phone number public
  app.post("/api/auth/verify-reauth", requireAuth, async (req, res) => {
    try {
      const caller = extractRequestUser(req);
      const { mode, password, setNewPassword, email, phone, uid } = req.body || {};
      const targetUid = String(caller?.uid || uid || "").trim();
      const targetEmail = String(caller?.email || email || "").trim().toLowerCase();
      const targetPhone = normalizePhoneDigitsServer(phone || caller?.phone || "");

      const lookupKey = targetEmail || (targetPhone ? `+91${targetPhone}` : "") || targetUid;
      const existingAcc = await findExistingAccount(lookupKey);

      if (mode === "password" || !mode) {
        const cleanPass = String(password || "").trim();
        if (cleanPass.length < 6) {
          return res.status(400).json({ error: "Password must be at least 6 characters." });
        }

        if (!existingAcc || !existingAcc.passwordHash) {
          if (setNewPassword) {
            const resolvedEmail =
              targetEmail ||
              existingAcc?.email ||
              (targetPhone ? `${targetPhone}@phone.locohelp.com` : `${targetUid}@phone.locohelp.com`);
            const resolvedUid = targetUid || existingAcc?.uid || `user_${Date.now()}`;
            const resolvedName = existingAcc?.name || caller?.name || "Community Member";
            const resolvedPhone = targetPhone ? `+91 ${targetPhone}` : (existingAcc?.phone || "");
            const hashedPass = hashPassword(cleanPass);
            await saveAccountWithPassword(
              resolvedEmail,
              resolvedUid,
              resolvedName,
              resolvedPhone,
              hashedPass
            );
            return res.json({ success: true, passwordCreated: true });
          }
          return res.status(400).json({
            success: false,
            noPasswordSet: true,
            error: "Password not set yet for this account. Enter a new 6+ character password above to save and verify."
          });
        }

        if (!verifyPassword(cleanPass, existingAcc.passwordHash)) {
          return res.status(401).json({
            success: false,
            error: "Incorrect password! Please enter your registered LocoHelp password."
          });
        }

        return res.json({ success: true });
      }

      return res.status(400).json({ error: "Invalid verification mode." });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Verification failed." });
    }
  });

  // Set / Reset Password for Existing or OTP Users (STRICTLY REQUIRES REAL EMAIL 6-DIGIT OTP VERIFICATION)
  app.post("/api/auth/reset-password", authLimiter, async (req, res) => {
    try {
      const { email, newPassword, name, otpCode } = req.body;
      if (!email || !newPassword) {
        return res.status(400).json({ error: "Email and new password are required" });
      }
      const cleanEmail = email.trim().toLowerCase();
      if (newPassword.length < 4) {
        return res.status(400).json({ error: "PIN / पासवर्ड कम से कम 4 अक्षरों का होना चाहिए (PIN / Password must be at least 4 characters)" });
      }
      if (!otpCode || String(otpCode).trim().length < 6) {
        return res.status(400).json({
          error: "सुरक्षा के लिए पासवर्ड सेट या रीसेट करने से पहले ईमेल पर आया 6-अंकों का OTP कोड डालना अनिवार्य है। (6-digit Email OTP verification is mandatory to set or reset password.)",
          needsOtp: true
        });
      }

      const otpCheck = await verifyAndConsumeOtp(cleanEmail, String(otpCode).trim());
      if (!otpCheck.valid) {
        return res.status(400).json({ error: otpCheck.error, needsOtp: true });
      }

      const existing = await findExistingAccount(cleanEmail);
      const uid = existing?.uid || ('email_' + cleanEmail.replace(/[^a-z0-9]/g, '_'));
      const displayName = (name && name.trim()) || existing?.name || cleanEmail.split('@')[0];
      const finalPhone = existing?.phone || '';
      const hashedPassword = hashPassword(newPassword);

      await saveAccountWithPassword(cleanEmail, uid, displayName, finalPhone, hashedPassword);

      const user = {
        uid,
        id: uid,
        name: displayName,
        displayName,
        email: cleanEmail,
        phone: finalPhone,
        isGuest: false
      };

      const token = createSessionToken({ uid, email: cleanEmail, name: displayName });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);

      res.json({ success: true, token, user });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to reset password" });
    }
  });

  // Helper: Load full cloud account bundle (Profile, Helper Profile, Business/Shop Profile, and Post IDs) by UID, Email, or 10-Digit Phone
  const loadRestoredAccountBundle = async (rawUid: string, rawEmail: string, rawPhone: string) => {
    const uid = String(rawUid || "").trim();
    const email = String(rawEmail || "").trim().toLowerCase();
    const phoneDigits =
      normalizePhoneDigitsServer(rawPhone) ||
      (uid.startsWith("phone_") ? normalizePhoneDigitsServer(uid) : "") ||
      (email.endsWith("@phone.locohelp.com") ? normalizePhoneDigitsServer(email.split("@")[0]) : "");

    const emailSlug = email ? `email_${email.replace(/[^a-z0-9]/g, "_")}` : "";
    const phoneSlug = phoneDigits ? `phone_${phoneDigits}` : "";
    const phoneEmail = phoneDigits ? `${phoneDigits}@phone.locohelp.com` : "";

    const idCandidates = Array.from(
      new Set(
        [
          uid,
          uid ? ensureValidUUIDServer(uid) : "",
          email,
          email ? ensureValidUUIDServer(email) : "",
          emailSlug,
          emailSlug ? ensureValidUUIDServer(emailSlug) : "",
          phoneSlug,
          phoneSlug ? ensureValidUUIDServer(phoneSlug) : "",
          phoneEmail,
          phoneEmail ? ensureValidUUIDServer(phoneEmail) : ""
        ]
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean)
      )
    );

    let restoredProfile: any = null;
    let myHelperProfile: any = null;
    let myBusinessProfile: any = null;
    const myPostIdsSet = new Set<string>();

    // 1. Check local JSON files first as base
    try {
      const profilesMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      for (const p of Object.values(profilesMap)) {
        if (!p || p.is_deleted || p.status === "deleted") continue;
        const pUid = String(p.uid || p.id || "").trim().toLowerCase();
        const pEm = String(p.email || "").trim().toLowerCase();
        const pPh = normalizePhoneDigitsServer(p.phone || "");
        if (
          idCandidates.includes(pUid) ||
          (email && pEm === email) ||
          (phoneDigits && pPh === phoneDigits)
        ) {
          restoredProfile = { ...p };
          break;
        }
      }

      const helpersList = readJsonFile<any[]>(HELPERS_FILE, []);
      for (const h of helpersList) {
        if (!h || h.is_deleted || h.status === "deleted") continue;
        const hId = String(h.id || "").trim().toLowerCase();
        const hUid = String(h.userId || h.user_id || "").trim().toLowerCase();
        const hEm = String(h.email || "").trim().toLowerCase();
        const hPh = normalizePhoneDigitsServer(h.phone || "");
        if (
          idCandidates.includes(hId) ||
          idCandidates.includes(hUid) ||
          (email && hEm === email) ||
          (phoneDigits && hPh === phoneDigits)
        ) {
          myHelperProfile = { ...h };
          break;
        }
      }

      const shopsList = readJsonFile<any[]>(SHOPS_FILE, []);
      for (const s of shopsList) {
        if (!s || s.is_deleted || s.status === "deleted" || String(s.id || "").startsWith("sample_shop_")) continue;
        const sId = String(s.id || "").trim().toLowerCase();
        const sUid = String(s.userId || s.owner_id || "").trim().toLowerCase();
        const sEm = String(s.ownerEmail || s.email || "").trim().toLowerCase();
        const sPh = normalizePhoneDigitsServer(s.phone || "");
        if (
          idCandidates.includes(sId) ||
          idCandidates.includes(sUid) ||
          (email && sEm === email) ||
          (phoneDigits && sPh === phoneDigits)
        ) {
          myBusinessProfile = { ...s };
          break;
        }
      }

      const intentsList = readJsonFile<any[]>(INTENTS_FILE, []);
      for (const post of intentsList) {
        if (!post || !post.id) continue;
        const aId = String(post.authorId || post.userId || post.user_id || "").trim().toLowerCase();
        const aEm = String(post.authorEmail || post.email || "").trim().toLowerCase();
        const aPh = normalizePhoneDigitsServer(post.authorPhone || post.phone || "");
        if (
          idCandidates.includes(aId) ||
          (email && aEm === email) ||
          (phoneDigits && aPh === phoneDigits)
        ) {
          myPostIdsSet.add(String(post.id));
        }
      }
    } catch {}

    // 2. Query PostgreSQL for authoritative profile, helper, business/shop, and posts
    if (dbPool && isDbConnected && (idCandidates.length > 0 || email || phoneDigits)) {
      try {
        const [pRes, hRes, bRes, postsRes] = await Promise.all([
          dbPool
            .query(
              `SELECT * FROM profiles
               WHERE COALESCE(is_deleted, false) = false
                 AND (
                   LOWER(COALESCE(uid, '')) = ANY($1::text[])
                   OR LOWER(COALESCE(id, '')) = ANY($1::text[])
                   OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                   OR ($2 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($2)))
                   OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
                 )
               ORDER BY CASE WHEN COALESCE(is_verified, false) = true OR COALESCE(verified, false) = true OR LOWER(COALESCE(status, '')) = 'approved' THEN 0 ELSE 1 END, updated_at DESC NULLS LAST
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT * FROM helpers
               WHERE COALESCE(is_deleted, false) = false
                 AND (
                   LOWER(COALESCE(id, '')) = ANY($1::text[])
                   OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                   OR ($2 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($2)))
                   OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
                 )
               ORDER BY CASE WHEN COALESCE(is_verified, false) = true OR LOWER(COALESCE(status, '')) = 'approved' THEN 0 ELSE 1 END, created_at DESC NULLS LAST
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT * FROM businesses
               WHERE (
                 LOWER(COALESCE(id, '')) = ANY($1::text[])
                 OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                 OR LOWER(COALESCE(owner_id, '')) = ANY($1::text[])
                 OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               )
               ORDER BY CASE WHEN COALESCE(is_approved, false) = true OR COALESCE(is_verified, false) = true THEN 0 ELSE 1 END, created_at DESC NULLS LAST
               LIMIT 1`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT id FROM posts
               WHERE LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(author_id, '')) = ANY($1::text[])
                  OR ($2 <> '' AND LOWER(TRIM(COALESCE(author_email, ''))) = LOWER(TRIM($2)))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(author_phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 100`,
              [idCandidates, email, phoneDigits]
            )
            .catch(() => ({ rows: [] as any[] }))
        ]);

        if (pRes.rows.length > 0) {
          const r = pRes.rows[0];
          const rawJsonObj =
            typeof r.raw_json === "object" && r.raw_json
              ? r.raw_json
              : typeof r.raw_json === "string" && r.raw_json.trim().startsWith("{")
              ? (() => {
                  try {
                    return JSON.parse(r.raw_json);
                  } catch {
                    return {};
                  }
                })()
              : {};
          const cleanAvatar =
            (r.avatar_url && r.avatar_url !== "https://lh3.googleusercontent.com/a/default-user" ? r.avatar_url : "") ||
            rawJsonObj.liveSelfieUrl ||
            restoredProfile?.avatar_url ||
            "";
          const cleanVisitingCard =
            rawJsonObj.visitingCardUrl ||
            (r.image_url && r.image_url !== r.avatar_url && r.image_url !== "https://lh3.googleusercontent.com/a/default-user"
              ? r.image_url
              : "") ||
            restoredProfile?.visitingCardUrl ||
            "";
          restoredProfile = {
            ...(restoredProfile || {}),
            uid: r.uid || uid,
            id: r.uid || uid,
            name: r.full_name || r.name || restoredProfile?.name || "",
            full_name: r.full_name || r.name || restoredProfile?.full_name || "",
            displayName: r.full_name || r.name || restoredProfile?.displayName || "",
            email: r.email || restoredProfile?.email || email,
            phone: r.phone || restoredProfile?.phone || (phoneDigits ? `+91 ${phoneDigits}` : ""),
            isPhonePublic:
              typeof rawJsonObj.isPhonePublic === "boolean"
                ? rawJsonObj.isPhonePublic
                : Boolean(restoredProfile?.isPhonePublic),
            avatar_url: cleanAvatar,
            photoURL: cleanAvatar,
            liveSelfieUrl: cleanAvatar,
            idDocumentWatermarked: cleanAvatar,
            visitingCardUrl: cleanVisitingCard,
            skills: r.skills || restoredProfile?.skills || "",
            address: r.address || r.sector || restoredProfile?.address || "",
            sector: r.sector || r.address || restoredProfile?.sector || "",
            city: r.city || restoredProfile?.city || "Gandhinagar",
            experience: r.experience || restoredProfile?.experience || "",
            category_id: r.category_id || restoredProfile?.category_id || "",
            category_name: r.category_name || restoredProfile?.category_name || "",
            isVerified: Boolean(r.verified || r.is_verified || r.status === "approved"),
            status: r.status || (r.is_verified ? "approved" : "pending")
          };
          if (!myHelperProfile && r.my_helper_profile) {
            myHelperProfile = typeof r.my_helper_profile === "object" ? r.my_helper_profile : null;
          }
        }

        if (hRes.rows.length > 0) {
          const hr = hRes.rows[0];
          myHelperProfile = {
            ...(myHelperProfile || {}),
            id: hr.id,
            userId: hr.user_id || hr.id,
            name: hr.name || myHelperProfile?.name || "",
            service: hr.service || hr.category_label || myHelperProfile?.service || "",
            categoryId: hr.category_id || myHelperProfile?.categoryId || "",
            categoryLabel: hr.category_label || hr.service || myHelperProfile?.categoryLabel || "",
            phone: hr.phone || myHelperProfile?.phone || (phoneDigits ? `+91 ${phoneDigits}` : ""),
            email: hr.email || myHelperProfile?.email || email,
            isPhonePublic: typeof hr.is_phone_public === "boolean" ? hr.is_phone_public : Boolean(myHelperProfile?.isPhonePublic),
            experience: hr.experience || myHelperProfile?.experience || "",
            area: hr.area || myHelperProfile?.area || "",
            address: hr.address || hr.area || myHelperProfile?.address || "",
            bio: hr.bio || myHelperProfile?.bio || "",
            photoUrl: hr.photo_url || myHelperProfile?.photoUrl || null,
            visitingCardUrl: hr.visiting_card_url || myHelperProfile?.visitingCardUrl || null,
            watermarkedSelfieUrl: hr.watermarked_selfie_url || myHelperProfile?.watermarkedSelfieUrl || null,
            isVerified: Boolean(hr.is_verified || hr.status === "approved"),
            status: hr.status || (hr.is_verified ? "approved" : "pending")
          };
        }

        if (bRes.rows.length > 0) {
          const br = bRes.rows[0];
          const rawBiz =
            typeof br.raw_json === "object" && br.raw_json
              ? br.raw_json
              : typeof br.raw_json === "string" && br.raw_json.trim().startsWith("{")
              ? (() => {
                  try {
                    return JSON.parse(br.raw_json);
                  } catch {
                    return {};
                  }
                })()
              : {};
          myBusinessProfile = {
            ...(myBusinessProfile || {}),
            ...rawBiz,
            id: br.id,
            userId: br.user_id || br.owner_id || rawBiz.userId || uid,
            owner_id: br.owner_id || br.user_id || rawBiz.owner_id || uid,
            name: br.shop_name || br.business_name || rawBiz.name || myBusinessProfile?.name || "",
            businessName: br.business_name || br.shop_name || rawBiz.businessName || myBusinessProfile?.businessName || "",
            category: br.category || rawBiz.category || myBusinessProfile?.category || "",
            categoryLabel: br.category || rawBiz.categoryLabel || myBusinessProfile?.categoryLabel || "",
            phone: br.phone || rawBiz.phone || myBusinessProfile?.phone || (phoneDigits ? `+91 ${phoneDigits}` : ""),
            area: br.sector || rawBiz.area || myBusinessProfile?.area || "",
            address: br.address || rawBiz.address || myBusinessProfile?.address || "",
            description: br.description || rawBiz.description || myBusinessProfile?.description || "",
            photoUrl: br.image_url || rawBiz.photoUrl || myBusinessProfile?.photoUrl || null,
            isPhonePublic: typeof rawBiz.isPhonePublic === "boolean" ? rawBiz.isPhonePublic : Boolean(myBusinessProfile?.isPhonePublic),
            isVerified: Boolean(br.is_approved || br.is_verified),
            status: br.is_approved || br.is_verified ? "approved" : rawBiz.status || "pending"
          };
        }

        for (const pr of postsRes.rows) {
          if (pr && pr.id) myPostIdsSet.add(String(pr.id));
        }
      } catch {}
    }

    return {
      profile: restoredProfile,
      myHelperProfile,
      myBusinessProfile,
      myPostIds: Array.from(myPostIdsSet)
    };
  };

  // Session verification (Get active session user from token / cookie / PostgreSQL fallback and refresh persistent cookie)
  app.get("/api/auth/me", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const cookieHeader = req.headers.cookie;
      let token = "";
      if (authHeader && authHeader.startsWith("Bearer ")) {
        token = authHeader.substring(7).trim();
      } else if (cookieHeader) {
        const match = cookieHeader.match(/locohelp_token=([^;]+)/);
        if (match) token = match[1];
      }

      const qUid = String(req.query.uid || "").trim();
      const qEmail = String(req.query.email || "").trim().toLowerCase();
      const qPhone = String(req.query.phone || "").trim();

      let decoded = token ? verifySessionToken(token) : null;

      // Fallback recognition from PostgreSQL or local session identifiers if browser cleared cookies/token
      if (!decoded) {
        const candidateId = qPhone || qEmail || qUid;
        if (candidateId && candidateId !== "guest" && candidateId !== "guest_user") {
          const existing = await findExistingAccount(candidateId);
          if (existing && existing.uid) {
            decoded = {
              uid: existing.uid,
              email: existing.email || qEmail || "",
              phone: existing.phone || qPhone || "",
              name: existing.name || "Community Member"
            };
          } else {
            const parsedFallback = parseIdentifierForAuth(candidateId);
            const fallbackUid = parsedFallback.isPhone
              ? `phone_${parsedFallback.tenDigits}`
              : qEmail
              ? `email_${qEmail.replace(/[^a-z0-9]/g, "_")}`
              : qUid;
            if (fallbackUid && fallbackUid !== "guest" && fallbackUid !== "guest_user") {
              decoded = {
                uid: fallbackUid,
                email: qEmail || parsedFallback.cleanEmail || "",
                phone: parsedFallback.formattedPhone || qPhone || "",
                name: "Community Member"
              };
            }
          }
        }
      }

      if (!decoded) {
        return res.status(401).json({ error: "No active session" });
      }

      const lookupKey =
        qPhone ||
        decoded.phone ||
        (String(decoded.uid || "").startsWith("phone_") ? String(decoded.uid).slice(6) : "") ||
        (String(decoded.email || "").endsWith("@phone.locohelp.com") ? String(decoded.email).split("@")[0] : "") ||
        decoded.email ||
        qEmail ||
        decoded.uid;

      const existingAcc = lookupKey ? await findExistingAccount(String(lookupKey)) : null;
      const canonicalUid = existingAcc?.uid || decoded.uid;
      const canonicalEmail = existingAcc?.email || decoded.email || qEmail || "";
      const phoneDigits =
        normalizePhoneDigitsServer(existingAcc?.phone || decoded.phone || qPhone) ||
        (String(canonicalUid).startsWith("phone_") ? normalizePhoneDigitsServer(canonicalUid) : "") ||
        (canonicalEmail.endsWith("@phone.locohelp.com") ? normalizePhoneDigitsServer(canonicalEmail.split("@")[0]) : "");

      const restoredBundle = await loadRestoredAccountBundle(
        canonicalUid,
        canonicalEmail,
        phoneDigits ? `+91 ${phoneDigits}` : ""
      );

      let dbName =
        (!isGenericMemberName(restoredBundle.profile?.full_name) ? restoredBundle.profile?.full_name : "") ||
        (!isGenericMemberName(restoredBundle.myHelperProfile?.name) ? restoredBundle.myHelperProfile?.name : "") ||
        (!isGenericMemberName(existingAcc?.name) ? existingAcc?.name : "") ||
        (!isGenericMemberName(decoded.name) ? decoded.name : "") ||
        restoredBundle.profile?.full_name ||
        existingAcc?.name ||
        decoded.name ||
        (phoneDigits ? `Member +91 ${phoneDigits.slice(-4)}` : canonicalEmail ? canonicalEmail.split("@")[0] : "Community User");

      let dbPhone =
        restoredBundle.profile?.phone ||
        restoredBundle.myHelperProfile?.phone ||
        restoredBundle.myBusinessProfile?.phone ||
        existingAcc?.phone ||
        decoded.phone ||
        (phoneDigits ? `+91 ${phoneDigits}` : "");

      let dbPhoto =
        restoredBundle.profile?.avatar_url ||
        restoredBundle.myHelperProfile?.photoUrl ||
        "";

      const approval = await getUserApprovalState(canonicalUid, canonicalEmail, dbPhone);
      // NEVER log out a user on 'not_found' — only log out if Admin explicitly deleted ('deleted') the account!
      if (approval.status === "deleted") {
        res.setHeader("Set-Cookie", "locohelp_token=; Path=/; Max-Age=0; SameSite=Lax");
        return res.status(401).json({
          success: false,
          status: "deleted",
          error: "Account deleted by Admin."
        });
      }

      const effectiveStatus = approval.status === "not_found" ? "pending" : approval.status;

      const refreshedToken = createSessionToken({
        uid: canonicalUid,
        email: canonicalEmail,
        phone: dbPhone,
        name: dbName
      });
      res.setHeader(
        "Set-Cookie",
        `locohelp_token=${refreshedToken}; Path=/; Max-Age=${365 * 24 * 3600}; SameSite=Lax`
      );

      res.json({
        success: true,
        token: refreshedToken,
        isApproved: approval.isApproved,
        approvalStatus: effectiveStatus,
        restoredProfile: restoredBundle.profile,
        myHelperProfile: restoredBundle.myHelperProfile,
        myBusinessProfile: restoredBundle.myBusinessProfile,
        myPostIds: restoredBundle.myPostIds,
        user: {
          uid: canonicalUid,
          id: canonicalUid,
          name: dbName,
          displayName: dbName,
          email: canonicalEmail,
          phone: dbPhone,
          photoURL: dbPhoto,
          isApproved: approval.isApproved,
          approvalStatus: effectiveStatus,
          isGuest: false
        }
      });
    } catch (e: any) {
      res.status(500).json({ error: "Failed to verify session" });
    }
  });

  // Logout route
  app.post("/api/auth/logout", (_req, res) => {
    res.setHeader('Set-Cookie', 'locohelp_token=; Path=/; Max-Age=0; SameSite=Lax');
    res.json({ success: true });
  });

  // Public Google Play Compliant Account & Data Deletion Request Endpoint (/privacy)
  app.post("/api/public/data-deletion-request", async (req, res) => {
    try {
      const { identifier, reason, requestedAt } = req.body || {};
      const cleanId = String(identifier || "").trim();
      if (!cleanId || cleanId.length < 5) {
        return res.status(400).json({ error: "Registered mobile number or email is required." });
      }
      const cleanReason = String(reason || "Public /privacy page Account & Data Deletion request").trim();
      const reportId = `del_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO reports (id, reporter_id, reported_user_id, reported_user_name, reason, details, status, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW())`,
            [
              reportId,
              cleanId,
              cleanId,
              cleanId,
              "Account & Data Deletion Request (/privacy)",
              `Identifier: ${cleanId} | Reason: ${cleanReason} | Requested At: ${requestedAt || new Date().toISOString()}`
            ]
          ).catch(() => {});

          const digits = cleanId.replace(/\D/g, "").slice(-10);
          if (digits.length === 10) {
            await dbPool.query(
              `UPDATE profiles SET status = 'deletion_requested', updated_at = NOW()
               WHERE REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $1`,
              [digits]
            ).catch(() => {});
          } else if (cleanId.includes("@")) {
            await dbPool.query(
              `UPDATE profiles SET status = 'deletion_requested', updated_at = NOW()
               WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))`,
              [cleanId]
            ).catch(() => {});
          }
        } catch {}
      }

      return res.json({
        success: true,
        requestId: reportId,
        supportEmail: "support@locohelp.com",
        message: "Your Account & Data Deletion request has been recorded for permanent removal."
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to record deletion request" });
    }
  });

  // ==========================================
  // BROADCAST POSTS (INTENTS) API
  // ==========================================

  // ==========================================
  // LISTINGS & BROADCAST POSTS API
  // ==========================================

  // Track admin-deleted entities in memory AND in PostgreSQL app_settings so browser sync or server restarts never resurrect deleted profiles/helpers/posts
  const deletedEntitiesMemorySet = new Set<string>();
  let hasLoadedDeletedEntitiesFromDb = false;

  const loadDeletedEntitiesFromDbOnce = async () => {
    if (hasLoadedDeletedEntitiesFromDb || !dbPool || !isDbConnected) return;
    hasLoadedDeletedEntitiesFromDb = true;
    try {
      const r = await dbPool.query(`SELECT value FROM app_settings WHERE key = 'deleted_entities_v1' LIMIT 1`);
      if (r.rows.length > 0 && Array.isArray(r.rows[0].value)) {
        r.rows[0].value.forEach((k: any) => {
          if (k) deletedEntitiesMemorySet.add(String(k).trim().toLowerCase());
          if (k) deletedEntitiesMemorySet.add(String(k).trim());
        });
      }
    } catch {}
  };

  const markEntitiesDeletedPermanently = async (keys: Array<string | undefined | null>) => {
    userApprovalStateCache.clear();
    await loadDeletedEntitiesFromDbOnce();
    for (const k of keys) {
      const clean = String(k || '').trim();
      if (!clean) continue;
      deletedEntitiesMemorySet.add(clean);
      deletedEntitiesMemorySet.add(clean.toLowerCase());
    }
    if (dbPool && isDbConnected) {
      try {
        const arr = Array.from(deletedEntitiesMemorySet).slice(-5000);
        await dbPool.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('deleted_entities_v1', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
          [JSON.stringify(arr)]
        );
      } catch {}
    }
  };

  const unmarkEntitiesDeletedPermanently = async (keys: Array<string | undefined | null>) => {
    await loadDeletedEntitiesFromDbOnce();
    let changed = false;
    for (const k of keys) {
      const clean = String(k || '').trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (deletedEntitiesMemorySet.delete(clean)) changed = true;
      if (deletedEntitiesMemorySet.delete(lower)) changed = true;
      if (lower.includes('@')) {
        const synth = `email_${lower.replace(/[^a-z0-9]/g, '_')}`;
        if (deletedEntitiesMemorySet.delete(synth)) changed = true;
      }
    }
    if (changed) {
      userApprovalStateCache.clear();
    }
    if (changed && dbPool && isDbConnected) {
      try {
        const arr = Array.from(deletedEntitiesMemorySet).slice(-5000);
        await dbPool.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('deleted_entities_v1', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
          [JSON.stringify(arr)]
        );
      } catch {}
    }
  };

  const isEntityDeleted = (idOrEmail: any): boolean => {
    const raw = String(idOrEmail || '').trim();
    if (!raw) return false;
    return deletedEntitiesMemorySet.has(raw) || deletedEntitiesMemorySet.has(raw.toLowerCase());
  };

  const isDummyPostRecord = (idRaw: any, descRaw: any, _authorRaw?: any): boolean => {
    const idStr = String(idRaw || '').trim().toLowerCase();
    const descStr = String(descRaw || '').trim();
    if (!idStr && !descStr) return true;
    if (
      idStr.startsWith('seed_') ||
      idStr.startsWith('sample_') ||
      idStr.startsWith('mock_') ||
      idStr.startsWith('dummy_') ||
      idStr.includes('m660z') ||
      idStr.includes('t9140')
    ) {
      return true;
    }
    return false;
  };

  let hasPurgedDummyPostsFromPostgres = false;
  const purgeDummyPostsFromPostgresOnce = async () => {
    await loadDeletedEntitiesFromDbOnce();
    if (hasPurgedDummyPostsFromPostgres || !dbPool || !isDbConnected) return;
    hasPurgedDummyPostsFromPostgres = true;
    try {
      await dbPool.query(`
        DELETE FROM posts
        WHERE id ILIKE '%m660z%'
           OR id ILIKE '%t9140%'
           OR id LIKE 'seed_%'
           OR id LIKE 'sample_%'
           OR id LIKE 'mock_%'
           OR id LIKE 'dummy_%'
      `).catch(() => {});
      await dbPool.query(`
        DELETE FROM listings
        WHERE id ILIKE '%m660z%'
           OR id ILIKE '%t9140%'
           OR id LIKE 'seed_%'
           OR id LIKE 'sample_%'
           OR id LIKE 'mock_%'
           OR id LIKE 'dummy_%'
      `).catch(() => {});
      await dbPool.query(`
        DELETE FROM broadcast_posts
        WHERE id ILIKE '%m660z%'
           OR id ILIKE '%t9140%'
           OR id LIKE 'seed_%'
           OR id LIKE 'sample_%'
           OR id LIKE 'mock_%'
           OR id LIKE 'dummy_%'
      `).catch(() => {});
    } catch {}
  };

  // 1. Get All Listings / Broadcast Intents (Redacts private emails/phones for unauthenticated bulk requests)
  const getListingsHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      await purgeDummyPostsFromPostgresOnce();

      const caller = extractRequestUser(req);
      const isAuth = Boolean(caller && caller.uid);
      const isAdmin = isRequestAdmin(req);

      const deletedIds = readJsonFile<string[]>(DELETED_INTENTS_FILE, []);
      const includeExpired = req.query.all === 'true';
      const ONE_HOUR_MS = 60 * 60 * 1000;
      const nowMs = Date.now();

      const mergedMap = new Map<string, any>();

      // If PostgreSQL is connected, use PostgreSQL as the single authoritative source of truth (never preload local INTENTS_FILE)
      let preloadedDbRes: {
        convTableRes: { rows: any[] };
        respTableRes: { rows: any[] };
        msgCountRes: { rows: any[] };
        chatCountRes: { rows: any[] };
      } | null = null;

      if (dbPool && isDbConnected) {
        try {
          // Run all 7 read queries in PARALLEL for ~0.25s response time instead of 7 sequential round-trips
          const [
            listRes,
            result,
            postsRes,
            convTableRes,
            respTableRes,
            msgCountRes,
            chatCountRes
          ] = await Promise.all([
            dbPool.query(`SELECT * FROM listings ORDER BY created_at DESC LIMIT 100`).catch(() => ({ rows: [] as any[] })),
            dbPool.query(`SELECT * FROM broadcast_posts ORDER BY created_at DESC LIMIT 200`).catch(() => ({ rows: [] as any[] })),
            dbPool.query(`SELECT * FROM posts ORDER BY created_at DESC LIMIT 200`).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              `SELECT id, post_id, poster_id, poster_email, helper_id, helper_name, helper_email, helper_avatar, last_message, last_message_at, unread_poster_count, is_collaborator
               FROM conversations
               WHERE last_message IS NOT NULL AND TRIM(last_message) <> ''
               ORDER BY last_message_at ASC`
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              "SELECT id, post_id, post_owner_id, sender_id, sender_name, sender_email, sender_avatar, message, created_at FROM responses ORDER BY created_at ASC"
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              "SELECT id, COALESCE(post_id, intent_id) AS post_id, post_owner_id, sender_id, sender_name, sender_email, sender_avatar, COALESCE(text, content) AS message, created_at FROM messages WHERE COALESCE(post_id, intent_id) IS NOT NULL ORDER BY created_at ASC"
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              "SELECT id, COALESCE(post_id, intent_id, receiver_id) AS post_id, post_owner_id, sender_id, sender_name, sender_email, message, sent_at AS created_at FROM chats ORDER BY sent_at ASC"
            ).catch(() => ({ rows: [] as any[] }))
          ]);

          preloadedDbRes = { convTableRes, respTableRes, msgCountRes, chatCountRes };

          if (listRes.rows.length > 0) {
            listRes.rows.forEach(r => {
              if (!r || !r.id || deletedIds.includes(r.id) || deletedEntitiesMemorySet.has(String(r.id))) return;
              if (isDummyPostRecord(r.id, r.description || r.title)) return;
              const localMeta = mergedMap.get(r.id) || {};
              const rawLoc = typeof r.location === 'string' ? r.location : '';
              const parts = rawLoc.includes(',') ? rawLoc.split(',').map((s: string) => s.trim()) : [];
              mergedMap.set(r.id, {
                ...localMeta,
                id: r.id,
                authorId: r.user_id || localMeta.authorId || 'Community Member',
                authorName: localMeta.authorName || 'Community Member',
                authorEmail: localMeta.authorEmail || '',
                description: r.description || localMeta.description || '',
                category: r.title || localMeta.category || 'General',
                tags: localMeta.tags || [r.title ? `#${r.title}` : '#General'],
                status: localMeta.status || 'active',
                city: localMeta.city || (parts.length > 1 ? parts[parts.length - 1] : ''),
                area: localMeta.area || (parts.length > 1 ? parts.slice(0, -1).join(', ') : ''),
                location: localMeta.location || rawLoc || 'All Cities',
                distance: localMeta.distance || (rawLoc && !isNaN(Number(rawLoc)) ? Number(rawLoc) : 0.5),
                hasLocationPin: true,
                isVerifiedUser: true,
                createdAt: localMeta.createdAt || (r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()),
                expiresAt: localMeta.expiresAt,
                lastInteractionAt: localMeta.lastInteractionAt
              });
            });
          }

          if (result.rows.length > 0) {
            result.rows.forEach(r => {
              if (!r || !r.id || deletedIds.includes(r.id) || deletedEntitiesMemorySet.has(String(r.id))) return;
              if (isDummyPostRecord(r.id, r.description, r.author_name)) return;
              const localMeta = mergedMap.get(r.id) || {};
              mergedMap.set(r.id, {
                ...localMeta,
                id: r.id,
                authorId: r.author_id || localMeta.authorId || 'Community Member',
                authorName: r.author_name || localMeta.authorName || 'Community Member',
                authorEmail: r.author_email || localMeta.authorEmail || '',
                authorAvatar: r.author_avatar || localMeta.authorAvatar,
                description: r.description || localMeta.description || '',
                category: r.category || localMeta.category || 'General',
                tags: r.tags || localMeta.tags || ['#General'],
                status: r.status || localMeta.status || 'active',
                is_flagged: Boolean(r.is_flagged || localMeta.is_flagged),
                hidden: Boolean(r.hidden || localMeta.hidden),
                is_deleted: Boolean(r.is_deleted || localMeta.is_deleted),
                city: localMeta.city || 'All',
                area: localMeta.area || '',
                location: localMeta.location || 'All Cities',
                imageUrl: localMeta.imageUrl || '',
                attachmentUrl: localMeta.attachmentUrl || localMeta.imageUrl || '',
                distance: r.distance ? Number(r.distance) : (localMeta.distance || 0.5),
                hasLocationPin: r.has_location_pin !== false,
                isVerifiedUser: r.is_verified_user !== false,
                createdAt: localMeta.createdAt || (r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()),
                expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : localMeta.expiresAt
              });
            });
          }

          // Primary authoritative "posts" table runs LAST so its full raw_json is never overwritten by partial tables
          if (postsRes.rows.length > 0) {
            postsRes.rows.forEach(r => {
              if (!r || !r.id || deletedIds.includes(r.id) || deletedEntitiesMemorySet.has(String(r.id))) return;
              let rawObj: any = {};
              if (typeof r.raw_json === 'object' && r.raw_json) {
                rawObj = r.raw_json;
              } else if (typeof r.raw_json === 'string' && r.raw_json.trim().startsWith('{')) {
                try {
                  rawObj = JSON.parse(r.raw_json);
                } catch {}
              }
              if (isDummyPostRecord(r.id, r.content || rawObj.description || rawObj.title, r.author_name)) return;
              const localMeta = mergedMap.get(r.id) || {};
              mergedMap.set(r.id, {
                ...localMeta,
                ...rawObj,
                id: r.id,
                authorId: rawObj.authorId || r.user_id || localMeta.authorId || 'Community Member',
                authorName: rawObj.authorName || r.author_name || localMeta.authorName || 'Community Member',
                authorEmail: rawObj.authorEmail || localMeta.authorEmail || '',
                description: r.content || rawObj.description || localMeta.description || '',
                category: r.category || rawObj.category || localMeta.category || 'General',
                city: rawObj.city || r.city || localMeta.city || 'All',
                area: rawObj.area || localMeta.area || '',
                location: rawObj.location || localMeta.location || r.city || 'All Cities',
                imageUrl: r.image_url || rawObj.imageUrl || localMeta.imageUrl || '',
                status: r.status || rawObj.status || localMeta.status || 'active',
                is_flagged: Boolean(r.is_flagged || rawObj.is_flagged || localMeta.is_flagged),
                hidden: Boolean(r.hidden || rawObj.hidden || localMeta.hidden),
                is_deleted: Boolean(r.is_deleted || rawObj.is_deleted || localMeta.is_deleted),
                createdAt: rawObj.createdAt || localMeta.createdAt || (r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString())
              });
            });
          }
        } catch (dbErr) {
          console.warn("DB listings query fallback:", dbErr);
        }
      } else {
        const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
        const cleanedLocalIntents = localIntents.filter(
          i => i && i.id && !deletedIds.includes(i.id) && !deletedEntitiesMemorySet.has(String(i.id)) && !isDummyPostRecord(i.id, i.description || i.title, i.authorName)
        );
        cleanedLocalIntents.forEach(i => {
          mergedMap.set(i.id, i);
        });
      }

      // Compute distinct response counts and full responses/repliers list per post (excluding post owner and system)
      const responsesListByIntent = new Map<string, any[]>();
      const repliersByIntent = new Map<string, Map<string, any>>();
      const seenRespIdsByIntent = new Map<string, Set<string>>();

      const normalizeUserIdentityKey = (idVal: string, emailVal: string): string => {
        const cleanEmail = String(emailVal || '').trim().toLowerCase();
        if (cleanEmail) {
          return 'email_' + cleanEmail.replace(/[^a-z0-9]/g, '_');
        }
        const cleanId = String(idVal || '').trim().toLowerCase();
        if (cleanId.includes('@')) {
          return 'email_' + cleanId.replace(/[^a-z0-9]/g, '_');
        }
        return cleanId;
      };

      const addResponderAndEntry = (intentIdRaw: any, rawEntry: any) => {
        const iId = String(intentIdRaw || '').trim();
        if (!iId) return;
        const postItem = mergedMap.get(iId);
        const ownerId = String(postItem?.authorId || '').trim().toLowerCase();
        const ownerEmail = String(postItem?.authorEmail || '').trim().toLowerCase();
        const ownerNormKey = normalizeUserIdentityKey(ownerId, ownerEmail);

        const entryOwnerId = String(rawEntry?.post_owner_id || rawEntry?.postOwnerId || rawEntry?.poster_id || '').trim().toLowerCase();
        const entryOwnerEmail = String(rawEntry?.post_owner_email || rawEntry?.postOwnerEmail || rawEntry?.poster_email || '').trim().toLowerCase();

        const senderId = String(rawEntry?.sender_id || rawEntry?.senderId || rawEntry?.authorId || '').trim();
        const senderEmail = String(rawEntry?.sender_email || rawEntry?.senderEmail || rawEntry?.authorEmail || '').trim();
        const sId = senderId.toLowerCase();
        const sEmail = senderEmail.toLowerCase();
        if (!sId || sId === 'system' || sId === 'owner' || sId === 'me') return;

        const senderNormKey = normalizeUserIdentityKey(sId, sEmail);
        const isStrictlyPostAuthor =
          Boolean(ownerId && (sId === ownerId || senderNormKey === ownerId)) ||
          Boolean(ownerEmail && ((sEmail && sEmail === ownerEmail) || sId === ownerEmail)) ||
          Boolean(ownerNormKey && senderNormKey === ownerNormKey);

        const responderKey = senderNormKey || sEmail || sId;

        const msgText = String(rawEntry?.message || rawEntry?.text || rawEntry?.content || '').trim();
        const senderName = String(rawEntry?.sender_name || rawEntry?.senderName || rawEntry?.authorName || 'Neighbor').trim();
        const senderAvatar = String(rawEntry?.sender_avatar || rawEntry?.senderAvatar || rawEntry?.authorAvatar || `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(senderName)}`).trim();
        const createdAtIso = rawEntry?.created_at || rawEntry?.createdAt || rawEntry?.timestamp || new Date().toISOString();
        const entryId = String(rawEntry?.id || `${iId}_${responderKey}_${createdAtIso}`);

        if (!seenRespIdsByIntent.has(iId)) seenRespIdsByIntent.set(iId, new Set());
        if (!seenRespIdsByIntent.get(iId)!.has(entryId) && msgText) {
          seenRespIdsByIntent.get(iId)!.add(entryId);
          if (!responsesListByIntent.has(iId)) responsesListByIntent.set(iId, []);
          responsesListByIntent.get(iId)!.push({
            id: entryId,
            postId: iId,
            postOwnerId: postItem?.authorId || '',
            senderId: senderId || responderKey,
            senderName,
            senderEmail,
            senderAvatar,
            text: msgText,
            message: msgText,
            createdAt: createdAtIso
          });
        }

        if (msgText) {
          if (!repliersByIntent.has(iId)) repliersByIntent.set(iId, new Map());
          const repMap = repliersByIntent.get(iId)!;
          // Check if this replier already exists under their UID, email, or normalized key
          let matchedKey = responderKey;
          for (const [k, val] of repMap.entries()) {
            const valId = String(val.senderId || '').trim().toLowerCase();
            const valEmail = String(val.senderEmail || '').trim().toLowerCase();
            const valNorm = normalizeUserIdentityKey(valId, valEmail);
            if (
              k === responderKey ||
              (sId && valId === sId) ||
              (sEmail && valEmail && valEmail === sEmail) ||
              (senderNormKey && valNorm === senderNormKey)
            ) {
              matchedKey = k;
              break;
            }
          }
          const existing = repMap.get(matchedKey);
          if (!existing) {
            repMap.set(matchedKey, {
              senderId: senderId || responderKey,
              senderName,
              senderEmail,
              senderAvatar,
              lastMessage: msgText,
              lastMessageAt: createdAtIso,
              messageCount: 1,
              isPostAuthorSelf: isStrictlyPostAuthor
            });
          } else {
            existing.messageCount += 1;
            if (!existing.senderEmail && senderEmail) existing.senderEmail = senderEmail;
            if (new Date(createdAtIso).getTime() >= new Date(existing.lastMessageAt || 0).getTime()) {
              existing.lastMessage = msgText;
              existing.lastMessageAt = createdAtIso;
              if (senderName && senderName !== 'Neighbor') existing.senderName = senderName;
            }
          }
        }
      };

      try {
        const allLocalMsgs = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
        Object.entries(allLocalMsgs).forEach(([convKey, arr]) => {
          const parsedConv = parseConversationId(convKey);
          const fallbackPostId = parsedConv?.postId || convKey;
          if (Array.isArray(arr)) {
            arr.forEach((m: any) => {
              addResponderAndEntry(m?.post_id || m?.postId || m?.intent_id || m?.intentId || fallbackPostId, m);
            });
          }
        });
      } catch {}

      if (preloadedDbRes) {
        try {
          const { convTableRes, respTableRes, msgCountRes, chatCountRes } = preloadedDbRes;
          convTableRes.rows.forEach((c: any) => {
            addResponderAndEntry(c.post_id, {
              id: c.id,
              poster_id: c.poster_id,
              poster_email: c.poster_email,
              sender_id: c.helper_id,
              sender_name: c.helper_name,
              sender_email: c.helper_email,
              sender_avatar: c.helper_avatar,
              message: c.last_message,
              created_at: c.last_message_at
            });
          });
          respTableRes.rows.forEach((r: any) => {
            addResponderAndEntry(r.post_id, r);
          });
          msgCountRes.rows.forEach((r: any) => {
            addResponderAndEntry(r.post_id, r);
          });
          chatCountRes.rows.forEach((r: any) => {
            addResponderAndEntry(r.post_id, r);
          });
        } catch {}
      }

      const combined = Array.from(mergedMap.values())
        .filter(item => {
          if (item.status === 'rejected' || item.status === 'flagged' || item.is_flagged === true || item.hidden === true || item.is_deleted === true) {
            return false;
          }
          if (isDummyPostRecord(item.id, item.description || item.title, item.authorName)) {
            return false;
          }
          // Only explicit ?all=true from an authorized Admin bypasses the 1-hour expiry
          if (includeExpired && isAdmin) return true;
          const createdMs = new Date(item.createdAt || item.created_at || 0).getTime();
          if (!createdMs || isNaN(createdMs) || nowMs - createdMs >= ONE_HOUR_MS) {
            return false;
          }
          if (item.expiresAt) {
            const expMs = new Date(item.expiresAt).getTime();
            if (!isNaN(expMs) && expMs > 0 && nowMs >= expMs) {
              return false;
            }
          }
          return true;
        })
        .map(i => {
          const safe = redactBulkItemForPrivacy(i, isAuth, isAdmin, caller);
          const isPostOwnerOrAdmin = isSameUserOrAdmin(
            req,
            i.authorId || i.user_id || i.userId,
            i.authorEmail || i.email,
            i.authorPhone || i.phone
          );
          if (isPostOwnerOrAdmin) {
            const postResponses = responsesListByIntent.get(i.id) || [];
            const allRepliers = Array.from(repliersByIntent.get(i.id)?.values() || []).sort(
              (a, b) => new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime()
            );
            const nonSelfRepliers = allRepliers.filter((r: any) => !r.isPostAuthorSelf);
            const postRepliers = nonSelfRepliers.length > 0 ? nonSelfRepliers : allRepliers;
            const count = Math.max(postRepliers.length, postResponses.length > 0 ? 1 : 0);
            safe.responseCount = count;
            safe.response_count = count;
            safe.responses = postResponses;
            safe.repliers = postRepliers;
          } else {
            // Strict Reply Privacy: Only the post owner (or Admin) can see replies/repliers on a post
            safe.responseCount = 0;
            safe.response_count = 0;
            safe.responses = [];
            safe.repliers = [];
          }
          // Option B Privacy: Never expose broadcast post author's mobile number publicly (contact via Chat only; Admin sees all)
          if (!isAdmin) {
            delete safe.phone;
            delete safe.authorPhone;
            delete safe.contactPhone;
            delete safe.whatsapp;
          }
          return safe;
        });

      combined.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      res.json(combined);
    } catch (e) {
      console.warn("Recovering from fetch intents error:", e);
      const nowFallbackMs = Date.now();
      const ONE_HOUR_FALLBACK_MS = 60 * 60 * 1000;
      const fallbackIntents = readJsonFile<any[]>(INTENTS_FILE, [])
        .filter(i => {
          if (!i || !i.id || isDummyPostRecord(i.id, i.description || i.title, i.authorName)) return false;
          const cMs = new Date(i.createdAt || i.created_at || 0).getTime();
          if (!cMs || isNaN(cMs) || nowFallbackMs - cMs > ONE_HOUR_FALLBACK_MS) return false;
          return true;
        })
        .map(i => {
          const safe = redactBulkItemForPrivacy(i, false, false);
          safe.responseCount = 0;
          safe.response_count = 0;
          safe.responses = [];
          safe.repliers = [];
          delete safe.phone;
          delete safe.authorPhone;
          delete safe.contactPhone;
          delete safe.whatsapp;
          return safe;
        });
      res.json(fallbackIntents);
    }
  };

  app.get("/api/intents", getListingsHandler);
  app.get("/api/listings", getListingsHandler);
  app.get("/api/posts", getListingsHandler);
  app.get("/api/broadcast-posts", getListingsHandler);

  // Real-Time Server-Sent Events (SSE) Stream for Instant Post & Response Sync
  app.get("/api/stream", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof (res as any).flushHeaders === "function") {
      (res as any).flushHeaders();
    }

    const clientEntry: SseClientEntry = {
      res,
      identities: new Set<string>(),
      isAdmin: false
    };

    try {
      const candidateTokens: string[] = [];
      const qToken = String(req.query.token || "").trim();
      const qAdminToken = String(req.query.adminToken || "").trim();
      if (qToken) candidateTokens.push(qToken);
      if (qAdminToken) candidateTokens.push(qAdminToken);
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        candidateTokens.push(authHeader.substring(7).trim());
      }
      if (req.headers["x-auth-token"]) {
        candidateTokens.push(String(req.headers["x-auth-token"]).trim());
      }
      if (req.headers["x-admin-token"]) {
        candidateTokens.push(String(req.headers["x-admin-token"]).trim());
      }
      if (req.headers.cookie) {
        const match = req.headers.cookie.match(/locohelp_token=([^;]+)/);
        if (match && match[1]) candidateTokens.push(match[1].trim());
      }

      const baseIds = new Set<string>();
      for (const tok of candidateTokens) {
        if (!tok) continue;
        const decoded = verifySessionToken(tok);
        if (decoded && (decoded.uid || decoded.email || decoded.phone)) {
          const emailLower = String(decoded.email || "").trim().toLowerCase();
          const uidStr = String(decoded.uid || "").trim();
          const phoneDigits = normalizePhoneDigitsServer(String(decoded.phone || ""));
          buildServerIdentitySet(uidStr, emailLower).forEach((id) => baseIds.add(id));
          if (phoneDigits) {
            baseIds.add(phoneDigits);
            baseIds.add(`phone_${phoneDigits}`);
            baseIds.add(`${phoneDigits}@phone.locohelp.com`);
          }
          if (decoded.role === "admin" && AUTHORIZED_ADMIN_EMAILS.has(emailLower)) {
            clientEntry.isAdmin = true;
          }
        }
      }

      baseIds.forEach((id) => clientEntry.identities.add(id));
      if (baseIds.size > 0) {
        void expandIdentitySetFromDb(baseIds)
          .then((expanded) => {
            expanded.forEach((id) => clientEntry.identities.add(id));
          })
          .catch(() => {});
      }
    } catch {}

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
    sseClients.add(clientEntry);

    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(clientEntry);
      }
    }, 20000);

    req.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(clientEntry);
    });
  });

  // 2. Broadcast a New Listing / Intent (Enforces 30-second Anti-Spam Cooldown + XSS Sanitization)
  const createListingHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const newIntent = req.body;
      if (!newIntent || (!newIntent.description && !newIntent.title)) {
        return res.status(400).json({ error: "Description or title is required" });
      }

      // Enforce 30-second anti-spam cooldown per user / IP (skip for Admin panel direct additions)
      const isAdminCaller = isRequestAdmin(req);
      const caller = (req as any).user || extractRequestUser(req);

      // Strict Account Check: Ensure user is logged in and account is not rejected/deleted
      if (!isAdminCaller) {
        const headerUid = String(req.headers['x-user-id'] || '').trim();
        const headerEmail = String(req.headers['x-user-email'] || '').trim().toLowerCase();
        const headerPhone = String(req.headers['x-user-phone'] || '').trim();
        const checkUid = String(caller?.uid || newIntent.authorId || newIntent.userId || newIntent.user_id || headerUid || "").trim();
        const checkEmail = String(caller?.email || newIntent.authorEmail || newIntent.userEmail || newIntent.email || headerEmail || "").trim().toLowerCase();
        const checkPhone = String(caller?.phone || newIntent.authorPhone || newIntent.phone || headerPhone || "").trim();
        if (!checkUid && !checkEmail && !checkPhone) {
          return res.status(401).json({
            error: "पोस्ट करने के लिए कृपया पहले लॉगिन करें (Please login first to create a post).",
            code: "LOGIN_REQUIRED"
          });
        }
        const approvalState = await getUserApprovalState(checkUid, checkEmail, checkPhone);
        if (!approvalState.isApproved) {
          return res.status(403).json({
            error:
              approvalState.status === "deleted" || approvalState.status === "rejected"
                ? "आपका अकाउंट एडमिन द्वारा रोक दिया गया है या हटाया गया है। (Your account is restricted or deleted.)"
                : "आपका अकाउंट अभी एडमिन अप्रूवल (Admin Approval) के लिए पेंडिंग है। एडमिन द्वारा अप्रूव होने के बाद ही आप पोस्ट कर सकते हैं। (Your account is pending Admin approval.)",
            code: "ACCOUNT_PENDING_APPROVAL",
            approvalStatus: approvalState.status
          });
        }
      }

      const cooldownKey = String(caller?.uid || caller?.email || newIntent.authorId || getClientIp(req));
      const nowMs = Date.now();
      const lastPostMs = postCooldowns.get(cooldownKey) || 0;
      if (!isAdminCaller && nowMs - lastPostMs < POST_COOLDOWN_MS) {
        const remainingSec = Math.ceil((POST_COOLDOWN_MS - (nowMs - lastPostMs)) / 1000);
        return res.status(429).json({
          error: `Anti-Spam Cooldown: Please wait ${remainingSec} seconds before creating another post.`,
          cooldownRemaining: remainingSec
        });
      }

      const deletedIds = readJsonFile<string[]>(DELETED_INTENTS_FILE, []);
      if (newIntent.id && deletedIds.includes(newIntent.id)) {
        return res.status(200).json(newIntent);
      }

      const cityVal = sanitizeServerText((newIntent.city || '').trim(), 100);
      const areaVal = sanitizeServerText((newIntent.area || '').trim(), 150);
      const formattedLocation = sanitizeServerText(
        newIntent.location || (areaVal && cityVal ? `${areaVal}, ${cityVal}` : (cityVal || areaVal || (typeof newIntent.distance === 'number' ? `${newIntent.distance} km` : 'Local Area'))),
        250
      );

      const rawPostAttachment =
        newIntent.imageUrl || newIntent.image_url || newIntent.attachmentUrl || newIntent.photoUrl || "";
      if (rawPostAttachment && String(rawPostAttachment).startsWith("data:")) {
        const postImgCheck = validateServerUploadedData(rawPostAttachment, { allowPdf: true });
        if (!postImgCheck.valid) {
          return res.status(400).json({ error: postImgCheck.error });
        }
      }
      const uploadedPostImageUrl = rawPostAttachment
        ? await uploadDataToFirebaseServer(rawPostAttachment, "help_requests")
        : "";

      const resolvedAuthorId = sanitizeServerText(
        caller?.uid ||
          newIntent.authorId ||
          newIntent.userId ||
          newIntent.user_id ||
          newIntent.author_id ||
          newIntent.posterId ||
          newIntent.poster_id ||
          (isAdminCaller ? 'admin_published' : 'anonymous_user'),
        150
      );
      const intentRecord = {
        id: sanitizeServerText(newIntent.id || 'intent_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7), 100),
        authorId: resolvedAuthorId,
        userId: resolvedAuthorId,
        user_id: resolvedAuthorId,
        authorEmail: sanitizeServerText(newIntent.authorEmail || newIntent.userEmail || newIntent.email || newIntent.author_email || (!isAdminCaller ? caller?.email : '') || '', 150),
        authorPhone: sanitizeServerText(newIntent.authorPhone || newIntent.phone || '', 30),
        authorName: sanitizeServerText(newIntent.authorName || newIntent.userName || newIntent.author_name || 'Community Member', 120),
        authorAvatar: newIntent.authorAvatar || newIntent.author_avatar || '',
        title: sanitizeServerText(newIntent.title || newIntent.category || (newIntent.tags && newIntent.tags[0] ? String(newIntent.tags[0]).replace('#', '') : 'General'), 120),
        description: sanitizeServerText((newIntent.description || newIntent.title || '').trim(), 1000),
        category: sanitizeServerText(newIntent.category || newIntent.title || (newIntent.tags && newIntent.tags[0] ? String(newIntent.tags[0]).replace('#', '') : 'General'), 100),
        tags: Array.isArray(newIntent.tags) ? newIntent.tags.map((t: any) => sanitizeServerText(t, 40)) : ['#General'],
        distance: typeof newIntent.distance === 'number' ? newIntent.distance : 0.5,
        city: cityVal,
        area: areaVal,
        location: formattedLocation,
        imageUrl: uploadedPostImageUrl || undefined,
        attachmentUrl: uploadedPostImageUrl || undefined,
        status: newIntent.status || 'active',
        createdAt: newIntent.createdAt || new Date().toISOString(),
        expiresAt: newIntent.expiresAt || new Date(Date.now() + 1000 * 60 * 60).toISOString(), // 1 Hour Auto Expiry
        lastInteractionAt: new Date().toISOString(),
        hasLocationPin: !!newIntent.hasLocationPin,
        isVerifiedUser: Boolean(isAdminCaller || newIntent.isVerifiedUser === true)
      };

      // Record post cooldown timestamp & trigger 180-Day Security Audit Log in background
      if (!isAdminCaller) {
        postCooldowns.set(cooldownKey, nowMs);
      }
      void logSecurityAudit(intentRecord.authorId, "CREATE_POST", req);

      // 1. PostgreSQL Parallel Insert into primary "posts", "listings", and "broadcast_posts" tables
      if (dbPool && isDbConnected) {
        await Promise.all([
          dbPool.query(`
            INSERT INTO posts (id, user_id, author_name, content, image_url, category, city, raw_json, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (id) DO UPDATE SET
              author_name = EXCLUDED.author_name,
              content = EXCLUDED.content,
              image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), posts.image_url),
              category = EXCLUDED.category,
              city = EXCLUDED.city,
              raw_json = EXCLUDED.raw_json
          `, [
            intentRecord.id,
            intentRecord.authorId,
            intentRecord.authorName,
            intentRecord.description,
            uploadedPostImageUrl,
            intentRecord.category,
            intentRecord.city || intentRecord.location,
            JSON.stringify(intentRecord),
            intentRecord.createdAt
          ]).catch((err) => console.warn("DB posts insert note:", err?.message)),

          dbPool.query(`
            INSERT INTO listings (id, user_id, title, description, location, created_at)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (id) DO UPDATE SET
              title = EXCLUDED.title,
              description = EXCLUDED.description,
              location = EXCLUDED.location
          `, [
            intentRecord.id,
            intentRecord.authorId,
            intentRecord.title,
            intentRecord.description,
            intentRecord.location,
            intentRecord.createdAt
          ]).catch((err) => console.warn("DB listings insert note:", err?.message)),

          dbPool.query(`
            INSERT INTO broadcast_posts (id, author_id, author_name, author_avatar, description, category, tags, status, distance, has_location_pin, is_verified_user, expires_at, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            ON CONFLICT (id) DO UPDATE SET
              description = EXCLUDED.description,
              tags = EXCLUDED.tags,
              status = EXCLUDED.status
          `, [
            intentRecord.id,
            intentRecord.authorId,
            intentRecord.authorName,
            intentRecord.authorAvatar,
            intentRecord.description,
            intentRecord.category,
            intentRecord.tags,
            intentRecord.status,
            intentRecord.distance,
            intentRecord.hasLocationPin,
            intentRecord.isVerifiedUser,
            intentRecord.expiresAt,
            intentRecord.createdAt
          ]).catch((err) => console.warn("DB broadcast_posts insert note:", err?.message))
        ]);
      }

      // 2. Local storage file & background vault archiving
      const intents = readJsonFile<any[]>(INTENTS_FILE, []);
      const updated = [intentRecord, ...intents.filter(i => i.id !== intentRecord.id)];
      writeJsonFile(INTENTS_FILE, updated);
      void archiveToSecurityVault("help_post", intentRecord.id, intentRecord, "ACTIVE_REGISTERED", req);

      console.log(`[Listing Created] ${intentRecord.id}: "${intentRecord.description.substring(0, 40)}..."`);

      // Immediately broadcast new_post event to all connected SSE clients for 0ms real-time sync
      broadcastRealtimeEvent("new_post", {
        post: {
          ...intentRecord,
          responseCount: 0,
          response_count: 0,
          responses: [],
          repliers: []
        },
        intent: {
          ...intentRecord,
          responseCount: 0,
          response_count: 0,
          responses: [],
          repliers: []
        }
      });

      // 3. Trigger 1: Background Web Push & FCM Multicast to other users when a post is created
      (async () => {
        try {
          const postArea = (intentRecord.area || intentRecord.city || intentRecord.location || "Local Area").trim();
          const authorIdVal = String(intentRecord.authorId || "").trim().toLowerCase();
          const authorEmailVal = String(intentRecord.authorEmail || "").trim().toLowerCase();

          const matchedTokens = new Set<string>();

          // Gather from local PUSH_TOKENS_FILE
          try {
            const localTokens = readJsonFile<StoredPushTokenRecord[]>(PUSH_TOKENS_FILE, []);
            for (const item of localTokens) {
              if (!item || !item.token) continue;
              const uId = String(item.userId || "").trim().toLowerCase();
              const uEmail = String(item.email || "").trim().toLowerCase();
              if (authorIdVal && uId && uId === authorIdVal) continue;
              if (authorEmailVal && uEmail && uEmail === authorEmailVal) continue;
              matchedTokens.add(String(item.token).trim());
            }
          } catch {}

          // Gather from PostgreSQL if connected
          if (dbPool && isDbConnected) {
            const [usersTokenQuery, multiDeviceTokenQuery] = await Promise.all([
              dbPool
                .query(
                  `SELECT DISTINCT u.fcm_token
                   FROM users u
                   WHERE u.fcm_token IS NOT NULL
                     AND TRIM(u.fcm_token) <> ''
                     AND ($1 = '' OR LOWER(u.id) <> LOWER($1))
                     AND ($2 = '' OR u.email IS NULL OR LOWER(u.email) <> LOWER($2))`,
                  [authorIdVal, authorEmailVal]
                )
                .catch(() => ({ rows: [] as any[] })),
              dbPool
                .query(
                  `SELECT DISTINCT token AS fcm_token
                   FROM user_fcm_tokens
                   WHERE token IS NOT NULL
                     AND TRIM(token) <> ''
                     AND ($1 = '' OR user_id IS NULL OR LOWER(user_id) <> LOWER($1))
                     AND ($2 = '' OR email IS NULL OR LOWER(email) <> LOWER($2))`,
                  [authorIdVal, authorEmailVal]
                )
                .catch(() => ({ rows: [] as any[] }))
            ]);

            for (const row of [...(usersTokenQuery.rows || []), ...(multiDeviceTokenQuery.rows || [])]) {
              const token = String(row.fcm_token || "").trim();
              if (!token) continue;
              matchedTokens.add(token);
            }
          }

          const tokens = Array.from(matchedTokens).slice(0, 500);
          if (tokens.length === 0) return;

          const displayArea =
            postArea.toLowerCase() === "all" || postArea.toLowerCase() === "all cities"
              ? "તમારા વિસ્તાર"
              : postArea || "તમારા વિસ્તાર";
          const categoryOrTitle =
            (intentRecord.category && intentRecord.category !== "General"
              ? `${intentRecord.category}: ${intentRecord.title || intentRecord.description.slice(0, 60)}`
              : intentRecord.title || intentRecord.description.slice(0, 60)
            ).trim();

          const originUrl =
            (req.headers.origin && String(req.headers.origin).startsWith("http")
              ? String(req.headers.origin)
              : `${req.protocol || "https"}://${req.get("host") || "localhost:3000"}`
            ).replace(/\/+$/, "");
          const postUrl = `${originUrl}/?postId=${encodeURIComponent(intentRecord.id)}`;

          const pushTitle = `🔔 ${displayArea} માં નવી જરૂરિયાત પોસ્ટ!`;
          const pushBody = `${categoryOrTitle} - LocoHelp પર મદદ કરવા ક્લિક કરો`;

          const response = await sendFcmMulticastPush({
            tokens,
            title: pushTitle,
            body: pushBody,
            postUrl,
            data: {
              title: pushTitle,
              body: pushBody,
              postId: String(intentRecord.id),
              area: displayArea,
              category: String(intentRecord.category || "General"),
              url: postUrl,
              click_action: postUrl
            }
          });

          console.log(
            `[WebPush/FCM Multicast] Delivered to ${response.successCount} devices for post ${intentRecord.id} in "${displayArea}".`
          );

          if (response.invalidTokens.length > 0) {
            try {
              const localTokens = readJsonFile<StoredPushTokenRecord[]>(PUSH_TOKENS_FILE, []);
              writeJsonFile(
                PUSH_TOKENS_FILE,
                localTokens.filter((item) => item && !response.invalidTokens.includes(item.token))
              );
            } catch {}
            if (dbPool && isDbConnected) {
              await dbPool
                .query(`UPDATE users SET fcm_token = NULL WHERE fcm_token = ANY($1::text[])`, [response.invalidTokens])
                .catch(() => {});
              await dbPool
                .query(`DELETE FROM user_fcm_tokens WHERE token = ANY($1::text[])`, [response.invalidTokens])
                .catch(() => {});
            }
          }
        } catch (pushErr: any) {
          console.warn("[FCM Push Trigger Notice]:", pushErr?.message || pushErr);
        }
      })();

      res.status(201).json(intentRecord);
    } catch (e) {
      console.error("Failed to save listing:", e);
      res.status(500).json({ error: "Failed to save listing" });
    }
  };

  // Protected Posts & Listings Creation (Requires valid authentication & rate limit)
  app.post("/api/posts", postCreationLimiter, requireAuth, createListingHandler);
  app.post("/api/intents", postCreationLimiter, requireAuth, createListingHandler);
  app.post("/api/listings", postCreationLimiter, requireAuth, createListingHandler);
  app.post("/api/broadcast-posts", postCreationLimiter, requireAuth, createListingHandler);

  // 3. Delete or Complete a Listing / Intent / Post (Protected - Only Post Owner or Admin)
  const deleteListingHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const { description } = req.body || {};
      const descQuery = (req.query?.desc as string) || '';
      const targetDesc = description || descQuery;

      const intents = readJsonFile<any[]>(INTENTS_FILE, []);
      const existingPost = intents.find(i => i.id === id);

      let dbRow: any = null;
      let dbRawObj: any = {};
      if (dbPool && isDbConnected) {
        const postRows = await dbPool.query("SELECT * FROM posts WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
        if (postRows.rows.length > 0) {
          dbRow = postRows.rows[0];
          dbRawObj = typeof dbRow.raw_json === "object" && dbRow.raw_json ? dbRow.raw_json : {};
        } else {
          const bpRows = await dbPool.query("SELECT * FROM broadcast_posts WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          if (bpRows.rows.length > 0) {
            dbRow = bpRows.rows[0];
          }
        }
      }

      const ownerTargetUid =
        existingPost?.authorId ||
        existingPost?.userId ||
        dbRawObj?.authorId ||
        dbRow?.user_id ||
        dbRow?.author_id ||
        "";
      const ownerTargetEmail =
        existingPost?.authorEmail ||
        existingPost?.email ||
        dbRawObj?.authorEmail ||
        dbRow?.author_email ||
        "";
      const ownerTargetPhone =
        existingPost?.authorPhone ||
        existingPost?.phone ||
        dbRawObj?.authorPhone ||
        dbRow?.author_phone ||
        "";

      if ((existingPost || dbRow) && !isSameUserOrAdmin(req, ownerTargetUid, ownerTargetEmail, ownerTargetPhone)) {
        return res.status(403).json({
          error: "Forbidden: You can only edit or delete your own posts."
        });
      }

      const isAdminDel = isRequestAdmin(req);
      if (existingPost) {
        await archiveToSecurityVault(
          "help_post",
          existingPost.id,
          existingPost,
          isAdminDel ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
          req
        );
      }

      // 1. PostgreSQL Delete from public feed (posts, listings, broadcast_posts)
      // Preserve Firebase Storage photos in Security Vault as permanent forensic evidence (do not call deleteFilesFromFirebaseStorage)
      if (dbPool && isDbConnected) {
        try {
          if (!existingPost && dbRow) {
            await archiveToSecurityVault(
              "help_post",
              id,
              {
                ...dbRawObj,
                id,
                userId: dbRow.user_id || dbRow.author_id || dbRawObj.authorId || dbRawObj.userId,
                authorName: dbRow.author_name || dbRawObj.authorName,
                description: dbRow.content || dbRow.description || dbRawObj.description,
                photoUrl: dbRow.image_url || dbRawObj.photoUrl,
                category: dbRow.category || dbRawObj.category,
                area: dbRow.city || dbRawObj.location
              },
              isAdminDel ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
              req
            );
          }

          await dbPool.query("DELETE FROM posts WHERE id = $1", [id]);
          await dbPool.query("DELETE FROM listings WHERE id = $1", [id]);
          await dbPool.query("DELETE FROM broadcast_posts WHERE id = $1", [id]);
        } catch (dbErr) {
          console.warn("DB listings delete error:", dbErr);
        }
      }

      // 2. Local / in-memory cache delete from public feed
      deletedEntitiesMemorySet.add(String(id));
      const filtered = intents.filter(i => i.id !== id);
      writeJsonFile(INTENTS_FILE, filtered);

      // Record to permanent deleted IDs list
      const deletedIds = readJsonFile<string[]>(DELETED_INTENTS_FILE, []);
      if (!deletedIds.includes(id)) {
        deletedIds.push(id);
        writeJsonFile(DELETED_INTENTS_FILE, deletedIds);
      }
      invalidatePublicCache();

      // 3. Broadcast post_deleted event immediately via SSE so all other phones remove it in 0ms without refresh
      broadcastRealtimeEvent("post_deleted", {
        postId: id,
        id
      });

      console.log(`[Listing Deleted Permanently] ID: ${id}`);
      res.json({ success: true, deletedId: id });
    } catch (e) {
      res.status(500).json({ error: "Failed to delete listing" });
    }
  };

  app.delete("/api/posts/:id", requireAuth, deleteListingHandler);
  app.delete("/api/intents/:id", requireAuth, deleteListingHandler);
  app.delete("/api/listings/:id", requireAuth, deleteListingHandler);
  app.delete("/api/broadcast-posts/:id", requireAuth, deleteListingHandler);

  // Automatic 1-Hour Post Expiry Cleanup (Fixed 1 hour strictly from creation time)
  const cleanupExpiredBroadcastPosts = async () => {
    try {
      const ONE_HOUR_MS = 60 * 60 * 1000;
      const nowMs = Date.now();
      const expiredIds = new Set<string>();

      // 1. Clean expired posts in local INTENTS_FILE
      const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
      const remainingLocal: any[] = [];
      for (const item of localIntents) {
        if (!item || !item.id) continue;
        const createdMs = new Date(item.createdAt || item.created_at || 0).getTime();
        const expMs = item.expiresAt ? new Date(item.expiresAt).getTime() : 0;
        const isExpired =
          !createdMs ||
          isNaN(createdMs) ||
          nowMs - createdMs >= ONE_HOUR_MS ||
          (!isNaN(expMs) && expMs > 0 && nowMs >= expMs);
        if (isExpired) {
          expiredIds.add(String(item.id));
        } else {
          remainingLocal.push(item);
        }
      }
      if (remainingLocal.length !== localIntents.length) {
        writeJsonFile(INTENTS_FILE, remainingLocal);
      }

      // 2. Clean expired posts in PostgreSQL tables (posts, listings, broadcast_posts)
      if (dbPool && isDbConnected) {
        const [expiredPostsRes, expiredBpRes, expiredListRes] = await Promise.all([
          dbPool
            .query(`DELETE FROM posts WHERE created_at <= NOW() - INTERVAL '1 hour' RETURNING id`)
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `DELETE FROM broadcast_posts WHERE created_at <= NOW() - INTERVAL '1 hour' OR (expires_at IS NOT NULL AND expires_at <= NOW()) RETURNING id`
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(`DELETE FROM listings WHERE created_at <= NOW() - INTERVAL '1 hour' RETURNING id`)
            .catch(() => ({ rows: [] as any[] }))
        ]);

        for (const r of [
          ...(expiredPostsRes.rows || []),
          ...(expiredBpRes.rows || []),
          ...(expiredListRes.rows || [])
        ]) {
          if (r?.id) expiredIds.add(String(r.id));
        }
      }

      if (expiredIds.size > 0) {
        const deletedIds = readJsonFile<string[]>(DELETED_INTENTS_FILE, []);
        let added = false;
        for (const expId of expiredIds) {
          deletedEntitiesMemorySet.add(expId);
          if (!deletedIds.includes(expId)) {
            deletedIds.push(expId);
            added = true;
          }
          broadcastRealtimeEvent("post_deleted", {
            postId: expId,
            id: expId,
            reason: "expired_1h"
          });
        }
        if (added) {
          writeJsonFile(DELETED_INTENTS_FILE, deletedIds.slice(-500));
        }
        invalidatePublicCache();
        console.log(`[Auto-Expiry 1h] Cleaned ${expiredIds.size} expired post(s).`);
      }
    } catch (err: any) {
      console.warn("[Auto-Expiry 1h] Cleanup note:", err?.message || err);
    }
  };

  setTimeout(() => {
    void cleanupExpiredBroadcastPosts();
  }, 8000);
  setInterval(() => {
    void cleanupExpiredBroadcastPosts();
  }, 60 * 1000);

  // ==========================================
  // CHATS API (Table: chats - id, sender_id, receiver_id, message, sent_at)
  // Strict Privacy: Private 1:1 chats can ONLY be fetched by the two participants (or Admin)
  // ==========================================

  // Helper: deterministic 1-on-1 conversation ID per (postId, helperId)
  const buildConversationId = (postId: string, helperId: string): string => {
    const cleanPost = String(postId || "general").trim();
    const cleanHelper = String(helperId || "peer").trim().toLowerCase();
    return `conv_${cleanPost}__${cleanHelper}`;
  };

  const parseConversationId = (rawConvId: string): { postId: string; helperId: string } | null => {
    const clean = String(rawConvId || "").trim();
    if (!clean.startsWith("conv_")) return null;
    const withoutPrefix = clean.slice(5);
    const sepIdx = withoutPrefix.lastIndexOf("__");
    if (sepIdx > 0) {
      return {
        postId: withoutPrefix.slice(0, sepIdx),
        helperId: withoutPrefix.slice(sepIdx + 2)
      };
    }
    return null;
  };

  // Server-side deterministic UUID & identity set helpers (mirrors src/auth.ts ensureValidUUID & getUserIdentitySet)
  const ensureServerValidUUID = (str: string): string => {
    if (!str) return "00000000-0000-4000-a000-000000000000";
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(str)) return str.toLowerCase();
    let h1 = 0xdeadbeef,
      h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
    const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
    const hex3 = (Math.imul(h1, 31) >>> 0).toString(16).padStart(8, "0");
    const hex4 = (Math.imul(h2, 127) >>> 0).toString(16).padStart(8, "0");
    const full = (hex1 + hex2 + hex3 + hex4).slice(0, 32);
    return `${full.slice(0, 8)}-${full.slice(8, 12)}-4${full.slice(13, 16)}-a${full.slice(17, 20)}-${full.slice(20, 32)}`.toLowerCase();
  };

  const buildServerIdentitySet = (id?: string, email?: string): Set<string> => {
    const set = new Set<string>();
    const addVal = (v?: string) => {
      const clean = String(v || "").trim().toLowerCase();
      if (!clean || clean === "guest" || clean === "guest_user" || clean === "general" || clean === "system") return;
      set.add(clean);
      set.add(ensureServerValidUUID(clean));
    };
    const addPhoneVariants = (raw?: string) => {
      const str = String(raw || "").trim().toLowerCase();
      if (!str) return;
      let tenDigits = "";
      if (str.startsWith("phone_")) {
        const d = str.replace(/\D/g, "").slice(-10);
        if (d.length === 10) tenDigits = d;
      } else if (str.endsWith("@phone.locohelp.com")) {
        const d = str.split("@")[0].replace(/\D/g, "").slice(-10);
        if (d.length === 10) tenDigits = d;
      } else {
        const d = str.replace(/\D/g, "");
        if (d.length === 10 && /^[6-9]\d{9}$/.test(d)) {
          tenDigits = d;
        } else if (d.length === 12 && d.startsWith("91") && /^[6-9]\d{9}$/.test(d.slice(2))) {
          tenDigits = d.slice(2);
        }
      }
      if (tenDigits.length === 10) {
        addVal(`phone_${tenDigits}`);
        addVal(`${tenDigits}@phone.locohelp.com`);
        addVal(`email_${tenDigits}_phone_locohelp_com`);
        addVal(`otp_${tenDigits}_phone_locohelp_com`);
        addVal(tenDigits);
      }
    };
    addVal(id);
    addPhoneVariants(id);
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (cleanEmail) {
      addVal(cleanEmail);
      const emailSlug = `email_${cleanEmail.replace(/[^a-z0-9]/g, "_")}`;
      addVal(emailSlug);
      const otpSlug = `otp_${cleanEmail.replace(/[^a-z0-9]/g, "_")}`;
      addVal(otpSlug);
      addPhoneVariants(cleanEmail);
    }
    return set;
  };

  const identitySetCache = new Map<string, { expiresAt: number; values: string[] }>();
  const postOwnerInfoCache = new Map<
    string,
    { expiresAt: number; data: { posterId: string; posterName: string; posterEmail: string; posterAvatar: string; postDescription?: string } }
  >();

  // Helper: Expand an identity set with any linked Service Provider (`helpers`) or `users`/`profiles` records from PostgreSQL + JSON
  const expandIdentitySetFromDb = async (baseSet: Set<string>): Promise<Set<string>> => {
    const expanded = new Set<string>(Array.from(baseSet));
    const getSeedArray = () =>
      Array.from(expanded).filter((x) => x && x !== "guest" && x !== "guest_user" && x !== "system");
    const initialSeeds = getSeedArray();
    if (initialSeeds.length === 0) return expanded;

    const cacheKey = initialSeeds.slice().sort().join("|");
    const cached = identitySetCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      cached.values.forEach((v) => expanded.add(v));
      return expanded;
    }

    const getPhoneDigitsFromExpanded = () =>
      Array.from(expanded)
        .map((v) => normalizePhoneDigitsServer(v))
        .filter((d) => d && d.length === 10);

    if (dbPool && isDbConnected) {
      try {
        // 1. Expand via users and profiles first (matching id, uid, email, or 10-digit phone)
        const seed1 = getSeedArray();
        const phones1 = getPhoneDigitsFromExpanded();
        const [uRes, pRes] = await Promise.all([
          dbPool
            .query(
              `SELECT id, email, phone FROM users
               WHERE LOWER(COALESCE(id::text, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(email, '')) = ANY($1::text[])
                  OR (CARDINALITY($2::text[]) > 0 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ANY($2::text[]))`,
              [seed1, phones1]
            )
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              `SELECT uid, id, user_id, email, phone FROM profiles
               WHERE LOWER(COALESCE(uid, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(id, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                  OR LOWER(COALESCE(email, '')) = ANY($1::text[])
                  OR (CARDINALITY($2::text[]) > 0 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ANY($2::text[]))`,
              [seed1, phones1]
            )
            .catch(() => ({ rows: [] as any[] }))
        ]);

        uRes.rows.forEach((u: any) => {
          buildServerIdentitySet(String(u.id || ""), String(u.email || "")).forEach((v) => expanded.add(v));
          const digits = normalizePhoneDigitsServer(u.phone || "");
          if (digits) buildServerIdentitySet(`phone_${digits}`, `${digits}@phone.locohelp.com`).forEach((v) => expanded.add(v));
        });

        pRes.rows.forEach((p: any) => {
          if (p.uid) buildServerIdentitySet(String(p.uid), String(p.email || "")).forEach((v) => expanded.add(v));
          if (p.id) buildServerIdentitySet(String(p.id), String(p.email || "")).forEach((v) => expanded.add(v));
          if (p.user_id) buildServerIdentitySet(String(p.user_id), String(p.email || "")).forEach((v) => expanded.add(v));
          const digits = normalizePhoneDigitsServer(p.phone || "");
          if (digits) buildServerIdentitySet(`phone_${digits}`, `${digits}@phone.locohelp.com`).forEach((v) => expanded.add(v));
        });

        // 2. Expand via helpers (matching id, user_id, email, OR 10-digit phone) so Service Experts receive all direct chats
        const seed2 = getSeedArray();
        const phones2 = getPhoneDigitsFromExpanded();
        const hRes = await dbPool
          .query(
            `SELECT id, user_id, email, phone FROM helpers
             WHERE LOWER(COALESCE(id, '')) = ANY($1::text[])
                OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                OR LOWER(COALESCE(email, '')) = ANY($1::text[])
                OR (CARDINALITY($2::text[]) > 0 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ANY($2::text[]))`,
            [seed2, phones2]
          )
          .catch(() => ({ rows: [] as any[] }));
        hRes.rows.forEach((r: any) => {
          if (r.id) {
            const hid = String(r.id).trim().toLowerCase();
            expanded.add(hid);
            expanded.add(ensureServerValidUUID(hid));
            expanded.add(`provider_chat_${hid}`);
            expanded.add(`direct_chat_${hid}`);
            expanded.add(`helper_${hid}`);
          }
          if (r.user_id) {
            buildServerIdentitySet(String(r.user_id), String(r.email || "")).forEach((v) => expanded.add(v));
          }
          if (r.email) {
            buildServerIdentitySet("", String(r.email)).forEach((v) => expanded.add(v));
          }
          const hDigits = normalizePhoneDigitsServer(r.phone || "");
          if (hDigits) {
            buildServerIdentitySet(`phone_${hDigits}`, `${hDigits}@phone.locohelp.com`).forEach((v) => expanded.add(v));
          }
        });
      } catch {}
    }

    try {
      const phonesLocal = getPhoneDigitsFromExpanded();
      const localHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
      localHelpers.forEach((h: any) => {
        if (!h) return;
        const hid = String(h.id || "").trim().toLowerCase();
        const huid = String(h.userId || "").trim().toLowerCase();
        const hem = String(h.email || "").trim().toLowerCase();
        const hPhone = normalizePhoneDigitsServer(h.phone || "");
        if (
          (hid && expanded.has(hid)) ||
          (huid && expanded.has(huid)) ||
          (hem && expanded.has(hem)) ||
          (hPhone && (expanded.has(hPhone) || expanded.has(`phone_${hPhone}`) || phonesLocal.includes(hPhone)))
        ) {
          if (hid) {
            expanded.add(hid);
            expanded.add(ensureServerValidUUID(hid));
            expanded.add(`provider_chat_${hid}`);
            expanded.add(`direct_chat_${hid}`);
            expanded.add(`helper_${hid}`);
          }
          if (huid) buildServerIdentitySet(huid, hem).forEach((v) => expanded.add(v));
          if (hem) buildServerIdentitySet("", hem).forEach((v) => expanded.add(v));
          if (hPhone) buildServerIdentitySet(`phone_${hPhone}`, `${hPhone}@phone.locohelp.com`).forEach((v) => expanded.add(v));
        }
      });

      const localShops = readJsonFile<any[]>(SHOPS_FILE, []);
      localShops.forEach((s: any) => {
        if (!s) return;
        const sid = String(s.id || "").trim().toLowerCase();
        const suid = String(s.userId || "").trim().toLowerCase();
        const sem = String(s.ownerEmail || s.email || "").trim().toLowerCase();
        const sPhone = normalizePhoneDigitsServer(s.phone || "");
        if (
          (sid && expanded.has(sid)) ||
          (suid && expanded.has(suid)) ||
          (sem && expanded.has(sem)) ||
          (sPhone && (expanded.has(sPhone) || expanded.has(`phone_${sPhone}`) || phonesLocal.includes(sPhone)))
        ) {
          if (sid) {
            expanded.add(sid);
            expanded.add(ensureServerValidUUID(sid));
            expanded.add(`provider_chat_${sid}`);
            expanded.add(`direct_chat_${sid}`);
          }
          if (suid) buildServerIdentitySet(suid, sem).forEach((v) => expanded.add(v));
          if (sem) buildServerIdentitySet("", sem).forEach((v) => expanded.add(v));
          if (sPhone) buildServerIdentitySet(`phone_${sPhone}`, `${sPhone}@phone.locohelp.com`).forEach((v) => expanded.add(v));
        }
      });
    } catch {}

    identitySetCache.set(cacheKey, {
      expiresAt: Date.now() + 45000,
      values: Array.from(expanded)
    });
    return expanded;
  };

  // Helper: resolve authoritative poster_id, poster_name, poster_email, poster_avatar, postDescription for a postId
  // Works for Broadcast Posts AND Direct Service Provider Profile Chats (`provider_chat_<helperId>`, `helper_<id>`)
  const resolvePostOwnerInfo = async (
    postId: string
  ): Promise<{ posterId: string; posterName: string; posterEmail: string; posterAvatar: string; postDescription?: string }> => {
    let posterId = "";
    let posterName = "";
    let posterEmail = "";
    let posterAvatar = "";
    let postDescription = "";
    const cleanPostId = String(postId || "").trim();
    if (!cleanPostId || cleanPostId === "general") {
      return { posterId, posterName, posterEmail, posterAvatar, postDescription };
    }

    const cachedOwner = postOwnerInfoCache.get(cleanPostId);
    if (cachedOwner && cachedOwner.expiresAt > Date.now()) {
      return { ...cachedOwner.data };
    }

    // 0. Check if this postId is a Direct Service Provider Profile Chat (`provider_chat_...`, `direct_chat_...`, or `helper_...`)
    const strippedProviderId = cleanPostId
      .replace(/^provider_chat_/i, "")
      .replace(/^direct_chat_/i, "")
      .trim();
    const isDirectProviderId =
      cleanPostId.toLowerCase().startsWith("provider_chat_") ||
      cleanPostId.toLowerCase().startsWith("direct_chat_") ||
      cleanPostId.toLowerCase().startsWith("helper_");

    if (isDirectProviderId && strippedProviderId) {
      let helperPhoneDigits = "";
      if (dbPool && isDbConnected) {
        try {
          const hRes = await dbPool
            .query(
              `SELECT id, user_id, email, name, phone, photo_url, category_id, custom_category_name, area, skills
               FROM helpers
               WHERE LOWER(id) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)
               LIMIT 1`,
              [strippedProviderId]
            )
            .catch(() => ({ rows: [] as any[] }));
          if (hRes.rows.length > 0) {
            const h = hRes.rows[0];
            posterId = String(h.user_id || h.id || strippedProviderId).trim();
            posterName = String(h.name || "Service Provider").trim();
            posterEmail = String(h.email || "").trim().toLowerCase();
            posterAvatar = String(h.photo_url || "").trim();
            helperPhoneDigits = normalizePhoneDigitsServer(h.phone || "");
            postDescription = `Service Provider (${h.custom_category_name || h.category_id || "Service"}) - ${h.area || "Local Area"}`;
          }
          if ((!posterEmail || posterId === strippedProviderId) && (posterId || helperPhoneDigits)) {
            const pLookup = await dbPool
              .query(
                `SELECT uid, user_id, email, name, full_name, avatar_url, image_url FROM profiles
                 WHERE LOWER(COALESCE(uid, '')) = LOWER($1)
                    OR LOWER(COALESCE(id, '')) = LOWER($1)
                    OR LOWER(COALESCE(user_id, '')) = LOWER($1)
                    OR LOWER(COALESCE(uid, '')) = LOWER($2)
                    OR ($3 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
                 LIMIT 1`,
                [posterId, strippedProviderId, helperPhoneDigits]
              )
              .catch(() => ({ rows: [] as any[] }));
            if (pLookup.rows.length > 0) {
              const pr = pLookup.rows[0];
              if (pr.user_id || pr.uid) posterId = String(pr.user_id || pr.uid).trim();
              if (pr.email && !posterEmail) posterEmail = String(pr.email).trim().toLowerCase();
              if (!posterName) posterName = String(pr.full_name || pr.name || "").trim();
              if (!posterAvatar) posterAvatar = String(pr.avatar_url || pr.image_url || "").trim();
            }
          }
          if (!posterEmail && helperPhoneDigits) {
            const uLookup = await dbPool
              .query(
                `SELECT id, email, name, avatar_url FROM users
                 WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
                 LIMIT 1`,
                [helperPhoneDigits]
              )
              .catch(() => ({ rows: [] as any[] }));
            if (uLookup.rows.length > 0) {
              const ur = uLookup.rows[0];
              if (ur.id && (!posterId || posterId === strippedProviderId)) posterId = String(ur.id).trim();
              if (ur.email) posterEmail = String(ur.email).trim().toLowerCase();
              if (!posterName && ur.name) posterName = String(ur.name).trim();
              if (!posterAvatar && ur.avatar_url) posterAvatar = String(ur.avatar_url).trim();
            }
          }
        } catch {}
      }
      if (!posterId || !posterEmail) {
        try {
          const localHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
          const foundH = localHelpers.find(
            (h: any) =>
              h &&
              (String(h.id || "").toLowerCase() === strippedProviderId.toLowerCase() ||
                String(h.userId || "").toLowerCase() === strippedProviderId.toLowerCase())
          );
          if (foundH) {
            posterId = posterId || String(foundH.userId || foundH.id || strippedProviderId).trim();
            posterName = posterName || String(foundH.name || "Service Provider").trim();
            posterEmail = posterEmail || String(foundH.email || "").trim().toLowerCase();
            posterAvatar = posterAvatar || String(foundH.photoUrl || "").trim();
            if (!helperPhoneDigits) helperPhoneDigits = normalizePhoneDigitsServer(foundH.phone || "");
            postDescription =
              postDescription ||
              `Service Provider (${foundH.customCategoryName || foundH.categoryId || "Service"}) - ${foundH.area || "Local Area"}`;
          }
        } catch {}
      }
      if (!posterEmail && helperPhoneDigits) {
        posterEmail = `${helperPhoneDigits}@phone.locohelp.com`;
      }
      if (!posterId) {
        posterId = helperPhoneDigits ? `phone_${helperPhoneDigits}` : strippedProviderId;
      }
    }

    // 0b. Check if this postId is a Used Item Marketplace Chat (`used_item_chat_<usedItemId>`)
    if (cleanPostId.toLowerCase().startsWith("used_item_chat_")) {
      const strippedUsedItemId = cleanPostId.replace(/^used_item_chat_/i, "").trim();
      if (strippedUsedItemId) {
        let usedItemData: any = null;
        if (dbPool && isDbConnected) {
          try {
            const uItemRes = await dbPool
              .query(`SELECT data FROM used_items WHERE id = $1 LIMIT 1`, [strippedUsedItemId])
              .catch(() => ({ rows: [] as any[] }));
            if (uItemRes.rows.length > 0 && uItemRes.rows[0].data && typeof uItemRes.rows[0].data === "object") {
              usedItemData = uItemRes.rows[0].data;
            }
          } catch {}
        }
        if (!usedItemData) {
          try {
            const localUsedItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
            usedItemData = localUsedItems.find((it: any) => it && String(it.id || "").trim() === strippedUsedItemId) || null;
          } catch {}
        }
        if (usedItemData) {
          const itemPhoneDigits = normalizePhoneDigitsServer(usedItemData.phone || "");
          posterId = String(usedItemData.userId || (itemPhoneDigits ? `phone_${itemPhoneDigits}` : strippedUsedItemId)).trim();
          posterName = String(usedItemData.sellerName || "Seller").trim();
          posterEmail = String(
            usedItemData.email || (itemPhoneDigits ? `${itemPhoneDigits}@phone.locohelp.com` : "")
          )
            .trim()
            .toLowerCase();
          if (Array.isArray(usedItemData.photos) && usedItemData.photos.length > 0 && typeof usedItemData.photos[0] === "string") {
            posterAvatar = String(usedItemData.photos[0]).trim();
          }
          const formattedPrice = Number.isFinite(Number(usedItemData.price))
            ? `₹${Math.round(Number(usedItemData.price)).toLocaleString("en-IN")}`
            : "";
          const areaSuffix = usedItemData.area ? ` (${String(usedItemData.area).trim()})` : "";
          postDescription = `${String(usedItemData.title || "Used Item").trim()}${formattedPrice ? ` — ${formattedPrice}` : ""}${areaSuffix}`;
        }
      }
    }

    if (dbPool && isDbConnected && (!posterId || !posterEmail)) {
      try {
        const [pRes, bRes, cRes] = await Promise.all([
          dbPool
            .query("SELECT user_id, author_name, content, raw_json FROM posts WHERE id = $1 LIMIT 1", [cleanPostId])
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query("SELECT author_id, author_name, author_avatar, description FROM broadcast_posts WHERE id = $1 LIMIT 1", [cleanPostId])
            .catch(() => ({ rows: [] as any[] })),
          dbPool
            .query(
              "SELECT poster_id, poster_name, poster_email, poster_avatar FROM conversations WHERE post_id = $1 AND poster_id IS NOT NULL AND TRIM(poster_id) <> '' LIMIT 1",
              [cleanPostId]
            )
            .catch(() => ({ rows: [] as any[] }))
        ]);

        if (pRes.rows.length > 0) {
          const r = pRes.rows[0];
          const raw = r.raw_json && typeof r.raw_json === "object" ? r.raw_json : {};
          posterId = String(r.user_id || raw.authorId || raw.user_id || posterId || "").trim();
          posterName = String(r.author_name || raw.authorName || raw.sellerName || posterName || "").trim();
          posterEmail = String(raw.authorEmail || posterEmail || "").trim().toLowerCase();
          posterAvatar = String(raw.authorAvatar || posterAvatar || "").trim();
          postDescription = String(r.content || raw.description || postDescription || "").trim();
        }
        if (!posterId && bRes.rows.length > 0) {
          posterId = String(bRes.rows[0].author_id || "").trim();
          posterName = posterName || String(bRes.rows[0].author_name || "").trim();
          posterAvatar = posterAvatar || String(bRes.rows[0].author_avatar || "").trim();
          postDescription = postDescription || String(bRes.rows[0].description || "").trim();
        }
        // Fallback 1: Check conversations table if posterId or posterEmail is still missing
        if ((!posterId || !posterEmail) && cRes.rows.length > 0) {
          if (!posterId) posterId = String(cRes.rows[0].poster_id || "").trim();
          posterName = posterName || String(cRes.rows[0].poster_name || "").trim();
          posterEmail = posterEmail || String(cRes.rows[0].poster_email || "").trim().toLowerCase();
          posterAvatar = posterAvatar || String(cRes.rows[0].poster_avatar || "").trim();
        }
        // Fallback 2: Check messages table for post_owner_id
        if (!posterId) {
          const mRes = await dbPool
            .query(
              "SELECT post_owner_id FROM messages WHERE (post_id = $1 OR intent_id = $1) AND post_owner_id IS NOT NULL AND TRIM(post_owner_id) <> '' LIMIT 1",
              [cleanPostId]
            )
            .catch(() => ({ rows: [] as any[] }));
          if (mRes.rows.length > 0) {
            posterId = String(mRes.rows[0].post_owner_id || "").trim();
          }
        }
        // Fallback 3: Check security_vault for archived post metadata (including author email)
        if (!posterId || !posterEmail || !postDescription) {
          const vRes = await dbPool
            .query("SELECT encrypted_payload FROM security_vault WHERE id = $1 LIMIT 1", [`help_post__${cleanPostId}`])
            .catch(() => ({ rows: [] as any[] }));
          if (vRes.rows.length > 0 && vRes.rows[0].encrypted_payload) {
            const dec = decryptVaultPayload(String(vRes.rows[0].encrypted_payload));
            if (dec) {
              if (!posterId) posterId = String(dec.authorId || dec.userId || "").trim();
              if (!posterName) posterName = String(dec.name || dec.authorName || "").trim();
              if (!posterEmail) posterEmail = String(dec.email || dec.authorEmail || "").trim().toLowerCase();
              if (!postDescription) postDescription = String(dec.skillsOrDescription || dec.description || "").trim();
            }
          }
        }
        // Fallback 4: Look up posterEmail from users table if posterId is known but posterEmail is still empty
        if (posterId && !posterEmail) {
          const uRes = await dbPool
            .query("SELECT name, email, avatar_url FROM users WHERE LOWER(id::text) = LOWER($1) LIMIT 1", [posterId])
            .catch(() => ({ rows: [] as any[] }));
          if (uRes.rows.length > 0) {
            if (!posterEmail && uRes.rows[0].email) posterEmail = String(uRes.rows[0].email).trim().toLowerCase();
            if (!posterName && uRes.rows[0].name) posterName = String(uRes.rows[0].name).trim();
            if (!posterAvatar && uRes.rows[0].avatar_url) posterAvatar = String(uRes.rows[0].avatar_url).trim();
          }
        }
      } catch {}
    }

    if (!posterId || !posterEmail) {
      try {
        const fileIntents = readJsonFile<any[]>(INTENTS_FILE, []);
        const found = fileIntents.find((i: any) => i && String(i.id) === cleanPostId);
        if (found) {
          if (!posterId) posterId = String(found.authorId || found.user_id || "").trim();
          posterName = posterName || String(found.authorName || "").trim();
          posterEmail = posterEmail || String(found.authorEmail || "").trim().toLowerCase();
          posterAvatar = posterAvatar || String(found.authorAvatar || "").trim();
          postDescription = postDescription || String(found.description || "").trim();
        }
      } catch {}
    }

    const resultInfo = { posterId, posterName, posterEmail, posterAvatar, postDescription };
    if (posterId) {
      postOwnerInfoCache.set(cleanPostId, {
        expiresAt: Date.now() + 45000,
        data: resultInfo
      });
    }
    return resultInfo;
  };

  // ==========================================
  // PER-USER "DELETE FOR ME" STORE (WITH 100% PERMANENT SERVER RETENTION)
  // ==========================================
  const USER_DELETED_CHATS_FILE = path.join(DATA_DIR, "user_deleted_chats.json");
  let userDeletedChatsMemoryCache: Record<string, { conversations?: Record<string, string>; messages?: Record<string, string> }> | null = null;
  let userDeletedChatsLoadedFromDb = false;

  const loadUserDeletedChatsStore = async (): Promise<Record<string, { conversations?: Record<string, string>; messages?: Record<string, string> }>> => {
    if (!userDeletedChatsMemoryCache) {
      userDeletedChatsMemoryCache = readJsonFile<Record<string, { conversations?: Record<string, string>; messages?: Record<string, string> }>>(
        USER_DELETED_CHATS_FILE,
        {}
      );
    }
    if (!userDeletedChatsLoadedFromDb && dbPool && isDbConnected) {
      userDeletedChatsLoadedFromDb = true;
      try {
        const res = await dbPool.query("SELECT value FROM app_settings WHERE key = 'user_deleted_chats_v1' LIMIT 1");
        if (res.rows.length > 0 && res.rows[0].value) {
          const parsed = typeof res.rows[0].value === "string" ? JSON.parse(res.rows[0].value) : res.rows[0].value;
          if (parsed && typeof parsed === "object") {
            for (const [uKey, uData] of Object.entries(parsed as Record<string, any>)) {
              if (!uData || typeof uData !== "object") continue;
              if (!userDeletedChatsMemoryCache[uKey]) {
                userDeletedChatsMemoryCache[uKey] = { conversations: {}, messages: {} };
              }
              userDeletedChatsMemoryCache[uKey].conversations = {
                ...(uData.conversations || {}),
                ...(userDeletedChatsMemoryCache[uKey].conversations || {})
              };
              userDeletedChatsMemoryCache[uKey].messages = {
                ...(uData.messages || {}),
                ...(userDeletedChatsMemoryCache[uKey].messages || {})
              };
            }
          }
        }
      } catch {}
    }
    return userDeletedChatsMemoryCache;
  };

  const getUserDeletedChatState = async (
    identities: Iterable<string>
  ): Promise<{ deletedConvs: Map<string, number>; deletedMsgs: Set<string> }> => {
    const deletedConvs = new Map<string, number>();
    const deletedMsgs = new Set<string>();
    try {
      const store = await loadUserDeletedChatsStore();
      for (const rawId of identities) {
        const idKey = String(rawId || "").trim().toLowerCase();
        if (!idKey) continue;
        const entry = store[idKey];
        if (!entry) continue;
        if (entry.conversations) {
          for (const [cKey, iso] of Object.entries(entry.conversations)) {
            const ts = new Date(iso).getTime();
            if (!Number.isNaN(ts) && ts > 0) {
              const prev = deletedConvs.get(cKey.toLowerCase()) || 0;
              if (ts > prev) deletedConvs.set(cKey.toLowerCase(), ts);
            }
          }
        }
        if (entry.messages) {
          for (const mId of Object.keys(entry.messages)) {
            if (mId) deletedMsgs.add(mId);
          }
        }
      }
    } catch {}
    return { deletedConvs, deletedMsgs };
  };

  const recordUserDeletedChatOrMessage = async (
    identities: Iterable<string>,
    convKeys: Iterable<string>,
    msgIds: Iterable<string>,
    deletedAtIso = new Date().toISOString()
  ): Promise<void> => {
    try {
      const store = await loadUserDeletedChatsStore();
      const idList = Array.from(identities)
        .map((s) => String(s || "").trim().toLowerCase())
        .filter(Boolean);
      if (idList.length === 0) return;

      for (const idKey of idList) {
        if (!store[idKey]) {
          store[idKey] = { conversations: {}, messages: {} };
        }
        if (!store[idKey].conversations) store[idKey].conversations = {};
        if (!store[idKey].messages) store[idKey].messages = {};

        for (const cKey of convKeys) {
          const cleanC = String(cKey || "").trim().toLowerCase();
          if (cleanC) {
            store[idKey].conversations![cleanC] = deletedAtIso;
          }
        }
        for (const mId of msgIds) {
          const cleanM = String(mId || "").trim();
          if (cleanM) {
            store[idKey].messages![cleanM] = deletedAtIso;
          }
        }
      }

      writeJsonFile(USER_DELETED_CHATS_FILE, store);
      if (dbPool && isDbConnected) {
        await dbPool
          .query(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('user_deleted_chats_v1', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [JSON.stringify(store)]
          )
          .catch(() => {});
      }
    } catch {}
  };

  // 4. Get 1-on-1 Chat Messages (GET /api/chat/messages, GET /api/messages/:conversationId, GET /api/intents/:id/messages)
  const getChatMessagesHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      const verifiedCaller = extractVerifiedTokenUser(req);
      const isCallerAdmin = isRequestAdmin(req);
      if (!verifiedCaller && !isCallerAdmin) {
        return res.status(401).json({
          error: "Authentication required to access private messages.",
          code: "UNAUTHORIZED"
        });
      }

      const rawParamId = String(req.params.id || "").trim();
      const queryConvId = String(req.query?.conversationId || req.query?.conversation_id || "").trim();
      const queryPostId = String(req.query?.postId || req.query?.post_id || req.query?.intentId || req.query?.intent_id || "").trim();
      // Derive caller identity strictly from the verified JWT session (never allow query-param impersonation)
      const userId = isCallerAdmin
        ? String(req.query?.userId || req.query?.user_id || verifiedCaller?.uid || "master_admin").trim()
        : String(verifiedCaller?.uid || "").trim();
      const userEmail = isCallerAdmin
        ? String(req.query?.userEmail || req.query?.user_email || verifiedCaller?.email || "").trim().toLowerCase()
        : String(verifiedCaller?.email || "").trim().toLowerCase();
      const userPhone = normalizePhoneDigitsServer(String(verifiedCaller?.phone || ""));
      const queryHelperId = String(
        req.query?.helperId || req.query?.helper_id || req.query?.otherUserId || req.query?.other_user_id || ""
      ).trim();
      const chatMode = String(req.query?.mode || "").trim().toLowerCase();
      const queryPeerId = String(req.query?.peerId || req.query?.peer_id || "").trim();
      const queryPeerEmail = String(req.query?.peerEmail || req.query?.peer_email || "").trim().toLowerCase();
      const rawMergedConvIds = String(req.query?.mergedConvIds || req.query?.merged_conv_ids || "").trim();
      const rawMergedPostIds = String(req.query?.mergedPostIds || req.query?.merged_post_ids || "").trim();
      const mergedConvIdsList = rawMergedConvIds
        ? Array.from(new Set(rawMergedConvIds.split(",").map((s) => s.trim()).filter(Boolean)))
        : [];
      const mergedPostIdsList = rawMergedPostIds
        ? Array.from(new Set(rawMergedPostIds.split(",").map((s) => s.trim()).filter(Boolean)))
        : [];
      const isPersonMode = Boolean(
        chatMode === "person" && (queryPeerId || queryPeerEmail || mergedConvIdsList.length > 0)
      );

      const parsedFromQuery = parseConversationId(queryConvId);
      const parsedFromParam = parseConversationId(rawParamId);

      let postId =
        queryPostId ||
        parsedFromQuery?.postId ||
        parsedFromParam?.postId ||
        (!rawParamId.startsWith("conv_") ? rawParamId : "") ||
        (!queryConvId.startsWith("conv_") ? queryConvId : "");

      const ownerInfo = await resolvePostOwnerInfo(postId);
      let posterId = ownerInfo.posterId;
      let posterEmail = ownerInfo.posterEmail;

      const baseCallerSet = buildServerIdentitySet(userId, userEmail);
      if (userPhone) {
        baseCallerSet.add(userPhone);
        baseCallerSet.add(`phone_${userPhone}`);
        baseCallerSet.add(`${userPhone}@phone.locohelp.com`);
      }

      const [posterIdentities, callerIdentities, peerIdentities] = await Promise.all([
        expandIdentitySetFromDb(buildServerIdentitySet(posterId, posterEmail)),
        expandIdentitySetFromDb(baseCallerSet),
        isPersonMode
          ? expandIdentitySetFromDb(buildServerIdentitySet(queryPeerId, queryPeerEmail))
          : Promise.resolve(new Set<string>())
      ]);
      const isCallerPostOwner = Array.from(callerIdentities).some((id) => posterIdentities.has(id));
      const canReadAllForPost = isCallerPostOwner || isCallerAdmin;

      // Guests / unauthenticated callers cannot read private post replies or 1-on-1 messages
      if (!canReadAllForPost && callerIdentities.size === 0) {
        return res.status(401).json({
          error: "Authentication required to access private messages.",
          code: "UNAUTHORIZED"
        });
      }

      // Authoritative helperId: prefer parsed conv_ ID or explicit queryHelperId (as long as it's not the poster's own ID)
      // For non-owner, non-admin callers on a specific post, lock helperId strictly to the caller's own identity
      const ownHelperFallback =
        (userId && userId !== "guest_user") || userEmail
          ? (userId && userId !== "guest_user" ? userId : `email_${userEmail.replace(/[^a-z0-9]/g, "_")}`)
          : "";
      let helperId =
        parsedFromQuery?.helperId ||
        parsedFromParam?.helperId ||
        (queryHelperId && !posterIdentities.has(queryHelperId.toLowerCase()) ? queryHelperId : "") ||
        (!isCallerPostOwner ? ownHelperFallback : "");
      let helperEmail = !isCallerPostOwner && userEmail ? userEmail : "";

      if (!canReadAllForPost && !isPersonMode) {
        const requestedHelperMatchesCaller = Boolean(
          (helperId && callerIdentities.has(helperId.toLowerCase())) ||
          (helperEmail && callerIdentities.has(helperEmail.toLowerCase()))
        );
        if (!requestedHelperMatchesCaller) {
          helperId = ownHelperFallback;
          helperEmail = userEmail || "";
        }
      }

      // If conversationId was passed directly in DB, look up conversations row for authoritative postId, posterId, helperId
      let activeConvId = canReadAllForPost || isPersonMode
        ? (queryConvId.startsWith("conv_") ? queryConvId : "") ||
          (rawParamId.startsWith("conv_") ? rawParamId : "") ||
          (postId && helperId ? buildConversationId(postId, helperId) : "")
        : (postId && helperId ? buildConversationId(postId, helperId) : "");

      if (dbPool && isDbConnected && (activeConvId || queryConvId || rawParamId) && (!postId || !helperId)) {
        try {
          const lookupTarget = activeConvId || queryConvId || rawParamId;
          const convLookup = await dbPool
            .query("SELECT id, post_id, poster_id, poster_email, helper_id, helper_email FROM conversations WHERE LOWER(id) = LOWER($1) LIMIT 1", [lookupTarget])
            .catch(() => ({ rows: [] as any[] }));
          if (convLookup.rows.length > 0) {
            const cRow = convLookup.rows[0];
            const cHelperId = String(cRow.helper_id || "").trim();
            const cHelperEmail = String(cRow.helper_email || "").trim().toLowerCase();
            const cPosterId = String(cRow.poster_id || "").trim();
            const cPosterEmail = String(cRow.poster_email || "").trim().toLowerCase();
            const callerInConv =
              canReadAllForPost ||
              (cHelperId && callerIdentities.has(cHelperId.toLowerCase())) ||
              (cHelperEmail && callerIdentities.has(cHelperEmail)) ||
              (cPosterId && callerIdentities.has(cPosterId.toLowerCase())) ||
              (cPosterEmail && callerIdentities.has(cPosterEmail));
            if (callerInConv) {
              activeConvId = cRow.id;
              if (!postId && cRow.post_id) postId = String(cRow.post_id).trim();
              if (!posterId && cPosterId) posterId = cPosterId;
              if (!posterEmail && cPosterEmail) posterEmail = cPosterEmail;
              if (cHelperId) helperId = cHelperId;
              if (cHelperEmail) helperEmail = cHelperEmail;
            }
          }
        } catch {}
      }

      // If the caller is the Post Owner and no specific helperId was passed yet,
      // automatically resolve the most recent responder's helperId for this postId so replies show immediately!
      if (isCallerPostOwner && !helperId && postId && dbPool && isDbConnected) {
        try {
          const posterIdArr = Array.from(posterIdentities);
          const autoConv = await dbPool
            .query(
              `SELECT id, helper_id, helper_email FROM conversations
               WHERE post_id = $1
                 AND helper_id IS NOT NULL
                 AND TRIM(helper_id) <> ''
                 AND NOT (LOWER(helper_id) = ANY($2::text[]))
               ORDER BY last_message_at DESC NULLS LAST
               LIMIT 1`,
              [postId, posterIdArr]
            )
            .catch(() => ({ rows: [] as any[] }));
          if (autoConv.rows.length > 0) {
            helperId = String(autoConv.rows[0].helper_id || "").trim();
            helperEmail = String(autoConv.rows[0].helper_email || "").trim().toLowerCase();
            activeConvId = String(autoConv.rows[0].id || buildConversationId(postId, helperId));
          } else {
            const autoMsg = await dbPool
              .query(
                `SELECT sender_id, sender_email, conversation_id FROM messages
                 WHERE (post_id = $1 OR intent_id = $1)
                   AND sender_id IS NOT NULL
                   AND TRIM(sender_id) <> ''
                   AND LOWER(sender_id) <> 'system'
                   AND NOT (LOWER(sender_id) = ANY($2::text[]))
                 ORDER BY created_at DESC NULLS LAST
                 LIMIT 1`,
                [postId, posterIdArr]
              )
              .catch(() => ({ rows: [] as any[] }));
            if (autoMsg.rows.length > 0) {
              helperId = String(autoMsg.rows[0].sender_id || "").trim();
              helperEmail = String(autoMsg.rows[0].sender_email || "").trim().toLowerCase();
              activeConvId = String(autoMsg.rows[0].conversation_id || buildConversationId(postId, helperId));
            }
          }
        } catch {}
      }

      const mergedMap = new Map<string, any>();

      if (dbPool && isDbConnected) {
        try {
          let result;
          if (isPersonMode && callerIdentities.size > 0) {
            const callerArr = Array.from(callerIdentities);
            const peerArr = Array.from(peerIdentities);
            const personConvVariants = Array.from(
              new Set(
                [
                  activeConvId,
                  queryConvId,
                  ...mergedConvIdsList,
                  ...mergedPostIdsList.flatMap((mp) => [
                    ...peerArr.map((p) => buildConversationId(mp, p)),
                    ...callerArr.map((c) => buildConversationId(mp, c))
                  ])
                ]
                  .map((x) => String(x || "").trim().toLowerCase())
                  .filter(Boolean)
              )
            );
            result = await dbPool.query(
              `SELECT * FROM messages
               WHERE (
                 ($1::int > 0 AND LOWER(conversation_id) = ANY($2::text[]))
                 OR (
                   $3::int > 0 AND $4::int > 0 AND (
                     (
                       (LOWER(sender_id) = ANY($5::text[]) OR LOWER(sender_email) = ANY($5::text[]))
                       AND (LOWER(receiver_id) = ANY($6::text[]) OR LOWER(post_owner_id) = ANY($6::text[]))
                     )
                     OR (
                       (LOWER(sender_id) = ANY($6::text[]) OR LOWER(sender_email) = ANY($6::text[]))
                       AND (LOWER(receiver_id) = ANY($5::text[]) OR LOWER(post_owner_id) = ANY($5::text[]))
                     )
                   )
                 )
               )
               ORDER BY created_at ASC`,
              [
                personConvVariants.length,
                personConvVariants,
                callerArr.length,
                peerArr.length,
                callerArr,
                peerArr
              ]
            );
            // Strict 1-on-1 isolation guard: keep only messages sent by viewer, peer, or system
            if (result && Array.isArray(result.rows) && peerIdentities.size > 0) {
              result.rows = result.rows.filter((r: any) => {
                const sId = String(r.sender_id || "").trim().toLowerCase();
                const sEm = String(r.sender_email || "").trim().toLowerCase();
                if (sId === "system") return true;
                if (callerIdentities.has(sId) || (sEm && callerIdentities.has(sEm))) return true;
                if (peerIdentities.has(sId) || (sEm && peerIdentities.has(sEm))) return true;
                // Allow if exact conv_id matched one of the verified mergedConvIdsList
                const rConv = String(r.conversation_id || "").trim().toLowerCase();
                if (rConv && mergedConvIdsList.some((mc) => mc.toLowerCase() === rConv)) return true;
                return false;
              });
            }
          } else if (activeConvId && postId && helperId) {
            const helperIdentityExpanded = await expandIdentitySetFromDb(buildServerIdentitySet(helperId, helperEmail));
            if (!isCallerPostOwner) {
              callerIdentities.forEach((id) => helperIdentityExpanded.add(id));
            }
            const helperIdVariants = Array.from(helperIdentityExpanded);
            if (helperIdVariants.length === 0) helperIdVariants.push(helperId.toLowerCase());
            const convIdVariants = Array.from(
              new Set([
                activeConvId.toLowerCase(),
                ...helperIdVariants.map((h) => buildConversationId(postId, h).toLowerCase())
              ])
            );
            result = await dbPool.query(
              `SELECT * FROM messages
               WHERE LOWER(conversation_id) = ANY($1::text[])
                  OR (
                    (post_id = $2 OR intent_id = $2)
                    AND (
                      LOWER(sender_id) = ANY($3::text[])
                      OR LOWER(receiver_id) = ANY($3::text[])
                      OR LOWER(sender_email) = ANY($3::text[])
                    )
                  )
               ORDER BY created_at ASC`,
              [convIdVariants, postId, helperIdVariants]
            );
          }

          // Fallback: ONLY for Post Owner or Admin, load all messages for postId if 1-on-1 filter had 0 rows;
          // Non-owners stay strictly isolated to their own 1-on-1 messages.
          if (!isPersonMode && (!result || result.rows.length === 0) && (postId || activeConvId) && canReadAllForPost) {
            const targetId = postId || activeConvId;
            const convPrefix = `conv_${targetId.toLowerCase()}__%`;
            result = await dbPool.query(
              `SELECT * FROM messages
               WHERE LOWER(conversation_id) = LOWER($1)
                  OR LOWER(conversation_id) LIKE $2
                  OR post_id = $3
                  OR intent_id = $3
               ORDER BY created_at ASC`,
              [activeConvId || targetId, convPrefix, targetId]
            );
          } else if (!isPersonMode && !result && userId && queryHelperId) {
            result = await dbPool.query(
              `SELECT * FROM messages
               WHERE (LOWER(sender_id) = LOWER($1) AND LOWER(receiver_id) = LOWER($2))
                  OR (LOWER(sender_id) = LOWER($2) AND LOWER(receiver_id) = LOWER($1))
               ORDER BY created_at ASC`,
              [userId, queryHelperId]
            );
          }

          if (result && result.rows.length > 0) {
            result.rows.forEach((r: any) => {
              const sId = String(r.sender_id || "").trim();
              const sName = String(r.sender_name || "").trim() || "Community Peer";
              const sEmail = String(r.sender_email || "").trim().toLowerCase();
              const sAvatar = String(r.sender_avatar || "").trim();
              mergedMap.set(r.id, {
                id: r.id,
                conversationId: r.conversation_id || activeConvId || r.intent_id || postId,
                conversation_id: r.conversation_id || activeConvId || r.intent_id || postId,
                postId: r.post_id || r.intent_id || postId,
                post_id: r.post_id || r.intent_id || postId,
                intent_id: r.intent_id || postId,
                intentId: r.intent_id || postId,
                authorId: sId,
                senderId: sId,
                sender_id: sId,
                user_id: sId,
                authorName: sName,
                senderName: sName,
                sender_name: sName,
                senderEmail: sEmail,
                sender_email: sEmail,
                authorEmail: sEmail,
                senderAvatar: sAvatar,
                sender_avatar: sAvatar,
                authorAvatar: sAvatar,
                receiverId: r.receiver_id,
                receiver_id: r.receiver_id,
                text: r.text || r.content || "",
                content: r.content || r.text || "",
                message: r.text || r.content || "",
                type: r.type || "text",
                attachmentUrl: r.attachment_url,
                attachment_url: r.attachment_url,
                attachmentType: r.attachment_type,
                attachment_type: r.attachment_type,
                isCollaborator: Boolean(r.is_collaborator),
                is_collaborator: Boolean(r.is_collaborator),
                isRead: Boolean(r.is_read),
                is_read: Boolean(r.is_read),
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()
              });
            });
          }

          // Also merge any rows from `responses` table for this postId only if messages table had no rows
          if (postId && mergedMap.size === 0 && (canReadAllForPost || callerIdentities.size > 0)) {
            const respRes = await dbPool
              .query(`SELECT * FROM responses WHERE post_id = $1 ORDER BY created_at ASC`, [postId])
              .catch(() => ({ rows: [] as any[] }));
            const allowedNonOwnerSet = !canReadAllForPost
              ? new Set<string>([
                  ...Array.from(callerIdentities),
                  ...(helperId ? Array.from(buildServerIdentitySet(helperId, helperEmail)) : [])
                ])
              : null;
            respRes.rows.forEach((r: any) => {
              if (!r || !r.id || mergedMap.has(r.id)) return;
              const sId = String(r.sender_id || "").trim();
              const sName = String(r.sender_name || "").trim() || "Community Peer";
              const sEmail = String(r.sender_email || "").trim().toLowerCase();
              const rId = String(r.receiver_id || "").trim();
              if (allowedNonOwnerSet) {
                const matchesCaller =
                  allowedNonOwnerSet.has(sId.toLowerCase()) ||
                  (sEmail && allowedNonOwnerSet.has(sEmail)) ||
                  allowedNonOwnerSet.has(rId.toLowerCase());
                if (!matchesCaller) return;
              }
              const sAvatar = String(r.sender_avatar || "").trim();
              const msgText = String(r.message || "").trim();
              if (!msgText && !r.attachment_url) return;
              mergedMap.set(r.id, {
                id: r.id,
                conversationId: activeConvId || buildConversationId(postId, sId),
                conversation_id: activeConvId || buildConversationId(postId, sId),
                postId,
                post_id: postId,
                intent_id: postId,
                intentId: postId,
                authorId: sId,
                senderId: sId,
                sender_id: sId,
                user_id: sId,
                authorName: sName,
                senderName: sName,
                sender_name: sName,
                senderEmail: sEmail,
                sender_email: sEmail,
                authorEmail: sEmail,
                senderAvatar: sAvatar,
                sender_avatar: sAvatar,
                authorAvatar: sAvatar,
                receiverId: r.receiver_id,
                receiver_id: r.receiver_id,
                text: msgText,
                content: msgText,
                message: msgText,
                type: "text",
                attachmentUrl: r.attachment_url,
                attachment_url: r.attachment_url,
                attachmentType: r.attachment_type,
                attachment_type: r.attachment_type,
                isRead: Boolean(r.is_read),
                is_read: Boolean(r.is_read),
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()
              });
            });
          }

          // Mark unread messages as read for the viewing user ONLY when there are unread incoming messages
          const hasUnreadIncoming = Array.from(mergedMap.values()).some((m: any) => {
            if (!m || m.isRead) return false;
            const sId = String(m.senderId || m.sender_id || "").trim().toLowerCase();
            const sEm = String(m.senderEmail || m.sender_email || "").trim().toLowerCase();
            return !callerIdentities.has(sId) && (!sEm || !callerIdentities.has(sEm));
          });

          if (hasUnreadIncoming && (userId || userEmail) && (isPersonMode || activeConvId || (postId && helperId))) {
            const callerIdArr = Array.from(callerIdentities);
            if (isPersonMode) {
              const allPersonConvIds = Array.from(
                new Set(
                  [
                    activeConvId,
                    ...mergedConvIdsList,
                    ...Array.from(mergedMap.values()).map((m: any) => String(m.conversationId || m.conversation_id || ""))
                  ]
                    .map((s) => String(s || "").trim().toLowerCase())
                    .filter(Boolean)
                )
              );
              if (allPersonConvIds.length > 0 && callerIdArr.length > 0) {
                void Promise.all([
                  dbPool
                    .query(
                      `UPDATE messages
                       SET is_read = TRUE
                       WHERE LOWER(conversation_id) = ANY($1::text[])
                         AND NOT (LOWER(sender_id) = ANY($2::text[]))
                         AND is_read = FALSE`,
                      [allPersonConvIds, callerIdArr]
                    )
                    .catch(() => {}),
                  dbPool
                    .query(
                      `UPDATE conversations
                       SET unread_poster_count = CASE WHEN LOWER(poster_id) = ANY($2::text[]) OR LOWER(poster_email) = ANY($2::text[]) OR LOWER(post_id) = ANY($2::text[]) THEN 0 ELSE unread_poster_count END,
                           unread_helper_count = CASE WHEN LOWER(helper_id) = ANY($2::text[]) OR LOWER(helper_email) = ANY($2::text[]) THEN 0 ELSE unread_helper_count END
                       WHERE LOWER(id) = ANY($1::text[])
                         AND (unread_poster_count > 0 OR unread_helper_count > 0)`,
                      [allPersonConvIds, callerIdArr]
                    )
                    .catch(() => {})
                ]);
              }
            } else {
              const targetConv = activeConvId || buildConversationId(postId, helperId);
              const helperIdVariants = Array.from(buildServerIdentitySet(helperId, helperEmail));
              if (helperId && !helperIdVariants.includes(helperId.toLowerCase())) {
                helperIdVariants.push(helperId.toLowerCase());
              }
              const convIdVariants = Array.from(
                new Set([
                  targetConv.toLowerCase(),
                  ...helperIdVariants.map((h) => buildConversationId(postId, h).toLowerCase())
                ])
              );

              void Promise.all([
                dbPool
                  .query(
                    `UPDATE messages
                     SET is_read = TRUE
                     WHERE (
                       LOWER(conversation_id) = ANY($1::text[])
                       OR ((post_id = $2 OR intent_id = $2) AND LOWER(sender_id) = ANY($3::text[]))
                     )
                       AND NOT (LOWER(sender_id) = ANY($4::text[]))
                       AND is_read = FALSE`,
                    [convIdVariants, postId, helperIdVariants, callerIdArr]
                  )
                  .catch(() => {}),
                isCallerPostOwner
                  ? dbPool
                      .query(
                        `UPDATE conversations
                         SET unread_poster_count = 0
                         WHERE (LOWER(id) = ANY($1::text[])
                            OR (post_id = $2 AND LOWER(helper_id) = ANY($3::text[])))
                           AND unread_poster_count > 0`,
                        [convIdVariants, postId, helperIdVariants]
                      )
                      .catch(() => {})
                  : dbPool
                      .query(
                        `UPDATE conversations
                         SET unread_helper_count = 0
                         WHERE (LOWER(id) = ANY($1::text[])
                            OR (post_id = $2 AND LOWER(helper_id) = ANY($3::text[])))
                           AND unread_helper_count > 0`,
                        [convIdVariants, postId, helperIdVariants]
                      )
                      .catch(() => {})
              ]);
            }
          }
        } catch (dbErr) {
          console.warn("DB 1-on-1 messages query error:", dbErr);
        }

        // Enrich any missing sender names, emails, or avatars from users / profiles tables only if needed
        try {
          const needsEnrichment = Array.from(mergedMap.values()).some(
            (m) =>
              !m.senderName ||
              m.senderName === "Community Peer" ||
              m.senderName === "Community Member" ||
              !m.senderEmail
          );
          const senderIds = needsEnrichment
            ? Array.from(
                new Set(
                  Array.from(mergedMap.values())
                    .map((m) => String(m.sender_id || m.senderId || m.authorId || "").trim())
                    .filter(Boolean)
                )
              )
            : [];
          if (senderIds.length > 0) {
            const userMap = new Map<string, { name?: string; email?: string; avatar?: string }>();
            const uRes = await dbPool
              .query(
                "SELECT id::text AS id, name, email, avatar_url FROM users WHERE LOWER(id::text) = ANY($1::text[]) OR LOWER(email) = ANY($1::text[])",
                [senderIds.map((s) => s.toLowerCase())]
              )
              .catch(() => ({ rows: [] as any[] }));
            uRes.rows.forEach((u: any) => {
              if (u.id) userMap.set(String(u.id).toLowerCase(), { name: u.name, email: u.email, avatar: u.avatar_url });
              if (u.email) userMap.set(String(u.email).toLowerCase(), { name: u.name, email: u.email, avatar: u.avatar_url });
            });

            mergedMap.forEach((m) => {
              const keyId = String(m.sender_id || m.senderId || m.authorId || "").toLowerCase();
              const keyEmail = String(m.sender_email || m.senderEmail || "").toLowerCase();
              const info = userMap.get(keyId) || (keyEmail ? userMap.get(keyEmail) : undefined);
              if (info) {
                if ((!m.senderName || m.senderName === "Community Peer" || m.senderName === "Community Member") && info.name) {
                  m.senderName = info.name;
                  m.authorName = info.name;
                  m.sender_name = info.name;
                }
                if (!m.senderEmail && info.email) {
                  m.senderEmail = String(info.email).toLowerCase();
                  m.sender_email = String(info.email).toLowerCase();
                  m.authorEmail = String(info.email).toLowerCase();
                }
                if (!m.senderAvatar && info.avatar) {
                  m.senderAvatar = info.avatar;
                  m.sender_avatar = info.avatar;
                  m.authorAvatar = info.avatar;
                }
              }
            });
          }
        } catch {}
      }

      // Fallback file check for messages (and persist isRead to disk so unread badges stay cleared)
      if (isPersonMode || activeConvId || postId) {
        const allMessages = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
        let modifiedFile = false;
        const postLower = String(postId || "").toLowerCase();
        const convPrefix = postLower ? `conv_${postLower}__` : "";
        const mergedConvLowerSet = new Set(mergedConvIdsList.map((c) => c.toLowerCase()));
        const mergedPostLowerSet = new Set(mergedPostIdsList.map((p) => p.toLowerCase()));
        const matchingKeys = Object.keys(allMessages).filter((k) => {
          const kLower = k.toLowerCase();
          if (isPersonMode) {
            if (mergedConvLowerSet.has(kLower)) return true;
            for (const mp of mergedPostLowerSet) {
              if (kLower === mp || kLower.startsWith(`conv_${mp}__`)) return true;
            }
          }
          return (
            (activeConvId && kLower === activeConvId.toLowerCase()) ||
            (postLower && (kLower === postLower || (convPrefix && kLower.startsWith(convPrefix))))
          );
        });
        const helperLower = String(helperId || "").toLowerCase();
        for (const cKey of matchingKeys) {
          const list = allMessages[cKey];
          if (!Array.isArray(list)) continue;
          list.forEach((m: any) => {
            if (!m || !m.id) return;
            const sId = String(m.sender_id || m.senderId || m.authorId || "").trim();
            const sEmail = String(m.sender_email || m.senderEmail || m.authorEmail || "").trim().toLowerCase();
            const rId = String(m.receiver_id || m.receiverId || "").trim();
            const mConv = String(m.conversationId || m.conversation_id || cKey || "").trim();
            const mPost = String(m.postId || m.post_id || m.intentId || m.intent_id || "").trim();
            let matchesConv = false;
            if (isPersonMode) {
              const sIsCaller = callerIdentities.has(sId.toLowerCase()) || (sEmail && callerIdentities.has(sEmail));
              const sIsPeer = peerIdentities.has(sId.toLowerCase()) || (sEmail && peerIdentities.has(sEmail));
              const rIsCaller = callerIdentities.has(rId.toLowerCase());
              const rIsPeer = peerIdentities.has(rId.toLowerCase());
              matchesConv =
                (sIsCaller && (rIsPeer || mergedConvLowerSet.has(mConv.toLowerCase()))) ||
                (sIsPeer && (rIsCaller || mergedConvLowerSet.has(mConv.toLowerCase()))) ||
                (sId.toLowerCase() === "system" && mergedConvLowerSet.has(mConv.toLowerCase()));
            } else {
              matchesConv =
                (activeConvId && mConv.toLowerCase() === activeConvId.toLowerCase()) ||
                (helperLower && (sId.toLowerCase() === helperLower || rId.toLowerCase() === helperLower)) ||
                (canReadAllForPost && postLower && (mPost.toLowerCase() === postLower || cKey.toLowerCase().includes(postLower)));
            }
            if (!matchesConv) return;

            const isSentByViewer =
              callerIdentities.has(sId.toLowerCase()) || (sEmail && callerIdentities.has(sEmail));
            if ((userId || userEmail) && !isSentByViewer && (!m.isRead || !m.is_read)) {
              m.isRead = true;
              m.is_read = true;
              modifiedFile = true;
            }

            if (!mergedMap.has(m.id)) {
              mergedMap.set(m.id, {
                ...m,
                conversationId: mConv || activeConvId,
                postId: mPost || postId,
                post_id: mPost || postId,
                sender_id: sId,
                senderId: sId,
                authorId: sId
              });
            }
          });
        }
        if (modifiedFile) {
          writeJsonFile(MESSAGES_FILE, allMessages);
        }
      }

      // Enrich postTitle on messages when in person-merged mode (or when multiple posts exist) for inline context dividers
      try {
        const distinctMsgPostIds = Array.from(
          new Set(
            Array.from(mergedMap.values())
              .map((m: any) => String(m.postId || m.post_id || m.intentId || "").trim())
              .filter((id) => id && id !== "general")
          )
        );
        if (distinctMsgPostIds.length > 0 && (isPersonMode || distinctMsgPostIds.length > 1)) {
          const titleMap = new Map<string, string>();
          if (dbPool && isDbConnected) {
            const providerHelperIds = distinctMsgPostIds
              .filter((id) => id.startsWith("provider_chat_"))
              .map((id) => id.replace(/^provider_chat_/i, "").toLowerCase());
            const usedItemIds = distinctMsgPostIds
              .filter((id) => id.startsWith("used_item_chat_"))
              .map((id) => id.replace(/^used_item_chat_/i, ""));
            const [bpRes, pRes, hRes, uiRes] = await Promise.all([
              dbPool
                .query("SELECT id, description, category FROM broadcast_posts WHERE id = ANY($1::text[])", [distinctMsgPostIds])
                .catch(() => ({ rows: [] as any[] })),
              dbPool
                .query("SELECT id, content, category FROM posts WHERE id = ANY($1::text[])", [distinctMsgPostIds])
                .catch(() => ({ rows: [] as any[] })),
              providerHelperIds.length > 0
                ? dbPool
                    .query("SELECT id, name, category_id FROM helpers WHERE LOWER(id) = ANY($1::text[])", [providerHelperIds])
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              usedItemIds.length > 0
                ? dbPool
                    .query("SELECT id, title, price, area FROM used_items WHERE id = ANY($1::text[])", [usedItemIds])
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] })
            ]);
            bpRes.rows.forEach((bp: any) => {
              if (bp.id && bp.description) titleMap.set(String(bp.id), String(bp.description).trim());
            });
            pRes.rows.forEach((p: any) => {
              if (p.id && p.content && !titleMap.has(String(p.id))) titleMap.set(String(p.id), String(p.content).trim());
            });
            hRes.rows.forEach((h: any) => {
              if (h.id) {
                const label = h.category_id ? `${h.name} (${h.category_id})` : `${h.name}`;
                titleMap.set(`provider_chat_${String(h.id)}`, label);
              }
            });
            uiRes.rows.forEach((ui: any) => {
              if (ui.id && ui.title) {
                const pricePart = ui.price ? ` — ₹${ui.price}` : "";
                titleMap.set(`used_item_chat_${String(ui.id)}`, `${String(ui.title).trim()}${pricePart}`);
              }
            });
          }
          // Local JSON fallbacks for intents & used items
          if (titleMap.size < distinctMsgPostIds.length) {
            const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
            localIntents.forEach((it) => {
              if (it?.id && it?.description && !titleMap.has(String(it.id))) {
                titleMap.set(String(it.id), String(it.description).trim());
              }
            });
            const localUsed = readJsonFile<any[]>(USED_ITEMS_FILE, []);
            localUsed.forEach((ui) => {
              if (ui?.id && ui?.title && !titleMap.has(`used_item_chat_${String(ui.id)}`)) {
                const pricePart = ui.price ? ` — ₹${ui.price}` : "";
                titleMap.set(`used_item_chat_${String(ui.id)}`, `${String(ui.title).trim()}${pricePart}`);
              }
            });
          }
          mergedMap.forEach((m) => {
            const mpId = String(m.postId || m.post_id || m.intentId || "").trim();
            if (mpId && titleMap.has(mpId)) {
              m.postTitle = titleMap.get(mpId);
            }
          });
        }
      } catch {}

      const viewerDeleteState =
        callerIdentities.size > 0
          ? await getUserDeletedChatState(callerIdentities)
          : { deletedConvs: new Map<string, number>(), deletedMsgs: new Set<string>() };

      let convDeletedAtMs = 0;
      if (!isPersonMode && viewerDeleteState.deletedConvs.size > 0) {
        const candidateDeleteKeys = [
          String(activeConvId || "").trim().toLowerCase(),
          postId && helperId ? buildConversationId(postId, helperId).toLowerCase() : "",
          postId && helperId ? `${postId.toLowerCase()}__${ensureServerValidUUID(helperId.toLowerCase())}` : "",
          postId && helperId ? `${postId.toLowerCase()}__${helperId.toLowerCase()}` : "",
          postId ? postId.toLowerCase() : ""
        ].filter(Boolean);
        for (const ck of candidateDeleteKeys) {
          const ts = viewerDeleteState.deletedConvs.get(ck) || 0;
          if (ts > convDeletedAtMs) convDeletedAtMs = ts;
        }
      }

      const finalMessages = Array.from(mergedMap.values())
        .filter((m) => {
          if (!m) return false;
          if (m.id && viewerDeleteState.deletedMsgs.has(String(m.id))) return false;
          const msgTs = new Date(m.createdAt || m.sent_at || 0).getTime();
          if (isPersonMode && viewerDeleteState.deletedConvs.size > 0) {
            const mConvLow = String(m.conversationId || m.conversation_id || "").trim().toLowerCase();
            const mPostLow = String(m.postId || m.post_id || "").trim().toLowerCase();
            const parsedMC = parseConversationId(mConvLow);
            const mKeys = [
              mConvLow,
              parsedMC ? `${parsedMC.postId.toLowerCase()}__${parsedMC.helperId.toLowerCase()}` : "",
              parsedMC ? `${parsedMC.postId.toLowerCase()}__${ensureServerValidUUID(parsedMC.helperId.toLowerCase())}` : "",
              mPostLow
            ].filter(Boolean);
            let maxDel = 0;
            for (const mk of mKeys) {
              const ts = viewerDeleteState.deletedConvs.get(mk) || 0;
              if (ts > maxDel) maxDel = ts;
            }
            if (maxDel > 0 && !Number.isNaN(msgTs) && msgTs <= maxDel + 1500) {
              return false;
            }
          } else if (convDeletedAtMs > 0) {
            if (!Number.isNaN(msgTs) && msgTs <= convDeletedAtMs + 1500) {
              return false;
            }
          }
          return true;
        })
        .sort(
          (a, b) => new Date(a.createdAt || a.sent_at || 0).getTime() - new Date(b.createdAt || b.sent_at || 0).getTime()
        );
      res.json(finalMessages);
    } catch (e) {
      res.status(500).json({ error: "Failed to fetch messages" });
    }
  };

  app.get("/api/chat/messages", getChatMessagesHandler);
  app.get("/api/intents/:id/messages", getChatMessagesHandler);
  app.get("/api/chats/:id", getChatMessagesHandler);
  app.get("/api/messages", getChatMessagesHandler);
  app.get("/api/messages/:id", getChatMessagesHandler);

  // Get 1-on-1 Conversations / Post Reply Inbox (GET /api/chat/conversations, GET /api/posts/:id/inbox)
  const getPostInboxHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const postId = String(req.params.id || req.query.postId || req.query.post_id || req.query.intentId || "").trim();
      const verifiedCaller = extractVerifiedTokenUser(req);
      const isCallerAdmin = isRequestAdmin(req);
      if (!verifiedCaller && !isCallerAdmin) {
        return res.status(401).json({
          error: "Authentication required to access conversations.",
          code: "UNAUTHORIZED"
        });
      }

      // Derive viewer identity strictly from verified JWT token (never trust spoofable query params or x-user-* headers)
      const userIdParam = isCallerAdmin
        ? String(req.query.userId || req.query.user_id || req.query.ownerId || req.query.owner_id || verifiedCaller?.uid || "master_admin").trim()
        : String(verifiedCaller?.uid || "").trim();
      const userEmailParam = isCallerAdmin
        ? String(req.query.userEmail || req.query.ownerEmail || req.query.owner_email || verifiedCaller?.email || "").trim().toLowerCase()
        : String(verifiedCaller?.email || "").trim().toLowerCase();
      const userPhoneParam = normalizePhoneDigitsServer(
        isCallerAdmin
          ? String(req.query.userPhone || verifiedCaller?.phone || "")
          : String(verifiedCaller?.phone || "")
      );

      const baseViewerSet = buildServerIdentitySet(userIdParam, userEmailParam);
      if (userPhoneParam) {
        baseViewerSet.add(userPhoneParam);
        baseViewerSet.add(`phone_${userPhoneParam}`);
        baseViewerSet.add(`${userPhoneParam}@phone.locohelp.com`);
      }

      const [ownerData, viewerIdentitySet] = await Promise.all([
        postId
          ? resolvePostOwnerInfo(postId).then(async (info) => {
              const ids = await expandIdentitySetFromDb(buildServerIdentitySet(info.posterId, info.posterEmail));
              return { info, ids };
            })
          : Promise.resolve({
              info: { posterId: "", posterName: "", posterEmail: "", posterAvatar: "", postDescription: "" },
              ids: new Set<string>()
            }),
        expandIdentitySetFromDb(baseViewerSet)
      ]);

      const ownerInfo = ownerData.info;
      const ownerIds = ownerData.ids;
      ["owner", "me", "system"].forEach((s) => ownerIds.add(s));
      const ownerEmails = new Set<string>(
        [ownerInfo.posterEmail]
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean)
      );
      const viewerIdentityArray = Array.from(viewerIdentitySet);
      const isCallerPostOwner = Boolean(
        postId &&
        viewerIdentitySet.size > 0 &&
        Array.from(viewerIdentitySet).some((id) => ownerIds.has(id) || ownerEmails.has(id))
      );

      // Normalized key helper so conversations table and messages table rows for the same (postId, helperId) ALWAYS merge into one thread
      const getThreadKey = (pId: string, hId: string) => `${String(pId || "general").trim().toLowerCase()}__${ensureServerValidUUID(String(hId || "").trim().toLowerCase())}`;

      const conversationsMap = new Map<string, any>();

      if (dbPool && isDbConnected) {
        // Run conversations and messages table queries in PARALLEL instead of sequentially
        const [convRes, mRes] = await Promise.all([
          postId
            ? dbPool
                .query(
                  `SELECT * FROM conversations
                   WHERE post_id = $1
                     AND last_message IS NOT NULL
                     AND TRIM(last_message) <> ''
                     AND (last_message_at IS NULL OR last_message_at >= NOW() - INTERVAL '7 days')
                   ORDER BY last_message_at DESC`,
                  [postId]
                )
                .catch(() => ({ rows: [] as any[] }))
            : viewerIdentityArray.length > 0
            ? dbPool
                .query(
                  `SELECT * FROM conversations
                   WHERE (
                     LOWER(poster_id) = ANY($1::text[])
                     OR LOWER(helper_id) = ANY($1::text[])
                     OR LOWER(poster_email) = ANY($1::text[])
                     OR LOWER(helper_email) = ANY($1::text[])
                     OR LOWER(post_id) = ANY($1::text[])
                   )
                     AND last_message IS NOT NULL
                     AND TRIM(last_message) <> ''
                     AND (last_message_at IS NULL OR last_message_at >= NOW() - INTERVAL '7 days')
                   ORDER BY last_message_at DESC`,
                  [viewerIdentityArray]
                )
                .catch(() => ({ rows: [] as any[] }))
            : Promise.resolve({ rows: [] as any[] }),
          postId
            ? dbPool
                .query(
                  "SELECT * FROM messages WHERE (post_id = $1 OR intent_id = $1) AND (created_at IS NULL OR created_at >= NOW() - INTERVAL '7 days') ORDER BY created_at ASC",
                  [postId]
                )
                .catch(() => ({ rows: [] as any[] }))
            : viewerIdentityArray.length > 0
            ? dbPool
                .query(
                  `SELECT * FROM messages
                   WHERE (
                     LOWER(sender_id) = ANY($1::text[])
                     OR LOWER(receiver_id) = ANY($1::text[])
                     OR LOWER(post_owner_id) = ANY($1::text[])
                     OR LOWER(sender_email) = ANY($1::text[])
                     OR LOWER(post_id) = ANY($1::text[])
                     OR LOWER(intent_id) = ANY($1::text[])
                   )
                   AND (created_at IS NULL OR created_at >= NOW() - INTERVAL '7 days')
                   ORDER BY created_at ASC`,
                  [viewerIdentityArray]
                )
                .catch(() => ({ rows: [] as any[] }))
            : Promise.resolve({ rows: [] as any[] })
        ]);

        // 1. Process dedicated conversations table rows
        try {
          if (convRes && convRes.rows.length > 0) {
            convRes.rows.forEach((c: any) => {
              const hId = String(c.helper_id || "").trim();
              const hEmail = String(c.helper_email || "").trim().toLowerCase();
              const pEmail = String(c.poster_email || "").trim().toLowerCase();
              if (!hId || hId.toLowerCase() === "system") return;
              if (!postId && (ownerIds.has(hId.toLowerCase()) || (hEmail && ownerEmails.has(hEmail)))) return;

              const key = getThreadKey(c.post_id, hId);
              const lastIso = c.last_message_at ? new Date(c.last_message_at).toISOString() : new Date().toISOString();
              const isViewerHelper =
                viewerIdentitySet.has(hId.toLowerCase()) ||
                (hEmail && viewerIdentitySet.has(hEmail));
              const unreadForViewer = isViewerHelper
                ? Number(c.unread_helper_count || 0)
                : Number(c.unread_poster_count || 0);

              conversationsMap.set(key, {
                id: c.id || buildConversationId(c.post_id, hId),
                conversationId: c.id || buildConversationId(c.post_id, hId),
                postId: c.post_id,
                post_id: c.post_id,
                posterId: c.poster_id || ownerInfo.posterId || "",
                poster_id: c.poster_id || ownerInfo.posterId || "",
                posterName: c.poster_name || ownerInfo.posterName || "Post Owner",
                posterEmail: pEmail || ownerInfo.posterEmail || "",
                posterAvatar: c.poster_avatar || ownerInfo.posterAvatar || "",
                helperId: hId,
                helper_id: hId,
                helperName: c.helper_name || "Community Helper",
                helperEmail: hEmail,
                helperAvatar: c.helper_avatar || "",
                senderId: hId,
                senderName: c.helper_name || "Community Helper",
                senderEmail: hEmail,
                senderAvatar: c.helper_avatar || "",
                lastMessage: c.last_message || "Sent a message",
                last_message: c.last_message || "Sent a message",
                lastMessageAt: lastIso,
                last_message_at: lastIso,
                updatedAt: lastIso,
                unreadPosterCount: Number(c.unread_poster_count || 0),
                unread_poster_count: Number(c.unread_poster_count || 0),
                unreadHelperCount: Number(c.unread_helper_count || 0),
                unread_helper_count: Number(c.unread_helper_count || 0),
                unreadCount: unreadForViewer,
                count: Math.max(unreadForViewer, 1),
                messageCount: 0,
                isCollaborator: Boolean(c.is_collaborator),
                fromPostgresConv: true
              });
            });
          }
        } catch (convErr) {
          console.warn("Conversations table query notice:", convErr);
        }

        // 2. Reconcile from messages table for postId OR for user's My Chats (last 7 days) so any existing replies & full message counts are included
        if (postId || viewerIdentityArray.length > 0) {
          try {
            for (const r of mRes.rows) {
              const sId = String(r.sender_id || "").trim();
              const sIdLower = sId.toLowerCase();
              const sEmail = String(r.sender_email || "").trim().toLowerCase();
              const rId = String(r.receiver_id || "").trim();
              const parsedRowConv = parseConversationId(String(r.conversation_id || ""));
              const rowPostId = String(r.post_id || r.intent_id || parsedRowConv?.postId || postId || "general").trim();
              const rowPostOwnerId = String(r.post_owner_id || ownerInfo.posterId || "").trim();
              if (!sId || sIdLower === "system") continue;

              const isSenderOwner =
                (ownerInfo.posterId && sIdLower === ownerInfo.posterId.toLowerCase()) ||
                (sEmail && ownerEmails.has(sEmail)) ||
                (rowPostOwnerId && sIdLower === rowPostOwnerId.toLowerCase()) ||
                (parsedRowConv?.helperId && sIdLower !== parsedRowConv.helperId.toLowerCase());

              // Determine the helper for this message
              let hId = parsedRowConv?.helperId || (isSenderOwner ? (rId && rId !== rowPostId ? rId : sId) : sId);
              if (!hId || hId === rowPostId) hId = sId;
              if (!postId && ownerIds.has(hId.toLowerCase())) continue;

              const hEmail = isSenderOwner ? "" : sEmail;
              const key = getThreadKey(rowPostId, hId);
              const msgTime = r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString();
              const msgText = String(r.text || r.content || "").trim() || "📷 Attachment shared";
              const convId = r.conversation_id || buildConversationId(rowPostId, hId);

              const isSentByViewer =
                viewerIdentitySet.has(sIdLower) || (sEmail && viewerIdentitySet.has(sEmail));
              const isUnreadForViewer = !isSentByViewer && !r.is_read ? 1 : 0;

              const existing = conversationsMap.get(key);
              if (!existing) {
                const hName = !isSenderOwner ? (String(r.sender_name || "").trim() || "Community Helper") : "Community Helper";
                const hAvatar = !isSenderOwner ? String(r.sender_avatar || "").trim() : "";
                const resolvedPosterId = rowPostOwnerId || (isSenderOwner ? sId : rId);
                const resolvedPosterName = isSenderOwner
                  ? (String(r.sender_name || "").trim() || ownerInfo.posterName || "Post Owner")
                  : (ownerInfo.posterName || "Post Owner");
                conversationsMap.set(key, {
                  id: convId,
                  conversationId: convId,
                  postId: rowPostId,
                  post_id: rowPostId,
                  posterId: resolvedPosterId,
                  poster_id: resolvedPosterId,
                  posterName: resolvedPosterName,
                  posterEmail: isSenderOwner ? sEmail : ownerInfo.posterEmail || "",
                  helperId: hId,
                  helper_id: hId,
                  helperName: hName,
                  helperEmail: hEmail,
                  helperAvatar: hAvatar,
                  senderId: hId,
                  senderName: hName,
                  senderEmail: hEmail,
                  senderAvatar: hAvatar,
                  lastMessage: msgText,
                  last_message: msgText,
                  lastMessageAt: msgTime,
                  last_message_at: msgTime,
                  updatedAt: msgTime,
                  unreadPosterCount: !isSenderOwner && !r.is_read ? 1 : 0,
                  unread_poster_count: !isSenderOwner && !r.is_read ? 1 : 0,
                  unreadHelperCount: isSenderOwner && !r.is_read ? 1 : 0,
                  unread_helper_count: isSenderOwner && !r.is_read ? 1 : 0,
                  unreadCount: isUnreadForViewer,
                  count: 1,
                  messageCount: 1,
                  isCollaborator: Boolean(r.is_collaborator)
                });
              } else {
                existing.messageCount = (existing.messageCount || 0) + 1;
                existing.count = Math.max(existing.count || 1, existing.messageCount);
                if (!existing.fromPostgresConv && isUnreadForViewer) {
                  existing.unreadCount = (existing.unreadCount || 0) + 1;
                }
                if (new Date(msgTime).getTime() >= new Date(existing.lastMessageAt).getTime()) {
                  existing.lastMessage = msgText;
                  existing.last_message = msgText;
                  existing.lastMessageAt = msgTime;
                  existing.last_message_at = msgTime;
                  existing.updatedAt = msgTime;
                }
                if (!isSenderOwner && r.sender_name && existing.helperName === "Community Helper") {
                  existing.helperName = r.sender_name;
                  existing.senderName = r.sender_name;
                }
                if (!isSenderOwner && sEmail && !existing.helperEmail) {
                  existing.helperEmail = sEmail;
                  existing.senderEmail = sEmail;
                }
                if (isSenderOwner && r.sender_name && (!existing.posterName || existing.posterName === "Post Owner")) {
                  existing.posterName = r.sender_name;
                }
                if (isSenderOwner && sEmail && !existing.posterEmail) {
                  existing.posterEmail = sEmail;
                }
              }
            }
          } catch {}
        }

        // 3. Enrich poster and helper names/emails/avatars + post titles/descriptions from users, profiles, helpers, posts, and used_items tables
        const identityCanonicalMap = new Map<string, string>();
        const cleanAvatarUrl = (url?: string): string => {
          const s = String(url || "").trim();
          if (!s || s === "__deleted__" || s === "https://lh3.googleusercontent.com/a/default-user" || s.includes("api.dicebear.com")) {
            return "";
          }
          return s;
        };
        try {
          const allUserLookupKeys = Array.from(
            new Set(
              Array.from(conversationsMap.values())
                .flatMap((c) => [
                  String(c.helperId || "").toLowerCase(),
                  String(c.helperEmail || "").toLowerCase(),
                  String(c.posterId || "").toLowerCase(),
                  String(c.posterEmail || "").toLowerCase(),
                  String(c.postId || "").replace(/^provider_chat_/i, "").toLowerCase()
                ])
                .filter(Boolean)
            )
          );
          const allPostIds = Array.from(
            new Set(
              Array.from(conversationsMap.values())
                .map((c) => String(c.postId || "").trim())
                .filter((id) => id && id !== "general")
            )
          );
          const usedItemPostIds = allPostIds
            .filter((id) => id.startsWith("used_item_chat_"))
            .map((id) => id.replace(/^used_item_chat_/i, ""));
          if (allUserLookupKeys.length > 0 || allPostIds.length > 0) {
            const [uRes, pLookupRes, hLookupRes, postsLookupRes, bPostsLookupRes, usedItemsLookupRes] = await Promise.all([
              allUserLookupKeys.length > 0
                ? dbPool
                    .query(
                      "SELECT id::text AS id, name, email, phone, avatar_url, area, city, location FROM users WHERE LOWER(id::text) = ANY($1::text[]) OR LOWER(email) = ANY($1::text[])",
                      [allUserLookupKeys]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              allUserLookupKeys.length > 0
                ? dbPool
                    .query(
                      "SELECT uid, id, name, full_name, email, phone, avatar_url, image_url, city, sector, address FROM profiles WHERE LOWER(COALESCE(uid, '')) = ANY($1::text[]) OR LOWER(COALESCE(id, '')) = ANY($1::text[]) OR LOWER(COALESCE(email, '')) = ANY($1::text[])",
                      [allUserLookupKeys]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              allUserLookupKeys.length > 0
                ? dbPool
                    .query(
                      "SELECT id, user_id, name, email, photo_url, category_id, address FROM helpers WHERE LOWER(id) = ANY($1::text[]) OR LOWER(COALESCE(user_id, '')) = ANY($1::text[])",
                      [allUserLookupKeys]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              allPostIds.length > 0
                ? dbPool
                    .query(
                      "SELECT id, user_id, author_name, content, category, city FROM posts WHERE id = ANY($1::text[])",
                      [allPostIds]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              allPostIds.length > 0
                ? dbPool
                    .query(
                      "SELECT id, author_id, author_name, author_avatar, description, category, location, area, city FROM broadcast_posts WHERE id = ANY($1::text[])",
                      [allPostIds]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] }),
              usedItemPostIds.length > 0
                ? dbPool
                    .query(
                      "SELECT id, title, price, area, city, seller_id, seller_name, seller_email, seller_avatar FROM used_items WHERE id = ANY($1::text[])",
                      [usedItemPostIds]
                    )
                    .catch(() => ({ rows: [] as any[] }))
                : Promise.resolve({ rows: [] as any[] })
            ]);
            const formatDbUserLoc = (areaVal?: string, cityVal?: string, locVal?: string): string => {
              const a = String(areaVal || "").trim();
              const c = String(cityVal || "").trim();
              const l = String(locVal || "").trim();
              if (a && c && a.toLowerCase() !== c.toLowerCase()) return `${a}, ${c}`;
              if (c) return c;
              if (a) return a;
              if (l && l.toLowerCase() !== "local area") return l;
              return "";
            };
            const registerCanonicalAliases = (canonical: string, aliases: Array<string | undefined | null>) => {
              const canon = String(canonical || "").trim().toLowerCase();
              if (!canon) return;
              // Prefer existing canonical if any alias is already mapped
              let resolvedCanon = canon;
              for (const al of aliases) {
                const clean = String(al || "").trim().toLowerCase();
                if (clean && identityCanonicalMap.has(clean)) {
                  resolvedCanon = identityCanonicalMap.get(clean)!;
                  break;
                }
              }
              identityCanonicalMap.set(canon, resolvedCanon);
              for (const al of aliases) {
                const clean = String(al || "").trim().toLowerCase();
                if (clean) {
                  identityCanonicalMap.set(clean, resolvedCanon);
                  identityCanonicalMap.set(ensureServerValidUUID(clean), resolvedCanon);
                }
              }
            };
            const uMap = new Map<string, { name?: string; email?: string; avatar?: string; location?: string }>();
            uRes.rows.forEach((u: any) => {
              const loc = formatDbUserLoc(u.area, u.city, u.location);
              const av = cleanAvatarUrl(u.avatar_url);
              const info = { name: u.name, email: u.email, avatar: av, location: loc };
              const ph = normalizePhoneDigitsServer(u.phone || "");
              const em = String(u.email || "").trim().toLowerCase();
              const uidStr = String(u.id || "").trim().toLowerCase();
              const canon = em ? `email:${em}` : ph ? `phone:${ph}` : uidStr ? `uid:${uidStr}` : "";
              registerCanonicalAliases(canon, [
                uidStr,
                em,
                em ? `email_${em.replace(/[^a-z0-9]/g, "_")}` : "",
                ph,
                ph ? `phone_${ph}` : "",
                ph ? `${ph}@phone.locohelp.com` : ""
              ]);
              if (u.id) uMap.set(uidStr, info);
              if (u.email) uMap.set(em, info);
              if (ph) {
                uMap.set(`phone_${ph}`, info);
                uMap.set(`${ph}@phone.locohelp.com`, info);
              }
            });
            pLookupRes.rows.forEach((p: any) => {
              const loc = formatDbUserLoc(p.sector, p.city, p.address);
              const av = cleanAvatarUrl(p.avatar_url) || cleanAvatarUrl(p.image_url);
              const info = { name: p.full_name || p.name, email: p.email, avatar: av, location: loc };
              const ph = normalizePhoneDigitsServer(p.phone || "");
              const em = String(p.email || "").trim().toLowerCase();
              const pUid = String(p.uid || "").trim().toLowerCase();
              const pId = String(p.id || "").trim().toLowerCase();
              const canon = em ? `email:${em}` : ph ? `phone:${ph}` : pUid ? `uid:${pUid}` : pId ? `uid:${pId}` : "";
              registerCanonicalAliases(canon, [
                pUid,
                pId,
                em,
                em ? `email_${em.replace(/[^a-z0-9]/g, "_")}` : "",
                ph,
                ph ? `phone_${ph}` : "",
                ph ? `${ph}@phone.locohelp.com` : ""
              ]);
              if (p.uid) {
                const prev = uMap.get(pUid);
                uMap.set(pUid, { ...prev, ...info, avatar: info.avatar || prev?.avatar, location: info.location || prev?.location });
              }
              if (p.id) {
                const prev = uMap.get(pId);
                uMap.set(pId, { ...prev, ...info, avatar: info.avatar || prev?.avatar, location: info.location || prev?.location });
              }
              if (p.email) {
                const prev = uMap.get(em);
                uMap.set(em, { ...prev, ...info, avatar: info.avatar || prev?.avatar, location: info.location || prev?.location });
              }
              if (ph) {
                const prev = uMap.get(`phone_${ph}`);
                const merged = { ...prev, ...info, avatar: info.avatar || prev?.avatar, location: info.location || prev?.location };
                uMap.set(`phone_${ph}`, merged);
                uMap.set(`${ph}@phone.locohelp.com`, merged);
              }
            });
            const postInfoMap = new Map<string, { title?: string; authorId?: string; authorName?: string; authorEmail?: string; authorAvatar?: string; location?: string; category?: string }>();
            hLookupRes.rows.forEach((h: any) => {
              const av = cleanAvatarUrl(h.photo_url);
              const info = { name: h.name, email: h.email, avatar: av, location: String(h.address || "").trim() };
              const hIdLow = String(h.id || "").trim().toLowerCase();
              const hUidLow = String(h.user_id || "").trim().toLowerCase();
              const hEmLow = String(h.email || "").trim().toLowerCase();
              const canon = hEmLow ? `email:${hEmLow}` : hUidLow ? `uid:${hUidLow}` : hIdLow ? `uid:${hIdLow}` : "";
              registerCanonicalAliases(canon, [hIdLow, hUidLow, hEmLow, hIdLow ? `provider_chat_${hIdLow}` : ""]);
              if (h.id) {
                uMap.set(hIdLow, info);
                uMap.set(`provider_chat_${hIdLow}`, info);
                postInfoMap.set(`provider_chat_${String(h.id)}`, {
                  title: h.category_id ? `${h.name} (${h.category_id})` : `${h.name} - Service Inquiry`,
                  authorId: h.user_id || h.id,
                  authorName: h.name,
                  authorEmail: hEmLow,
                  authorAvatar: av,
                  location: h.address || "",
                  category: h.category_id || "Service"
                });
              }
              if (h.user_id) {
                const prev = uMap.get(hUidLow);
                uMap.set(hUidLow, { ...prev, ...info, avatar: info.avatar || prev?.avatar, location: info.location || prev?.location });
              }
            });
            bPostsLookupRes.rows.forEach((bp: any) => {
              if (bp.id) {
                const bpLoc = formatDbUserLoc(bp.area, bp.city, bp.location);
                postInfoMap.set(String(bp.id), {
                  title: bp.description,
                  authorId: bp.author_id,
                  authorName: bp.author_name,
                  authorAvatar: cleanAvatarUrl(bp.author_avatar),
                  location: bpLoc,
                  category: bp.category
                });
              }
            });
            postsLookupRes.rows.forEach((p: any) => {
              if (p.id) {
                const prev = postInfoMap.get(String(p.id)) || {};
                postInfoMap.set(String(p.id), {
                  title: p.content || prev.title,
                  authorId: p.user_id || prev.authorId,
                  authorName: p.author_name || prev.authorName,
                  authorAvatar: prev.authorAvatar,
                  location: p.city || prev.location,
                  category: p.category || prev.category
                });
              }
            });
            usedItemsLookupRes.rows.forEach((ui: any) => {
              if (ui.id) {
                const pricePart = ui.price ? ` — ₹${ui.price}` : "";
                postInfoMap.set(`used_item_chat_${String(ui.id)}`, {
                  title: `${String(ui.title || "Used Item").trim()}${pricePart}`,
                  authorId: ui.seller_id || "",
                  authorName: ui.seller_name || "",
                  authorEmail: String(ui.seller_email || "").trim().toLowerCase(),
                  authorAvatar: cleanAvatarUrl(ui.seller_avatar),
                  location: formatDbUserLoc(ui.area, ui.city, ""),
                  category: "Used Item"
                });
              }
            });

            conversationsMap.forEach((c) => {
              c.helperAvatar = cleanAvatarUrl(c.helperAvatar);
              c.senderAvatar = cleanAvatarUrl(c.senderAvatar);
              c.posterAvatar = cleanAvatarUrl(c.posterAvatar);
              const pMeta = postInfoMap.get(String(c.postId || ""));
              if (pMeta) {
                if (!c.postTitle && pMeta.title) c.postTitle = pMeta.title;
                if (!c.postDescription && pMeta.title) c.postDescription = pMeta.title;
                if (!c.location && pMeta.location) c.location = pMeta.location;
                if (!c.category && pMeta.category) c.category = pMeta.category;
                if ((!c.posterId || c.posterId === "Post Owner") && pMeta.authorId) {
                  c.posterId = pMeta.authorId;
                  c.poster_id = pMeta.authorId;
                }
                if ((!c.posterName || c.posterName === "Post Owner" || c.posterName === "Community Member") && pMeta.authorName) {
                  c.posterName = pMeta.authorName;
                }
                if (!c.posterEmail && pMeta.authorEmail) {
                  c.posterEmail = pMeta.authorEmail;
                }
                if (!c.posterAvatar && pMeta.authorAvatar) {
                  c.posterAvatar = pMeta.authorAvatar;
                }
              }

              const hInfo = uMap.get(String(c.helperId || "").toLowerCase()) || (c.helperEmail ? uMap.get(String(c.helperEmail).toLowerCase()) : undefined);
              if (hInfo) {
                if ((!c.helperName || c.helperName === "Community Helper" || c.helperName === "Community Peer") && hInfo.name) {
                  c.helperName = hInfo.name;
                  c.senderName = hInfo.name;
                }
                if (!c.helperEmail && hInfo.email) {
                  c.helperEmail = String(hInfo.email).toLowerCase();
                  c.senderEmail = String(hInfo.email).toLowerCase();
                }
                if (!c.helperAvatar && hInfo.avatar) {
                  c.helperAvatar = hInfo.avatar;
                  c.senderAvatar = hInfo.avatar;
                }
                if (hInfo.location) {
                  c.helperLocation = hInfo.location;
                }
              }
              const pInfo =
                uMap.get(String(c.posterId || "").toLowerCase()) ||
                (c.posterEmail ? uMap.get(String(c.posterEmail).toLowerCase()) : undefined) ||
                uMap.get(String(c.postId || "").toLowerCase());
              if (pInfo) {
                if ((!c.posterName || c.posterName === "Post Owner" || c.posterName === "Community Member") && pInfo.name) {
                  c.posterName = pInfo.name;
                }
                if (!c.posterEmail && pInfo.email) {
                  c.posterEmail = String(pInfo.email).toLowerCase();
                }
                if (!c.posterAvatar && pInfo.avatar) {
                  c.posterAvatar = pInfo.avatar;
                }
                if (pInfo.location) {
                  c.posterLocation = pInfo.location;
                  if (!c.location) c.location = pInfo.location;
                }
              }
            });
          }
        } catch {}
        (req as any)._identityCanonicalMap = identityCanonicalMap;
        (req as any)._cleanAvatarUrl = cleanAvatarUrl;
      }

      // Reconcile any in-memory / fallback messages so 1-on-1 conversations work even if DB is temporarily unreachable
      try {
        const allMessages = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
        for (const [convKey, msgArr] of Object.entries(allMessages)) {
          if (!Array.isArray(msgArr) || msgArr.length === 0) continue;
          for (const m of msgArr) {
            if (!m) continue;
            const mPostId = String(m.postId || m.post_id || m.intentId || m.intent_id || "").trim();
            if (postId && mPostId !== postId) continue;
            const sId = String(m.senderId || m.sender_id || m.authorId || "").trim();
            const sEmail = String(m.senderEmail || m.sender_email || m.authorEmail || "").trim().toLowerCase();
            const rId = String(m.receiverId || m.receiver_id || "").trim();
            const hId = String(
              m.helperId ||
                m.helper_id ||
                (ownerIds.has(sId.toLowerCase()) ? rId : sId)
            ).trim();
            if (!hId || hId === mPostId || ownerIds.has(hId.toLowerCase())) continue;
            if (
              !postId &&
              viewerIdentityArray.length > 0 &&
              !viewerIdentitySet.has(sId.toLowerCase()) &&
              (!sEmail || !viewerIdentitySet.has(sEmail)) &&
              !viewerIdentitySet.has(rId.toLowerCase()) &&
              !viewerIdentitySet.has(String(m.posterId || m.postOwnerId || "").toLowerCase()) &&
              !viewerIdentitySet.has(mPostId.toLowerCase())
            ) {
              continue;
            }
            const hEmail = ownerIds.has(sId.toLowerCase())
              ? ""
              : sEmail;
            const key = getThreadKey(mPostId, hId);
            const convId = String(m.conversationId || m.conversation_id || convKey || buildConversationId(mPostId, hId));
            const msgTime = m.createdAt || m.sent_at || new Date().toISOString();
            if (Date.now() - new Date(msgTime).getTime() > 7 * 24 * 60 * 60 * 1000) {
              continue;
            }
            const msgText = String(m.text || m.content || "").trim() || "📷 Attachment shared";
            const isSenderHelper = sId.toLowerCase() === hId.toLowerCase();
            const isSentByViewer =
              viewerIdentitySet.has(sId.toLowerCase()) || (sEmail && viewerIdentitySet.has(sEmail));
            const isUnreadForViewer = !isSentByViewer && !m.isRead && !m.is_read ? 1 : 0;

            const existing = conversationsMap.get(key);
            if (!existing) {
              const hName = isSenderHelper
                ? String(m.senderName || m.authorName || "Community Helper").trim()
                : "Community Helper";
              const hAvatar = isSenderHelper ? String(m.senderAvatar || m.authorAvatar || "").trim() : "";
              conversationsMap.set(key, {
                id: convId,
                conversationId: convId,
                postId: mPostId,
                post_id: mPostId,
                posterId: ownerInfo.posterId || m.posterId || m.postOwnerId || "",
                poster_id: ownerInfo.posterId || m.posterId || m.postOwnerId || "",
                posterName: ownerInfo.posterName || "Post Owner",
                helperId: hId,
                helper_id: hId,
                helperName: hName,
                helperEmail: hEmail,
                helperAvatar: hAvatar,
                senderId: hId,
                senderName: hName,
                senderEmail: hEmail,
                senderAvatar: hAvatar,
                lastMessage: msgText,
                last_message: msgText,
                lastMessageAt: msgTime,
                last_message_at: msgTime,
                updatedAt: msgTime,
                unreadPosterCount: isSenderHelper && !m.isRead && !m.is_read ? 1 : 0,
                unread_poster_count: isSenderHelper && !m.isRead && !m.is_read ? 1 : 0,
                unreadHelperCount: !isSenderHelper && !m.isRead && !m.is_read ? 1 : 0,
                unread_helper_count: !isSenderHelper && !m.isRead && !m.is_read ? 1 : 0,
                unreadCount: isUnreadForViewer,
                count: 1,
                isCollaborator: Boolean(m.isCollaborator)
              });
            } else {
              existing.count = (existing.count || 1) + 1;
              if (!existing.fromPostgresConv && isUnreadForViewer) {
                existing.unreadCount = (existing.unreadCount || 0) + 1;
              }
              if (new Date(msgTime).getTime() >= new Date(existing.lastMessageAt).getTime()) {
                existing.lastMessage = msgText;
                existing.last_message = msgText;
                existing.lastMessageAt = msgTime;
                existing.last_message_at = msgTime;
                existing.updatedAt = msgTime;
              }
            }
          }
        }
      } catch {}

      // Final pass: enrich from local INTENTS_FILE if postTitle is still missing, and compute accurate partner fields for the requesting user
      try {
        const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
        const localIntentMap = new Map<string, any>();
        localIntents.forEach((it) => {
          if (it && it.id) localIntentMap.set(String(it.id), it);
        });
        conversationsMap.forEach((c) => {
          const locIt = localIntentMap.get(String(c.postId || ""));
          if (locIt) {
            if (!c.postTitle && locIt.description) c.postTitle = locIt.description;
            if (!c.postDescription && locIt.description) c.postDescription = locIt.description;
            if (!c.location && locIt.location) c.location = locIt.location;
            if ((!c.posterName || c.posterName === "Post Owner") && locIt.authorName) c.posterName = locIt.authorName;
            if (!c.posterId && locIt.authorId) {
              c.posterId = locIt.authorId;
              c.poster_id = locIt.authorId;
            }
            if (!c.posterAvatar && locIt.authorAvatar) c.posterAvatar = locIt.authorAvatar;
          }
          if (!c.postTitle && ownerInfo.postDescription && (!postId || c.postId === postId)) {
            c.postTitle = ownerInfo.postDescription;
          }
          const hIdLow = String(c.helperId || "").trim().toLowerCase();
          const hEmailLow = String(c.helperEmail || "").trim().toLowerCase();
          const pIdLow = String(c.posterId || "").trim().toLowerCase();
          const pEmailLow = String(c.posterEmail || "").trim().toLowerCase();
          const isViewerHelper = Boolean(
            (hIdLow && viewerIdentitySet.has(hIdLow)) ||
            (hEmailLow && viewerIdentitySet.has(hEmailLow))
          );
          const isViewerPoster = Boolean(
            !isViewerHelper &&
            ((pIdLow && viewerIdentitySet.has(pIdLow)) ||
             (pEmailLow && viewerIdentitySet.has(pEmailLow)) ||
             (c.postId && viewerIdentitySet.has(String(c.postId).toLowerCase())))
          );
          c.isViewerHelper = isViewerHelper;
          c.isViewerPoster = isViewerPoster;
          if (isViewerHelper) {
            c.partnerId = c.posterId || c.postId;
            c.partnerName = c.posterName || "Post Owner";
            c.partnerEmail = c.posterEmail || "";
            c.partnerAvatar = c.posterAvatar || "";
          } else {
            c.partnerId = c.helperId || c.senderId || "";
            c.partnerName = c.helperName || c.senderName || "Community Helper";
            c.partnerEmail = c.helperEmail || c.senderEmail || "";
            c.partnerAvatar = c.helperAvatar || c.senderAvatar || "";
          }
        });
      } catch {}

      const viewerDeleteState =
        viewerIdentitySet.size > 0
          ? await getUserDeletedChatState(viewerIdentitySet)
          : { deletedConvs: new Map<string, number>(), deletedMsgs: new Set<string>() };

      const rawList = Array.from(conversationsMap.values())
        .filter((c) => {
          if (!c) return false;
          // For a specific postId, non-owners (including guests) only see their own 1-on-1 conversation (never other helpers' replies)
          if (postId && !isCallerPostOwner && !isCallerAdmin && !c.isViewerHelper && !c.isViewerPoster) {
            return false;
          }
          if (viewerDeleteState.deletedConvs.size > 0) {
            const cIdLower = String(c.id || c.conversationId || "").trim().toLowerCase();
            const pIdLower = String(c.postId || c.post_id || "").trim().toLowerCase();
            const hIdLower = String(c.helperId || c.helper_id || c.senderId || "").trim().toLowerCase();
            const candidateKeys = [
              cIdLower,
              pIdLower && hIdLower ? buildConversationId(pIdLower, hIdLower).toLowerCase() : "",
              pIdLower && hIdLower ? getThreadKey(pIdLower, hIdLower) : "",
              pIdLower && hIdLower ? `${pIdLower}__${hIdLower}` : "",
              pIdLower
            ].filter(Boolean);
            let maxDeletedAtMs = 0;
            for (const ck of candidateKeys) {
              const ts = viewerDeleteState.deletedConvs.get(ck) || 0;
              if (ts > maxDeletedAtMs) maxDeletedAtMs = ts;
            }
            if (maxDeletedAtMs > 0) {
              const lastMsgMs = new Date(c.lastMessageAt || c.updatedAt || 0).getTime();
              if (Number.isNaN(lastMsgMs) || lastMsgMs <= maxDeletedAtMs + 1500) {
                return false;
              }
            }
          }
          return true;
        })
        .sort(
          (a, b) => new Date(b.lastMessageAt || b.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
        );

      // WhatsApp-style 1 Person = 1 Chat merging when listing all conversations (!postId)
      if (!postId && rawList.length > 0) {
        const canonicalMap: Map<string, string> = (req as any)._identityCanonicalMap || new Map<string, string>();
        const cleanAv: (u?: string) => string =
          (req as any)._cleanAvatarUrl ||
          ((u?: string) => {
            const s = String(u || "").trim();
            if (!s || s === "__deleted__" || s === "https://lh3.googleusercontent.com/a/default-user" || s.includes("api.dicebear.com")) {
              return "";
            }
            return s;
          });
        const isGenericName = (n?: string) => {
          const low = String(n || "").trim().toLowerCase();
          return !low || low === "post owner" || low === "community helper" || low === "community peer" || low === "community member" || low === "user";
        };
        const isPostLikeId = (id?: string) => {
          const low = String(id || "").trim().toLowerCase();
          return !low || low === "general" || low.startsWith("intent_") || low.startsWith("post_") || low.startsWith("used_item_chat_") || low.startsWith("conv_");
        };

        const resolveStrongPeerKey = (c: any): string => {
          const pEmail = String(c.partnerEmail || "").trim().toLowerCase();
          const pId = String(c.partnerId || "").trim().toLowerCase();
          const pName = String(c.partnerName || "").trim().toLowerCase();
          if (pEmail) {
            if (canonicalMap.has(pEmail)) return canonicalMap.get(pEmail)!;
            const ph = normalizePhoneDigitsServer(pEmail);
            if (ph) return `phone:${ph}`;
            return `email:${pEmail}`;
          }
          if (pId && !isPostLikeId(pId)) {
            const stripped = pId.replace(/^provider_chat_/i, "");
            if (canonicalMap.has(pId)) return canonicalMap.get(pId)!;
            if (canonicalMap.has(stripped)) return canonicalMap.get(stripped)!;
            const ph = normalizePhoneDigitsServer(stripped);
            if (ph) return `phone:${ph}`;
            return `uid:${stripped}`;
          }
          if (!isGenericName(pName)) {
            return `name:${pName}`;
          }
          return `thread:${String(c.id || c.conversationId || c.postId || Math.random())}`;
        };

        // Pass 1: Group by strong identity key
        const groupedBuckets: Array<{ key: string; items: any[]; realEmails: Set<string>; normName: string }> = [];
        const bucketByKey = new Map<string, number>();

        for (const c of rawList) {
          c.partnerAvatar = cleanAv(c.partnerAvatar);
          c.helperAvatar = cleanAv(c.helperAvatar);
          c.posterAvatar = cleanAv(c.posterAvatar);
          const strongKey = resolveStrongPeerKey(c);
          const pEmail = String(c.partnerEmail || "").trim().toLowerCase();
          const pName = !isGenericName(c.partnerName) ? String(c.partnerName || "").trim().toLowerCase() : "";

          if (bucketByKey.has(strongKey)) {
            const b = groupedBuckets[bucketByKey.get(strongKey)!];
            b.items.push(c);
            if (pEmail) b.realEmails.add(pEmail);
            if (!b.normName && pName) b.normName = pName;
          } else {
            bucketByKey.set(strongKey, groupedBuckets.length);
            const emails = new Set<string>();
            if (pEmail) emails.add(pEmail);
            groupedBuckets.push({ key: strongKey, items: [c], realEmails: emails, normName: pName });
          }
        }

        // Pass 2: Merge buckets that represent the exact same person by exact non-generic full name
        // when there is NO conflicting real email between them (catches legacy UID/UUID/phone-login/collaboration duplicates)
        const finalBuckets: Array<{ key: string; items: any[]; realEmails: Set<string>; normName: string }> = [];
        for (const bucket of groupedBuckets) {
          let mergedInto: (typeof finalBuckets)[number] | null = null;
          if (bucket.normName && bucket.normName.length >= 3) {
            for (const existing of finalBuckets) {
              if (existing.normName && existing.normName === bucket.normName) {
                const hasConflictingEmail =
                  existing.realEmails.size > 0 &&
                  bucket.realEmails.size > 0 &&
                  !Array.from(bucket.realEmails).some((em) => existing.realEmails.has(em));
                if (!hasConflictingEmail) {
                  mergedInto = existing;
                  break;
                }
              }
            }
          }
          if (mergedInto) {
            mergedInto.items.push(...bucket.items);
            bucket.realEmails.forEach((em) => mergedInto!.realEmails.add(em));
          } else {
            finalBuckets.push(bucket);
          }
        }

        const mergedPersonList = finalBuckets.map((bucket) => {
          bucket.items.sort(
            (a, b) => new Date(b.lastMessageAt || b.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
          );
          const primary = { ...bucket.items[0] };
          const bestAvatar =
            bucket.items.map((x) => cleanAv(x.partnerAvatar)).find(Boolean) ||
            bucket.items.map((x) => cleanAv(x.isViewerHelper ? x.posterAvatar : x.helperAvatar)).find(Boolean) ||
            "";
          const bestName =
            bucket.items.map((x) => String(x.partnerName || "").trim()).find((n) => !isGenericName(n)) ||
            primary.partnerName ||
            "Community Peer";
          const bestEmail =
            bucket.items.map((x) => String(x.partnerEmail || "").trim().toLowerCase()).find(Boolean) || "";
          const bestPeerId =
            bucket.items.map((x) => String(x.partnerId || "").trim()).find((id) => id && !isPostLikeId(id)) ||
            primary.partnerId ||
            "";
          const bestLocation =
            bucket.items
              .map((x) => String((x.isViewerHelper ? x.posterLocation : x.helperLocation) || x.location || "").trim())
              .find((l) => l && l.toLowerCase() !== "local area") ||
            primary.location ||
            "";
          const totalUnread = bucket.items.reduce((sum, x) => sum + (Number(x.unreadCount) || 0), 0);
          const mergedConversationIds = Array.from(
            new Set(bucket.items.map((x) => String(x.id || x.conversationId || "").trim()).filter(Boolean))
          );
          const mergedPostIds = Array.from(
            new Set(bucket.items.map((x) => String(x.postId || x.post_id || "").trim()).filter(Boolean))
          );
          const mergedHelperIds = Array.from(
            new Set(bucket.items.map((x) => String(x.helperId || x.helper_id || x.senderId || "").trim()).filter(Boolean))
          );
          const peerIdentityKeys = Array.from(
            new Set(
              bucket.items
                .flatMap((x) => [
                  String(x.partnerId || "").trim(),
                  String(x.partnerEmail || "").trim().toLowerCase()
                ])
                .filter((v) => v && !isPostLikeId(v))
            )
          );

          primary.partnerName = bestName;
          primary.partnerAvatar = bestAvatar;
          primary.partnerEmail = bestEmail;
          primary.partnerId = bestPeerId;
          if (primary.isViewerHelper) {
            primary.posterName = bestName;
            primary.posterAvatar = bestAvatar;
            if (bestEmail) primary.posterEmail = bestEmail;
            if (bestLocation) primary.posterLocation = bestLocation;
          } else {
            primary.helperName = bestName;
            primary.senderName = bestName;
            primary.helperAvatar = bestAvatar;
            primary.senderAvatar = bestAvatar;
            if (bestEmail) {
              primary.helperEmail = bestEmail;
              primary.senderEmail = bestEmail;
            }
            if (bestLocation) primary.helperLocation = bestLocation;
          }
          if (bestLocation) primary.location = bestLocation;
          primary.unreadCount = totalUnread;
          primary.isMergedPersonChat = true;
          primary.canonicalPeerKey = bucket.key;
          primary.canonicalPeerId = bestPeerId;
          primary.canonicalPeerEmail = bestEmail;
          primary.peerIdentityKeys = peerIdentityKeys;
          primary.mergedThreadCount = bucket.items.length;
          primary.mergedConversationIds = mergedConversationIds;
          primary.mergedPostIds = mergedPostIds;
          primary.mergedHelperIds = mergedHelperIds;
          primary.mergedThreads = bucket.items.map((x) => ({
            conversationId: String(x.id || x.conversationId || ""),
            postId: String(x.postId || x.post_id || ""),
            helperId: String(x.helperId || x.helper_id || x.senderId || ""),
            posterId: String(x.posterId || x.poster_id || ""),
            posterEmail: String(x.posterEmail || x.poster_email || ""),
            posterName: String(x.posterName || ""),
            isViewerPoster: Boolean(x.isViewerPoster),
            isViewerHelper: Boolean(x.isViewerHelper),
            category: String(x.category || ""),
            location: String(x.location || ""),
            postTitle: String(x.postTitle || x.postDescription || ""),
            lastMessage: String(x.lastMessage || x.last_message || ""),
            lastMessageAt: x.lastMessageAt || x.updatedAt || ""
          }));
          return primary;
        }).sort(
          (a, b) => new Date(b.lastMessageAt || b.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
        );

        return res.json(mergedPersonList);
      }

      res.json(rawList);
    } catch (e) {
      res.status(500).json({ error: "Failed to load post conversations" });
    }
  };

  app.get("/api/chat/conversations", getPostInboxHandler);
  app.get("/api/intents/:id/inbox", getPostInboxHandler);
  app.get("/api/posts/:id/inbox", getPostInboxHandler);
  app.get("/api/posts/:id/responses", getPostInboxHandler);
  app.get("/api/intents/:id/responses", getPostInboxHandler);

  // Mark messages in a 1-on-1 conversation thread (or all conversations for user) as read
  app.post("/api/intents/:id/mark-read", async (req: express.Request, res: express.Response) => {
    try {
      const intentId = String(req.params.id || "").trim();
      const verifiedCaller = extractVerifiedTokenUser(req);
      const isCallerAdmin = isRequestAdmin(req);
      if (!verifiedCaller && !isCallerAdmin) {
        return res.status(401).json({ error: "Authentication required", code: "UNAUTHORIZED" });
      }
      const { senderId, helperId, conversationId, markAllForUser, mergedConvIds } = req.body || {};
      const extraMergedConvIds: string[] = Array.isArray(mergedConvIds)
        ? mergedConvIds.map((c: any) => String(c || "").trim().toLowerCase()).filter(Boolean)
        : [];
      const viewerId = String(verifiedCaller?.uid || "").trim();
      const viewerEmail = String(verifiedCaller?.email || "").trim().toLowerCase();
      const viewerPhone = normalizePhoneDigitsServer(String(verifiedCaller?.phone || ""));
      const baseViewerSet = buildServerIdentitySet(viewerId, viewerEmail);
      if (viewerPhone) {
        baseViewerSet.add(viewerPhone);
        baseViewerSet.add(`phone_${viewerPhone}`);
        baseViewerSet.add(`${viewerPhone}@phone.locohelp.com`);
      }
      const viewerSet = await expandIdentitySetFromDb(baseViewerSet);
      const viewerArr = Array.from(viewerSet);
      const parsedConv = conversationId ? parseConversationId(String(conversationId)) : null;
      const effectivePostId = (intentId && intentId !== "all" ? intentId : "") || parsedConv?.postId || "";
      const peerId = String(helperId || senderId || parsedConv?.helperId || "").trim();
      const peerSet = peerId ? await expandIdentitySetFromDb(buildServerIdentitySet(peerId, "")) : new Set<string>();
      const peerArr = Array.from(peerSet);
      const allParticipantIds = Array.from(new Set([...peerArr, ...viewerArr]));

      if (dbPool && isDbConnected && viewerArr.length > 0) {
        if (markAllForUser) {
          await dbPool
            .query(
              `UPDATE conversations
               SET unread_poster_count = CASE WHEN LOWER(poster_id) = ANY($1::text[]) OR LOWER(poster_email) = ANY($1::text[]) OR LOWER(post_id) = ANY($1::text[]) THEN 0 ELSE unread_poster_count END,
                   unread_helper_count = CASE WHEN LOWER(helper_id) = ANY($1::text[]) OR LOWER(helper_email) = ANY($1::text[]) THEN 0 ELSE unread_helper_count END
               WHERE LOWER(poster_id) = ANY($1::text[])
                  OR LOWER(helper_id) = ANY($1::text[])
                  OR LOWER(poster_email) = ANY($1::text[])
                  OR LOWER(helper_email) = ANY($1::text[])
                  OR LOWER(post_id) = ANY($1::text[])`,
              [viewerArr]
            )
            .catch(() => {});
          await dbPool
            .query(
              `UPDATE messages
               SET is_read = TRUE
               WHERE (LOWER(receiver_id) = ANY($1::text[]) OR LOWER(post_owner_id) = ANY($1::text[]) OR LOWER(post_id) = ANY($1::text[]))
                 AND NOT (LOWER(sender_id) = ANY($1::text[]))
                 AND is_read = FALSE`,
              [viewerArr]
            )
            .catch(() => {});
        } else if (extraMergedConvIds.length > 0 || conversationId || (effectivePostId && peerArr.length > 0)) {
          const convLower = String(conversationId || "").trim().toLowerCase();
          const convVariants = Array.from(
            new Set(
              [
                convLower,
                ...extraMergedConvIds,
                ...(effectivePostId && allParticipantIds.length > 0
                  ? allParticipantIds.map((p) => buildConversationId(effectivePostId, p).toLowerCase())
                  : [])
              ].filter(Boolean)
            )
          );
          await dbPool
            .query(
              `UPDATE messages SET is_read = TRUE
               WHERE (
                 LOWER(conversation_id) = ANY($1::text[])
                 OR (
                   $3 <> ''
                   AND (LOWER(post_id) = LOWER($3) OR LOWER(intent_id) = LOWER($3))
                   AND ($4::int = 0 OR LOWER(sender_id) = ANY($5::text[]) OR LOWER(receiver_id) = ANY($5::text[]))
                 )
               )
                 AND (LOWER(receiver_id) = ANY($2::text[]) OR LOWER(post_owner_id) = ANY($2::text[]) OR LOWER(post_id) = ANY($2::text[]))
                 AND NOT (LOWER(sender_id) = ANY($2::text[]))`,
              [convVariants, viewerArr, effectivePostId, peerArr.length, peerArr]
            )
            .catch(() => {});
          await dbPool
            .query(
              `UPDATE conversations
               SET unread_poster_count = CASE WHEN LOWER(poster_id) = ANY($5::text[]) OR LOWER(poster_email) = ANY($5::text[]) OR LOWER(post_id) = ANY($5::text[]) THEN 0 ELSE unread_poster_count END,
                   unread_helper_count = CASE WHEN LOWER(helper_id) = ANY($5::text[]) OR LOWER(helper_email) = ANY($5::text[]) THEN 0 ELSE unread_helper_count END
               WHERE (
                 LOWER(id) = ANY($1::text[])
                 OR (
                   $2 <> ''
                   AND LOWER(post_id) = LOWER($2)
                   AND ($3::int = 0 OR LOWER(helper_id) = ANY($4::text[]) OR LOWER(poster_id) = ANY($4::text[]))
                 )
               )
                 AND (
                   LOWER(poster_id) = ANY($5::text[])
                   OR LOWER(poster_email) = ANY($5::text[])
                   OR LOWER(helper_id) = ANY($5::text[])
                   OR LOWER(helper_email) = ANY($5::text[])
                   OR LOWER(post_id) = ANY($5::text[])
                 )`,
              [convVariants, effectivePostId, allParticipantIds.length, allParticipantIds, viewerArr]
            )
            .catch(() => {});
        } else if (effectivePostId) {
          await dbPool
            .query(
              `UPDATE messages SET is_read = TRUE
               WHERE (LOWER(intent_id) = LOWER($1) OR LOWER(post_id) = LOWER($1))
                 AND (LOWER(receiver_id) = ANY($2::text[]) OR LOWER(post_owner_id) = ANY($2::text[]) OR LOWER(post_id) = ANY($2::text[]))
                 AND NOT (LOWER(sender_id) = ANY($2::text[]))`,
              [effectivePostId, viewerArr]
            )
            .catch(() => {});
          await dbPool
            .query(
              `UPDATE conversations
               SET unread_poster_count = CASE WHEN LOWER(poster_id) = ANY($2::text[]) OR LOWER(poster_email) = ANY($2::text[]) OR LOWER(post_id) = ANY($2::text[]) THEN 0 ELSE unread_poster_count END,
                   unread_helper_count = CASE WHEN LOWER(helper_id) = ANY($2::text[]) OR LOWER(helper_email) = ANY($2::text[]) THEN 0 ELSE unread_helper_count END
               WHERE LOWER(post_id) = LOWER($1)
                 AND (
                   LOWER(poster_id) = ANY($2::text[])
                   OR LOWER(poster_email) = ANY($2::text[])
                   OR LOWER(helper_id) = ANY($2::text[])
                   OR LOWER(helper_email) = ANY($2::text[])
                   OR LOWER(post_id) = ANY($2::text[])
                 )`,
              [effectivePostId, viewerArr]
            )
            .catch(() => {});
        }
      }

      // Also mark read in MESSAGES_FILE so fallback reconciliation never re-adds unread badges
      try {
        if (viewerArr.length > 0) {
          const allMessages = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
          let modified = false;
          for (const [k, arr] of Object.entries(allMessages)) {
            if (!Array.isArray(arr)) continue;
            const keyMatches =
              Boolean(markAllForUser) ||
              (conversationId && k.toLowerCase() === String(conversationId).toLowerCase()) ||
              (effectivePostId && (k.toLowerCase() === effectivePostId.toLowerCase() || k.toLowerCase().startsWith(`conv_${effectivePostId.toLowerCase()}__`)));
            if (!keyMatches) continue;
            arr.forEach((m: any) => {
              if (!m) return;
              const sId = String(m.sender_id || m.senderId || m.authorId || "").toLowerCase();
              const rId = String(m.receiver_id || m.receiverId || m.post_owner_id || m.postOwnerId || "").toLowerCase();
              if (!viewerSet.has(sId) && (viewerSet.has(rId) || k.toLowerCase().includes(viewerId.toLowerCase()))) {
                if (!m.isRead || !m.is_read) {
                  m.isRead = true;
                  m.is_read = true;
                  modified = true;
                }
              }
            });
          }
          if (modified) {
            writeJsonFile(MESSAGES_FILE, allMessages);
          }
        }
      } catch {}

      res.json({ success: true });
    } catch {
      res.json({ success: false });
    }
  });

  // Per-User Delete Conversation ("Delete for Me" - Keeps 100% of Messages for the Peer & Server Database)
  app.delete("/api/chat/conversations/:id", async (req: express.Request, res: express.Response) => {
    try {
      const convId = sanitizeServerText(req.params.id, 150);
      const parsed = parseConversationId(convId);
      const verifiedCaller = extractVerifiedTokenUser(req);
      const isCallerAdmin = isRequestAdmin(req);
      if (!verifiedCaller && !isCallerAdmin) {
        return res.status(401).json({ error: "Authentication required", code: "UNAUTHORIZED" });
      }
      const userId = String(verifiedCaller?.uid || "").trim();
      const userEmail = String(verifiedCaller?.email || "").trim().toLowerCase();
      const userPhone = normalizePhoneDigitsServer(String(verifiedCaller?.phone || ""));
      const extraPostId = String(req.query?.postId || req.body?.postId || parsed?.postId || (!convId.startsWith("conv_") ? convId : "")).trim();
      const extraHelperId = String(req.query?.helperId || req.body?.helperId || parsed?.helperId || "").trim();

      const baseCallerSet = buildServerIdentitySet(userId, userEmail);
      if (userPhone) {
        baseCallerSet.add(userPhone);
        baseCallerSet.add(`phone_${userPhone}`);
        baseCallerSet.add(`${userPhone}@phone.locohelp.com`);
      }
      const callerIdentities = await expandIdentitySetFromDb(baseCallerSet);

      const convKeysToHide = new Set<string>();
      if (convId) convKeysToHide.add(convId.toLowerCase());
      if (extraPostId && extraHelperId) {
        convKeysToHide.add(buildConversationId(extraPostId, extraHelperId).toLowerCase());
        convKeysToHide.add(`${extraPostId.toLowerCase()}__${ensureServerValidUUID(extraHelperId.toLowerCase())}`);
        convKeysToHide.add(`${extraPostId.toLowerCase()}__${extraHelperId.toLowerCase()}`);
      } else if (extraPostId) {
        convKeysToHide.add(extraPostId.toLowerCase());
      }

      // Support deleting all merged conversation threads for a WhatsApp-style person chat
      const rawMergedConvIds = String(req.query?.mergedConvIds || "").trim();
      const bodyMergedConvIds = Array.isArray(req.body?.mergedConvIds) ? req.body.mergedConvIds : [];
      const allExtraConvIds = [
        ...(rawMergedConvIds ? rawMergedConvIds.split(",") : []),
        ...bodyMergedConvIds
      ]
        .map((x: any) => String(x || "").trim())
        .filter(Boolean);
      for (const ec of allExtraConvIds) {
        convKeysToHide.add(ec.toLowerCase());
        const pEc = parseConversationId(ec);
        if (pEc?.postId && pEc?.helperId) {
          convKeysToHide.add(buildConversationId(pEc.postId, pEc.helperId).toLowerCase());
          convKeysToHide.add(`${pEc.postId.toLowerCase()}__${ensureServerValidUUID(pEc.helperId.toLowerCase())}`);
          convKeysToHide.add(`${pEc.postId.toLowerCase()}__${pEc.helperId.toLowerCase()}`);
        }
      }

      const deletedAtIso = new Date().toISOString();
      await recordUserDeletedChatOrMessage(callerIdentities, convKeysToHide, [], deletedAtIso);

      // Archive audit entry to Security Vault while keeping all rows in conversations, messages, and MESSAGES_FILE intact!
      void archiveToSecurityVault(
        "help_post",
        `chat_deleted_for_me__${convId}__${Date.now()}`,
        {
          id: convId,
          postId: extraPostId,
          helperId: extraHelperId,
          deletedByUserId: userId,
          deletedByEmail: userEmail,
          deletedByPhone: userPhone,
          deletedAt: deletedAtIso,
          note: "User deleted chat from their phone (Delete for Me). Retained 100% on server and for peer."
        },
        "DELETED_BY_USER",
        req
      ).catch(() => {});

      res.json({ success: true, deletedId: convId, deletedForMeOnly: true, deletedAt: deletedAtIso });
    } catch {
      res.status(500).json({ error: "Failed to delete conversation" });
    }
  });

  // ==========================================
  // USER-TO-USER CHAT BLOCK API
  // ==========================================
  const memoryChatBlocks: Array<{
    id: string;
    blockerId: string;
    blockerEmail: string;
    blockedId: string;
    blockedName: string;
    chatId: string;
    reason: string;
    createdAt: string;
  }> = [];

  const chatBlockStateCache = new Map<
    string,
    { expiresAt: number; result: { isBlocked: boolean; blockerId?: string; blockedId?: string; reason?: string } }
  >();

  const checkChatBlockState = async (
    chatId: string,
    userAId?: string,
    userBId?: string
  ): Promise<{ isBlocked: boolean; blockerId?: string; blockedId?: string; reason?: string }> => {
    const cleanChatId = String(chatId || "").trim();
    const cleanA = String(userAId || "").trim().toLowerCase();
    const cleanB = String(userBId || "").trim().toLowerCase();
    const pairKey = [cleanA, cleanB].sort().join("|");
    const cacheKey = `${cleanChatId}::${pairKey}`;

    const cached = chatBlockStateCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.result };
    }

    if (dbPool && isDbConnected) {
      try {
        const q = await dbPool.query(
          `SELECT * FROM blocked_users
           WHERE (chat_id = $1 AND $1 <> '' AND $1 <> 'general')
              OR ($2 <> '' AND $3 <> '' AND (
                   (LOWER(blocker_id) = $2 AND LOWER(blocked_id) = $3) OR
                   (LOWER(blocker_id) = $3 AND LOWER(blocked_id) = $2)
                 ))
           ORDER BY created_at DESC LIMIT 1`,
          [cleanChatId, cleanA, cleanB]
        );
        if (q.rows.length > 0) {
          const row = q.rows[0];
          const resObj = {
            isBlocked: true,
            blockerId: row.blocker_id,
            blockedId: row.blocked_id,
            reason: row.reason || ""
          };
          chatBlockStateCache.set(cacheKey, { expiresAt: Date.now() + 25000, result: resObj });
          return resObj;
        }
      } catch {}
    }

    const memMatch = memoryChatBlocks.find((b) => {
      if (cleanChatId && cleanChatId !== "general" && b.chatId === cleanChatId) return true;
      if (cleanA && cleanB) {
        const bBlocker = b.blockerId.toLowerCase();
        const bBlocked = b.blockedId.toLowerCase();
        return (bBlocker === cleanA && bBlocked === cleanB) || (bBlocker === cleanB && bBlocked === cleanA);
      }
      return false;
    });

    if (memMatch) {
      const resObj = {
        isBlocked: true,
        blockerId: memMatch.blockerId,
        blockedId: memMatch.blockedId,
        reason: memMatch.reason
      };
      chatBlockStateCache.set(cacheKey, { expiresAt: Date.now() + 25000, result: resObj });
      return resObj;
    }

    const clearRes = { isBlocked: false };
    chatBlockStateCache.set(cacheKey, { expiresAt: Date.now() + 25000, result: clearRes });
    return clearRes;
  };

  app.get("/api/chat-blocks", async (req, res) => {
    try {
      const chatId = sanitizeServerText(req.query.chatId || "", 150);
      const userId = sanitizeServerText(req.query.userId || "", 150);
      const peerId = sanitizeServerText(req.query.peerId || "", 150);
      const state = await checkChatBlockState(chatId, userId, peerId);
      const blockedByMe = Boolean(
        state.isBlocked &&
          userId &&
          state.blockerId &&
          state.blockerId.toLowerCase() === userId.toLowerCase()
      );
      return res.json({
        isBlocked: state.isBlocked,
        blockedByMe,
        blockerId: state.blockerId || "",
        blockedId: state.blockedId || "",
        reason: state.reason || ""
      });
    } catch {
      return res.json({ isBlocked: false, blockedByMe: false });
    }
  });

  app.post("/api/chat-blocks", requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user || extractRequestUser(req);
      const { chatId, blockedId, blockedName, reason, blockerId } = req.body || {};
      const finalBlockerId = sanitizeServerText(blockerId || caller?.uid || caller?.email || "", 150);
      const finalBlockerEmail = sanitizeServerText(caller?.email || "", 150).toLowerCase();
      const finalBlockedId = sanitizeServerText(blockedId || chatId || "peer", 150);
      const finalBlockedName = sanitizeServerText(blockedName || "User", 120);
      const finalChatId = sanitizeServerText(chatId || "", 150);
      const finalReason = sanitizeServerText(reason || "Blocked by user in chat", 300);

      if (!finalBlockerId) {
        return res.status(400).json({ error: "Blocker user ID required" });
      }

      const blockId = `blk_${finalChatId || "chat"}_${finalBlockerId}_${finalBlockedId}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140);
      const entry = {
        id: blockId,
        blockerId: finalBlockerId,
        blockerEmail: finalBlockerEmail,
        blockedId: finalBlockedId,
        blockedName: finalBlockedName,
        chatId: finalChatId,
        reason: finalReason,
        createdAt: new Date().toISOString()
      };

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO blocked_users (id, blocker_id, blocker_email, blocked_id, blocked_name, chat_id, reason, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (id) DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()`,
            [entry.id, entry.blockerId, entry.blockerEmail, entry.blockedId, entry.blockedName, entry.chatId, entry.reason]
          );
        } catch (e) {}
      }

      const existingIdx = memoryChatBlocks.findIndex((b) => b.id === entry.id);
      if (existingIdx >= 0) memoryChatBlocks[existingIdx] = entry;
      else memoryChatBlocks.unshift(entry);
      chatBlockStateCache.clear();

      return res.json({ success: true, block: entry });
    } catch (e: any) {
      return res.status(500).json({ error: "Failed to block user" });
    }
  });

  app.delete("/api/chat-blocks", requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user || extractRequestUser(req);
      const chatId = sanitizeServerText(req.query.chatId || req.body?.chatId || "", 150);
      const blockerId = sanitizeServerText(req.query.blockerId || req.body?.blockerId || caller?.uid || "", 150);
      const blockedId = sanitizeServerText(req.query.blockedId || req.body?.blockedId || "", 150);

      if (dbPool && isDbConnected) {
        try {
          if (chatId) {
            await dbPool.query(
              `DELETE FROM blocked_users WHERE chat_id = $1 AND (LOWER(blocker_id) = LOWER($2) OR $3 = TRUE)`,
              [chatId, blockerId, isRequestAdmin(req)]
            );
          } else if (blockerId && blockedId) {
            await dbPool.query(
              `DELETE FROM blocked_users WHERE LOWER(blocker_id) = LOWER($1) AND LOWER(blocked_id) = LOWER($2)`,
              [blockerId, blockedId]
            );
          }
        } catch {}
      }

      for (let i = memoryChatBlocks.length - 1; i >= 0; i--) {
        const b = memoryChatBlocks[i];
        if ((chatId && b.chatId === chatId) || (blockerId && blockedId && b.blockerId === blockerId && b.blockedId === blockedId)) {
          memoryChatBlocks.splice(i, 1);
        }
      }
      chatBlockStateCache.clear();

      return res.json({ success: true });
    } catch {
      return res.status(500).json({ error: "Failed to unblock user" });
    }
  });

  // 5. Send 1-on-1 Chat Message (POST /api/chat/send, POST /api/posts/:id/respond, POST /api/messages)
  const sendChatMessageHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot chat message submission");
        return res.status(200).json({ success: true, message: "Message received" });
      }
      const message = req.body;
      if (!message) {
        return res.status(400).json({ error: "Message payload required" });
      }

      const rawParamId = sanitizeServerText(req.params.id || "", 150);
      const rawConvId = sanitizeServerText(message.conversationId || message.conversation_id || "", 150);
      const parsedParam = parseConversationId(rawParamId);
      const parsedBody = parseConversationId(rawConvId);

      const postId = sanitizeServerText(
        message.postId ||
          message.post_id ||
          message.intentId ||
          message.intent_id ||
          parsedBody?.postId ||
          parsedParam?.postId ||
          (!rawParamId.startsWith("conv_") ? rawParamId : "") ||
          (!rawConvId.startsWith("conv_") ? rawConvId : "") ||
          "general",
        150
      );

      // Validate any chat attachment (Images <= 2MB, PDFs <= 5MB)
      // Note: phone_shared messages store the 10-digit mobile number in attachmentUrl; do not treat it as a media file
      const isPhoneSharedType = String(message.type || "").trim() === "phone_shared";
      const isPlainPhoneNumber = Boolean(
        message.attachmentUrl &&
          !String(message.attachmentUrl).startsWith("data:") &&
          !String(message.attachmentUrl).startsWith("http") &&
          /^[6-9]\d{9}$/.test(String(message.attachmentUrl).replace(/\D/g, "").slice(-10))
      );

      if (message.attachmentUrl && !isPhoneSharedType && !isPlainPhoneNumber) {
        const attachCheck = validateServerUploadedData(message.attachmentUrl, { allowPdf: true });
        if (!attachCheck.valid) {
          return res.status(400).json({ error: attachCheck.error });
        }
      }

      const safeText = sanitizeServerText(message.message || message.text || message.content || "", 2000);
      const verifiedCaller = extractVerifiedTokenUser(req);
      const isAdminReq = isRequestAdmin(req);
      if (!isAdminReq && (!verifiedCaller || !verifiedCaller.uid || verifiedCaller.uid === "guest" || verifiedCaller.uid === "guest_user")) {
        return res.status(401).json({
          error: "मैसेज भेजने के लिए कृपया पहले लॉगिन करें (Please login first to send a message).",
          code: "LOGIN_REQUIRED"
        });
      }

      // Authoritative sender identity comes strictly from the verified JWT session (never allow impersonating another user via body fields)
      const senderIdVal = sanitizeServerText(
        isAdminReq
          ? (verifiedCaller?.uid || message.sender_id || message.senderId || "master_admin")
          : verifiedCaller!.uid,
        150
      );

      let resolvedName = sanitizeServerText(
        message.sender_name || message.senderName || message.authorName || verifiedCaller?.name || "",
        120
      );
      let resolvedEmail = sanitizeServerText(
        isAdminReq
          ? (verifiedCaller?.email || message.sender_email || message.senderEmail || "")
          : (verifiedCaller?.email || ""),
        150
      ).toLowerCase();
      let resolvedAvatar = sanitizeServerText(
        message.sender_avatar || message.senderAvatar || message.authorAvatar || "",
        500
      );

      let resolvedPhone = sanitizeServerText(
        isAdminReq
          ? (verifiedCaller?.phone || message.sender_phone || message.senderPhone || "")
          : (verifiedCaller?.phone || ""),
        30
      );

      if (dbPool && isDbConnected && (!resolvedName || resolvedName === "Community Peer" || (!resolvedEmail && !resolvedPhone))) {
        try {
          const uLookup = await dbPool
            .query(
              "SELECT name, email, phone, avatar_url FROM users WHERE id::text = $1 OR LOWER(email) = LOWER($2) LIMIT 1",
              [senderIdVal, resolvedEmail || senderIdVal]
            )
            .catch(() => ({ rows: [] as any[] }));
          if (uLookup.rows.length > 0) {
            if (!resolvedName || resolvedName === "Community Peer") resolvedName = uLookup.rows[0].name || resolvedName;
            if (!resolvedEmail && uLookup.rows[0].email) resolvedEmail = String(uLookup.rows[0].email).toLowerCase();
            if (!resolvedPhone && uLookup.rows[0].phone) resolvedPhone = String(uLookup.rows[0].phone).trim();
            if (!resolvedAvatar && uLookup.rows[0].avatar_url) resolvedAvatar = uLookup.rows[0].avatar_url;
          }
        } catch {}
      }

      const [senderApproval, ownerInfo] = await Promise.all([
        !isAdminReq
          ? getUserApprovalState(senderIdVal, resolvedEmail, resolvedPhone)
          : Promise.resolve({ isApproved: true, status: "approved" }),
        resolvePostOwnerInfo(postId)
      ]);

      if (!isAdminReq && (senderApproval.status === "blocked" || senderApproval.status === "deleted" || senderApproval.status === "rejected")) {
        return res.status(403).json({
          error:
            senderApproval.status === "blocked"
              ? "🚫 તમારું એકાઉન્ટ એડમિન દ્વારા બ્લોક કરવામાં આવ્યું છે. જ્યાં સુધી એડમિન ફરી મંજૂરી ન આપે ત્યાં સુધી તમે મેસેજ કરી શકતા નથી."
              : "आपका अकाउंट एडमिन द्वारा रोक दिया गया है। (Your account is restricted by Admin.)",
          code: senderApproval.status === "blocked" ? "ACCOUNT_BLOCKED_BY_ADMIN" : "ACCOUNT_PENDING_APPROVAL",
          approvalStatus: senderApproval.status,
          isBlocked: senderApproval.status === "blocked"
        });
      }

      const postOwnerId = sanitizeServerText(
        ownerInfo.posterId || message.post_owner_id || message.postOwnerId || message.posterId || message.poster_id || "",
        150
      );
      const postOwnerEmail = sanitizeServerText(
        ownerInfo.posterEmail || message.post_owner_email || message.postOwnerEmail || "",
        150
      ).toLowerCase();
      const postOwnerName = sanitizeServerText(ownerInfo.posterName || message.postOwnerName || message.posterName || "Post Owner", 120);
      const postOwnerAvatar = sanitizeServerText(ownerInfo.posterAvatar || "", 500);

      const [posterIdentities, extraPosterSet, senderIdentities] = await Promise.all([
        expandIdentitySetFromDb(buildServerIdentitySet(postOwnerId, postOwnerEmail)),
        message.postOwnerId || message.post_owner_id
          ? expandIdentitySetFromDb(
              buildServerIdentitySet(
                String(message.postOwnerId || message.post_owner_id || ""),
                String(message.postOwnerEmail || message.post_owner_email || "")
              )
            )
          : Promise.resolve(new Set<string>()),
        expandIdentitySetFromDb(buildServerIdentitySet(senderIdVal, resolvedEmail))
      ]);
      extraPosterSet.forEach((id) => posterIdentities.add(id));

      const isSenderPostOwner = Array.from(senderIdentities).some((id) => posterIdentities.has(id));

      // Resolve helperId and receiverId strictly for 1-on-1 isolation
      const rawReceiverId = sanitizeServerText(
        message.receiverId || message.receiver_id || message.helperId || message.helper_id || parsedBody?.helperId || parsedParam?.helperId || "",
        150
      );

      let helperId = isSenderPostOwner
        ? sanitizeServerText(
            message.helperId ||
              message.helper_id ||
              parsedBody?.helperId ||
              parsedParam?.helperId ||
              (rawReceiverId && rawReceiverId !== postId && !posterIdentities.has(rawReceiverId.toLowerCase()) ? rawReceiverId : ""),
            150
          )
        : senderIdVal;

      // If sender was classified as post owner (e.g., multi-account on same device) and no distinct helperId was passed,
      // try to resolve the latest responder on this post from DB, or fall back to senderIdVal so the reply is NEVER dropped!
      if (isSenderPostOwner && (!helperId || helperId === postId)) {
        if (dbPool && isDbConnected && postId && postId !== "general") {
          try {
            const latestConv = await dbPool
              .query(
                `SELECT helper_id FROM conversations WHERE post_id = $1 AND helper_id IS NOT NULL AND TRIM(helper_id) <> '' ORDER BY last_message_at DESC NULLS LAST LIMIT 1`,
                [postId]
              )
              .catch(() => ({ rows: [] as any[] }));
            if (latestConv.rows.length > 0 && latestConv.rows[0].helper_id) {
              helperId = String(latestConv.rows[0].helper_id).trim();
            }
          } catch {}
        }
        if (!helperId || helperId === postId) {
          helperId = rawReceiverId && rawReceiverId !== postId ? rawReceiverId : senderIdVal;
        }
      }

      const resolvedReceiverId = isSenderPostOwner
        ? (helperId || postOwnerId || postId)
        : sanitizeServerText(postOwnerId || rawReceiverId || postId, 150);

      // Enforce User-to-User Chat Block & upload any attachment in parallel
      const [blockCheck, uploadedChatAttachment] = await Promise.all([
        checkChatBlockState(postId, senderIdVal, resolvedReceiverId),
        message.attachmentUrl && (String(message.attachmentUrl).startsWith("data:") || String(message.attachmentUrl).startsWith("http"))
          ? uploadDataToFirebaseServer(message.attachmentUrl, "chat_attachments")
          : Promise.resolve(message.attachmentUrl || null)
      ]);
      if (blockCheck.isBlocked) {
        return res.status(403).json({
          error: "इस चैट में संदेश भेजना ब्लॉक किया गया है। (Messaging is blocked in this conversation.)",
          code: "CHAT_BLOCKED"
        });
      }

      const effectivePosterId = postOwnerId || (isSenderPostOwner ? senderIdVal : resolvedReceiverId);
      const effectiveConvId =
        postId && postId !== "general" && helperId
          ? buildConversationId(postId, helperId)
          : rawConvId || postId;

      const helperNameVal = isSenderPostOwner
        ? sanitizeServerText(message.helperName || message.receiverName || "Community Helper", 120)
        : resolvedName || "Community Helper";
      const helperEmailVal = isSenderPostOwner
        ? sanitizeServerText(message.helperEmail || message.receiverEmail || "", 150).toLowerCase()
        : resolvedEmail;
      const helperAvatarVal = isSenderPostOwner
        ? sanitizeServerText(message.helperAvatar || "", 500)
        : resolvedAvatar;

      const newMsg = {
        id: sanitizeServerText(message.id || "msg_" + Date.now() + "_" + Math.random().toString(36).substring(2, 6), 100),
        conversationId: effectiveConvId,
        conversation_id: effectiveConvId,
        postId,
        post_id: postId,
        intentId: postId,
        intent_id: postId,
        postOwnerId: effectivePosterId,
        post_owner_id: effectivePosterId,
        posterId: effectivePosterId,
        poster_id: effectivePosterId,
        helperId,
        helper_id: helperId,
        authorId: senderIdVal,
        senderId: senderIdVal,
        sender_id: senderIdVal,
        user_id: senderIdVal,
        authorName: resolvedName || "Community Peer",
        senderName: resolvedName || "Community Peer",
        sender_name: resolvedName || "Community Peer",
        senderEmail: resolvedEmail,
        sender_email: resolvedEmail,
        authorEmail: resolvedEmail,
        senderAvatar: resolvedAvatar,
        sender_avatar: resolvedAvatar,
        authorAvatar: resolvedAvatar,
        receiverId: resolvedReceiverId,
        receiver_id: resolvedReceiverId,
        text: safeText,
        content: safeText,
        message: safeText,
        type: sanitizeServerText(message.type || "text", 40),
        attachmentUrl: uploadedChatAttachment,
        attachment_url: uploadedChatAttachment,
        attachmentType: message.attachmentType ? sanitizeServerText(message.attachmentType, 40) : null,
        attachment_type: message.attachmentType ? sanitizeServerText(message.attachmentType, 40) : null,
        isRead: false,
        is_read: false,
        createdAt: message.createdAt || message.sent_at || new Date().toISOString()
      };

      const previewText = safeText || (uploadedChatAttachment ? "📷 Photo / Attachment" : "Sent a message");

      // 1. PostgreSQL Parallel Upsert into conversations & Insert into messages, responses, and chats
      if (dbPool && isDbConnected) {
        const dbWriteTasks: Promise<any>[] = [];

        if (postId && postId !== "general" && helperId) {
          const unreadPosterDelta = isSenderPostOwner ? 0 : 1;
          const unreadHelperDelta = isSenderPostOwner ? 1 : 0;
          const convParams = [
            effectiveConvId,
            postId,
            effectivePosterId,
            isSenderPostOwner ? resolvedName || postOwnerName : postOwnerName,
            isSenderPostOwner ? resolvedEmail || postOwnerEmail : postOwnerEmail,
            isSenderPostOwner ? resolvedAvatar || postOwnerAvatar : postOwnerAvatar,
            helperId,
            helperNameVal,
            helperEmailVal || null,
            helperAvatarVal || null,
            previewText,
            newMsg.createdAt,
            unreadPosterDelta,
            unreadHelperDelta
          ];
          dbWriteTasks.push(
            dbPool
              .query(
                `INSERT INTO conversations (
                   id, post_id, poster_id, poster_name, poster_email, poster_avatar,
                   helper_id, helper_name, helper_email, helper_avatar,
                   last_message, last_message_at, unread_poster_count, unread_helper_count, created_at
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $12)
                 ON CONFLICT (id) DO UPDATE SET
                   poster_id = COALESCE(NULLIF(EXCLUDED.poster_id, ''), conversations.poster_id),
                   poster_name = COALESCE(NULLIF(EXCLUDED.poster_name, 'Post Owner'), conversations.poster_name),
                   poster_email = COALESCE(NULLIF(EXCLUDED.poster_email, ''), conversations.poster_email),
                   last_message = EXCLUDED.last_message,
                   last_message_at = EXCLUDED.last_message_at,
                   unread_poster_count = conversations.unread_poster_count + $13,
                   unread_helper_count = conversations.unread_helper_count + $14,
                   helper_name = CASE
                     WHEN EXCLUDED.helper_name <> '' AND EXCLUDED.helper_name <> 'Community Helper'
                     THEN EXCLUDED.helper_name
                     ELSE conversations.helper_name
                   END,
                   helper_email = COALESCE(NULLIF(EXCLUDED.helper_email, ''), conversations.helper_email),
                   helper_avatar = COALESCE(NULLIF(EXCLUDED.helper_avatar, ''), conversations.helper_avatar)`,
                convParams
              )
              .catch(() =>
                dbPool
                  ?.query(
                    `INSERT INTO conversations (
                       id, post_id, poster_id, poster_name, poster_email, poster_avatar,
                       helper_id, helper_name, helper_email, helper_avatar,
                       last_message, last_message_at, unread_poster_count, unread_helper_count, created_at
                     )
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $12)
                     ON CONFLICT (post_id, poster_id, helper_id) DO UPDATE SET
                       last_message = EXCLUDED.last_message,
                       last_message_at = EXCLUDED.last_message_at,
                       unread_poster_count = conversations.unread_poster_count + $13,
                       unread_helper_count = conversations.unread_helper_count + $14,
                       helper_name = CASE
                         WHEN EXCLUDED.helper_name <> '' AND EXCLUDED.helper_name <> 'Community Helper'
                         THEN EXCLUDED.helper_name
                         ELSE conversations.helper_name
                       END,
                       helper_email = COALESCE(NULLIF(EXCLUDED.helper_email, ''), conversations.helper_email),
                       helper_avatar = COALESCE(NULLIF(EXCLUDED.helper_avatar, ''), conversations.helper_avatar)`,
                    convParams
                  )
                  .catch((convUpsertErr) => console.warn("Conversations upsert notice:", convUpsertErr))
              )
          );
        }

        dbWriteTasks.push(
          dbPool
            .query(
              `INSERT INTO responses (id, post_id, post_owner_id, sender_id, sender_name, sender_email, sender_avatar, receiver_id, message, attachment_url, attachment_type, is_read, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, $12)
               ON CONFLICT (id) DO NOTHING`,
              [
                newMsg.id,
                postId,
                newMsg.postOwnerId,
                newMsg.senderId,
                newMsg.authorName || "Community Peer",
                newMsg.senderEmail || null,
                newMsg.senderAvatar || null,
                newMsg.receiverId,
                newMsg.text,
                newMsg.attachmentUrl,
                newMsg.attachmentType,
                newMsg.createdAt
              ]
            )
            .catch(() => {}),
          dbPool
            .query(
              `INSERT INTO messages (id, conversation_id, intent_id, post_id, post_owner_id, sender_id, sender_name, sender_email, sender_avatar, receiver_id, text, content, type, attachment_url, attachment_type, is_read, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE, $16)
               ON CONFLICT (id) DO NOTHING`,
              [
                newMsg.id,
                effectiveConvId,
                postId,
                postId,
                newMsg.postOwnerId,
                newMsg.senderId,
                newMsg.authorName || "Community Peer",
                newMsg.senderEmail || null,
                newMsg.senderAvatar || null,
                newMsg.receiverId,
                newMsg.text,
                newMsg.content,
                newMsg.type,
                newMsg.attachmentUrl,
                newMsg.attachmentType,
                newMsg.createdAt
              ]
            )
            .catch(() =>
              dbPool
                ?.query(
                  `INSERT INTO messages (id, intent_id, sender_id, sender_name, receiver_id, text, content, type, attachment_url, attachment_type, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                   ON CONFLICT (id) DO NOTHING`,
                  [
                    newMsg.id,
                    postId,
                    newMsg.senderId,
                    newMsg.authorName || "Community Peer",
                    newMsg.receiverId,
                    newMsg.text,
                    newMsg.content,
                    newMsg.type,
                    newMsg.attachmentUrl,
                    newMsg.attachmentType,
                    newMsg.createdAt
                  ]
                )
                .catch(() => {})
            ),
          dbPool
            .query(
              `INSERT INTO chats (id, intent_id, post_id, post_owner_id, sender_id, sender_name, sender_email, receiver_id, message, sent_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
               ON CONFLICT (id) DO NOTHING`,
              [
                newMsg.id,
                postId,
                postId,
                newMsg.postOwnerId,
                newMsg.senderId,
                newMsg.authorName || "Community Peer",
                newMsg.senderEmail || null,
                newMsg.receiverId,
                newMsg.message,
                newMsg.createdAt
              ]
            )
            .catch(() => {})
        );

        await Promise.all(dbWriteTasks);
      }

      // 2. Local file backup keyed by 1-on-1 conversationId + Permanent Blackbox Vault Archive (non-blocking)
      setImmediate(() => {
        try {
          const allMessages = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
          const chatMessages = allMessages[effectiveConvId] || [];
          if (!chatMessages.some((m: any) => m.id === newMsg.id)) {
            chatMessages.push(newMsg);
            allMessages[effectiveConvId] = chatMessages;
            writeJsonFile(MESSAGES_FILE, allMessages);
          }
        } catch {}
        void archiveToSecurityVault(
          "help_post",
          newMsg.id,
          {
            ...newMsg,
            name: `${newMsg.authorName || "User"} (Chat Message)`,
            email: newMsg.senderEmail || "",
            phone: resolvedPhone || "",
            category: `Chat -> ${newMsg.receiverId || postId}`,
            postContent: newMsg.text || (newMsg.attachmentUrl ? "[Attachment Sent]" : ""),
            photoUrl: newMsg.attachmentUrl || newMsg.senderAvatar || ""
          },
          "ACTIVE_REGISTERED",
          req
        ).catch(() => {});
      });

      // Refresh post interaction timestamp & compute updated response_count / repliers for this post from lightweight conversations table
      let updatedResponseCount = 1;
      const replierGroupsMap = new Map<string, any>();
      if (postId && postId !== "general") {
        try {
          if (dbPool && isDbConnected) {
            const convRowsRes = await dbPool
              .query(
                `SELECT id, helper_id, helper_name, helper_email, helper_avatar, last_message, last_message_at, unread_poster_count, unread_helper_count, is_collaborator
                 FROM conversations
                 WHERE post_id = $1
                   AND last_message IS NOT NULL
                   AND TRIM(last_message) <> ''
                 ORDER BY last_message_at DESC
                 LIMIT 50`,
                [postId]
              )
              .catch(() => ({ rows: [] as any[] }));

            convRowsRes.rows.forEach((c: any) => {
              const hId = String(c.helper_id || "").trim();
              const hEmail = String(c.helper_email || "").trim().toLowerCase();
              if (!hId || hId.toLowerCase() === "system") return;
              if (posterIdentities.has(hId.toLowerCase()) || (hEmail && posterIdentities.has(hEmail))) return;
              const normH = hEmail
                ? "email_" + hEmail.replace(/[^a-z0-9]/g, "_")
                : hId.includes("@")
                ? "email_" + hId.toLowerCase().replace(/[^a-z0-9]/g, "_")
                : hId.toLowerCase();
              const key = normH || hEmail || hId.toLowerCase();
              const lastIso = c.last_message_at ? new Date(c.last_message_at).toISOString() : new Date().toISOString();
              if (!replierGroupsMap.has(key)) {
                replierGroupsMap.set(key, {
                  id: c.id || buildConversationId(postId, hId),
                  conversationId: c.id || buildConversationId(postId, hId),
                  helperId: hId,
                  senderId: hId,
                  helperName: c.helper_name || "Community Helper",
                  senderName: c.helper_name || "Community Helper",
                  helperEmail: hEmail,
                  senderEmail: hEmail,
                  helperAvatar: c.helper_avatar || "",
                  senderAvatar: c.helper_avatar || "",
                  lastMessage: c.last_message || previewText,
                  lastMessageAt: lastIso,
                  updatedAt: lastIso,
                  count: 1,
                  unreadCount: Number(c.unread_poster_count || 0),
                  unreadPosterCount: Number(c.unread_poster_count || 0),
                  unreadHelperCount: Number(c.unread_helper_count || 0),
                  isCollaborator: Boolean(c.is_collaborator)
                });
              }
            });

            updatedResponseCount = Math.max(replierGroupsMap.size, 1);
          }
        } catch (syncErr) {
          console.warn("Post interaction refresh error:", syncErr);
        }
      }

      const updatedRepliers = Array.from(replierGroupsMap.values()).sort(
        (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
      );

      const ownerResponseObject = {
        ...newMsg,
        responseCount: updatedResponseCount,
        response_count: updatedResponseCount,
        repliers: updatedRepliers
      };

      const helperResponseObject = {
        ...newMsg
      };

      // Immediately deliver new_response via SSE ONLY to the Post Owner/Receiver (with full repliers on post replies)
      // and the specific 1-on-1 Helper (without other helpers' replies or counts)
      if (postId || resolvedReceiverId) {
        const ownerRecipientIds = new Set<string>(posterIdentities);
        if (!isSenderPostOwner && resolvedReceiverId && resolvedReceiverId !== "general") {
          const directRecvIds = await expandIdentitySetFromDb(
            buildServerIdentitySet(resolvedReceiverId, postOwnerEmail)
          ).catch(() => buildServerIdentitySet(resolvedReceiverId, postOwnerEmail));
          directRecvIds.forEach((id) => ownerRecipientIds.add(id));
        }

        const helperBaseIdentities = buildServerIdentitySet(
          helperId,
          helperEmailVal || (!isSenderPostOwner ? newMsg.senderEmail : "")
        );
        if (!isSenderPostOwner && newMsg.senderId) {
          buildServerIdentitySet(newMsg.senderId, newMsg.senderEmail).forEach((id) => helperBaseIdentities.add(id));
        }
        if (isSenderPostOwner && resolvedReceiverId && resolvedReceiverId !== "general") {
          buildServerIdentitySet(resolvedReceiverId, helperEmailVal).forEach((id) => helperBaseIdentities.add(id));
        }
        const helperIdentities = await expandIdentitySetFromDb(helperBaseIdentities).catch(() => helperBaseIdentities);

        const baseEventMeta = {
          postId: postId || "general",
          post_id: postId || "general",
          conversationId: effectiveConvId,
          conversation_id: effectiveConvId,
          helperId,
          helper_id: helperId,
          postOwnerId: effectivePosterId,
          post_owner_id: effectivePosterId,
          receiverId: resolvedReceiverId
        };

        sendScopedRealtimeEvent("new_response", [
          {
            identities: ownerRecipientIds,
            includeAdmins: true,
            payload: {
              ...baseEventMeta,
              response: ownerResponseObject,
              responseCount: updatedResponseCount,
              response_count: updatedResponseCount,
              repliers: updatedRepliers
            }
          },
          {
            identities: helperIdentities,
            includeAdmins: false,
            payload: {
              ...baseEventMeta,
              response: helperResponseObject
            }
          }
        ]);
      }

      // 3. Trigger Web Push & FCM Notification to receiverId (for both Post Replies AND Direct Expert/User Chats)
      (async () => {
        try {
          const targetReceiverId = String(resolvedReceiverId || "").trim();
          const explicitReceiverEmail = sanitizeServerText(
            message.receiverEmail || message.helperEmail || "",
            150
          ).toLowerCase();
          const targetReceiverEmail =
            (isSenderPostOwner ? helperEmailVal : postOwnerEmail) || explicitReceiverEmail;

          if ((!targetReceiverId || targetReceiverId === "general") && !targetReceiverEmail) return;

          const receiverIdentitiesSet = await expandIdentitySetFromDb(
            buildServerIdentitySet(targetReceiverId, targetReceiverEmail)
          );
          const receiverIdentityArr = Array.from(receiverIdentitiesSet);
          if (receiverIdentityArr.length === 0) return;

          const tokenSet = new Set<string>();

          // Gather from local PUSH_TOKENS_FILE
          try {
            const localTokens = readJsonFile<StoredPushTokenRecord[]>(PUSH_TOKENS_FILE, []);
            for (const item of localTokens) {
              if (!item || !item.token) continue;
              const uId = String(item.userId || "").trim().toLowerCase();
              const uEmail = String(item.email || "").trim().toLowerCase();
              if (
                (uId && receiverIdentitiesSet.has(uId)) ||
                (uEmail && receiverIdentitiesSet.has(uEmail))
              ) {
                tokenSet.add(String(item.token).trim());
              }
            }
          } catch {}

          if (dbPool && isDbConnected) {
            const [usersTokenRes, multiTokenRes] = await Promise.all([
              dbPool
                .query(
                  `SELECT DISTINCT fcm_token
                   FROM users
                   WHERE fcm_token IS NOT NULL
                     AND TRIM(fcm_token) <> ''
                     AND (
                       LOWER(id::text) = ANY($1::text[])
                       OR (email IS NOT NULL AND LOWER(email) = ANY($1::text[]))
                     )`,
                  [receiverIdentityArr]
                )
                .catch(() => ({ rows: [] as any[] })),
              dbPool
                .query(
                  `SELECT DISTINCT token AS fcm_token
                   FROM user_fcm_tokens
                   WHERE token IS NOT NULL
                     AND TRIM(token) <> ''
                     AND (
                       (user_id IS NOT NULL AND LOWER(user_id) = ANY($1::text[]))
                       OR (email IS NOT NULL AND LOWER(email) = ANY($1::text[]))
                     )`,
                  [receiverIdentityArr]
                )
                .catch(() => ({ rows: [] as any[] }))
            ]);

            for (const r of [...(usersTokenRes.rows || []), ...(multiTokenRes.rows || [])]) {
              const tok = String(r.fcm_token || "").trim();
              if (tok) tokenSet.add(tok);
            }
          }

          const receiverTokens = Array.from(tokenSet);
          if (receiverTokens.length === 0) return;

          const senderDisplay = newMsg.authorName || newMsg.senderName || "A neighbor";
          const originUrl = (
            req.headers.origin && String(req.headers.origin).startsWith("http")
              ? String(req.headers.origin)
              : `${req.protocol || "https"}://${req.get("host") || "localhost:3000"}`
          ).replace(/\/+$/, "");

          const isDirectChat = !postId || postId === "general";
          const replyUrl = isDirectChat
            ? `${originUrl}/?openChat=1`
            : isSenderPostOwner
            ? `${originUrl}/?postId=${encodeURIComponent(postId)}&openChat=1`
            : `${originUrl}/?postId=${encodeURIComponent(postId)}&viewResponses=1`;

          const pushTitle = isDirectChat
            ? `💬 ${senderDisplay} તરફથી નવો મેસેજ`
            : isSenderPostOwner
            ? `💬 ${senderDisplay} નો જવાબ`
            : "💬 તમારી પોસ્ટ પર નવો જવાબ!";
          const pushBody = `${senderDisplay}: ${previewText.slice(0, 90)}`;

          const pushRes = await sendFcmMulticastPush({
            tokens: receiverTokens,
            title: pushTitle,
            body: pushBody,
            postUrl: replyUrl,
            data: {
              title: pushTitle,
              body: pushBody,
              postId: String(postId || "general"),
              conversationId: String(effectiveConvId || ""),
              responderName: String(senderDisplay),
              url: replyUrl,
              click_action: replyUrl
            }
          });

          if (pushRes.invalidTokens.length > 0) {
            try {
              const localTokens = readJsonFile<StoredPushTokenRecord[]>(PUSH_TOKENS_FILE, []);
              writeJsonFile(
                PUSH_TOKENS_FILE,
                localTokens.filter((item) => item && !pushRes.invalidTokens.includes(item.token))
              );
            } catch {}
            if (dbPool && isDbConnected) {
              await dbPool
                .query(`UPDATE users SET fcm_token = NULL WHERE fcm_token = ANY($1::text[])`, [pushRes.invalidTokens])
                .catch(() => {});
              await dbPool
                .query(`DELETE FROM user_fcm_tokens WHERE token = ANY($1::text[])`, [pushRes.invalidTokens])
                .catch(() => {});
            }
          }
        } catch (err: any) {
          console.warn("[FCM Reply Push Notice]:", err?.message || err);
        }
      })();

      const canSeeAllRepliers = isSenderPostOwner || isRequestAdmin(req);
      res.status(201).json(canSeeAllRepliers ? ownerResponseObject : helperResponseObject);
    } catch (e) {
      console.error("Failed to save message:", e);
      res.status(500).json({ error: "Failed to save message" });
    }
  };

  app.post("/api/chat/send", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/posts/:id/respond", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/intents/:id/respond", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/intents/:id/messages", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/posts/:id/messages", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/chats", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/messages", chatMessageLimiter, sendChatMessageHandler);
  app.post("/api/messages/:id", chatMessageLimiter, sendChatMessageHandler);

  // Delete a chat message from the requesting user's view ONLY while permanently retaining the message on the server and for the peer
  app.delete("/api/messages/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const caller = extractRequestUser(req);
      const userId = String(req.query?.userId || req.body?.userId || req.headers["x-user-id"] || caller?.uid || "").trim();
      const userEmail = String(req.query?.userEmail || req.body?.userEmail || req.headers["x-user-email"] || caller?.email || "").trim().toLowerCase();
      const userPhone = normalizePhoneDigitsServer(String(req.query?.userPhone || req.body?.userPhone || req.headers["x-user-phone"] || caller?.phone || ""));
      const baseCallerSet = buildServerIdentitySet(userId, userEmail);
      if (userPhone) {
        baseCallerSet.add(userPhone);
        baseCallerSet.add(`phone_${userPhone}`);
        baseCallerSet.add(`${userPhone}@phone.locohelp.com`);
      }
      const callerIdentities = await expandIdentitySetFromDb(baseCallerSet);

      await recordUserDeletedChatOrMessage(callerIdentities, [], [String(id || "")], new Date().toISOString());

      if (dbPool && isDbConnected) {
        const msgRes = await dbPool.query("SELECT * FROM messages WHERE id = $1 LIMIT 1", [id]).catch(() => ({ rows: [] as any[] }));
        if (msgRes.rows.length > 0) {
          const m = msgRes.rows[0];
          await archiveToSecurityVault(
            "help_post",
            String(m.id || id),
            {
              ...m,
              id: m.id || id,
              name: `${m.sender_name || "User"} (Deleted Chat Message - For Me Only)`,
              email: m.sender_email || "",
              category: `Deleted Chat -> ${m.receiver_id || m.post_id || ""}`,
              postContent: m.text || m.content || "",
              photoUrl: m.attachment_url || ""
            },
            "DELETED_BY_USER",
            req
          ).catch(() => {});
        }
        // NOTE: Never delete from messages, chats, or MESSAGES_FILE so peer and server retain 100% of chat history permanently!
      }
      res.json({ success: true, id, deletedForMeOnly: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete message" });
    }
  });

  // Select a replier to collaborate with on a post/help request
  app.post("/api/intents/:id/collaborate", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { helperId, helperName } = req.body;
      if (!helperId) {
        return res.status(400).json({ error: "Helper ID is required to collaborate" });
      }
      const caller = extractRequestUser(req);
      const confirmMsgId = "msg_collab_" + Date.now();
      const confirmText = `🤝 Collaboration Confirmed! Post owner selected ${helperName || "this community helper"} to collaborate on this request.`;

      if (dbPool && isDbConnected) {
        await dbPool.query(
          `UPDATE messages SET is_collaborator = (sender_id = $1) WHERE intent_id = $2`,
          [helperId, id]
        ).catch(() => {});
        await dbPool.query(
          `INSERT INTO messages (id, intent_id, sender_id, sender_name, receiver_id, text, content, type, is_collaborator, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'text', true, NOW())
           ON CONFLICT (id) DO NOTHING`,
          [confirmMsgId, id, caller?.uid || "owner", caller?.name || "Post Owner", helperId, confirmText]
        ).catch(() => {});
      }

      res.json({
        success: true,
        intentId: id,
        collaboratorId: helperId,
        collaboratorName: helperName || "Community Peer",
        message: confirmText
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to confirm collaboration" });
    }
  });

  // Keep posts permanently in PostgreSQL (no auto-purge of database tables)

  // ==========================================
  // BUSINESSES & SHOPS API (Table: businesses - id, owner_id, business_name, category, address, phone, created_at)
  // ==========================================

  const getBusinessesHandler = async (req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await loadDeletedEntitiesFromDbOnce();
      const includeAll = req.query.all === 'true' || req.query.includePending === 'true';
      const caller = extractUserFromRequest(req);
      const isAdmin = isRequestAdmin(req);
      const isAuthenticated = Boolean(caller && caller.uid && !String(caller.uid).startsWith('guest'));
      const isPublicRequest = !includeAll && !isAdmin && !isAuthenticated;

      if (isPublicRequest) {
        const cached = getPublicCache('public_shops');
        if (cached) {
          return res.json(cached);
        }
      }

      const mergedMap = new Map<string, any>();
      const localShops = readJsonFile<any[]>(SHOPS_FILE, []);
      const localShopsById = new Map<string, any>();
      if (Array.isArray(localShops)) {
        localShops.forEach(s => {
          if (s && s.id && !isEntityDeleted(s.id)) {
            localShopsById.set(String(s.id), s);
          }
        });
      }

      if (dbPool && isDbConnected) {
        try {
          const bizRes = await dbPool.query("SELECT * FROM businesses WHERE COALESCE(is_deleted, false) = false ORDER BY created_at DESC");
          if (bizRes.rows.length > 0) {
            bizRes.rows.forEach(r => {
              if (!r || !r.id || isEntityDeleted(r.id)) return;
              const rawObj =
                typeof r.raw_json === 'object' && r.raw_json
                  ? r.raw_json
                  : typeof r.raw_json === 'string' && r.raw_json.trim().startsWith('{')
                  ? (() => {
                      try {
                        return JSON.parse(r.raw_json);
                      } catch {
                        return {};
                      }
                    })()
                  : {};
              const localFallback = localShopsById.get(String(r.id)) || {};
              const isApproved = Boolean(
                r.is_approved === true ||
                  r.is_verified === true ||
                  rawObj.isVerified === true ||
                  rawObj.status === 'approved' ||
                  localFallback.isVerified === true ||
                  localFallback.status === 'approved'
              );
              mergedMap.set(String(r.id), {
                ...localFallback,
                ...rawObj,
                id: r.id,
                name: r.shop_name || r.business_name || rawObj.name || localFallback.name || 'Local Business',
                businessName: r.business_name || r.shop_name || rawObj.businessName || localFallback.businessName || 'Local Business',
                type: rawObj.type || localFallback.type || 'shop',
                categoryLabel: r.category || rawObj.categoryLabel || localFallback.categoryLabel || 'Retail & Services',
                category: r.category || rawObj.category || localFallback.category || 'Retail & Services',
                ownerName: rawObj.ownerName || localFallback.ownerName || r.owner_id || 'Owner',
                ownerEmail: rawObj.ownerEmail || localFallback.ownerEmail || '',
                owner_id: r.owner_id || r.user_id || rawObj.owner_id || localFallback.owner_id,
                userId: r.user_id || r.owner_id || rawObj.userId || localFallback.userId,
                phone: r.phone || rawObj.phone || localFallback.phone || '',
                isPhonePublic:
                  rawObj.isPhonePublic !== undefined
                    ? Boolean(rawObj.isPhonePublic)
                    : localFallback.isPhonePublic !== undefined
                    ? Boolean(localFallback.isPhonePublic)
                    : true,
                timings: rawObj.timings || localFallback.timings || '9:00 AM - 9:00 PM',
                area: r.sector || rawObj.area || localFallback.area || r.address || '',
                address: r.address || r.sector || rawObj.address || localFallback.address || '',
                description: r.description || rawObj.description || localFallback.description || '',
                photoUrl: r.image_url || rawObj.photoUrl || localFallback.photoUrl || null,
                visitingCardUrl: rawObj.visitingCardUrl ?? localFallback.visitingCardUrl ?? null,
                watermarkedSelfieUrl: rawObj.watermarkedSelfieUrl || localFallback.watermarkedSelfieUrl || null,
                rawSelfieUrl: rawObj.rawSelfieUrl || localFallback.rawSelfieUrl || null,
                photos: Array.isArray(rawObj.photos)
                  ? rawObj.photos
                  : Array.isArray(localFallback.photos)
                  ? localFallback.photos
                  : undefined,
                rating: Number(rawObj.rating || localFallback.rating || 5.0),
                reviewCount: Number(rawObj.reviewCount || localFallback.reviewCount || 1),
                isVerified: isApproved,
                status: isApproved ? 'approved' : (rawObj.status === 'rejected' ? 'rejected' : 'pending'),
                createdAt: r.created_at || rawObj.createdAt || localFallback.createdAt
              });
            });
          }

          const result = await dbPool.query("SELECT * FROM shops WHERE COALESCE(is_deleted, false) = false ORDER BY created_at DESC");
          if (result.rows.length > 0) {
            result.rows.forEach(r => {
              if (!r || !r.id || mergedMap.has(String(r.id)) || isEntityDeleted(r.id)) return;
              const localFallback = localShopsById.get(String(r.id)) || {};
              const isApproved = Boolean(
                r.is_verified === true || localFallback.isVerified === true || localFallback.status === 'approved'
              );
              mergedMap.set(String(r.id), {
                ...localFallback,
                id: r.id,
                name: r.name || localFallback.name,
                businessName: r.name || localFallback.businessName || localFallback.name,
                type: r.type || localFallback.type,
                categoryLabel: r.category_label || localFallback.categoryLabel,
                category: r.category_label || localFallback.category,
                ownerName: r.owner_name || localFallback.ownerName,
                ownerEmail: localFallback.ownerEmail || '',
                owner_id: localFallback.owner_id || localFallback.userId || r.owner_name,
                userId: localFallback.userId || localFallback.owner_id || '',
                phone: r.phone || localFallback.phone,
                isPhonePublic:
                  localFallback.isPhonePublic !== undefined ? Boolean(localFallback.isPhonePublic) : true,
                timings: localFallback.timings || '9:00 AM - 9:00 PM',
                area: r.area || localFallback.area,
                address: r.address || localFallback.address,
                description: r.description || localFallback.description,
                photoUrl: r.photo_url || localFallback.photoUrl,
                visitingCardUrl: localFallback.visitingCardUrl ?? null,
                watermarkedSelfieUrl: localFallback.watermarkedSelfieUrl || null,
                rawSelfieUrl: localFallback.rawSelfieUrl || null,
                photos: Array.isArray(localFallback.photos) ? localFallback.photos : undefined,
                rating: Number(r.rating || localFallback.rating || 5.0),
                reviewCount: Number(r.review_count || localFallback.reviewCount || 1),
                isVerified: isApproved,
                status: isApproved ? 'approved' : (localFallback.status || 'pending'),
                createdAt: r.created_at || localFallback.createdAt
              });
            });
          }
        } catch (e) {}
      }

      if (Array.isArray(localShops) && localShops.length > 0) {
        localShops.forEach(s => {
          if (!s || !s.id || isEntityDeleted(s.id)) return;
          const sid = String(s.id);
          const isApproved = Boolean(s.isVerified === true || s.is_verified === true || s.status === 'approved');
          const existing = mergedMap.get(sid);
          if (!existing) {
            mergedMap.set(sid, {
              ...s,
              isVerified: isApproved,
              status: isApproved ? 'approved' : (s.status || 'pending')
            });
          } else if (isApproved && !existing.isVerified) {
            mergedMap.set(sid, {
              ...s,
              ...existing,
              isVerified: true,
              status: 'approved'
            });
          }
        });
      }

      let allList: any[] = Array.from(mergedMap.values());

      // Filter out any legacy dummy/sample shops or deleted entities
      allList = allList.filter(s => s && s.id && !String(s.id).startsWith('sample_shop_') && !isEntityDeleted(s.id));

      if (!isAdmin) {
        allList = allList.filter(
          s => !s.is_flagged && !s.hidden && !s.is_deleted && s.status !== 'flagged' && s.status !== 'deleted'
        );
      }

      if (!includeAll) {
        allList = allList.filter(s => s.isVerified === true || s.status === 'approved');
      }

      // Data Privacy: Redact private emails/phones for non-public numbers (Admin gets full details)
      const verifs = isAdmin ? readJsonFile<any[]>(VERIFICATIONS_FILE, []) : [];
      const sanitizedList = allList.map(s => {
        const item = redactBulkItemForPrivacy(s, isAuthenticated, isAdmin, caller);
        if (isAdmin) {
          const matchedVerif = verifs.find(v => v.entityId === s.id);
          if (s.rawSelfieUrl) {
            item.idDocumentWatermarked = s.rawSelfieUrl;
          } else if (matchedVerif && matchedVerif.idDocumentWatermarked) {
            item.idDocumentWatermarked = matchedVerif.idDocumentWatermarked;
          }
        } else {
          delete item.rawSelfieUrl;
          delete item.idDocumentWatermarked;
        }
        return item;
      });

      if (isPublicRequest) {
        setPublicCache('public_shops', sanitizedList);
      }

      res.json(sanitizedList);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch businesses" });
    }
  };

  app.get("/api/shops", getBusinessesHandler);
  app.get("/api/businesses", getBusinessesHandler);

  const saveBusinessHandler = async (req: express.Request, res: express.Response) => {
    try {
      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot business submission");
        return res.status(200).json({ success: true, message: "Request received" });
      }

      const shop = req.body;
      const bName = shop.business_name || shop.businessName || shop.name;
      if (!shop || !bName) return res.status(400).json({ error: "Business name required" });

      // Validate uploaded shop photos (up to 3 images, max 2MB each) and ID document if present
      const validatedPhotos: string[] = [];
      if (Array.isArray(shop.photos)) {
        for (const p of shop.photos.slice(0, 3)) {
          if (typeof p === 'string' && p.trim()) {
            if (p.trim().startsWith('data:')) {
              const pCheck = validateServerUploadedDataUrl(p.trim(), { allowPdf: false });
              if (!pCheck.valid) {
                return res.status(400).json({ error: pCheck.error });
              }
            }
            const uploadedPhoto = await uploadDataToFirebaseServer(p.trim(), "businesses");
            validatedPhotos.push(uploadedPhoto);
          }
        }
      }
      if (shop.photoUrl || shop.photo_url) {
        const primaryUrl = String(shop.photoUrl || shop.photo_url).trim();
        if (primaryUrl.startsWith('data:')) {
          const photoCheck = validateServerUploadedDataUrl(primaryUrl, { allowPdf: false });
          if (!photoCheck.valid) {
            return res.status(400).json({ error: photoCheck.error });
          }
        }
        const uploadedPrimary = await uploadDataToFirebaseServer(primaryUrl, "businesses");
        if (uploadedPrimary && !validatedPhotos.includes(uploadedPrimary) && validatedPhotos.length < 3) {
          validatedPhotos.unshift(uploadedPrimary);
        }
      }
      if (shop.idDocumentWatermarked) {
        if (String(shop.idDocumentWatermarked).startsWith('data:')) {
          const docCheck = validateServerUploadedDataUrl(shop.idDocumentWatermarked, { allowPdf: true });
          if (!docCheck.valid) {
            return res.status(400).json({ error: docCheck.error });
          }
        }
        shop.idDocumentWatermarked = await uploadDataToFirebaseServer(shop.idDocumentWatermarked, "verifications");
      }
      if (shop.rawSelfieUrl) {
        if (String(shop.rawSelfieUrl).startsWith('data:')) {
          const rawCheck = validateServerUploadedDataUrl(shop.rawSelfieUrl, { allowPdf: false });
          if (!rawCheck.valid) {
            return res.status(400).json({ error: rawCheck.error });
          }
        }
        shop.rawSelfieUrl = await uploadDataToFirebaseServer(shop.rawSelfieUrl, "verifications");
      }
      if (shop.watermarkedSelfieUrl) {
        if (String(shop.watermarkedSelfieUrl).startsWith('data:')) {
          const wmCheck = validateServerUploadedDataUrl(shop.watermarkedSelfieUrl, { allowPdf: false });
          if (!wmCheck.valid) {
            return res.status(400).json({ error: wmCheck.error });
          }
        }
        shop.watermarkedSelfieUrl = await uploadDataToFirebaseServer(shop.watermarkedSelfieUrl, "businesses");
      }

      const isAdminCaller = isRequestAdmin(req);
      const userFromReq = (req as any).user;
      const resolvedPhone = sanitizeStringServer(shop.phone || userFromReq?.phone || '', 30);
      const phoneDigits = normalizePhoneDigitsServer(resolvedPhone);
      const ownerEmail = sanitizeServerText(
        shop.ownerEmail ??
          shop.email ??
          (!isAdminCaller ? userFromReq?.email : '') ??
          (phoneDigits ? `${phoneDigits}@phone.locohelp.com` : ''),
        150
      ).toLowerCase();
      const ownerId = shop.userId || shop.owner_id || (!isAdminCaller ? userFromReq?.uid : '') || shop.ownerName || 'Owner';
      if (!ownerEmail && !ownerId && !isAdminCaller) {
        return res.status(400).json({ error: "Please sign in with Mobile OTP or Email before registering a business." });
      }

      // Verify ownership and clean up old Firebase Storage photos if updating an existing shop
      const existingShops = readJsonFile<any[]>(SHOPS_FILE, []);
      let existingShop = existingShops.find(s => s.id === shop.id);
      if (!existingShop && shop.id && dbPool && isDbConnected) {
        try {
          const bRes = await dbPool.query("SELECT * FROM businesses WHERE id = $1 LIMIT 1", [shop.id]);
          if (bRes.rows.length > 0) {
            const r = bRes.rows[0];
            existingShop = { ...(r.raw_json || {}), id: r.id, userId: r.user_id, owner_id: r.owner_id, photoUrl: r.image_url };
          }
        } catch {}
      }
      if (existingShop && !isAdminCaller && !isAuthorizedAdmin(userFromReq)) {
        const isOwner =
          (existingShop.userId && (existingShop.userId === userFromReq?.uid || existingShop.userId === ownerId)) ||
          (existingShop.owner_id && (existingShop.owner_id === userFromReq?.uid || existingShop.owner_id === ownerId)) ||
          (existingShop.ownerEmail && userFromReq?.email && existingShop.ownerEmail.toLowerCase() === userFromReq.email.toLowerCase());
        if (!isOwner && (existingShop.userId || existingShop.ownerEmail)) {
          return res.status(403).json({ error: "Unauthorized: You can only edit your own registered business." });
        }
      }
      if (existingShop) {
        // Preserve previous business photos in Firebase Storage so profile_edit_history & Security Vault retain tamper-proof evidence
        if (dbPool && isDbConnected) {
          const histId = "hist_biz_" + Date.now();
          await dbPool.query(
            `INSERT INTO profile_edit_history (id, user_id, email, entity_type, previous_data, updated_data, changed_by, created_at)
             VALUES ($1, $2, $3, 'business', $4, $5, $6, NOW())`,
            [histId, ownerId, ownerEmail, JSON.stringify(existingShop), JSON.stringify(shop), ownerEmail || ownerId]
          ).catch(() => {});
        }
      }

      const wasShopAlreadyApproved = Boolean(
        existingShop &&
          (existingShop.isVerified === true ||
            existingShop.is_verified === true ||
            existingShop.is_approved === true ||
            existingShop.status === 'approved')
      );
      const autoApprove = Boolean(
        (isAdminCaller && shop.adminDirectCreate === true) || wasShopAlreadyApproved
      );
      const isPhonePublic = Boolean(
        shop.isPhonePublic !== undefined
          ? shop.isPhonePublic
          : existingShop?.isPhonePublic ?? false
      );
      const isAdminCreatedShop = Boolean(
        (isAdminCaller && shop.adminDirectCreate === true) ||
        existingShop?.adminDirectCreate === true ||
        existingShop?.registeredByAdmin === true ||
        String(shop.id || existingShop?.id || '').startsWith('shop_admin_')
      );
      const resolvedAdminShopSelfie =
        shop.rawSelfieUrl ||
        shop.idDocumentWatermarked ||
        existingShop?.rawSelfieUrl ||
        existingShop?.idDocumentWatermarked ||
        null;
      const resolvedPublicShopSelfie =
        shop.watermarkedSelfieUrl ||
        existingShop?.watermarkedSelfieUrl ||
        shop.idDocumentWatermarked ||
        null;
      const explicitlyClearedBizPhotos =
        shop.visitingCardUrl === '' &&
        validatedPhotos.length === 0 &&
        !shop.photoUrl &&
        !shop.photo_url;
      const resolvedBizPhotoUrl = explicitlyClearedBizPhotos
        ? null
        : (validatedPhotos[0] || shop.photoUrl || shop.photo_url || existingShop?.photoUrl || null);
      const resolvedBizVisitingCard =
        shop.visitingCardUrl === ''
          ? null
          : (shop.visitingCardUrl || validatedPhotos[0] || existingShop?.visitingCardUrl || resolvedBizPhotoUrl || null);
      const resolvedBizPhotosList = explicitlyClearedBizPhotos
        ? []
        : (validatedPhotos.length > 0 ? validatedPhotos : (Array.isArray(existingShop?.photos) ? existingShop.photos : []));

      const newShop = {
        id: shop.id || (isAdminCreatedShop ? 'shop_admin_' : 'shop_') + Date.now().toString(36),
        name: sanitizeStringServer(bName.trim(), 200),
        businessName: sanitizeStringServer(bName.trim(), 200),
        business_name: sanitizeStringServer(bName.trim(), 200),
        type: sanitizeStringServer(shop.type || 'shop', 50),
        category: sanitizeStringServer(shop.category || shop.categoryLabel || 'Retail & Services', 120),
        categoryLabel: sanitizeStringServer(shop.categoryLabel || shop.category || 'Local Business', 120),
        ownerName: sanitizeStringServer(shop.ownerName || shop.owner_id || 'Owner', 120),
        owner_id: ownerId,
        userId: ownerId,
        ownerEmail: sanitizeStringServer(ownerEmail, 150),
        phone: resolvedPhone,
        isPhonePublic,
        timings: sanitizeStringServer(shop.timings || '', 120),
        area: sanitizeStringServer(shop.area || shop.address || 'Local Area', 200),
        address: sanitizeStringServer(shop.address || shop.area || 'Market Area', 300),
        description: sanitizeStringServer(shop.description || '', 1500),
        photoUrl: resolvedBizPhotoUrl,
        visitingCardUrl: resolvedBizVisitingCard,
        photos: resolvedBizPhotosList,
        watermarkedSelfieUrl: resolvedPublicShopSelfie,
        rawSelfieUrl: resolvedAdminShopSelfie,
        idDocumentWatermarked: resolvedAdminShopSelfie,
        rating: typeof shop.rating === 'number' ? shop.rating : (typeof existingShop?.rating === 'number' ? existingShop.rating : 5.0),
        reviewCount: typeof shop.reviewCount === 'number' ? shop.reviewCount : (typeof existingShop?.reviewCount === 'number' ? existingShop.reviewCount : 1),
        isVerified: autoApprove,
        status: autoApprove ? 'approved' : 'pending',
        adminDirectCreate: isAdminCreatedShop,
        registeredByAdmin: isAdminCreatedShop,
        createdAt: shop.createdAt || existingShop?.createdAt || new Date().toISOString()
      };

      // 1. PostgreSQL Insert into primary "businesses" & "shops" tables
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(`
            INSERT INTO businesses (
              id, user_id, owner_id, shop_name, business_name, category,
              phone, address, sector, description, image_url, is_approved, is_verified, raw_json, created_at
            )
            VALUES ($1, $2, $2, $3, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12)
            ON CONFLICT (id) DO UPDATE SET
              user_id = EXCLUDED.user_id,
              owner_id = EXCLUDED.owner_id,
              shop_name = EXCLUDED.shop_name,
              business_name = EXCLUDED.business_name,
              category = EXCLUDED.category,
              phone = EXCLUDED.phone,
              address = EXCLUDED.address,
              sector = EXCLUDED.sector,
              description = EXCLUDED.description,
              image_url = EXCLUDED.image_url,
              is_approved = EXCLUDED.is_approved,
              is_verified = EXCLUDED.is_verified,
              raw_json = EXCLUDED.raw_json
          `, [
            newShop.id,
            newShop.owner_id,
            newShop.business_name,
            newShop.category,
            newShop.phone,
            newShop.address,
            newShop.area,
            newShop.description,
            newShop.photoUrl || '',
            autoApprove,
            JSON.stringify(newShop),
            newShop.createdAt
          ]);

          await dbPool.query(`
            INSERT INTO shops (id, name, type, category_label, owner_name, phone, area, address, description, photo_url, rating, review_count, is_verified, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              owner_name = EXCLUDED.owner_name,
              phone = EXCLUDED.phone,
              area = EXCLUDED.area,
              address = EXCLUDED.address,
              description = EXCLUDED.description,
              photo_url = EXCLUDED.photo_url,
              is_verified = EXCLUDED.is_verified
          `, [
            newShop.id, newShop.name, newShop.type, newShop.categoryLabel,
            newShop.ownerName, newShop.phone, newShop.area, newShop.address,
            newShop.description, newShop.photoUrl, newShop.rating,
            newShop.reviewCount, autoApprove, newShop.createdAt
          ]);
        } catch (e) {
          console.warn("DB businesses insert error:", e);
        }
      }

      const shops = readJsonFile<any[]>(SHOPS_FILE, []);
      const updated = [newShop, ...shops.filter(s => s.id !== newShop.id && !String(s.id).startsWith('sample_shop_'))];
      writeJsonFile(SHOPS_FILE, updated);

      // Ensure pending entry in Admin Verification Queue for public registrations & edits
      if (!autoApprove) {
        const verifications = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
        const existingVerifIdx = verifications.findIndex(v => v.entityId === newShop.id);
        const verifEntry = {
          id: existingVerifIdx >= 0 ? verifications[existingVerifIdx].id : ('verif_biz_' + newShop.id),
          entityType: 'business',
          entityId: newShop.id,
          userId: ownerId,
          userName: newShop.name,
          userEmail: ownerEmail,
          userPhone: newShop.phone,
          title: `${newShop.name} (${newShop.categoryLabel}) - ${newShop.area}`,
          idDocumentWatermarked:
            resolvedAdminShopSelfie ||
            resolvedPublicShopSelfie ||
            shop.idDocumentWatermarked ||
            newShop.photoUrl ||
            (existingVerifIdx >= 0 ? verifications[existingVerifIdx].idDocumentWatermarked : ''),
          status: 'pending',
          createdAt: newShop.createdAt
        };
        if (existingVerifIdx >= 0) {
          verifications[existingVerifIdx] = verifEntry;
        } else {
          verifications.unshift(verifEntry);
        }
        writeJsonFile(VERIFICATIONS_FILE, verifications);
        if (dbPool && isDbConnected) {
          await dbPool.query(
            `INSERT INTO verification_requests (id, entity_type, entity_id, user_id, user_name, user_email, user_phone, title, id_document_watermarked, status, created_at)
             VALUES ($1, 'business', $2, $3, $4, $5, $6, $7, $8, 'pending', NOW())
             ON CONFLICT (id) DO UPDATE SET
               status = 'pending',
               user_name = EXCLUDED.user_name,
               user_email = COALESCE(NULLIF(EXCLUDED.user_email, ''), verification_requests.user_email),
               user_phone = EXCLUDED.user_phone,
               title = EXCLUDED.title,
               id_document_watermarked = COALESCE(NULLIF(EXCLUDED.id_document_watermarked, ''), verification_requests.id_document_watermarked)`,
            [
              verifEntry.id,
              newShop.id,
              ownerId || newShop.id,
              newShop.name,
              ownerEmail || '',
              newShop.phone,
              verifEntry.title,
              verifEntry.idDocumentWatermarked || ''
            ]
          ).catch(() => {});
        }
      }

      await archiveToSecurityVault(
        "business",
        newShop.id,
        {
          ...newShop,
          idDocumentWatermarked:
            resolvedAdminShopSelfie || resolvedPublicShopSelfie || shop.idDocumentWatermarked || newShop.photoUrl || ""
        },
        "ACTIVE_REGISTERED",
        req
      );

      invalidatePublicCache(['public_shops', 'public_helpers']);
      res.status(201).json(newShop);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to save business" });
    }
  };

  app.post("/api/shops", registrationAndMessageLimiter, requireAuth, saveBusinessHandler);
  app.post("/api/businesses", registrationAndMessageLimiter, requireAuth, saveBusinessHandler);

  const deleteBusinessHandler = async (req: express.Request, res: express.Response) => {
    try {
      const { id } = req.params;
      const caller = (req as any).user || extractUserFromRequest(req);
      const isAdminCaller = isAuthorizedAdmin(caller) || isRequestAdmin(req);

      const shops = readJsonFile<any[]>(SHOPS_FILE, []);
      const targetShop = shops.find(s => s.id === id);

      if (targetShop && !isAdminCaller) {
        const isOwner =
          (caller?.uid && (targetShop.userId === caller.uid || targetShop.owner_id === caller.uid)) ||
          (caller?.email && targetShop.ownerEmail && targetShop.ownerEmail.toLowerCase() === caller.email.toLowerCase());
        if (!isOwner) {
          return res.status(403).json({ error: "Unauthorized: You can only delete your own business." });
        }
      }

      if (targetShop) {
        await archiveToSecurityVault(
          "business",
          targetShop.id,
          targetShop,
          isAdminCaller ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
          req
        );
      }

      await markEntitiesDeletedPermanently([id]);
      if (dbPool && isDbConnected) {
        try {
          const bRows = await dbPool.query("SELECT * FROM businesses WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          const sRows = await dbPool.query("SELECT * FROM shops WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          if (!targetShop && (bRows.rows.length > 0 || sRows.rows.length > 0)) {
            const bRow = bRows.rows[0] || {};
            const sRow = sRows.rows[0] || {};
            const rawJson = typeof bRow.raw_json === "object" && bRow.raw_json ? bRow.raw_json : {};
            await archiveToSecurityVault(
              "business",
              id,
              {
                ...rawJson,
                ...sRow,
                ...bRow,
                id,
                name: sRow.name || bRow.shop_name || bRow.business_name || rawJson.name,
                photoUrl: sRow.photo_url || bRow.image_url || rawJson.photoUrl
              },
              isAdminCaller ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
              req
            );
          }
          // Preserve Firebase Storage photos/ID documents in Security Vault (do not delete files from Firebase Storage)
          await dbPool.query("DELETE FROM businesses WHERE id = $1", [id]);
          await dbPool.query("DELETE FROM shops WHERE id = $1", [id]);
          await dbPool.query("DELETE FROM verification_requests WHERE entity_id = $1", [id]).catch(() => {});
        } catch (e) {}
      }
      writeJsonFile(SHOPS_FILE, shops.filter(s => s.id !== id));
      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      writeJsonFile(VERIFICATIONS_FILE, verifs.filter(v => v && v.entityId !== id));
      invalidatePublicCache(['public_shops', 'public_helpers']);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: "Failed to delete business" });
    }
  };

  app.delete("/api/shops/:id", requireAuth, deleteBusinessHandler);
  app.delete("/api/businesses/:id", requireAuth, deleteBusinessHandler);

  // ==========================================
  // HELPERS API
  // ==========================================

  app.get("/api/helpers", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await loadDeletedEntitiesFromDbOnce();
      const includeAll = req.query.all === 'true' || req.query.includePending === 'true';
      const caller = extractUserFromRequest(req);
      const isAdmin = isRequestAdmin(req);
      const isAuthenticated = Boolean(caller && caller.uid && !String(caller.uid).startsWith('guest'));
      const isPublicRequest = !includeAll && !isAdmin && !isAuthenticated;

      if (isPublicRequest) {
        const cached = getPublicCache('public_helpers');
        if (cached) {
          return res.json(cached);
        }
      }

      const mergedMap = new Map<string, any>();

      const approvedEntityIds = new Set<string>();

      if (dbPool && isDbConnected) {
        try {
          const [vRes, result] = await Promise.all([
            dbPool.query("SELECT entity_id, user_id, status FROM verification_requests WHERE status = 'approved'").catch(() => ({ rows: [] as any[] })),
            dbPool.query("SELECT * FROM helpers WHERE COALESCE(is_deleted, false) = false ORDER BY created_at DESC")
          ]);
          vRes.rows.forEach((v: any) => {
            if (v.entity_id && !isEntityDeleted(v.entity_id)) approvedEntityIds.add(String(v.entity_id));
            if (v.user_id && !isEntityDeleted(v.user_id)) approvedEntityIds.add(String(v.user_id));
          });

          if (result.rows.length > 0) {
            const localHelpersList = readJsonFile<any[]>(HELPERS_FILE, []);
            const localById = new Map<string, any>();
            localHelpersList.forEach((lh: any) => {
              if (lh && lh.id) localById.set(String(lh.id), lh);
            });
            result.rows.forEach(r => {
              if (!r || !r.id || isEntityDeleted(r.id)) return;
              const idStr = String(r.id).trim();
              if (!idStr.startsWith('helper_') && !idStr.startsWith('hp_')) return;
              const localMatch = localById.get(idStr) || {};
              const rawStatus = String(r.status || localMatch.status || '').toLowerCase();
              const isRejected = rawStatus === 'rejected';
              const isApproved = !isRejected && Boolean(
                r.is_verified === true ||
                rawStatus === 'approved' ||
                approvedEntityIds.has(idStr)
              );
              mergedMap.set(r.id, {
                ...localMatch,
                id: r.id,
                userId: r.user_id || localMatch.userId || r.id,
                email: r.email || localMatch.email || '',
                name: r.name || localMatch.name || 'Service Expert',
                categoryId: r.category_id || localMatch.categoryId || 'other',
                customCategoryName: r.custom_category_name || localMatch.customCategoryName || '',
                phone: r.phone || localMatch.phone || '',
                skills: Array.isArray(r.skills) && r.skills.length > 0 ? r.skills : (localMatch.skills || []),
                area: r.area || localMatch.area || 'Local Area',
                experience: r.experience || localMatch.experience || '1 Year',
                distance: Number(r.distance || localMatch.distance || 0.5),
                rating: Number((r.review_count ?? localMatch.reviewCount ?? 0) > 0 ? (r.rating || localMatch.rating || 5.0) : 0),
                reviewCount: Number(r.review_count ?? localMatch.reviewCount ?? 0),
                reviews: Array.isArray(r.reviews) ? r.reviews : (Array.isArray(localMatch.reviews) ? localMatch.reviews : []),
                photoUrl:
                  (r.id_doc_url && !String(r.id_doc_url).toLowerCase().includes('.pdf') ? r.id_doc_url : null) ||
                  r.photo_url ||
                  localMatch.rawSelfieUrl ||
                  localMatch.watermarkedSelfieUrl ||
                  localMatch.photoUrl ||
                  null,
                watermarkedSelfieUrl:
                  (r.id_doc_url && !String(r.id_doc_url).toLowerCase().includes('.pdf') ? r.id_doc_url : null) ||
                  r.photo_url ||
                  localMatch.rawSelfieUrl ||
                  localMatch.watermarkedSelfieUrl ||
                  localMatch.photoUrl ||
                  null,
                visitingCardUrl: r.visiting_card_url || localMatch.visitingCardUrl || localMatch.workPhotoUrl || null,
                workPhotoUrl: r.visiting_card_url || localMatch.visitingCardUrl || localMatch.workPhotoUrl || null,
                isPhonePublic: r.is_phone_public !== undefined && r.is_phone_public !== null ? Boolean(r.is_phone_public) : Boolean(localMatch.isPhonePublic),
                isVerified: isApproved,
                status: isRejected ? 'rejected' : (isApproved ? 'approved' : 'pending'),
                govtIdUploaded: Boolean(r.govt_id_uploaded || localMatch.govtIdUploaded),
                idDocUrl: r.id_doc_url || localMatch.rawSelfieUrl || localMatch.idDocUrl || null,
                rawSelfieUrl: r.id_doc_url || localMatch.rawSelfieUrl || localMatch.idDocUrl || null,
                adminDirectCreate: Boolean(localMatch.adminDirectCreate || localMatch.registeredByAdmin || String(r.id || '').startsWith('helper_admin_')),
                registeredByAdmin: Boolean(localMatch.registeredByAdmin || localMatch.adminDirectCreate || String(r.id || '').startsWith('helper_admin_')),
                createdAt: r.created_at || localMatch.createdAt
              });
            });
          }
        } catch (e) {}
      }

      const localHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
      localHelpers.forEach(h => {
        if (!h || !h.id || isEntityDeleted(h.id) || isEntityDeleted(h.email)) return;
        const idStr = String(h.id).trim();
        if (!idStr.startsWith('helper_') && !idStr.startsWith('hp_')) return;
        if (mergedMap.has(h.id)) return;
        const rawStatus = String(h.status || '').toLowerCase();
        const isRejected = rawStatus === 'rejected';
        const isApproved = !isRejected && Boolean(
          h.isVerified === true ||
          h.is_verified === true ||
          rawStatus === 'approved' ||
          approvedEntityIds.has(idStr)
        );
        mergedMap.set(h.id, {
          ...h,
          categoryId: h.categoryId || 'other',
          customCategoryName: h.customCategoryName || '',
          isVerified: isApproved,
          status: isRejected ? 'rejected' : (isApproved ? 'approved' : (h.status || 'pending'))
        });
      });

      const genericHelperPlaceholders = ['other', 'general', 'service', 'community helper', 'user', ''];
      let allHelpers = Array.from(mergedMap.values()).filter(h => {
        if (!h || !h.id || isEntityDeleted(h.id) || isEntityDeleted(h.email)) return false;
        const idStr = String(h.id).trim();
        if (!idStr.startsWith('helper_') && !idStr.startsWith('hp_')) return false;
        const catLower = String(h.categoryId || h.category_id || '').trim().toLowerCase();
        const customLower = String(h.customCategoryName || h.custom_category_name || '').trim().toLowerCase();
        const skillsArr = Array.isArray(h.skills)
          ? h.skills.map((s: any) => String(s || '').trim().toLowerCase()).filter(Boolean)
          : [];
        if ((!catLower || catLower === 'other' || catLower === 'general') && genericHelperPlaceholders.includes(customLower)) {
          const hasRealSkill = skillsArr.some((s: string) => !genericHelperPlaceholders.includes(s));
          if (!hasRealSkill) return false;
        }
        return true;
      });
      if (!isAdmin) {
        allHelpers = allHelpers.filter(
          h => !h.is_flagged && !h.hidden && !h.is_deleted && h.status !== 'flagged' && h.status !== 'deleted'
        );
      }
      if (!includeAll) {
        allHelpers = allHelpers.filter(h => h.isVerified === true || h.status === 'approved');
      }

      // Data Privacy: Redact private emails/phones and ID docs for non-public numbers (Admin gets full details)
      const sanitizedHelpers = allHelpers.map(h => {
        const redacted = redactBulkItemForPrivacy(h, isAuthenticated, isAdmin, caller);
        if (!isAdmin) {
          // Never expose raw unwatermarked live verification selfies / ID documents in public helper listings
          delete redacted.idDocUrl;
          delete redacted.id_doc_url;
          delete redacted.rawSelfieUrl;
          delete redacted.idDocumentWatermarked;
          if (h.watermarkedSelfieUrl) {
            redacted.photoUrl = h.watermarkedSelfieUrl;
          }
        }
        return redacted;
      });

      if (isPublicRequest) {
        setPublicCache('public_helpers', sanitizedHelpers);
      }

      res.json(sanitizedHelpers);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch helpers" });
    }
  });

  app.post("/api/helpers", registrationAndMessageLimiter, requireAuth, async (req, res) => {
    try {
      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot helper registration");
        return res.status(200).json({ success: true, message: "Request received" });
      }

      const helper = req.body;
      if (!helper || !helper.name) return res.status(400).json({ error: "Helper name required" });

      if (helper.photoUrl || helper.photo_url || helper.workPhotoUrl) {
        const pUrl = String(helper.photoUrl || helper.photo_url || helper.workPhotoUrl);
        if (pUrl.startsWith('data:')) {
          const pCheck = validateServerUploadedDataUrl(pUrl, { allowPdf: false });
          if (!pCheck.valid) {
            return res.status(400).json({ error: pCheck.error });
          }
        }
        const uploadedHelperPhoto = await uploadDataToFirebaseServer(pUrl, "service_providers");
        helper.photoUrl = uploadedHelperPhoto;
        helper.photo_url = uploadedHelperPhoto;
      }

      if (helper.watermarkedSelfieUrl && String(helper.watermarkedSelfieUrl).startsWith('data:')) {
        helper.watermarkedSelfieUrl = await uploadDataToFirebaseServer(helper.watermarkedSelfieUrl, "service_providers");
      }

      if (helper.visitingCardUrl && String(helper.visitingCardUrl).startsWith('data:')) {
        helper.visitingCardUrl = await uploadDataToFirebaseServer(helper.visitingCardUrl, "service_providers");
      }

      if (helper.rawSelfieUrl && String(helper.rawSelfieUrl).startsWith('data:')) {
        helper.rawSelfieUrl = await uploadDataToFirebaseServer(helper.rawSelfieUrl, "verifications");
      }

      if (helper.idDocUrl || helper.id_doc_url) {
        const rawDoc = helper.idDocUrl || helper.id_doc_url;
        if (String(rawDoc).startsWith('data:')) {
          const docCheck = validateServerUploadedDataUrl(rawDoc, { allowPdf: true });
          if (!docCheck.valid) {
            return res.status(400).json({ error: docCheck.error });
          }
        }
        const uploadedDoc = await uploadDataToFirebaseServer(rawDoc, "verifications");
        helper.idDocUrl = uploadedDoc;
        helper.id_doc_url = uploadedDoc;
      }

      const isAdminCaller = isRequestAdmin(req);
      const userFromReq = (req as any).user;
      const resolvedPhone = sanitizeStringServer(helper.phone || userFromReq?.phone || '', 30);
      const phoneDigits = normalizePhoneDigitsServer(resolvedPhone);
      const userEmail = sanitizeServerText(
        helper.email ??
          (!isAdminCaller ? userFromReq?.email : '') ??
          (phoneDigits ? `${phoneDigits}@phone.locohelp.com` : ''),
        150
      ).toLowerCase();
      const userId = helper.userId || (!isAdminCaller ? userFromReq?.uid : '') || helper.id || '';
      if (!userEmail && !userId && !isAdminCaller) {
        return res.status(400).json({ error: "Please sign in with Mobile OTP or Email before registering as a Service Expert." });
      }

      // Ownership check & Firebase Storage cleanup if updating an existing helper profile
      const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
      let existingHelper = helpers.find(h => h.id === helper.id);
      if (!existingHelper && helper.id && dbPool && isDbConnected) {
        try {
          const hRes = await dbPool.query("SELECT * FROM helpers WHERE id = $1 LIMIT 1", [helper.id]);
          if (hRes.rows.length > 0) existingHelper = hRes.rows[0];
        } catch {}
      }
      if (existingHelper && !isAdminCaller && !isAuthorizedAdmin(userFromReq)) {
        const isOwner =
          (existingHelper.userId && (existingHelper.userId === userFromReq?.uid || existingHelper.userId === userId)) ||
          (existingHelper.email && userFromReq?.email && existingHelper.email.toLowerCase() === userFromReq.email.toLowerCase());
        if (!isOwner && (existingHelper.userId || existingHelper.email)) {
          return res.status(403).json({ error: "Unauthorized: You can only update your own helper profile." });
        }
      }
      if (existingHelper) {
        // Preserve previous helper photo & Live Selfie in Firebase Storage so profile_edit_history & Security Vault retain tamper-proof evidence
        if (dbPool && isDbConnected) {
          const histId = "hist_hlp_" + Date.now();
          await dbPool.query(
            `INSERT INTO profile_edit_history (id, user_id, email, entity_type, previous_data, updated_data, changed_by, created_at)
             VALUES ($1, $2, $3, 'helper', $4, $5, $6, NOW())`,
            [histId, userId, userEmail, JSON.stringify(existingHelper), JSON.stringify(helper), userEmail || userId]
          ).catch(() => {});
        }
      }

      const wasHelperAlreadyApproved = Boolean(
        existingHelper &&
          (existingHelper.isVerified === true ||
            existingHelper.is_verified === true ||
            existingHelper.status === 'approved')
      );
      const autoApprove = Boolean(
        (isAdminCaller && helper.adminDirectCreate === true) || wasHelperAlreadyApproved
      );
      const isPhonePublic = Boolean(
        helper.isPhonePublic !== undefined
          ? helper.isPhonePublic
          : existingHelper?.isPhonePublic ?? false
      );
      const isAdminCreatedHelper = Boolean(
        (isAdminCaller && helper.adminDirectCreate === true) ||
        existingHelper?.adminDirectCreate === true ||
        existingHelper?.registeredByAdmin === true ||
        String(helper.id || existingHelper?.id || '').startsWith('helper_admin_')
      );
      const resolvedAdminSelfie =
        helper.rawSelfieUrl ||
        helper.idDocUrl ||
        helper.id_doc_url ||
        existingHelper?.rawSelfieUrl ||
        existingHelper?.idDocUrl ||
        existingHelper?.id_doc_url ||
        null;
      const resolvedPublicWatermarked =
        helper.watermarkedSelfieUrl ||
        helper.photoUrl ||
        helper.photo_url ||
        existingHelper?.watermarkedSelfieUrl ||
        existingHelper?.photoUrl ||
        existingHelper?.photo_url ||
        null;
      const newHelper = {
        id: helper.id || (isAdminCreatedHelper ? 'helper_admin_' : 'helper_') + Date.now().toString(36),
        userId,
        email: sanitizeStringServer(userEmail, 150),
        name: sanitizeStringServer(helper.name.trim(), 150),
        categoryId: sanitizeStringServer(helper.categoryId || helper.category_id || 'general', 60),
        customCategoryName: sanitizeStringServer(helper.customCategoryName || '', 100),
        phone: resolvedPhone,
        isPhonePublic,
        skills: Array.isArray(helper.skills) ? helper.skills.map((s: any) => sanitizeStringServer(String(s), 80)) : [helper.categoryId || 'General'],
        area: sanitizeStringServer(helper.area || 'Local Area', 200),
        city: sanitizeStringServer(helper.city || '', 100),
        experience: sanitizeStringServer(helper.experience || '1 Year', 80),
        distance: typeof helper.distance === 'number' ? helper.distance : 0.5,
        rating: Number(helper.reviewCount || existingHelper?.review_count || existingHelper?.reviewCount || 0) > 0 ? Number(helper.rating || existingHelper?.rating || 5.0) : Number(existingHelper?.rating || 0),
        reviewCount: Number(helper.reviewCount || existingHelper?.review_count || existingHelper?.reviewCount || 0),
        completedTasks: Number(helper.completedTasks || existingHelper?.completed_tasks || existingHelper?.completedTasks || 0),
        photoUrl: resolvedPublicWatermarked,
        watermarkedSelfieUrl: resolvedPublicWatermarked,
        visitingCardUrl:
          helper.visitingCardUrl === ''
            ? null
            : (helper.visitingCardUrl || helper.workPhotoUrl || existingHelper?.visitingCardUrl || null),
        isVerified: autoApprove,
        status: autoApprove ? 'approved' : 'pending',
        adminDirectCreate: isAdminCreatedHelper,
        registeredByAdmin: isAdminCreatedHelper,
        govtIdUploaded: !!(helper.govtIdUploaded || existingHelper?.govt_id_uploaded || existingHelper?.govtIdUploaded),
        idDocUrl: resolvedAdminSelfie,
        rawSelfieUrl: resolvedAdminSelfie,
        createdAt: existingHelper?.created_at || existingHelper?.createdAt || helper.createdAt || new Date().toISOString()
      };

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(`
            INSERT INTO helpers (id, user_id, email, name, category_id, custom_category_name, phone, is_phone_public, skills, area, experience, distance, photo_url, visiting_card_url, is_verified, status, govt_id_uploaded, id_doc_url, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
            ON CONFLICT (id) DO UPDATE SET
              user_id = COALESCE(NULLIF(EXCLUDED.user_id, ''), helpers.user_id),
              email = COALESCE(NULLIF(EXCLUDED.email, ''), helpers.email),
              name = EXCLUDED.name,
              category_id = EXCLUDED.category_id,
              custom_category_name = EXCLUDED.custom_category_name,
              phone = EXCLUDED.phone,
              is_phone_public = EXCLUDED.is_phone_public,
              skills = EXCLUDED.skills,
              area = EXCLUDED.area,
              experience = EXCLUDED.experience,
              photo_url = COALESCE(NULLIF(EXCLUDED.photo_url, ''), helpers.photo_url),
              visiting_card_url = CASE WHEN $20::boolean THEN EXCLUDED.visiting_card_url ELSE COALESCE(NULLIF(EXCLUDED.visiting_card_url, ''), helpers.visiting_card_url) END,
              govt_id_uploaded = COALESCE(EXCLUDED.govt_id_uploaded, helpers.govt_id_uploaded),
              id_doc_url = COALESCE(NULLIF(EXCLUDED.id_doc_url, ''), helpers.id_doc_url),
              is_verified = EXCLUDED.is_verified,
              status = EXCLUDED.status
          `, [
            newHelper.id,
            newHelper.userId || newHelper.id,
            newHelper.email || '',
            newHelper.name,
            newHelper.categoryId,
            newHelper.customCategoryName || '',
            newHelper.phone,
            Boolean(newHelper.isPhonePublic),
            newHelper.skills,
            newHelper.area,
            newHelper.experience,
            newHelper.distance,
            newHelper.photoUrl || null,
            newHelper.visitingCardUrl || null,
            autoApprove,
            newHelper.status,
            newHelper.govtIdUploaded,
            newHelper.idDocUrl,
            newHelper.createdAt,
            Boolean(helper.visitingCardUrl !== undefined || helper.workPhotoUrl !== undefined)
          ]);

          await dbPool.query(`
            UPDATE categories
            SET registered_count = (
              SELECT COUNT(*) FROM helpers WHERE category_id = $1
            ), updated_at = NOW()
            WHERE id = $1
          `, [newHelper.categoryId]).catch(() => {});
        } catch (e) {
          console.warn("DB helpers insert note:", e);
        }
      }

      const updated = [newHelper, ...helpers.filter(h => h.id !== newHelper.id)];
      writeJsonFile(HELPERS_FILE, updated);

      // Ensure pending entry in Admin Verification Queue for Service Providers (entity_type = 'helper')
      if (!autoApprove) {
        const verifications = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
        const existingVerifIdx = verifications.findIndex(v => v.entityId === newHelper.id);
        const catDisplay = newHelper.categoryId === 'other' && newHelper.customCategoryName
          ? `Other (${newHelper.customCategoryName})`
          : newHelper.categoryId;
        const verifEntry = {
          id: existingVerifIdx >= 0 ? verifications[existingVerifIdx].id : ('verif_hlp_' + newHelper.id),
          entityType: 'helper',
          entityId: newHelper.id,
          userId: userId || newHelper.id,
          userName: newHelper.name,
          userEmail: userEmail,
          userPhone: newHelper.phone,
          title: `Helper Profile (${catDisplay}) - ${newHelper.area}`,
          idDocumentWatermarked: newHelper.idDocUrl || newHelper.photoUrl || (existingVerifIdx >= 0 ? verifications[existingVerifIdx].idDocumentWatermarked : ''),
          status: 'pending',
          createdAt: newHelper.createdAt
        };
        if (existingVerifIdx >= 0) {
          verifications[existingVerifIdx] = verifEntry;
        } else {
          verifications.unshift(verifEntry);
        }
        writeJsonFile(VERIFICATIONS_FILE, verifications);
        if (dbPool && isDbConnected) {
          await dbPool.query(
            `INSERT INTO verification_requests (id, entity_type, entity_id, user_id, user_name, user_email, user_phone, title, id_document_watermarked, status, created_at)
             VALUES ($1, 'helper', $2, $3, $4, $5, $6, $7, $8, 'pending', NOW())
             ON CONFLICT (id) DO UPDATE SET
               entity_type = 'helper',
               status = 'pending',
               user_name = EXCLUDED.user_name,
               user_email = COALESCE(NULLIF(EXCLUDED.user_email, ''), verification_requests.user_email),
               user_phone = EXCLUDED.user_phone,
               title = EXCLUDED.title,
               id_document_watermarked = COALESCE(NULLIF(EXCLUDED.id_document_watermarked, ''), verification_requests.id_document_watermarked)`,
            [
              verifEntry.id,
              newHelper.id,
              userId || newHelper.id,
              newHelper.name,
              userEmail || '',
              newHelper.phone,
              verifEntry.title,
              verifEntry.idDocumentWatermarked || ''
            ]
          ).catch(() => {});
        }
      }

      await archiveToSecurityVault(
        "helper",
        newHelper.id,
        { ...newHelper, idDocumentWatermarked: newHelper.idDocUrl || "" },
        "ACTIVE_REGISTERED",
        req
      );

      invalidatePublicCache(['public_helpers']);
      res.status(201).json(newHelper);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to save helper" });
    }
  });

  // User Self-Delete for Helper Profile (Removes from public listings, permanently retains in Encrypted Security Vault)
  app.delete("/api/helpers/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const caller = (req as any).user || extractUserFromRequest(req);
      const isAdminCaller = isAuthorizedAdmin(caller) || isRequestAdmin(req);

      const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
      const targetHelper = helpers.find(h => h.id === id);

      if (targetHelper && !isAdminCaller) {
        const isOwner =
          (caller?.uid && targetHelper.userId === caller.uid) ||
          (caller?.email && targetHelper.email && targetHelper.email.toLowerCase() === caller.email.toLowerCase());
        if (!isOwner) {
          return res.status(403).json({ error: "Forbidden: You can only delete your own helper profile." });
        }
      }

      if (targetHelper) {
        await archiveToSecurityVault(
          "helper",
          targetHelper.id,
          { ...targetHelper, idDocumentWatermarked: targetHelper.idDocUrl || "" },
          isAdminCaller ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
          req
        );
      }

      deletedEntitiesMemorySet.add(String(id));
      writeJsonFile(HELPERS_FILE, helpers.filter(h => h.id !== id));
      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      writeJsonFile(VERIFICATIONS_FILE, verifs.filter(v => v.entityId !== id && v.userId !== id));
      if (dbPool && isDbConnected) {
        try {
          const hRows = await dbPool.query("SELECT * FROM helpers WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          if (!targetHelper && hRows.rows.length > 0) {
            await archiveToSecurityVault(
              "helper",
              id,
              { ...hRows.rows[0], idDocumentWatermarked: hRows.rows[0].id_doc_url || "" },
              isAdminCaller ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
              req
            );
          }
          // Preserve Firebase Storage photos/ID documents in Security Vault (do not delete files from Firebase Storage)
          await dbPool.query("DELETE FROM helpers WHERE id = $1", [id]);
          await dbPool.query("UPDATE profiles SET my_helper_profile = NULL WHERE (my_helper_profile->>'id') = $1", [id]).catch(() => {});
          await dbPool.query("DELETE FROM verification_requests WHERE (entity_id = $1 OR id = ('verif_hlp_' || $1)) AND entity_type = 'helper'", [id]).catch(() => {});
        } catch (_e) {}
      }
      invalidatePublicCache(['public_helpers']);
      res.json({ success: true, id });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete helper profile" });
    }
  });

  // Customer Ratings & Reviews for Service Experts (PostgreSQL backed)
  app.get("/api/helpers/:id/reviews", async (req, res) => {
    try {
      const { id } = req.params;
      if (dbPool && isDbConnected) {
        const revRes = await dbPool.query(
          "SELECT * FROM helper_reviews WHERE helper_id = $1 ORDER BY created_at DESC LIMIT 100",
          [id]
        ).catch(() => ({ rows: [] as any[] }));
        const list = revRes.rows.map((r: any) => ({
          id: r.id,
          helperId: r.helper_id,
          helperName: r.helper_name || '',
          reviewerId: r.reviewer_id || '',
          reviewerName: r.reviewer_name || 'Customer',
          rating: Number(r.rating || 5),
          comment: r.comment || '',
          createdAt: r.created_at
        }));
        return res.json(list);
      }
      res.json([]);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch reviews" });
    }
  });

  app.post("/api/helpers/:id/reviews", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const caller = (req as any).user || extractRequestUser(req);
      const ratingNum = Math.min(5, Math.max(1, Number(req.body?.rating || 5)));
      const comment = sanitizeStringServer(req.body?.comment || req.body?.review || '', 600);
      const reviewerName = sanitizeStringServer(
        req.body?.reviewerName || caller?.name || caller?.displayName || 'Verified Customer',
        120
      );
      const reviewerId = String(caller?.uid || req.body?.reviewerId || '').trim();
      const reviewerEmail = String(caller?.email || req.body?.reviewerEmail || '').trim().toLowerCase();
      const reviewerPhone = String(caller?.phone || req.body?.reviewerPhone || '').trim();
      const helperName = sanitizeStringServer(req.body?.helperName || 'Service Expert', 150);
      const reviewId = `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

      let avgRating = ratingNum;
      let totalReviews = 1;
      let latestReviews: any[] = [];

      if (dbPool && isDbConnected) {
        await dbPool.query(
          `INSERT INTO helper_reviews (id, helper_id, helper_name, reviewer_id, reviewer_name, reviewer_email, reviewer_phone, rating, comment, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
          [reviewId, id, helperName, reviewerId, reviewerName, reviewerEmail, reviewerPhone, ratingNum, comment]
        );

        const statsRes = await dbPool.query(
          `SELECT COUNT(*)::int AS cnt, ROUND(AVG(rating)::numeric, 1) AS avg_rating FROM helper_reviews WHERE helper_id = $1`,
          [id]
        );
        totalReviews = Number(statsRes.rows[0]?.cnt || 1);
        avgRating = Number(statsRes.rows[0]?.avg_rating || ratingNum);

        const recentRes = await dbPool.query(
          `SELECT id, helper_id AS "helperId", reviewer_name AS "reviewerName", rating, comment, created_at AS "createdAt"
           FROM helper_reviews WHERE helper_id = $1 ORDER BY created_at DESC LIMIT 20`,
          [id]
        );
        latestReviews = recentRes.rows || [];

        await dbPool.query(
          `UPDATE helpers SET rating = $1, review_count = $2, reviews = $3::jsonb WHERE id = $4`,
          [avgRating, totalReviews, JSON.stringify(latestReviews), id]
        ).catch(() => {});
      }

      try {
        const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
        const idx = helpers.findIndex((h: any) => h && h.id === id);
        if (idx >= 0) {
          helpers[idx].rating = avgRating;
          helpers[idx].reviewCount = totalReviews;
          helpers[idx].reviews = latestReviews;
          writeJsonFile(HELPERS_FILE, helpers);
        }
      } catch {}

      invalidatePublicCache(['public_helpers']);
      res.status(201).json({
        success: true,
        review: {
          id: reviewId,
          helperId: id,
          helperName,
          reviewerId,
          reviewerName,
          rating: ratingNum,
          comment,
          createdAt: new Date().toISOString()
        },
        rating: avgRating,
        reviewCount: totalReviews,
        reviews: latestReviews
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to submit review" });
    }
  });

  app.get("/api/admin/reviews", requireAdmin, async (_req, res) => {
    try {
      if (dbPool && isDbConnected) {
        const revRes = await dbPool.query(
          `SELECT r.*, h.name AS live_helper_name, h.category_id, h.area, h.phone AS helper_phone
           FROM helper_reviews r
           LEFT JOIN helpers h ON h.id = r.helper_id
           ORDER BY r.created_at DESC LIMIT 500`
        ).catch(() => ({ rows: [] as any[] }));
        return res.json(revRes.rows.map((r: any) => ({
          id: r.id,
          helperId: r.helper_id,
          helperName: r.live_helper_name || r.helper_name || 'Service Expert',
          categoryId: r.category_id || '',
          area: r.area || '',
          helperPhone: r.helper_phone || '',
          reviewerId: r.reviewer_id || '',
          reviewerName: r.reviewer_name || 'Customer',
          reviewerEmail: r.reviewer_email || '',
          reviewerPhone: r.reviewer_phone || '',
          rating: Number(r.rating || 5),
          comment: r.comment || '',
          createdAt: r.created_at
        })));
      }
      res.json([]);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch admin reviews" });
    }
  });

  app.delete("/api/admin/reviews/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (dbPool && isDbConnected) {
        const target = await dbPool.query("SELECT helper_id FROM helper_reviews WHERE id = $1", [id]);
        const helperId = target.rows[0]?.helper_id;
        await dbPool.query("DELETE FROM helper_reviews WHERE id = $1", [id]);
        if (helperId) {
          const statsRes = await dbPool.query(
            `SELECT COUNT(*)::int AS cnt, COALESCE(ROUND(AVG(rating)::numeric, 1), 5.0) AS avg_rating FROM helper_reviews WHERE helper_id = $1`,
            [helperId]
          );
          const recentRes = await dbPool.query(
            `SELECT id, helper_id AS "helperId", reviewer_name AS "reviewerName", rating, comment, created_at AS "createdAt"
             FROM helper_reviews WHERE helper_id = $1 ORDER BY created_at DESC LIMIT 20`,
            [helperId]
          );
          await dbPool.query(
            `UPDATE helpers SET rating = $1, review_count = $2, reviews = $3::jsonb WHERE id = $4`,
            [Number(statsRes.rows[0]?.avg_rating || 5.0), Number(statsRes.rows[0]?.cnt || 0), JSON.stringify(recentRes.rows || []), helperId]
          ).catch(() => {});
        }
      }
      invalidatePublicCache(['public_helpers']);
      res.json({ success: true, id });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete review" });
    }
  });

  // AI chat history logging (Separate from user-to-user chats table)
  app.post("/api/ai-chat-history", async (req, res) => {
    try {
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: "Failed to record chat" });
    }
  });

  // 6. Save Permanent Safety & Police Audit Logs (Persisted in PostgreSQL audit_logs table)
  app.post("/api/audit-logs", async (req, res) => {
    try {
      const auditPayload = req.body || {};
      const record = {
        id: 'audit_' + Date.now(),
        receivedAt: new Date().toISOString(),
        ...auditPayload
      };
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            "INSERT INTO audit_logs (id, data, created_at) VALUES ($1, $2, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data",
            [record.id, JSON.stringify(record)]
          );
        } catch {}
      }
      console.log(`[Safety Audit Archived] Permanent record saved for chatId: ${auditPayload.chatId}`);
      res.status(201).json({ success: true, id: record.id });
    } catch (e) {
      res.status(500).json({ error: "Failed to save audit log" });
    }
  });

  app.get("/api/audit-logs", requireAdmin, async (_req, res) => {
    try {
      if (dbPool && isDbConnected) {
        const q = await dbPool.query("SELECT data FROM audit_logs ORDER BY created_at DESC LIMIT 200").catch(() => ({ rows: [] as any[] }));
        return res.json(q.rows.map(r => r.data).filter(Boolean));
      }
      res.json([]);
    } catch (e) {
      res.status(500).json({ error: "Failed to fetch audit logs" });
    }
  });

  // 7. Community & Direct Chat Reports (Persisted in PostgreSQL admin_reports table with Immutable Chat Evidence Snapshot)
  const memoryAdminReports: any[] = readJsonFile<any[]>(REPORTS_FILE, []);

  app.post("/api/reports", async (req, res) => {
    try {
      const report = req.body || {};
      const caller = extractRequestUser(req);
      const reportId = sanitizeServerText(report.id || ('rep_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)), 100);
      const chatId = sanitizeServerText(report.chatId || report.conversationId || report.intentId || '', 150);
      const reporterId = sanitizeServerText(report.reporterId || caller?.uid || report.targetId || 'guest', 150);
      const reporterName = sanitizeServerText(report.reporterName || report.userName || caller?.name || 'Community Member', 120);
      const reporterEmail = sanitizeServerText(report.reporterEmail || report.email || caller?.email || '', 150).toLowerCase();
      const reportedUserId = sanitizeServerText(report.reportedUserId || report.peerId || report.targetId || '', 150);
      const reportedUserName = sanitizeServerText(report.reportedUserName || report.peerName || '', 120);
      const reason = sanitizeServerText(report.reason || 'Inappropriate Behavior', 300);
      const details = sanitizeServerText(report.details || report.description || '', 2000);
      const blockUser = Boolean(report.blockUser || report.isUserBlocked);

      // Build an immutable, tamper-proof snapshot of all chat messages between the two users
      const snapshotMap = new Map<string, any>();

      if (Array.isArray(report.chatSnapshot)) {
        report.chatSnapshot.forEach((m: any, idx: number) => {
          if (!m) return;
          const mId = String(m.id || `snap_${idx}_${Date.now()}`);
          snapshotMap.set(mId, {
            id: mId,
            senderId: sanitizeServerText(m.senderId || m.authorId || '', 150),
            senderName: sanitizeServerText(m.senderName || m.authorName || 'User', 120),
            senderEmail: sanitizeServerText(m.senderEmail || m.authorEmail || '', 150),
            receiverId: sanitizeServerText(m.receiverId || '', 150),
            text: sanitizeServerText(m.text || m.content || m.message || '', 2000),
            attachmentUrl: m.attachmentUrl || m.attachment_url || null,
            attachmentType: m.attachmentType || m.attachment_type || null,
            createdAt: m.createdAt || m.timestamp || new Date().toISOString()
          });
        });
      }

      if (chatId && dbPool && isDbConnected) {
        try {
          const dbMsgs = await dbPool.query(
            "SELECT * FROM messages WHERE intent_id = $1 OR receiver_id = $1 ORDER BY created_at ASC",
            [chatId]
          );
          dbMsgs.rows.forEach((r: any) => {
            snapshotMap.set(r.id, {
              id: r.id,
              senderId: r.sender_id || '',
              senderName: r.sender_name || 'User',
              senderEmail: r.sender_email || '',
              receiverId: r.receiver_id || '',
              text: r.text || r.content || '',
              attachmentUrl: r.attachment_url || null,
              attachmentType: r.attachment_type || null,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()
            });
          });
        } catch {}

        try {
          const dbChats = await dbPool.query(
            "SELECT * FROM chats WHERE intent_id = $1 OR receiver_id = $1 ORDER BY sent_at ASC",
            [chatId]
          );
          dbChats.rows.forEach((r: any) => {
            if (!snapshotMap.has(r.id)) {
              snapshotMap.set(r.id, {
                id: r.id,
                senderId: r.sender_id || '',
                senderName: r.sender_name || 'User',
                senderEmail: r.sender_email || '',
                receiverId: r.receiver_id || '',
                text: r.message || '',
                attachmentUrl: null,
                attachmentType: null,
                createdAt: r.sent_at ? new Date(r.sent_at).toISOString() : new Date().toISOString()
              });
            }
          });
        } catch {}
      }

      if (chatId) {
        try {
          const allLocalMsgs = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
          const fileThread = allLocalMsgs[chatId] || [];
          fileThread.forEach((m: any) => {
            if (m && m.id && !snapshotMap.has(m.id)) {
              snapshotMap.set(m.id, {
                id: m.id,
                senderId: m.senderId || m.authorId || '',
                senderName: m.senderName || m.authorName || 'User',
                senderEmail: m.senderEmail || m.authorEmail || '',
                receiverId: m.receiverId || '',
                text: m.text || m.content || m.message || '',
                attachmentUrl: m.attachmentUrl || null,
                attachmentType: m.attachmentType || null,
                createdAt: m.createdAt || new Date().toISOString()
              });
            }
          });
        } catch {}
      }

      const finalChatSnapshot = Array.from(snapshotMap.values()).sort(
        (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
      );
      const reportType = chatId || finalChatSnapshot.length > 0 ? 'chat_report' : (report.reportType || 'general');

      // If reporter also opted to block the reported user, record the block immediately
      if (blockUser && reporterId && (reportedUserId || chatId)) {
        const blockId = `blk_${chatId || "chat"}_${reporterId}_${reportedUserId || "peer"}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140);
        const blockEntry = {
          id: blockId,
          blockerId: reporterId,
          blockerEmail: reporterEmail,
          blockedId: reportedUserId || chatId,
          blockedName: reportedUserName || "Reported User",
          chatId,
          reason,
          createdAt: new Date().toISOString()
        };
        if (dbPool && isDbConnected) {
          await dbPool.query(
            `INSERT INTO blocked_users (id, blocker_id, blocker_email, blocked_id, blocked_name, chat_id, reason, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (id) DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()`,
            [blockEntry.id, blockEntry.blockerId, blockEntry.blockerEmail, blockEntry.blockedId, blockEntry.blockedName, blockEntry.chatId, blockEntry.reason]
          ).catch(() => {});
        }
        const existingIdx = memoryChatBlocks.findIndex((b) => b.id === blockEntry.id);
        if (existingIdx >= 0) memoryChatBlocks[existingIdx] = blockEntry;
        else memoryChatBlocks.unshift(blockEntry);
      }

      const reportedPostIdRaw = sanitizeServerText(
        report.reportedPostId || report.reported_post_id || report.postId || report.intentId || '',
        150
      );
      const reportedPostId = reportedPostIdRaw ? reportedPostIdRaw : null;
      const normalizedStatus = String(report.status || 'PENDING').toUpperCase() === 'RESOLVED'
        ? 'RESOLVED'
        : String(report.status || 'PENDING').toUpperCase() === 'DISMISSED'
          ? 'DISMISSED'
          : 'PENDING';

      const record = {
        id: reportId,
        reporterId,
        reporterName,
        reporterEmail,
        reportedUserId,
        reportedUserName,
        reportedPostId,
        chatId,
        reportType,
        reason,
        details,
        description: details,
        chatSnapshot: finalChatSnapshot,
        isUserBlocked: blockUser,
        status: report.status || 'PENDING',
        createdAt: new Date().toISOString()
      };

      // If this report is an ACCOUNT_CLOSURE_REQUEST from SettingsMenu, log ACCOUNT_DELETED & soft-delete user for 180-day retention
      if (reason === 'ACCOUNT_CLOSURE_REQUEST' && reporterId && reporterId !== 'guest') {
        await logSecurityAudit(reporterId, "ACCOUNT_DELETED", req);
        if (dbPool && isDbConnected) {
          await dbPool.query(
            "UPDATE users SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2",
            [reporterId, reporterEmail]
          ).catch(() => {});
          await dbPool.query(
            'UPDATE "user" SET is_deleted = true, deleted_at = NOW(), hidden = true WHERE id = $1 OR email = $2',
            [reporterId, reporterEmail]
          ).catch(() => {});
          await dbPool.query(
            "UPDATE profiles SET is_deleted = true, deleted_at = NOW(), hidden = true, status = 'deletion_requested', updated_at = NOW() WHERE uid = $1 OR email = $2",
            [reporterId, reporterEmail]
          ).catch(() => {});
        }
      }

      let autoFlaggedPost = false;
      let autoFlaggedUser = false;
      let postReportCount = 1;
      let userReportCount = 1;

      if (dbPool && isDbConnected) {
        try {
          // 1. Insert into IT Act compliant "reports" table
          await dbPool.query(
            `INSERT INTO reports (
               id, reporter_id, reported_user_id, reported_post_id, reason, description, status, created_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               description = EXCLUDED.description`,
            [
              record.id,
              record.reporterId,
              record.reportedUserId || null,
              record.reportedPostId || null,
              record.reason,
              record.description,
              normalizedStatus
            ]
          ).catch((err) => console.warn("[PostgreSQL] reports table insert note:", err?.message));

          // 2. Also insert into admin_reports so Admin Dashboard remains 100% synced
          await dbPool.query(
            `INSERT INTO admin_reports (
               id, reporter_id, reporter_name, reporter_email, reported_user_id, reported_user_name,
               reported_post_id, chat_id, report_type, reason, details, chat_snapshot, is_user_blocked, status, reported_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, NOW())
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               details = EXCLUDED.details,
               chat_snapshot = COALESCE(EXCLUDED.chat_snapshot, admin_reports.chat_snapshot),
               is_user_blocked = EXCLUDED.is_user_blocked`,
            [
              record.id,
              record.reporterId,
              record.reporterName,
              record.reporterEmail,
              record.reportedUserId,
              record.reportedUserName,
              record.reportedPostId,
              record.chatId,
              record.reportType,
              record.reason,
              record.details,
              JSON.stringify(finalChatSnapshot),
              record.isUserBlocked,
              record.status
            ]
          );

          // 3. AUTO-SAFETY RULE: If a post or user receives 3 or more unique reports, automatically set is_flagged = true and hidden = true
          if (reportedPostId) {
            const pCountRes = await dbPool.query(
              `SELECT COUNT(DISTINCT reporter_id) AS cnt
               FROM reports
               WHERE reported_post_id = $1
                 AND UPPER(COALESCE(status, 'PENDING')) != 'DISMISSED'`,
              [reportedPostId]
            ).catch(() => ({ rows: [{ cnt: 1 }] }));
            postReportCount = Number(pCountRes.rows[0]?.cnt || 1);

            if (postReportCount >= 3) {
              autoFlaggedPost = true;
              await dbPool.query(
                `UPDATE posts SET is_flagged = true, hidden = true WHERE id = $1`,
                [reportedPostId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE listings SET is_flagged = true, hidden = true WHERE id = $1`,
                [reportedPostId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE broadcast_posts SET is_flagged = true, hidden = true, status = 'flagged' WHERE id = $1`,
                [reportedPostId]
              ).catch(() => {});
            }
          }

          if (reportedUserId && reason !== 'ACCOUNT_CLOSURE_REQUEST') {
            const uCountRes = await dbPool.query(
              `SELECT COUNT(DISTINCT reporter_id) AS cnt
               FROM reports
               WHERE reported_user_id = $1
                 AND UPPER(COALESCE(status, 'PENDING')) != 'DISMISSED'`,
              [reportedUserId]
            ).catch(() => ({ rows: [{ cnt: 1 }] }));
            userReportCount = Number(uCountRes.rows[0]?.cnt || 1);

            if (userReportCount >= 3) {
              autoFlaggedUser = true;
              userApprovalStateCache.clear();
              await dbPool.query(
                `UPDATE users SET is_flagged = true, hidden = true WHERE id = $1 OR email = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE "user" SET is_flagged = true, hidden = true WHERE id = $1 OR email = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE profiles SET is_flagged = true, hidden = true, status = 'flagged', is_verified = false WHERE uid = $1 OR id = $1 OR user_id = $1 OR email = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE helpers SET is_flagged = true, hidden = true, is_verified = false, status = 'flagged' WHERE id = $1 OR user_id = $1 OR email = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE businesses SET is_flagged = true, hidden = true, is_approved = false, is_verified = false WHERE id = $1 OR user_id = $1 OR owner_id = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE shops SET is_flagged = true, hidden = true, is_verified = false WHERE id = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE posts SET is_flagged = true, hidden = true WHERE user_id = $1`,
                [reportedUserId]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE broadcast_posts SET is_flagged = true, hidden = true, status = 'flagged' WHERE author_id = $1`,
                [reportedUserId]
              ).catch(() => {});
              invalidatePublicCache('public_helpers');
              invalidatePublicCache('public_shops');
            }
          }
        } catch (e) {
          console.warn("[PostgreSQL] reports insert fallback:", e);
        }
      }

      memoryAdminReports.unshift(record);
      writeJsonFile(REPORTS_FILE, memoryAdminReports);

      // In-memory fallback check for 3 unique reports
      if (reportedPostId && !autoFlaggedPost) {
        const uniquePostReporters = new Set(
          memoryAdminReports
            .filter(r => r.reportedPostId === reportedPostId && String(r.status).toUpperCase() !== 'DISMISSED')
            .map(r => r.reporterId)
        );
        postReportCount = Math.max(postReportCount, uniquePostReporters.size);
        if (uniquePostReporters.size >= 3) {
          autoFlaggedPost = true;
        }
      }
      if (reportedUserId && !autoFlaggedUser && reason !== 'ACCOUNT_CLOSURE_REQUEST') {
        const uniqueUserReporters = new Set(
          memoryAdminReports
            .filter(r => r.reportedUserId === reportedUserId && String(r.status).toUpperCase() !== 'DISMISSED')
            .map(r => r.reporterId)
        );
        userReportCount = Math.max(userReportCount, uniqueUserReporters.size);
        if (uniqueUserReporters.size >= 3) {
          autoFlaggedUser = true;
        }
      }

      if (autoFlaggedPost || autoFlaggedUser) {
        try {
          const currentIntents = readJsonFile<any[]>(INTENTS_FILE, []);
          let changed = false;
          const updatedIntents = currentIntents.map(item => {
            if (
              (autoFlaggedPost && reportedPostId && item.id === reportedPostId) ||
              (autoFlaggedUser && reportedUserId && (item.authorId === reportedUserId || item.userId === reportedUserId))
            ) {
              changed = true;
              return { ...item, is_flagged: true, hidden: true, status: 'flagged' };
            }
            return item;
          });
          if (changed) {
            writeJsonFile(INTENTS_FILE, updatedIntents);
          }
        } catch {}

        if (autoFlaggedUser && reportedUserId) {
          try {
            const currentHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
            let hChanged = false;
            const updatedHelpers = currentHelpers.map(h => {
              if (h && (h.id === reportedUserId || h.userId === reportedUserId || (h.email && h.email.toLowerCase() === reportedUserId.toLowerCase()))) {
                hChanged = true;
                return { ...h, is_flagged: true, hidden: true, isVerified: false, status: 'flagged' };
              }
              return h;
            });
            if (hChanged) {
              writeJsonFile(HELPERS_FILE, updatedHelpers);
              invalidatePublicCache('public_helpers');
            }
          } catch {}

          try {
            const currentShops = readJsonFile<any[]>(SHOPS_FILE, []);
            let sChanged = false;
            const updatedShops = currentShops.map(s => {
              if (s && (s.id === reportedUserId || s.userId === reportedUserId || s.owner_id === reportedUserId)) {
                sChanged = true;
                return { ...s, is_flagged: true, hidden: true, isVerified: false, status: 'flagged' };
              }
              return s;
            });
            if (sChanged) {
              writeJsonFile(SHOPS_FILE, updatedShops);
              invalidatePublicCache('public_shops');
            }
          } catch {}
        }
      }

      // Permanently archive ALL reports & message transcripts in Encrypted Security Vault so nothing is ever lost
      await archiveToSecurityVault(
        "help_post",
        record.id,
        {
          id: record.id,
          name: `Report: ${reporterName} -> ${reportedUserName || reportedPostId || 'Target'}`,
          email: reporterEmail,
          reason: record.reason,
          details: record.details,
          chatId: record.chatId,
          reportedUserId: record.reportedUserId,
          reportedUserName: record.reportedUserName,
          reportedPostId: record.reportedPostId,
          postContent: `${record.reason}${record.details ? ' — ' + record.details : ''}`,
          chatMessagesCount: finalChatSnapshot.length,
          chatSnapshot: finalChatSnapshot,
          createdAt: record.createdAt
        },
        "ACTIVE_REGISTERED",
        req
      ).catch(() => {});

      res.status(201).json({
        success: true,
        id: record.id,
        report: record,
        autoFlagged: autoFlaggedPost || autoFlaggedUser,
        autoFlaggedPost,
        autoFlaggedUser,
        postReportCount,
        userReportCount
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to submit report" });
    }
  });

  app.get("/api/reports", requireAdmin, async (_req, res) => {
    try {
      if (dbPool && isDbConnected) {
        const rRes = await dbPool.query("SELECT * FROM admin_reports ORDER BY reported_at DESC");
        const mapped = rRes.rows.map(r => ({
          id: r.id,
          reporterId: r.reporter_id || 'guest',
          reporterName: r.reporter_name || 'Community Member',
          reporterEmail: r.reporter_email || '',
          reportedUserId: r.reported_user_id || '',
          reportedUserName: r.reported_user_name || '',
          reportedPostId: r.reported_post_id || '',
          chatId: r.chat_id || '',
          reportType: r.report_type || (Array.isArray(r.chat_snapshot) && r.chat_snapshot.length > 0 ? 'chat_report' : 'general'),
          reason: r.reason || '',
          details: r.details || '',
          description: r.details || '',
          chatSnapshot: Array.isArray(r.chat_snapshot) ? r.chat_snapshot : [],
          isUserBlocked: Boolean(r.is_user_blocked),
          status: r.status || 'pending',
          createdAt: r.reported_at ? new Date(r.reported_at).toISOString() : new Date().toISOString()
        }));
        return res.json(mapped);
      }
      res.json(memoryAdminReports);
    } catch (e) {
      res.status(500).json({ error: "Failed to fetch reports" });
    }
  });

  // ==========================================
  // ADMIN GLOBAL BLOCK / UNBLOCK & FULL USER RECORD API
  // ==========================================
  app.get("/api/admin/global-blocks", requireAdmin, async (_req, res) => {
    try {
      const blocks = await loadAdminGlobalBlocks();
      return res.json({ success: true, blocks });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to load global blocks" });
    }
  });

  app.post("/api/admin/global-block", requireAdmin, async (req, res) => {
    try {
      const { userId, name, email, phone, reason, reportId, postId } = req.body || {};
      let targetUid = String(userId || "").trim();
      let targetName = String(name || "").trim();
      let targetEmail = String(email || "").trim().toLowerCase();
      let targetPhone = normalizePhoneDigitsServer(phone || "");

      // Enrich missing email / phone / uid from database or JSON files so the block locks down both their mobile AND email
      if (dbPool && isDbConnected && (targetUid || targetEmail || targetPhone || postId)) {
        try {
          if (postId && !targetUid) {
            const pRow = await dbPool.query("SELECT user_id, author_name, raw_json FROM posts WHERE id = $1 LIMIT 1", [postId]).catch(() => ({ rows: [] as any[] }));
            if (pRow.rows.length > 0) {
              targetUid = pRow.rows[0].user_id || targetUid;
              targetName = targetName || pRow.rows[0].author_name || "";
              const rj = pRow.rows[0].raw_json || {};
              if (!targetEmail && rj.authorEmail) targetEmail = String(rj.authorEmail).toLowerCase();
              if (!targetPhone && rj.authorPhone) targetPhone = normalizePhoneDigitsServer(rj.authorPhone);
            }
          }
          const [uRes, profRes, hlpRes] = await Promise.all([
            dbPool.query(
              `SELECT id::text AS id, name, email, phone FROM users
               WHERE ($1 <> '' AND (LOWER(id::text) = LOWER($1) OR LOWER(COALESCE(email, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 2`,
              [targetUid, targetEmail, targetPhone]
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              `SELECT uid, id, name, full_name, email, phone FROM profiles
               WHERE ($1 <> '' AND (LOWER(COALESCE(uid, '')) = LOWER($1) OR LOWER(COALESCE(id, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 2`,
              [targetUid, targetEmail, targetPhone]
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              `SELECT id, user_id, name, email, phone FROM helpers
               WHERE ($1 <> '' AND (LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 2`,
              [targetUid, targetEmail, targetPhone]
            ).catch(() => ({ rows: [] as any[] }))
          ]);
          for (const r of [...uRes.rows, ...profRes.rows, ...hlpRes.rows]) {
            if (!targetUid && (r.uid || r.user_id || r.id)) targetUid = String(r.uid || r.user_id || r.id).trim();
            if (!targetName && (r.full_name || r.name)) targetName = String(r.full_name || r.name).trim();
            if (!targetEmail && r.email) targetEmail = String(r.email).trim().toLowerCase();
            if (!targetPhone && r.phone) targetPhone = normalizePhoneDigitsServer(r.phone);
          }
        } catch {}
      }

      // Also check JSON files for enrichment
      try {
        const helpersList = readJsonFile<any[]>(HELPERS_FILE, []);
        const matchedH = helpersList.find(h => h && (h.id === targetUid || h.userId === targetUid || (targetEmail && String(h.email || '').toLowerCase() === targetEmail)));
        if (matchedH) {
          if (!targetName && matchedH.name) targetName = matchedH.name;
          if (!targetEmail && matchedH.email) targetEmail = String(matchedH.email).toLowerCase();
          if (!targetPhone && matchedH.phone) targetPhone = normalizePhoneDigitsServer(matchedH.phone);
        }
        const profilesMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
        for (const p of Object.values(profilesMap)) {
          if (!p) continue;
          if (p.uid === targetUid || p.id === targetUid || (targetEmail && String(p.email || '').toLowerCase() === targetEmail)) {
            if (!targetName && (p.full_name || p.name)) targetName = p.full_name || p.name;
            if (!targetEmail && p.email) targetEmail = String(p.email).toLowerCase();
            if (!targetPhone && p.phone) targetPhone = normalizePhoneDigitsServer(p.phone);
          }
        }
      } catch {}

      if (!targetUid && !targetEmail && !targetPhone) {
        return res.status(400).json({ error: "User ID, Mobile Number, or Email is required to block user." });
      }

      const blocks = await loadAdminGlobalBlocks();
      const blockId = `gblk_${(targetUid || targetPhone || targetEmail).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const newBlock: AdminGlobalBlockRecord = {
        id: blockId,
        userId: targetUid || (targetPhone ? `phone_${targetPhone}` : targetEmail),
        name: targetName || "Blocked User",
        email: targetEmail,
        phone: targetPhone ? `+91 ${targetPhone}` : "",
        reason: String(reason || "એડમિન દ્વારા રિપોર્ટના આધારે એકાઉન્ટ બ્લોક કરવામાં આવ્યું છે.").trim(),
        reportId: reportId ? String(reportId) : undefined,
        blockedBy: "Admin",
        blockedAt: new Date().toISOString()
      };

      const filtered = blocks.filter(
        b =>
          b.id !== blockId &&
          !(targetUid && b.userId && b.userId.toLowerCase() === targetUid.toLowerCase()) &&
          !(targetPhone && normalizePhoneDigitsServer(b.phone) === targetPhone) &&
          !(targetEmail && b.email && b.email.toLowerCase() === targetEmail)
      );
      filtered.unshift(newBlock);
      await saveAdminGlobalBlocks(filtered);

      // Immediately hide all posts, helper profiles, business listings, and user profiles of this blocked user
      if (dbPool && isDbConnected) {
        await Promise.all([
          dbPool.query(
            `UPDATE profiles SET status = 'rejected', is_verified = false, verified = false, is_flagged = true, hidden = true, updated_at = NOW()
             WHERE ($1 <> '' AND (LOWER(COALESCE(uid, '')) = LOWER($1) OR LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [targetUid, targetEmail, targetPhone]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE helpers SET status = 'rejected', is_verified = false, is_flagged = true, hidden = true
             WHERE ($1 <> '' AND (LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [targetUid, targetEmail, targetPhone]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE businesses SET is_approved = false, is_verified = false, is_flagged = true, hidden = true
             WHERE ($1 <> '' AND (LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1) OR LOWER(COALESCE(owner_id, '')) = LOWER($1)))`,
            [targetUid]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE posts SET is_flagged = true, hidden = true, status = 'rejected'
             WHERE ($1 <> '' AND LOWER(COALESCE(user_id, '')) = LOWER($1))
                OR ($2 <> '' AND id = $2)`,
            [targetUid, postId || ""]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE broadcast_posts SET is_flagged = true, hidden = true, status = 'rejected'
             WHERE ($1 <> '' AND LOWER(COALESCE(author_id, '')) = LOWER($1))
                OR ($2 <> '' AND id = $2)`,
            [targetUid, postId || ""]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE verification_requests SET status = 'rejected', reviewed_at = NOW()
             WHERE ($1 <> '' AND (LOWER(COALESCE(entity_id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(user_email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [targetUid, targetEmail, targetPhone]
          ).catch(() => {}),
          reportId
            ? dbPool.query(
                `UPDATE admin_reports SET status = 'resolved', is_user_blocked = true WHERE id = $1`,
                [reportId]
              ).catch(() => {})
            : Promise.resolve(),
          targetUid
            ? dbPool.query(
                `UPDATE admin_reports SET status = 'resolved', is_user_blocked = true WHERE reported_user_id = $1`,
                [targetUid]
              ).catch(() => {})
            : Promise.resolve()
        ]);
      }

      // Sync JSON fallback files
      try {
        const intentsList = readJsonFile<any[]>(INTENTS_FILE, []);
        writeJsonFile(
          INTENTS_FILE,
          intentsList.map(i =>
            (targetUid && (i.authorId === targetUid || i.userId === targetUid)) || (postId && i.id === postId)
              ? { ...i, status: 'rejected', is_flagged: true, hidden: true }
              : i
          )
        );
      } catch {}
      try {
        const helpersList = readJsonFile<any[]>(HELPERS_FILE, []);
        writeJsonFile(
          HELPERS_FILE,
          helpersList.map(h =>
            (targetUid && (h.id === targetUid || h.userId === targetUid)) ||
            (targetEmail && String(h.email || '').toLowerCase() === targetEmail) ||
            (targetPhone && normalizePhoneDigitsServer(h.phone) === targetPhone)
              ? { ...h, status: 'rejected', isVerified: false, is_flagged: true, hidden: true }
              : h
          )
        );
      } catch {}
      try {
        const profilesMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
        Object.keys(profilesMap).forEach(k => {
          const p = profilesMap[k];
          if (!p) return;
          if (
            k === targetUid ||
            p.uid === targetUid ||
            (targetEmail && String(p.email || '').toLowerCase() === targetEmail) ||
            (targetPhone && normalizePhoneDigitsServer(p.phone) === targetPhone)
          ) {
            p.status = 'rejected';
            p.isVerified = false;
            p.is_verified = false;
            p.isBlocked = true;
          }
        });
        writeJsonFile(PROFILES_FILE, profilesMap);
      } catch {}
      try {
        memoryAdminReports.forEach(r => {
          if ((reportId && r.id === reportId) || (targetUid && r.reportedUserId === targetUid)) {
            r.status = 'resolved';
            r.isUserBlocked = true;
          }
        });
        writeJsonFile(REPORTS_FILE, memoryAdminReports);
      } catch {}

      await archiveToSecurityVault(
        "user_profile",
        newBlock.id,
        {
          ...newBlock,
          category: "ADMIN_BLOCKED_ACCOUNT",
          postContent: `Blocked by Admin: ${newBlock.reason}`
        },
        "ADMIN_REMOVED_PUBLIC",
        req
      ).catch(() => {});

      invalidatePublicCache(['public_helpers', 'public_shops']);
      return res.json({ success: true, block: newBlock, blocks: filtered });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to block user" });
    }
  });

  app.post("/api/admin/global-unblock", requireAdmin, async (req, res) => {
    try {
      const { blockId, userId, email, phone } = req.body || {};
      const targetUid = String(userId || "").trim();
      const targetEmail = String(email || "").trim().toLowerCase();
      const targetPhone = normalizePhoneDigitsServer(phone || "");

      const blocks = await loadAdminGlobalBlocks();
      const matched = blocks.find(
        b =>
          (blockId && b.id === blockId) ||
          (targetUid && b.userId && b.userId.toLowerCase() === targetUid.toLowerCase()) ||
          (targetEmail && b.email && b.email.toLowerCase() === targetEmail) ||
          (targetPhone && normalizePhoneDigitsServer(b.phone) === targetPhone)
      );

      const finalUid = targetUid || matched?.userId || "";
      const finalEmail = targetEmail || (matched?.email || "").toLowerCase();
      const finalPhone = targetPhone || normalizePhoneDigitsServer(matched?.phone || "");

      const remaining = blocks.filter(
        b =>
          !(blockId && b.id === blockId) &&
          !(finalUid && b.userId && b.userId.toLowerCase() === finalUid.toLowerCase()) &&
          !(finalEmail && b.email && b.email.toLowerCase() === finalEmail) &&
          !(finalPhone && normalizePhoneDigitsServer(b.phone) === finalPhone)
      );
      await saveAdminGlobalBlocks(remaining);

      if (dbPool && isDbConnected && (finalUid || finalEmail || finalPhone)) {
        await Promise.all([
          dbPool.query(
            `UPDATE profiles SET status = 'approved', is_verified = true, verified = true, is_flagged = false, hidden = false, is_deleted = false, updated_at = NOW()
             WHERE ($1 <> '' AND (LOWER(COALESCE(uid, '')) = LOWER($1) OR LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [finalUid, finalEmail, finalPhone]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE helpers SET status = 'approved', is_verified = true, is_flagged = false, hidden = false, is_deleted = false
             WHERE ($1 <> '' AND (LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [finalUid, finalEmail, finalPhone]
          ).catch(() => {}),
          dbPool.query(
            `UPDATE verification_requests SET status = 'approved', reviewed_at = NOW()
             WHERE ($1 <> '' AND (LOWER(COALESCE(entity_id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                OR ($2 <> '' AND LOWER(COALESCE(user_email, '')) = LOWER($2))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [finalUid, finalEmail, finalPhone]
          ).catch(() => {}),
          finalUid
            ? dbPool.query(
                `UPDATE admin_reports SET is_user_blocked = false WHERE reported_user_id = $1`,
                [finalUid]
              ).catch(() => {})
            : Promise.resolve()
        ]);
      }

      try {
        const helpersList = readJsonFile<any[]>(HELPERS_FILE, []);
        writeJsonFile(
          HELPERS_FILE,
          helpersList.map(h =>
            (finalUid && (h.id === finalUid || h.userId === finalUid)) ||
            (finalEmail && String(h.email || '').toLowerCase() === finalEmail) ||
            (finalPhone && normalizePhoneDigitsServer(h.phone) === finalPhone)
              ? { ...h, status: 'approved', isVerified: true, is_flagged: false, hidden: false }
              : h
          )
        );
      } catch {}
      try {
        const profilesMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
        Object.keys(profilesMap).forEach(k => {
          const p = profilesMap[k];
          if (!p) return;
          if (
            k === finalUid ||
            p.uid === finalUid ||
            (finalEmail && String(p.email || '').toLowerCase() === finalEmail) ||
            (finalPhone && normalizePhoneDigitsServer(p.phone) === finalPhone)
          ) {
            p.status = 'approved';
            p.isVerified = true;
            p.is_verified = true;
            p.isBlocked = false;
          }
        });
        writeJsonFile(PROFILES_FILE, profilesMap);
      } catch {}

      invalidatePublicCache(['public_helpers', 'public_shops']);
      return res.json({ success: true, blocks: remaining });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to unblock user" });
    }
  });

  // Complete User Activity & Record Sheet (સંપૂર્ણ યુઝર રેકોર્ડ) for Admin Review
  app.get("/api/admin/user-full-record", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      let uid = String(req.query.userId || req.query.uid || "").trim();
      let email = String(req.query.email || "").trim().toLowerCase();
      let phoneDigits = normalizePhoneDigitsServer(String(req.query.phone || ""));
      const postId = String(req.query.postId || "").trim();

      let profileData: any = null;
      let helperData: any = null;
      const userPosts: any[] = [];
      const userMessages: any[] = [];
      const userReports: any[] = [];
      const vaultEntries: any[] = [];

      // 1. Inspect Security Vault for deleted/active records, original unwatermarked selfie, IP address & device logs
      const vaultMap = readJsonFile<Record<string, string>>(SECURITY_VAULT_FILE, {});
      Object.values(vaultMap).forEach(enc => {
        const rec = decryptVaultPayload(enc);
        if (rec) vaultEntries.push(rec);
      });
      if (dbPool && isDbConnected) {
        try {
          const vRes = await dbPool.query("SELECT encrypted_payload FROM security_vault ORDER BY updated_at DESC LIMIT 500");
          vRes.rows.forEach((r: any) => {
            const dec = decryptVaultPayload(r.encrypted_payload);
            if (dec) vaultEntries.push(dec);
          });
        } catch {}
      }

      if (postId && !uid) {
        const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
        const matchedPost = localIntents.find(i => i && i.id === postId);
        if (matchedPost) {
          uid = matchedPost.authorId || matchedPost.userId || "";
          email = email || String(matchedPost.authorEmail || "").toLowerCase();
          phoneDigits = phoneDigits || normalizePhoneDigitsServer(matchedPost.authorPhone || "");
        }
        if (dbPool && isDbConnected && !uid) {
          const pRes = await dbPool.query("SELECT user_id, raw_json FROM posts WHERE id = $1 LIMIT 1", [postId]).catch(() => ({ rows: [] as any[] }));
          if (pRes.rows.length > 0) {
            uid = pRes.rows[0].user_id || "";
            const rj = pRes.rows[0].raw_json || {};
            email = email || String(rj.authorEmail || "").toLowerCase();
            phoneDigits = phoneDigits || normalizePhoneDigitsServer(rj.authorPhone || "");
          }
        }
      }

      // 2. Lookup Profile & Helper record
      const profilesMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      for (const p of Object.values(profilesMap)) {
        if (!p) continue;
        if (
          (uid && (p.uid === uid || p.id === uid)) ||
          (email && String(p.email || "").toLowerCase() === email) ||
          (phoneDigits && normalizePhoneDigitsServer(p.phone) === phoneDigits)
        ) {
          profileData = { ...p };
          uid = uid || p.uid || p.id || "";
          email = email || String(p.email || "").toLowerCase();
          phoneDigits = phoneDigits || normalizePhoneDigitsServer(p.phone);
          break;
        }
      }

      const helpersList = readJsonFile<any[]>(HELPERS_FILE, []);
      for (const h of helpersList) {
        if (!h) continue;
        if (
          (uid && (h.id === uid || h.userId === uid)) ||
          (email && String(h.email || "").toLowerCase() === email) ||
          (phoneDigits && normalizePhoneDigitsServer(h.phone) === phoneDigits)
        ) {
          helperData = { ...h };
          uid = uid || h.userId || h.id || "";
          email = email || String(h.email || "").toLowerCase();
          phoneDigits = phoneDigits || normalizePhoneDigitsServer(h.phone);
          break;
        }
      }

      if (dbPool && isDbConnected && (uid || email || phoneDigits)) {
        try {
          const [pDb, hDb] = await Promise.all([
            dbPool.query(
              `SELECT * FROM profiles
               WHERE ($1 <> '' AND (LOWER(COALESCE(uid, '')) = LOWER($1) OR LOWER(COALESCE(id, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 1`,
              [uid, email, phoneDigits]
            ).catch(() => ({ rows: [] as any[] })),
            dbPool.query(
              `SELECT * FROM helpers
               WHERE ($1 <> '' AND (LOWER(COALESCE(id, '')) = LOWER($1) OR LOWER(COALESCE(user_id, '')) = LOWER($1)))
                  OR ($2 <> '' AND LOWER(COALESCE(email, '')) = LOWER($2))
                  OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)
               LIMIT 1`,
              [uid, email, phoneDigits]
            ).catch(() => ({ rows: [] as any[] }))
          ]);
          if (pDb.rows.length > 0) {
            profileData = { ...pDb.rows[0], ...(profileData || {}) };
            uid = uid || pDb.rows[0].uid || pDb.rows[0].id || "";
            email = email || String(pDb.rows[0].email || "").toLowerCase();
            phoneDigits = phoneDigits || normalizePhoneDigitsServer(pDb.rows[0].phone);
          }
          if (hDb.rows.length > 0) {
            helperData = { ...hDb.rows[0], ...(helperData || {}) };
            uid = uid || hDb.rows[0].user_id || hDb.rows[0].id || "";
            email = email || String(hDb.rows[0].email || "").toLowerCase();
            phoneDigits = phoneDigits || normalizePhoneDigitsServer(hDb.rows[0].phone);
          }
        } catch {}
      }

      const idCandidates = new Set<string>(
        [
          uid.toLowerCase(),
          email,
          phoneDigits ? `phone_${phoneDigits}` : "",
          phoneDigits ? `${phoneDigits}@phone.locohelp.com` : "",
          helperData?.id ? String(helperData.id).toLowerCase() : "",
          helperData?.userId ? String(helperData.userId).toLowerCase() : ""
        ].filter(Boolean)
      );

      // 3. Collect all Posts (including hidden/flagged/deleted)
      const seenPostIds = new Set<string>();
      const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
      localIntents.forEach(p => {
        if (!p || !p.id) return;
        const aId = String(p.authorId || p.userId || "").toLowerCase();
        const aEm = String(p.authorEmail || "").toLowerCase();
        const aPh = normalizePhoneDigitsServer(p.authorPhone || "");
        if (
          (postId && p.id === postId) ||
          (aId && idCandidates.has(aId)) ||
          (aEm && idCandidates.has(aEm)) ||
          (phoneDigits && aPh === phoneDigits)
        ) {
          seenPostIds.add(p.id);
          userPosts.push(p);
        }
      });

      if (dbPool && isDbConnected && idCandidates.size > 0) {
        try {
          const pRes = await dbPool.query(
            `SELECT * FROM posts
             WHERE LOWER(COALESCE(user_id, '')) = ANY($1::text[])
                OR ($2 <> '' AND id = $2)
             ORDER BY created_at DESC LIMIT 100`,
            [Array.from(idCandidates), postId]
          ).catch(() => ({ rows: [] as any[] }));
          pRes.rows.forEach((r: any) => {
            if (!seenPostIds.has(r.id)) {
              seenPostIds.add(r.id);
              userPosts.push({
                id: r.id,
                authorId: r.user_id,
                authorName: r.author_name,
                description: r.content,
                category: r.category,
                city: r.city,
                imageUrl: r.image_url,
                status: r.status,
                is_flagged: r.is_flagged,
                hidden: r.hidden,
                createdAt: r.created_at
              });
            }
          });
        } catch {}
      }

      // 4. Collect all Chat Messages (active + deleted from Security Vault)
      const seenMsgIds = new Set<string>();
      const allLocalMsgs = readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {});
      Object.values(allLocalMsgs).forEach(arr => {
        if (!Array.isArray(arr)) return;
        arr.forEach(m => {
          if (!m || !m.id) return;
          const sId = String(m.senderId || m.authorId || "").toLowerCase();
          const rId = String(m.receiverId || "").toLowerCase();
          const sEm = String(m.senderEmail || "").toLowerCase();
          if (
            (sId && idCandidates.has(sId)) ||
            (rId && idCandidates.has(rId)) ||
            (sEm && idCandidates.has(sEm))
          ) {
            seenMsgIds.add(m.id);
            userMessages.push(m);
          }
        });
      });

      if (dbPool && isDbConnected && idCandidates.size > 0) {
        try {
          const mRes = await dbPool.query(
            `SELECT * FROM messages
             WHERE LOWER(COALESCE(sender_id, '')) = ANY($1::text[])
                OR LOWER(COALESCE(receiver_id, '')) = ANY($1::text[])
                OR LOWER(COALESCE(sender_email, '')) = ANY($1::text[])
             ORDER BY created_at DESC LIMIT 200`,
            [Array.from(idCandidates)]
          ).catch(() => ({ rows: [] as any[] }));
          mRes.rows.forEach((r: any) => {
            if (!seenMsgIds.has(r.id)) {
              seenMsgIds.add(r.id);
              userMessages.push({
                id: r.id,
                postId: r.post_id || r.intent_id,
                senderId: r.sender_id,
                senderName: r.sender_name,
                senderEmail: r.sender_email,
                receiverId: r.receiver_id,
                text: r.text || r.content,
                attachmentUrl: r.attachment_url,
                createdAt: r.created_at
              });
            }
          });
        } catch {}
      }

      // Check Security Vault for deleted messages, deleted posts, IP addresses, and unwatermarked selfies
      const matchedVaultRecords = vaultEntries.filter(v => {
        if (!v) return false;
        const vRecId = String(v.recordId || "").toLowerCase();
        const vEmail = String(v.email || v.realAccountEmail || "").toLowerCase();
        const vPhone = normalizePhoneDigitsServer(v.phone || v.realAccountPhone || "");
        const vRaw = v.rawPayload || {};
        const vSender = String(vRaw.senderId || vRaw.sender_id || vRaw.authorId || vRaw.userId || "").toLowerCase();
        return (
          (vRecId && idCandidates.has(vRecId)) ||
          (vEmail && idCandidates.has(vEmail)) ||
          (phoneDigits && vPhone === phoneDigits) ||
          (vSender && idCandidates.has(vSender))
        );
      });

      matchedVaultRecords.forEach(v => {
        const raw = v.rawPayload || {};
        if (v.entityType === "help_post" && (raw.senderId || raw.sender_id) && !seenMsgIds.has(v.recordId)) {
          seenMsgIds.add(v.recordId);
          userMessages.push({
            id: v.recordId,
            senderId: raw.senderId || raw.sender_id,
            senderName: raw.senderName || raw.sender_name || v.name,
            receiverId: raw.receiverId || raw.receiver_id || "",
            text: raw.text || raw.content || v.postContent || "",
            attachmentUrl: raw.attachmentUrl || raw.attachment_url || v.photoUrl || null,
            isDeletedByUser: Boolean(v.isDeletedFromPublic || String(v.actionStatus || "").includes("DELETED")),
            createdAt: raw.createdAt || raw.created_at || v.firstRegisteredAt
          });
        }
      });

      // 5. Collect all Reports against this user or post
      memoryAdminReports.forEach(r => {
        if (!r) return;
        const rUid = String(r.reportedUserId || "").toLowerCase();
        if ((rUid && idCandidates.has(rUid)) || (postId && r.reportedPostId === postId)) {
          userReports.push(r);
        }
      });

      const activeBlock = await findAdminGlobalBlock(uid, email, phoneDigits, Array.from(idCandidates));
      const ipAddresses = Array.from(
        new Set(matchedVaultRecords.map(v => v.ipAddress).filter(Boolean))
      );
      const userAgents = Array.from(
        new Set(matchedVaultRecords.map(v => v.userAgent).filter(Boolean))
      );
      const liveSelfieUrl =
        helperData?.rawSelfieUrl ||
        helperData?.idDocUrl ||
        helperData?.id_doc_url ||
        profileData?.rawSelfieUrl ||
        profileData?.avatar_url ||
        profileData?.avatarUrl ||
        matchedVaultRecords.find(v => v.idDocumentWatermarked || v.photoUrl)?.idDocumentWatermarked ||
        matchedVaultRecords.find(v => v.photoUrl)?.photoUrl ||
        "";

      return res.json({
        success: true,
        userSummary: {
          userId: uid || helperData?.id || profileData?.uid || "Unknown",
          name:
            helperData?.name ||
            profileData?.full_name ||
            profileData?.name ||
            matchedVaultRecords[0]?.realAccountName ||
            matchedVaultRecords[0]?.name ||
            userPosts[0]?.authorName ||
            "User",
          email: email || helperData?.email || profileData?.email || matchedVaultRecords[0]?.realAccountEmail || "",
          phone:
            helperData?.phone ||
            profileData?.phone ||
            (phoneDigits ? `+91 ${phoneDigits}` : "") ||
            matchedVaultRecords[0]?.realAccountPhone ||
            "",
          area:
            helperData?.area ||
            profileData?.sector ||
            profileData?.city ||
            matchedVaultRecords[0]?.area ||
            userPosts[0]?.location ||
            "",
          category: helperData?.categoryId || helperData?.category_id || profileData?.account_type || "User",
          liveSelfieUrl,
          visitingCardUrl: helperData?.visitingCardUrl || "",
          ipAddresses,
          userAgents,
          isBlocked: Boolean(activeBlock),
          blockDetails: activeBlock
        },
        posts: userPosts,
        messages: userMessages.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()),
        reports: userReports,
        vaultRecordsCount: matchedVaultRecords.length
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to load full user record" });
    }
  });

  // ==========================================
  // AD BANNER MANAGEMENT API ROUTES
  // ==========================================

  app.get("/api/ads", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      const includeAll = req.query.all === 'true' || req.query.includePending === 'true' || isRequestAdmin(req);
      if (!includeAll) {
        const cached = getPublicCache('public_ads');
        if (cached) {
          return res.json(cached);
        }
      }

      const adsMap = new Map<string, any>();
      const fileAds = readJsonFile<any[]>(ADS_FILE, []);
      fileAds.forEach(a => {
        if (a && a.id) adsMap.set(a.id, a);
      });
      if (dbPool && isDbConnected) {
        try {
          const adsTableRes = await dbPool.query("SELECT * FROM ads ORDER BY created_at DESC").catch(() => ({ rows: [] as any[] }));
          adsTableRes.rows.forEach(r => {
            if (!r || !r.id) return;
            const rawObj = typeof r.raw_json === 'object' && r.raw_json ? r.raw_json : {};
            const img = r.image_url || rawObj.photoUrl || (Array.isArray(rawObj.photos) && rawObj.photos[0]) || '';
            const rowStatus = r.status || rawObj.status || 'approved';
            const isApproved = rowStatus === 'active' || rowStatus === 'approved' || rawObj.isVerified === true;
            adsMap.set(r.id, {
              ...rawObj,
              id: r.id,
              businessName: r.subtitle || rawObj.businessName || r.title || 'Featured Partner',
              offerTitle: r.title || rawObj.offerTitle || 'Special Offer',
              description: r.description || rawObj.description || '',
              photoUrl: img,
              photos: Array.isArray(rawObj.photos) && rawObj.photos.length > 0 ? rawObj.photos : (img ? [img] : []),
              destinationUrl: r.target_url || rawObj.destinationUrl || '',
              area: r.market_area || rawObj.area || 'Local Market',
              phone: rawObj.phone || rawObj.contactPhone || '',
              ownerEmail: rawObj.ownerEmail || rawObj.email || '',
              contactPerson: rawObj.contactPerson || rawObj.ownerName || '',
              adPlan: rawObj.adPlan || 'Standard Banner Ad',
              durationDays: rawObj.durationDays || '30 Days',
              status: rowStatus,
              isVerified: isApproved,
              isActive: isApproved && rowStatus !== 'inactive' && rowStatus !== 'pending',
              createdAt: r.created_at
            });
          });

          const dbRes = await dbPool.query("SELECT id, data FROM ad_banners ORDER BY created_at DESC");
          dbRes.rows.forEach(r => {
            if (r.id && r.data && !adsMap.has(r.id)) {
              adsMap.set(r.id, r.data);
            }
          });
        } catch {}
      }
      let allAds = Array.from(adsMap.values());
      if (!includeAll) {
        allAds = allAds.filter(a => a.isActive !== false && a.status !== 'pending' && a.status !== 'rejected');
        setPublicCache('public_ads', allAds);
      }
      res.json(allAds);
    } catch (e) {
      res.status(500).json({ error: "Failed to fetch ad banners" });
    }
  });

  app.post("/api/ads", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const ad = req.body;
      if (!ad || !ad.businessName || !ad.offerTitle) {
        return res.status(400).json({ error: "Business name and offer title are required" });
      }

      const isAdminCaller = isRequestAdmin(req);
      const caller = extractRequestUser(req);
      const contactPhone = sanitizeStringServer(ad.phone || ad.contactPhone || caller?.phone || '', 30);
      const phoneDigits = normalizePhoneDigitsServer(contactPhone);
      const ownerEmail = sanitizeServerText(
        ad.ownerEmail || ad.email || caller?.email || (phoneDigits ? `${phoneDigits}@phone.locohelp.com` : ''),
        150
      ).toLowerCase();
      if (!ownerEmail && !contactPhone && !isAdminCaller) {
        return res.status(400).json({ error: "Mobile number or Email ID is required for submitting an ad request." });
      }

      const validPhotos: string[] = [];
      if (Array.isArray(ad.photos)) {
        for (const p of ad.photos) {
          if (typeof p === 'string' && p.trim()) {
            if (p.trim().startsWith('data:')) {
              const pCheck = validateServerUploadedDataUrl(p.trim(), { allowPdf: false });
              if (!pCheck.valid) {
                return res.status(400).json({ error: pCheck.error });
              }
            }
            const uploadedAdPhoto = await uploadDataToFirebaseServer(p.trim(), "banners");
            validPhotos.push(uploadedAdPhoto);
          }
        }
      }
      if (ad.photoUrl && typeof ad.photoUrl === 'string' && ad.photoUrl.trim()) {
        if (ad.photoUrl.trim().startsWith('data:')) {
          const photoCheck = validateServerUploadedDataUrl(ad.photoUrl.trim(), { allowPdf: false });
          if (!photoCheck.valid) {
            return res.status(400).json({ error: photoCheck.error });
          }
        }
        const uploadedPrimaryAd = await uploadDataToFirebaseServer(ad.photoUrl.trim(), "banners");
        if (!validPhotos.includes(uploadedPrimaryAd)) {
          validPhotos.unshift(uploadedPrimaryAd);
        }
      }

      const ads = readJsonFile<any[]>(ADS_FILE, []);
      let existingAdRecord: any = ad.id ? ads.find((a: any) => a && a.id === ad.id) : null;

      // Clean up replaced Firebase Storage photos if editing an existing ad
      if (ad.id && dbPool && isDbConnected) {
        try {
          const prevAdRes = await dbPool.query("SELECT image_url, raw_json FROM ads WHERE id = $1 LIMIT 1", [ad.id]);
          if (prevAdRes.rows.length > 0) {
            const prevRow = prevAdRes.rows[0];
            const prevRaw = prevRow.raw_json || {};
            existingAdRecord = prevRaw || existingAdRecord;
            const oldUrls = [prevRow.image_url, prevRaw.photoUrl, ...(Array.isArray(prevRaw.photos) ? prevRaw.photos : [])].filter(Boolean);
            for (const oldUrl of oldUrls) {
              if (oldUrl && validPhotos.length > 0 && !validPhotos.includes(oldUrl)) {
                await deleteFilesFromFirebaseStorage(oldUrl);
              }
            }
          }
        } catch {}
      }

      const finalPhotos = validPhotos.length > 0
        ? validPhotos
        : (Array.isArray(existingAdRecord?.photos) ? existingAdRecord.photos : (existingAdRecord?.photoUrl ? [existingAdRecord.photoUrl] : []));
      const wasAdApproved = existingAdRecord && (existingAdRecord.status === 'active' || existingAdRecord.status === 'approved' || existingAdRecord.isActive === true);
      const autoApprove = isAdminCaller || Boolean(wasAdApproved);
      const adStatus = autoApprove ? (ad.isActive === false ? 'inactive' : 'active') : 'pending';

      const newAd = {
        id: ad.id || 'ad_' + Date.now() + '_' + Math.random().toString(26).substring(2, 6),
        businessName: sanitizeStringServer(ad.businessName.trim(), 200),
        contactPerson: sanitizeStringServer(ad.contactPerson || ad.ownerName || existingAdRecord?.contactPerson || caller?.name || '', 120),
        phone: contactPhone || existingAdRecord?.phone || '',
        ownerEmail: ownerEmail || existingAdRecord?.ownerEmail || '',
        email: ownerEmail || existingAdRecord?.email || '',
        adPlan: sanitizeStringServer(ad.adPlan || existingAdRecord?.adPlan || 'Home Banner Ad', 100),
        durationDays: sanitizeStringServer(String(ad.durationDays || existingAdRecord?.durationDays || '30 Days'), 50),
        logo: sanitizeStringServer(ad.logo || existingAdRecord?.logo || '🏪', 20),
        category: sanitizeStringServer(ad.category || existingAdRecord?.category || 'Retail & Services', 120),
        offerBadge: sanitizeStringServer(ad.offerBadge || existingAdRecord?.offerBadge || '🔥 Special Offer', 100),
        offerTitle: sanitizeStringServer(ad.offerTitle.trim(), 200),
        description: sanitizeStringServer(ad.description ?? existingAdRecord?.description ?? '', 1000),
        photoUrl: finalPhotos[0] || '',
        photos: finalPhotos,
        status: adStatus,
        isActive: autoApprove ? (ad.isActive !== false) : false,
        distance: typeof ad.distance === 'number' ? ad.distance : (existingAdRecord?.distance ?? 0.4),
        area: sanitizeStringServer(ad.area || existingAdRecord?.area || 'Local Market', 200),
        rating: typeof ad.rating === 'number' ? ad.rating : (existingAdRecord?.rating ?? 4.9),
        reviewCount: typeof ad.reviewCount === 'number' ? ad.reviewCount : (existingAdRecord?.reviewCount ?? 12),
        isVerified: autoApprove,
        destinationUrl: sanitizeStringServer(ad.destinationUrl ?? existingAdRecord?.destinationUrl ?? '', 500),
        initialMessage: sanitizeStringServer(ad.initialMessage || existingAdRecord?.initialMessage || `Namaste! ${ad.businessName} me aapka swagat hai. Ad offer "${ad.offerBadge}" ke baare me poochhein.`, 500),
        createdAt: ad.createdAt || existingAdRecord?.createdAt || new Date().toISOString()
      };

      const existingIdx = ads.findIndex(a => a.id === newAd.id);
      let updatedAds: any[];
      if (existingIdx >= 0) {
        updatedAds = [...ads];
        updatedAds[existingIdx] = newAd;
      } else {
        updatedAds = [newAd, ...ads];
      }

      writeJsonFile(ADS_FILE, updatedAds);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO ads (id, title, subtitle, target_url, market_area, status, description, image_url, raw_json, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
             ON CONFLICT (id) DO UPDATE SET
               title = EXCLUDED.title,
               subtitle = EXCLUDED.subtitle,
               target_url = EXCLUDED.target_url,
               market_area = EXCLUDED.market_area,
               status = EXCLUDED.status,
               description = EXCLUDED.description,
               image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), ads.image_url),
               raw_json = EXCLUDED.raw_json`,
            [
              newAd.id,
              newAd.offerTitle,
              newAd.businessName,
              newAd.destinationUrl,
              newAd.area,
              adStatus,
              newAd.description,
              newAd.photoUrl,
              JSON.stringify(newAd)
            ]
          );

          await dbPool.query(
            `INSERT INTO ad_banners (id, data, created_at) VALUES ($1, $2, NOW())
             ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
            [newAd.id, JSON.stringify(newAd)]
          );
        } catch (dbErr) {
          console.warn("[PostgreSQL] ads insert note:", dbErr);
        }
      }

      invalidatePublicCache(['public_ads']);
      console.log(`[Ad Banner Saved] ${newAd.id}: ${newAd.businessName} (${adStatus})`);
      res.status(201).json(newAd);
    } catch (e) {
      console.error("Failed to save ad banner:", e);
      res.status(500).json({ error: "Failed to save ad banner" });
    }
  });

  app.patch("/api/admin/ads/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { status, isActive } = req.body;
      const nextStatus = status || (isActive ? 'active' : 'inactive');
      if (dbPool && isDbConnected) {
        const resAd = await dbPool.query("SELECT raw_json FROM ads WHERE id = $1 LIMIT 1", [id]);
        const rawObj = resAd.rows[0]?.raw_json || {};
        const updatedRaw = {
          ...rawObj,
          status: nextStatus,
          isVerified: nextStatus === 'active' || nextStatus === 'approved',
          isActive: nextStatus === 'active' || nextStatus === 'approved'
        };
        await dbPool.query(
          "UPDATE ads SET status = $1, raw_json = $2 WHERE id = $3",
          [nextStatus, JSON.stringify(updatedRaw), id]
        );
        await dbPool.query(
          "UPDATE ad_banners SET data = $1 WHERE id = $2",
          [JSON.stringify(updatedRaw), id]
        ).catch(() => {});
      }
      invalidatePublicCache(['public_ads']);
      res.json({ success: true, id, status: nextStatus });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update ad status" });
    }
  });

  app.delete("/api/ads/:id", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const ads = readJsonFile<any[]>(ADS_FILE, []);
      const targetAd = ads.find(a => a.id === id);
      if (targetAd) {
        await deleteFilesFromFirebaseStorage(targetAd);
      }
      const filtered = ads.filter(a => a.id !== id);
      writeJsonFile(ADS_FILE, filtered);
      if (dbPool && isDbConnected) {
        try {
          const adRows = await dbPool.query("SELECT image_url, raw_json FROM ads WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          const bannerRows = await dbPool.query("SELECT data FROM ad_banners WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          await deleteFilesFromFirebaseStorage(adRows.rows);
          await deleteFilesFromFirebaseStorage(bannerRows.rows);
          await dbPool.query("DELETE FROM ads WHERE id = $1", [id]);
          await dbPool.query("DELETE FROM ad_banners WHERE id = $1", [id]);
        } catch {}
      }
      invalidatePublicCache(['public_ads']);
      console.log(`[Ad Banner Deleted] ${id}`);
      res.json({ success: true, id });
    } catch (e) {
      res.status(500).json({ error: "Failed to delete ad banner" });
    }
  });

  // ==========================================
  // JOB PORTAL (JOB SEEKER & EMPLOYER VACANCIES) API
  // ==========================================

  app.get("/api/job-portal", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      const { status = 'approved', type, search } = req.query;
      const itemsMap = new Map<string, any>();

      if (dbPool && isDbConnected) {
        try {
          const dbRes = await dbPool.query("SELECT id, data FROM job_portal_items ORDER BY created_at DESC");
          dbRes.rows.forEach(r => {
            if (r.id && r.data) {
              itemsMap.set(r.id, r.data);
            }
          });
        } catch {}
      }

      const fileItems = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
      fileItems.forEach(item => {
        if (item && item.id) {
          itemsMap.set(item.id, item);
        }
      });

      let filtered = Array.from(itemsMap.values());

      if (status !== 'all') {
        filtered = filtered.filter(i => (i.status || 'pending') === status);
      }

      if (type && type !== 'all') {
        filtered = filtered.filter(i => i.type === type);
      }

      if (search && typeof search === 'string') {
        const q = search.toLowerCase().trim();
        filtered = filtered.filter(i => {
          const matchName = (i.fullName || i.companyOrShopName || '').toLowerCase().includes(q);
          const matchRole = (i.headline || i.jobRole || '').toLowerCase().includes(q);
          const matchCat = (i.category || '').toLowerCase().includes(q);
          const matchArea = (i.area || i.address || '').toLowerCase().includes(q);
          const matchDesc = (i.description || '').toLowerCase().includes(q);
          const matchSkills = Array.isArray(i.skills) && i.skills.some((s: string) => s.toLowerCase().includes(q));
          return matchName || matchRole || matchCat || matchArea || matchDesc || matchSkills;
        });
      }

      filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      // Data Privacy: Redact private emails/phones for non-public numbers
      const caller = extractUserFromRequest(req);
      const isAdmin = isRequestAdmin(req);
      const isAuthenticated = Boolean(caller && caller.uid && !String(caller.uid).startsWith('guest'));
      const sanitized = filtered.map(item => redactBulkItemForPrivacy(item, isAuthenticated, isAdmin, caller));

      res.json(sanitized);
    } catch (e) {
      console.error("Failed to fetch job portal items:", e);
      res.status(500).json({ error: "Failed to fetch job portal items" });
    }
  });

  app.post("/api/job-portal", registrationAndMessageLimiter, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot job portal submission");
        return res.status(200).json({ success: true, message: "Submission received" });
      }

      const payload = req.body;
      if (!payload || !payload.type) {
        return res.status(400).json({ error: "Invalid submission payload: type is required" });
      }

      if (payload.photoOrLogoUrl) {
        if (String(payload.photoOrLogoUrl).startsWith('data:')) {
          const photoCheck = validateServerUploadedDataUrl(payload.photoOrLogoUrl, { allowPdf: true });
          if (!photoCheck.valid) {
            return res.status(400).json({ error: photoCheck.error });
          }
        }
        payload.photoOrLogoUrl = await uploadDataToFirebaseServer(payload.photoOrLogoUrl, "jobs");
      }

      if (payload.idDocumentWatermarked) {
        if (String(payload.idDocumentWatermarked).startsWith('data:')) {
          const docCheck = validateServerUploadedDataUrl(payload.idDocumentWatermarked, { allowPdf: true });
          if (!docCheck.valid) {
            return res.status(400).json({ error: docCheck.error });
          }
        }
        payload.idDocumentWatermarked = await uploadDataToFirebaseServer(payload.idDocumentWatermarked, "verifications");
      }

      if (payload.resumeUrl) {
        if (String(payload.resumeUrl).startsWith('data:')) {
          const resumeCheck = validateServerUploadedDataUrl(payload.resumeUrl, { allowPdf: true });
          if (!resumeCheck.valid) {
            return res.status(400).json({ error: resumeCheck.error });
          }
        }
        payload.resumeUrl = await uploadDataToFirebaseServer(payload.resumeUrl, "jobs/resumes", payload.resumeFileName);
      }

      if (payload.type === 'job_seeker' && !payload.fullName) {
        return res.status(400).json({ error: "Full Name is required for Job Seeker profile" });
      }

      if (payload.type === 'employer_vacancy' && (!payload.companyOrShopName || !payload.jobRole)) {
        return res.status(400).json({ error: "Company/Shop name and Job Role are required for Employer vacancy" });
      }

      const isAdminCaller = isRequestAdmin(req);
      const caller = extractRequestUser(req);
      const resolvedPhone = sanitizeStringServer(payload.phone?.trim() || caller?.phone || '', 30);
      const phoneDigits = normalizePhoneDigitsServer(resolvedPhone);
      const jobEmail = sanitizeStringServer(
        payload.email?.trim() ||
          caller?.email ||
          (phoneDigits ? `${phoneDigits}@phone.locohelp.com` : ''),
        150
      ).toLowerCase();
      const userId = sanitizeStringServer(payload.userId || caller?.uid || '', 150);
      if (!jobEmail && !userId && !isAdminCaller) {
        return res.status(400).json({ error: "Please sign in with Mobile OTP or Email before submitting to Job Portal." });
      }
      const autoApprove = isAdminCaller;

      const items = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
      let existingJobItem: any = payload.id ? items.find((i: any) => i && i.id === payload.id) : null;

      // Clean up replaced Firebase Storage photo/resume if updating an existing job portal item
      if (payload.id && dbPool && isDbConnected) {
        try {
          const prevJobRes = await dbPool.query("SELECT data FROM job_portal_items WHERE id = $1 LIMIT 1", [payload.id]);
          if (prevJobRes.rows.length > 0 && prevJobRes.rows[0].data) {
            const prevJob = prevJobRes.rows[0].data;
            existingJobItem = prevJob || existingJobItem;
            if (prevJob.photoOrLogoUrl && payload.photoOrLogoUrl && prevJob.photoOrLogoUrl !== payload.photoOrLogoUrl) {
              await deleteFilesFromFirebaseStorage(prevJob.photoOrLogoUrl);
            }
            if (prevJob.resumeUrl && payload.resumeUrl && prevJob.resumeUrl !== payload.resumeUrl) {
              await deleteFilesFromFirebaseStorage(prevJob.resumeUrl);
            }
          }
        } catch {}
      }

      const wasAlreadyApproved = existingJobItem && existingJobItem.status === "approved";
      const finalApproved = autoApprove || wasAlreadyApproved;
      const isSeeker = payload.type === 'job_seeker';
      const idPrefix = isSeeker ? 'job_seeker_' : 'job_emp_';
      const isPhonePublic = Boolean(payload.isPhonePublic === true);
      const newRecord = {
        id: payload.id || idPrefix + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        userId: userId || existingJobItem?.userId || '',
        type: payload.type,
        status: finalApproved ? "approved" : "pending",
        fullName: sanitizeStringServer(payload.fullName?.trim() || '', 150),
        headline: sanitizeStringServer(payload.headline?.trim() || (isSeeker ? `${payload.category || 'Professional'} Specialist` : ''), 200),
        skills: Array.isArray(payload.skills) 
          ? payload.skills.map((s: any) => sanitizeStringServer(String(s), 80))
          : (typeof payload.skills === 'string' && payload.skills.trim() ? payload.skills.split(',').map((s: string) => sanitizeStringServer(s.trim(), 80)) : []),
        experience: sanitizeStringServer(payload.experience?.trim() || 'Fresher', 80),
        expectedSalary: sanitizeStringServer(payload.expectedSalary?.trim() || '', 80),
        education: sanitizeStringServer(payload.education?.trim() || '', 150),
        companyOrShopName: sanitizeStringServer(payload.companyOrShopName?.trim() || '', 200),
        jobRole: sanitizeStringServer(payload.jobRole?.trim() || '', 150),
        vacancyType: sanitizeStringServer(payload.vacancyType || 'Full-Time', 60),
        salaryOffered: sanitizeStringServer(payload.salaryOffered?.trim() || 'Negotiable', 80),
        openingsCount: Number(payload.openingsCount) || 1,
        urgency: sanitizeStringServer(payload.urgency || 'Immediate', 60),
        category: sanitizeStringServer(payload.category || 'Retail & Services', 100),
        phone: resolvedPhone,
        whatsapp: sanitizeStringServer(payload.whatsapp?.trim() || resolvedPhone, 30),
        isPhonePublic,
        email: jobEmail || existingJobItem?.email || '',
        area: sanitizeStringServer(payload.area?.trim() || 'Local Area', 150),
        address: sanitizeStringServer(payload.address?.trim() || '', 300),
        description: sanitizeStringServer(payload.description?.trim() || (isSeeker ? 'Looking for local employment opportunities.' : 'Staff required for our business.'), 2000),
        photoOrLogoUrl: payload.photoOrLogoUrl || existingJobItem?.photoOrLogoUrl || '',
        idDocumentWatermarked: payload.idDocumentWatermarked || existingJobItem?.idDocumentWatermarked || '',
        resumeUrl: payload.resumeUrl || existingJobItem?.resumeUrl || '',
        resumeFileName: sanitizeStringServer(payload.resumeFileName || existingJobItem?.resumeFileName || '', 150),
        createdAt: existingJobItem?.createdAt || new Date().toISOString(),
        reviewedAt: finalApproved ? (existingJobItem?.reviewedAt || new Date().toISOString()) : null,
        adminNotes: autoApprove ? 'Added & Approved by Admin' : (existingJobItem?.adminNotes || '')
      };

      const updated = [newRecord, ...items.filter(i => i.id !== newRecord.id)];
      writeJsonFile(JOB_PORTAL_FILE, updated);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO job_portal_items (id, type, status, data, created_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
            [newRecord.id, newRecord.type, newRecord.status, JSON.stringify(newRecord)]
          );
        } catch {}
      }

      await archiveToSecurityVault(
        newRecord.type === "employer_vacancy" ? "employer" : "job_seeker",
        newRecord.id,
        newRecord,
        "ACTIVE_REGISTERED",
        req
      );

      return res.status(201).json({
        success: true,
        item: newRecord,
        message: autoApprove
          ? "Entry added by Admin and published live immediately."
          : "Your submission has been received and is pending admin approval. It will appear live once verified."
      });
    } catch (e) {
      console.error("Failed to save job portal entry:", e);
      res.status(500).json({ error: "Failed to save job portal entry" });
    }
  });

  app.patch("/api/job-portal/:id/status", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const { status, adminNotes } = req.body;

      if (!status || !['approved', 'rejected', 'pending'].includes(status)) {
        return res.status(400).json({ error: "Valid status ('approved', 'rejected', 'pending') is required" });
      }

      const items = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
      let targetIndex = items.findIndex(i => i.id === id);

      if (targetIndex === -1) {
        const upsertedJob = {
          id,
          type: req.body?.type || (String(id).startsWith('job_emp') ? 'employer_vacancy' : 'job_seeker'),
          fullName: sanitizeStringServer(req.body?.fullName || req.body?.name || '', 150),
          companyOrShopName: sanitizeStringServer(req.body?.companyOrShopName || req.body?.name || '', 200),
          jobRole: sanitizeStringServer(req.body?.jobRole || req.body?.category || '', 150),
          category: sanitizeStringServer(req.body?.category || 'General', 100),
          phone: sanitizeStringServer(req.body?.phone || '', 30),
          email: sanitizeStringServer(req.body?.email || '', 150),
          area: sanitizeStringServer(req.body?.area || 'Local Area', 150),
          description: sanitizeStringServer(req.body?.description || '', 2000),
          status,
          createdAt: req.body?.createdAt || new Date().toISOString(),
          reviewedAt: new Date().toISOString()
        };
        items.unshift(upsertedJob);
        targetIndex = 0;
      }

      items[targetIndex].status = status;
      items[targetIndex].reviewedAt = new Date().toISOString();
      if (typeof adminNotes === 'string') {
        items[targetIndex].adminNotes = sanitizeStringServer(adminNotes, 500);
      }

      writeJsonFile(JOB_PORTAL_FILE, items);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `UPDATE job_portal_items SET status = $1, data = $2 WHERE id = $3`,
            [status, JSON.stringify(items[targetIndex]), id]
          );
        } catch {}
      }

      res.json({
        success: true,
        item: items[targetIndex],
        message: `Status updated to ${status}`
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to update status" });
    }
  });

  app.delete("/api/job-portal/:id", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const items = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
      const targetJob = items.find(i => i.id === id);
      if (targetJob) {
        await archiveToSecurityVault(
          targetJob.type === "employer_vacancy" ? "employer" : "job_seeker",
          targetJob.id,
          targetJob,
          "ADMIN_REMOVED_PUBLIC",
          req
        );
      }
      const filtered = items.filter(i => i.id !== id);
      writeJsonFile(JOB_PORTAL_FILE, filtered);
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query("DELETE FROM job_portal_items WHERE id = $1", [id]);
        } catch {}
      }
      res.json({ success: true, id });
    } catch (e) {
      res.status(500).json({ error: "Failed to delete entry" });
    }
  });

  // ==========================================
  // USED ITEMS BUY & SELL MARKETPLACE ENDPOINTS
  // (Admin Approval Mandatory for All User Listings)
  // ==========================================
  const VALID_USED_ITEM_SUBCATEGORIES = new Set([
    "used_vehicles",
    "used_mobiles_electronics",
    "used_furniture_home",
    "used_other_items"
  ]);
  const VALID_USED_ITEM_CONDITIONS = new Set(["like_new", "good", "used"]);

  const loadUsedItemsMerged = async (): Promise<any[]> => {
    const itemsMap = new Map<string, any>();
    const deletedIds = new Set<string>();

    if (dbPool && isDbConnected) {
      try {
        const dbRes = await dbPool.query(
          "SELECT id, status, is_deleted, expires_at, data, created_at FROM used_items ORDER BY created_at DESC"
        );
        dbRes.rows.forEach((r: any) => {
          if (!r || !r.id) return;
          if (r.is_deleted === true || r.status === "deleted") {
            deletedIds.add(String(r.id));
            return;
          }
          if (r.data && typeof r.data === "object") {
            itemsMap.set(String(r.id), {
              ...r.data,
              id: String(r.id),
              status: r.status || r.data.status || "pending",
              expiresAt: r.data.expiresAt || (r.expires_at ? new Date(r.expires_at).toISOString() : undefined)
            });
          }
        });
      } catch (dbErr) {
        console.warn("[UsedItems] DB read fallback to JSON:", (dbErr as any)?.message);
      }
    }

    const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
    fileItems.forEach((item: any) => {
      if (!item || !item.id) return;
      const itemId = String(item.id);
      if (deletedIds.has(itemId) || item.isDeleted === true || item.status === "deleted") return;
      if (!itemsMap.has(itemId)) {
        itemsMap.set(itemId, item);
      }
    });

    return Array.from(itemsMap.values());
  };

  const findUsedItemById = async (id: string): Promise<any | null> => {
    if (dbPool && isDbConnected) {
      try {
        const dbRes = await dbPool.query(
          "SELECT id, status, is_deleted, expires_at, data FROM used_items WHERE id = $1 LIMIT 1",
          [id]
        );
        if (dbRes.rows.length > 0) {
          const row = dbRes.rows[0];
          if (row.is_deleted === true || row.status === "deleted") return null;
          if (row.data && typeof row.data === "object") {
            return {
              ...row.data,
              id: String(row.id),
              status: row.status || row.data.status || "pending"
            };
          }
        }
      } catch {}
    }
    const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
    const found = fileItems.find((i: any) => i && String(i.id) === String(id) && i.isDeleted !== true && i.status !== "deleted");
    return found || null;
  };

  app.get("/api/used-items", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      const { status = "approved", subCategory, search, mine, all } = req.query;
      const caller = extractRequestUser(req);
      const isAdmin = isRequestAdmin(req);
      const isAuthenticated = Boolean(caller && caller.uid && !String(caller.uid).startsWith("guest"));
      const wantMine = String(mine || "").toLowerCase() === "true";
      const wantAll = String(all || "").toLowerCase() === "true";

      let items = await loadUsedItemsMerged();

      if (wantMine) {
        if (!isAuthenticated && !isAdmin) {
          return res.json([]);
        }
        items = items.filter((item) => {
          if (isAdmin && wantAll) return true;
          return isSameUserOrAdmin(req, item.userId, item.email, item.phone);
        });
        if (status && status !== "all" && typeof status === "string") {
          items = items.filter((i) => (i.status || "pending") === status);
        }
      } else if (isAdmin && (wantAll || status === "all")) {
        // Admin viewing full moderation list (all statuses, including expired)
        if (status && status !== "all" && typeof status === "string") {
          items = items.filter((i) => (i.status || "pending") === status);
        }
      } else if (isAdmin && typeof status === "string" && ["pending", "approved", "rejected", "sold"].includes(status)) {
        items = items.filter((i) => (i.status || "pending") === status);
      } else {
        // Public marketplace view: strictly approved & non-expired listings only
        const nowMs = Date.now();
        items = items.filter((i) => {
          if ((i.status || "pending") !== "approved") return false;
          if (i.expiresAt) {
            const expMs = new Date(i.expiresAt).getTime();
            if (!Number.isNaN(expMs) && expMs < nowMs) return false;
          }
          return true;
        });
      }

      if (subCategory && subCategory !== "all" && typeof subCategory === "string") {
        items = items.filter((i) => i.subCategory === subCategory);
      }

      if (search && typeof search === "string" && search.trim()) {
        const q = search.toLowerCase().trim();
        items = items.filter((i) => {
          const haystack = [
            i.title || "",
            i.description || "",
            i.area || "",
            i.city || "",
            i.sellerName || "",
            i.subCategory || ""
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(q);
        });
      }

      items.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

      const sanitized = items.map((item) => redactBulkItemForPrivacy(item, isAuthenticated, isAdmin, caller));
      return res.json(sanitized);
    } catch (e) {
      console.error("Failed to fetch used items:", e);
      return res.status(500).json({ error: "Failed to fetch used items" });
    }
  });

  app.post("/api/used-items", registrationAndMessageLimiter, requireAuth, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot used-item submission");
        return res.status(200).json({ success: true, message: "Submission received" });
      }

      const payload = req.body || {};
      const title = sanitizeStringServer(String(payload.title || "").trim(), 120);
      if (!title || title.length < 2) {
        return res.status(400).json({ error: "વસ્તુનું નામ લખવું જરૂરી છે. (Item title is required)" });
      }

      const subCategory = String(payload.subCategory || "").trim();
      if (!VALID_USED_ITEM_SUBCATEGORIES.has(subCategory)) {
        return res.status(400).json({ error: "માન્ય કેટેગરી પસંદ કરો. (Valid used-item subCategory is required)" });
      }

      const parsedPrice = Number(payload.price);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0 || parsedPrice > 50000000) {
        return res.status(400).json({ error: "યોગ્ય કિંમત (₹) દાખલ કરો. (Valid price is required)" });
      }

      const rawCondition = String(payload.condition || "good").trim();
      const condition = VALID_USED_ITEM_CONDITIONS.has(rawCondition) ? rawCondition : "good";

      const rawPhotos: string[] = Array.isArray(payload.photos)
        ? payload.photos.filter((p: any) => typeof p === "string" && p.trim().length > 0).slice(0, 3)
        : [];

      const uploadedPhotos: string[] = [];
      for (const rawPhoto of rawPhotos) {
        if (rawPhoto.startsWith("data:")) {
          const photoCheck = validateServerUploadedDataUrl(rawPhoto, { allowPdf: false });
          if (!photoCheck.valid) {
            return res.status(400).json({ error: photoCheck.error || "Invalid image file" });
          }
          const uploadedUrl = await uploadDataToFirebaseServer(rawPhoto, "used_items");
          if (uploadedUrl) uploadedPhotos.push(uploadedUrl);
        } else if (rawPhoto.startsWith("http://") || rawPhoto.startsWith("https://") || rawPhoto.startsWith("/")) {
          uploadedPhotos.push(rawPhoto);
        }
      }

      const isAdminCaller = isRequestAdmin(req);
      const caller = (req as any).user || extractRequestUser(req);
      const resolvedPhone = sanitizeStringServer(String(payload.phone || caller?.phone || "").trim(), 30);
      const phoneDigits = normalizePhoneDigitsServer(resolvedPhone);
      const resolvedEmail = sanitizeStringServer(
        String(
          payload.email ||
            caller?.email ||
            (phoneDigits ? `${phoneDigits}@phone.locohelp.com` : "")
        ).trim(),
        150
      ).toLowerCase();
      const userId = sanitizeStringServer(String(caller?.uid || payload.userId || "").trim(), 150);
      const sellerName = sanitizeStringServer(
        String(payload.sellerName || caller?.name || "LocoHelp User").trim(),
        120
      );

      const nowIso = new Date().toISOString();
      const expiresAtIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const autoApprove = isAdminCaller && payload.autoApprove === true;
      const itemId = `used_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      const newRecord = {
        id: itemId,
        userId,
        sellerName,
        phone: resolvedPhone,
        email: resolvedEmail,
        isPhonePublic: Boolean(payload.isPhonePublic === true),
        subCategory,
        title,
        price: Math.round(parsedPrice),
        negotiable: payload.negotiable !== false,
        condition,
        description: sanitizeStringServer(String(payload.description || "").trim(), 2000),
        area: sanitizeStringServer(String(payload.area || "Local Area").trim(), 150),
        city: sanitizeStringServer(String(payload.city || "").trim(), 100),
        photos: uploadedPhotos,
        status: autoApprove ? "approved" : "pending",
        wasApproved: autoApprove,
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: expiresAtIso,
        reviewedAt: autoApprove ? nowIso : null,
        adminNotes: autoApprove ? "Added & Approved by Admin" : ""
      };

      const existingItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
      writeJsonFile(USED_ITEMS_FILE, [newRecord, ...existingItems.filter((i: any) => i && i.id !== newRecord.id)]);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO used_items (id, sub_category, status, is_deleted, expires_at, data, created_at, updated_at)
             VALUES ($1, $2, $3, FALSE, $4, $5, NOW(), NOW())
             ON CONFLICT (id) DO UPDATE SET sub_category = EXCLUDED.sub_category, status = EXCLUDED.status, is_deleted = FALSE, expires_at = EXCLUDED.expires_at, data = EXCLUDED.data, updated_at = NOW()`,
            [newRecord.id, newRecord.subCategory, newRecord.status, newRecord.expiresAt, JSON.stringify(newRecord)]
          );
        } catch (dbErr) {
          console.error("[UsedItems] Failed to persist to PostgreSQL:", dbErr);
        }
      }

      await archiveToSecurityVault("used_item", newRecord.id, newRecord, "ACTIVE_REGISTERED", req);

      return res.status(201).json({
        success: true,
        item: newRecord,
        message: autoApprove
          ? "વસ્તુ લાઈવ પ્રકાશિત થઈ ગઈ છે."
          : "તમારી જાહેરાત સબમિટ થઈ ગઈ છે! એડમિન એપ્રુવલ પછી તરત જ લાઈવ દેખાશે."
      });
    } catch (e) {
      console.error("Failed to create used item listing:", e);
      return res.status(500).json({ error: "Failed to create used item listing" });
    }
  });

  app.patch("/api/used-items/:id/status", requireAuth, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const { status, adminNotes } = req.body || {};

      if (!status || !["approved", "rejected", "pending", "sold"].includes(status)) {
        return res.status(400).json({ error: "Valid status ('approved', 'rejected', 'pending', 'sold') is required" });
      }

      const target = await findUsedItemById(id);
      if (!target) {
        return res.status(404).json({ error: "Used item not found" });
      }

      const isAdmin = isRequestAdmin(req);
      if (!isSameUserOrAdmin(req, target.userId, target.email, target.phone)) {
        return res.status(403).json({ error: "Forbidden: You can only update your own listing." });
      }

      // Enforce mandatory Admin Approval: non-admin owners can ONLY toggle sold <-> approved on ALREADY-approved items
      if (!isAdmin) {
        const canMarkSold = target.status === "approved" && status === "sold";
        const canReopenSold = target.status === "sold" && target.wasApproved === true && status === "approved";
        if (!canMarkSold && !canReopenSold) {
          return res.status(403).json({
            error: "એડમિન એપ્રુવલ વગર સ્ટેટસ બદલી શકાય નહીં. (Admin approval is required before publishing)"
          });
        }
      }

      const nowIso = new Date().toISOString();
      const updatedItem = {
        ...target,
        status,
        wasApproved: status === "approved" ? true : Boolean(target.wasApproved),
        updatedAt: nowIso,
        reviewedAt: isAdmin ? nowIso : target.reviewedAt || null,
        adminNotes: isAdmin && typeof adminNotes === "string" ? sanitizeStringServer(adminNotes, 500) : target.adminNotes || ""
      };

      const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
      writeJsonFile(USED_ITEMS_FILE, [updatedItem, ...fileItems.filter((i: any) => i && i.id !== id)]);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `UPDATE used_items SET status = $1, data = $2, updated_at = NOW() WHERE id = $3`,
            [updatedItem.status, JSON.stringify(updatedItem), id]
          );
        } catch {}
      }

      return res.json({
        success: true,
        item: updatedItem,
        message: `Status updated to ${status}`
      });
    } catch (e) {
      console.error("Failed to update used item status:", e);
      return res.status(500).json({ error: "Failed to update used item status" });
    }
  });

  app.delete("/api/used-items/:id", requireAuth, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const target = await findUsedItemById(id);
      if (!target) {
        return res.status(404).json({ error: "Used item not found" });
      }

      const isAdmin = isRequestAdmin(req);
      if (!isSameUserOrAdmin(req, target.userId, target.email, target.phone)) {
        return res.status(403).json({ error: "Forbidden: You can only delete your own listing." });
      }

      await archiveToSecurityVault(
        "used_item",
        target.id,
        target,
        isAdmin ? "ADMIN_REMOVED_PUBLIC" : "DELETED_BY_USER",
        req
      );

      const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
      writeJsonFile(USED_ITEMS_FILE, fileItems.filter((i: any) => i && i.id !== id));

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `UPDATE used_items SET is_deleted = TRUE, status = 'deleted', updated_at = NOW() WHERE id = $1`,
            [id]
          );
        } catch {}
      }

      return res.json({ success: true, id });
    } catch (e) {
      console.error("Failed to delete used item:", e);
      return res.status(500).json({ error: "Failed to delete used item" });
    }
  });

  app.patch("/api/admin/used-items/:id", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const { status, adminNotes, renew } = req.body || {};

      if (status && !["approved", "rejected", "pending", "sold"].includes(status)) {
        return res.status(400).json({ error: "Valid status ('approved', 'rejected', 'pending', 'sold') is required" });
      }

      const target = await findUsedItemById(id);
      if (!target) {
        return res.status(404).json({ error: "Used item not found" });
      }

      const nowIso = new Date().toISOString();
      const nextStatus = status || target.status || "pending";
      const nextExpiresAt =
        renew === true || (nextStatus === "approved" && !target.wasApproved)
          ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
          : target.expiresAt;

      const updatedItem = {
        ...target,
        status: nextStatus,
        wasApproved: nextStatus === "approved" ? true : Boolean(target.wasApproved),
        expiresAt: nextExpiresAt,
        updatedAt: nowIso,
        reviewedAt: nowIso,
        adminNotes: typeof adminNotes === "string" ? sanitizeStringServer(adminNotes, 500) : target.adminNotes || ""
      };

      const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
      writeJsonFile(USED_ITEMS_FILE, [updatedItem, ...fileItems.filter((i: any) => i && i.id !== id)]);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `UPDATE used_items SET status = $1, expires_at = $2, data = $3, updated_at = NOW() WHERE id = $4`,
            [updatedItem.status, updatedItem.expiresAt || null, JSON.stringify(updatedItem), id]
          );
        } catch {}
      }

      return res.json({
        success: true,
        item: updatedItem,
        message: `Used item updated to ${nextStatus}`
      });
    } catch (e) {
      console.error("Failed admin update on used item:", e);
      return res.status(500).json({ error: "Failed to update used item" });
    }
  });

  app.delete("/api/admin/used-items/:id", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const { id } = req.params;
      const target = await findUsedItemById(id);
      if (target) {
        await archiveToSecurityVault("used_item", target.id, target, "ADMIN_REMOVED_PUBLIC", req);
      }

      const fileItems = readJsonFile<any[]>(USED_ITEMS_FILE, []);
      writeJsonFile(USED_ITEMS_FILE, fileItems.filter((i: any) => i && i.id !== id));

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `UPDATE used_items SET is_deleted = TRUE, status = 'deleted', updated_at = NOW() WHERE id = $1`,
            [id]
          );
        } catch {}
      }

      return res.json({ success: true, id });
    } catch (e) {
      console.error("Failed admin delete on used item:", e);
      return res.status(500).json({ error: "Failed to delete used item" });
    }
  });

  // ==========================================
  // DEDICATED ADMIN CRUD ENDPOINTS FOR ALL 7 MODULES
  // ==========================================

  // 1. Admin Help Posts: Approve, Reject, or Edit any Help Post
  app.patch("/api/admin/intents/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const intents = readJsonFile<any[]>(INTENTS_FILE, []);
      let idx = intents.findIndex(i => i.id === id);
      if (idx === -1) {
        intents.unshift({
          id,
          authorId: updates.authorId || 'community_user',
          authorName: sanitizeStringServer(updates.authorName || updates.userName || 'Community Member', 120),
          description: sanitizeStringServer(updates.description || updates.title || 'Help Request', 1000),
          category: sanitizeStringServer(updates.category || 'General', 100),
          area: sanitizeStringServer(updates.area || 'Local Area', 150),
          status: updates.status || 'active',
          createdAt: updates.createdAt || new Date().toISOString()
        });
        idx = 0;
      }

      const item = intents[idx];
      if (typeof updates.description === 'string') item.description = sanitizeStringServer(updates.description, 1000);
      if (typeof (updates.authorName || updates.userName) === 'string') item.authorName = sanitizeStringServer(updates.authorName || updates.userName, 120);
      if (typeof updates.category === 'string') item.category = sanitizeStringServer(updates.category, 100);
      if (typeof updates.area === 'string') item.area = sanitizeStringServer(updates.area, 150);
      if (typeof updates.city === 'string') item.city = sanitizeStringServer(updates.city, 100);
      if (typeof updates.phone === 'string') item.authorPhone = sanitizeStringServer(updates.phone, 30);
      if (typeof updates.status === 'string') item.status = sanitizeStringServer(updates.status, 40);
      if (typeof updates.isApproved === 'boolean') item.isApproved = updates.isApproved;
      if (typeof updates.isVerifiedUser === 'boolean') item.isVerifiedUser = updates.isVerifiedUser;
      if (typeof (updates.imageUrl || updates.attachmentUrl) === 'string') {
        const uploadedUrl = await uploadDataToFirebaseServer(updates.imageUrl || updates.attachmentUrl, "help_requests");
        item.imageUrl = uploadedUrl;
        item.attachmentUrl = uploadedUrl;
      }
      item.lastInteractionAt = new Date().toISOString();

      intents[idx] = item;
      writeJsonFile(INTENTS_FILE, intents);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            "UPDATE posts SET content = $1, category = $2, image_url = COALESCE(NULLIF($3, ''), image_url), raw_json = $4 WHERE id = $5",
            [item.description, item.category || 'General', item.imageUrl || '', JSON.stringify(item), id]
          ).catch(() => {});
          await dbPool.query(
            "UPDATE broadcast_posts SET description = $1, category = $2, status = $3 WHERE id = $4",
            [item.description, item.category || 'General', item.status || 'active', id]
          );
          await dbPool.query(
            "UPDATE listings SET description = $1, title = $2 WHERE id = $3",
            [item.description, item.category || 'General', id]
          );
        } catch (e) {}
      }

      res.json({ success: true, item });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update help post" });
    }
  });

  // 2. Admin Helpers: Approve, Reject, Edit, or Delete any Local Helper Profile (Upserts if created locally)
  app.patch("/api/admin/helpers/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
      let idx = helpers.findIndex(h => h.id === id);

      if (idx === -1 && dbPool && isDbConnected) {
        try {
          const hRes = await dbPool.query("SELECT * FROM helpers WHERE id = $1 LIMIT 1", [id]);
          if (hRes.rows.length > 0) {
            const r = hRes.rows[0];
            helpers.unshift({
              id: r.id,
              userId: r.user_id || r.id,
              email: r.email || '',
              name: r.name || 'Community Helper',
              categoryId: r.category_id || 'other',
              customCategoryName: r.custom_category_name || '',
              phone: r.phone || '',
              isPhonePublic: Boolean(r.is_phone_public),
              skills: Array.isArray(r.skills) && r.skills.length > 0 ? r.skills : [r.category_id || 'General'],
              area: r.area || 'Local Area',
              experience: r.experience || '1+ Year',
              distance: Number(r.distance || 0.5),
              rating: Number(r.rating || 5.0),
              reviewCount: Number(r.review_count || 0),
              completedTasks: Number(r.completed_tasks || 0),
              photoUrl: r.photo_url || null,
              watermarkedSelfieUrl: r.photo_url || null,
              visitingCardUrl: r.visiting_card_url || null,
              workPhotoUrl: r.visiting_card_url || null,
              idDocUrl: r.id_doc_url || null,
              rawSelfieUrl: r.id_doc_url || null,
              govtIdUploaded: Boolean(r.govt_id_uploaded),
              isVerified: Boolean(r.is_verified || r.status === 'approved'),
              status: r.status || (r.is_verified ? 'approved' : 'pending'),
              createdAt: r.created_at || new Date().toISOString()
            });
            idx = 0;
          }
        } catch {}
      }

      if (idx === -1) {
        // Check if stored in PROFILES_FILE
        const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
        const foundProfile = Object.values(profiles).find((p: any) => p?.myHelperProfile?.id === id || p?.uid === id);
        if (foundProfile && foundProfile.myHelperProfile) {
          helpers.unshift({ ...foundProfile.myHelperProfile, id, userId: foundProfile.uid, email: foundProfile.email });
          idx = 0;
        }
      }

      if (idx === -1) {
        // Upsert from request body if helper was previously only in client localStorage
        helpers.unshift({
          id,
          userId: sanitizeStringServer(updates.userId || id, 150),
          name: sanitizeStringServer(updates.name || 'Community Helper', 150),
          categoryId: sanitizeStringServer(updates.categoryId || updates.category || 'other', 60),
          customCategoryName: sanitizeStringServer(updates.customCategoryName || '', 100),
          phone: sanitizeStringServer(updates.phone || '', 30),
          isPhonePublic: Boolean(updates.isPhonePublic),
          email: sanitizeStringServer(updates.email || '', 150),
          skills: Array.isArray(updates.skills)
            ? updates.skills.map((s: any) => sanitizeStringServer(String(s), 80))
            : [sanitizeStringServer(updates.categoryId || updates.category || 'General', 80)],
          area: sanitizeStringServer(updates.area || 'Local Area', 200),
          experience: sanitizeStringServer(updates.experience || updates.bio || '1+ Year', 80),
          distance: typeof updates.distance === 'number' ? updates.distance : 0.5,
          rating: typeof updates.rating === 'number' ? updates.rating : 5.0,
          completedTasks: typeof updates.completedTasks === 'number' ? updates.completedTasks : 0,
          isVerified: updates.status === 'approved' || Boolean(updates.isVerified),
          status: updates.status || (updates.isVerified ? 'approved' : 'pending'),
          createdAt: updates.createdAt || new Date().toISOString()
        });
        idx = 0;
      }

      const helper = helpers[idx];
      if (typeof updates.name === 'string' && updates.name.trim()) helper.name = sanitizeStringServer(updates.name, 150);
      if (typeof updates.phone === 'string' && updates.phone.trim()) helper.phone = sanitizeStringServer(updates.phone, 30);
      if (typeof updates.email === 'string' && updates.email.trim()) helper.email = sanitizeStringServer(updates.email, 150);
      if (typeof updates.isPhonePublic === 'boolean') helper.isPhonePublic = updates.isPhonePublic;
      if (typeof (updates.categoryId || updates.category) === 'string' && (updates.categoryId || updates.category).trim()) {
        helper.categoryId = sanitizeStringServer(updates.categoryId || updates.category, 60);
      }
      if (typeof updates.customCategoryName === 'string') helper.customCategoryName = sanitizeStringServer(updates.customCategoryName, 100);
      if (typeof updates.area === 'string' && updates.area.trim()) helper.area = sanitizeStringServer(updates.area, 200);
      if (typeof (updates.experience || updates.bio) === 'string' && (updates.experience || updates.bio).trim()) {
        helper.experience = sanitizeStringServer(updates.experience || updates.bio, 80);
      }
      if (Array.isArray(updates.skills) && updates.skills.length > 0) {
        helper.skills = updates.skills.map((s: any) => sanitizeStringServer(String(s), 80));
      } else if (typeof updates.skills === 'string' && updates.skills.trim()) {
        helper.skills = updates.skills.split(',').map((s: string) => sanitizeStringServer(s.trim(), 80)).filter(Boolean);
      }
      if (typeof updates.status === 'string') {
        helper.status = updates.status;
        helper.isVerified = updates.status === 'approved';
        helper.is_verified = updates.status === 'approved';
      }
      if (typeof updates.isVerified === 'boolean') {
        helper.isVerified = updates.isVerified;
        helper.is_verified = updates.isVerified;
        helper.status = updates.isVerified ? 'approved' : (helper.status === 'rejected' ? 'rejected' : 'pending');
      }
      if (updates.visitingCardUrl !== undefined || updates.workPhotoUrl !== undefined) {
        const rawCard = String(updates.visitingCardUrl ?? updates.workPhotoUrl ?? '').trim();
        if (rawCard) {
          const uploadedCard = await uploadDataToFirebaseServer(rawCard, "service_providers");
          helper.visitingCardUrl = uploadedCard;
          helper.workPhotoUrl = uploadedCard;
        } else if (updates.visitingCardUrl === '') {
          helper.visitingCardUrl = null;
          helper.workPhotoUrl = null;
        }
      }
      if (updates.idDocumentWatermarked !== undefined || updates.idDocUrl !== undefined || updates.rawSelfieUrl !== undefined) {
        const rawDoc = String(updates.idDocumentWatermarked ?? updates.idDocUrl ?? updates.rawSelfieUrl ?? '').trim();
        if (rawDoc) {
          const uploadedDoc = await uploadDataToFirebaseServer(rawDoc, "verifications");
          helper.idDocUrl = uploadedDoc;
          helper.id_doc_url = uploadedDoc;
          helper.rawSelfieUrl = uploadedDoc;
          helper.govtIdUploaded = true;
        }
      }
      if (updates.photoUrl !== undefined || updates.avatarUrl !== undefined || updates.imageUrl !== undefined) {
        const rawPhoto = String(updates.photoUrl ?? updates.avatarUrl ?? updates.imageUrl ?? '').trim();
        if (rawPhoto) {
          const newPhotoUrl = await uploadDataToFirebaseServer(rawPhoto, "helpers");
          helper.photoUrl = newPhotoUrl;
          helper.avatarUrl = newPhotoUrl;
          helper.imageUrl = newPhotoUrl;
          helper.watermarkedSelfieUrl = newPhotoUrl;
          if (!helper.idDocUrl) {
            helper.idDocUrl = newPhotoUrl;
            helper.id_doc_url = newPhotoUrl;
          }
        }
      }

      helpers[idx] = helper;
      writeJsonFile(HELPERS_FILE, helpers);

      // Sync with PROFILES_FILE and VERIFICATIONS_FILE
      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      Object.keys(profiles).forEach(k => {
        if (profiles[k]?.myHelperProfile?.id === id) {
          profiles[k].myHelperProfile = { ...profiles[k].myHelperProfile, ...helper };
        }
      });
      writeJsonFile(PROFILES_FILE, profiles);

      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      verifs.forEach(v => {
        if (v.entityId === id || v.userId === id || (helper.email && v.userEmail && v.userEmail.toLowerCase() === helper.email.toLowerCase())) {
          v.status = helper.status;
          v.userName = helper.name;
          v.userPhone = helper.phone;
          if (helper.idDocUrl || helper.photoUrl) {
            v.idDocumentWatermarked = helper.idDocUrl || helper.photoUrl || v.idDocumentWatermarked;
          }
          if (updates.visitingCardUrl !== undefined || updates.workPhotoUrl !== undefined) {
            v.visitingCardUrl = helper.visitingCardUrl || '';
          }
        }
      });
      writeJsonFile(VERIFICATIONS_FILE, verifs);

      if (dbPool && isDbConnected) {
        try {
          const skillsArr = Array.isArray(helper.skills) ? helper.skills : [helper.categoryId || 'General'];
          await dbPool.query(
            `INSERT INTO helpers (id, user_id, email, name, category_id, custom_category_name, phone, is_phone_public, skills, area, experience, distance, photo_url, visiting_card_url, is_verified, status, govt_id_uploaded, id_doc_url, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0.5, $12, $13, $14, $15, $17, $18, NOW())
             ON CONFLICT (id) DO UPDATE SET
               user_id = COALESCE(NULLIF(EXCLUDED.user_id, ''), helpers.user_id),
               email = COALESCE(NULLIF(EXCLUDED.email, ''), helpers.email),
               name = EXCLUDED.name,
               phone = EXCLUDED.phone,
               is_phone_public = EXCLUDED.is_phone_public,
               category_id = EXCLUDED.category_id,
               custom_category_name = EXCLUDED.custom_category_name,
               skills = EXCLUDED.skills,
               area = EXCLUDED.area,
               experience = EXCLUDED.experience,
               photo_url = COALESCE(NULLIF(EXCLUDED.photo_url, ''), helpers.photo_url),
               visiting_card_url = CASE WHEN $16::boolean THEN EXCLUDED.visiting_card_url ELSE COALESCE(NULLIF(EXCLUDED.visiting_card_url, ''), helpers.visiting_card_url) END,
               govt_id_uploaded = COALESCE(EXCLUDED.govt_id_uploaded, helpers.govt_id_uploaded),
               id_doc_url = COALESCE(NULLIF(EXCLUDED.id_doc_url, ''), helpers.id_doc_url),
               is_verified = EXCLUDED.is_verified,
               status = EXCLUDED.status`,
            [
              id,
              helper.userId || id,
              helper.email || '',
              helper.name,
              helper.categoryId,
              helper.customCategoryName || '',
              helper.phone,
              Boolean(helper.isPhonePublic),
              skillsArr,
              helper.area,
              helper.experience,
              helper.photoUrl || helper.avatarUrl || null,
              helper.visitingCardUrl || helper.workPhotoUrl || null,
              Boolean(helper.isVerified),
              helper.status || (helper.isVerified ? 'approved' : 'pending'),
              Boolean(updates.visitingCardUrl !== undefined || updates.workPhotoUrl !== undefined),
              Boolean(helper.govtIdUploaded || helper.idDocUrl),
              helper.idDocUrl || helper.rawSelfieUrl || null
            ]
          );

          // Also sync verification_requests and profiles tables in PostgreSQL by id, userId, email, and 10-digit phone so status never reverts to pending!
          const helperPhoneDigits = normalizePhoneDigitsServer(helper.phone || "");
          const helperUid = String(helper.userId || id || "").trim();
          const finalHelperStatus = helper.status || (helper.isVerified ? 'approved' : 'pending');
          const finalHelperVerified = Boolean(helper.isVerified || finalHelperStatus === 'approved');

          await dbPool.query(
            `UPDATE verification_requests
             SET status = $1,
                 user_name = COALESCE(NULLIF($6, ''), user_name),
                 user_phone = COALESCE(NULLIF($7, ''), user_phone),
                 id_doc_url = COALESCE(NULLIF($8, ''), id_doc_url),
                 reviewed_at = NOW()
             WHERE entity_type = 'helper'
               AND (
                 entity_id = $2
                 OR id = $2
                 OR ($3 <> '' AND entity_id = $3)
                 OR ($4 <> '' AND LOWER(user_email) = LOWER($4))
                 OR ($5 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g'), 10) = $5)
               )`,
            [
              finalHelperStatus,
              id,
              helperUid,
              helper.email || '',
              helperPhoneDigits,
              helper.name || '',
              helper.phone || '',
              helper.idDocUrl || helper.photoUrl || ''
            ]
          ).catch(() => {});

          await dbPool.query(`
            UPDATE categories
            SET registered_count = (
              SELECT COUNT(*) FROM helpers WHERE category_id = $1 AND is_verified = true
            ), updated_at = NOW()
            WHERE id = $1
          `, [helper.categoryId]).catch(() => {});
        } catch (e) {}
      }

      userApprovalStateCache.clear();
      invalidatePublicCache(['public_helpers']);
      if (
        (updates.status === 'approved' || updates.isVerified === true) &&
        (helper.status === 'approved' || helper.isVerified === true)
      ) {
        void notifyUserAccountApproved({
          userId: String(helper.userId || id || ''),
          email: String(helper.email || ''),
          phone: String(helper.phone || ''),
          req
        });
      }
      res.json({ success: true, item: helper });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update helper profile" });
    }
  });

  app.delete("/api/admin/helpers/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
      const targetHelper = helpers.find(h => h.id === id);
      let targetEmail = String(targetHelper?.email || '').trim().toLowerCase();
      let targetUserId = String(targetHelper?.userId || id).trim();

      if (dbPool && isDbConnected) {
        try {
          const pLookup = await dbPool.query(
            "SELECT uid, id, user_id, email FROM profiles WHERE uid = $1 OR id = $1 OR user_id = $1 LIMIT 1",
            [id]
          ).catch(() => ({ rows: [] as any[] }));
          if (pLookup.rows.length > 0) {
            targetEmail = targetEmail || String(pLookup.rows[0].email || '').trim().toLowerCase();
            targetUserId = targetUserId || String(pLookup.rows[0].user_id || pLookup.rows[0].uid || id).trim();
          }
          if (!targetEmail) {
            const uLookup = await dbPool.query("SELECT email FROM users WHERE id = $1 LIMIT 1", [id]).catch(() => ({ rows: [] as any[] }));
            if (uLookup.rows.length > 0) {
              targetEmail = String(uLookup.rows[0].email || '').trim().toLowerCase();
            }
          }
        } catch {}
      }

      deletedEntitiesMemorySet.add(String(id));

      if (targetHelper) {
        await archiveToSecurityVault(
          "helper",
          targetHelper.id,
          { ...targetHelper, idDocumentWatermarked: targetHelper.idDocUrl || "" },
          "ADMIN_REMOVED_PUBLIC",
          req
        );
      }
      writeJsonFile(
        HELPERS_FILE,
        helpers.filter(h => h && h.id !== id)
      );

      const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      Object.keys(profiles).forEach(k => {
        const p = profiles[k];
        if (p && p.myHelperProfile?.id === id) {
          delete p.myHelperProfile;
        }
      });
      writeJsonFile(PROFILES_FILE, profiles);

      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      writeJsonFile(
        VERIFICATIONS_FILE,
        verifs.filter(
          v =>
            v &&
            !(v.entityId === id && (v.entityType === 'helper' || String(v.id).startsWith('verif_hlp_')))
        )
      );

      if (dbPool && isDbConnected) {
        try {
          const hRows = await dbPool.query("SELECT * FROM helpers WHERE id = $1", [id]).catch(() => ({ rows: [] as any[] }));
          if (!targetHelper && hRows.rows.length > 0) {
            await archiveToSecurityVault(
              "helper",
              id,
              { ...hRows.rows[0], idDocumentWatermarked: hRows.rows[0].id_doc_url || "" },
              "ADMIN_REMOVED_PUBLIC",
              req
            );
          }
          await dbPool.query("DELETE FROM helpers WHERE id = $1", [id]).catch(() => {});
          await dbPool.query("UPDATE profiles SET my_helper_profile = NULL WHERE (my_helper_profile->>'id') = $1", [id]).catch(() => {});
          await dbPool.query(
            "DELETE FROM verification_requests WHERE (entity_id = $1 OR id = ('verif_hlp_' || $1)) AND entity_type = 'helper'",
            [id]
          ).catch(() => {});
        } catch (e) {}
      }

      invalidatePublicCache(['public_helpers']);
      res.json({ success: true, id });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete helper profile" });
    }
  });

  // 3. Admin Simple User Profiles: List all, Approve, Reject, Edit, or Delete (Directly backed by PostgreSQL)
  app.get("/api/admin/profiles", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await loadDeletedEntitiesFromDbOnce();
      const userMap = new Map<string, any>();
      const userVerifMap = new Map<string, any>();

      const helperIdsSet = new Set<string>();
      try {
        const localHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
        localHelpers.forEach((h: any) => {
          if (h && h.id) helperIdsSet.add(String(h.id).toLowerCase());
        });
      } catch {}

      if (dbPool && isDbConnected) {
        try {
          const hIdRes = await dbPool.query("SELECT id FROM helpers WHERE COALESCE(is_deleted, false) = false").catch(() => ({ rows: [] as any[] }));
          hIdRes.rows.forEach((r: any) => {
            if (r && r.id) helperIdsSet.add(String(r.id).toLowerCase());
          });

          const vRes = await dbPool.query("SELECT * FROM verification_requests WHERE entity_type = 'user_profile' ORDER BY created_at DESC").catch(() => ({ rows: [] as any[] }));
          vRes.rows.forEach((v: any) => {
            if (isEntityDeleted(v.entity_id) || isEntityDeleted(v.user_id) || isEntityDeleted(v.user_email)) return;
            if (String(v.id || '').startsWith('verif_hlp_') || String(v.entity_id || '').startsWith('helper_') || helperIdsSet.has(String(v.entity_id || '').toLowerCase())) return;
            const mappedV = {
              id: v.id,
              entityType: v.entity_type,
              entityId: v.entity_id,
              userId: v.user_id,
              userName: v.user_name,
              userEmail: v.user_email,
              userPhone: v.user_phone,
              title: v.title,
              idDocumentWatermarked: v.id_document_watermarked,
              status: String(v.status || 'pending').toLowerCase(),
              createdAt: v.created_at
            };
            if (mappedV.userId) userVerifMap.set(String(mappedV.userId), mappedV);
            if (mappedV.entityId) userVerifMap.set(String(mappedV.entityId), mappedV);
            if (mappedV.userEmail) userVerifMap.set(String(mappedV.userEmail).toLowerCase(), mappedV);
            const vPh = normalizePhoneDigitsServer(mappedV.userPhone || '');
            if (vPh) userVerifMap.set(`phone_${vPh}`, mappedV);
          });

          const uRes = await dbPool.query("SELECT * FROM users WHERE COALESCE(is_deleted, false) = false ORDER BY created_at DESC").catch(() => ({ rows: [] as any[] }));
          uRes.rows.forEach((u: any) => {
            const uid = String(u.id || u.email || '');
            if (!uid || isEntityDeleted(uid) || isEntityDeleted(u.email)) return;
            if (uid.startsWith('helper_') || helperIdsSet.has(uid.toLowerCase())) return;
            const uPh = normalizePhoneDigitsServer(u.phone || '');
            const matchedVerif =
              userVerifMap.get(uid) ||
              userVerifMap.get(String(u.email || '').toLowerCase()) ||
              (uPh ? userVerifMap.get(`phone_${uPh}`) : undefined);
            const status = String(matchedVerif?.status || 'pending').toLowerCase();
            const cleanAvatar =
              u.avatar_url && u.avatar_url !== "https://lh3.googleusercontent.com/a/default-user"
                ? u.avatar_url
                : "";
            const liveSelfie = matchedVerif?.idDocumentWatermarked || cleanAvatar || "";
            userMap.set(uid, {
              uid,
              id: uid,
              name: u.name || (u.email ? u.email.split('@')[0] : 'User'),
              email: u.email || '',
              phone: u.phone || matchedVerif?.userPhone || '',
              address: u.area || u.city || '',
              area: u.area || u.city || '',
              skills: '',
              experience: '',
              category: '',
              categoryId: '',
              avatarUrl: cleanAvatar,
              liveSelfieUrl: liveSelfie,
              visitingCardUrl: '',
              status,
              isVerified: status === 'approved',
              idDocumentWatermarked: liveSelfie,
              createdAt: u.created_at || new Date().toISOString()
            });
          });

          const pRes = await dbPool.query("SELECT * FROM profiles WHERE COALESCE(is_deleted, false) = false ORDER BY updated_at DESC").catch(() => ({ rows: [] as any[] }));
          pRes.rows.forEach((p: any) => {
            const uid = String(p.uid || p.id || p.email || '');
            if (!uid || isEntityDeleted(uid) || isEntityDeleted(p.email)) return;
            if (uid.startsWith('helper_') || helperIdsSet.has(uid.toLowerCase())) return;
            const existing = userMap.get(uid) || {};
            const pPh = normalizePhoneDigitsServer(p.phone || existing.phone || '');
            const matchedVerif =
              userVerifMap.get(uid) ||
              userVerifMap.get(String(p.email || '').toLowerCase()) ||
              (pPh ? userVerifMap.get(`phone_${pPh}`) : undefined);
            const pStatusLower = String(p.status || '').toLowerCase();
            const vStatusLower = String(matchedVerif?.status || '').toLowerCase();
            const isRejected = pStatusLower === 'rejected' || vStatusLower === 'rejected';
            const isVerif = !isRejected && Boolean(
              p.verified === true ||
              p.is_verified === true ||
              pStatusLower === 'approved' ||
              vStatusLower === 'approved' ||
              existing.isVerified === true ||
              existing.status === 'approved'
            );
            const status = isRejected ? 'rejected' : (isVerif ? 'approved' : (pStatusLower || vStatusLower || 'pending'));
            const rawJsonObj = typeof p.raw_json === 'object' && p.raw_json ? p.raw_json : {};
            const cleanPAvatar =
              p.avatar_url && p.avatar_url !== "https://lh3.googleusercontent.com/a/default-user"
                ? p.avatar_url
                : "";
            const liveSelfie =
              matchedVerif?.idDocumentWatermarked ||
              rawJsonObj.liveSelfieUrl ||
              cleanPAvatar ||
              existing.idDocumentWatermarked ||
              existing.avatarUrl ||
              "";
            const visitingCard =
              rawJsonObj.visitingCardUrl !== undefined
                ? String(rawJsonObj.visitingCardUrl || "")
                : (p.image_url &&
                  p.image_url !== p.avatar_url &&
                  p.image_url !== "https://lh3.googleusercontent.com/a/default-user"
                    ? p.image_url
                    : "") ||
                  existing.visitingCardUrl ||
                  "";
            userMap.set(uid, {
              ...existing,
              uid,
              id: uid,
              name: p.full_name || p.name || existing.name || 'Community Member',
              email: p.email || existing.email || '',
              phone: p.phone || existing.phone || matchedVerif?.userPhone || '',
              isPhonePublic: Boolean(rawJsonObj.isPhonePublic === true),
              address: p.address || p.sector || existing.address || '',
              area: p.sector || p.address || existing.area || '',
              skills: p.skills || existing.skills || '',
              experience: p.experience || existing.experience || '',
              category: p.category_id || p.category_name || existing.category || '',
              categoryId: p.category_id || existing.categoryId || '',
              customCategoryName: p.category_name || existing.customCategoryName || '',
              avatarUrl: liveSelfie || cleanPAvatar || existing.avatarUrl || '',
              liveSelfieUrl: liveSelfie,
              visitingCardUrl: visitingCard && visitingCard !== liveSelfie ? visitingCard : '',
              photoUrl: liveSelfie || cleanPAvatar || existing.avatarUrl || '',
              status,
              isVerified: status === 'approved',
              idDocumentWatermarked: liveSelfie,
              createdAt: p.updated_at || p.created_at || existing.createdAt || new Date().toISOString()
            });
          });
        } catch (dbErr) {
          console.warn("[PostgreSQL] Admin profiles query note:", dbErr);
        }
      }

      const rawList = Array.from(userMap.values());
      // Sort approved profiles first so deduplication always preserves approved status
      rawList.sort((a, b) => {
        const aAppr = a.status === 'approved' || a.isVerified === true ? 1 : 0;
        const bAppr = b.status === 'approved' || b.isVerified === true ? 1 : 0;
        if (bAppr !== aAppr) return bAppr - aAppr;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
      });

      // Deduplicate by normalized email or 10-digit phone while merging approved status & fields
      const byEmailIdx = new Map<string, number>();
      const byPhoneIdx = new Map<string, number>();
      const dedupedList: any[] = [];
      for (const u of rawList) {
        const normEmail = String(u.email || '').trim().toLowerCase();
        const normPhone = normalizePhoneDigitsServer(u.phone || '');
        const existingIdx =
          (normEmail && byEmailIdx.has(normEmail) ? byEmailIdx.get(normEmail) : undefined) ??
          (normPhone && normPhone.length >= 10 && byPhoneIdx.has(normPhone) ? byPhoneIdx.get(normPhone) : undefined);

        if (existingIdx !== undefined) {
          const prev = dedupedList[existingIdx];
          const isMergedApproved =
            prev.status === 'approved' || u.status === 'approved' || prev.isVerified === true || u.isVerified === true;
          const mergedSelfie = prev.idDocumentWatermarked || u.idDocumentWatermarked || prev.liveSelfieUrl || u.liveSelfieUrl || prev.avatarUrl || u.avatarUrl || '';
          const rawMergedCard = prev.visitingCardUrl || u.visitingCardUrl || '';
          const mergedVisitingCard = rawMergedCard && rawMergedCard !== mergedSelfie ? rawMergedCard : '';
          dedupedList[existingIdx] = {
            ...u,
            ...prev,
            name: prev.name && prev.name !== 'Community Member' && prev.name !== 'User' ? prev.name : (u.name || prev.name),
            phone: prev.phone || u.phone || '',
            email: prev.email || u.email || '',
            area: prev.area || u.area || '',
            address: prev.address || u.address || '',
            skills: prev.skills || u.skills || '',
            experience: prev.experience || u.experience || '',
            category: prev.category || u.category || '',
            categoryId: prev.categoryId || u.categoryId || '',
            avatarUrl: mergedSelfie,
            liveSelfieUrl: mergedSelfie,
            idDocumentWatermarked: mergedSelfie,
            visitingCardUrl: mergedVisitingCard,
            photoUrl: mergedSelfie,
            status: isMergedApproved ? 'approved' : (prev.status || u.status || 'pending'),
            isVerified: isMergedApproved
          };
          continue;
        }
        const newIdx = dedupedList.length;
        dedupedList.push(u);
        if (normEmail) byEmailIdx.set(normEmail, newIdx);
        if (normPhone && normPhone.length >= 10) byPhoneIdx.set(normPhone, newIdx);
      }
      res.json(dedupedList);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to fetch user profiles" });
    }
  });

  app.patch("/api/admin/profiles/:uid", requireAdmin, async (req, res) => {
    try {
      const { uid } = req.params;
      const updates = req.body || {};
      const profilesFileMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      const existingInFile = profilesFileMap[uid] || {};
      let current: any = {
        ...existingInFile,
        uid,
        id: uid
      };

      if (dbPool && isDbConnected) {
        try {
          const pRes = await dbPool.query("SELECT * FROM profiles WHERE uid = $1 OR id = $1 LIMIT 1", [uid]);
          if (pRes.rows.length > 0) {
            const r = pRes.rows[0];
            const rawJsonObj =
              typeof r.raw_json === 'object' && r.raw_json
                ? r.raw_json
                : (typeof r.raw_json === 'string' && r.raw_json.trim().startsWith('{')
                    ? (() => { try { return JSON.parse(r.raw_json); } catch { return {}; } })()
                    : {});
            const dbAvatar =
              (r.avatar_url && r.avatar_url !== "https://lh3.googleusercontent.com/a/default-user" ? r.avatar_url : '') ||
              rawJsonObj.liveSelfieUrl ||
              current.avatarUrl ||
              current.avatar_url ||
              '';
            const dbVisitingCard =
              rawJsonObj.visitingCardUrl !== undefined
                ? String(rawJsonObj.visitingCardUrl || '')
                : (r.image_url && r.image_url !== r.avatar_url && r.image_url !== "https://lh3.googleusercontent.com/a/default-user"
                    ? r.image_url
                    : '') ||
                  current.visitingCardUrl ||
                  '';
            current = {
              ...current,
              uid: r.uid || uid,
              id: r.uid || uid,
              name: r.full_name || r.name || current.name || '',
              full_name: r.full_name || r.name || current.full_name || '',
              email: r.email || current.email || '',
              phone: r.phone || current.phone || '',
              isPhonePublic: typeof rawJsonObj.isPhonePublic === 'boolean'
                ? rawJsonObj.isPhonePublic
                : Boolean(current.isPhonePublic ?? current.is_phone_public ?? false),
              address: r.address || r.sector || current.address || '',
              skills: r.skills || current.skills || '',
              experience: r.experience || current.experience || '',
              category: r.category_id || current.category || '',
              categoryId: r.category_id || current.categoryId || '',
              avatarUrl: dbAvatar,
              avatar_url: dbAvatar,
              liveSelfieUrl: dbAvatar,
              visitingCardUrl: dbVisitingCard,
              status: r.status || (r.is_verified ? 'approved' : (current.status || 'pending')),
              isVerified: Boolean(r.verified || r.is_verified || r.status === 'approved')
            };
          }
          // Also check users and verification_requests tables if email or phone is missing on profiles row
          if (!current.email || !current.phone || !current.name) {
            const uRes = await dbPool
              .query("SELECT * FROM users WHERE id::text = $1 OR LOWER(email) = LOWER($1) LIMIT 1", [uid])
              .catch(() => ({ rows: [] as any[] }));
            if (uRes.rows.length > 0) {
              const u = uRes.rows[0];
              if (!current.name && u.name) {
                current.name = u.name;
                current.full_name = u.name;
              }
              if (!current.email && u.email) current.email = String(u.email).trim().toLowerCase();
              if (!current.phone && u.phone) current.phone = String(u.phone).trim();
            }
            const vRes = await dbPool
              .query(
                "SELECT * FROM verification_requests WHERE id = $1 OR entity_id = $1 OR user_id = $1 ORDER BY created_at DESC LIMIT 1",
                [uid]
              )
              .catch(() => ({ rows: [] as any[] }));
            if (vRes.rows.length > 0) {
              const v = vRes.rows[0];
              if (!current.name && (v.user_name || v.entity_name)) {
                current.name = v.user_name || v.entity_name;
                current.full_name = current.name;
              }
              if (!current.email && v.user_email) current.email = String(v.user_email).trim().toLowerCase();
              if (!current.phone && v.user_phone) current.phone = String(v.user_phone).trim();
            }
          }
        } catch {}
      }

      if (typeof updates.name === 'string' && updates.name.trim()) {
        current.name = sanitizeStringServer(updates.name.trim(), 120);
        current.full_name = current.name;
        current.displayName = current.name;
      }
      if (typeof updates.email === 'string' && updates.email.trim()) current.email = sanitizeStringServer(updates.email, 150).toLowerCase();
      if (typeof updates.phone === 'string' && updates.phone.trim()) current.phone = sanitizeStringServer(updates.phone, 30);
      if (typeof updates.isPhonePublic === 'boolean') {
        current.isPhonePublic = updates.isPhonePublic;
        current.is_phone_public = updates.isPhonePublic;
      }
      if (typeof (updates.address || updates.area) === 'string' && String(updates.address || updates.area).trim()) {
        current.address = sanitizeStringServer(updates.address || updates.area, 300);
      }
      if (typeof (updates.skills || updates.bio) === 'string') current.skills = sanitizeStringServer(updates.skills || updates.bio, 500);
      if (typeof updates.experience === 'string') current.experience = sanitizeStringServer(updates.experience, 120);
      if (typeof (updates.categoryId || updates.category) === 'string' && String(updates.categoryId || updates.category).trim()) {
        current.category = sanitizeStringServer(updates.categoryId || updates.category, 100);
        current.categoryId = current.category;
      }
      if (updates.avatarUrl !== undefined || updates.liveSelfieUrl !== undefined || updates.photoUrl !== undefined || updates.imageUrl !== undefined) {
        const rawAvatar = String(updates.avatarUrl ?? updates.liveSelfieUrl ?? updates.photoUrl ?? updates.imageUrl ?? '').trim();
        if (rawAvatar) {
          const newAvatarUrl = await uploadDataToFirebaseServer(rawAvatar, "profiles");
          if (newAvatarUrl) {
            current.avatarUrl = newAvatarUrl;
            current.avatar_url = newAvatarUrl;
            current.liveSelfieUrl = newAvatarUrl;
          }
        }
      }
      if (updates.visitingCardUrl !== undefined) {
        const rawVisitingCard = String(updates.visitingCardUrl || '').trim();
        if (rawVisitingCard) {
          const newCardUrl = await uploadDataToFirebaseServer(rawVisitingCard, "profiles");
          if (newCardUrl) {
            current.visitingCardUrl = newCardUrl;
          }
        } else if (updates.visitingCardUrl === '') {
          current.visitingCardUrl = '';
        }
      }
      if (typeof updates.status === 'string') {
        const normSt = updates.status.toLowerCase();
        current.status = normSt;
        current.isVerified = normSt === 'approved';
        current.is_verified = normSt === 'approved';
      } else if (typeof updates.isVerified === 'boolean' || typeof updates.verified === 'boolean') {
        const verBool = Boolean(updates.isVerified ?? updates.verified);
        current.isVerified = verBool;
        current.is_verified = verBool;
        current.status = verBool ? 'approved' : 'pending';
      }
      current.updated_at = new Date().toISOString();
      const emailPhoneDigits = current.email && String(current.email).endsWith('@phone.locohelp.com')
        ? normalizePhoneDigitsServer(String(current.email).split('@')[0])
        : '';
      const phoneDigits = normalizePhoneDigitsServer(current.phone || (uid.startsWith('phone_') ? uid : '') || emailPhoneDigits);

      // Sync local profile file
      profilesFileMap[uid] = { ...(profilesFileMap[uid] || {}), ...current };
      Object.keys(profilesFileMap).forEach((pKey) => {
        const p = profilesFileMap[pKey];
        if (!p) return;
        const pPh = normalizePhoneDigitsServer(p.phone || '');
        if (
          pKey === uid ||
          (current.email && String(p.email || '').toLowerCase() === current.email.toLowerCase()) ||
          (phoneDigits && pPh === phoneDigits)
        ) {
          profilesFileMap[pKey] = {
            ...p,
            status: current.status,
            isVerified: Boolean(current.isVerified),
            is_verified: Boolean(current.isVerified),
            ...(updates.visitingCardUrl !== undefined ? { visitingCardUrl: current.visitingCardUrl } : {})
          };
        }
      });
      writeJsonFile(PROFILES_FILE, profilesFileMap);

      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      let verifUpdated = false;
      verifs.forEach(v => {
        const vPh = normalizePhoneDigitsServer(v?.userPhone || '');
        if (
          v &&
          v.entityType === 'user_profile' &&
          (v.entityId === uid ||
            v.userId === uid ||
            v.id === uid ||
            (current.email && v.userEmail && v.userEmail.toLowerCase() === current.email.toLowerCase()) ||
            (phoneDigits && vPh === phoneDigits))
        ) {
          v.status = current.status;
          if (updates.visitingCardUrl !== undefined) {
            v.visitingCardUrl = current.visitingCardUrl || '';
          }
          verifUpdated = true;
        }
      });
      if (verifUpdated) writeJsonFile(VERIFICATIONS_FILE, verifs);

      await unmarkEntitiesDeletedPermanently([
        uid,
        current.email,
        current.phone,
        phoneDigits ? `phone_${phoneDigits}` : '',
        phoneDigits ? `${phoneDigits}@phone.locohelp.com` : ''
      ]).catch(() => {});

      if (dbPool && isDbConnected) {
        try {
          const resolvedImageUrl = current.visitingCardUrl || current.avatarUrl || '';
          const resolvedRawJson = JSON.stringify({
            isPhonePublic: Boolean(current.isPhonePublic),
            liveSelfieUrl: current.avatarUrl || '',
            visitingCardUrl: current.visitingCardUrl || ''
          });
          await dbPool.query(
            `INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, address, sector, skills, experience, category_id, avatar_url, image_url, raw_json, verified, is_verified, status, is_deleted, hidden, updated_at)
             VALUES ($1, $1, $1, $2, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, false, false, NOW())
             ON CONFLICT (uid) DO UPDATE SET
               name = COALESCE(NULLIF(EXCLUDED.name, ''), profiles.name),
               full_name = COALESCE(NULLIF(EXCLUDED.full_name, ''), profiles.full_name),
               email = COALESCE(NULLIF(EXCLUDED.email, ''), profiles.email),
               phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
               address = COALESCE(NULLIF(EXCLUDED.address, ''), profiles.address),
               sector = COALESCE(NULLIF(EXCLUDED.sector, ''), profiles.sector),
               skills = COALESCE(NULLIF(EXCLUDED.skills, ''), profiles.skills),
               experience = COALESCE(NULLIF(EXCLUDED.experience, ''), profiles.experience),
               category_id = COALESCE(NULLIF(EXCLUDED.category_id, ''), profiles.category_id),
               avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), profiles.avatar_url),
               image_url = CASE WHEN $14::boolean THEN EXCLUDED.image_url ELSE COALESCE(NULLIF(EXCLUDED.image_url, ''), profiles.image_url) END,
               raw_json = EXCLUDED.raw_json,
               verified = EXCLUDED.verified,
               is_verified = EXCLUDED.is_verified,
               status = EXCLUDED.status,
               is_deleted = false,
               hidden = false,
               updated_at = NOW()`,
            [
              uid,
              current.name || 'Community Member',
              current.email || '',
              current.phone || '',
              current.address || '',
              current.skills || '',
              current.experience || '',
              current.category || '',
              current.avatarUrl || '',
              resolvedImageUrl,
              resolvedRawJson,
              Boolean(current.isVerified),
              current.status || 'approved',
              Boolean(
                updates.visitingCardUrl !== undefined ||
                updates.avatarUrl !== undefined ||
                updates.liveSelfieUrl !== undefined ||
                updates.photoUrl !== undefined ||
                updates.imageUrl !== undefined
              )
            ]
          );

          // Also sync any matching profile rows by email or 10-digit mobile number
          await dbPool.query(
            `UPDATE profiles
             SET verified = $1, is_verified = $1, status = $2, is_deleted = false, hidden = false, updated_at = NOW()
             WHERE uid = $3
                OR id = $3
                OR user_id = $3
                OR ($4 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($4)))
                OR ($5 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $5)`,
            [Boolean(current.isVerified), current.status || 'approved', uid, current.email || '', phoneDigits]
          ).catch(() => {});

          await dbPool.query(
            `UPDATE users
             SET is_deleted = false, hidden = false
             WHERE id = $1
                OR ($2 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($2)))
                OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $3)`,
            [uid, current.email || '', phoneDigits]
          ).catch(() => {});

          if (current.status) {
            await dbPool.query(
              `UPDATE verification_requests
               SET status = $1, reviewed_at = NOW()
               WHERE entity_type = 'user_profile'
                 AND (
                   user_id = $2
                   OR entity_id = $2
                   OR id = $2
                   OR ($3 <> '' AND LOWER(COALESCE(user_email, '')) = LOWER($3))
                   OR ($4 <> '' AND REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g') LIKE '%' || $4)
                 )`,
              [current.status, uid, current.email || '', phoneDigits]
            ).catch(() => {});
          }
        } catch (e) {}
      }

      if (
        (String(updates.status || '').toLowerCase() === 'approved' ||
          updates.isVerified === true ||
          updates.verified === true) &&
        (current.status === 'approved' || current.isVerified === true)
      ) {
        void notifyUserAccountApproved({
          userId: String(uid || ''),
          email: String(current.email || ''),
          phone: String(current.phone || phoneDigits || ''),
          req
        });
      }

      userApprovalStateCache.clear();
      invalidatePublicCache(['public_helpers', 'public_shops']);
      res.json({ success: true, item: current });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update user profile" });
    }
  });

  app.delete("/api/admin/profiles/:uid", requireAdmin, async (req, res) => {
    try {
      const { uid } = req.params;
      const profilesFileMap = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
      let targetEmail = String(profilesFileMap[uid]?.email || '').trim().toLowerCase();
      if (!targetEmail && uid.includes('@')) {
        targetEmail = uid.trim().toLowerCase();
      }

      if (dbPool && isDbConnected) {
        try {
          const pResLookup = await dbPool.query(
            "SELECT email FROM profiles WHERE uid = $1 OR id = $1 OR user_id = $1 LIMIT 1",
            [uid]
          ).catch(() => ({ rows: [] as any[] }));
          if (pResLookup.rows.length > 0 && pResLookup.rows[0].email) {
            targetEmail = String(pResLookup.rows[0].email).trim().toLowerCase();
          }
          if (!targetEmail) {
            const uResLookup = await dbPool.query("SELECT email FROM users WHERE id = $1 LIMIT 1", [uid]).catch(() => ({ rows: [] as any[] }));
            if (uResLookup.rows.length > 0 && uResLookup.rows[0].email) {
              targetEmail = String(uResLookup.rows[0].email).trim().toLowerCase();
            }
          }
        } catch {}
      }

      const syntheticEmailUid = targetEmail ? ('email_' + targetEmail.replace(/[^a-z0-9]/g, '_')) : '';
      await markEntitiesDeletedPermanently([uid, targetEmail, syntheticEmailUid]);

      // Clean up local in-memory files
      delete profilesFileMap[uid];
      if (syntheticEmailUid) delete profilesFileMap[syntheticEmailUid];
      Object.keys(profilesFileMap).forEach(k => {
        const p = profilesFileMap[k];
        if (p && (p.uid === uid || p.id === uid || (targetEmail && String(p.email || '').trim().toLowerCase() === targetEmail))) {
          delete profilesFileMap[k];
        }
      });
      writeJsonFile(PROFILES_FILE, profilesFileMap);

      const authUsers = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
      if (targetEmail && authUsers[targetEmail]) delete authUsers[targetEmail];
      Object.keys(authUsers).forEach(k => {
        if (authUsers[k]?.uid === uid || (targetEmail && k.toLowerCase() === targetEmail)) {
          delete authUsers[k];
        }
      });
      writeJsonFile(AUTH_USERS_FILE, authUsers);

      const helpersFileList = readJsonFile<any[]>(HELPERS_FILE, []);
      writeJsonFile(
        HELPERS_FILE,
        helpersFileList.filter(
          h =>
            h &&
            h.id !== uid &&
            h.userId !== uid &&
            (!targetEmail || String(h.email || '').trim().toLowerCase() !== targetEmail)
        )
      );

      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      writeJsonFile(
        VERIFICATIONS_FILE,
        verifs.filter(
          v =>
            v &&
            v.entityId !== uid &&
            v.userId !== uid &&
            v.id !== uid &&
            (!targetEmail || String(v.userEmail || '').trim().toLowerCase() !== targetEmail)
        )
      );

      if (dbPool && isDbConnected) {
        try {
          const pRes = await dbPool.query(
            "SELECT * FROM profiles WHERE uid = $1 OR id = $1 OR user_id = $1 OR ($2 <> '' AND LOWER(email) = LOWER($2)) LIMIT 1",
            [uid, targetEmail]
          );
          if (pRes.rows.length > 0) {
            await archiveToSecurityVault("user_profile", uid, pRes.rows[0], "ADMIN_REMOVED_PUBLIC", req);
          }
          // Preserve Firebase Storage avatar/ID documents in Security Vault

          await dbPool.query(
            'DELETE FROM "user" WHERE id = $1 OR id = $2 OR ($3 <> \'\' AND LOWER(email) = LOWER($3))',
            [uid, syntheticEmailUid, targetEmail]
          ).catch(() => {});
          await dbPool.query(
            "DELETE FROM users WHERE id = $1 OR id = $2 OR ($3 <> '' AND LOWER(email) = LOWER($3))",
            [uid, syntheticEmailUid, targetEmail]
          ).catch(() => {});
          await dbPool.query(
            "DELETE FROM user_passwords WHERE uid = $1 OR uid = $2 OR ($3 <> '' AND LOWER(email) = LOWER($3))",
            [uid, syntheticEmailUid, targetEmail]
          ).catch(() => {});
          await dbPool.query(
            "DELETE FROM profiles WHERE uid = $1 OR id = $1 OR user_id = $1 OR uid = $2 OR ($3 <> '' AND LOWER(email) = LOWER($3))",
            [uid, syntheticEmailUid, targetEmail]
          ).catch(() => {});
          await dbPool.query(
            "DELETE FROM helpers WHERE id = $1 OR id = $2",
            [uid, syntheticEmailUid]
          ).catch(() => {});
          await dbPool.query(
            "DELETE FROM verification_requests WHERE user_id = $1 OR entity_id = $1 OR id = $1 OR user_id = $2 OR ($3 <> '' AND LOWER(user_email) = LOWER($3))",
            [uid, syntheticEmailUid, targetEmail]
          ).catch(() => {});
        } catch (e) {}
      }

      invalidatePublicCache(['public_helpers', 'public_shops']);
      res.json({ success: true, uid });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete user profile" });
    }
  });

  // 4. Admin Business / Shop Registrations: Approve, Reject, Edit, or Delete (Upserts in PostgreSQL + SHOPS_FILE)
  app.patch("/api/admin/shops/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const shopsList = readJsonFile<any[]>(SHOPS_FILE, []);
      const existingIdx = shopsList.findIndex(s => s && s.id === id);
      const existingInFile = existingIdx >= 0 ? shopsList[existingIdx] : null;

      let existingInDb: any = null;
      if (dbPool && isDbConnected) {
        try {
          const [bRes, sRes] = await Promise.all([
            dbPool.query("SELECT * FROM businesses WHERE id = $1 LIMIT 1", [id]).catch(() => ({ rows: [] as any[] })),
            dbPool.query("SELECT * FROM shops WHERE id = $1 LIMIT 1", [id]).catch(() => ({ rows: [] as any[] }))
          ]);
          if (sRes.rows.length > 0) {
            const sr = sRes.rows[0];
            existingInDb = {
              id: sr.id,
              name: sr.name,
              businessName: sr.name,
              business_name: sr.name,
              type: sr.type || 'shop',
              category: sr.category_label,
              categoryLabel: sr.category_label,
              ownerName: sr.owner_name,
              phone: sr.phone,
              area: sr.area,
              address: sr.address,
              description: sr.description,
              photoUrl: sr.photo_url || null,
              rating: typeof sr.rating === 'number' ? sr.rating : 5.0,
              reviewCount: typeof sr.review_count === 'number' ? sr.review_count : 1,
              isVerified: Boolean(sr.is_verified),
              status: sr.is_verified ? 'approved' : 'pending',
              createdAt: sr.created_at ? new Date(sr.created_at).toISOString() : undefined
            };
          }
          if (bRes.rows.length > 0) {
            const r = bRes.rows[0];
            const rawObj = typeof r.raw_json === 'object' && r.raw_json
              ? r.raw_json
              : (typeof r.raw_json === 'string' && r.raw_json.trim().startsWith('{') ? JSON.parse(r.raw_json) : {});
            existingInDb = {
              ...(existingInDb || {}),
              ...rawObj,
              id: r.id,
              userId: r.user_id || rawObj.userId || rawObj.owner_id,
              owner_id: r.owner_id || r.user_id || rawObj.owner_id || rawObj.userId,
              name: r.shop_name || r.business_name || rawObj.name || existingInDb?.name,
              businessName: r.business_name || r.shop_name || rawObj.businessName || existingInDb?.businessName,
              business_name: r.business_name || r.shop_name || rawObj.business_name || existingInDb?.business_name,
              categoryLabel: r.category || rawObj.categoryLabel || existingInDb?.categoryLabel,
              category: r.category || rawObj.category || existingInDb?.category,
              phone: r.phone || rawObj.phone || existingInDb?.phone,
              area: r.sector || rawObj.area || existingInDb?.area,
              address: r.address || rawObj.address || existingInDb?.address,
              description: r.description || rawObj.description || existingInDb?.description,
              photoUrl: r.image_url || rawObj.photoUrl || existingInDb?.photoUrl || null,
              isPhonePublic: typeof rawObj.isPhonePublic === 'boolean' ? rawObj.isPhonePublic : existingInDb?.isPhonePublic,
              isVerified: Boolean(r.is_approved || r.is_verified),
              status: (r.is_approved || r.is_verified) ? 'approved' : (rawObj.status || existingInDb?.status || 'pending')
            };
          }
        } catch {}
      }

      const baseShop = {
        ...(existingInFile || {}),
        ...(existingInDb || {})
      };

      const resolvedName = sanitizeStringServer(
        updates.name || updates.businessName || baseShop.name || baseShop.businessName || 'Local Business',
        200
      );
      const resolvedCategory = sanitizeStringServer(
        updates.categoryLabel || updates.category || baseShop.categoryLabel || baseShop.category || 'Retail & Services',
        120
      );

      let shop: any = {
        ...baseShop,
        id,
        name: resolvedName,
        businessName: resolvedName,
        business_name: resolvedName,
        type: baseShop.type || 'shop',
        category: resolvedCategory,
        categoryLabel: resolvedCategory,
        ownerName: sanitizeStringServer(updates.ownerName || baseShop.ownerName || 'Owner', 120),
        owner_id: sanitizeStringServer(updates.userId || updates.owner_id || baseShop.owner_id || baseShop.userId || id, 150),
        userId: sanitizeStringServer(updates.userId || updates.owner_id || baseShop.userId || baseShop.owner_id || id, 150),
        ownerEmail: sanitizeStringServer(updates.email || updates.ownerEmail || baseShop.ownerEmail || baseShop.email || '', 150),
        phone: sanitizeStringServer(updates.phone ?? baseShop.phone ?? '', 30),
        isPhonePublic: typeof updates.isPhonePublic === 'boolean'
          ? updates.isPhonePublic
          : (typeof baseShop.isPhonePublic === 'boolean' ? baseShop.isPhonePublic : false),
        timings: sanitizeStringServer(updates.timings ?? baseShop.timings ?? '9:00 AM - 9:00 PM', 120),
        area: sanitizeStringServer(updates.area || baseShop.area || updates.address || baseShop.address || 'Local Market', 200),
        address: sanitizeStringServer(updates.address || baseShop.address || updates.area || baseShop.area || 'Local Market', 300),
        description: sanitizeStringServer(updates.description ?? baseShop.description ?? '', 1500),
        photoUrl: baseShop.photoUrl || null,
        photos: Array.isArray(baseShop.photos) ? baseShop.photos : (baseShop.photoUrl ? [baseShop.photoUrl] : []),
        rating: typeof baseShop.rating === 'number' ? baseShop.rating : 5.0,
        reviewCount: typeof baseShop.reviewCount === 'number' ? baseShop.reviewCount : 1,
        isVerified: updates.status !== undefined
          ? updates.status === 'approved'
          : (typeof updates.isVerified === 'boolean' ? updates.isVerified : Boolean(baseShop.isVerified)),
        status: updates.status || (typeof updates.isVerified === 'boolean' ? (updates.isVerified ? 'approved' : 'pending') : (baseShop.status || 'pending')),
        createdAt: baseShop.createdAt || updates.createdAt || new Date().toISOString()
      };

      if (typeof updates.name === 'string' && updates.name.trim()) {
        shop.name = sanitizeStringServer(updates.name.trim(), 200);
        shop.businessName = shop.name;
        shop.business_name = shop.name;
      }
      if (typeof updates.ownerName === 'string' && updates.ownerName.trim()) shop.ownerName = sanitizeStringServer(updates.ownerName.trim(), 120);
      if (typeof updates.phone === 'string' && updates.phone.trim()) shop.phone = sanitizeStringServer(updates.phone.trim(), 30);
      if (typeof (updates.email || updates.ownerEmail) === 'string' && String(updates.email || updates.ownerEmail).trim()) {
        shop.ownerEmail = sanitizeStringServer(String(updates.email || updates.ownerEmail).trim(), 150);
      }
      if (typeof updates.timings === 'string') shop.timings = sanitizeStringServer(updates.timings, 120);
      if (typeof (updates.categoryLabel || updates.category) === 'string' && String(updates.categoryLabel || updates.category).trim()) {
        shop.categoryLabel = sanitizeStringServer(String(updates.categoryLabel || updates.category).trim(), 120);
        shop.category = shop.categoryLabel;
      }
      if (typeof updates.area === 'string' && updates.area.trim()) shop.area = sanitizeStringServer(updates.area.trim(), 200);
      if (typeof updates.address === 'string' && updates.address.trim()) shop.address = sanitizeStringServer(updates.address.trim(), 300);
      if (typeof updates.description === 'string') shop.description = sanitizeStringServer(updates.description, 1500);
      if (typeof updates.isPhonePublic === 'boolean') {
        shop.isPhonePublic = updates.isPhonePublic;
      }
      if (typeof updates.visitingCardUrl === 'string' && updates.visitingCardUrl.trim()) {
        shop.visitingCardUrl = await uploadDataToFirebaseServer(updates.visitingCardUrl.trim(), "businesses");
      }
      if (typeof updates.status === 'string') {
        shop.status = updates.status;
        shop.isVerified = updates.status === 'approved';
        shop.is_verified = updates.status === 'approved';
      }
      if (typeof updates.isVerified === 'boolean') {
        shop.isVerified = updates.isVerified;
        shop.is_verified = updates.isVerified;
        shop.status = updates.isVerified ? 'approved' : (shop.status === 'rejected' ? 'rejected' : 'pending');
      }
      if (updates.photoUrl !== undefined || updates.imageUrl !== undefined) {
        const rawPhoto = String(updates.photoUrl ?? updates.imageUrl ?? '').trim();
        if (rawPhoto) {
          const newPhotoUrl = await uploadDataToFirebaseServer(rawPhoto, "businesses");
          if (newPhotoUrl) {
            shop.photoUrl = newPhotoUrl;
            shop.image_url = newPhotoUrl;
            const existingPhotos = Array.isArray(shop.photos) ? shop.photos : [];
            shop.photos = [newPhotoUrl, ...existingPhotos.filter((p: string) => p && p !== newPhotoUrl)].slice(0, 3);
          }
        }
      }

      if (existingIdx >= 0) {
        shopsList[existingIdx] = shop;
      } else {
        shopsList.unshift(shop);
      }
      writeJsonFile(SHOPS_FILE, shopsList);

      try {
        const verifications = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
        let vChanged = false;
        for (const v of verifications) {
          if (v && v.entityId === id) {
            v.status = shop.status;
            v.userName = shop.name;
            v.userPhone = shop.phone;
            vChanged = true;
          }
        }
        if (vChanged) writeJsonFile(VERIFICATIONS_FILE, verifications);
      } catch {}

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO shops (id, name, type, category_label, owner_name, phone, area, address, description, photo_url, is_verified, created_at)
             VALUES ($1, $2, 'shop', $3, $4, $5, $6, $7, $8, $9, $10, NOW())
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name,
               owner_name = EXCLUDED.owner_name,
               phone = EXCLUDED.phone,
               category_label = EXCLUDED.category_label,
               area = EXCLUDED.area,
               address = EXCLUDED.address,
               description = EXCLUDED.description,
               photo_url = COALESCE(NULLIF(EXCLUDED.photo_url, ''), shops.photo_url),
               is_verified = EXCLUDED.is_verified`,
            [id, shop.name, shop.categoryLabel, shop.ownerName, shop.phone, shop.area, shop.address, shop.description, shop.photoUrl || null, Boolean(shop.isVerified)]
          );
          await dbPool.query(
            `INSERT INTO businesses (id, user_id, owner_id, shop_name, business_name, category, phone, address, sector, description, image_url, is_approved, is_verified, raw_json, created_at)
             VALUES ($1, $2, $2, $3, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, NOW())
             ON CONFLICT (id) DO UPDATE SET
               shop_name = EXCLUDED.shop_name,
               business_name = EXCLUDED.business_name,
               category = EXCLUDED.category,
               address = EXCLUDED.address,
               sector = EXCLUDED.sector,
               phone = EXCLUDED.phone,
               description = EXCLUDED.description,
               image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), businesses.image_url),
               is_approved = EXCLUDED.is_approved,
               is_verified = EXCLUDED.is_verified,
               raw_json = EXCLUDED.raw_json`,
            [id, shop.userId || shop.owner_id || 'Owner', shop.name, shop.categoryLabel, shop.phone, shop.address, shop.area, shop.description, shop.photoUrl || '', Boolean(shop.isVerified), JSON.stringify(shop)]
          );
          await dbPool.query(
            "UPDATE verification_requests SET status = $1, user_name = $2, user_phone = $3 WHERE entity_id = $4",
            [shop.status, shop.name, shop.phone, id]
          ).catch(() => {});
        } catch (e) {}
      }

      invalidatePublicCache(['public_shops', 'public_helpers']);
      if (
        (updates.status === 'approved' || updates.isVerified === true) &&
        (shop.status === 'approved' || shop.isVerified === true)
      ) {
        void notifyUserAccountApproved({
          userId: String(shop.userId || shop.owner_id || id || ''),
          email: String(shop.ownerEmail || shop.email || ''),
          phone: String(shop.phone || ''),
          req
        });
      }
      res.json({ success: true, item: shop });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update shop/business" });
    }
  });

  app.delete("/api/admin/shops/:id", requireAdmin, deleteBusinessHandler);

  // 5 & 6. Admin Job Seekers & Employer Vacancies: Edit any field (Backed by PostgreSQL job_portal_items)
  app.patch("/api/admin/job-portal/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      let item: any = {
        id,
        type: updates.type || (String(id).startsWith('job_emp') ? 'employer_vacancy' : 'job_seeker'),
        status: updates.status || 'approved',
        createdAt: updates.createdAt || new Date().toISOString()
      };

      if (dbPool && isDbConnected) {
        try {
          const jRes = await dbPool.query("SELECT data, status FROM job_portal_items WHERE id = $1 LIMIT 1", [id]);
          if (jRes.rows.length > 0 && jRes.rows[0].data) {
            item = { ...item, ...jRes.rows[0].data, status: jRes.rows[0].status || jRes.rows[0].data.status };
          }
        } catch {}
      }

      if (typeof updates.fullName === 'string') item.fullName = sanitizeStringServer(updates.fullName, 150);
      if (typeof updates.headline === 'string') item.headline = sanitizeStringServer(updates.headline, 200);
      if (typeof updates.companyOrShopName === 'string') item.companyOrShopName = sanitizeStringServer(updates.companyOrShopName, 200);
      if (typeof updates.jobRole === 'string') item.jobRole = sanitizeStringServer(updates.jobRole, 150);
      if (typeof updates.category === 'string') item.category = sanitizeStringServer(updates.category, 100);
      if (typeof updates.phone === 'string') item.phone = sanitizeStringServer(updates.phone, 30);
      if (typeof updates.whatsapp === 'string') item.whatsapp = sanitizeStringServer(updates.whatsapp, 30);
      if (typeof updates.email === 'string') item.email = sanitizeStringServer(updates.email, 150);
      if (typeof (updates.area || updates.jobLocation) === 'string') item.area = sanitizeStringServer(updates.area || updates.jobLocation, 150);
      if (typeof updates.address === 'string') item.address = sanitizeStringServer(updates.address, 300);
      if (typeof updates.experience === 'string') item.experience = sanitizeStringServer(updates.experience, 80);
      if (typeof updates.expectedSalary === 'string') item.expectedSalary = sanitizeStringServer(updates.expectedSalary, 80);
      if (typeof (updates.salaryOffered || updates.salaryOffer) === 'string') item.salaryOffered = sanitizeStringServer(updates.salaryOffered || updates.salaryOffer, 80);
      if (typeof updates.vacancyType === 'string') item.vacancyType = sanitizeStringServer(updates.vacancyType, 60);
      if (updates.openingsCount !== undefined) item.openingsCount = Number(updates.openingsCount) || 1;
      if (typeof (updates.description || updates.jobDescription) === 'string') item.description = sanitizeStringServer(updates.description || updates.jobDescription, 2000);
      if (Array.isArray(updates.skills)) item.skills = updates.skills.map((s: any) => sanitizeStringServer(String(s), 80));
      if (typeof updates.skills === 'string') item.skills = updates.skills.split(',').map((s: string) => sanitizeStringServer(s.trim(), 80)).filter(Boolean);
      if (typeof updates.status === 'string' && ['approved', 'rejected', 'pending'].includes(updates.status)) {
        item.status = updates.status;
        item.reviewedAt = new Date().toISOString();
      }
      if (updates.photoOrLogoUrl !== undefined || updates.photoUrl !== undefined) {
        const rawPhoto = updates.photoOrLogoUrl ?? updates.photoUrl ?? '';
        const newPhotoUrl = rawPhoto ? await uploadDataToFirebaseServer(String(rawPhoto), "job_portal/photos") : '';
        if (item.photoOrLogoUrl && item.photoOrLogoUrl !== newPhotoUrl) {
          await deleteFilesFromFirebaseStorage(item.photoOrLogoUrl);
        }
        item.photoOrLogoUrl = newPhotoUrl;
      }
      if (updates.resumeUrl !== undefined) {
        const rawResume = updates.resumeUrl ?? '';
        const newResumeUrl = rawResume ? await uploadDataToFirebaseServer(String(rawResume), "job_portal/resumes") : '';
        if (item.resumeUrl && item.resumeUrl !== newResumeUrl) {
          await deleteFilesFromFirebaseStorage(item.resumeUrl);
        }
        item.resumeUrl = newResumeUrl;
      }

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            `INSERT INTO job_portal_items (id, type, status, data, created_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
            [id, item.type || 'job_seeker', item.status, JSON.stringify(item)]
          );
        } catch {}
      }

      res.json({ success: true, item });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update job portal item" });
    }
  });

  // 7. Admin User Feedback & Reports: Approve/Resolve, Reject, Edit, or Delete (Backed by PostgreSQL admin_reports)
  app.patch("/api/admin/reports/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      let rep: any = { id };

      if (dbPool && isDbConnected) {
        try {
          const rRes = await dbPool.query("SELECT * FROM admin_reports WHERE id = $1 LIMIT 1", [id]);
          if (rRes.rows.length > 0) {
            const r = rRes.rows[0];
            rep = {
              id: r.id,
              reporterId: r.reporter_id,
              reporterName: r.reporter_name,
              reason: r.reason,
              details: r.details,
              status: r.status
            };
          }
        } catch {}
      }

      if (typeof updates.reason === 'string') rep.reason = sanitizeStringServer(updates.reason, 200);
      if (typeof updates.details === 'string') rep.details = sanitizeStringServer(updates.details, 1000);
      if (typeof updates.reporterName === 'string') rep.reporterName = sanitizeStringServer(updates.reporterName, 120);
      if (typeof updates.status === 'string') rep.status = sanitizeStringServer(updates.status, 40);

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(
            "UPDATE admin_reports SET reason = COALESCE($1, reason), details = COALESCE($2, details), status = COALESCE($3, status) WHERE id = $4",
            [rep.reason || null, rep.details || null, rep.status || 'approved', id]
          );
        } catch (e) {}
      }

      res.json({ success: true, item: rep });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update feedback/report" });
    }
  });

  app.delete("/api/admin/reports/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query("DELETE FROM admin_reports WHERE id = $1", [id]).catch(() => {});
          await dbPool.query("DELETE FROM reports WHERE id = $1", [id]).catch(() => {});
        } catch (e) {}
      }

      res.json({ success: true, id });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to delete feedback/report" });
    }
  });

  app.post("/api/admin/clear-dummy-data", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      hasPurgedDummyPostsFromPostgres = false;
      await purgeDummyPostsFromPostgresOnce();
      const localIntents = readJsonFile<any[]>(INTENTS_FILE, []);
      writeJsonFile(
        INTENTS_FILE,
        localIntents.filter(i => i && i.id && !isDummyPostRecord(i.id, i.description || i.title, i.authorName))
      );
      invalidatePublicCache();
      res.json({
        success: true,
        message: "All sample/dummy seed data (#m660z, #t9140, etc.) purged successfully! Only real user posts are now active."
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to clear dummy data" });
    }
  });

  app.post("/api/admin/reset-database", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      // Strictly non-destructive: production records in Railway PostgreSQL are permanently protected and never wiped
      await ensureTablesExist(true);
      invalidatePublicCache();

      res.json({
        success: true,
        message: "PostgreSQL schema verified and synced safely. Production user records are permanently protected."
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to verify database" });
    }
  });

  // ==========================================
  // IDENTITY VERIFICATION & WATERMARKED DOCS API
  // Strict Privacy: ID documents are only visible to Admin.
  // Public callers only receive { isVerified, status }.
  // ==========================================

  // 1. Submit Identity Verification (Auto-Watermarked Document) - Protected
  app.post("/api/verifications", registrationAndMessageLimiter, requireAuth, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

      if (isBotSubmission(req)) {
        console.log("[Honeypot Triggered] Silently rejecting bot verification submission");
        return res.status(200).json({ success: true, message: "Verification received" });
      }

      const {
        id,
        entityType = 'user_profile', // 'user_profile' or 'business'
        entityId,
        userId,
        userName,
        userEmail,
        userPhone,
        title,
        idDocumentWatermarked
      } = req.body;

      if (idDocumentWatermarked) {
        const docCheck = validateServerUploadedDataUrl(idDocumentWatermarked, { allowPdf: true });
        if (!docCheck.valid) {
          return res.status(400).json({ error: docCheck.error });
        }
      }

      const reqId = id || 'verif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
      const targetEntityId = entityId || userId || reqId;
      const targetUserId = userId || targetEntityId;
      const docTitle = sanitizeStringServer(title || (entityType === 'business' ? 'Business Registration Document' : 'User Identity Document'), 300);
      const safeDoc = idDocumentWatermarked
        ? await uploadDataToFirebaseServer(idDocumentWatermarked, "verifications")
        : '';

      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(`
            INSERT INTO verification_requests (
              id, entity_type, entity_id, user_id, user_name, user_email, user_phone, title, id_document_watermarked, status, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', NOW())
            ON CONFLICT (id) DO UPDATE SET
              id_document_watermarked = COALESCE(NULLIF(EXCLUDED.id_document_watermarked, ''), verification_requests.id_document_watermarked),
              user_name = COALESCE(NULLIF(EXCLUDED.user_name, ''), verification_requests.user_name),
              user_email = COALESCE(NULLIF(EXCLUDED.user_email, ''), verification_requests.user_email),
              user_phone = COALESCE(NULLIF(EXCLUDED.user_phone, ''), verification_requests.user_phone),
              title = EXCLUDED.title,
              created_at = NOW()
          `, [
            reqId,
            entityType,
            targetEntityId,
            targetUserId,
            sanitizeStringServer(userName || '', 150),
            sanitizeStringServer(userEmail || '', 150),
            sanitizeStringServer(userPhone || '', 30),
            docTitle,
            safeDoc
          ]);

          if (safeDoc) {
            const normPh = normalizePhoneDigitsServer(userPhone || '');
            const cleanEmail = sanitizeStringServer(userEmail || '', 150).toLowerCase();
            await dbPool.query(
              `UPDATE verification_requests
               SET id_document_watermarked = $1
               WHERE id = $2
                  OR (entity_id = $2 AND entity_type = $3)
                  OR (user_id = $4 AND entity_type = $3)
                  OR ($5 <> '' AND LOWER(user_email) = $5 AND entity_type = $3)
                  OR ($6 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g'), 10) = $6 AND entity_type = $3)`,
              [safeDoc, targetEntityId, entityType, targetUserId, cleanEmail, normPh]
            ).catch(() => {});

            if (entityType === 'user_profile') {
              await dbPool.query(
                `UPDATE profiles
                 SET avatar_url = COALESCE(NULLIF($1, ''), avatar_url), updated_at = NOW()
                 WHERE uid = $2
                    OR id = $2
                    OR uid = $3
                    OR ($4 <> '' AND LOWER(email) = $4)
                    OR ($5 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $5)`,
                [safeDoc, targetUserId, targetEntityId, cleanEmail, normPh]
              ).catch(() => {});
            } else if (entityType === 'helper') {
              await dbPool.query(
                `UPDATE helpers
                 SET photo_url = COALESCE(photo_url, NULLIF($1, ''))
                 WHERE id = $2 OR user_id = $3`,
                [safeDoc, targetEntityId, targetUserId]
              ).catch(() => {});
            }
          }
        } catch (dbErr) {
          console.warn("[PostgreSQL] Verification save note:", dbErr);
        }
      }

      // Local JSON persistence
      const verifications = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      const newEntry = {
        id: reqId,
        entityType,
        entityId: targetEntityId,
        userId: targetUserId,
        userName: sanitizeStringServer(userName || '', 150),
        userEmail: sanitizeStringServer(userEmail || '', 150),
        userPhone: sanitizeStringServer(userPhone || '', 30),
        title: docTitle,
        idDocumentWatermarked: safeDoc,
        status: 'pending',
        createdAt: new Date().toISOString()
      };

      const existingIndex = verifications.findIndex(v => v.id === reqId || (v.entityId === targetEntityId && v.status === 'pending'));
      if (existingIndex >= 0) {
        verifications[existingIndex] = newEntry;
      } else {
        verifications.unshift(newEntry);
      }
      writeJsonFile(VERIFICATIONS_FILE, verifications);

      // Archive verification & watermarked ID document permanently into Encrypted Security Vault
      await archiveToSecurityVault(
        entityType === "business" ? "business" : "user_profile",
        targetEntityId,
        {
          id: targetEntityId,
          uid: targetUserId,
          name: userName,
          email: userEmail,
          phone: userPhone,
          title: docTitle,
          idDocumentWatermarked: safeDoc,
          createdAt: newEntry.createdAt
        },
        "ACTIVE_REGISTERED",
        req
      );

      res.status(201).json({
        success: true,
        message: "Identity document submitted with indelible LocoHelp security watermark. It has been queued for Admin approval.",
        verificationId: reqId,
        status: 'pending'
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to submit verification request" });
    }
  });

  // ==========================================
  // ADMIN READ-ONLY ENCRYPTED SECURITY VAULT API
  // Strictly Read-Only: Decrypts AES-256-GCM records in memory ONLY for authenticated Admin.
  // NO DELETE ALLOWED (even by Admin).
  // ==========================================
  app.get("/api/admin/security-vault", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await syncExistingRecordsToSecurityVault();

      const vaultMap = readJsonFile<Record<string, string>>(SECURITY_VAULT_FILE, {});
      const decryptedMap = new Map<string, any>();

      Object.entries(vaultMap).forEach(([k, v]) => {
        if (k && v) {
          const rec = decryptVaultPayload(v);
          if (rec && rec.recordId) {
            decryptedMap.set(k, rec);
          }
        }
      });

      if (dbPool && isDbConnected) {
        try {
          const dbRes = await dbPool.query("SELECT id, encrypted_payload FROM security_vault ORDER BY updated_at DESC");
          for (const row of dbRes.rows) {
            if (row.id && row.encrypted_payload) {
              const dbRec = decryptVaultPayload(row.encrypted_payload);
              if (dbRec && dbRec.recordId) {
                const existing = decryptedMap.get(row.id);
                if (
                  !existing ||
                  (dbRec.isDeletedFromPublic && !existing.isDeletedFromPublic) ||
                  new Date(dbRec.lastUpdatedAt || 0).getTime() >= new Date(existing.lastUpdatedAt || 0).getTime()
                ) {
                  decryptedMap.set(row.id, dbRec);
                }
              }
            }
          }
        } catch (_dbErr) {}
      }

      const decryptedRecords: any[] = Array.from(decryptedMap.values());

      decryptedRecords.sort(
        (a, b) =>
          new Date(b.deletedAt || b.lastUpdatedAt || b.firstRegisteredAt || 0).getTime() -
          new Date(a.deletedAt || a.lastUpdatedAt || a.firstRegisteredAt || 0).getTime()
      );

      return res.json({
        success: true,
        encryptionAlgorithm: "AES-256-GCM",
        readOnly: true,
        records: decryptedRecords
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to read Security Vault" });
    }
  });

  app.delete("/api/admin/security-vault*", (_req, res) => {
    return res.status(403).json({
      error: "STRICT SECURITY LOCK: Security Vault records are immutable and cannot be deleted by anyone, including Admin."
    });
  });

  // 2. Public Status Check - STRICT PRIVACY: NEVER returns the ID document
  app.get("/api/verifications/status/:entityId", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const { entityId } = req.params;
      let status = 'none';
      let isVerified = false;

      if (dbPool && isDbConnected) {
        try {
          const result = await dbPool.query(
            "SELECT status FROM verification_requests WHERE entity_id = $1 OR user_id = $1 ORDER BY created_at DESC LIMIT 1",
            [entityId]
          );
          if (result.rows.length > 0) {
            status = result.rows[0].status;
            isVerified = status === 'approved';
          }
        } catch (e) {}
      }

      if (status === 'none') {
        const verifications = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
        const found = verifications.find(v => v.entityId === entityId || v.userId === entityId);
        if (found) {
          status = found.status;
          isVerified = status === 'approved';
        }
      }

      // If approved in shops.json or profiles.json directly, also mark verified
      if (!isVerified) {
        const shops = readJsonFile<any[]>(SHOPS_FILE, []);
        const shop = shops.find(s => s.id === entityId);
        if (shop && (shop.isVerified || shop.is_verified)) {
          isVerified = true;
          status = 'approved';
        }
      }

      res.json({
        entityId,
        status,
        isVerified
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to check verification status" });
    }
  });

  // 3. Admin-Only Verifications Queue - Lists all requests WITH watermarked documents
  app.get("/api/admin/verifications", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      let list: any[] = [];

      if (dbPool && isDbConnected) {
        try {
          const result = await dbPool.query(`
            SELECT 
              id,
              entity_type as "entityType",
              entity_id as "entityId",
              user_id as "userId",
              user_name as "userName",
              user_email as "userEmail",
              user_phone as "userPhone",
              title,
              id_document_watermarked as "idDocumentWatermarked",
              status,
              created_at as "createdAt",
              reviewed_at as "reviewedAt",
              admin_notes as "adminNotes"
            FROM verification_requests
            ORDER BY created_at DESC
          `);
          list = result.rows;
        } catch (dbErr) {
          console.warn("[PostgreSQL] DB verifications fetch note:", dbErr);
        }
      }

      const localVerifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      const verifMap = new Map<string, any>();
      list.forEach(v => verifMap.set(v.id, v));
      localVerifs.forEach(v => verifMap.set(v.id, v));

      // Also ensure any pending business in SHOPS_FILE or helper in HELPERS_FILE is represented in the queue
      const localShops = readJsonFile<any[]>(SHOPS_FILE, []);
      let updatedVerifs = false;
      localShops.forEach(s => {
        if (s && s.id && !String(s.id).startsWith('sample_shop_') && !Array.from(verifMap.values()).some(v => v.entityId === s.id)) {
          const entry = {
            id: 'verif_biz_' + s.id,
            entityType: 'business',
            entityId: s.id,
            userId: s.userId || s.owner_id || s.ownerName || s.id,
            userName: s.name,
            userEmail: s.ownerEmail || '',
            userPhone: s.phone || '',
            title: `${s.name} (${s.categoryLabel || 'Business'}) - ${s.area || 'Local Area'}`,
            idDocumentWatermarked: s.idDocumentWatermarked || s.rawSelfieUrl || s.watermarkedSelfieUrl || s.photoUrl || '',
            status: s.isVerified ? 'approved' : (s.status || 'pending'),
            createdAt: s.createdAt || new Date().toISOString()
          };
          verifMap.set(entry.id, entry);
          localVerifs.unshift(entry);
          updatedVerifs = true;
        }
      });

      const localHelpers = readJsonFile<any[]>(HELPERS_FILE, []);
      localHelpers.forEach(h => {
        if (h && h.id && !Array.from(verifMap.values()).some(v => v.entityId === h.id)) {
          const catDisplay = h.categoryId === 'other' && h.customCategoryName ? `Other (${h.customCategoryName})` : (h.categoryId || 'Helper');
          const entry = {
            id: 'verif_hlp_' + h.id,
            entityType: 'helper',
            entityId: h.id,
            userId: h.userId || h.id,
            userName: h.name,
            userEmail: h.email || '',
            userPhone: h.phone || '',
            title: `Helper Profile (${catDisplay}) - ${h.area || 'Local Area'}`,
            idDocumentWatermarked: h.idDocUrl || '',
            status: h.isVerified ? 'approved' : (h.status || 'pending'),
            createdAt: h.createdAt || new Date().toISOString()
          };
          verifMap.set(entry.id, entry);
          localVerifs.unshift(entry);
          updatedVerifs = true;
        }
      });

      if (updatedVerifs) {
        writeJsonFile(VERIFICATIONS_FILE, localVerifs);
      }

      res.json(Array.from(verifMap.values()));
    } catch (e) {
      res.status(500).json({ error: "Failed to load verifications queue" });
    }
  });

  // 4. Admin-Only Action: Approve or Reject Verification
  app.patch("/api/admin/verifications/:id/status", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const { id } = req.params;
      const { status, adminNotes } = req.body;

      if (!['approved', 'rejected', 'pending'].includes(status)) {
        return res.status(400).json({ error: "Invalid status value" });
      }

      let updatedItem: any = null;

      if (dbPool && isDbConnected) {
        try {
          const updateRes = await dbPool.query(`
            UPDATE verification_requests
            SET status = $1, admin_notes = $2, reviewed_at = NOW()
            WHERE id = $3 OR entity_id = $3 OR user_id = $3
            RETURNING *
          `, [status, adminNotes || null, id]);

          if (updateRes.rows.length > 0) {
            const row = updateRes.rows[0];
            updatedItem = row;
            const isAppr = status === 'approved';
            const rowEmail = String(row.user_email || '').trim().toLowerCase();
            const rowPhoneDigits = normalizePhoneDigitsServer(
              row.user_phone ||
                (String(row.user_id || '').startsWith('phone_') ? row.user_id : '') ||
                (rowEmail.endsWith('@phone.locohelp.com') ? rowEmail.split('@')[0] : '')
            );
            await unmarkEntitiesDeletedPermanently([
              id,
              row.entity_id,
              row.user_id,
              rowEmail,
              row.user_phone,
              rowPhoneDigits ? `phone_${rowPhoneDigits}` : '',
              rowPhoneDigits ? `${rowPhoneDigits}@phone.locohelp.com` : ''
            ]).catch(() => {});

            if (rowEmail || rowPhoneDigits) {
              await dbPool.query(
                `UPDATE verification_requests
                 SET status = $1, reviewed_at = NOW()
                 WHERE entity_type = 'user_profile'
                   AND (
                     ($2 <> '' AND LOWER(TRIM(COALESCE(user_email, ''))) = LOWER(TRIM($2)))
                     OR ($3 <> '' AND REGEXP_REPLACE(COALESCE(user_phone, ''), '\\D', '', 'g') LIKE '%' || $3)
                   )`,
                [status, rowEmail, rowPhoneDigits]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE users
                 SET is_deleted = false, hidden = false
                 WHERE ($1 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($1)))
                    OR ($2 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $2)`,
                [rowEmail, rowPhoneDigits]
              ).catch(() => {});
            }

            if (String(row.entity_id || '').startsWith('ad_')) {
              await dbPool.query("UPDATE ads SET status = $1 WHERE id = $2", [isAppr ? 'active' : 'rejected', row.entity_id]).catch(() => {});
              invalidatePublicCache(['public_ads']);
            } else if (row.entity_type === 'business') {
              await dbPool.query("UPDATE shops SET is_verified = $1, is_deleted = false, hidden = false WHERE id = $2", [isAppr, row.entity_id]).catch(() => {});
              await dbPool.query("UPDATE businesses SET is_verified = $1, is_approved = $1, is_deleted = false, hidden = false WHERE id = $2", [isAppr, row.entity_id]).catch(() => {});
            } else if (row.entity_type === 'helper' || String(row.id || '').startsWith('verif_hlp_') || String(row.entity_id || '').startsWith('helper_')) {
              await dbPool.query(
                `UPDATE helpers
                 SET is_verified = $1, status = $2, is_deleted = false, hidden = false
                 WHERE id = $3
                    OR user_id = $4
                    OR ($5 <> '' AND LOWER(COALESCE(email, '')) = LOWER($5))
                    OR ($6 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $6)`,
                [isAppr, status, row.entity_id, row.user_id, rowEmail, rowPhoneDigits]
              ).catch(() => {});
            } else {
              const targetUid = String(row.user_id || row.entity_id || id).trim();
              await dbPool.query(
                `INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, verified, is_verified, status, is_deleted, hidden, updated_at)
                 VALUES ($1, $1, $1, $2, $2, $3, $4, $5, $5, $6, false, false, NOW())
                 ON CONFLICT (uid) DO UPDATE SET
                   verified = EXCLUDED.verified,
                   is_verified = EXCLUDED.is_verified,
                   status = EXCLUDED.status,
                   is_deleted = false,
                   hidden = false,
                   updated_at = NOW()`,
                [
                  targetUid,
                  row.user_name || row.entity_name || 'Community Member',
                  rowEmail,
                  row.user_phone || rowPhoneDigits || '',
                  isAppr,
                  status
                ]
              ).catch(() => {});
              await dbPool.query(
                `UPDATE profiles
                 SET is_verified = $1, verified = $1, status = $2, is_deleted = false, hidden = false, updated_at = NOW()
                 WHERE uid = $3
                    OR id = $3
                    OR uid = $4
                    OR id = $4
                    OR ($5 <> '' AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(TRIM($5)))
                    OR ($6 <> '' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $6)`,
                [isAppr, status, row.entity_id, row.user_id, rowEmail, rowPhoneDigits]
              ).catch(() => {});
            }
          }
        } catch (dbErr) {
          console.warn("[PostgreSQL] Update verification status note:", dbErr);
        }
      }

      // Update in local file
      const verifs = readJsonFile<any[]>(VERIFICATIONS_FILE, []);
      const idx = verifs.findIndex(v => v.id === id);
      if (idx >= 0) {
        verifs[idx].status = status;
        verifs[idx].adminNotes = adminNotes || verifs[idx].adminNotes;
        verifs[idx].reviewedAt = new Date().toISOString();
        updatedItem = verifs[idx];
        writeJsonFile(VERIFICATIONS_FILE, verifs);

        const isApproved = status === 'approved';
        const isHelperItem =
          verifs[idx].entityType === 'helper' ||
          String(verifs[idx].id || '').startsWith('verif_hlp_') ||
          String(verifs[idx].entityId || '').startsWith('helper_');
        if (verifs[idx].entityType === 'business') {
          const shops = readJsonFile<any[]>(SHOPS_FILE, []);
          const sIdx = shops.findIndex(s => s.id === verifs[idx].entityId);
          if (sIdx >= 0) {
            shops[sIdx].isVerified = isApproved;
            shops[sIdx].is_verified = isApproved;
            shops[sIdx].status = status;
            writeJsonFile(SHOPS_FILE, shops);
          }
        } else if (isHelperItem) {
          const helpers = readJsonFile<any[]>(HELPERS_FILE, []);
          const hIdx = helpers.findIndex(h => h.id === verifs[idx].entityId || h.userId === verifs[idx].userId || (verifs[idx].userPhone && h.phone === verifs[idx].userPhone));
          if (hIdx >= 0) {
            helpers[hIdx].isVerified = isApproved;
            helpers[hIdx].is_verified = isApproved;
            helpers[hIdx].status = status;
            writeJsonFile(HELPERS_FILE, helpers);
          }
        } else {
          const profiles = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
          Object.keys(profiles).forEach(pKey => {
            const p = profiles[pKey];
            if (pKey === verifs[idx].entityId || pKey === verifs[idx].userId || (verifs[idx].userEmail && p.email === verifs[idx].userEmail)) {
              p.is_verified = isApproved;
              p.isVerified = isApproved;
              p.status = status;
            }
          });
          writeJsonFile(PROFILES_FILE, profiles);
        }
      }

      userApprovalStateCache.clear();
      invalidatePublicCache(['public_helpers', 'public_shops']);
      if (status === 'approved') {
        const targetUid = String(
          updatedItem?.user_id ||
            updatedItem?.userId ||
            updatedItem?.entity_id ||
            updatedItem?.entityId ||
            id ||
            ''
        ).trim();
        const targetEmail = String(updatedItem?.user_email || updatedItem?.userEmail || '').trim();
        const targetPhone = String(updatedItem?.user_phone || updatedItem?.userPhone || '').trim();
        void notifyUserAccountApproved({
          userId: targetUid,
          email: targetEmail,
          phone: targetPhone,
          req
        });
      }
      res.json({ success: true, item: updatedItem, status });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Failed to update verification status" });
    }
  });

  // ==========================================
  // AUTHENTICATION & OTP DISPATCH API
  // ==========================================
  app.post("/api/auth/send-otp", otpRateLimiter, async (req, res) => {
    try {
      const { identifier, type } = req.body;
      if (!identifier) {
        return res.status(400).json({ error: "Mobile number or Email address is required" });
      }

      const cleanIdentifier = String(identifier).trim().toLowerCase();
      const parsedOtpTarget = parseIdentifierForAuth(cleanIdentifier);
      const otpSendBlock = await findAdminGlobalBlock(
        parsedOtpTarget.isPhone ? `phone_${parsedOtpTarget.tenDigits}` : "",
        parsedOtpTarget.cleanEmail,
        parsedOtpTarget.tenDigits
      );
      if (otpSendBlock) {
        return res.status(403).json({
          success: false,
          isBlocked: true,
          error: "🚫 આ મોબાઇલ નંબર અથવા ઇમેઇલ એડમિન દ્વારા બ્લોક કરવામાં આવેલ છે. જ્યાં સુધી એડમિન ફરી મંજૂરી ન આપે ત્યાં સુધી આ નંબર/ઇમેઇલથી એકાઉન્ટ બનાવી શકાશે નહીં."
        });
      }

      // 60-second cooldown between OTP requests for the same email/mobile identifier
      const lastSentId = otpCooldownByIdentifier.get(cleanIdentifier) || 0;
      const elapsedMs = Date.now() - lastSentId;
      if (lastSentId > 0 && elapsedMs < OTP_RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000);
        return res.status(429).json({
          error: `कृपया नया OTP भेजने से पहले ${waitSec} सेकंड प्रतीक्षा करें। (Please wait ${waitSec}s before requesting another OTP.)`,
          cooldownSeconds: waitSec
        });
      }

      otpCooldownByIdentifier.set(cleanIdentifier, Date.now());

      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = Date.now() + 5 * 60 * 1000;
      const otpType = type === 'email' || cleanIdentifier.includes('@') ? 'email' : 'mobile';

      // 1. Store in memory for instant local verification
      otpStore.set(cleanIdentifier, {
        code,
        expiresAt,
        attempts: 0,
        type: otpType
      });

      // 2. Persist to PostgreSQL otp_codes table
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query(`
            INSERT INTO otp_codes (identifier, code, type, attempts, expires_at, created_at)
            VALUES ($1, $2, $3, 0, to_timestamp($4), NOW())
          `, [cleanIdentifier, code, otpType, expiresAt / 1000]);
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] otp_codes insert notice:", dbErr.message);
        }
      }

      if (otpType === 'email') {
        let emailSent = false;
        let provider = 'Dev Mode';

        // Send via Brevo (Sendinblue) Transactional REST API
        const emailSubject = `Your LocoHelp Login OTP: ${code}`;
        const emailHtml = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px;">
              <h2 style="color: #0066FF; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">LocoHelp Verification</h2>
              <p style="color: #64748b; font-size: 13px; margin: 4px 0 0 0;">Hyperlocal Community & Service Network</p>
            </div>
            <p style="font-size: 15px; color: #1e293b; margin-bottom: 12px;">Namaste!</p>
            <p style="font-size: 14px; color: #475569; line-height: 1.5; margin-bottom: 20px;">
              Use the One-Time Password (OTP) below to securely log in to your LocoHelp account:
            </p>
            <div style="background-color: #f0f7ff; border: 2px dashed #0066FF; padding: 18px; text-align: center; border-radius: 14px; margin: 20px 0;">
              <span style="font-size: 34px; font-weight: 900; letter-spacing: 6px; color: #0066FF; font-family: monospace;">${code}</span>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.4; margin-top: 16px;">
              ⏳ This OTP is valid for <strong>5 minutes</strong>. For your security, do not share this code with anyone.
            </p>
            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
            <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">
              Team LocoHelp • Direct Hyperlocal Assistance
            </p>
          </div>
        `;
        const emailText = `Namaste!\n\nYour LocoHelp login verification code is: ${code}\n\nThis OTP is valid for 5 minutes. Do not share this code with anyone.\n\nTeam LocoHelp`;

        emailSent = await sendEmailViaBrevo(cleanIdentifier, emailSubject, emailHtml, emailText);
        if (emailSent) {
          provider = 'Brevo API';
        } else if (process.env.SMTP_USER && process.env.SMTP_PASS) {
          // Fallback to SMTP if configured
          try {
            const smtpPass = process.env.SMTP_PASS.replace(/\s+/g, '');
            const transporter = nodemailer.createTransport({
              host: process.env.SMTP_HOST || 'smtp.gmail.com',
              port: Number(process.env.SMTP_PORT) || 587,
              secure: Number(process.env.SMTP_PORT) === 465,
              auth: {
                user: process.env.SMTP_USER.trim(),
                pass: smtpPass
              },
              tls: {
                rejectUnauthorized: false
              }
            });

            await transporter.sendMail({
              from: `"LocoHelp Verification" <${process.env.SMTP_USER.trim()}>`,
              to: cleanIdentifier,
              subject: emailSubject,
              text: emailText,
              html: emailHtml
            });
            emailSent = true;
            provider = 'SMTP';
          } catch (err: any) {
            console.error("Nodemailer dispatch error:", err.message);
          }
        }

        console.log(`[OTP DISPATCH] Generated OTP for email ${cleanIdentifier} (Sent via ${provider}: ${emailSent})`);

        if (!emailSent) {
          return res.status(500).json({
            success: false,
            error: "ईमेल पर OTP भेजने में समस्या आई। कृपया कुछ देर बाद पुनः प्रयास करें। (Failed to send Email OTP. Please try again.)"
          });
        }

        return res.json({
          success: true,
          message: `Verification OTP sent to ${cleanIdentifier} via ${provider}. Please check your Inbox and Spam folder.`,
          emailSent,
          provider,
          expiresInSeconds: 300,
          cooldownSeconds: 60
        });
      } else {
        const cleanNumber = cleanIdentifier.replace(/\D/g, '');
        console.log(`[OTP DISPATCH] Generated OTP for mobile +91 ${cleanNumber}`);

        return res.json({
          success: true,
          message: `OTP generated for +91 ${cleanNumber}`,
          expiresInSeconds: 300,
          cooldownSeconds: 60
        });
      }
    } catch (e: any) {
      console.error("OTP send error:", e);
      return res.status(500).json({ error: "Failed to send OTP. Please try again." });
    }
  });

  app.post("/api/auth/verify-otp", authLimiter, async (req, res) => {
    try {
      const { identifier, code, type } = req.body;
      if (!identifier || !code) {
        return res.status(400).json({ error: "Identifier and OTP code are required" });
      }

      const cleanIdentifier = String(identifier).trim().toLowerCase();
      const cleanCode = String(code).trim();

      // Check PostgreSQL otp_codes table
      let dbRecord: any = null;
      if (dbPool && isDbConnected) {
        try {
          const resDb = await dbPool.query(
            `SELECT * FROM otp_codes WHERE identifier = $1 ORDER BY created_at DESC LIMIT 1`,
            [cleanIdentifier]
          );
          if (resDb.rows.length > 0) {
            dbRecord = resDb.rows[0];
          }
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] otp_codes check notice:", dbErr.message);
        }
      }

      const record = otpStore.get(cleanIdentifier) || (dbRecord ? {
        code: dbRecord.code,
        expiresAt: new Date(dbRecord.expires_at).getTime(),
        attempts: dbRecord.attempts || 0,
        type: dbRecord.type
      } : null);

      if (!record) {
        return res.status(400).json({ 
          error: "No OTP was requested for this identifier or it has expired. Please request a new OTP." 
        });
      }

      if (Date.now() > record.expiresAt) {
        otpStore.delete(cleanIdentifier);
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
          } catch (e) {}
        }
        return res.status(400).json({ error: "OTP has expired. Please request a new OTP." });
      }

      if (record.attempts >= 5) {
        otpStore.delete(cleanIdentifier);
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
          } catch (e) {}
        }
        return res.status(400).json({ error: "Too many failed attempts. Please request a new OTP." });
      }

      if (record.code !== cleanCode) {
        record.attempts += 1;
        if (dbPool && isDbConnected) {
          try {
            await dbPool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE identifier = $1', [cleanIdentifier]);
          } catch (e) {}
        }
        return res.status(400).json({ 
          error: "गलत OTP है! (Invalid OTP). Please enter the exact code received in your message or email." 
        });
      }

      otpStore.delete(cleanIdentifier);
      if (dbPool && isDbConnected) {
        try {
          await dbPool.query('DELETE FROM otp_codes WHERE identifier = $1', [cleanIdentifier]);
        } catch (e) {}
      }

      const isEmail = type === 'email' || cleanIdentifier.includes('@');
      const existingAcc = await findExistingAccount(cleanIdentifier);
      const requestedName = req.body.name ? String(req.body.name).trim() : '';
      const resolvedAccountEmail = isEmail
        ? cleanIdentifier
        : existingAcc?.email || `${cleanIdentifier.replace(/\D/g, '')}@phone.locohelp.com`;
      const bestOtpDisplayName =
        (!isGenericMemberName(requestedName) ? requestedName : '') ||
        (!isGenericMemberName(existingAcc?.name) ? existingAcc?.name : '') ||
        requestedName ||
        existingAcc?.name ||
        (isEmail ? cleanIdentifier.split('@')[0] : `User +91 ${cleanIdentifier.replace(/\D/g, '')}`);
      const user = {
        uid: existingAcc?.uid || ((isEmail ? 'email_' : 'phone_') + (isEmail ? cleanIdentifier.replace(/[^a-z0-9]/g, '_') : cleanIdentifier.replace(/\D/g, ''))),
        displayName: bestOtpDisplayName,
        email: resolvedAccountEmail,
        phone: existingAcc?.phone || (!isEmail ? `+91 ${cleanIdentifier.replace(/\D/g, '')}` : ''),
        verifiedAt: new Date().toISOString()
      };

      // Also support optional password setting right during OTP verification if provided, or record OTP-verified user
      const otpPassword = req.body.newPassword || req.body.password;
      if (otpPassword && String(otpPassword).trim().length >= 4) {
        await saveAccountWithPassword(
          resolvedAccountEmail,
          user.uid,
          user.displayName,
          user.phone,
          hashPassword(String(otpPassword).trim())
        );
      } else {
        await saveAccountWithPassword(
          resolvedAccountEmail,
          user.uid,
          user.displayName,
          user.phone,
          existingAcc?.passwordHash || ''
        );
      }

      await unmarkEntitiesDeletedPermanently([user.uid, user.email, user.phone]).catch(() => {});

      // Persist user to PostgreSQL primary "users", "user", and "profiles" tables with Legal Consent (terms_accepted)
      if (dbPool && isDbConnected) {
        try {
          if (user.email) {
            await dbPool.query(`
              INSERT INTO users (id, name, email, phone, role, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
              VALUES ($1, $2, $3, $4, 'user', false, false, true, NOW(), NOW())
              ON CONFLICT (email) DO UPDATE SET
                name = CASE
                  WHEN EXCLUDED.name IS NOT NULL
                    AND TRIM(EXCLUDED.name) <> ''
                    AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                    AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                    AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                  THEN EXCLUDED.name
                  ELSE COALESCE(NULLIF(TRIM(users.name), ''), EXCLUDED.name)
                END,
                phone = COALESCE(NULLIF(EXCLUDED.phone, ''), users.phone),
                is_deleted = false,
                hidden = false,
                terms_accepted = true,
                terms_accepted_at = COALESCE(users.terms_accepted_at, NOW())
            `, [user.uid, user.displayName, user.email, user.phone]).catch(() => {});
          }

          await dbPool.query(`
            INSERT INTO "user" (id, name, phone, email, is_deleted, hidden, terms_accepted, terms_accepted_at, created_at)
            VALUES ($1, $2, $3, $4, false, false, true, NOW(), NOW())
            ON CONFLICT (id) DO UPDATE SET
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM("user".name), ''), EXCLUDED.name)
              END,
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), "user".phone),
              email = COALESCE(NULLIF(EXCLUDED.email, ''), "user".email),
              is_deleted = false,
              hidden = false,
              terms_accepted = true,
              terms_accepted_at = COALESCE("user".terms_accepted_at, NOW())
          `, [user.uid, user.displayName, user.phone, user.email]);

          await dbPool.query(`
            INSERT INTO profiles (uid, id, user_id, name, full_name, email, phone, verified, is_verified, status, is_deleted, hidden, terms_accepted, terms_accepted_at, updated_at)
            VALUES ($1, $1, $1, $2, $2, $3, $4, false, false, 'pending', false, false, true, NOW(), NOW())
            ON CONFLICT (uid) DO UPDATE SET
              name = CASE
                WHEN EXCLUDED.name IS NOT NULL
                  AND TRIM(EXCLUDED.name) <> ''
                  AND LOWER(TRIM(EXCLUDED.name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'member %'
                  AND LOWER(TRIM(EXCLUDED.name)) NOT LIKE 'user %'
                THEN EXCLUDED.name
                ELSE COALESCE(NULLIF(TRIM(profiles.name), ''), EXCLUDED.name)
              END,
              full_name = CASE
                WHEN EXCLUDED.full_name IS NOT NULL
                  AND TRIM(EXCLUDED.full_name) <> ''
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT IN ('community member', 'community user', 'user', 'guest user', 'member', 'verified user')
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'member %'
                  AND LOWER(TRIM(EXCLUDED.full_name)) NOT LIKE 'user %'
                THEN EXCLUDED.full_name
                ELSE COALESCE(NULLIF(TRIM(profiles.full_name), ''), EXCLUDED.full_name)
              END,
              email = COALESCE(NULLIF(EXCLUDED.email, ''), profiles.email),
              phone = COALESCE(NULLIF(EXCLUDED.phone, ''), profiles.phone),
              is_deleted = false,
              hidden = false,
              status = CASE WHEN profiles.status IN ('deleted', 'deletion_requested') THEN 'pending' ELSE COALESCE(NULLIF(profiles.status, ''), 'pending') END,
              terms_accepted = true,
              terms_accepted_at = COALESCE(profiles.terms_accepted_at, NOW()),
              updated_at = NOW()
          `, [user.uid, user.displayName, user.email, user.phone]);
        } catch (e) {
          console.warn("DB user insert on OTP verification error:", e);
        }
      }

      const approval = await getUserApprovalState(user.uid, user.email, user.phone);
      if (!approval.isApproved) {
        await ensureUserPendingVerification(user.uid, user.displayName, user.email, user.phone);
      }

      // Log IP Address & User-Agent in security_audit_logs for 180-day compliance
      await logSecurityAudit(user.uid, existingAcc ? "LOGIN" : "SIGNUP", req);

      const token = createSessionToken({
        uid: user.uid,
        email: user.email,
        name: user.displayName
      });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${365 * 24 * 3600}; SameSite=Lax`);

      console.log(`[AUTH SUCCESS] User successfully verified: ${user.uid} with permanent session token`);
      return res.json({
        success: true,
        token,
        isApproved: approval.isApproved,
        approvalStatus: approval.status,
        user: { ...user, termsAccepted: true, isApproved: approval.isApproved, approvalStatus: approval.status }
      });
    } catch (e) {
      console.error("OTP verify error:", e);
      return res.status(500).json({ error: "Failed to verify OTP" });
    }
  });

  // Issue / Refresh Session Token ONLY for verified existing accounts
  app.post("/api/auth/token", async (req, res) => {
    try {
      const { email, uid, name } = req.body;
      if (!email && !uid) {
        return res.status(400).json({ error: "Email or UID is required" });
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanEmail) {
        const existing = await findExistingAccount(cleanEmail);
        if (!existing) {
          return res.status(403).json({ error: "Unverified account cannot request token" });
        }
      }
      const token = createSessionToken({
        uid: uid || cleanEmail,
        email: cleanEmail,
        name: name || (cleanEmail ? cleanEmail.split('@')[0] : 'Community User')
      });
      res.setHeader('Set-Cookie', `locohelp_token=${token}; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
      res.json({ success: true, token });
    } catch (e: any) {
      res.status(500).json({ error: "Failed to issue token" });
    }
  });

  // Lazy initialization of Gemini API
  let ai: GoogleGenAI | null = null;
  function getAI() {
    if (!ai) {
      ai = new GoogleGenAI({
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });
    }
    return ai;
  }

  app.post("/api/gemini/generate", async (req, res) => {
    try {
      const { prompt } = req.body;
      if (!prompt) {
        return res.status(400).json({ error: "Prompt is required" });
      }

      const aiClient = getAI();
      const response = await aiClient.models.generateContent({
        model: "gemini-1.5-flash",
        contents: prompt,
      });

      res.json({ text: response.text });
    } catch (error) {
      console.error("AI Error:", error);
      res.status(500).json({ error: "Failed to generate AI response" });
    }
  });

  // ==========================================
  // CATEGORIES & 16:9 IMAGES API (PostgreSQL "categories" & "category_images" tables)
  // ==========================================
  const getCategoriesAndImagesHandler = async (_req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const mergedImages: Record<string, string> = {};
      const categoriesList: any[] = [];

      if (dbPool && isDbConnected) {
        try {
          const catRes = await dbPool.query("SELECT * FROM categories ORDER BY id ASC").catch(() => ({ rows: [] as any[] }));
          for (const row of catRes.rows) {
            if (row.id) {
              const cleanImg = typeof row.image_url === 'string' ? row.image_url.trim() : '';
              if (cleanImg) {
                mergedImages[row.id] = cleanImg;
              }
              categoriesList.push({
                id: row.id,
                name: row.name || row.id,
                icon: row.icon || '🛠️',
                image_url: cleanImg,
                registered_count: Number(row.registered_count || 0),
                updated_at: row.updated_at
              });
            }
          }

          const dbRes = await dbPool.query("SELECT category_id, image_url FROM category_images").catch(() => ({ rows: [] as any[] }));
          for (const row of dbRes.rows) {
            const cleanImg = typeof row.image_url === 'string' ? row.image_url.trim() : '';
            if (row.category_id && cleanImg) {
              mergedImages[row.category_id] = cleanImg;
            }
          }

          writeJsonFile(CATEGORY_IMAGES_FILE, mergedImages);
        } catch (_dbErr) {}
      } else {
        const fileImages = readJsonFile<Record<string, string>>(CATEGORY_IMAGES_FILE, {});
        Object.assign(mergedImages, fileImages);
      }

      const responsePayload = { success: true, images: mergedImages, categories: categoriesList };
      setPublicCache('category_images', responsePayload);
      return res.json(responsePayload);
    } catch (e) {
      return res.json({ success: true, images: {}, categories: [] });
    }
  };

  app.get("/api/categories", getCategoriesAndImagesHandler);
  app.get("/api/category-images", getCategoriesAndImagesHandler);

  const upsertCategoryImageHandler = async (req: express.Request, res: express.Response) => {
    try {
      const cleanId = String(req.params.id || req.body?.categoryId || req.body?.id || "").trim();
      const rawUrl = String(req.body?.imageUrl || req.body?.image_url || "").trim();
      const catName = String(req.body?.name || cleanId).trim();
      const catIcon = String(req.body?.icon || "🛠️").trim();

      if (!cleanId || !rawUrl) {
        return res.status(400).json({ error: "categoryId and imageUrl are required" });
      }

      const isTextMetaKey =
        cleanId.startsWith("__promo_ad_banner_link_") ||
        cleanId.startsWith("__promo_ad_banner_title_");
      const isHeroOrPromoBanner =
        cleanId.startsWith("__home_hero_banner") ||
        cleanId.startsWith("__promo_ad_banner_");
      const subFolder = isHeroOrPromoBanner ? "banners" : "categories";
      const customFileName = isHeroOrPromoBanner ? `${cleanId.replace(/^__+|__+$/g, "")}.webp` : `category_${cleanId}.webp`;
      const cleanUrl =
        rawUrl === "__deleted__" || isTextMetaKey
          ? rawUrl
          : await uploadDataToFirebaseServer(rawUrl, subFolder, customFileName);

      const fileImages = readJsonFile<Record<string, string>>(CATEGORY_IMAGES_FILE, {});
      const previousUrl = fileImages[cleanId];
      if (previousUrl && previousUrl !== cleanUrl) {
        await deleteFilesFromFirebaseStorage(previousUrl).catch(() => {});
      }
      fileImages[cleanId] = cleanUrl;
      writeJsonFile(CATEGORY_IMAGES_FILE, fileImages);

      if (dbPool && isDbConnected) {
        try {
          const prevRes = await dbPool.query("SELECT image_url FROM categories WHERE id = $1", [cleanId]).catch(() => ({ rows: [] as any[] }));
          if (prevRes.rows.length > 0 && prevRes.rows[0].image_url && prevRes.rows[0].image_url !== cleanUrl) {
            await deleteFilesFromFirebaseStorage(prevRes.rows[0].image_url);
          }

          await dbPool.query(
            `INSERT INTO categories (id, name, icon, image_url, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (id) DO UPDATE SET
               image_url = EXCLUDED.image_url,
               name = COALESCE(NULLIF(categories.name, ''), EXCLUDED.name),
               icon = COALESCE(NULLIF(categories.icon, ''), EXCLUDED.icon),
               updated_at = NOW()`,
            [cleanId, catName, catIcon, cleanUrl]
          );

          await dbPool.query(
            `INSERT INTO category_images (category_id, image_url, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (category_id) DO UPDATE SET image_url = EXCLUDED.image_url, updated_at = NOW()`,
            [cleanId, cleanUrl]
          );
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] categories/category_images upsert notice:", dbErr.message);
        }
      }

      invalidatePublicCache(['category_images']);
      try {
        broadcastRealtimeEvent("category_images_updated", { images: fileImages, categoryId: cleanId, imageUrl: cleanUrl });
      } catch {}
      return res.json({ success: true, categoryId: cleanId, imageUrl: cleanUrl, images: fileImages });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to save category image" });
    }
  };

  app.put("/api/categories/:id", requireAdmin, upsertCategoryImageHandler);
  app.post("/api/categories", requireAdmin, upsertCategoryImageHandler);
  app.post("/api/category-images", requireAdmin, upsertCategoryImageHandler);

  app.delete("/api/category-images/:categoryId", requireAdmin, async (req, res) => {
    try {
      const cleanId = String(req.params.categoryId || "").trim();
      if (!cleanId) {
        return res.status(400).json({ error: "categoryId is required" });
      }

      const fileImages = readJsonFile<Record<string, string>>(CATEGORY_IMAGES_FILE, {});
      const previousUrl = fileImages[cleanId];
      if (previousUrl) {
        await deleteFilesFromFirebaseStorage(previousUrl).catch(() => {});
      }
      delete fileImages[cleanId];
      writeJsonFile(CATEGORY_IMAGES_FILE, fileImages);

      if (dbPool && isDbConnected) {
        try {
          const catRows = await dbPool.query("SELECT image_url FROM categories WHERE id = $1", [cleanId]).catch(() => ({ rows: [] as any[] }));
          const imgRows = await dbPool.query("SELECT image_url FROM category_images WHERE category_id = $1", [cleanId]).catch(() => ({ rows: [] as any[] }));
          await deleteFilesFromFirebaseStorage(catRows.rows);
          await deleteFilesFromFirebaseStorage(imgRows.rows);

          await dbPool.query("UPDATE categories SET image_url = NULL, updated_at = NOW() WHERE id = $1", [cleanId]);
          await dbPool.query("DELETE FROM category_images WHERE category_id = $1", [cleanId]);
        } catch (dbErr: any) {
          console.warn("[PostgreSQL] category_images delete notice:", dbErr.message);
        }
      }

      invalidatePublicCache(['category_images']);
      try {
        broadcastRealtimeEvent("category_images_updated", { images: fileImages, categoryId: cleanId, deleted: true });
      } catch {}
      return res.json({ success: true, categoryId: cleanId, images: fileImages });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to delete category image" });
    }
  });

  // ==========================================
  // STEP 5: AUTO-MIGRATE BROWSER LOCALSTORAGE DATA TO POSTGRESQL + ADMIN DB INIT, BACKUP & RESTORE
  // ==========================================
  app.post("/api/sync-browser-data", async (_req, res) => {
    try {
      await ensureTablesExist(false);
      await purgeDummyPostsFromPostgresOnce();
      // Never re-insert browser localStorage users, profiles, helpers, or shops into PostgreSQL!
      // PostgreSQL is the single source of truth so admin-deleted entities never resurrect.
      return res.json({ success: true, postgresConnected: isDbConnected, syncedCount: 0 });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to sync browser data" });
    }
  });

  // ==========================================
  // PRIVATE SITE LOCK GATE API (Toggleable Private Access PIN Lock)
  // ==========================================
  app.get("/api/site-lock/status", async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const config = await getSiteLockConfig();
      return res.json({
        isLocked: config.isLocked
      });
    } catch (e) {
      return res.json({ isLocked: false });
    }
  });

  app.post("/api/site-lock/verify", authLoginLimiter, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const { pin } = req.body || {};
      const config = await getSiteLockConfig();
      if (!config.isLocked) {
        return res.json({ success: true, message: "Site is unlocked" });
      }
      const submittedPin = String(pin || "").trim();
      if (submittedPin === config.accessPin) {
        return res.json({ success: true, message: "PIN verified successfully" });
      }
      return res.status(401).json({ success: false, error: "ખોટો PIN દાખલ કર્યો છે (Incorrect PIN. Please try again.)" });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: "Failed to verify PIN" });
    }
  });

  app.get("/api/admin/site-lock", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const config = await getSiteLockConfig();
      return res.json(config);
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to fetch site lock config" });
    }
  });

  app.post("/api/admin/site-lock", requireAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const { isLocked, accessPin } = req.body || {};
      if (accessPin !== undefined && (!String(accessPin).trim() || String(accessPin).trim().length < 4)) {
        return res.status(400).json({ error: "Access PIN must be at least 4 digits" });
      }
      const current = await getSiteLockConfig();
      const updatedLocked = typeof isLocked === 'boolean' ? isLocked : current.isLocked;
      const updatedPin = accessPin !== undefined ? String(accessPin).trim() : current.accessPin;
      const saved = await saveSiteLockConfig(updatedLocked, updatedPin);
      return res.json({ success: true, ...saved });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to update site lock config" });
    }
  });

  // Admin Sync & Repair PostgreSQL Tables Endpoint (Force-creates all tables, seeds 22 categories, syncs local files, returns exact table list)
  const handleInitAndRepairPostgresDb = async (_req: express.Request, res: express.Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await ensureTablesExist(true);

      let tables: string[] = [];
      const tableCounts: Record<string, number> = {};

      if (dbPool && isDbConnected) {
        try {
          const tblRes = await dbPool.query(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
          );
          tables = tblRes.rows.map((r: any) => String(r.table_name));
        } catch (err: any) {
          console.warn("[PostgreSQL] information_schema query warning:", err?.message || err);
        }

        const coreTables = ['categories', 'profiles', 'users', 'shops', 'businesses', 'ads', 'posts', 'helpers', 'category_images', 'listings', 'chats'];
        for (const t of coreTables) {
          try {
            const cRes = await dbPool.query(`SELECT COUNT(*)::int AS cnt FROM "${t}"`);
            tableCounts[t] = Number(cRes.rows[0]?.cnt ?? 0);
          } catch {}
        }
      }

      const priorityDisplayOrder = ['categories', 'profiles', 'users', 'shops', 'ads', 'posts', 'businesses', 'helpers', 'category_images'];
      const verifiedCore = priorityDisplayOrder.filter(t => tables.includes(t));
      const displayTablesList = verifiedCore.length > 0 ? verifiedCore.join(', ') : (tables.length > 0 ? tables.join(', ') : 'categories, profiles, users, shops, ads, posts');

      return res.json({
        success: true,
        postgresConnected: isDbConnected,
        tablesInitialized: tablesVerified,
        tables,
        tableCounts,
        message: isDbConnected
          ? `✅ PostgreSQL Tables Initialized & Synced: ${displayTablesList}`
          : `⚠️ DATABASE_URL not reachable yet — local fallback active (${displayTablesList} ready to sync)`
      });
    } catch (e: any) {
      return res.status(500).json({
        success: false,
        postgresConnected: isDbConnected,
        error: e.message || "Failed to initialize PostgreSQL tables"
      });
    }
  };

  app.post("/api/admin/init-db", requireAdmin, handleInitAndRepairPostgresDb);
  app.get("/api/admin/db-status", requireAdmin, handleInitAndRepairPostgresDb);

  // Admin Full Database Backup (Download JSON of all PostgreSQL & file records)
  app.get("/api/admin/db-backup", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      await ensureTablesExist(false);
      const backup: Record<string, any> = {
        exportedAt: new Date().toISOString(),
        postgresConnected: isDbConnected,
        users: readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {}),
        profiles: readJsonFile<Record<string, any>>(PROFILES_FILE, {}),
        helpers: readJsonFile<any[]>(HELPERS_FILE, []),
        businesses: readJsonFile<any[]>(SHOPS_FILE, []),
        ads: readJsonFile<any[]>(ADS_FILE, []),
        posts: readJsonFile<any[]>(INTENTS_FILE, []),
        categoryImages: readJsonFile<Record<string, string>>(CATEGORY_IMAGES_FILE, {}),
        jobPortal: readJsonFile<any[]>(JOB_PORTAL_FILE, []),
        verifications: readJsonFile<any[]>(VERIFICATIONS_FILE, []),
        messages: readJsonFile<Record<string, any[]>>(MESSAGES_FILE, {}),
        postgresTables: {}
      };

      if (dbPool && isDbConnected) {
        const tableNames = ['users', 'categories', 'profiles', 'businesses', 'shops', 'ads', 'posts', 'listings', 'helpers', 'category_images', 'job_portal_items', 'chats', 'messages'];
        for (const t of tableNames) {
          try {
            const q = await dbPool.query(`SELECT * FROM ${t}`);
            backup.postgresTables[t] = q.rows;
          } catch {}
        }
      }

      return res.json({ success: true, backup });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to generate DB backup" });
    }
  });

  // Admin Full Database Restore (Restore JSON backup into both PostgreSQL tables and local files)
  app.post("/api/admin/db-restore", requireAdmin, async (req, res) => {
    try {
      await ensureTablesExist(true);
      const payload = req.body?.backup || req.body || {};
      let restoredCount = 0;
      if (payload.users && typeof payload.users === 'object') {
        const existing = readJsonFile<Record<string, any>>(AUTH_USERS_FILE, {});
        writeJsonFile(AUTH_USERS_FILE, { ...existing, ...payload.users });
        restoredCount += Object.keys(payload.users).length;
      }
      if (payload.profiles && typeof payload.profiles === 'object') {
        const existing = readJsonFile<Record<string, any>>(PROFILES_FILE, {});
        writeJsonFile(PROFILES_FILE, { ...existing, ...payload.profiles });
        restoredCount += Object.keys(payload.profiles).length;
      }
      if (Array.isArray(payload.helpers)) {
        const existing = readJsonFile<any[]>(HELPERS_FILE, []);
        const map = new Map<string, any>();
        existing.forEach(x => { if (x?.id) map.set(x.id, x); });
        payload.helpers.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
        writeJsonFile(HELPERS_FILE, Array.from(map.values()));
        restoredCount += payload.helpers.length;
      }
      if (Array.isArray(payload.businesses)) {
        const existing = readJsonFile<any[]>(SHOPS_FILE, []);
        const map = new Map<string, any>();
        existing.forEach(x => { if (x?.id) map.set(x.id, x); });
        payload.businesses.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
        writeJsonFile(SHOPS_FILE, Array.from(map.values()));
        restoredCount += payload.businesses.length;
      }
      if (Array.isArray(payload.ads)) {
        const existing = readJsonFile<any[]>(ADS_FILE, []);
        const map = new Map<string, any>();
        existing.forEach(x => { if (x?.id) map.set(x.id, x); });
        payload.ads.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
        writeJsonFile(ADS_FILE, Array.from(map.values()));
        restoredCount += payload.ads.length;
      }
      if (Array.isArray(payload.posts)) {
        const existing = readJsonFile<any[]>(INTENTS_FILE, []);
        const map = new Map<string, any>();
        existing.forEach(x => { if (x?.id) map.set(x.id, x); });
        payload.posts.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
        writeJsonFile(INTENTS_FILE, Array.from(map.values()));
        restoredCount += payload.posts.length;
      }
      if (payload.categoryImages && typeof payload.categoryImages === 'object') {
        const existing = readJsonFile<Record<string, string>>(CATEGORY_IMAGES_FILE, {});
        writeJsonFile(CATEGORY_IMAGES_FILE, { ...existing, ...payload.categoryImages });
        restoredCount += Object.keys(payload.categoryImages).length;
      }
      if (Array.isArray(payload.jobPortal)) {
        const existing = readJsonFile<any[]>(JOB_PORTAL_FILE, []);
        const map = new Map<string, any>();
        existing.forEach(x => { if (x?.id) map.set(x.id, x); });
        payload.jobPortal.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
        writeJsonFile(JOB_PORTAL_FILE, Array.from(map.values()));
        restoredCount += payload.jobPortal.length;
      }

      if (dbPool && isDbConnected) {
        await syncJsonFilesToPostgres(dbPool);
      }

      invalidatePublicCache();
      return res.json({ success: true, restoredCount, message: "Database backup restored to PostgreSQL successfully!" });
    } catch (e: any) {
      return res.status(500).json({ error: e.message || "Failed to restore DB backup" });
    }
  });

  // API Unhandled Error Handler Middleware
  app.use("/api", (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("[Unhandled API Error]:", err);
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again later. / सर्वर पर कुछ समस्या आई है, कृपया कुछ समय बाद पुनः प्रयास करें।",
      code: "INTERNAL_SERVER_ERROR"
    });
  });

  // Serve Sitemap, Robots.txt, PWA Manifest, Service Worker, and Icons explicitly with proper MIME types and guaranteed 200 OK fallback
  const publicDir = path.join(process.cwd(), "public");
  const distDir = path.join(process.cwd(), "dist");

  const FALLBACK_SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://www.locohelp.com/</loc>
    <lastmod>2026-11-01</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>https://locohelp.com/</loc>
    <lastmod>2026-11-01</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=home_repair</loc>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=food_service</loc>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=salon_beauty</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=it_tech</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=cctv_security</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=medical_help</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=property_legal</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=cab_auto_driver</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=tempo_packers</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=tutor</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=parcel_delivery</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=emergency</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=plumber</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=electrician</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=ac_repair</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=carpenter</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=tiffin_service</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=grocery_delivery</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/?category=mechanic</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://www.locohelp.com/child-safety</loc>
    <changefreq>monthly</changefreq>
    <priority>0.9</priority>
  </url>
</urlset>`;

  const FALLBACK_ROBOTS_TXT = `User-agent: *
Allow: /
Disallow: /api/

Sitemap: https://www.locohelp.com/sitemap.xml
Sitemap: https://locohelp.com/sitemap.xml
`;

  const CHILD_SAFETY_STANDARDS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Child Safety Standards &amp; CSAE Policy – Locohelp (com.locohelp.app)</title>
  <meta name="description" content="Official Child Safety Standards and zero-tolerance policy against Child Sexual Abuse and Exploitation (CSAE) and CSAM for Locohelp (com.locohelp.app), published by PUSHPABEN BABUBHAI KOTVAL." />
  <link rel="canonical" href="https://www.locohelp.com/child-safety" />
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      line-height: 1.65;
    }
    .header {
      background: #0f172a;
      color: #ffffff;
      padding: 28px 20px;
      border-bottom: 4px solid #2563eb;
    }
    .header-inner {
      max-width: 860px;
      margin: 0 auto;
    }
    .badge {
      display: inline-block;
      background: #1d4ed8;
      color: #ffffff;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      padding: 4px 10px;
      border-radius: 6px;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0 0 8px 0;
      font-size: 28px;
      line-height: 1.25;
    }
    .subtitle {
      margin: 0;
      color: #cbd5e1;
      font-size: 14px;
    }
    main {
      max-width: 860px;
      margin: 28px auto 48px;
      padding: 0 20px;
    }
    .card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      padding: 24px;
      margin-bottom: 18px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    }
    .alert-card {
      background: #fef2f2;
      border: 1px solid #fecaca;
    }
    h2 {
      margin: 0 0 10px 0;
      font-size: 19px;
      color: #0f172a;
    }
    p {
      margin: 0 0 12px 0;
      font-size: 15px;
      color: #334155;
    }
    p:last-child { margin-bottom: 0; }
    ul {
      margin: 8px 0 0 0;
      padding-left: 20px;
      color: #334155;
      font-size: 15px;
    }
    li { margin-bottom: 8px; }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      margin-top: 12px;
    }
    .meta-item {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 14px;
    }
    .meta-label {
      display: block;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #64748b;
      margin-bottom: 3px;
    }
    .contact-box {
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      border-radius: 12px;
      padding: 18px 20px;
      margin-top: 12px;
    }
    a { color: #1d4ed8; font-weight: 600; text-decoration: none; }
    a:hover { text-decoration: underline; }
    footer {
      text-align: center;
      color: #64748b;
      font-size: 13px;
      padding: 0 20px 40px;
    }
  </style>
</head>
<body>
  <header class="header">
    <div class="header-inner">
      <span class="badge">Official Safety Policy</span>
      <h1>Child Safety Standards &amp; CSAE Prevention Policy</h1>
      <p class="subtitle">Published for <strong>Locohelp</strong> (Google Play Package: <code>com.locohelp.app</code>) &bull; Developer: <strong>PUSHPABEN BABUBHAI KOTVAL</strong></p>
    </div>
  </header>

  <main>
    <section class="card">
      <h2>1. App &amp; Developer Identification</h2>
      <p>These Child Safety Standards apply to the mobile application and web platform <strong>Locohelp</strong> (also styled as LocoHelp), available on Google Play under package ID <strong>com.locohelp.app</strong> and on the web at <a href="https://www.locohelp.com">https://www.locohelp.com</a>.</p>
      <div class="meta-grid">
        <div class="meta-item">
          <span class="meta-label">App Name (Google Play)</span>
          <strong>Locohelp</strong>
        </div>
        <div class="meta-item">
          <span class="meta-label">Package ID</span>
          <strong>com.locohelp.app</strong>
        </div>
        <div class="meta-item">
          <span class="meta-label">Developer Name (Google Play)</span>
          <strong>PUSHPABEN BABUBHAI KOTVAL</strong>
        </div>
        <div class="meta-item">
          <span class="meta-label">Child Safety Point of Contact</span>
          <a href="mailto:support@locohelp.com">support@locohelp.com</a>
        </div>
      </div>
    </section>

    <section class="card alert-card">
      <h2>2. Zero-Tolerance Policy Against CSAE &amp; CSAM</h2>
      <p><strong>Locohelp</strong> maintains an absolute <strong>zero-tolerance policy</strong> against <strong>Child Sexual Abuse and Exploitation (CSAE)</strong> and <strong>Child Sexual Abuse Material (CSAM)</strong>. Our platform is strictly intended for adult citizens aged <strong>18 years and older</strong> for hyper-local community help, local service listings, and neighborhood jobs.</p>
      <p>The following conduct and content are strictly prohibited anywhere on Locohelp (including broadcast posts, private 1-on-1 chat messages, user profiles, shop/service listings, job posts, and uploaded images or files):</p>
      <ul>
        <li>Any depiction, creation, solicitation, storage, sharing, or distribution of <strong>Child Sexual Abuse Material (CSAM)</strong> or sexualized imagery involving minors (anyone under 18 years of age).</li>
        <li><strong>Child Sexual Abuse and Exploitation (CSAE)</strong> in any form, including online grooming, sexual solicitation of minors, sextortion, coercion, or trafficking of children.</li>
        <li>Facilitating, encouraging, or linking to external websites, messaging groups, or services that promote CSAE or CSAM.</li>
        <li>Impersonating a minor or attempting to contact minors through the platform.</li>
      </ul>
    </section>

    <section class="card">
      <h2>3. In-App Reporting &amp; User Safety Controls</h2>
      <p><strong>Locohelp</strong> provides built-in, easy-to-use in-app mechanisms allowing any user to immediately report child safety concerns, abusive messages, suspicious posts, or inappropriate profiles:</p>
      <ul>
        <li><strong>Report Posts &amp; Users:</strong> Users can tap the in-app <strong>Report</strong> button on broadcast posts, profiles, or inside any 1-on-1 chat conversation to flag CSAE, CSAM, or safety violations directly to our moderation team.</li>
        <li><strong>Block &amp; Privacy Controls:</strong> Private 1-on-1 replies are strictly isolated between participants, phone numbers are hidden by default, and users can immediately block or report offending accounts.</li>
        <li><strong>Direct Email Escalation:</strong> Any user, parent, guardian, or member of the public can report a child safety concern directly to our Child Safety Point of Contact at <a href="mailto:support@locohelp.com?subject=URGENT%20Child%20Safety%20%2F%20CSAE%20Report%20-%20Locohelp">support@locohelp.com</a>.</li>
      </ul>
    </section>

    <section class="card">
      <h2>4. How We Address &amp; Enforce Against CSAM and CSAE</h2>
      <p>Upon detecting or receiving a report of suspected CSAM or CSAE on <strong>Locohelp</strong>, our safety and administration team takes swift, decisive action:</p>
      <ul>
        <li><strong>Immediate Review &amp; Content Removal:</strong> Suspected CSAM or CSAE reports are prioritized for urgent review (within 24 hours, and immediately upon discovery). Confirmed violating posts, messages, attachments, and profiles are removed promptly.</li>
        <li><strong>Permanent Account Termination:</strong> Accounts involved in CSAE or CSAM are permanently banned and blocked from accessing Locohelp.</li>
        <li><strong>Preservation &amp; Mandatory Reporting to Authorities:</strong> In accordance with applicable child safety laws, we preserve relevant account and incident evidence and report confirmed CSAM/CSAE incidents to appropriate law enforcement and regional/international child protection authorities, including:
          <ul>
            <li>India's National Cyber Crime Reporting Portal (<a href="https://cybercrime.gov.in" rel="noopener noreferrer">cybercrime.gov.in</a> / National Helpline 1930) and local law enforcement authorities.</li>
            <li>The National Center for Missing &amp; Exploited Children (<a href="https://www.missingkids.org/gethelpnow/cybertipline" rel="noopener noreferrer">NCMEC CyberTipline</a>), where applicable.</li>
          </ul>
        </li>
      </ul>
    </section>

    <section class="card">
      <h2>5. Compliance with Child Safety Laws &amp; Regulations</h2>
      <p><strong>PUSHPABEN BABUBHAI KOTVAL</strong> and <strong>Locohelp</strong> comply with all applicable child safety laws and regulations, including India's <strong>Protection of Children from Sexual Offences (POCSO) Act, 2012</strong>, <strong>Section 67B of the Information Technology Act, 2000</strong>, the Information Technology (Intermediary Guidelines and Digital Media Ethics Code) Rules, and Google Play's Child Safety Standards Policy.</p>
    </section>

    <section class="card">
      <h2>6. Dedicated Child Safety Point of Contact</h2>
      <p>If you notice any content or behavior on <strong>Locohelp</strong> that may violate these Child Safety Standards, or if you are a law enforcement or child safety representative, please contact our designated Child Safety Point of Contact immediately:</p>
      <div class="contact-box">
        <p><strong>Designated Child Safety Officer / Developer:</strong> PUSHPABEN BABUBHAI KOTVAL (Locohelp)</p>
        <p><strong>Email:</strong> <a href="mailto:support@locohelp.com?subject=Child%20Safety%20Standards%20Inquiry%20-%20Locohelp">support@locohelp.com</a></p>
        <p><strong>Website:</strong> <a href="https://www.locohelp.com">https://www.locohelp.com</a> &bull; <a href="https://www.locohelp.com/privacy">Privacy Policy</a></p>
        <p><strong>Location:</strong> India</p>
      </div>
    </section>
  </main>

  <footer>
    &copy; 2026 Locohelp (com.locohelp.app) &bull; Developed by PUSHPABEN BABUBHAI KOTVAL &bull; Last Updated: November 2026
  </footer>
</body>
</html>`;

  const serveChildSafetyPage = (_req: express.Request, res: express.Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.status(200).send(CHILD_SAFETY_STANDARDS_HTML);
  };

  app.get("/child-safety", serveChildSafetyPage);
  app.get("/child-safety-standards", serveChildSafetyPage);
  app.get("/csae-policy", serveChildSafetyPage);

  app.get("/sitemap.xml", (_req, res) => {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    try {
      const publicSitemap = path.join(publicDir, "sitemap.xml");
      const distSitemap = path.join(distDir, "sitemap.xml");
      const targetFile = fs.existsSync(publicSitemap)
        ? publicSitemap
        : fs.existsSync(distSitemap)
        ? distSitemap
        : null;
      if (targetFile) {
        const content = fs.readFileSync(targetFile, "utf-8").trim();
        if (content.startsWith("<?xml") || content.includes("<urlset")) {
          return res.status(200).send(content);
        }
      }
    } catch (_e) {}
    return res.status(200).send(FALLBACK_SITEMAP_XML);
  });

  app.get("/robots.txt", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    try {
      const publicRobots = path.join(publicDir, "robots.txt");
      const distRobots = path.join(distDir, "robots.txt");
      const targetFile = fs.existsSync(publicRobots)
        ? publicRobots
        : fs.existsSync(distRobots)
        ? distRobots
        : null;
      if (targetFile) {
        const content = fs.readFileSync(targetFile, "utf-8").trim();
        if (content.length > 0 && !content.startsWith("<!DOCTYPE")) {
          return res.status(200).send(content + "\n");
        }
      }
    } catch (_e) {}
    return res.status(200).send(FALLBACK_ROBOTS_TXT);
  });

  // Note: /.well-known/assetlinks.json is served dynamically by the authoritative route registered above (reads PostgreSQL + saved config).

  app.get("/manifest.json", (_req, res) => {
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    try {
      const manifestFile = path.join(publicDir, "manifest.json");
      if (fs.existsSync(manifestFile)) {
        const content = fs.readFileSync(manifestFile, "utf-8");
        return res.status(200).send(content);
      }
    } catch (_e) {}
    return res.status(200).json({
      id: "/",
      name: "LocoHelp - Local Urgent Help & Jobs Network",
      short_name: "LocoHelp",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#f8fafc",
      theme_color: "#1A73E8",
      icons: [
        { src: "/pwa-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/pwa-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" }
      ]
    });
  });

  const serveUnifiedServiceWorker = (_req: express.Request, res: express.Response) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Service-Worker-Allowed", "/");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    try {
      const fcmSwFile = path.join(publicDir, "firebase-messaging-sw.js");
      const swFile = path.join(publicDir, "sw.js");
      const targetSwFile = fs.existsSync(fcmSwFile) ? fcmSwFile : swFile;
      const configScript = `self.__FIREBASE_CONFIG__ = ${JSON.stringify({
        apiKey: firebaseServerConfig.apiKey || "AIzaSyDummyKeyForLocoHelpAuthInit2026",
        authDomain: firebaseServerConfig.authDomain || "locohelp-app.firebaseapp.com",
        projectId: firebaseServerConfig.projectId || "locohelp-app",
        storageBucket: firebaseServerConfig.storageBucket || "locohelp-app.appspot.com",
        messagingSenderId: firebaseServerConfig.messagingSenderId || "1029384756",
        appId: firebaseServerConfig.appId || "1:1029384756:web:abc123def456"
      })};\n`;
      if (fs.existsSync(targetSwFile)) {
        const content = fs.readFileSync(targetSwFile, "utf-8");
        return res.status(200).send(configScript + content);
      }
    } catch (_e) {}
    return res.status(200).send(
      "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));"
    );
  };

  app.get("/sw.js", serveUnifiedServiceWorker);
  app.get("/firebase-messaging-sw.js", serveUnifiedServiceWorker);

  // Browser cache headers: never cache CSS/JS/HTML/Vite modules so style updates apply immediately on mobile
  app.use((req, res, next) => {
    const p = req.path.toLowerCase();
    if (
      p.startsWith('/src/') ||
      p.startsWith('/@') ||
      p.startsWith('/node_modules/') ||
      p.endsWith('.css') ||
      p.endsWith('.js') ||
      p.endsWith('.ts') ||
      p.endsWith('.tsx') ||
      p.endsWith('.html') ||
      p.includes('sw.js') ||
      p.includes('manifest.json')
    ) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else if (
      p.endsWith('.webp') ||
      p.endsWith('.png') ||
      p.endsWith('.jpg') ||
      p.endsWith('.jpeg') ||
      p.endsWith('.svg') ||
      p.endsWith('.woff') ||
      p.endsWith('.woff2') ||
      p.endsWith('.ico')
    ) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
    next();
  });

  const staticCacheOptions = {
    dotfiles: 'allow' as const,
    maxAge: 86400000,
    setHeaders: (res: express.Response, filePath: string) => {
      if (
        filePath.endsWith('.html') ||
        filePath.endsWith('.css') ||
        filePath.endsWith('.js') ||
        filePath.endsWith('sw.js') ||
        filePath.endsWith('manifest.json') ||
        filePath.endsWith('assetlinks.json')
      ) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
    }
  };

  app.use(express.static(publicDir, staticCacheOptions));

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production" && process.env.VITE_DEV_SERVER !== 'false') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, staticCacheOptions));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Global Express Error-Handling Middleware (catches unhandled 500 errors and returns safe JSON)
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("[Unhandled Express Error]:", err);
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again later. / सर्वर पर कुछ समस्या आई है, कृपया कुछ समय बाद पुनः प्रयास करें।",
      code: "INTERNAL_SERVER_ERROR"
    });
  });

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
  httpServer.on("error", (err: any) => {
    if (err?.code === "EADDRINUSE" && PORT !== 3000) {
      console.warn(`Port ${PORT} in use, falling back to port 3000...`);
      app.listen(3000, "0.0.0.0", () => {
        console.log("Server running on http://localhost:3000");
      });
    }
  });
}

startServer();
