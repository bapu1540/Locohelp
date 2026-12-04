import { Intent, JobPortalItem } from './types';
import {
  sanitizePayload,
  sanitizeText,
  getPostCooldownRemainingSeconds,
  recordPostCreatedTimestamp,
  getOtpCooldownRemainingSeconds,
  recordOtpSentTimestamp
} from './lib/security';

export interface ChatMessage {
  id: string;
  authorId: string;
  sender_id?: string;
  senderId?: string;
  user_id?: string;
  authorName?: string;
  sender_name?: string;
  senderName?: string;
  sender_email?: string;
  senderEmail?: string;
  sender_avatar?: string;
  senderAvatar?: string;
  receiverId?: string;
  text: string;
  type?: 'text' | 'pin' | 'identity_request' | 'identity_shared' | 'phone_request' | 'phone_shared' | 'attachment' | 'task_completed';
  attachmentUrl?: string | null;
  attachmentType?: string | null;
  createdAt: string;
}

/**
 * Helper to retrieve session authentication headers (including Admin authorization when logged into Admin panel)
 */
export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  try {
    const token = localStorage.getItem('locohelp_token');
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      headers['x-auth-token'] = token;
    }

    const savedUserRaw = localStorage.getItem('locohelp_user');
    if (savedUserRaw) {
      try {
        const parsedUser = JSON.parse(savedUserRaw);
        if (parsedUser && parsedUser.uid && parsedUser.uid !== 'guest_user') {
          headers['x-user-id'] = String(parsedUser.uid);
        }
        if (parsedUser && parsedUser.email) {
          headers['x-user-email'] = String(parsedUser.email).toLowerCase();
        }
        if (parsedUser && parsedUser.phone) {
          headers['x-user-phone'] = String(parsedUser.phone).trim();
        }
      } catch {}
    }
    if (!headers['x-user-email']) {
      const lastEmail = localStorage.getItem('locohelp_last_logged_in_email');
      if (lastEmail) {
        headers['x-user-email'] = lastEmail.toLowerCase();
        if (!headers['x-user-id']) {
          headers['x-user-id'] = lastEmail.toLowerCase();
        }
      }
    }
    if (!headers['x-user-phone']) {
      const lastPhone =
        localStorage.getItem('locohelp_last_logged_in_phone') ||
        localStorage.getItem('locohelp_profile_phone');
      if (lastPhone) {
        headers['x-user-phone'] = String(lastPhone).trim();
      }
    }

    const adminToken = sessionStorage.getItem('locohelp_admin_token') || localStorage.getItem('locohelp_admin_token');
    if (adminToken) {
      headers['x-admin-token'] = adminToken;
      if (!headers['Authorization']) {
        headers['Authorization'] = `Bearer ${adminToken}`;
      }
    }
  } catch (e) {}
  return headers;
}

/**
 * Authenticates Admin with backend using Strict 2-Step Security (Step 1: Password -> Step 2: 6-Digit Email OTP sent to selected authorized admin email)
 */
export async function loginAdminOnServer(
  password: string,
  otpCode?: string,
  adminEmail = 'baalvarta@gmail.com'
): Promise<{
  success: boolean;
  token?: string;
  requiresOtp?: boolean;
  adminEmail?: string;
  devOtp?: string;
  message?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, otpCode, adminEmail })
    });
    const data = await res.json();
    if (res.ok && data.success && data.token) {
      try {
        sessionStorage.setItem('locohelp_admin_token', data.token);
        localStorage.setItem('locohelp_admin_token', data.token);
        sessionStorage.setItem('locohelp_admin_email', data.adminEmail || adminEmail);
        localStorage.setItem('locohelp_admin_email', data.adminEmail || adminEmail);
      } catch (e) {}
      return { success: true, token: data.token, adminEmail: data.adminEmail || adminEmail };
    }
    return {
      success: false,
      requiresOtp: Boolean(data.requiresOtp),
      adminEmail: data.adminEmail || adminEmail,
      devOtp: data.devOtp,
      message: data.message,
      error: data.error || 'Admin authentication failed'
    };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error during admin login' };
  }
}

export const authenticateAdminOnServer = loginAdminOnServer;

/**
 * Sends a 6-digit Forgot Admin Password OTP strictly to the selected authorized admin email
 */
export async function sendAdminForgotPasswordOtpOnServer(
  adminEmail = 'baalvarta@gmail.com'
): Promise<{
  success: boolean;
  adminEmail?: string;
  devOtp?: string;
  message?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/admin/forgot-password/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminEmail })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return {
        success: true,
        adminEmail: data.adminEmail || adminEmail,
        devOtp: data.devOtp,
        message: data.message
      };
    }
    return { success: false, error: data.error || 'Failed to send Admin reset OTP' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error sending Admin OTP' };
  }
}

/**
 * Verifies the 6-digit OTP sent to the selected authorized admin email and resets the Master Admin Password
 */
export async function resetAdminPasswordWithOtpOnServer(
  otpCode: string,
  newPassword: string,
  adminEmail = 'baalvarta@gmail.com'
): Promise<{
  success: boolean;
  token?: string;
  message?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/admin/forgot-password/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ otpCode, newPassword, adminEmail })
    });
    const data = await res.json();
    if (res.ok && data.success && data.token) {
      try {
        sessionStorage.setItem('locohelp_admin_token', data.token);
        localStorage.setItem('locohelp_admin_token', data.token);
        sessionStorage.setItem('locohelp_admin_email', data.adminEmail || adminEmail);
        localStorage.setItem('locohelp_admin_email', data.adminEmail || adminEmail);
      } catch (e) {}
      return { success: true, token: data.token, message: data.message };
    }
    return { success: false, error: data.error || 'Failed to reset Admin password' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error resetting Admin password' };
  }
}

/**
 * Updates Admin password from inside the authenticated Admin Dashboard
 */
