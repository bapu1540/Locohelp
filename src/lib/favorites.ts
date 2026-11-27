import { getCurrentUser, getAuthHeaders } from '../auth';
import type { ShowcaseProviderItem } from '../components/HomeBelowCategorySection';

const FAV_IDS_KEY = 'locohelp_favorite_helpers';
const FAV_OBJS_KEY = 'locohelp_favorite_helper_objects';
const FAV_OWNER_KEY = 'locohelp_favorites_owner_uid';

let syncInFlight: Promise<{ ids: string[]; items: ShowcaseProviderItem[] }> | null = null;
let lastSyncedOwnerKey = '';
let lastSyncTimestamp = 0;

function getLoggedInOwnerKey(): string {
  try {
    const user = getCurrentUser();
    if (!user) return '';
    const uid = String(user.uid || '').trim();
    if (!uid || uid === 'guest' || uid === 'guest_user' || (user as any).isAnonymous) return '';
    return uid;
  } catch {
    return '';
  }
}

export function getFavoriteIds(): string[] {
  try {
    const raw = localStorage.getItem(FAV_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(parsed.map((id) => String(id || '').trim()).filter(Boolean)));
  } catch {
    return [];
  }
}

export function getFavoriteObjects(): ShowcaseProviderItem[] {
  try {
    const raw = localStorage.getItem(FAV_OBJS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: ShowcaseProviderItem[] = [];
    for (const item of parsed) {
      if (item && item.id && !seen.has(String(item.id))) {
        seen.add(String(item.id));
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeLocalFavorites(ids: string[], items: ShowcaseProviderItem[], ownerKey?: string): void {
  try {
    const cleanIds = Array.from(new Set(ids.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 200);
    const idSet = new Set(cleanIds);
    const itemMap = new Map<string, ShowcaseProviderItem>();
    for (const item of items) {
      if (item && item.id && idSet.has(String(item.id))) {
        itemMap.set(String(item.id), item);
      }
    }
    const cleanItems = Array.from(itemMap.values()).slice(0, 200);
    localStorage.setItem(FAV_IDS_KEY, JSON.stringify(cleanIds));
    localStorage.setItem(FAV_OBJS_KEY, JSON.stringify(cleanItems));
    if (ownerKey !== undefined) {
      if (ownerKey) {
        localStorage.setItem(FAV_OWNER_KEY, ownerKey);
      } else {
        localStorage.removeItem(FAV_OWNER_KEY);
      }
    }
  } catch {}
}

function dispatchFavoritesUpdated(): void {
  try {
    window.dispatchEvent(new CustomEvent('locohelp_favorites_updated'));
  } catch {}
}

export function buildFavoriteItemFromHelper(helper: any, roleLabel?: string): ShowcaseProviderItem {
  const id = String(helper?.id || '').trim();
  const name = String(helper?.name || 'Service Expert').trim();
  const role = String(
    roleLabel ||
      helper?.customCategoryName ||
      (Array.isArray(helper?.skills) && helper.skills[0]) ||
      helper?.categoryId ||
      'Service Expert'
  ).trim();
  const area = String(helper?.area || helper?.city || 'Local Area').trim();
  const exp = String(helper?.experience || '1 Year').trim();
  const avatarUrl = String(
    helper?.watermarkedSelfieUrl ||
      helper?.photoUrl ||
      helper?.avatarUrl ||
      helper?.avatar ||
      helper?.workPhotoUrl ||
      ''
  ).trim();
  const ratingVal = Number(helper?.rating || 0);
  const reviewCount = Number(helper?.reviewCount || helper?.reviews || 0);

  return {
    id,
    nameGu: name,
    nameHi: name,
    nameEn: name,
    roleGu: role,
    roleHi: role,
    roleEn: role,
    categoryId: String(helper?.categoryId || 'other'),
    categoryKey: String(helper?.categoryId || 'other'),
    rating: reviewCount > 0 && ratingVal > 0 ? ratingVal.toFixed(1) : 'New',
    reviews: reviewCount,
    distance: helper?.distance ? `${helper.distance} km` : '0.5 km',
    avatar: name.charAt(0).toUpperCase() || 'S',
    avatarUrl,
    phone: String(helper?.phone || ''),
    areaGu: area,
    areaHi: area,
    areaEn: area,
    experienceGu: exp,
    experienceHi: exp,
    experienceEn: exp,
    aboutGu: Array.isArray(helper?.skills) ? helper.skills.join(', ') : '',
    aboutHi: Array.isArray(helper?.skills) ? helper.skills.join(', ') : '',
    aboutEn: Array.isArray(helper?.skills) ? helper.skills.join(', ') : '',
    userId: String(helper?.userId || helper?.user_id || ''),
    email: String(helper?.email || ''),
    isVerified: Boolean(helper?.isVerified === true || helper?.status === 'approved'),
    isPhonePublic: Boolean(helper?.isPhonePublic === true),
    visitingCardUrl: String(helper?.visitingCardUrl || helper?.workPhotoUrl || ''),
    workPhotoUrl: String(helper?.workPhotoUrl || helper?.visitingCardUrl || ''),
  };
}

export function buildFavoriteItemFromShop(shop: any): ShowcaseProviderItem {
  const id = String(shop?.id || '').trim();
  const name = String(shop?.name || 'Local Shop').trim();
  const role = String(shop?.categoryLabel || shop?.type || 'Shop / Business').trim();
  const area = String(shop?.area || shop?.address || 'Local Market').trim();
  const avatarUrl = String(
    shop?.photoUrl ||
      (Array.isArray(shop?.photos) && shop.photos[0]) ||
      shop?.visitingCardUrl ||
      ''
  ).trim();
  const ratingVal = Number(shop?.rating || 0);
  const reviewCount = Number(shop?.reviewCount || 0);

  return {
    id,
    nameGu: name,
    nameHi: name,
    nameEn: name,
    roleGu: role,
    roleHi: role,
    roleEn: role,
    categoryId: 'business',
    categoryKey: String(shop?.type || 'shop'),
    rating: reviewCount > 0 && ratingVal > 0 ? ratingVal.toFixed(1) : 'New',
    reviews: reviewCount,
    distance: '0.5 km',
    avatar: '🏪',
    avatarUrl,
    phone: String(shop?.phone || ''),
    areaGu: area,
    areaHi: area,
    areaEn: area,
    experienceGu: String(shop?.timings || 'Open'),
    experienceHi: String(shop?.timings || 'Open'),
    experienceEn: String(shop?.timings || 'Open'),
    aboutGu: String(shop?.description || ''),
    aboutHi: String(shop?.description || ''),
    aboutEn: String(shop?.description || ''),
    userId: String(shop?.userId || ''),
    email: String(shop?.ownerEmail || shop?.email || ''),
    isVerified: Boolean(shop?.isVerified === true || shop?.status === 'approved'),
    isPhonePublic: Boolean(shop?.isPhonePublic === true),
    visitingCardUrl: String(shop?.visitingCardUrl || avatarUrl),
    workPhotoUrl: avatarUrl,
  };
}

function prepareItemsForServerSync(items: ShowcaseProviderItem[]): ShowcaseProviderItem[] {
  return items.slice(0, 150).map((item) => {
    const safeAvatarUrl =
      item.avatarUrl && item.avatarUrl.length <= 200000 ? item.avatarUrl : '';
    const safeCardUrl =
      item.visitingCardUrl && item.visitingCardUrl.length <= 200000 ? item.visitingCardUrl : '';
    const safeWorkUrl =
      item.workPhotoUrl && item.workPhotoUrl.length <= 200000 ? item.workPhotoUrl : '';
    return {
      ...item,
      avatarUrl: safeAvatarUrl,
      visitingCardUrl: safeCardUrl,
      workPhotoUrl: safeWorkUrl,
    };
  });
}

export async function pushFavoritesToServer(
  ids: string[],
  items: ShowcaseProviderItem[]
): Promise<boolean> {
  const ownerKey = getLoggedInOwnerKey();
  if (!ownerKey) return false;
  try {
    const res = await fetch('/api/favorites', {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        ids: ids.slice(0, 150),
        items: prepareItemsForServerSync(items),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function syncFavoritesFromServer(
  force = false
): Promise<{ ids: string[]; items: ShowcaseProviderItem[] }> {
  const ownerKey = getLoggedInOwnerKey();
  if (!ownerKey) {
    // If someone just logged out of an authenticated account, clear that user's cached favorites
    try {
      const prevOwner = localStorage.getItem(FAV_OWNER_KEY) || '';
      if (prevOwner) {
        writeLocalFavorites([], [], '');
        dispatchFavoritesUpdated();
      }
    } catch {}
    lastSyncedOwnerKey = '';
    return { ids: getFavoriteIds(), items: getFavoriteObjects() };
  }

  const now = Date.now();
  if (!force && lastSyncedOwnerKey === ownerKey && now - lastSyncTimestamp < 8000) {
    return { ids: getFavoriteIds(), items: getFavoriteObjects() };
  }

  if (syncInFlight) {
    return await syncInFlight;
  }

  syncInFlight = (async () => {
    try {
      const res = await fetch(`/api/favorites?_t=${Date.now()}`, {
        headers: getAuthHeaders(),
        cache: 'no-store',
      });
      if (!res.ok) {
        return { ids: getFavoriteIds(), items: getFavoriteObjects() };
      }
      const data = await res.json();
      const serverIds: string[] = Array.isArray(data?.ids)
        ? data.ids.map((x: any) => String(x || '').trim()).filter(Boolean)
        : [];
      const serverItems: ShowcaseProviderItem[] = Array.isArray(data?.items)
        ? data.items.filter((x: any) => x && x.id)
        : [];

      const prevOwner = localStorage.getItem(FAV_OWNER_KEY) || '';
      const isDifferentAccount = Boolean(prevOwner && prevOwner !== ownerKey);

      const localIds = isDifferentAccount ? [] : getFavoriteIds();
      const localItems = isDifferentAccount ? [] : getFavoriteObjects();

      const mergedIdSet = new Set<string>([...serverIds, ...localIds]);
      const mergedIds = Array.from(mergedIdSet);

      const itemMap = new Map<string, ShowcaseProviderItem>();
      for (const item of serverItems) {
        if (item && item.id) itemMap.set(String(item.id), item);
      }
      for (const item of localItems) {
        if (item && item.id && !itemMap.has(String(item.id))) {
          itemMap.set(String(item.id), item);
        }
      }
      const mergedItems = mergedIds
        .map((id) => itemMap.get(id))
        .filter((x): x is ShowcaseProviderItem => Boolean(x));

      writeLocalFavorites(mergedIds, mergedItems, ownerKey);
      lastSyncedOwnerKey = ownerKey;
      lastSyncTimestamp = Date.now();
      dispatchFavoritesUpdated();

      // If local had legacy/offline favorites not yet stored on server, push merged list up
      const serverIdSet = new Set(serverIds);
      const hasNewLocal = localIds.some((id) => !serverIdSet.has(id));
      if (hasNewLocal && mergedIds.length > 0) {
        void pushFavoritesToServer(mergedIds, mergedItems);
      }

      return { ids: mergedIds, items: mergedItems };
    } catch {
      return { ids: getFavoriteIds(), items: getFavoriteObjects() };
    } finally {
      syncInFlight = null;
    }
  })();

  return await syncInFlight;
}

export function toggleFavoriteProviderSynced(item: ShowcaseProviderItem): {
  isFavorite: boolean;
  ids: string[];
  items: ShowcaseProviderItem[];
} {
  const savedIds = getFavoriteIds();
  const savedObjs = getFavoriteObjects();
  const exists = savedIds.includes(item.id);

  let nextIds: string[];
  let nextObjs: ShowcaseProviderItem[];

  if (exists) {
    nextIds = savedIds.filter((id) => id !== item.id);
    nextObjs = savedObjs.filter((obj) => obj && obj.id !== item.id);
  } else {
    nextIds = [...savedIds, item.id];
    nextObjs = [...savedObjs.filter((obj) => obj && obj.id !== item.id), item];
  }

  const ownerKey = getLoggedInOwnerKey();
  writeLocalFavorites(nextIds, nextObjs, ownerKey || undefined);
  dispatchFavoritesUpdated();
  void pushFavoritesToServer(nextIds, nextObjs);

  return { isFavorite: !exists, ids: nextIds, items: nextObjs };
}

export function removeFavoriteProviderSynced(id: string): {
  ids: string[];
  items: ShowcaseProviderItem[];
} {
  const savedIds = getFavoriteIds();
  const savedObjs = getFavoriteObjects();
  const nextIds = savedIds.filter((x) => x !== id);
  const nextObjs = savedObjs.filter((obj) => obj && obj.id !== id);

  const ownerKey = getLoggedInOwnerKey();
  writeLocalFavorites(nextIds, nextObjs, ownerKey || undefined);
  dispatchFavoritesUpdated();
  void pushFavoritesToServer(nextIds, nextObjs);

  return { ids: nextIds, items: nextObjs };
}