export async function changeAdminPasswordOnServer(
  oldPassword: string,
  newPassword: string
): Promise<{ success: boolean; message?: string; error?: string }> {
  try {
    const res = await fetch('/api/admin/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ oldPassword, newPassword })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return { success: true, message: data.message };
    }
    return { success: false, error: data.error || 'Failed to change Admin password' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error changing Admin password' };
  }
}

const ONE_HOUR_POST_EXPIRY_MS = 60 * 60 * 1000;

export const isClientDummyOrExpiredPost = (item: any): boolean => {
  if (!item) return true;
  const idStr = String(item.id || '').trim().toLowerCase();
  if (
    !idStr ||
    idStr.startsWith('seed_') ||
    idStr.startsWith('sample_') ||
    idStr.startsWith('mock_') ||
    idStr.startsWith('dummy_') ||
    idStr.includes('m660z') ||
    idStr.includes('t9140') ||
    /^i\d+$/.test(idStr)
  ) {
    return true;
  }
  const descStr = String(item.description || '').trim();
  if (!descStr) return true;

  const nowMs = Date.now();
  const createdRaw = item.createdAt || item.created_at;
  if (!createdRaw) return true;
  const createdMs = new Date(createdRaw).getTime();
  if (!createdMs || isNaN(createdMs) || nowMs - createdMs >= ONE_HOUR_POST_EXPIRY_MS) {
    return true;
  }
  if (item.expiresAt) {
    const expMs = new Date(item.expiresAt).getTime();
    if (!isNaN(expMs) && expMs > 0 && nowMs >= expMs) {
      return true;
    }
  }
  return false;
};

/**
 * Fetches all active community broadcast intents from the server.
 * Merges with local storage to support instantaneous offline browsing.
 */
let inflightIntentsPromise: Promise<Intent[]> | null = null;

/**
 * Synchronously reads cached intents from localStorage for 0ms instant UI rendering.
 * Strictly filters out any dummy posts and any posts older than 1 hour.
 */
export function getCachedLiveIntents(): Intent[] {
  try {
    let deletedPostIds: string[] = [];
    try {
      const delRaw = localStorage.getItem('locohelp_deleted_posts');
      if (delRaw) deletedPostIds = JSON.parse(delRaw);
    } catch {}
    const cached = localStorage.getItem('locohelp_cached_intents') || localStorage.getItem('locohelp_custom_intents');
    if (cached) {
      const list: Intent[] = JSON.parse(cached);
      if (Array.isArray(list)) {
        return list.filter(i => i && i.id && !deletedPostIds.includes(i.id) && !isClientDummyOrExpiredPost(i));
      }
    }
  } catch {}
  return [];
}

export async function fetchLiveIntents(): Promise<Intent[]> {
  if (inflightIntentsPromise) {
    return inflightIntentsPromise;
  }

  inflightIntentsPromise = (async () => {
    let deletedPostIds: string[] = [];
    try {
      const delRaw = localStorage.getItem('locohelp_deleted_posts');
      if (delRaw) deletedPostIds = JSON.parse(delRaw);
    } catch {}

    try {
      // Also clean any cached dummy/deleted/expired (>1 hour) posts from localStorage immediately
      ['locohelp_cached_intents', 'locohelp_custom_intents'].forEach(key => {
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const cleaned = parsed.filter(i => i && i.id && !deletedPostIds.includes(i.id) && !isClientDummyOrExpiredPost(i));
            if (cleaned.length !== parsed.length) {
              localStorage.setItem(key, JSON.stringify(cleaned));
            }
          }
        }
      });
    } catch {}

    try {
      const res = await fetch(`/api/intents?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          ...getAuthHeaders()
        }
      });
      if (res.ok) {
        const serverIntents: Intent[] = await res.json();
        if (Array.isArray(serverIntents)) {
          const cleanList = serverIntents.filter(i => i && i.id && !deletedPostIds.includes(i.id) && !isClientDummyOrExpiredPost(i));
          try {
            localStorage.setItem('locohelp_cached_intents', JSON.stringify(cleanList));
          } catch (e) {}
          return cleanList;
        }
      }
    } catch (err) {
      console.warn("Server fetch intents fallback to local storage:", err);
    }

    return getCachedLiveIntents();
  })().finally(() => {
    inflightIntentsPromise = null;
  });

  return inflightIntentsPromise;
}

/**
 * Broadcasts a new intent to all phones via central server (with XSS sanitization & 30s anti-spam cooldown).
 */
export async function broadcastIntentToServer(intent: Intent): Promise<Intent> {
  const cleanIntent = sanitizePayload(intent);

  try {
    // Ensure any previous deleted-description entry with the same text does not hide this new post
    const descRaw = localStorage.getItem('locohelp_deleted_descs');
    if (descRaw && cleanIntent.description) {
      const delDescs: string[] = JSON.parse(descRaw);
      const filteredDescs = delDescs.filter(d => d !== cleanIntent.description.trim());
      localStorage.setItem('locohelp_deleted_descs', JSON.stringify(filteredDescs));
    }
  } catch (e) {}

  try {
    const res = await fetch(`/api/intents?_t=${Date.now()}`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      },
      body: JSON.stringify(cleanIntent)
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const fallbackMsg =
        res.status === 403
          ? 'તમારું એકાઉન્ટ હજી એડમિન અપ્રૂવલ માટે પેન્ડિંગ છે. અપ્રૂવલ પછી જ તમે પોસ્ટ કરી શકશો.'
          : res.status === 401
          ? 'પોસ્ટ કરવા માટે કૃપા કરીને પહેલા લોગિન કરો.'
          : res.status === 429
          ? 'Anti-Spam: કૃપા કરીને થોડી સેકન્ડ રાહ જોઈને ફરી પ્રયાસ કરો.'
          : `પોસ્ટ અપલોડ કરવામાં ભૂલ આવી (${res.status}). કૃપા કરીને ફરી પ્રયાસ કરો.`;
      throw new Error(errData.error || fallbackMsg);
    }

    recordPostCreatedTimestamp();
    const saved = await res.json();
    try {
      const stored = localStorage.getItem('locohelp_custom_intents');
      const existing: Intent[] = stored ? JSON.parse(stored) : [];
      localStorage.setItem(
        'locohelp_custom_intents',
        JSON.stringify([saved, ...existing.filter(i => i.id !== saved.id && i.id !== cleanIntent.id).slice(0, 50)])
      );

      const cachedRaw = localStorage.getItem('locohelp_cached_intents');
      const existingCached: Intent[] = cachedRaw ? JSON.parse(cachedRaw) : [];
      localStorage.setItem(
        'locohelp_cached_intents',
        JSON.stringify([saved, ...existingCached.filter(i => i.id !== saved.id && i.id !== cleanIntent.id).slice(0, 50)])
      );
      window.dispatchEvent(new CustomEvent('locohelp_intents_updated', { detail: saved }));
    } catch {}
    return saved;
  } catch (err: any) {
    if (err instanceof Error) {
      throw err;
    }
    throw new Error(err?.message || 'સર્વર સાથે કનેક્ટ કરવામાં સમસ્યા આવી. કૃપા કરીને ફરી પ્રયાસ કરો.');
  }
}

/**
 * Deletes or completes an intent on server permanently (Protected: Owner or Admin only)
 */
export async function deleteIntentOnServer(id: string, description?: string): Promise<boolean> {
  try {
    const cleanDesc = description ? sanitizeText(description) : undefined;
    const url = `/api/intents/${encodeURIComponent(id)}?_t=${Date.now()}${cleanDesc ? `&desc=${encodeURIComponent(cleanDesc)}` : ''}`;
    const res = await fetch(url, { 
      method: 'DELETE',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ description: cleanDesc })
    });

    if (res.ok) {
      try {
        const delRaw = localStorage.getItem('locohelp_deleted_posts');
        const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
        if (!deletedIds.includes(id)) {
          deletedIds.push(id);
          localStorage.setItem('locohelp_deleted_posts', JSON.stringify(deletedIds));
        }
        ['locohelp_cached_intents', 'locohelp_custom_intents'].forEach(key => {
          const raw = localStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              localStorage.setItem(key, JSON.stringify(parsed.filter((i: any) => i && i.id !== id)));
            }
          }
        });
        window.dispatchEvent(new CustomEvent('locohelp_intents_updated', { detail: { deletedId: id } }));
      } catch {}
      return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

const inflightConversationsMap = new Map<string, Promise<any[]>>();

export function getCurrentUserStorageKey(): string {
  try {
    const savedRaw = localStorage.getItem('locohelp_user');
    const u = savedRaw ? JSON.parse(savedRaw) : null;
    const raw =
      (u?.uid && u.uid !== 'guest_user' ? u.uid : '') ||
      u?.email ||
      u?.phone ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      localStorage.getItem('locohelp_last_logged_in_email') ||
      'default';
    return String(raw).trim().toLowerCase() || 'default';
  } catch {
    return 'default';
  }
}

export function getLocalChatReadTimestamps(): Record<string, number> {
  try {
    const key = `locohelp_chat_read_timestamps_${getCurrentUserStorageKey()}`;
    const raw = localStorage.getItem(key) || localStorage.getItem('locohelp_chat_read_timestamps') || '{}';
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveLocalChatReadTimestamp(keys: Array<string | undefined | null>, timestampMs = Date.now()): void {
  try {
    const key = `locohelp_chat_read_timestamps_${getCurrentUserStorageKey()}`;
    const current = getLocalChatReadTimestamps();
    keys.forEach((k) => {
      const clean = String(k || '').trim().toLowerCase();
      if (clean && clean !== 'all' && clean !== 'general') {
        current[clean] = Math.max(current[clean] || 0, timestampMs);
      }
    });
    localStorage.setItem(key, JSON.stringify(current));
  } catch {}
}

export function getLocalUserDeletedChatsMap(): Record<string, number> {
  try {
    const key = `locohelp_deleted_chats_map_${getCurrentUserStorageKey()}`;
    const raw = localStorage.getItem(key) || '{}';
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveLocalUserDeletedChat(keys: Array<string | undefined | null>, deletedAtMs = Date.now()): void {
  try {
    const key = `locohelp_deleted_chats_map_${getCurrentUserStorageKey()}`;
    const current = getLocalUserDeletedChatsMap();
    keys.forEach((k) => {
      const clean = String(k || '').trim().toLowerCase();
      if (clean && clean !== 'all' && clean !== 'general') {
        current[clean] = Math.max(current[clean] || 0, deletedAtMs);
      }
    });
    localStorage.setItem(key, JSON.stringify(current));
  } catch {}
}

const isRealChatAvatarUrl = (url?: string): boolean => {
  const s = String(url || '').trim();
  return Boolean(
    s &&
    s !== '__deleted__' &&
    s !== 'https://lh3.googleusercontent.com/a/default-user' &&
    !s.includes('api.dicebear.com')
  );
};

export function normalizeAndDedupeConversations(
  list: any[],
  options?: { groupByPerson?: boolean }
): any[] {
  const dedupedMap = new Map<string, any>();
  const readTimestamps = getLocalChatReadTimestamps();
  const deletedTimestamps = getLocalUserDeletedChatsMap();

  (Array.isArray(list) ? list : []).forEach((c: any) => {
    if (!c) return;
    const msgText = String(c.lastMessage || c.last_message || '').trim() || 'Sent a message';
    const cId = String(c.id || c.conversationId || '').trim().toLowerCase();
    const pId = String(c.postId || c.post_id || 'general').trim().toLowerCase();
    const hId = String(c.helperId || c.helper_id || c.senderId || '').trim().toLowerCase();
    const key = hId ? `${pId}__${hId}` : cId || String(Math.random());
    const convKey = pId && hId ? `conv_${pId}__${hId}` : cId;
    const mergedIdsLower: string[] = Array.isArray(c.mergedConversationIds)
      ? c.mergedConversationIds.map((x: any) => String(x || '').trim().toLowerCase()).filter(Boolean)
      : [];

    const lastMsgTime = new Date(c.lastMessageAt || c.last_message_at || c.updatedAt || 0).getTime();

    // Per-user "Delete for Me": hide conversation if deleted by this user and no newer message has arrived since deletion
    const maxDeletedAt = Math.max(
      deletedTimestamps[cId] || 0,
      deletedTimestamps[key] || 0,
      deletedTimestamps[convKey] || 0,
      deletedTimestamps[pId] || 0,
      ...mergedIdsLower.map((id) => deletedTimestamps[id] || 0)
    );
    if (maxDeletedAt > 0 && (Number.isNaN(lastMsgTime) || lastMsgTime <= maxDeletedAt + 1500)) {
      return;
    }

    // Per-user "Read" check: if this conversation was already opened/read at or after lastMsgTime, unreadCount MUST be 0 (no green dot on old messages!)
    const maxReadAt = Math.max(
      readTimestamps[cId] || 0,
      readTimestamps[key] || 0,
      readTimestamps[convKey] || 0,
      readTimestamps[pId] || 0,
      ...mergedIdsLower.map((id) => readTimestamps[id] || 0)
    );
    const isAlreadyReadLocally = maxReadAt > 0 && !Number.isNaN(lastMsgTime) && lastMsgTime <= maxReadAt + 1500;
    const effectiveUnread = isAlreadyReadLocally ? 0 : Number(c.unreadCount || 0);

    const normalizedConv = {
      ...c,
      partnerAvatar: isRealChatAvatarUrl(c.partnerAvatar) ? c.partnerAvatar : '',
      helperAvatar: isRealChatAvatarUrl(c.helperAvatar) ? c.helperAvatar : '',
      senderAvatar: isRealChatAvatarUrl(c.senderAvatar) ? c.senderAvatar : '',
      posterAvatar: isRealChatAvatarUrl(c.posterAvatar) ? c.posterAvatar : '',
      lastMessage: msgText,
      last_message: msgText,
      unreadCount: effectiveUnread,
      ...(isAlreadyReadLocally ? { unreadPosterCount: 0, unreadHelperCount: 0 } : {})
    };
    const existing = dedupedMap.get(key);
    if (!existing) {
      dedupedMap.set(key, normalizedConv);
    } else {
      const existingTime = new Date(existing.lastMessageAt || existing.updatedAt || 0).getTime();
      const newTime = new Date(normalizedConv.lastMessageAt || normalizedConv.updatedAt || 0).getTime();
      if (newTime >= existingTime) {
        dedupedMap.set(key, {
          ...existing,
          ...normalizedConv,
          unreadCount: isAlreadyReadLocally
            ? 0
            : Math.max(Number(existing.unreadCount || 0), Number(normalizedConv.unreadCount || 0))
        });
      }
    }
  });

  const sortedThreads = Array.from(dedupedMap.values()).sort(
    (a, b) => new Date(b.lastMessageAt || b.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
  );

  if (!options?.groupByPerson || sortedThreads.length <= 1) {
    return sortedThreads;
  }

  // Client-side WhatsApp-style person grouping (also handles pre-existing cached localStorage lists smoothly)
  const isGenericName = (n?: string) => {
    const low = String(n || '').trim().toLowerCase();
    return !low || low === 'post owner' || low === 'community helper' || low === 'community peer' || low === 'community member' || low === 'user';
  };
  const isPostLikeId = (id?: string) => {
    const low = String(id || '').trim().toLowerCase();
    return !low || low === 'general' || low.startsWith('intent_') || low.startsWith('post_') || low.startsWith('used_item_chat_') || low.startsWith('conv_');
  };

  const buckets: Array<{ key: string; items: any[]; realEmails: Set<string>; normName: string }> = [];
  const bucketIndexByKey = new Map<string, number>();

  for (const c of sortedThreads) {
    const pEmail = String(c.canonicalPeerEmail || c.partnerEmail || (c.isViewerHelper ? c.posterEmail : c.helperEmail) || '')
      .trim()
      .toLowerCase();
    const pId = String(c.canonicalPeerId || c.partnerId || (c.isViewerHelper ? c.posterId : c.helperId) || '')
      .trim()
      .toLowerCase();
    const rawName = String(c.partnerName || (c.isViewerHelper ? c.posterName : c.helperName) || '').trim();
    const pName = !isGenericName(rawName) ? rawName.toLowerCase() : '';
    const strongKey =
      c.canonicalPeerKey ||
      (pEmail ? `email:${pEmail}` : pId && !isPostLikeId(pId) ? `uid:${pId.replace(/^provider_chat_/i, '')}` : pName ? `name:${pName}` : `thread:${c.id || c.conversationId}`);

    let targetBucketIdx = bucketIndexByKey.get(strongKey);
    if (targetBucketIdx === undefined && pName && pName.length >= 3) {
      const matchedIdx = buckets.findIndex((b) => {
        if (!b.normName || b.normName !== pName) return false;
        const conflicting = pEmail && b.realEmails.size > 0 && !b.realEmails.has(pEmail);
        return !conflicting;
      });
      if (matchedIdx >= 0) targetBucketIdx = matchedIdx;
    }

    if (targetBucketIdx !== undefined) {
      const b = buckets[targetBucketIdx];
      b.items.push(c);
      if (pEmail) b.realEmails.add(pEmail);
      if (!b.normName && pName) b.normName = pName;
      bucketIndexByKey.set(strongKey, targetBucketIdx);
    } else {
      const idx = buckets.length;
      const emails = new Set<string>();
      if (pEmail) emails.add(pEmail);
      buckets.push({ key: strongKey, items: [c], realEmails: emails, normName: pName });
      bucketIndexByKey.set(strongKey, idx);
    }
  }

  return buckets
    .map((b) => {
      b.items.sort(
        (a, b2) => new Date(b2.lastMessageAt || b2.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
      );
      if (b.items.length === 1 && b.items[0].isMergedPersonChat) {
        return b.items[0];
      }
      const primary = { ...b.items[0] };
      const bestAvatar =
        b.items.map((x) => x.partnerAvatar).find((av) => isRealChatAvatarUrl(av)) ||
        b.items.map((x) => (x.isViewerHelper ? x.posterAvatar : x.helperAvatar)).find((av) => isRealChatAvatarUrl(av)) ||
        '';
      const bestName =
        b.items.map((x) => String(x.partnerName || '').trim()).find((n) => !isGenericName(n)) ||
        primary.partnerName ||
        'Community Peer';
      const bestEmail =
        b.items.map((x) => String(x.canonicalPeerEmail || x.partnerEmail || '').trim().toLowerCase()).find(Boolean) || '';
      const bestPeerId =
        b.items.map((x) => String(x.canonicalPeerId || x.partnerId || '').trim()).find((id) => id && !isPostLikeId(id)) ||
        primary.partnerId ||
        '';

      const mergedConversationIds = Array.from(
        new Set(
          b.items.flatMap((x) => [
            ...(Array.isArray(x.mergedConversationIds) ? x.mergedConversationIds : []),
            String(x.id || x.conversationId || '').trim()
          ]).filter(Boolean)
        )
      );
      const mergedPostIds = Array.from(
        new Set(
          b.items.flatMap((x) => [
            ...(Array.isArray(x.mergedPostIds) ? x.mergedPostIds : []),
            String(x.postId || x.post_id || '').trim()
          ]).filter(Boolean)
        )
      );
      const mergedHelperIds = Array.from(
        new Set(
          b.items.flatMap((x) => [
            ...(Array.isArray(x.mergedHelperIds) ? x.mergedHelperIds : []),
            String(x.helperId || x.helper_id || x.senderId || '').trim()
          ]).filter(Boolean)
        )
      );

      const mergedThreadsMap = new Map<string, any>();
      b.items.forEach((x) => {
        const subList = Array.isArray(x.mergedThreads) && x.mergedThreads.length > 0
          ? x.mergedThreads
          : [{
              conversationId: String(x.id || x.conversationId || ''),
              postId: String(x.postId || x.post_id || ''),
              helperId: String(x.helperId || x.helper_id || x.senderId || ''),
              posterId: String(x.posterId || x.poster_id || ''),
              posterEmail: String(x.posterEmail || x.poster_email || ''),
              posterName: String(x.posterName || ''),
              isViewerPoster: Boolean(x.isViewerPoster),
              isViewerHelper: Boolean(x.isViewerHelper),
              category: String(x.category || ''),
              location: String(x.location || ''),
              postTitle: String(x.postTitle || x.postDescription || ''),
              lastMessage: String(x.lastMessage || x.last_message || ''),
              lastMessageAt: x.lastMessageAt || x.updatedAt || ''
            }];
        subList.forEach((th: any) => {
          const tPostId = String(th?.postId || '').trim();
          const tConvId = String(th?.conversationId || '').trim();
          const tKey = tConvId || tPostId;
          if (!tKey) return;
          const existing = mergedThreadsMap.get(tKey);
          const tTime = new Date(th?.lastMessageAt || 0).getTime() || 0;
          const eTime = existing ? new Date(existing?.lastMessageAt || 0).getTime() || 0 : -1;
          if (!existing || tTime >= eTime) {
            mergedThreadsMap.set(tKey, th);
          }
        });
      });

      primary.partnerName = bestName;
      primary.partnerAvatar = bestAvatar;
      primary.partnerEmail = bestEmail;
      primary.partnerId = bestPeerId;
      primary.canonicalPeerKey = b.key;
      primary.canonicalPeerId = bestPeerId;
      primary.canonicalPeerEmail = bestEmail;
      primary.unreadCount = b.items.reduce((sum, x) => sum + (Number(x.unreadCount) || 0), 0);
      primary.isMergedPersonChat = true;
      primary.mergedThreadCount = Math.max(mergedConversationIds.length, b.items.length);
      primary.mergedConversationIds = mergedConversationIds;
      primary.mergedPostIds = mergedPostIds;
      primary.mergedHelperIds = mergedHelperIds;
      primary.mergedThreads = Array.from(mergedThreadsMap.values()).sort(
        (a, b2) => new Date(b2.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime()
      );
      return primary;
    })
    .sort(
      (a, b) => new Date(b.lastMessageAt || b.updatedAt || 0).getTime() - new Date(a.lastMessageAt || a.updatedAt || 0).getTime()
    );
}

function getConversationCacheKey(params: {
  postId?: string;
  userId?: string;
  userEmail?: string;
  userPhone?: string;
}): string | null {
  const p = String(params.postId || 'all').trim().toLowerCase();
  const resolvedUser = String(
    params.userEmail || params.userId || params.userPhone || getCurrentUserStorageKey() || ''
  )
    .trim()
    .toLowerCase();
  if (!resolvedUser || resolvedUser === 'default' || resolvedUser === 'guest_user' || resolvedUser === 'user') {
    return null;
  }
  return `locohelp_cached_convs_${p}_${resolvedUser}`;
}

/**
 * Synchronously returns cached conversations from localStorage for 0ms instant UI rendering (strictly user-scoped).
 */
export function getCachedPostConversations(params: {
  postId?: string;
  userId?: string;
  userEmail?: string;
  userPhone?: string;
}): any[] {
  try {
    const key = getConversationCacheKey(params);
    if (!key) return [];
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

/**
 * Fetches active 1-on-1 conversations for a post or user (`GET /api/chat/conversations`).
 */
export async function fetchPostConversations(params: {
  postId?: string;
  userId?: string;
  userEmail?: string;
  userPhone?: string;
}): Promise<any[]> {
  const cacheKey = getConversationCacheKey(params);
  const inflightKey = cacheKey || `inflight_${params.postId || 'all'}_${params.userId || params.userEmail || params.userPhone || 'anon'}`;
  const existingInflight = inflightConversationsMap.get(inflightKey);
  if (existingInflight) {
    return existingInflight;
  }

  const promise = (async () => {
    try {
      const qs = new URLSearchParams();
      if (params.postId) qs.set('postId', params.postId);
      if (params.userId) qs.set('userId', params.userId);
      if (params.userEmail) qs.set('userEmail', params.userEmail);
      if (params.userPhone) qs.set('userPhone', params.userPhone);
      qs.set('_t', String(Date.now()));
      const res = await fetch(`/api/chat/conversations?${qs.toString()}`, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          ...getAuthHeaders()
        }
      });
      if (res.ok) {
        const list = await res.json();
        const arr = Array.isArray(list) ? list : [];
        try {
          if (cacheKey) {
            localStorage.setItem(cacheKey, JSON.stringify(arr));
          }
          localStorage.removeItem('locohelp_cached_convs_latest');
        } catch {}
        return arr;
      }
    } catch (err) {
      console.warn("Failed to fetch post conversations:", err);
    }
    return getCachedPostConversations(params);
  })().finally(() => {
    inflightConversationsMap.delete(inflightKey);
  });

  inflightConversationsMap.set(inflightKey, promise);
  return promise;
}

/**
 * Per-user "Delete for Me" on server (hides chat for requesting user only, retains server copy)
 */
export async function deleteConversationOnServer(
  conversationId: string,
  options?: {
    userId?: string;
    userEmail?: string;
    userPhone?: string;
    postId?: string;
    helperId?: string;
    mergedConvIds?: string[];
  }
): Promise<boolean> {
  try {
    let savedUser: any = null;
    try {
      const raw = localStorage.getItem('locohelp_user');
      if (raw) savedUser = JSON.parse(raw);
    } catch {}

    const myUid = String(options?.userId || (savedUser?.uid && savedUser.uid !== 'guest_user' ? savedUser.uid : '') || '').trim();
    const myEmail = String(
      options?.userEmail || savedUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || ''
    ).trim().toLowerCase();
    const myPhone = String(
      options?.userPhone ||
      savedUser?.phone ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      localStorage.getItem('locohelp_profile_phone') ||
      ''
    ).trim();

    const pId = String(options?.postId || '').trim();
    const hId = String(options?.helperId || '').trim();
    const mergedList = Array.from(
      new Set(
        (Array.isArray(options?.mergedConvIds) ? options.mergedConvIds : [])
          .map((x) => String(x || '').trim())
          .filter(Boolean)
      )
    );

    saveLocalUserDeletedChat(
      [
        conversationId,
        pId,
        pId && hId ? `${pId}__${hId}` : '',
        pId && hId ? `conv_${pId}__${hId}` : '',
        ...mergedList
      ],
      Date.now()
    );

    try {
      window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated'));
    } catch {}

    const qs = new URLSearchParams();
    if (myUid) qs.set('userId', myUid);
    if (myEmail) qs.set('userEmail', myEmail);
    if (myPhone) qs.set('userPhone', myPhone);
    if (pId) qs.set('postId', pId);
    if (hId) qs.set('helperId', hId);
    if (mergedList.length > 0) qs.set('mergedConvIds', mergedList.join(','));
    qs.set('_t', String(Date.now()));

    const res = await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}?${qs.toString()}`, {
      method: 'DELETE',
      headers: {
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

/**
 * Fetches messages for a strict 1-on-1 chat conversation from the central server (`GET /api/chat/messages`).
 */
export async function fetchChatMessages(
  conversationId: string,
  options?: {
    postId?: string;
    helperId?: string;
    userId?: string;
    userEmail?: string;
    mode?: 'person';
    peerId?: string;
    peerEmail?: string;
    mergedConvIds?: string[];
    mergedPostIds?: string[];
  }
): Promise<ChatMessage[]> {
  try {
    const qs = new URLSearchParams();
    qs.set('conversationId', conversationId);
    if (options?.postId) qs.set('postId', options.postId);
    if (options?.helperId) qs.set('helperId', options.helperId);
    if (options?.userId) qs.set('userId', options.userId);
    if (options?.userEmail) qs.set('userEmail', options.userEmail);
    if (options?.mode === 'person') qs.set('mode', 'person');
    if (options?.peerId) qs.set('peerId', options.peerId);
    if (options?.peerEmail) qs.set('peerEmail', options.peerEmail);
    if (Array.isArray(options?.mergedConvIds) && options.mergedConvIds.length > 0) {
      qs.set('mergedConvIds', options.mergedConvIds.join(','));
    }
    if (Array.isArray(options?.mergedPostIds) && options.mergedPostIds.length > 0) {
      qs.set('mergedPostIds', options.mergedPostIds.join(','));
    }
    qs.set('_t', String(Date.now()));

    const res = await fetch(`/api/chat/messages?${qs.toString()}`, {
      cache: 'no-store',
      headers: { 
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        ...getAuthHeaders()
      }
    });
    if (res.ok) {
      const msgs = await res.json();
      return Array.isArray(msgs) ? msgs : [];
    }
  } catch (err) {
    console.warn("Failed to fetch messages from server:", err);
  }
  return [];
}

/**
 * Sends a 1-on-1 message / response on a post conversation (`POST /api/chat/send`).
 */
export async function sendChatMessage(
  postIdOrConvId: string,
  msg: Partial<ChatMessage> & {
    conversationId?: string;
    postId?: string;
    helperId?: string;
    helperName?: string;
    helperEmail?: string;
    helperAvatar?: string;
    receiverId?: string;
    postOwnerId?: string;
    authorName?: string;
    senderEmail?: string;
    authorAvatar?: string;
  }
): Promise<ChatMessage & { responseCount?: number; response_count?: number; responses?: any[]; repliers?: any[] }> {
  const postIdVal = sanitizeText((msg as any).postId || (msg as any).post_id || (msg as any).intentId || postIdOrConvId);
  const senderIdVal = sanitizeText(msg.authorId || (msg as any).senderId || (msg as any).sender_id || 'guest');
  const senderNameVal = sanitizeText((msg as any).authorName || (msg as any).senderName || '');
  const senderEmailVal = sanitizeText((msg as any).senderEmail || (msg as any).authorEmail || (msg as any).sender_email || '');
  const senderAvatarVal = (msg as any).authorAvatar || (msg as any).senderAvatar || '';
  const postOwnerIdVal = sanitizeText((msg as any).postOwnerId || (msg as any).post_owner_id || '');
  const helperIdVal = sanitizeText((msg as any).helperId || (msg as any).helper_id || '');
  const receiverIdVal = sanitizeText((msg as any).receiverId || (msg as any).receiver_id || postOwnerIdVal || postIdVal);
  const convIdVal = sanitizeText(
    (msg as any).conversationId ||
      (msg as any).conversation_id ||
      (postIdVal && helperIdVal ? `conv_${postIdVal}__${helperIdVal.toLowerCase()}` : postIdOrConvId)
  );

  const payload = {
    id: msg.id || 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    conversationId: convIdVal,
    conversation_id: convIdVal,
    postId: postIdVal,
    post_id: postIdVal,
    intentId: postIdVal,
    intent_id: postIdVal,
    postOwnerId: postOwnerIdVal,
    post_owner_id: postOwnerIdVal,
    postOwnerEmail: sanitizeText((msg as any).postOwnerEmail || (msg as any).post_owner_email || ''),
    post_owner_email: sanitizeText((msg as any).postOwnerEmail || (msg as any).post_owner_email || ''),
    postOwnerName: sanitizeText((msg as any).postOwnerName || (msg as any).posterName || ''),
    helperId: helperIdVal,
    helper_id: helperIdVal,
    helperName: sanitizeText((msg as any).helperName || ''),
    helperEmail: sanitizeText((msg as any).helperEmail || ''),
    helperAvatar: (msg as any).helperAvatar || '',
    authorId: senderIdVal,
    senderId: senderIdVal,
    sender_id: senderIdVal,
    user_id: senderIdVal,
    authorName: senderNameVal,
    senderName: senderNameVal,
    sender_name: senderNameVal,
    senderEmail: senderEmailVal,
    authorEmail: senderEmailVal,
    sender_email: senderEmailVal,
    senderAvatar: senderAvatarVal,
    authorAvatar: senderAvatarVal,
    receiverId: receiverIdVal,
    receiver_id: receiverIdVal,
    text: sanitizeText(msg.text || ''),
    content: sanitizeText(msg.text || ''),
    message: sanitizeText(msg.text || ''),
    type: msg.type || 'text',
    attachmentUrl: msg.attachmentUrl || null,
    attachmentType: msg.attachmentType || null,
    createdAt: msg.createdAt || new Date().toISOString()
  };

  try {
    const res = await fetch(`/api/chat/send?_t=${Date.now()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      const saved = await res.json();
      try {
        window.dispatchEvent(
          new CustomEvent('locohelp_realtime_new_response', {
            detail: {
              postId: postIdVal,
              conversationId: saved?.conversationId || convIdVal,
              response: saved?.response || saved,
              responseCount: saved?.responseCount ?? saved?.response_count,
              repliers: saved?.repliers
            }
          })
        );
      } catch {}
      return { ...saved, serverConfirmed: true };
    } else {
      const errJson = await res.json().catch(() => ({}));
      return {
        ...payload,
        error: errJson?.error || 'Failed to send message',
        code: errJson?.code || (res.status === 403 ? 'ACCOUNT_PENDING_APPROVAL' : res.status === 401 ? 'LOGIN_REQUIRED' : 'SEND_FAILED'),
        httpStatus: res.status,
        sendFailed: true
      } as any;
    }
  } catch (err: any) {
    console.warn("Failed to send 1-on-1 chat message to server:", err);
    return {
      ...payload,
      error: err?.message || 'Network error while sending message',
      code: 'NETWORK_ERROR',
      httpStatus: 0,
      sendFailed: true
    } as any;
  }
}

export const respondToPostOnServer = sendChatMessage;

/**
 * Posts safety & legal audit logs to the backend
 */
export async function logAuditRecord(auditPayload: any): Promise<void> {
  try {
    await fetch('/api/audit-logs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify(sanitizePayload(auditPayload))
    });
  } catch (e) {
    console.warn("Audit log save note:", e);
  }
}

/**
 * Fetches all active ad banners from server with offline cache fallback (merges safely so added ads are never wiped)
 */
export async function fetchLiveAds(): Promise<any[]> {
  let deletedIds: string[] = [];
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_ads');
    if (delRaw) deletedIds = JSON.parse(delRaw);
  } catch (e) {}

  let localAds: any[] = [];
  try {
    const stored = localStorage.getItem('locohelp_ad_banners');
    if (stored) {
      localAds = JSON.parse(stored).filter(
        (a: any) =>
          a &&
          a.id &&
          !deletedIds.includes(a.id) &&
          !a.id.startsWith('ad_elec_') &&
          !a.id.startsWith('ad_grocery_') &&
          !a.id.startsWith('ad_auto_')
      );
    }
  } catch (e) {}

  try {
    const res = await fetch(`/api/ads?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        ...getAuthHeaders()
      }
    });
    if (res.ok) {
      const serverAds = await res.json();
      if (Array.isArray(serverAds)) {
        const cleanServerAds = serverAds.filter(
          (a: any) =>
            a &&
            a.id &&
            !deletedIds.includes(a.id) &&
            !String(a.id).startsWith('ad_elec_') &&
            !String(a.id).startsWith('ad_grocery_') &&
            !String(a.id).startsWith('ad_auto_')
        );
        try {
          localStorage.setItem('locohelp_ad_banners', JSON.stringify(cleanServerAds));
        } catch (e) {}
        return cleanServerAds;
      }
    }
  } catch (err) {
    console.warn("Server fetch ads fallback to local storage:", err);
  }

  return localAds;
}

/**
 * Creates or updates an ad banner on server
 */
export async function createAdOnServer(ad: any): Promise<any> {
  const cleanAd = sanitizePayload(ad);

  const res = await fetch(`/api/ads?_t=${Date.now()}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      ...getAuthHeaders()
    },
    body: JSON.stringify(cleanAd)
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(
      errData?.error ||
        `જાહેરાત સબમિટ કરવામાં ભૂલ આવી (${res.status}). કૃપા કરીને ફરી પ્રયાસ કરો.`
    );
  }

  const saved = await res.json();
  try {
    if (saved && (saved.isActive === true || saved.status === 'active' || saved.status === 'approved')) {
      const stored = localStorage.getItem('locohelp_ad_banners');
      const existing = stored ? JSON.parse(stored) : [];
      const updated = [saved, ...existing.filter((a: any) => a && a.id !== saved.id)];
      localStorage.setItem('locohelp_ad_banners', JSON.stringify(updated));
      window.dispatchEvent(new Event('storage'));
    }
    window.dispatchEvent(new Event('locohelp_ads_updated'));
  } catch (e) {}

  return saved;
}

/**
 * Deletes an ad banner from server (Admin Protected)
 */
export async function deleteAdOnServer(id: string): Promise<boolean> {
  // Never allow deleting the permanent LocoHelp official promo banner
  if (id === 'locohelp_official_promo_banner') return false;

  try {
    const delRaw = localStorage.getItem('locohelp_deleted_ads');
    const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!deletedIds.includes(id)) {
      deletedIds.push(id);
      localStorage.setItem('locohelp_deleted_ads', JSON.stringify(deletedIds));
    }

    const stored = localStorage.getItem('locohelp_ad_banners');
    if (stored) {
      const existing = JSON.parse(stored);
      const filtered = existing.filter((a: any) => a.id !== id);
      localStorage.setItem('locohelp_ad_banners', JSON.stringify(filtered));
      window.dispatchEvent(new Event('storage'));
      window.dispatchEvent(new Event('locohelp_ads_updated'));
    }
  } catch (e) {}

  try {
    const res = await fetch(`/api/ads/${encodeURIComponent(id)}?_t=${Date.now()}`, {
      method: 'DELETE',
      headers: {
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

/**
 * Sends OTP to Mobile or Email (with 60s resend cooldown)
 */
export async function sendAuthOtp(identifier: string, type: 'mobile' | 'email'): Promise<{ 
  success: boolean; 
  message?: string; 
  whatsappUrl?: string; 
  devCode?: string;
  emailSent?: boolean;
  cooldownRemaining?: number;
  error?: string; 
}> {
  const cleanId = sanitizeText(identifier).toLowerCase();
  const rem = getOtpCooldownRemainingSeconds(cleanId);
  if (rem > 0) {
    return {
      success: false,
      cooldownRemaining: rem,
      error: `Please wait ${rem} seconds before resending OTP (60s anti-spam cooldown).`
    };
  }

  try {
    const res = await fetch('/api/auth/send-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: cleanId, type })
    });
    const data = await res.json();
    if (!res.ok) {
      return {
        success: false,
        cooldownRemaining: data.cooldownRemaining,
        error: data.error || 'Failed to send OTP'
      };
    }
    recordOtpSentTimestamp(cleanId);
    return data;
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error while sending OTP' };
  }
}

/**
 * Verifies OTP on Server
 */
export async function verifyAuthOtp(identifier: string, code: string, type: 'mobile' | 'email'): Promise<{
  success: boolean;
  user?: any;
  error?: string;
}> {
  try {
    const res = await fetch('/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: sanitizeText(identifier).toLowerCase(),
        code: sanitizeText(code),
        type
      })
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Invalid OTP' };
    }
    return data;
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error while verifying OTP' };
  }
}

// ==========================================
// JOB PORTAL (SEEKER & EMPLOYER) CLIENT API
// ==========================================

export async function fetchJobPortalItems(params?: {
  status?: 'approved' | 'pending' | 'rejected' | 'all';
  type?: 'job_seeker' | 'employer_vacancy' | 'all';
  search?: string;
}): Promise<JobPortalItem[]> {
  let deletedIds: string[] = [];
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_jobs');
    if (delRaw) deletedIds = JSON.parse(delRaw);
  } catch {}

  let cachedItems: JobPortalItem[] = [];
  try {
    const cached = localStorage.getItem('locohelp_live_jobs_cache');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        cachedItems = parsed.filter(i => i && i.id && !deletedIds.includes(String(i.id)));
      }
    }
  } catch {}

  try {
    const query = new URLSearchParams();
    query.set('_t', Date.now().toString());
    if (params?.status) query.set('status', params.status);
    if (params?.type && params.type !== 'all') query.set('type', params.type);
    if (params?.search) query.set('search', sanitizeText(params.search));

    const res = await fetch(`/api/job-portal?${query.toString()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        ...getAuthHeaders()
      }
    });

    if (res.ok) {
      const items: JobPortalItem[] = await res.json();
      if (Array.isArray(items)) {
        const cleanServerItems = items.filter(
          item => item && item.id && !deletedIds.includes(String(item.id))
        );

        if ((!params?.type || params.type === 'all') && (!params?.status || params.status === 'all' || params.status === 'approved')) {
          try {
            localStorage.setItem('locohelp_live_jobs_cache', JSON.stringify(cleanServerItems));
          } catch (e) {}
        }

        let filtered = cleanServerItems;
        if (params?.status && params.status !== 'all') {
          filtered = filtered.filter(i => (i.status || 'approved') === params.status);
        } else if (!params?.status) {
          filtered = filtered.filter(i => !i.status || i.status === 'approved');
        }
        if (params?.type && params.type !== 'all') {
          filtered = filtered.filter(i => i.type === params.type);
        }
        return filtered;
      }
    }
  } catch (err) {
    console.warn("Job portal fetch notice (falling back to cache):", err);
  }

  let filtered = cachedItems;
  if (params?.status && params.status !== 'all') {
    filtered = filtered.filter(i => (i.status || 'approved') === params.status);
  } else if (!params?.status) {
    filtered = filtered.filter(i => !i.status || i.status === 'approved');
  }
  if (params?.type && params.type !== 'all') {
    filtered = filtered.filter(i => i.type === params.type);
  }
  return filtered;
}

/**
 * Submits a new Job Seeker profile or Employer job vacancy (XSS sanitized).
 * Always saves with status: "pending" on the server.
 */
export async function submitJobPortalItem(item: Partial<JobPortalItem>): Promise<{
  success: boolean;
  item?: JobPortalItem;
  message?: string;
  error?: string;
}> {
  try {
    const cleanItem = sanitizePayload(item);
    const res = await fetch(`/api/job-portal?_t=${Date.now()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      },
      body: JSON.stringify(cleanItem)
    });

    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Submission failed' };
    }

    return {
      success: true,
      item: data.item,
      message: data.message || "Your submission has been received and is pending admin approval. It will appear live once verified."
    };
  } catch (err: any) {
    console.error("Job portal submit error:", err);
    return {
      success: false,
      error: err.message || 'Network error while submitting to job portal'
    };
  }
}

/**
 * Updates status of a Job Portal entry (Approve or Reject in Admin Panel - Admin Protected).
 */
export async function updateJobPortalStatus(
  id: string,
  status: 'approved' | 'rejected' | 'pending',
  adminNotes?: string
): Promise<{ success: boolean; item?: JobPortalItem; error?: string }> {
  try {
    const res = await fetch(`/api/job-portal/${encodeURIComponent(id)}/status?_t=${Date.now()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ status, adminNotes: adminNotes ? sanitizeText(adminNotes) : undefined })
    });

    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to update status' };
    }

    return { success: true, item: data.item };
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error while updating status' };
  }
}

/**
 * Deletes a Job Portal entry permanently (Admin Protected).
 */
export async function deleteJobPortalItem(id: string): Promise<boolean> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_jobs');
    const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!deletedIds.includes(id)) {
      deletedIds.push(id);
      localStorage.setItem('locohelp_deleted_jobs', JSON.stringify(deletedIds));
    }
    const cached = localStorage.getItem('locohelp_live_jobs_cache');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        localStorage.setItem('locohelp_live_jobs_cache', JSON.stringify(parsed.filter((i: any) => i.id !== id)));
      }
    }
  } catch {}

  try {
    const res = await fetch(`/api/job-portal/${encodeURIComponent(id)}?_t=${Date.now()}`, {
      method: 'DELETE',
      headers: {
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

/**
 * Purges all sample/dummy seed data from server (Admin Protected).
 */
export async function purgeDummyDataOnServer(): Promise<{ success: boolean; message?: string; counts?: any }> {
  try {
    const res = await fetch(`/api/admin/clear-dummy-data?_t=${Date.now()}`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    return await res.json();
  } catch (e: any) {
    return { success: false, message: e.message || 'Failed to purge dummy data' };
  }
}

/**
 * Completely resets database to empty state (Admin Protected).
 */
export async function resetDatabaseOnServer(): Promise<{ success: boolean; message?: string }> {
  try {
    const res = await fetch(`/api/admin/reset-database?_t=${Date.now()}`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    return await res.json();
  } catch (e: any) {
    return { success: false, message: e.message || 'Failed to reset database' };
  }
}

// ==========================================
// IDENTITY VERIFICATION & WATERMARKED DOCS API
// ==========================================

export async function fetchUserApprovalStatus(
  uid?: string,
  email?: string,
  phone?: string
): Promise<{ isApproved: boolean; status: string }> {
  try {
    const params = new URLSearchParams();
    if (uid) params.set('uid', uid);
    if (email) params.set('email', email);
    if (phone) params.set('phone', phone);
    params.set('_t', String(Date.now()));
    const res = await fetch(`/api/users/approval-status?${params.toString()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache',
        ...getAuthHeaders()
      }
    });
    if (res.ok) {
      const data = await res.json();
      try {
        localStorage.setItem('locohelp_account_approved', data?.isApproved ? 'true' : 'false');
        localStorage.setItem('locohelp_account_status', String(data?.status || 'pending'));
      } catch {}
      return {
        isApproved: Boolean(data?.isApproved),
        status: String(data?.status || 'pending')
      };
    }
  } catch {}
  const cached = localStorage.getItem('locohelp_account_approved') === 'true';
  return {
    isApproved: cached,
    status: localStorage.getItem('locohelp_account_status') || (cached ? 'approved' : 'pending')
  };
}

export interface VerificationRequestItem {
  id: string;
  entityType: 'user_profile' | 'business' | 'helper';
  entityId: string;
  userId: string;
  userName: string;
  userEmail?: string;
  userPhone?: string;
  title: string;
  area?: string;
  category?: string;
  idDocumentType?: string;
  idDocumentWatermarked?: string; // Only present in Admin API
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  submittedAt?: string;
  reviewedAt?: string;
  adminNotes?: string;
}

export type AdminVerificationItem = VerificationRequestItem;
export type JobPortalSubmission = JobPortalItem;
export type AdBannerItem = any;

/**
 * Submits an identity document with auto-watermark for verification
 */
export async function submitVerification(payload: {
  entityType: 'user_profile' | 'business' | 'helper';
  entityId: string;
  userId: string;
  userName: string;
  userEmail?: string;
  userPhone?: string;
  title?: string;
  idDocumentWatermarked?: string;
}): Promise<{ success: boolean; message?: string; verificationId?: string; error?: string }> {
  try {
    const cleanPayload = sanitizePayload(payload);
    const res = await fetch('/api/verifications', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify(cleanPayload)
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to submit verification' };
    }
    return data;
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error while submitting verification' };
  }
}

/**
 * Public status check - Returns only verification status, strictly preserving document privacy
 */
export async function getVerificationStatus(entityId: string): Promise<{ status: string; isVerified: boolean }> {
  try {
    const res = await fetch(`/api/verifications/status/${encodeURIComponent(entityId)}?_t=${Date.now()}`, {
      headers: getAuthHeaders()
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (e) {}
  return { status: 'none', isVerified: false };
}

/**
 * Admin-Only: Fetches verification queue with watermarked documents
 */
export async function fetchAdminVerifications(): Promise<VerificationRequestItem[]> {
  try {
    const res = await fetch(`/api/admin/verifications?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {
    console.warn("Error fetching admin verifications:", e);
  }
  return [];
}

/**
 * Admin-Only: Approves or Rejects verification submission
 */
export async function updateAdminVerificationStatus(
  id: string,
  status: 'approved' | 'rejected' | 'pending',
  adminNotes?: string
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/verifications/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ status, adminNotes: adminNotes ? sanitizeText(adminNotes) : undefined })
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to update status' };
    }
    return data;
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error updating verification status' };
  }
}

// ==========================================
// DEDICATED ADMIN CRUD HELPERS FOR ALL 7 MODULES
// ==========================================

export async function updateAdminIntentOnServer(
  id: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/intents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update help post' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function updateAdminHelperOnServer(
  id: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/helpers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update helper profile' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function deleteAdminHelperOnServer(id: string): Promise<boolean> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_helpers');
    const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!deletedIds.includes(id)) {
      deletedIds.push(id);
      localStorage.setItem('locohelp_deleted_helpers', JSON.stringify(deletedIds));
    }
  } catch {}

  try {
    const res = await fetch(`/api/admin/helpers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export async function fetchAdminUserProfiles(): Promise<any[]> {
  try {
    const res = await fetch(`/api/admin/profiles?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {}
  return [];
}

export async function updateAdminUserProfileOnServer(
  uid: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/profiles/${encodeURIComponent(uid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update user profile' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function deleteAdminUserProfileOnServer(uid: string): Promise<boolean> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_users');
    const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!deletedIds.includes(uid)) {
      deletedIds.push(uid);
      localStorage.setItem('locohelp_deleted_users', JSON.stringify(deletedIds));
    }
    const delHelpersRaw = localStorage.getItem('locohelp_deleted_helpers');
    const deletedHelpers: string[] = delHelpersRaw ? JSON.parse(delHelpersRaw) : [];
    if (!deletedHelpers.includes(uid)) {
      deletedHelpers.push(uid);
      localStorage.setItem('locohelp_deleted_helpers', JSON.stringify(deletedHelpers));
    }
    const helpersRaw = localStorage.getItem('locohelp_free_helper_profiles');
    if (helpersRaw) {
      const parsed = JSON.parse(helpersRaw);
      if (Array.isArray(parsed)) {
        localStorage.setItem(
          'locohelp_free_helper_profiles',
          JSON.stringify(parsed.filter((h: any) => h && h.id !== uid && h.userId !== uid))
        );
      }
    }
  } catch {}

  try {
    const res = await fetch(`/api/admin/profiles/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export async function updateAdminShopOnServer(
  id: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/shops/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update shop' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function deleteAdminShopOnServer(id: string): Promise<boolean> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_shops');
    const deletedIds: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!deletedIds.includes(id)) {
      deletedIds.push(id);
      localStorage.setItem('locohelp_deleted_shops', JSON.stringify(deletedIds));
    }
  } catch {}

  try {
    const res = await fetch(`/api/admin/shops/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export async function updateAdminJobPortalItemOnServer(
  id: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/job-portal/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update job portal item' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function fetchAdminReportsOnServer(): Promise<any[]> {
  try {
    const res = await fetch(`/api/reports?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {}
  return [];
}

export async function updateAdminReportOnServer(
  id: string,
  updates: Record<string, any>
): Promise<{ success: boolean; item?: any; error?: string }> {
  try {
    const res = await fetch(`/api/admin/reports/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(sanitizePayload(updates))
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.error || 'Failed to update feedback/report' };
    return { success: true, item: data.item };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

export async function deleteAdminReportOnServer(id: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/admin/reports/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export const fetchAdminUsersOnServer = fetchAdminUserProfiles;
export const updateAdminUserOnServer = updateAdminUserProfileOnServer;
export const deleteAdminUserOnServer = deleteAdminUserProfileOnServer;
export const updateAdminBusinessOnServer = updateAdminShopOnServer;
export const deleteAdminBusinessOnServer = deleteAdminShopOnServer;
export const updateAdminJobPortalOnServer = updateAdminJobPortalItemOnServer;

// ==========================================
// CATEGORY 16:9 CUSTOM IMAGES (Admin Add / Edit / Delete)
// ==========================================
export function getCachedCategoryImages(): Record<string, string> {
  try {
    const raw = localStorage.getItem('locohelp_category_images');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function fetchCategoryImages(): Promise<Record<string, string>> {
  try {
    if (localStorage.getItem('locohelp_cat_images_purged_v2') !== 'true') {
      localStorage.removeItem('locohelp_category_images');
      localStorage.setItem('locohelp_cat_images_purged_v2', 'true');
    }
  } catch {}

  let deletedCats: string[] = [];
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_category_images');
    if (delRaw) deletedCats = JSON.parse(delRaw);
  } catch {}

  try {
    const res = await fetch(`/api/category-images?_t=${Date.now()}`, {
      cache: 'no-store'
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.images && typeof data.images === 'object') {
        const cleanImages: Record<string, string> = {};
        Object.entries(data.images as Record<string, string>).forEach(([k, v]) => {
          if (v && typeof v === 'string' && !deletedCats.includes(k)) {
            cleanImages[k] = v;
          }
        });
        try {
          localStorage.setItem('locohelp_category_images', JSON.stringify(cleanImages));
        } catch {}
        return cleanImages;
      }
    }
  } catch (e) {}
  return getCachedCategoryImages();
}

export async function saveCategoryImageOnServer(
  categoryId: string,
  imageUrl: string
): Promise<{ success: boolean; images?: Record<string, string>; imageUrl?: string; error?: string }> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_category_images');
    if (delRaw) {
      const delList: string[] = JSON.parse(delRaw).filter((c: string) => c !== categoryId);
      localStorage.setItem('locohelp_deleted_category_images', JSON.stringify(delList));
    }
  } catch {}

  try {
    const res = await fetch('/api/category-images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ categoryId, imageUrl })
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to save category image' };
    }
    const finalUrl = (data && data.imageUrl) ? String(data.imageUrl) : imageUrl;
    const serverImages = (data && data.images && typeof data.images === 'object') ? data.images : {};
    const merged = { ...getCachedCategoryImages(), ...serverImages, [categoryId]: finalUrl };
    try {
      localStorage.setItem('locohelp_category_images', JSON.stringify(merged));
    } catch (e) {
      console.warn('localStorage quota warning for category images:', e);
    }
    try {
      window.dispatchEvent(new Event('locohelp_category_images_updated'));
      window.dispatchEvent(new Event('storage'));
    } catch {}
    return { success: true, images: merged, imageUrl: finalUrl };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while saving category image' };
  }
}

export async function deleteCategoryImageOnServer(
  categoryId: string
): Promise<{ success: boolean; images?: Record<string, string>; error?: string }> {
  try {
    const delRaw = localStorage.getItem('locohelp_deleted_category_images');
    const delList: string[] = delRaw ? JSON.parse(delRaw) : [];
    if (!delList.includes(categoryId)) {
      delList.push(categoryId);
      localStorage.setItem('locohelp_deleted_category_images', JSON.stringify(delList));
    }
    const current = getCachedCategoryImages();
    delete current[categoryId];
    localStorage.setItem('locohelp_category_images', JSON.stringify(current));
  } catch {}

  try {
    const res = await fetch(`/api/category-images/${encodeURIComponent(categoryId)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to delete category image' };
    }
    const remaining = (data && data.images && typeof data.images === 'object') ? data.images : getCachedCategoryImages();
    try {
      localStorage.setItem('locohelp_category_images', JSON.stringify(remaining));
    } catch {}
    try {
      window.dispatchEvent(new Event('locohelp_category_images_updated'));
      window.dispatchEvent(new Event('storage'));
    } catch {}
    return { success: true, images: remaining };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while deleting category image' };
  }
}

export interface SecurityVaultRecord {
  vaultKey: string;
  vaultId?: string;
  entityType: string;
  recordId: string;
  actionStatus: string;
  firstRegisteredAt: string;
  lastUpdatedAt: string;
  deletedAt: string | null;
  deletedBy?: string;
  isDeletedFromPublic: boolean;
  name: string;
  phone: string;
  email: string;
  area: string;
  address?: string;
  category: string;
  skillsOrDescription?: string;
  postContent?: string;
  idDocumentWatermarked: string;
  photoUrl: string;
  workPhotoUrl?: string;
  realAccountId?: string;
  realAccountName?: string;
  realAccountEmail?: string;
  realAccountPhone?: string;
  ipAddress?: string;
  userAgent?: string;
  latestSnapshot: Record<string, any>;
  originalRegistrationSnapshot: Record<string, any>;
  history: Array<{
    timestamp: string;
    action: string;
    ipAddress?: string;
    userAgent?: string;
    snapshotSummary?: {
      name?: string;
      phone?: string;
      email?: string;
      area?: string;
    };
  }>;
}

export async function fetchAdminSecurityVault(): Promise<SecurityVaultRecord[]> {
  try {
    const res = await fetch('/api/admin/security-vault', {
      headers: getAuthHeaders()
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.records) ? data.records : [];
  } catch (e) {
    return [];
  }
}

// ==========================================
// AUTO-MIGRATE BROWSER LOCALSTORAGE TO POSTGRESQL
// ==========================================
export async function syncBrowserDataToPostgres(): Promise<void> {
  try {
    // Only ping /api/sync-browser-data to ensure server tables exist;
    // never re-upload browser localStorage profiles/users/helpers/shops so admin-deleted accounts never resurrect.
    await fetch('/api/sync-browser-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({})
    });
  } catch (e) {
    // Non-blocking background sync
  }
}

// ==========================================
// ADMIN POSTGRESQL SYNC & REPAIR + DB BACKUP & RESTORE
// ==========================================
export async function initAndRepairPostgresDatabaseOnServer(): Promise<{
  success: boolean;
  postgresConnected?: boolean;
  tables?: string[];
  tableCounts?: Record<string, number>;
  message?: string;
  error?: string;
}> {
  try {
    await syncBrowserDataToPostgres();
    const res = await fetch('/api/admin/init-db', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() }
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        postgresConnected: Boolean(data.postgresConnected),
        error: data.error || 'Failed to sync & repair PostgreSQL tables'
      };
    }
    return {
      success: true,
      postgresConnected: Boolean(data.postgresConnected),
      tables: Array.isArray(data.tables) ? data.tables : [],
      tableCounts: data.tableCounts || {},
      message: data.message || '✅ PostgreSQL Tables Initialized & Synced: categories, profiles, users, shops, ads, posts'
    };
  } catch (e: any) {
    return {
      success: false,
      error: e.message || 'Network error while syncing PostgreSQL tables'
    };
  }
}

export async function downloadDatabaseBackupFromServer(): Promise<{ success: boolean; data?: any; error?: string }> {
  try {
    const res = await fetch('/api/admin/db-backup', {
      headers: getAuthHeaders()
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to download DB backup' };
    }
    return { success: true, data };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while downloading DB backup' };
  }
}

export async function restoreDatabaseBackupOnServer(backupPayload: any): Promise<{ success: boolean; restoredCount?: number; error?: string }> {
  try {
    const res = await fetch('/api/admin/db-restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(backupPayload)
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data.error || 'Failed to restore DB backup' };
    }
    return { success: true, restoredCount: data.restoredCount };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while restoring DB backup' };
  }
}

// ==========================================
// PUBLIC SUGGESTIONS BOARD API
// ==========================================
export interface PublicSuggestion {
  id: string;
  userName: string;
  userEmail?: string;
  userAvatar?: string;
  content: string;
  likesCount: number;
  createdAt: string;
}

export async function fetchPublicSuggestions(): Promise<PublicSuggestion[]> {
  try {
    const res = await fetch(`/api/suggestions?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data;
    }
  } catch (e) {}
  return [];
}

export async function submitPublicSuggestion(
  content: string,
  userName?: string,
  userEmail?: string,
  userAvatar?: string
): Promise<{ success: boolean; suggestion?: PublicSuggestion; error?: string }> {
  try {
    const res = await fetch('/api/suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ content, userName, userEmail, userAvatar })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return { success: true, suggestion: data.suggestion };
    }
    return { success: false, error: data.error || 'Failed to submit suggestion' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error submitting suggestion' };
  }
}

export async function likePublicSuggestion(
  id: string
): Promise<{ success: boolean; likesCount?: number }> {
  try {
    const res = await fetch(`/api/suggestions/${encodeURIComponent(id)}/like`, {
      method: 'POST',
      headers: getAuthHeaders()
    });
    const data = await res.json();
    return { success: res.ok && data.success, likesCount: data.likesCount };
  } catch (e) {
    return { success: false };
  }
}

export async function deletePublicSuggestionOnServer(
  id: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/suggestions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    const data = await res.json();
    return { success: res.ok && data.success, error: data.error };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error deleting suggestion' };
  }
}

export async function fetchSiteLockStatus(): Promise<{ isLocked: boolean }> {
  try {
    const res = await fetch(`/api/site-lock/status?_t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      return { isLocked: Boolean(data.isLocked) };
    }
  } catch (e) {}
  return { isLocked: false };
}

export async function verifySiteLockPin(pin: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch('/api/site-lock/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return { success: true };
    }
    return { success: false, error: data.error || 'Incorrect PIN' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while verifying PIN' };
  }
}

export async function fetchAdminSiteLock(): Promise<{ isLocked: boolean; accessPin: string }> {
  try {
    const res = await fetch('/api/admin/site-lock', {
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      return { isLocked: Boolean(data.isLocked), accessPin: String(data.accessPin || '1540') };
    }
  } catch (e) {}
  return { isLocked: false, accessPin: '1540' };
}

export async function updateAdminSiteLock(
  isLocked: boolean,
  accessPin: string
): Promise<{ success: boolean; isLocked?: boolean; accessPin?: string; error?: string }> {
  try {
    const res = await fetch('/api/admin/site-lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ isLocked, accessPin })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return { success: true, isLocked: data.isLocked, accessPin: data.accessPin };
    }
    return { success: false, error: data.error || 'Failed to update site lock' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error' };
  }
}

// ==========================================
// DIRECT CHAT REPORTING (WITH IMMUTABLE EVIDENCE) & USER-TO-USER BLOCKING
// ==========================================

export async function fetchChatBlockStatus(params: {
  chatId?: string;
  userId?: string;
  peerId?: string;
}): Promise<{ isBlocked: boolean; blockedByMe: boolean; blockedByPeer: boolean }> {
  try {
    const qs = new URLSearchParams();
    if (params.chatId) qs.set('chatId', params.chatId);
    if (params.userId) qs.set('userId', params.userId);
    if (params.peerId) qs.set('peerId', params.peerId);
    qs.set('_t', String(Date.now()));
    const res = await fetch(`/api/chat-blocks?${qs.toString()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      return {
        isBlocked: Boolean(data.isBlocked),
        blockedByMe: Boolean(data.blockedByMe),
        blockedByPeer: Boolean(data.blockedByPeer)
      };
    }
  } catch (e) {}
  return { isBlocked: false, blockedByMe: false, blockedByPeer: false };
}

export async function blockUserInChatOnServer(payload: {
  blockerId: string;
  blockerEmail?: string;
  blockedId: string;
  blockedName?: string;
  chatId?: string;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch('/api/chat-blocks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (res.ok && data.success) return { success: true };
    return { success: false, error: data.error || 'Failed to block user' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while blocking user' };
  }
}

export async function unblockUserInChatOnServer(payload: {
  blockerId: string;
  blockedId?: string;
  chatId?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch('/api/chat-blocks', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (res.ok && data.success) return { success: true };
    return { success: false, error: data.error || 'Failed to unblock user' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while unblocking user' };
  }
}

export async function submitChatReportToServer(payload: {
  reason: string;
  details?: string;
  description?: string;
  reporterId: string;
  reporterName: string;
  reporterEmail?: string;
  reportedUserId: string;
  reportedUserName: string;
  reportedPostId?: string | null;
  chatId: string;
  chatSnapshot: any[];
  blockUser?: boolean;
}): Promise<{
  success: boolean;
  report?: any;
  autoFlaggedUser?: boolean;
  autoFlaggedPost?: boolean;
  uniqueUserReports?: number;
  uniquePostReports?: number;
  error?: string;
}> {
  try {
    const res = await fetch('/api/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({
        ...payload,
        description: payload.description || payload.details || '',
        reported_user_id: payload.reportedUserId,
        reported_post_id: payload.reportedPostId || null,
        reportType: 'chat_report'
      })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return {
        success: true,
        report: data.report,
        autoFlaggedUser: Boolean(data.autoFlaggedUser),
        autoFlaggedPost: Boolean(data.autoFlaggedPost),
        uniqueUserReports: Number(data.uniqueUserReports || 0),
        uniquePostReports: Number(data.uniquePostReports || 0)
      };
    }
    return { success: false, error: data.error || 'Failed to submit chat report' };
  } catch (e: any) {
    return { success: false, error: e.message || 'Network error while submitting chat report' };
  }
}

// ==========================================
// FIREBASE CLOUD MESSAGING (FCM) WEB PUSH TOKEN SYNC
// ==========================================

export async function saveUserFcmTokenOnServer(payload: {
  fcmToken: string;
  area?: string;
  city?: string;
  district?: string;
  state?: string;
  location?: string;
  latitude?: number | null;
  longitude?: number | null;
  userId?: string;
  email?: string;
  name?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    if (!payload.fcmToken || !payload.fcmToken.trim()) {
      return { success: false, error: 'Missing FCM token' };
    }
    const res = await fetch('/api/users/fcm-token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({
        fcmToken: payload.fcmToken.trim(),
        fcm_token: payload.fcmToken.trim(),
        area: payload.area ? sanitizeText(payload.area) : undefined,
        city: payload.city ? sanitizeText(payload.city) : undefined,
        district: payload.district ? sanitizeText(payload.district) : undefined,
        state: payload.state ? sanitizeText(payload.state) : undefined,
        location: payload.location ? sanitizeText(payload.location) : undefined,
        latitude: typeof payload.latitude === 'number' ? payload.latitude : undefined,
        longitude: typeof payload.longitude === 'number' ? payload.longitude : undefined,
        userId: payload.userId ? sanitizeText(payload.userId) : undefined,
        email: payload.email ? sanitizeText(payload.email).toLowerCase() : undefined,
        name: payload.name ? sanitizeText(payload.name) : undefined
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      try {
        localStorage.setItem('locohelp_fcm_token', payload.fcmToken.trim());
      } catch {}
      return { success: true };
    }
    return { success: false, error: data.error || 'Failed to save FCM token on server' };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error saving FCM token' };
  }
}

// ==========================================
// REAL-TIME SERVER-SENT EVENTS (SSE) STREAM (/api/stream)
// ==========================================

type RealtimeStreamHandlers = {
  onNewPost?: (payload: { post?: Intent; intent?: Intent }) => void;
  onPostDeleted?: (payload: { postId?: string; id?: string }) => void;
  onNewResponse?: (payload: {
    postId: string;
    postOwnerId?: string;
    receiverId?: string;
    helperId?: string;
    conversationId?: string;
    response?: any;
    responseCount?: number;
    response_count?: number;
    repliers?: any[];
  }) => void;
  onAccountApproved?: (payload: {
    userId?: string;
    email?: string;
    phone?: string;
    title?: string;
    body?: string;
    approvedAt?: string;
  }) => void;
};

let sharedEventSource: EventSource | null = null;
let sharedEventSourceTokenKey = '';
let sharedReconnectTimer: ReturnType<typeof setTimeout> | null = null;
const streamSubscribers = new Set<RealtimeStreamHandlers>();

function getRealtimeStreamUrlAndKey(): { url: string; key: string } {
  try {
    const token = localStorage.getItem('locohelp_token') || '';
    const adminToken =
      sessionStorage.getItem('locohelp_admin_token') ||
      localStorage.getItem('locohelp_admin_token') ||
      '';
    const params = new URLSearchParams();
    if (token) params.set('token', token);
    if (adminToken) params.set('adminToken', adminToken);
    const qs = params.toString();
    return {
      url: qs ? `/api/stream?${qs}` : '/api/stream',
      key: `${token}::${adminToken}`
    };
  } catch {
    return { url: '/api/stream', key: '' };
  }
}

function ensureSharedEventSource() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (streamSubscribers.size === 0) return;

  const { url, key } = getRealtimeStreamUrlAndKey();
  if (sharedEventSource && sharedEventSourceTokenKey === key) return;
  if (sharedEventSource) {
    try {
      sharedEventSource.close();
    } catch {}
    sharedEventSource = null;
  }

  try {
    const es = new EventSource(url);
    sharedEventSource = es;
    sharedEventSourceTokenKey = key;

    es.addEventListener('new_post', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data || '{}');
        streamSubscribers.forEach((h) => h.onNewPost?.(data));
      } catch {}
    });

    es.addEventListener('post_deleted', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data || '{}');
        streamSubscribers.forEach((h) => h.onPostDeleted?.(data));
      } catch {}
    });

    es.addEventListener('new_response', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data || '{}');
        streamSubscribers.forEach((h) => h.onNewResponse?.(data));
      } catch {}
    });

    es.addEventListener('account_approved', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data || '{}');
        streamSubscribers.forEach((h) => h.onAccountApproved?.(data));
      } catch {}
    });

    es.onerror = () => {
      try {
        es.close();
      } catch {}
      if (sharedEventSource === es) {
        sharedEventSource = null;
        sharedEventSourceTokenKey = '';
      }
      if (streamSubscribers.size > 0 && !sharedReconnectTimer) {
        sharedReconnectTimer = setTimeout(() => {
          sharedReconnectTimer = null;
          ensureSharedEventSource();
        }, 1500);
      }
    };
  } catch {
    sharedEventSource = null;
    sharedEventSourceTokenKey = '';
    if (streamSubscribers.size > 0 && !sharedReconnectTimer) {
      sharedReconnectTimer = setTimeout(() => {
        sharedReconnectTimer = null;
        ensureSharedEventSource();
      }, 2000);
    }
  }
}

export function refreshRealtimeStreamAuth() {
  if (streamSubscribers.size > 0) {
    ensureSharedEventSource();
  }
}

if (typeof window !== 'undefined') {
  const triggerStreamSync = () => {
    if (streamSubscribers.size > 0) {
      ensureSharedEventSource();
    }
  };
  window.addEventListener('storage', triggerStreamSync);
  window.addEventListener('locohelp_auth_changed', triggerStreamSync);
  window.addEventListener('locohelp_profile_updated', triggerStreamSync);
  window.addEventListener('online', () => {
    if (streamSubscribers.size > 0 && (!sharedEventSource || sharedEventSource.readyState === EventSource.CLOSED)) {
      sharedEventSource = null;
      sharedEventSourceTokenKey = '';
      ensureSharedEventSource();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && streamSubscribers.size > 0) {
      if (!sharedEventSource || sharedEventSource.readyState === EventSource.CLOSED) {
        sharedEventSource = null;
        sharedEventSourceTokenKey = '';
      }
      ensureSharedEventSource();
    }
  });
}

export function subscribeToRealtimeStream(handlers: RealtimeStreamHandlers): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }

  streamSubscribers.add(handlers);
  ensureSharedEventSource();

  const localRespListener = (e: Event) => {
    const custom = e as CustomEvent;
    if (custom?.detail?.postId) {
      handlers.onNewResponse?.(custom.detail);
    }
  };
  window.addEventListener('locohelp_realtime_new_response', localRespListener);

  return () => {
    streamSubscribers.delete(handlers);
    window.removeEventListener('locohelp_realtime_new_response', localRespListener);
    if (streamSubscribers.size === 0) {
      if (sharedReconnectTimer) {
        clearTimeout(sharedReconnectTimer);
        sharedReconnectTimer = null;
      }
      try {
        sharedEventSource?.close();
      } catch {}
      sharedEventSource = null;
    }
  };
}

// ==========================================
// CUSTOMER RATINGS & REVIEWS API FOR HELPERS
// ==========================================

export interface HelperReviewItem {
  id: string;
  helperId: string;
  helperName?: string;
  categoryId?: string;
  area?: string;
  helperPhone?: string;
  reviewerId?: string;
  reviewerName: string;
  reviewerEmail?: string;
  reviewerPhone?: string;
  rating: number;
  comment: string;
  createdAt: string;
}

export async function fetchHelperReviews(helperId: string): Promise<HelperReviewItem[]> {
  try {
    const res = await fetch(`/api/helpers/${encodeURIComponent(helperId)}/reviews?_t=${Date.now()}`, {
      cache: 'no-store'
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data;
    }
  } catch {}
  return [];
}

export async function submitHelperReview(
  helperId: string,
  payload: {
    rating: number;
    comment: string;
    helperName?: string;
    reviewerName?: string;
    reviewerId?: string;
    reviewerEmail?: string;
    reviewerPhone?: string;
  }
): Promise<{
  success: boolean;
  review?: HelperReviewItem;
  rating?: number;
  reviewCount?: number;
  reviews?: HelperReviewItem[];
  error?: string;
}> {
  try {
    const res = await fetch(`/api/helpers/${encodeURIComponent(helperId)}/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({
        rating: payload.rating,
        comment: sanitizeText(payload.comment || ''),
        helperName: payload.helperName ? sanitizeText(payload.helperName) : undefined,
        reviewerName: payload.reviewerName ? sanitizeText(payload.reviewerName) : undefined,
        reviewerId: payload.reviewerId,
        reviewerEmail: payload.reviewerEmail,
        reviewerPhone: payload.reviewerPhone
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return {
        success: true,
        review: data.review,
        rating: data.rating,
        reviewCount: data.reviewCount,
        reviews: data.reviews
      };
    }
    return { success: false, error: data.error || 'Failed to submit review' };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error submitting review' };
  }
}

export async function fetchAdminHelperReviews(): Promise<HelperReviewItem[]> {
  try {
    const res = await fetch(`/api/admin/reviews?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data;
    }
  } catch {}
  return [];
}

export async function deleteAdminHelperReview(reviewId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/admin/reviews/${encodeURIComponent(reviewId)}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function updateAdStatusOnServer(
  adId: string,
  status: 'active' | 'approved' | 'inactive' | 'rejected' | 'pending',
  isActive?: boolean
): Promise<boolean> {
  try {
    const res = await fetch(`/api/admin/ads/${encodeURIComponent(adId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ status, isActive })
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ==========================================
// USED ITEMS BUY & SELL MARKETPLACE API
// ==========================================

export type UsedItemSubCategory =
  | 'used_vehicles'
  | 'used_mobiles_electronics'
  | 'used_furniture_home'
  | 'used_other_items';

export type UsedItemCondition = 'like_new' | 'good' | 'used';
export type UsedItemStatus = 'pending' | 'approved' | 'rejected' | 'sold';

export interface UsedItemListing {
  id: string;
  userId?: string;
  sellerName: string;
  phone?: string;
  email?: string;
  isPhonePublic?: boolean;
  subCategory: UsedItemSubCategory;
  title: string;
  price: number;
  negotiable?: boolean;
  condition: UsedItemCondition;
  description?: string;
  area: string;
  city?: string;
  photos: string[];
  status: UsedItemStatus;
  wasApproved?: boolean;
  createdAt: string;
  updatedAt?: string;
  expiresAt?: string;
  reviewedAt?: string | null;
  adminNotes?: string;
}

export interface CreateUsedItemPayload {
  subCategory: UsedItemSubCategory;
  title: string;
  price: number;
  negotiable?: boolean;
  condition: UsedItemCondition;
  description?: string;
  area: string;
  city?: string;
  photos: string[];
  sellerName?: string;
  phone?: string;
  email?: string;
  isPhonePublic?: boolean;
  autoApprove?: boolean;
}

export async function fetchUsedItems(params?: {
  status?: UsedItemStatus | 'all';
  subCategory?: UsedItemSubCategory | 'all';
  search?: string;
  mine?: boolean;
  all?: boolean;
}): Promise<UsedItemListing[]> {
  try {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.subCategory && params.subCategory !== 'all') query.set('subCategory', params.subCategory);
    if (params?.search && params.search.trim()) query.set('search', params.search.trim());
    if (params?.mine) query.set('mine', 'true');
    if (params?.all) query.set('all', 'true');
    query.set('_t', String(Date.now()));

    const res = await fetch(`/api/used-items?${query.toString()}`, {
      cache: 'no-store',
      headers: getAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data as UsedItemListing[];
    }
  } catch {}
  return [];
}

export async function createUsedItemListing(
  payload: CreateUsedItemPayload
): Promise<{ success: boolean; item?: UsedItemListing; message?: string; error?: string }> {
  try {
    const res = await fetch('/api/used-items', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({
        ...payload,
        title: sanitizeText(payload.title || ''),
        description: sanitizeText(payload.description || ''),
        area: sanitizeText(payload.area || ''),
        city: payload.city ? sanitizeText(payload.city) : undefined,
        sellerName: payload.sellerName ? sanitizeText(payload.sellerName) : undefined
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return { success: true, item: data.item, message: data.message };
    }
    return { success: false, error: data.error || 'વસ્તુ સબમિટ કરવામાં મુશ્કેલી આવી.' };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error while creating listing' };
  }
}

export async function updateUsedItemStatus(
  id: string,
  status: UsedItemStatus,
  adminNotes?: string,
  asAdmin = false
): Promise<{ success: boolean; item?: UsedItemListing; error?: string }> {
  try {
    const endpoint = asAdmin
      ? `/api/admin/used-items/${encodeURIComponent(id)}`
      : `/api/used-items/${encodeURIComponent(id)}/status`;
    const res = await fetch(endpoint, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({
        status,
        adminNotes: typeof adminNotes === 'string' ? sanitizeText(adminNotes) : undefined
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return { success: true, item: data.item };
    }
    return { success: false, error: data.error || 'Failed to update status' };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error updating status' };
  }
}

export async function deleteUsedItemListing(id: string, asAdmin = false): Promise<boolean> {
  try {
    const endpoint = asAdmin
      ? `/api/admin/used-items/${encodeURIComponent(id)}`
      : `/api/used-items/${encodeURIComponent(id)}`;
    const res = await fetch(endpoint, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    return res.ok;
  } catch {
    return false;
  }
}




