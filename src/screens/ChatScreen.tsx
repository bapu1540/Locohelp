import React, { useState, useEffect, useRef } from 'react';
import { Intent } from '../types';
import { ArrowLeft, ShieldAlert, CheckCircle2, Send, MapPin, UserCheck, Paperclip, Navigation, Mic, Star, Sparkles, Trash2, Home, ShieldCheck, Check, Camera, Image as ImageIcon, X, Share2, Video, Phone, PhoneOff, MicOff, RefreshCw, AlertTriangle, MessageSquare, MoreVertical, Search } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getCurrentUser, getUserIdentitySet, isMessageSentByUser } from '../auth';
import { useLanguage, COMPLIANCE_REPORT_REASONS } from '../i18n';
import UserProfileModal from './UserProfileModal';
import LoginPromptModal from '../components/LoginPromptModal';
import { isGuestUser } from '../lib/authUtils';
import {
  fetchChatMessages,
  sendChatMessage,
  subscribeToRealtimeStream,
  fetchChatBlockStatus,
  blockUserInChatOnServer,
  unblockUserInChatOnServer,
  submitChatReportToServer,
  fetchPostConversations,
  getCachedPostConversations,
  saveLocalChatReadTimestamp,
  saveLocalUserDeletedChat,
  normalizeAndDedupeConversations,
  deleteIntentOnServer,
  getAuthHeaders
} from '../api';
import { validateUploadedFile, sanitizeText } from '../lib/security';
import { compressImageToWebP } from '../lib/imageCompression';
import { uploadFileToFirebaseStorage } from '../lib/firebase';
import { Ban } from 'lucide-react';
import {
  calculateLocationDistanceKm,
  getProfileRegisteredLocation,
  getSavedUserLocation
} from '../data/panIndiaLocations';

interface ChatScreenProps {
  intent: Intent | null;
  onIntentChange?: (intent: Intent | null) => void;
  onBack: () => void;
  onReport: () => void;
  isModal?: boolean;
  onExpandFullScreen?: () => void;
}

export default function ChatScreen({ intent, onIntentChange, onBack, onReport, isModal = false, onExpandFullScreen }: ChatScreenProps) {
  const { language, t, tr } = useLanguage();
  const [currentIntent, setCurrentIntent] = useState<Intent | null>(intent);
  const openedFromListRef = useRef<boolean>(!intent);
  const [chatSearchQuery, setChatSearchQuery] = useState('');
  const [chatToDeleteFromList, setChatToDeleteFromList] = useState<any | null>(null);

  useEffect(() => {
    setCurrentIntent(intent);
    if (!intent) {
      openedFromListRef.current = true;
    }
  }, [intent]);

  const currentUser = getCurrentUser();

  const [allUserConversations, setAllUserConversations] = useState<any[]>(() => {
    if (!currentUser || isGuestUser()) return [];
    const userPhone =
      currentUser.phone ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      localStorage.getItem('locohelp_profile_phone') ||
      '';
    const cached = getCachedPostConversations({
      userId: currentUser.uid,
      userEmail: currentUser.email,
      userPhone
    });
    return normalizeAndDedupeConversations(cached, { groupByPerson: true });
  });
  const [isLoadingAllChats, setIsLoadingAllChats] = useState(false);

  const markConversationAsReadOnServer = async (
    targetPostId?: string,
    targetConvId?: string,
    targetHelperId?: string,
    markAll = false,
    extraMergedConvIds?: string[]
  ) => {
    try {
      const activeUser = getCurrentUser();
      const myUid = activeUser?.uid || '';
      const myEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').toLowerCase();
      const myPhone =
        activeUser?.phone ||
        localStorage.getItem('locohelp_last_logged_in_phone') ||
        localStorage.getItem('locohelp_profile_phone') ||
        '';
      const nowMs = Date.now();
      const postIdToUse = targetPostId || chatId || 'all';
      const mergedIdsClean = Array.isArray(extraMergedConvIds)
        ? extraMergedConvIds.map((id) => String(id || '').trim()).filter(Boolean)
        : [];

      if (markAll) {
        const allKeys: string[] = [];
        allUserConversations.forEach((c: any) => {
          if (!c) return;
          const cId = String(c.id || c.conversationId || '').trim();
          const pId = String(c.postId || c.post_id || '').trim();
          const hId = String(c.helperId || c.helper_id || c.senderId || '').trim();
          if (cId) allKeys.push(cId);
          if (pId) allKeys.push(pId);
          if (pId && hId) {
            allKeys.push(`${pId}__${hId}`);
            allKeys.push(`conv_${pId}__${hId}`);
          }
          if (Array.isArray(c.mergedConversationIds)) {
            c.mergedConversationIds.forEach((mc: any) => {
              const s = String(mc || '').trim();
              if (s) allKeys.push(s);
            });
          }
        });
        saveLocalChatReadTimestamp(allKeys, nowMs);
        setAllUserConversations(prev => prev.map(c => ({ ...c, unreadCount: 0, unreadPosterCount: 0, unreadHelperCount: 0 })));
        setInboxConversations(prev => prev.map(c => ({ ...c, unreadCount: 0, unreadPosterCount: 0, unreadHelperCount: 0 })));
      } else {
        const keysToMark = [
          targetConvId,
          targetPostId,
          targetPostId && targetHelperId ? `${targetPostId}__${targetHelperId}` : '',
          targetPostId && targetHelperId ? `conv_${targetPostId}__${targetHelperId}` : '',
          ...mergedIdsClean
        ];
        saveLocalChatReadTimestamp(keysToMark, nowMs);
        const mergedIdsLower = new Set(mergedIdsClean.map((x) => x.toLowerCase()));
        const matchConv = (c: any) => {
          if (!c) return false;
          const cId = String(c.id || c.conversationId || '').trim().toLowerCase();
          const pId = String(c.postId || c.post_id || '').trim().toLowerCase();
          const hId = String(c.helperId || c.helper_id || c.senderId || '').trim().toLowerCase();
          if (targetConvId && cId === String(targetConvId).trim().toLowerCase()) return true;
          if (mergedIdsLower.has(cId)) return true;
          if (Array.isArray(c.mergedConversationIds) && c.mergedConversationIds.some((mc: any) => mergedIdsLower.has(String(mc || '').trim().toLowerCase()))) {
            return true;
          }
          if (targetPostId && pId === String(targetPostId).trim().toLowerCase()) {
            if (!targetHelperId || hId === String(targetHelperId).trim().toLowerCase()) return true;
          }
          return false;
        };
        setAllUserConversations(prev =>
          prev.map(c => (matchConv(c) ? { ...c, unreadCount: 0, unreadPosterCount: 0, unreadHelperCount: 0 } : c))
        );
        setInboxConversations(prev =>
          prev.map(c => (matchConv(c) ? { ...c, unreadCount: 0, unreadPosterCount: 0, unreadHelperCount: 0 } : c))
        );
      }
      window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated'));

      if (!myUid && !myEmail && !myPhone) return;
      await fetch(`/api/intents/${encodeURIComponent(postIdToUse)}/mark-read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: targetConvId,
          helperId: targetHelperId,
          userId: myUid,
          userEmail: myEmail,
          userPhone: myPhone,
          markAllForUser: markAll,
          mergedConvIds: mergedIdsClean
        })
      });
    } catch {}
  };

  const loadAllChats = async (silent = false) => {
    const activeUser = getCurrentUser();
    if (!activeUser || isGuestUser()) {
      setAllUserConversations([]);
      return;
    }
    const userPhone =
      activeUser.phone ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      localStorage.getItem('locohelp_profile_phone') ||
      '';
    const cachedNow = normalizeAndDedupeConversations(
      getCachedPostConversations({
        userId: activeUser.uid,
        userEmail: activeUser.email,
        userPhone
      }),
      { groupByPerson: true }
    );
    if (cachedNow.length > 0 && allUserConversations.length === 0) {
      setAllUserConversations(cachedNow);
    }
    if (!silent && cachedNow.length === 0 && allUserConversations.length === 0) {
      setIsLoadingAllChats(true);
    }
    try {
      const list = await fetchPostConversations({
        userId: activeUser.uid,
        userEmail: activeUser.email,
        userPhone
      });
      const finalConvs = normalizeAndDedupeConversations(list, { groupByPerson: true });
      setAllUserConversations(finalConvs);
      const totalUnread = finalConvs.reduce((sum: number, c: any) => sum + (Number(c?.unreadCount) || 0), 0);
      window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated', { detail: { unreadCount: totalUnread } }));
    } catch {
      if (!silent && cachedNow.length === 0) setAllUserConversations([]);
    } finally {
      setIsLoadingAllChats(false);
    }
  };

  useEffect(() => {
    if (!currentIntent) {
      loadAllChats(false);
      const interval = setInterval(() => {
        loadAllChats(true);
      }, 4000);
      const handleRealtimeMsg = () => {
        loadAllChats(true);
      };
      window.addEventListener('locohelp_realtime_new_response', handleRealtimeMsg);
      return () => {
        clearInterval(interval);
        window.removeEventListener('locohelp_realtime_new_response', handleRealtimeMsg);
      };
    }
  }, [currentIntent]);

  const chatId = currentIntent?.id || (currentIntent ? 'chat_community_helper' : '');

  // Determine whether the logged-in user is the Post Owner / Service Provider (User A) or a Customer / Helper (User B)
  const isPostOwner = React.useMemo(() => {
    if (typeof (currentIntent as any)?.isViewerPostOwner === 'boolean') {
      return (currentIntent as any).isViewerPostOwner;
    }
    // Check if chatId is a direct Service Expert chat (provider_chat_<helperId>) owned by the logged-in user
    if (chatId && chatId.startsWith('provider_chat_') && currentUser) {
      const targetHelperId = chatId.replace(/^provider_chat_/i, '').trim().toLowerCase();
      const myUid = String(currentUser.uid || '').trim().toLowerCase();
      const myPhone = String(currentUser.phone || localStorage.getItem('locohelp_last_logged_in_phone') || '')
        .replace(/\D/g, '')
        .slice(-10);
      const myEmail = String(currentUser.email || localStorage.getItem('locohelp_last_logged_in_email') || '')
        .trim()
        .toLowerCase();
      if (myUid && targetHelperId === myUid) return true;
      try {
        const cachedHelpers = JSON.parse(localStorage.getItem('locohelp_free_helper_profiles') || '[]');
        if (Array.isArray(cachedHelpers)) {
          const matchedHelper = cachedHelpers.find(
            (h: any) => h && String(h.id || '').trim().toLowerCase() === targetHelperId
          );
          if (matchedHelper) {
            const hUid = String(matchedHelper.userId || matchedHelper.user_id || '').trim().toLowerCase();
            const hPhone = String(matchedHelper.phone || '').replace(/\D/g, '').slice(-10);
            const hEmail = String(matchedHelper.email || '').trim().toLowerCase();
            if (
              (myUid && hUid && myUid === hUid) ||
              (myPhone && hPhone && myPhone === hPhone) ||
              (myEmail && hEmail && myEmail === hEmail)
            ) {
              return true;
            }
          }
        }
      } catch {}
    }
    if (currentIntent?.authorId || (currentIntent as any)?.authorEmail) {
      return isMessageSentByUser(
        {
          sender_id: currentIntent?.authorId || '',
          sender_email: (currentIntent as any)?.authorEmail
        },
        currentUser
      );
    }
    try {
      const myPostIds: string[] = JSON.parse(localStorage.getItem('locohelp_my_post_ids') || '[]');
      if (chatId && myPostIds.includes(chatId)) return true;
    } catch {}
    return false;
  }, [chatId, currentIntent, currentUser]);

  const [selectedReplierId, setSelectedReplierId] = useState<string | null>(() => {
    if (!isPostOwner) return null;
    const rawRep = (currentIntent as any)?.selectedReplierId || (currentIntent as any)?.helperId || null;
    if (
      rawRep &&
      currentIntent?.authorId &&
      String(rawRep).toLowerCase() === String(currentIntent.authorId).toLowerCase()
    ) {
      return null;
    }
    return rawRep;
  });
  const [selectedReplierName, setSelectedReplierName] = useState<string | null>(() =>
    isPostOwner ? ((currentIntent as any)?.selectedReplierName || null) : null
  );
  const [selectedReplierEmail, setSelectedReplierEmail] = useState<string | null>(() =>
    isPostOwner ? ((currentIntent as any)?.selectedReplierEmail || null) : null
  );
  const [selectedReplierAvatar, setSelectedReplierAvatar] = useState<string | null>(() =>
    isPostOwner ? ((currentIntent as any)?.selectedReplierAvatar || null) : null
  );

  // For Helper/Customer (User B), helperId is their own UID (never the post owner/provider's ID); for Post Owner (User A), helperId MUST be selectedReplierId
  const activeHelperId = React.useMemo(() => {
    const rawIntentHelperId = String((currentIntent as any)?.helperId || '').trim();
    const safeIntentHelperId =
      rawIntentHelperId &&
      (!currentIntent?.authorId || rawIntentHelperId.toLowerCase() !== String(currentIntent.authorId).toLowerCase())
        ? rawIntentHelperId
        : '';
    if (isPostOwner) {
      return selectedReplierId || safeIntentHelperId || '';
    }
    const myEmailFallback = String(currentUser?.email || '').trim().toLowerCase();
    const myPhoneFallback = String(currentUser?.phone || '').replace(/\D/g, '').slice(-10);
    const resolvedOwnId =
      (currentUser?.uid && currentUser.uid !== 'guest_user' ? currentUser.uid : '') ||
      (myEmailFallback ? `email_${myEmailFallback.replace(/[^a-z0-9]/g, '_')}` : '') ||
      (myPhoneFallback ? `phone_${myPhoneFallback}` : '');
    return resolvedOwnId || safeIntentHelperId || '';
  }, [isPostOwner, selectedReplierId, currentIntent, currentUser]);

  // Deterministic 1-on-1 conversation ID per (post_id, helper_id)
  const activeConversationId = React.useMemo(() => {
    const passedConvId = String((currentIntent as any)?.conversationId || '').trim();
    if (isPostOwner) {
      if (!selectedReplierId && passedConvId) {
        return passedConvId;
      }
      if (!selectedReplierId) return '';
      if (passedConvId && passedConvId.toLowerCase().endsWith(`__${String(selectedReplierId).toLowerCase()}`)) {
        return passedConvId;
      }
      return `conv_${chatId}__${String(selectedReplierId).toLowerCase()}`;
    }
    if (passedConvId) return passedConvId;
    if (activeHelperId) return `conv_${chatId}__${String(activeHelperId).toLowerCase()}`;
    return chatId;
  }, [isPostOwner, selectedReplierId, chatId, activeHelperId, (currentIntent as any)?.conversationId]);

  const isPersonMergedChat = Boolean((currentIntent as any)?.isPersonMergedChat);
  const mergedConvIdsForChat: string[] = React.useMemo(() => {
    const arr = (currentIntent as any)?.mergedConversationIds;
    return Array.isArray(arr) ? arr.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
  }, [currentIntent]);
  const mergedPostIdsForChat: string[] = React.useMemo(() => {
    const arr = (currentIntent as any)?.mergedPostIds;
    return Array.isArray(arr) ? arr.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
  }, [currentIntent]);
  const mergedPeerIdForChat = String((currentIntent as any)?.peerId || '').trim();
  const mergedPeerEmailForChat = String((currentIntent as any)?.peerEmail || '').trim().toLowerCase();
  const activeChatCacheKey = React.useMemo(() => {
    if (isPersonMergedChat) {
      const peerSlug = String(mergedPeerEmailForChat || mergedPeerIdForChat || activeConversationId || chatId || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_@.-]/g, '_');
      return peerSlug ? `locohelp_person_chat_${peerSlug}` : '';
    }
    if (activeConversationId) return `locohelp_chat_${activeConversationId}`;
    if (chatId) return `locohelp_chat_${chatId}`;
    return '';
  }, [isPersonMergedChat, mergedPeerEmailForChat, mergedPeerIdForChat, activeConversationId, chatId]);

  const [inboxConversations, setInboxConversations] = useState<any[]>([]);
  const [messages, setMessages] = useState<{
    id: string;
    text: string;
    authorId: string;
    sender_id?: string;
    user_id?: string;
    authorName?: string;
    sender_name?: string;
    senderEmail?: string;
    sender_email?: string;
    senderAvatar?: string;
    receiverId?: string;
    postId?: string;
    post_id?: string;
    postTitle?: string;
    isCollaborator?: boolean;
    type?: 'text' | 'pin' | 'attachment' | 'task_completed' | 'phone_request' | 'phone_shared';
    attachmentUrl?: string;
    attachmentType?: string;
    isRead?: boolean;
    is_read?: boolean;
    isSending?: boolean;
    sendFailed?: boolean;
    sendError?: string;
    createdAt?: string;
  }[]>([]);
  const [collaboratorId, setCollaboratorId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [showTracker, setShowTracker] = useState(false);
  const [isRatingOpen, setIsRatingOpen] = useState(false);
  const [isCompletionSummaryOpen, setIsCompletionSummaryOpen] = useState(false);
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isPostDeleteConfirmOpen, setIsPostDeleteConfirmOpen] = useState(false);
  const [isDeletingPost, setIsDeletingPost] = useState(false);
  const [rating, setRating] = useState(5);
  const [ratingComment, setRatingComment] = useState('');
  const [isTaskDone, setIsTaskDone] = useState(currentIntent?.status === 'completed');
  const [showSuccessToast, setShowSuccessToast] = useState(false);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const [zoomedImage, setZoomedImage] = useState<string | null>(null);
  const [isLoginPromptOpen, setIsLoginPromptOpen] = useState(false);

  // Direct Chat Report & User-to-User Block States
  const [isChatBlocked, setIsChatBlocked] = useState(false);
  const [blockedByMe, setBlockedByMe] = useState(false);
  const [isReportChatModalOpen, setIsReportChatModalOpen] = useState(false);
  const [reportReasonKey, setReportReasonKey] = useState(COMPLIANCE_REPORT_REASONS[0].key);
  const [reportDetails, setReportDetails] = useState('');
  const [alsoBlockUser, setAlsoBlockUser] = useState(true);
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);
  const [reportStatusBanner, setReportStatusBanner] = useState<string | null>(null);

  // Camera & Media States
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [photoCaptured, setPhotoCaptured] = useState<string | null>(null);
  const [photoCaption, setPhotoCaption] = useState('');
  const [isGalleryPreview, setIsGalleryPreview] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [isFamilyShareOpen, setIsFamilyShareOpen] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isMapModalOpen, setIsMapModalOpen] = useState(false);
  const [isSharingLiveLocation, setIsSharingLiveLocation] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fallbackCameraInputRef = useRef<HTMLInputElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const initialLoadRef = useRef(true);
  const isUserNearBottomRef = useRef(true);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);
  const [unreadNewScrollCount, setUnreadNewScrollCount] = useState(0);
  const prevMessagesLengthRef = useRef(0);
  const lastMessageIdRef = useRef<string | null>(null);
  const [isHeaderMenuOpen, setIsHeaderMenuOpen] = useState(false);
  const [isSafetyBannerDismissed, setIsSafetyBannerDismissed] = useState(false);

  // Phone Request & Instant Share States
  const [phonePromptModalOpen, setPhonePromptModalOpen] = useState(false);
  const [promptPhoneVal, setPromptPhoneVal] = useState('');
  const [promptPhoneError, setPromptPhoneError] = useState('');
  const phoneRequestSentRef = useRef(false);

  // Sync selected replier if currentIntent changes (strictly only for Post Owner)
  useEffect(() => {
    if (currentIntent && isPostOwner) {
      const rawExplicitRepId = (currentIntent as any).selectedReplierId || (currentIntent as any).helperId || null;
      const explicitRepId =
        rawExplicitRepId &&
        (!currentIntent.authorId || String(rawExplicitRepId).toLowerCase() !== String(currentIntent.authorId).toLowerCase()) &&
        !isMessageSentByUser({ sender_id: rawExplicitRepId, sender_email: (currentIntent as any).selectedReplierEmail || (currentIntent as any).helperEmail }, getCurrentUser())
          ? rawExplicitRepId
          : null;
      if (explicitRepId) {
        setSelectedReplierId(explicitRepId);
        setSelectedReplierName((currentIntent as any).selectedReplierName || (currentIntent as any).helperName || null);
        setSelectedReplierEmail((currentIntent as any).selectedReplierEmail || (currentIntent as any).helperEmail || null);
        setSelectedReplierAvatar((currentIntent as any).selectedReplierAvatar || null);
      } else {
        const preloadedRepliers = Array.isArray((currentIntent as any).repliers)
          ? (currentIntent as any).repliers
          : Array.isArray((currentIntent as any).responses)
          ? (currentIntent as any).responses
          : [];
        const firstOther = preloadedRepliers.find((r: any) => {
          const rId = String(r?.sender_id || r?.senderId || r?.helperId || r?.id || '').trim();
          const rEmail = String(r?.sender_email || r?.senderEmail || r?.helperEmail || '').trim();
          return rId && rId !== 'system' && !isMessageSentByUser({ sender_id: rId, sender_email: rEmail }, getCurrentUser());
        });
        if (firstOther) {
          const rId = String(firstOther.sender_id || firstOther.senderId || firstOther.helperId || firstOther.id || '').trim();
          setSelectedReplierId(rId);
          setSelectedReplierName(firstOther.sender_name || firstOther.senderName || firstOther.helperName || firstOther.name || 'Community Helper');
          setSelectedReplierEmail(firstOther.sender_email || firstOther.senderEmail || firstOther.helperEmail || null);
          setSelectedReplierAvatar(firstOther.sender_avatar || firstOther.senderAvatar || firstOther.helperAvatar || null);
        }
      }
    } else {
      setSelectedReplierId(null);
      setSelectedReplierName(null);
      setSelectedReplierEmail(null);
      setSelectedReplierAvatar(null);
    }
  }, [currentIntent, isPostOwner]);

  // Push history state and listen for hardware Back button when any modal is open inside ChatScreen
  const isAnyChatModalOpen = Boolean(
    isCameraOpen ||
    isMapModalOpen ||
    isReportChatModalOpen ||
    isProfileModalOpen ||
    zoomedImage ||
    isRatingOpen ||
    isLoginPromptOpen
  );
  const prevChatModalRef = useRef(false);
  useEffect(() => {
    if (isAnyChatModalOpen && !prevChatModalRef.current) {
      try {
        window.history.pushState({ locohelpScreen: 'chat', locohelpModal: true }, '');
      } catch (e) {}
    }
    prevChatModalRef.current = isAnyChatModalOpen;
  }, [isAnyChatModalOpen]);

  useEffect(() => {
    const handleCloseChatModal = (e: Event) => {
      if (zoomedImage) { e.preventDefault(); setZoomedImage(null); return; }
      if (isCameraOpen) { e.preventDefault(); stopCamera(); return; }
      if (isMapModalOpen) { e.preventDefault(); setIsMapModalOpen(false); return; }
      if (isReportChatModalOpen) { e.preventDefault(); setIsReportChatModalOpen(false); return; }
      if (isProfileModalOpen) { e.preventDefault(); setIsProfileModalOpen(false); return; }
      if (isRatingOpen) { e.preventDefault(); setIsRatingOpen(false); return; }
      if (isLoginPromptOpen) { e.preventDefault(); setIsLoginPromptOpen(false); return; }
      if (openedFromListRef.current && currentIntent && !isModal) {
        e.preventDefault();
        setCurrentIntent(null);
        onIntentChange?.(null);
        return;
      }
    };
    window.addEventListener('locohelp_close_active_modal', handleCloseChatModal);
    return () => window.removeEventListener('locohelp_close_active_modal', handleCloseChatModal);
  }, [zoomedImage, isCameraOpen, isMapModalOpen, isReportChatModalOpen, isProfileModalOpen, isRatingOpen, isLoginPromptOpen, currentIntent, isModal, onIntentChange]);

  // Load cached 1-on-1 messages or preloaded post responses when switching activeConversationId / chatId
  const prevChatIdForMessagesRef = useRef<string>('');
  useEffect(() => {
    initialLoadRef.current = true;
    isUserNearBottomRef.current = true;
    prevMessagesLengthRef.current = 0;
    lastMessageIdRef.current = null;
    setShowScrollBottomBtn(false);
    setUnreadNewScrollCount(0);

    const currentCacheScope = activeChatCacheKey || chatId;
    const isSameScope = Boolean(currentCacheScope && prevChatIdForMessagesRef.current === currentCacheScope);
    prevChatIdForMessagesRef.current = currentCacheScope;

    // Seed from preloaded responses/repliers ONLY for the Post Owner so other users never see others' replies
    const seededMap = new Map<string, any>();
    const rawPreResponses = isPostOwner && Array.isArray((currentIntent as any)?.responses) ? (currentIntent as any).responses : [];
    const rawPreRepliers = isPostOwner && Array.isArray((currentIntent as any)?.repliers) ? (currentIntent as any).repliers : [];
    rawPreResponses.forEach((m: any) => {
      const mText = String(m?.text || m?.message || m?.content || '').trim();
      const sId = String(m?.senderId || m?.sender_id || m?.authorId || '').trim();
      if (!mText || !sId || sId === 'system') return;
      const mId = String(m.id || `resp_${chatId}_${sId}_${m.createdAt || ''}`);
      seededMap.set(mId, {
        id: mId,
        text: mText,
        type: m.type || 'text',
        authorId: sId,
        sender_id: sId,
        user_id: sId,
        authorName: m.senderName || m.sender_name || m.authorName || 'Community Helper',
        sender_name: m.senderName || m.sender_name || m.authorName || 'Community Helper',
        senderEmail: m.senderEmail || m.sender_email || '',
        sender_email: m.senderEmail || m.sender_email || '',
        senderAvatar: m.senderAvatar || m.sender_avatar || '',
        createdAt: m.createdAt || m.created_at || new Date().toISOString()
      });
    });
    if (seededMap.size === 0 && rawPreRepliers.length > 0) {
      rawPreRepliers.forEach((rep: any) => {
        const mText = String(rep?.lastMessage || rep?.last_message || rep?.message || rep?.text || '').trim();
        const sId = String(rep?.senderId || rep?.sender_id || rep?.helperId || rep?.id || '').trim();
        if (!mText || !sId || sId === 'system') return;
        const mId = String(rep.id || `rep_${chatId}_${sId}`);
        seededMap.set(mId, {
          id: mId,
          text: mText,
          type: 'text',
          authorId: sId,
          sender_id: sId,
          user_id: sId,
          authorName: rep.senderName || rep.sender_name || rep.helperName || 'Community Helper',
          sender_name: rep.senderName || rep.sender_name || rep.helperName || 'Community Helper',
          senderEmail: rep.senderEmail || rep.sender_email || rep.helperEmail || '',
          sender_email: rep.senderEmail || rep.sender_email || rep.helperEmail || '',
          senderAvatar: rep.senderAvatar || rep.sender_avatar || rep.helperAvatar || '',
          createdAt: rep.lastMessageAt || rep.updatedAt || new Date().toISOString()
        });
      });
    }

    const candidateKeys: string[] = [];
    if (activeChatCacheKey) {
      candidateKeys.push(activeChatCacheKey);
    }
    if (isPersonMergedChat && activeChatCacheKey && !localStorage.getItem(activeChatCacheKey)) {
      mergedConvIdsForChat.forEach((mc) => {
        if (mc) candidateKeys.push(`locohelp_chat_${mc}`);
      });
    }

    for (const k of candidateKeys) {
      try {
        const stored = localStorage.getItem(k);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed) && parsed.length > 0) {
            parsed.forEach((m: any) => {
              if (!m || !m.id) return;
              // In single-post mode, ignore any legacy cached messages belonging to a different postId
              if (!isPersonMergedChat && chatId) {
                const mPost = String(m.postId || m.post_id || '').trim();
                if (mPost && mPost !== chatId) return;
              }
              seededMap.set(m.id, m);
            });
          }
        }
      } catch {}
    }

    const seededList = Array.from(seededMap.values()).sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
    );

    if (seededList.length > 0) {
      setMessages(prev => {
        if (!isSameScope) return seededList;
        const merged = new Map<string, any>();
        prev.forEach(m => { if (m && m.id) merged.set(m.id, m); });
        seededList.forEach(m => { if (m && m.id) merged.set(m.id, m); });
        return Array.from(merged.values()).sort(
          (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
        );
      });
    } else if (!isSameScope) {
      setMessages([]);
    }
  }, [activeChatCacheKey, activeConversationId, chatId, isPersonMergedChat]);

  // Check if either user has blocked the other in this chat
  useEffect(() => {
    const activeUser = getCurrentUser();
    const myId = activeUser?.uid || activeUser?.email || '';
    const peerTargetId = isPostOwner ? (selectedReplierId || '') : (currentIntent?.authorId || '');
    if (!peerTargetId) return;
    fetchChatBlockStatus({ chatId, userId: myId, peerId: peerTargetId }).then(status => {
      setIsChatBlocked(status.isBlocked);
      setBlockedByMe(status.blockedByMe);
    });
  }, [chatId, isPostOwner, selectedReplierId, currentIntent?.authorId]);

  const handleContainerScroll = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom < 90;
    isUserNearBottomRef.current = isNearBottom;
    if (isNearBottom) {
      setShowScrollBottomBtn(false);
      setUnreadNewScrollCount(0);
    }
  };

  const scrollToBottom = () => {
    isUserNearBottomRef.current = true;
    setShowScrollBottomBtn(false);
    setUnreadNewScrollCount(0);
    if (messagesContainerRef.current) {
      messagesContainerRef.current.scrollTo({
        top: messagesContainerRef.current.scrollHeight,
        behavior: 'smooth'
      });
    }
  };

  // Smart message scroll: auto-scroll on initial load or when near bottom; only show "New Message" button if a new message arrives while scrolled up
  useEffect(() => {
    const latestMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const latestId = latestMsg?.id || null;

    if (initialLoadRef.current || prevMessagesLengthRef.current === 0) {
      if (messages.length > 0) {
        initialLoadRef.current = false;
      }
      prevMessagesLengthRef.current = messages.length;
      lastMessageIdRef.current = latestId;
      setShowScrollBottomBtn(false);
      setUnreadNewScrollCount(0);
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
      return;
    }

    const hasNewIncomingMessage =
      messages.length > prevMessagesLengthRef.current &&
      latestId !== null &&
      latestId !== lastMessageIdRef.current &&
      latestMsg &&
      !isMessageSentByUser(latestMsg, getCurrentUser());

    prevMessagesLengthRef.current = messages.length;
    lastMessageIdRef.current = latestId;

    if (messagesContainerRef.current) {
      if (isUserNearBottomRef.current) {
        messagesContainerRef.current.scrollTo({
          top: messagesContainerRef.current.scrollHeight,
          behavior: 'smooth'
        });
        setShowScrollBottomBtn(false);
        setUnreadNewScrollCount(0);
      } else if (hasNewIncomingMessage) {
        // Only show "New Message" button when user is scrolled up AND a new incoming message actually arrived
        setShowScrollBottomBtn(true);
        setUnreadNewScrollCount(prev => prev + 1);
      }
    }
  }, [messages]);

  // Persist confirmed 1-on-1 conversation locally under its isolated cache key (never mix person-merged and single-post caches)
  useEffect(() => {
    const confirmedMsgs = messages.filter(m => m && !m.sendFailed && !m.isSending);
    if (!activeChatCacheKey || confirmedMsgs.length === 0) return;
    try {
      localStorage.setItem(activeChatCacheKey, JSON.stringify(confirmedMsgs));
    } catch (e) {}
  }, [messages, activeChatCacheKey]);

  // Real-time cross-device server sync for 1-on-1 conversation & Post Owner Inbox list
  useEffect(() => {
    let isMounted = true;
    let isSyncing = false;

    const mergeIncomingMessages = (incomingList: any[]) => {
      if (!isMounted || !Array.isArray(incomingList) || incomingList.length === 0) return;
      setMessages(prev => {
        const map = new Map<string, any>();
        prev.forEach(m => {
          if (m && m.id) map.set(m.id, m);
        });
        let changed = false;
        incomingList.forEach((m: any) => {
          if (m && m.id) {
            const existing = map.get(m.id);
            const resolvedAuthorId = String(
              m.sender_id || m.senderId || m.authorId || m.user_id || existing?.sender_id || existing?.authorId || 'peer'
            ).trim();
            const resolvedAuthorName = String(
              m.sender_name || m.senderName || m.authorName || existing?.authorName || 'Community Peer'
            ).trim();
            const resolvedEmail = String(
              m.sender_email || m.senderEmail || m.authorEmail || existing?.senderEmail || ''
            ).trim().toLowerCase();
            const resolvedAvatar = String(
              m.sender_avatar || m.senderAvatar || m.authorAvatar || existing?.senderAvatar || ''
            ).trim();
            const nextText = m.text || m.content || m.message || (existing?.text || '');
            const nextRead = Boolean(m.isRead || m.is_read || existing?.isRead || existing?.is_read);
            const resolvedPostId = String(m.postId || m.post_id || m.intentId || m.intent_id || existing?.postId || '').trim();
            const resolvedPostTitle = String(m.postTitle || existing?.postTitle || '').trim();
            if (!existing || existing.text !== nextText || Boolean(existing.isRead) !== nextRead || existing.postTitle !== resolvedPostTitle) {
              changed = true;
            }
            map.set(m.id, {
              id: m.id,
              text: nextText,
              type: m.type || existing?.type || 'text',
              authorId: resolvedAuthorId,
              sender_id: resolvedAuthorId,
              user_id: resolvedAuthorId,
              authorName: resolvedAuthorName,
              sender_name: resolvedAuthorName,
              senderEmail: resolvedEmail,
              sender_email: resolvedEmail,
              senderAvatar: resolvedAvatar,
              receiverId: m.receiverId || m.receiver_id || existing?.receiverId || undefined,
              postId: resolvedPostId || undefined,
              post_id: resolvedPostId || undefined,
              postTitle: resolvedPostTitle || undefined,
              isCollaborator: Boolean(m.isCollaborator || m.is_collaborator || existing?.isCollaborator),
              isRead: nextRead,
              is_read: nextRead,
              attachmentUrl: m.attachmentUrl || m.attachment_url || existing?.attachmentUrl || undefined,
              attachmentType: m.attachmentType || m.attachment_type || existing?.attachmentType || undefined,
              createdAt: m.createdAt || m.created_at || m.sent_at || existing?.createdAt || new Date().toISOString()
            });
          }
        });
        if (!changed && map.size === prev.length) return prev;
        const list = Array.from(map.values()) as any[];
        list.sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
        return list;
      });
    };

    let syncTickCount = 0;

    const syncChat = async (forceInbox = false) => {
      if (isSyncing) return;
      isSyncing = true;
      const currentTick = syncTickCount++;
      try {
        const activeUser = getCurrentUser();
        const myUid = activeUser?.uid || '';
        const myEmail = (activeUser?.email || '').toLowerCase();

        const myPhone = String(
          activeUser?.phone ||
          localStorage.getItem('locohelp_last_logged_in_phone') ||
          localStorage.getItem('locohelp_profile_phone') ||
          ''
        ).trim();

        let effectiveHelperId = activeHelperId;
        let effectiveConvId = activeConversationId;

        const shouldFetchInbox =
          !isPersonMergedChat &&
          (forceInbox ||
            currentTick === 0 ||
            currentTick % 3 === 0 ||
            (isPostOwner && !selectedReplierId));

        const fetchInboxPromise = shouldFetchInbox
          ? (async () => {
              try {
                const convRes = await fetch(
                  `/api/chat/conversations?postId=${encodeURIComponent(chatId)}&userId=${encodeURIComponent(myUid)}&ownerEmail=${encodeURIComponent(myEmail)}&userPhone=${encodeURIComponent(myPhone)}&_t=${Date.now()}`,
                  {
                    cache: 'no-store',
                    headers: getAuthHeaders()
                  }
                );
                if (convRes.ok) {
                  const convList = await convRes.json();
                  if (isMounted && Array.isArray(convList)) {
                    const normalizedInbox = normalizeAndDedupeConversations(convList);
                    setInboxConversations(normalizedInbox);
                    if (isPostOwner && !selectedReplierId && normalizedInbox.length > 0) {
                      const firstHelper = normalizedInbox.find(c => {
                        const hId = c?.helperId || c?.senderId || c?.helper_id;
                        const hEmail = c?.helperEmail || c?.senderEmail || '';
                        return hId && hId !== 'system' && !isMessageSentByUser({ sender_id: hId, sender_email: hEmail }, activeUser);
                      });
                      const firstHelperId = firstHelper?.helperId || firstHelper?.senderId || firstHelper?.helper_id;
                      if (firstHelper && firstHelperId) {
                        effectiveHelperId = String(firstHelperId);
                        effectiveConvId = firstHelper.id || firstHelper.conversationId || `conv_${chatId}__${String(firstHelperId).toLowerCase()}`;
                        setSelectedReplierId(firstHelperId);
                        setSelectedReplierName(firstHelper.helperName || firstHelper.senderName || 'Community Helper');
                        setSelectedReplierEmail(firstHelper.helperEmail || firstHelper.senderEmail || null);
                        setSelectedReplierAvatar(firstHelper.helperAvatar || firstHelper.senderAvatar || null);
                      }
                    }
                  }
                }
              } catch {}
            })()
          : Promise.resolve();

        // Fetch messages for this post/conversation (or full WhatsApp-style person timeline) in parallel with inbox when needed
        const initialTargetConv = effectiveConvId || chatId;
        let serverMessages: any[] = [];
        if (initialTargetConv) {
          const [, msgs] = await Promise.all([
            fetchInboxPromise,
            fetchChatMessages(initialTargetConv, {
              postId: chatId,
              helperId: effectiveHelperId || undefined,
              userId: myUid,
              userEmail: myEmail,
              ...(isPersonMergedChat
                ? {
                    mode: 'person' as const,
                    peerId: mergedPeerIdForChat || (isPostOwner ? effectiveHelperId : currentIntent?.authorId || ''),
                    peerEmail: mergedPeerEmailForChat || (isPostOwner ? selectedReplierEmail || '' : (currentIntent as any)?.authorEmail || ''),
                    mergedConvIds: mergedConvIdsForChat,
                    mergedPostIds: mergedPostIdsForChat
                  }
                : {})
            })
          ]);
          serverMessages = Array.isArray(msgs) ? msgs : [];
          // Only Post Owner (non-merged post view) falls back to loading all replies on postId when no helperId filter matches yet;
          // Repliers (!isPostOwner) and person-merged chats stay strictly isolated to their 1-on-1 conversation.
          if (!isPersonMergedChat && isPostOwner && serverMessages.length === 0 && chatId && effectiveHelperId) {
            const allPostMsgs = await fetchChatMessages(chatId, {
              postId: chatId,
              userId: myUid,
              userEmail: myEmail
            });
            if (Array.isArray(allPostMsgs) && allPostMsgs.length > 0) {
              serverMessages = allPostMsgs;
            }
          }
        } else {
          await fetchInboxPromise;
        }

        if (isMounted && Array.isArray(serverMessages) && serverMessages.length > 0) {
          if (!isPersonMergedChat && isPostOwner && !selectedReplierId) {
            const firstIncoming = serverMessages.find((m: any) => !isMessageSentByUser(m, activeUser));
            if (firstIncoming) {
              const autoHelperId = String(firstIncoming.sender_id || firstIncoming.senderId || firstIncoming.authorId || '').trim();
              if (autoHelperId && autoHelperId !== 'system') {
                setSelectedReplierId(autoHelperId);
                setSelectedReplierName(firstIncoming.sender_name || firstIncoming.senderName || firstIncoming.authorName || 'Community Helper');
                setSelectedReplierEmail(firstIncoming.sender_email || firstIncoming.senderEmail || null);
                setSelectedReplierAvatar(firstIncoming.sender_avatar || firstIncoming.senderAvatar || null);
              }
            }
          }

          mergeIncomingMessages(serverMessages);
          try {
            window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated'));
          } catch {}
        }
      } catch (e) {
      } finally {
        isSyncing = false;
      }
    };

    syncChat(true);
    const pollInterval = setInterval(() => syncChat(false), 2500);
    const unsubStream = subscribeToRealtimeStream({
      onNewResponse: (payload) => {
        if (!currentIntent) {
          loadAllChats();
          return;
        }
        const incomingPostId = String(payload?.postId || (payload as any)?.post_id || '').trim();
        const incomingConvId = String(payload?.conversationId || (payload as any)?.conversation_id || '').trim();
        const incomingSenderId = String(payload?.response?.senderId || payload?.response?.sender_id || payload?.response?.authorId || '').trim().toLowerCase();
        const incomingSenderEmail = String(payload?.response?.senderEmail || payload?.response?.sender_email || '').trim().toLowerCase();
        const incomingReceiverId = String(payload?.receiverId || payload?.response?.receiverId || payload?.response?.receiver_id || '').trim().toLowerCase();
        const incomingHelperId = String(payload?.response?.helperId || payload?.response?.helper_id || payload?.helperId || (payload as any)?.helper_id || '').trim().toLowerCase();
        const viewerIdentities = getUserIdentitySet(getCurrentUser());
        const involvesCurrentViewer = Boolean(
          (incomingConvId && activeConversationId && incomingConvId.toLowerCase() === activeConversationId.toLowerCase()) ||
          (incomingHelperId && viewerIdentities.has(incomingHelperId)) ||
          (incomingSenderId && viewerIdentities.has(incomingSenderId)) ||
          (incomingSenderEmail && viewerIdentities.has(incomingSenderEmail)) ||
          (incomingReceiverId && viewerIdentities.has(incomingReceiverId))
        );
        const matchesMergedPerson =
          isPersonMergedChat &&
          (
            (incomingPostId && mergedPostIdsForChat.includes(incomingPostId)) ||
            (incomingConvId && mergedConvIdsForChat.some((c) => c.toLowerCase() === incomingConvId.toLowerCase())) ||
            (mergedPeerIdForChat && incomingSenderId === mergedPeerIdForChat.toLowerCase()) ||
            (mergedPeerEmailForChat && incomingSenderEmail === mergedPeerEmailForChat)
          );
        const matchesChat =
          matchesMergedPerson ||
          (isPostOwner && incomingPostId && incomingPostId === chatId) ||
          (!isPostOwner && incomingPostId && incomingPostId === chatId && involvesCurrentViewer) ||
          (incomingConvId && activeConversationId && incomingConvId.toLowerCase() === activeConversationId.toLowerCase());

        if (matchesChat) {
          // 0ms Instant UI Insertion from SSE payload without extra HTTP roundtrip
          let insertedDirectly = false;
          if (payload?.response && payload.response.id) {
            const msgObj = payload.response;
            const msgHelperId = String(msgObj.helperId || msgObj.helper_id || payload.helperId || '').trim();
            const canInsertForOwner =
              isPostOwner &&
              (!activeHelperId || !msgHelperId || msgHelperId.toLowerCase() === activeHelperId.toLowerCase());
            const canInsertForHelper = !isPostOwner && involvesCurrentViewer;
            if (isPersonMergedChat || canInsertForOwner || canInsertForHelper) {
              mergeIncomingMessages([msgObj]);
              insertedDirectly = true;
            }
          }
          if (!isPersonMergedChat && isPostOwner && Array.isArray(payload?.repliers) && payload.repliers.length > 0) {
            setInboxConversations(normalizeAndDedupeConversations(payload.repliers));
          }
          if (!insertedDirectly && (isPostOwner || involvesCurrentViewer)) {
            syncChat(true);
          }
        }
      }
    });

    return () => {
      isMounted = false;
      clearInterval(pollInterval);
      unsubStream();
    };
  }, [chatId, isPostOwner, selectedReplierId, activeConversationId, activeHelperId, currentIntent, isPersonMergedChat, mergedPeerIdForChat, mergedPeerEmailForChat, mergedConvIdsForChat, mergedPostIdsForChat]);

  const handleToggleBlockPeer = async () => {
    if (isGuestUser()) {
      setIsLoginPromptOpen(true);
      return;
    }
    const activeUser = getCurrentUser();
    const myId = activeUser?.uid || activeUser?.email || 'my_user';
    const myEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const peerTargetId = isPostOwner ? (selectedReplierId || '') : (currentIntent?.authorId || chatId);
    const peerTargetName = isPostOwner ? (selectedReplierName || 'User') : ((currentIntent as any)?.authorName || 'User');

    if (isChatBlocked && blockedByMe) {
      const res = await unblockUserInChatOnServer({
        blockerId: myId,
        blockedId: peerTargetId,
        chatId
      });
      if (res.success) {
        setIsChatBlocked(false);
        setBlockedByMe(false);
        setReportStatusBanner(
          tr(
            '✅ User unblocked. You can now send messages.',
            '✅ यूज़र को अनब्लॉक कर दिया गया है। अब आप संदेश भेज सकते हैं।',
            '✅ યુઝરને અનબ્લોક કરી દેવામાં આવ્યા છે. હવે તમે મેસેજ મોકલી શકો છો.'
          )
        );
        setTimeout(() => setReportStatusBanner(null), 4000);
      }
    } else {
      const res = await blockUserInChatOnServer({
        blockerId: myId,
        blockerEmail: myEmail,
        blockedId: peerTargetId,
        blockedName: peerTargetName,
        chatId,
        reason: 'Blocked directly by user in chat'
      });
      if (res.success) {
        setIsChatBlocked(true);
        setBlockedByMe(true);
        setReportStatusBanner(
          tr(
            '🚫 User blocked. They can no longer send you messages.',
            '🚫 इस यूज़र को ब्लॉक कर दिया गया है। अब यह आपको संदेश नहीं भेज सकेगा।',
            '🚫 આ યુઝરને બ્લોક કરી દેવામાં આવ્યા છે. હવે તે તમને મેસેજ મોકલી શકશે નહીં.'
          )
        );
        setTimeout(() => setReportStatusBanner(null), 4000);
      }
    }
  };

  const handleSubmitChatReport = async () => {
    if (isGuestUser()) {
      setIsLoginPromptOpen(true);
      return;
    }
    setIsSubmittingReport(true);
    try {
      const activeUser = getCurrentUser();
      const myId = activeUser?.uid || activeUser?.email || 'my_user';
      const myEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
      const myName =
        activeUser?.displayName ||
        localStorage.getItem('locohelp_profile_name') ||
        (myEmail ? myEmail.split('@')[0] : 'Verified User');
      const peerTargetId = isPostOwner ? (selectedReplierId || '') : (currentIntent?.authorId || chatId);
      const peerTargetName = isPostOwner ? (selectedReplierName || 'Community Peer') : ((currentIntent as any)?.authorName || 'Community Peer');

      const snapshotToSave = visibleMessages.map(m => ({
        id: m.id,
        senderId: m.sender_id || m.authorId,
        senderName: m.authorName || m.sender_name || 'User',
        senderEmail: m.senderEmail || m.sender_email || '',
        receiverId: m.receiverId || '',
        text: m.text,
        type: m.type || 'text',
        attachmentUrl: m.attachmentUrl || '',
        createdAt: m.createdAt || new Date().toISOString()
      }));

      const selectedReasonObj =
        COMPLIANCE_REPORT_REASONS.find(r => r.key === reportReasonKey) || COMPLIANCE_REPORT_REASONS[0];
      const localizedReason =
        language === 'EN'
          ? selectedReasonObj.EN
          : language === 'GU'
          ? selectedReasonObj.GU
          : selectedReasonObj.HI;

      const res = await submitChatReportToServer({
        reason: `${selectedReasonObj.EN} / ${ localizedReason }`,
        details: reportDetails.trim(),
        description: reportDetails.trim(),
        reporterId: myId,
        reporterName: myName,
        reporterEmail: myEmail,
        reportedUserId: peerTargetId,
        reportedUserName: peerTargetName,
        reportedPostId: currentIntent?.id || null,
        chatId,
        chatSnapshot: snapshotToSave,
        blockUser: alsoBlockUser
      });

      if (res.success) {
        if (alsoBlockUser) {
          setIsChatBlocked(true);
          setBlockedByMe(true);
          try {
            const blockedUsers: string[] = JSON.parse(localStorage.getItem('locohelp_blocked_user_ids') || '[]');
            if (peerTargetId && !blockedUsers.includes(peerTargetId)) {
              blockedUsers.push(peerTargetId);
              localStorage.setItem('locohelp_blocked_user_ids', JSON.stringify(blockedUsers));
            }
          } catch {}
        }
        try {
          window.dispatchEvent(
            new CustomEvent('locohelp_report_submitted', {
              detail: {
                reportedUserId: peerTargetId,
                reportedPostId: currentIntent?.id || null,
                blocked: alsoBlockUser,
                autoFlaggedUser: Boolean(res.autoFlaggedUser),
                autoFlaggedPost: Boolean(res.autoFlaggedPost)
              }
            })
          );
        } catch {}
        setIsReportChatModalOpen(false);
        setReportDetails('');
        setReportStatusBanner(
          alsoBlockUser
            ? tr(
                '🛡️ Report & conversation evidence sent to Admin, and this user has been blocked.',
                '🛡️ चैट रिपोर्ट और संपूर्ण बातचीत का रिकॉर्ड एडमिन को भेज दिया गया है तथा इस यूज़र को ब्लॉक कर दिया गया है।',
                '🛡️ ચેટ રિપોર્ટ અને સંપૂર્ણ વાતચીતનો રેકોર્ડ એડમિનને મોકલી દેવામાં આવ્યો છે અને આ યુઝરને બ્લોક કરી દેવામાં આવ્યો છે.'
              )
            : tr(
                '🛡️ Report & conversation evidence sent to Admin for review.',
                '🛡️ चैट रिपोर्ट और संपूर्ण बातचीत का रिकॉर्ड एडमिन को भेज दिया गया है।',
                '🛡️ ચેટ રિપોર્ટ અને સંપૂર્ણ વાતચીતનો રેકોર્ડ એડમિનને મોકલી દેવામાં આવ્યો છે.'
              )
        );
        setTimeout(() => setReportStatusBanner(null), 6000);
      }
    } finally {
      setIsSubmittingReport(false);
    }
  };

  const handleSend = async (
    textToSend: string,
    type: 'text' | 'pin' | 'attachment' | 'task_completed' | 'phone_request' | 'phone_shared' = 'text',
    attachmentUrl?: string,
    attachmentType?: string
  ) => {
    if (isGuestUser()) {
      setIsLoginPromptOpen(true);
      return;
    }
    let resolvedReplierId = selectedReplierId;
    let resolvedReplierName = selectedReplierName;
    let resolvedReplierEmail = selectedReplierEmail;
    let resolvedReplierAvatar = selectedReplierAvatar;

    if (isPostOwner && !resolvedReplierId && distinctRepliers.length > 0) {
      const firstRep = distinctRepliers[0];
      resolvedReplierId = firstRep.id;
      resolvedReplierName = firstRep.name || 'Community Helper';
      resolvedReplierEmail = firstRep.email || null;
      resolvedReplierAvatar = firstRep.avatar || null;
      setSelectedReplierId(firstRep.id);
      setSelectedReplierName(firstRep.name || 'Community Helper');
      setSelectedReplierEmail(firstRep.email || null);
      setSelectedReplierAvatar(firstRep.avatar || null);
    }

    if (isChatBlocked) {
      setReportStatusBanner(
        tr(
          '🚫 This chat is blocked. Unblock first to send messages.',
          '🚫 यह चैट ब्लॉक है। संदेश भेजने के लिए पहले अनब्लॉक करें।',
          '🚫 આ ચેટ બ્લોક છે. મેસેજ મોકલવા માટે પહેલા અનબ્લોક કરો.'
        )
      );
      setTimeout(() => setReportStatusBanner(null), 4000);
      return;
    }
    const trimmed = sanitizeText(textToSend.trim(), 2000);
    if (!trimmed && !attachmentUrl) return;
    setInput('');

    const activeUser = getCurrentUser();
    const activeEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const activePhone = String(
      activeUser?.phone ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      localStorage.getItem('locohelp_profile_phone') ||
      ''
    ).replace(/\D/g, '').slice(-10);
    const activeUid =
      (activeUser?.uid && activeUser.uid !== 'guest_user' ? activeUser.uid : '') ||
      (activeEmail ? `email_${activeEmail.replace(/[^a-z0-9]/g, '_')}` : '') ||
      (activePhone ? `phone_${activePhone}` : '') ||
      'guest_user';

    if (activeUid === 'guest_user') {
      setIsLoginPromptOpen(true);
      return;
    }

    const activeName =
      activeUser?.displayName ||
      localStorage.getItem('locohelp_profile_name') ||
      (activeEmail ? activeEmail.split('@')[0] : 'Verified User');
    const activeAvatar = activeUser?.photoURL || localStorage.getItem('locohelp_profile_photo') || '';

    const targetReceiverId = isPostOwner
      ? String(resolvedReplierId || currentIntent?.authorId || chatId).trim()
      : String(currentIntent?.authorId || chatId).trim();
    const targetHelperId = isPostOwner
      ? String(resolvedReplierId || activeHelperId || activeUid).trim()
      : String(activeHelperId || activeUid).trim();
    const convIdToUse = activeConversationId || `conv_${chatId}__${targetHelperId.toLowerCase()}`;
    const resolvedPostOwnerId = isPostOwner
      ? (currentIntent?.authorId || activeUid)
      : (currentIntent?.authorId || targetReceiverId);
    const resolvedPostOwnerEmail = isPostOwner
      ? ((currentIntent as any)?.authorEmail || activeEmail)
      : ((currentIntent as any)?.authorEmail || '');

    const messageData: any = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      conversationId: convIdToUse,
      conversation_id: convIdToUse,
      postId: chatId,
      post_id: chatId,
      intent_id: chatId,
      postOwnerId: resolvedPostOwnerId,
      post_owner_id: resolvedPostOwnerId,
      postOwnerEmail: resolvedPostOwnerEmail,
      post_owner_email: resolvedPostOwnerEmail,
      helperId: targetHelperId,
      helper_id: targetHelperId,
      helperName: isPostOwner ? (resolvedReplierName || 'Community Helper') : activeName,
      helperEmail: isPostOwner ? (resolvedReplierEmail || '') : activeEmail,
      helperAvatar: isPostOwner ? (resolvedReplierAvatar || '') : activeAvatar,
      authorId: activeUid,
      sender_id: activeUid,
      user_id: activeUid,
      authorName: activeName,
      sender_name: activeName,
      senderEmail: activeEmail,
      sender_email: activeEmail,
      senderAvatar: activeAvatar,
      receiverId: targetReceiverId,
      receiver_id: targetReceiverId,
      text: trimmed,
      type,
      isSending: true,
      sendFailed: false,
      createdAt: new Date().toISOString()
    };

    if (attachmentUrl) messageData.attachmentUrl = attachmentUrl;
    if (attachmentType) messageData.attachmentType = attachmentType;

    // Optimistic UI update (shows subtle pending indicator until server confirms)
    setMessages(prev => [...prev, messageData]);

    // User's own message scrolls to bottom
    isUserNearBottomRef.current = true;
    setShowScrollBottomBtn(false);
    setUnreadNewScrollCount(0);
    setTimeout(() => {
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
    }, 50);

    // Store in backend PostgreSQL conversations + messages via POST /api/chat/send
    try {
      const sendRes: any = await sendChatMessage(chatId, messageData);
      if (sendRes && (sendRes.code === 'ACCOUNT_PENDING_APPROVAL' || sendRes.code === 'ACCOUNT_BLOCKED_BY_ADMIN' || sendRes.code === 'CHAT_BLOCKED' || sendRes.httpStatus === 403)) {
        setMessages(prev => prev.filter(m => m.id !== messageData.id));
        setReportStatusBanner(
          sendRes.error ||
            tr(
              '⏳ Your account is pending Admin approval. After approval, you will be able to send chat messages.',
              '⏳ आपका अकाउंट अभी एडमिन अप्रूवल के लिए पेंडिंग है। अप्रूवल के बाद आप चैट मैसेज भेज सकेंगे।',
              '⏳ તમારું એકાઉન્ટ એડમિન અપ્રૂવલ માટે પેન્ડિંગ છે. અપ્રૂવલ બાદ તમે ચેટ મેસેજ મોકલી શકશો.'
            )
        );
        setTimeout(() => setReportStatusBanner(null), 6000);
        return;
      }
      if (sendRes && (sendRes.code === 'LOGIN_REQUIRED' || sendRes.httpStatus === 401)) {
        setMessages(prev => prev.filter(m => m.id !== messageData.id));
        if (type === 'text' && trimmed) setInput(trimmed);
        setIsLoginPromptOpen(true);
        return;
      }
      if (!sendRes || sendRes.sendFailed || (typeof sendRes.httpStatus === 'number' && sendRes.httpStatus >= 400)) {
        const failReason =
          sendRes?.code === 'SYSTEM_SECURITY_BLOCK'
            ? tr(
                '⚠️ System Security Block: Your message violates our Community Guidelines.',
                '⚠️ System Security Block: आपका संदेश हमारे कम्युनिटी नियमों (Community Guidelines) के विरुद्ध है।',
                '⚠️ System Security Block: તમારો મેસેજ અમારા કોમ્યુનિટી નિયમો (Community Guidelines) ની વિરુદ્ધ છે.'
              )
            : sendRes?.error || tr(
                'Message could not be delivered. Please retry.',
                'संदेश भेजा नहीं जा सका। कृपया पुनः प्रयास करें।',
                'મેસેજ મોકલી શકાયો નથી — કૃપા કરીને ફરી પ્રયાસ કરો.'
              );
        setMessages(prev =>
          prev.map(m => (m.id === messageData.id ? { ...m, isSending: false, sendFailed: true, sendError: failReason } : m))
        );
        setReportStatusBanner(failReason.startsWith('⚠️') ? failReason : `⚠️ ${failReason}`);
        setTimeout(() => setReportStatusBanner(null), 5000);
        return;
      }

      // Confirmed saved by server
      setMessages(prev =>
        prev.map(m =>
          m.id === messageData.id
            ? { ...m, isSending: false, sendFailed: false, sendError: undefined }
            : m
        )
      );
      try {
        if (chatId) {
          const chatted: string[] = JSON.parse(localStorage.getItem('locohelp_chatted_post_ids') || '[]');
          if (!chatted.includes(chatId)) {
            chatted.push(chatId);
            localStorage.setItem('locohelp_chatted_post_ids', JSON.stringify(chatted));
            window.dispatchEvent(new CustomEvent('locohelp_chatted_posts_updated'));
          }
        }
      } catch (e) {}
    } catch (e: any) {
      const failReason = e?.message || tr(
        'Network error. Tap Retry to send.',
        'नेटवर्क त्रुटि। फिर से भेजें पर टैप करें।',
        'નેટવર્ક ખામી — કૃપા કરીને ફરી પ્રયાસ કરો.'
      );
      setMessages(prev =>
        prev.map(m => (m.id === messageData.id ? { ...m, isSending: false, sendFailed: true, sendError: failReason } : m))
      );
      setReportStatusBanner(`⚠️ ${failReason}`);
      setTimeout(() => setReportStatusBanner(null), 5000);
    }
  };

  const handleRetryMessage = async (failedMsg: any) => {
    if (!failedMsg) return;
    setMessages(prev =>
      prev.map(m => (m.id === failedMsg.id ? { ...m, isSending: true, sendFailed: false, sendError: undefined } : m))
    );
    try {
      const sendRes: any = await sendChatMessage(chatId, failedMsg);
      if (!sendRes || sendRes.sendFailed || (typeof sendRes.httpStatus === 'number' && sendRes.httpStatus >= 400)) {
        const failReason =
          sendRes?.code === 'SYSTEM_SECURITY_BLOCK'
            ? tr(
                '⚠️ System Security Block: Your message violates our Community Guidelines.',
                '⚠️ System Security Block: आपका संदेश हमारे कम्युनिटी नियमों (Community Guidelines) के विरुद्ध है।',
                '⚠️ System Security Block: તમારો મેસેજ અમારા કોમ્યુનિટી નિયમો (Community Guidelines) ની વિરુદ્ધ છે.'
              )
            : sendRes?.error || tr(
                'Message could not be delivered. Please retry.',
                'संदेश भेजा नहीं जा सका। कृपया पुनः प्रयास करें।',
                'મેસેજ મોકલી શકાયો નથી — કૃપા કરીને ફરી પ્રયાસ કરો.'
              );
        setMessages(prev =>
          prev.map(m => (m.id === failedMsg.id ? { ...m, isSending: false, sendFailed: true, sendError: failReason } : m))
        );
        setReportStatusBanner(failReason.startsWith('⚠️') ? failReason : `⚠️ ${failReason}`);
        setTimeout(() => setReportStatusBanner(null), 5000);
        return;
      }
      setMessages(prev =>
        prev.map(m => (m.id === failedMsg.id ? { ...m, isSending: false, sendFailed: false, sendError: undefined } : m))
      );
      try {
        if (chatId) {
          const chatted: string[] = JSON.parse(localStorage.getItem('locohelp_chatted_post_ids') || '[]');
          if (!chatted.includes(chatId)) {
            chatted.push(chatId);
            localStorage.setItem('locohelp_chatted_post_ids', JSON.stringify(chatted));
            window.dispatchEvent(new CustomEvent('locohelp_chatted_posts_updated'));
          }
        }
      } catch (e) {}
    } catch {
      setMessages(prev =>
        prev.map(m => (m.id === failedMsg.id ? { ...m, isSending: false, sendFailed: true } : m))
      );
    }
  };

  const handleDeleteMessage = async (msgId: string) => {
    setMessages(prev => {
      const updated = prev.filter(m => m.id !== msgId);
      try {
        if (activeChatCacheKey) {
          localStorage.setItem(activeChatCacheKey, JSON.stringify(updated));
        }
      } catch (e) {}
      return updated;
    });
    try {
      const token = localStorage.getItem('locohelp_token') || '';
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      await fetch(`/api/messages/${encodeURIComponent(msgId)}`, {
        method: 'DELETE',
        headers
      });
    } catch (e) {}
  };

  const handleCollaborateWithReplier = async (replierId: string, replierName: string) => {
    if (!chatId) return;
    try {
      const token = localStorage.getItem('locohelp_token') || '';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`/api/intents/${encodeURIComponent(chatId)}/collaborate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ helperId: replierId, helperName: replierName })
      });
      if (res.ok) {
        setCollaboratorId(replierId);
      }
    } catch (e) {}
  };

  // Auto-send phone number request message if opened with initialAction: 'request_phone'
  useEffect(() => {
    if ((currentIntent as any)?.initialAction === 'request_phone' && !phoneRequestSentRef.current) {
      phoneRequestSentRef.current = true;
      const t = setTimeout(() => {
        handleSend(
          language === 'GU'
            ? '📞 [નંબર વિનંતી] નમસ્તે, કૃપા કરીને તમારો મોબાઇલ નંબર આપવા વિનંતી જેથી હું તમારો સીધો સંપર્ક કરી શકું.'
            : language === 'HI'
            ? '📞 [नंबर अनुरोध] नमस्ते, कृपया अपना मोबाइल नंबर साझा करें ताकि मैं आपसे सीधे संपर्क कर सकूँ।'
            : '📞 [Phone Request] Hi, please share your mobile number so I can contact you directly.',
          'phone_request'
        );
      }, 500);
      return () => clearTimeout(t);
    }
  }, [currentIntent]);

  const pendingPhoneTargetMsgRef = useRef<any>(null);

  const handleApprovePhoneRequest = async (targetMsg?: any) => {
    if (targetMsg) {
      pendingPhoneTargetMsgRef.current = targetMsg;
      if (isPostOwner && targetMsg.sender_id && targetMsg.sender_id !== selectedReplierId) {
        setSelectedReplierId(targetMsg.sender_id);
        if (targetMsg.sender_name) setSelectedReplierName(targetMsg.sender_name);
        if (targetMsg.sender_email) setSelectedReplierEmail(targetMsg.sender_email);
      }
    }
    const activeUser = getCurrentUser();
    const myStoredPhone =
      activeUser?.phone ||
      localStorage.getItem('locohelp_profile_phone') ||
      localStorage.getItem('locohelp_last_logged_in_phone') ||
      '';
    const cleanDigits = String(myStoredPhone).replace(/\D/g, '').slice(-10);

    if (/^[6-9]\d{9}$/.test(cleanDigits)) {
      await handleSend(
        language === 'GU'
          ? `✅ મારો મોબાઇલ નંબર: +91 ${cleanDigits}`
          : language === 'HI'
          ? `✅ मेरा मोबाइल नंबर: +91 ${cleanDigits}`
          : `✅ My Mobile Number: +91 ${cleanDigits}`,
        'phone_shared',
        cleanDigits
      );
    } else {
      setPromptPhoneVal('');
      setPromptPhoneError('');
      setPhonePromptModalOpen(true);
    }
  };

  const handleConfirmPromptPhone = async () => {
    const digits = promptPhoneVal.replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(digits)) {
      setPromptPhoneError(
        language === 'GU'
          ? 'કૃપા કરીને માન્ય 10 આંકડાનો મોબાઇલ નંબર દાખલ કરો'
          : language === 'HI'
          ? 'कृपया 10 अंकों का मान्य मोबाइल नंबर दर्ज करें'
          : 'Please enter a valid 10-digit mobile number'
      );
      return;
    }
    try {
      localStorage.setItem('locohelp_profile_phone', digits);
      localStorage.setItem('locohelp_last_logged_in_phone', digits);
    } catch {}
    setPhonePromptModalOpen(false);
    await handleSend(
      language === 'GU'
        ? `✅ મારો મોબાઇલ નંબર: +91 ${digits}`
        : language === 'HI'
        ? `✅ मेरा मोबाइल नंबर: +91 ${digits}`
        : `✅ My Mobile Number: +91 ${digits}`,
      'phone_shared',
      digits
    );
  };

  const handleDeclinePhoneRequest = async (targetMsg?: any) => {
    await handleSend(
      language === 'GU'
        ? '🙏 માફ કરશો, હાલમાં હું મોબાઇલ નંબર શેર કરી શકતો નથી. તમે અહીં ચેટમાં જ વાતચીત કરી શકો છો.'
        : language === 'HI'
        ? '🙏 माफ़ कीजिए, अभी मैं नंबर साझा नहीं कर सकता। कृपया यहीं चैट पर बात करें।'
        : '🙏 Sorry, I cannot share my phone number right now. Please continue chatting here.',
      'text'
    );
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isGuestUser()) {
      setIsLoginPromptOpen(true);
      if (e.target) e.target.value = '';
      return;
    }
    const file = e.target.files?.[0];
    if (file) {
      const check = await validateUploadedFile(file, { allowPdf: true });
      if (!check.valid) {
        setReportStatusBanner(
          `⚠️ ${
            language === 'GU'
              ? 'માત્ર સુરક્ષિત ફોટા (JPEG, PNG, WebP) અથવા PDF ની જ મંજૂરી છે.'
              : language === 'HI'
              ? check.errorHi || 'केवल सुरक्षित इमेज (JPEG, PNG, WebP) या PDF की अनुमति है।'
              : check.error || 'Only safe images (JPEG, PNG, WebP) or PDF are allowed.'
          }`
        );
        setTimeout(() => setReportStatusBanner(null), 4500);
        if (e.target) e.target.value = '';
        return;
      }
      setCameraError('');
      setIsGalleryPreview(true);
      setPhotoCaption('');
      if (file.type.startsWith('image/')) {
        try {
          const compressed = await compressImageToWebP(file, { maxWidth: 1200, quality: 0.78, folder: 'chat_attachments' });
          setPhotoCaptured(compressed);
          setIsCameraOpen(true);
        } catch {
          const uploaded = await uploadFileToFirebaseStorage(file, 'chat_attachments', file.name);
          setPhotoCaptured(uploaded);
          setIsCameraOpen(true);
        }
      } else {
        const uploaded = await uploadFileToFirebaseStorage(file, 'chat_attachments', file.name);
        setPhotoCaptured(uploaded);
        setIsCameraOpen(true);
      }
    }
    if (e.target) e.target.value = '';
  };

  const startCamera = async () => {
    if (isGuestUser()) {
      setIsLoginPromptOpen(true);
      return;
    }
    setIsGalleryPreview(false);
    setPhotoCaption('');
    setIsCameraOpen(true);
    setPhotoCaptured(null);
    setCameraError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play().catch(() => {});
      }
    } catch (err: any) {
      setCameraError('Camera access unavailable. Please use gallery/file upload below.');
    }
  };

  const stopCamera = () => {
    if (videoRef.current && videoRef.current.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach(t => t.stop());
      videoRef.current.srcObject = null;
    }
    setIsCameraOpen(false);
    setPhotoCaptured(null);
    setPhotoCaption('');
    setIsGalleryPreview(false);
    setCameraError('');
  };

  const capturePhoto = () => {
    if (videoRef.current && canvasRef.current && videoRef.current.srcObject) {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 480;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/webp', 0.82);
        setPhotoCaptured(dataUrl);
      }
    } else {
      fallbackCameraInputRef.current?.click();
    }
  };

  const sendPhotoInChat = async () => {
    if (!photoCaptured) return;
    let imgToSend = photoCaptured;
    const captionText =
      photoCaption.trim() ||
      tr('📷 Photo shared', '📷 फोटो साझा की गई', '📷 ફોટો મોકલ્યો');
    stopCamera();
    if (imgToSend.startsWith('data:')) {
      try {
        imgToSend = await uploadFileToFirebaseStorage(
          imgToSend,
          'chat_attachments',
          `camera_${Date.now()}.webp`
        );
      } catch {}
    }
    await handleSend(captionText, 'attachment', imgToSend, 'image');
  };

  const handleShareLocationInChat = () => {
    if (isGuestUser()) {
      setIsMapModalOpen(false);
      setIsLoginPromptOpen(true);
      return;
    }
    setIsSharingLiveLocation(true);
    const sendFallbackPin = () => {
      const mapUrl = `https://www.google.com/maps?q=${encodeURIComponent(peerLocation)}`;
      handleSend(
        `${tr('📍 Shared Location:', '📍 लोकेशन साझा की गई:', '📍 લોકેશન શેર કર્યું:')} ${peerLocation} | ${mapUrl}`,
        'pin'
      );
      setIsSharingLiveLocation(false);
      setIsMapModalOpen(false);
      setReportStatusBanner(
        tr(
          '✅ Location pin sent in chat!',
          '✅ लोकेशन पिन चैट में भेज दिया गया है!',
          '✅ લોકેશન પિન ચેટમાં મોકલી દેવામાં આવ્યું છે!'
        )
      );
      setTimeout(() => setReportStatusBanner(null), 3500);
    };

    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = pos.coords.latitude.toFixed(6);
          const lng = pos.coords.longitude.toFixed(6);
          const mapUrl = `https://www.google.com/maps?q=${lat},${lng}`;
          handleSend(
            `${tr('📍 Live GPS Location', '📍 मेरी लाइव GPS लोकेशन', '📍 મારું લાઈવ GPS લોકેશન')} (${peerLocation}) | ${mapUrl}`,
            'pin'
          );
          setIsSharingLiveLocation(false);
          setIsMapModalOpen(false);
          setReportStatusBanner(
            tr(
              '✅ Live GPS location sent in chat!',
              '✅ आपकी लाइव GPS लोकेशन चैट में भेज दी गई है!',
              '✅ તમારું લાઈવ GPS લોકેશન ચેટમાં મોકલી દેવામાં આવ્યું છે!'
            )
          );
          setTimeout(() => setReportStatusBanner(null), 3500);
        },
        () => {
          sendFallbackPin();
        },
        { enableHighAccuracy: true, timeout: 4000, maximumAge: 60000 }
      );
    } else {
      sendFallbackPin();
    }
  };

  const handleDeleteAndArchiveChat = async (targetConvFromList?: any) => {
    setIsDeleting(true);
    try {
      const activeUser = getCurrentUser();
      const myUid = activeUser?.uid || '';
      const myEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').toLowerCase();
      const myPhone =
        activeUser?.phone ||
        localStorage.getItem('locohelp_last_logged_in_phone') ||
        localStorage.getItem('locohelp_profile_phone') ||
        '';

      const targetItem = targetConvFromList || chatToDeleteFromList;
      const targetConvId = targetItem
        ? String(targetItem.id || targetItem.conversationId || targetItem.postId || '')
        : String(activeConversationId || chatId || '');
      const targetPostId = targetItem
        ? String(targetItem.postId || targetItem.post_id || targetItem.id || '')
        : String(chatId || '');
      const targetHelperId = targetItem
        ? String(targetItem.helperId || targetItem.helper_id || targetItem.senderId || '')
        : String(activeHelperId || selectedReplierId || '');

      const targetMergedConvIds: string[] = Array.from(
        new Set(
          [
            ...(Array.isArray(targetItem?.mergedConversationIds) ? targetItem.mergedConversationIds : []),
            ...(!targetItem && Array.isArray((currentIntent as any)?.mergedConversationIds) ? (currentIntent as any).mergedConversationIds : []),
            targetConvId
          ]
            .map((x: any) => String(x || '').trim())
            .filter(Boolean)
        )
      );
      const targetMergedThreads: any[] = Array.isArray(targetItem?.mergedThreads)
        ? targetItem.mergedThreads
        : (!targetItem && Array.isArray((currentIntent as any)?.mergedThreads) ? (currentIntent as any).mergedThreads : []);

      const deleteKeys = [
        targetConvId,
        targetPostId && targetHelperId ? `${targetPostId}__${targetHelperId}` : '',
        targetPostId && targetHelperId ? `conv_${targetPostId}__${targetHelperId}` : '',
        !targetHelperId ? targetPostId : '',
        ...targetMergedConvIds,
        ...targetMergedThreads.flatMap((th: any) => {
          const tp = String(th?.postId || '').trim();
          const thId = String(th?.helperId || '').trim();
          return [
            String(th?.conversationId || '').trim(),
            tp && thId ? `${tp}__${thId}` : '',
            tp && thId ? `conv_${tp}__${thId}` : ''
          ];
        })
      ].filter(Boolean);

      saveLocalUserDeletedChat(deleteKeys, Date.now());

      if (targetPostId) {
        localStorage.removeItem(`locohelp_chat_${targetPostId}`);
      }
      if (targetConvId) {
        localStorage.removeItem(`locohelp_chat_${targetConvId}`);
      }
      if (activeChatCacheKey) {
        try { localStorage.removeItem(activeChatCacheKey); } catch {}
      }
      const targetPeerSlugs = [
        targetItem?.canonicalPeerEmail,
        targetItem?.canonicalPeerId,
        targetItem?.partnerEmail,
        targetItem?.partnerId,
        !targetItem ? mergedPeerEmailForChat : '',
        !targetItem ? mergedPeerIdForChat : ''
      ]
        .map((v: any) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9_@.-]/g, '_'))
        .filter(Boolean);
      targetPeerSlugs.forEach((slug) => {
        try { localStorage.removeItem(`locohelp_person_chat_${slug}`); } catch {}
      });
      targetMergedConvIds.forEach((mc) => {
        try { localStorage.removeItem(`locohelp_chat_${mc}`); } catch {}
      });

      const mergedSetLower = new Set(targetMergedConvIds.map((x) => x.toLowerCase()));

      // Immediately filter out of local conversation state for this user
      setAllUserConversations(prev =>
        prev.filter((c: any) => {
          if (!c) return false;
          const cId = String(c.id || c.conversationId || '').trim().toLowerCase();
          const pId = String(c.postId || c.post_id || '').trim().toLowerCase();
          const hId = String(c.helperId || c.helper_id || c.senderId || '').trim().toLowerCase();
          if (targetConvId && cId === targetConvId.toLowerCase()) return false;
          if (mergedSetLower.has(cId)) return false;
          if (Array.isArray(c.mergedConversationIds) && c.mergedConversationIds.some((mc: any) => mergedSetLower.has(String(mc || '').trim().toLowerCase()))) {
            return false;
          }
          if (targetPostId && pId === targetPostId.toLowerCase()) {
            if (!targetHelperId || hId === targetHelperId.toLowerCase()) return false;
          }
          return true;
        })
      );
      setInboxConversations(prev =>
        prev.filter((c: any) => {
          if (!c) return false;
          const cId = String(c.id || c.conversationId || '').trim().toLowerCase();
          const pId = String(c.postId || c.post_id || '').trim().toLowerCase();
          const hId = String(c.helperId || c.helper_id || c.senderId || '').trim().toLowerCase();
          if (targetConvId && cId === targetConvId.toLowerCase()) return false;
          if (mergedSetLower.has(cId)) return false;
          if (targetPostId && pId === targetPostId.toLowerCase()) {
            if (!targetHelperId || hId === targetHelperId.toLowerCase()) return false;
          }
          return true;
        })
      );

      if (targetConvId) {
        const token = localStorage.getItem('locohelp_token') || '';
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (myUid) headers['x-user-id'] = myUid;
        if (myEmail) headers['x-user-email'] = myEmail;
        if (myPhone) headers['x-user-phone'] = myPhone;

        const qs = new URLSearchParams();
        if (myUid) qs.set('userId', myUid);
        if (myEmail) qs.set('userEmail', myEmail);
        if (myPhone) qs.set('userPhone', myPhone);
        if (targetPostId) qs.set('postId', targetPostId);
        if (targetHelperId) qs.set('helperId', targetHelperId);
        if (targetMergedConvIds.length > 0) qs.set('mergedConvIds', targetMergedConvIds.join(','));

        await fetch(`/api/chat/conversations/${encodeURIComponent(targetConvId)}?${qs.toString()}`, {
          method: 'DELETE',
          headers
        }).catch(() => {});
      }
      window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated'));
    } catch (e) {}
    setIsDeleting(false);
    setIsDeleteConfirmOpen(false);
    const wasFromList = Boolean(targetConvFromList || chatToDeleteFromList);
    setChatToDeleteFromList(null);
    if (!wasFromList) {
      if (openedFromListRef.current && !isModal) {
        setCurrentIntent(null);
        onIntentChange?.(null);
      } else {
        onBack();
      }
    }
  };

  const submitRating = async () => {
    setIsTaskDone(true);
    setIsRatingOpen(false);
    setShowSuccessToast(true);
    markConversationAsReadOnServer(chatId, activeConversationId, activeHelperId, true);
    const completeMsg = {
      id: 'done_' + Date.now(),
      text: `🎉 Task Successfully Completed! Rating: ${'★'.repeat(rating)} (${rating}/5). +10 Karma points awarded!`,
      type: 'task_completed' as const,
      authorId: 'system',
      createdAt: new Date().toISOString()
    };
    setMessages(prev => [...prev, completeMsg]);
    setTimeout(() => {
      setShowSuccessToast(false);
      setIsCompletionSummaryOpen(true);
    }, 1200);
  };

  const resolvedPostOwnerName = [
    (currentIntent as any)?.posterName,
    (currentIntent as any)?.sellerName,
    (currentIntent as any)?.authorName,
    (currentIntent as any)?.name
  ].find(
    n =>
      typeof n === 'string' &&
      n.trim() &&
      n.trim() !== 'Post Owner' &&
      n.trim() !== 'Ramesh Sharma'
  );

  const rawSeller = isPostOwner
    ? (selectedReplierName || 'Select a Responder')
    : resolvedPostOwnerName;
  const validSeller = rawSeller && rawSeller !== 'Ramesh Sharma' ? rawSeller : null;

  const peerName = validSeller || "Community Peer";
  const peerBadge = (currentIntent as any)?.badge || "Verified Community Peer";

  const matchedConvForPeer = React.useMemo(() => {
    const targetPostId = String(currentIntent?.id || '').trim();
    const targetHelperId = String(selectedReplierId || (currentIntent as any)?.helperId || '').trim().toLowerCase();
    return inboxConversations.find((c: any) => {
      const cPostId = String(c?.postId || c?.post_id || c?.id || '').trim();
      const cHelperId = String(c?.helperId || c?.helper_id || c?.senderId || '').trim().toLowerCase();
      if (targetPostId && cPostId === targetPostId) {
        if (!targetHelperId || cHelperId === targetHelperId) return true;
      }
      return false;
    });
  }, [inboxConversations, currentIntent, selectedReplierId]);

  const rawPeerLocation = React.useMemo(() => {
    const candidates = [
      (currentIntent as any)?.peerLocation,
      isPostOwner ? matchedConvForPeer?.helperLocation : matchedConvForPeer?.posterLocation,
      matchedConvForPeer?.location,
      (currentIntent as any)?.location,
      (currentIntent as any)?.area && (currentIntent as any)?.city
        ? `${(currentIntent as any).area}, ${(currentIntent as any).city}`
        : (currentIntent as any)?.area || (currentIntent as any)?.city
    ];
    for (const c of candidates) {
      if (typeof c === 'string') {
        const cleaned = c
          .replace(/^,\s*|,\s*$|,+/g, ',')
          .replace(/,\s*,/g, ',')
          .replace(/^,\s*/, '')
          .replace(/,\s*$/, '')
          .trim();
        if (cleaned && cleaned.toLowerCase() !== 'local area' && cleaned.toLowerCase() !== 'pan-india') {
          return cleaned;
        }
      }
    }
    return '';
  }, [currentIntent, isPostOwner, matchedConvForPeer]);

  const myOwnLocationStr = React.useMemo(() => {
    const reg = getProfileRegisteredLocation();
    const saved = getSavedUserLocation();
    const loc = reg || saved;
    if (loc && (loc.taluka || loc.district)) {
      return [loc.taluka, loc.district].filter(Boolean).join(', ');
    }
    try {
      return localStorage.getItem('locohelp_profile_address') || '';
    } catch {
      return '';
    }
  }, []);

  const computedPeerDistanceKm = React.useMemo(() => {
    if (!rawPeerLocation || !myOwnLocationStr) return null;
    return calculateLocationDistanceKm(myOwnLocationStr, rawPeerLocation);
  }, [myOwnLocationStr, rawPeerLocation]);

  const peerLocation = rawPeerLocation || tr('Local Area', 'लोकल एरिया', 'સ્થાનિક વિસ્તાર');
  const peerDistance = computedPeerDistanceKm !== null
    ? computedPeerDistanceKm
    : (typeof currentIntent?.distance === 'number' && currentIntent.distance !== 0.5 ? currentIntent.distance : 0);
  const topicDesc = currentIntent?.description || (currentIntent as any)?.title || "LocoHelp Direct Broadcast & Service Inquiry";

  // Extract peer's 10-digit phone number (from intent or synthetic phone email) for Direct Call / WhatsApp
  const peerPhoneDigits = React.useMemo(() => {
    const candidates = [
      (currentIntent as any)?.phone,
      (currentIntent as any)?.authorPhone,
      selectedReplierEmail?.endsWith('@phone.locohelp.com') ? selectedReplierEmail.split('@')[0] : '',
      String((currentIntent as any)?.authorEmail || '').endsWith('@phone.locohelp.com')
        ? String((currentIntent as any)?.authorEmail || '').split('@')[0]
        : '',
      String(selectedReplierId || '').startsWith('phone_') ? String(selectedReplierId || '').replace('phone_', '') : '',
      String(currentIntent?.authorId || '').startsWith('phone_') ? String(currentIntent?.authorId || '').replace('phone_', '') : ''
    ];
    for (const c of candidates) {
      const d = String(c || '').replace(/\D/g, '').slice(-10);
      if (/^[6-9]\d{9}$/.test(d)) return d;
    }
    return '';
  }, [currentIntent, selectedReplierEmail, selectedReplierId]);

  const distinctRepliers = React.useMemo(() => {
    if (!isPostOwner) return [];
    const map = new Map<string, {
      id: string;
      name: string;
      email?: string;
      avatar?: string;
      lastMessage?: string;
      updatedAt?: string;
      count: number;
      unreadCount: number;
      isCollaborator?: boolean;
    }>();

    const preloadedList = [
      ...(Array.isArray((currentIntent as any)?.repliers) ? (currentIntent as any).repliers : []),
      ...(Array.isArray((currentIntent as any)?.responses) ? (currentIntent as any).responses : [])
    ];
    preloadedList.forEach((r: any) => {
      const hId = String(r?.sender_id || r?.senderId || r?.helperId || r?.id || '').trim();
      if (!hId || hId === 'system') return;
      const hEmail = String(r?.sender_email || r?.senderEmail || r?.helperEmail || '').trim();
      const key = (hEmail || hId).toLowerCase();
      if (!map.has(key)) {
        map.set(key, {
          id: hId,
          name: r.sender_name || r.senderName || r.helperName || r.name || 'Community Helper',
          email: hEmail,
          avatar: r.sender_avatar || r.senderAvatar || r.helperAvatar || '',
          lastMessage: r.message || r.text || r.lastMessage || 'Sent a message',
          updatedAt: r.created_at || r.createdAt || r.updatedAt || new Date().toISOString(),
          count: Number(r.count) || 1,
          unreadCount: Number(r.unreadCount) || 0,
          isCollaborator: Boolean(r.isCollaborator)
        });
      }
    });

    inboxConversations.forEach((c: any) => {
      const hId = String(c?.helperId || c?.helper_id || c?.senderId || '').trim();
      if (!hId || hId === 'system') return;
      const hEmail = String(c?.helperEmail || c?.senderEmail || '').trim();
      const key = (hEmail || hId).toLowerCase();
      map.set(key, {
        id: hId,
        name: c.helperName || c.senderName || 'Community Helper',
        email: hEmail,
        avatar: c.helperAvatar || c.senderAvatar || '',
        lastMessage: c.lastMessage || c.last_message || 'Sent a message',
        updatedAt: c.lastMessageAt || c.updatedAt || new Date().toISOString(),
        count: Number(c.count) || 1,
        unreadCount: Number(c.unreadPosterCount ?? c.unreadCount) || 0,
        isCollaborator: Boolean(c.isCollaborator)
      });
    });

    messages.forEach(m => {
      const sId = String(m.sender_id || m.authorId || '').trim();
      if (!sId || sId === 'system' || m.type === 'task_completed') return;
      const sEmail = String(m.senderEmail || m.sender_email || '').trim();
      const key = (sEmail || sId).toLowerCase();
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          id: sId,
          name: m.authorName || m.sender_name || 'Community Helper',
          email: sEmail,
          avatar: m.senderAvatar || '',
          lastMessage: m.text || 'Sent a message',
          updatedAt: m.createdAt || new Date().toISOString(),
          count: 1,
          unreadCount: 0,
          isCollaborator: Boolean(m.isCollaborator)
        });
      } else {
        existing.count += 1;
        if (m.text) existing.lastMessage = m.text;
        if (m.isCollaborator) existing.isCollaborator = true;
      }
    });
    const allList = Array.from(map.values());
    return allList.filter(item => !isMessageSentByUser({ sender_id: item.id, sender_email: item.email }, currentUser));
  }, [isPostOwner, inboxConversations, messages, currentUser, currentIntent]);

  // Auto-select the responder when Post Owner has responders and none is selected yet so replies are visible immediately
  useEffect(() => {
    if (isPostOwner && !selectedReplierId && distinctRepliers.length > 0) {
      const firstRep = distinctRepliers[0];
      if (firstRep && firstRep.id) {
        setSelectedReplierId(firstRep.id);
        setSelectedReplierName(firstRep.name || 'Community Helper');
        setSelectedReplierEmail(firstRep.email || null);
        setSelectedReplierAvatar(firstRep.avatar || null);
      }
    }
  }, [isPostOwner, selectedReplierId, distinctRepliers]);

  const visibleMessages = React.useMemo(() => {
    return messages;
  }, [messages]);

  /* -------------------------------------------------------------
   * IF NO POST/CONVERSATION IS SELECTED:
   * Render the All Conversations List View (WhatsApp-style)
   * ------------------------------------------------------------- */
  if (!currentIntent) {
    const activeUser = getCurrentUser();
    const totalUnreadConvs = allUserConversations.reduce((acc, c) => acc + (Number(c?.unreadCount || 0) > 0 ? 1 : 0), 0);

    const resolveConversationPartner = (conv: any) => {
      const myUid = String(activeUser?.uid || '').trim().toLowerCase();
      const myEmail = String(activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
      const convHelperId = String(conv.helperId || conv.helper_id || conv.senderId || '').trim();
      const convHelperEmail = String(conv.helperEmail || conv.senderEmail || '').trim().toLowerCase();
      const convPosterId = String(conv.posterId || conv.poster_id || '').trim();
      const convPosterEmail = String(conv.posterEmail || conv.poster_email || '').trim().toLowerCase();

      let isMyOwnPostId = false;
      try {
        const myPostIds: string[] = JSON.parse(localStorage.getItem('locohelp_my_post_ids') || '[]');
        const cPostId = String(conv.postId || conv.post_id || '').trim();
        if (cPostId && myPostIds.includes(cPostId)) isMyOwnPostId = true;
      } catch {}

      const isHelperMeByClient = isMessageSentByUser(
        { sender_id: convHelperId, sender_email: convHelperEmail },
        activeUser
      );
      const isPosterMeByClient =
        isMyOwnPostId ||
        isMessageSentByUser(
          { sender_id: convPosterId, sender_email: convPosterEmail },
          activeUser
        );

      let isOwner = false;
      if (typeof conv.isViewerHelper === 'boolean' && conv.isViewerHelper) {
        isOwner = false;
      } else if (typeof conv.isViewerPoster === 'boolean' && conv.isViewerPoster) {
        isOwner = true;
      } else if (isHelperMeByClient && !isPosterMeByClient) {
        isOwner = false;
      } else if (isPosterMeByClient) {
        isOwner = true;
      } else {
        isOwner = false;
      }

      const partnerName = isOwner
        ? (conv.helperName || conv.senderName || conv.partnerName || 'Community Helper')
        : (conv.posterName && conv.posterName !== 'Post Owner'
            ? conv.posterName
            : conv.partnerName && conv.partnerName !== 'Post Owner'
            ? conv.partnerName
            : convPosterEmail
            ? convPosterEmail.split('@')[0]
            : 'Post Owner');

      const partnerAvatar = isOwner
        ? (conv.helperAvatar || conv.senderAvatar || conv.partnerAvatar || '')
        : (conv.posterAvatar || conv.partnerAvatar || '');

      return {
        isOwner,
        partnerName,
        partnerAvatar,
        convHelperId,
        convHelperEmail,
        convPosterId,
        convPosterEmail,
        myUid,
        myEmail
      };
    };

    const formatWhatsAppTime = (isoTime?: string) => {
      if (!isoTime) return '';
      const d = new Date(isoTime);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      const isToday =
        d.getDate() === now.getDate() &&
        d.getMonth() === now.getMonth() &&
        d.getFullYear() === now.getFullYear();
      if (isToday) {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      const isYesterday =
        d.getDate() === yesterday.getDate() &&
        d.getMonth() === yesterday.getMonth() &&
        d.getFullYear() === yesterday.getFullYear();
      if (isYesterday) {
        return tr('Yesterday', 'कल', 'ગઈકાલે');
      }
      return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
    };

    const filteredConversations = allUserConversations.filter((conv) => {
      if (!chatSearchQuery.trim()) return true;
      const q = chatSearchQuery.trim().toLowerCase();
      const { partnerName } = resolveConversationPartner(conv);
      const postTitle = String(conv.postTitle || conv.postDescription || '').toLowerCase();
      const lastMsg = String(conv.lastMessage || conv.last_message || '').toLowerCase();
      return (
        partnerName.toLowerCase().includes(q) ||
        postTitle.includes(q) ||
        lastMsg.includes(q)
      );
    });

    return (
      <div className="flex flex-col h-full bg-white dark:bg-slate-900 relative overflow-hidden transition-colors pb-16">
        {/* WHATSAPP-STYLE TOP HEADER */}
        <div className="px-4 pt-3 pb-2.5 bg-emerald-700 dark:bg-slate-800 text-white shadow-sm z-20 sticky top-0">
          <div className="flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-2.5">
              <button
                onClick={onBack}
                className="p-1.5 -ml-1 hover:bg-white/10 rounded-full transition-colors active:scale-95 cursor-pointer"
                title={tr('Back', 'वापस जाएं', 'પાછા જાઓ')}
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <div className="flex items-center gap-2">
                <h1 className="text-base sm:text-lg font-black tracking-tight">
                  {tr('Chats', 'चैट्स (बातचीत)', 'ચેટ્સ (વાતચીત)')}
                </h1>
                {allUserConversations.length > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-white/20 text-white text-[11px] font-black">
                    {allUserConversations.length}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {totalUnreadConvs > 0 && (
                <button
                  type="button"
                  onClick={() => markConversationAsReadOnServer('all', undefined, undefined, true)}
                  className="px-2.5 py-1 rounded-xl bg-white/15 hover:bg-white/25 text-white text-[10px] font-black transition-colors cursor-pointer"
                >
                  ✓✓ {tr('Mark all read', 'सभी पढ़े गए', 'બધા વાંચ્યા')}
                </button>
              )}
              <button
                type="button"
                onClick={() => loadAllChats(false)}
                disabled={isLoadingAllChats}
                className="p-2 rounded-full hover:bg-white/10 transition-colors cursor-pointer"
                title={tr('Refresh Chats', 'चैट रिफ्रेश करें', 'ચેટ રિફ્રેશ કરો')}
              >
                <RefreshCw className={`w-4 h-4 ${isLoadingAllChats ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* WHATSAPP-STYLE SEARCH BAR */}
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={chatSearchQuery}
              onChange={(e) => setChatSearchQuery(e.target.value)}
              placeholder={tr(
                'Search name, post or message...',
                'नाम, पोस्ट या संदेश खोजें...',
                'નામ, પોસ્ટ અથવા સંદેશ શોધો...'
              )}
              className="w-full pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-900 text-slate-900 dark:text-white placeholder:text-slate-400 text-xs font-semibold focus:outline-none shadow-inner"
            />
            {chatSearchQuery && (
              <button
                type="button"
                onClick={() => setChatSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* WHATSAPP-STYLE CONVERSATION LIST BODY */}
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {isLoadingAllChats && allUserConversations.length === 0 ? (
            <div className="py-20 text-center text-xs text-slate-400 flex flex-col items-center justify-center gap-2">
              <RefreshCw className="w-6 h-6 animate-spin text-emerald-600" />
              <span>{tr('Loading chats...', 'चैट लोड हो रही हैं...', 'વાતચીત લોડ થઈ રહી છે...')}</span>
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20 px-4 text-center">
              <div className="w-16 h-16 rounded-full bg-emerald-50 dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 flex items-center justify-center text-3xl mb-3.5 shadow-inner">
                💬
              </div>
              <h3 className="text-base font-black text-slate-900 dark:text-white mb-1.5">
                {chatSearchQuery.trim()
                  ? tr('No matching chats found', 'कोई मिलती-जुलती चैट नहीं मिली', 'કોઈ મેચિંગ ચેટ મળી નથી')
                  : tr('No chats yet', 'अभी तक कोई बातचीत नहीं है', 'હજુ કોઈ વાતચીત શરૂ થઈ નથી')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-xs mb-5 leading-relaxed">
                {tr(
                  'When you chat on a post or someone replies to your post, all your conversations will appear here like WhatsApp.',
                  'जब आप किसी पोस्ट के चैट बटन से बात करेंगे या कोई आपको मैसेज करेगा, तो सभी लोगों की चैट लिस्ट यहाँ दिखेगी।',
                  'જ્યારે તમે કોઈ પોસ્ટ પર ચેટ કરશો અથવા કોઈ તમને મેસેજ કરશે, ત્યારે તમામ વાતચીતની યાદી અહીં દેખાશે.'
                )}
              </p>
              <button
                type="button"
                onClick={onBack}
                className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-md cursor-pointer active:scale-95 transition-all"
              >
                {tr('View Live Posts', 'लाइव पोस्ट देखें', 'લાઈવ પોસ્ટ્સ જુઓ')}
              </button>
            </div>
          ) : (
            <div className="max-w-3xl mx-auto">
              {filteredConversations.map((conv) => {
                const convId = conv.id || conv.conversationId;
                const {
                  isOwner,
                  partnerName,
                  partnerAvatar,
                  convHelperId,
                  convHelperEmail,
                  convPosterId,
                  convPosterEmail,
                  myEmail
                } = resolveConversationPartner(conv);

                const lastMsg = conv.lastMessage || conv.last_message || tr('Sent a message', 'संदेश भेजा', 'મેસેજ મોકલ્યો');
                const lastTime = conv.lastMessageAt || conv.last_message_at || conv.updatedAt;
                const unreadCount = Number(conv.unreadCount || 0);
                const hasUnread = unreadCount > 0;
                const postTopic = String(conv.postTitle || conv.postDescription || '').trim();

                return (
                  <div
                    key={convId}
                    onClick={() => {
                      const targetPostId = conv.postId || conv.post_id || conv.id;
                      const resolvedAuthorId = isOwner
                        ? (convPosterId || activeUser?.uid || '')
                        : (convPosterId || targetPostId);
                      const resolvedAuthorEmail = isOwner
                        ? (convPosterEmail || myEmail)
                        : convPosterEmail;
                      const resolvedHelperId = convHelperId || (!isOwner ? (activeUser?.uid || '') : '');
                      const resolvedHelperEmail = convHelperEmail || (!isOwner ? myEmail : '');

                      const mergedConvList: string[] = Array.isArray(conv.mergedConversationIds) && conv.mergedConversationIds.length > 0
                        ? conv.mergedConversationIds
                        : [convId].filter(Boolean);
                      const mergedPostList: string[] = Array.isArray(conv.mergedPostIds) && conv.mergedPostIds.length > 0
                        ? conv.mergedPostIds
                        : [targetPostId].filter(Boolean);
                      const resolvedPeerId =
                        conv.canonicalPeerId ||
                        conv.partnerId ||
                        (isOwner ? resolvedHelperId : resolvedAuthorId);
                      const resolvedPeerEmail =
                        conv.canonicalPeerEmail ||
                        conv.partnerEmail ||
                        (isOwner ? resolvedHelperEmail : resolvedAuthorEmail);

                      markConversationAsReadOnServer(targetPostId, convId, resolvedHelperId, false, mergedConvList);

                      setSelectedReplierId(resolvedHelperId || null);
                      setSelectedReplierName(partnerName);
                      setSelectedReplierEmail(isOwner ? resolvedHelperEmail : resolvedAuthorEmail);
                      setSelectedReplierAvatar(partnerAvatar || null);

                      const partnerRealLocation = (isOwner
                        ? (conv.helperLocation || conv.location)
                        : (conv.posterLocation || conv.location)) || '';

                      const nextIntent = {
                        id: targetPostId,
                        authorId: resolvedAuthorId,
                        authorEmail: resolvedAuthorEmail,
                        authorName: isOwner ? (activeUser?.displayName || 'You') : partnerName,
                        location: partnerRealLocation,
                        peerLocation: partnerRealLocation,
                        description: postTopic || lastMsg,
                        helperId: resolvedHelperId,
                        selectedReplierId: resolvedHelperId,
                        selectedReplierName: partnerName,
                        selectedReplierEmail: isOwner ? resolvedHelperEmail : resolvedAuthorEmail,
                        selectedReplierAvatar: partnerAvatar,
                        partnerAvatar,
                        conversationId: convId,
                        isViewerPostOwner: isOwner,
                        isPersonMergedChat: true,
                        peerId: resolvedPeerId,
                        peerEmail: resolvedPeerEmail,
                        mergedConversationIds: mergedConvList,
                        mergedPostIds: mergedPostList,
                        mergedThreads: Array.isArray(conv.mergedThreads) ? conv.mergedThreads : [],
                        distance: 0,
                        tags: ['#General'],
                        status: 'open',
                        createdAt: new Date().toISOString(),
                        expiresAt: new Date(Date.now() + 3600000).toISOString()
                      } as unknown as Intent;

                      openedFromListRef.current = true;
                      setCurrentIntent(nextIntent);
                      onIntentChange?.(nextIntent);
                    }}
                    className={`px-4 py-3.5 transition-colors flex items-center justify-between gap-3.5 cursor-pointer ${
                      hasUnread
                        ? 'bg-emerald-50/70 dark:bg-emerald-950/20 hover:bg-emerald-100/60 dark:hover:bg-emerald-950/30'
                        : 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    <div className="flex items-center gap-3.5 min-w-0 flex-1">
                      <div className="relative shrink-0">
                        <div className="w-12 h-12 rounded-full bg-gradient-to-tr from-emerald-600 to-teal-500 text-white font-black text-sm flex items-center justify-center overflow-hidden shadow-xs">
                          {partnerAvatar ? (
                            <img src={partnerAvatar} alt={partnerName} className="w-full h-full object-cover" />
                          ) : (
                            partnerName.slice(0, 2).toUpperCase()
                          )}
                        </div>
                        {hasUnread && (
                          <span className="absolute bottom-0 right-0 w-3.5 h-3.5 bg-emerald-500 border-2 border-white dark:border-slate-900 rounded-full shadow-xs" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className={`text-sm truncate ${hasUnread ? 'font-black text-slate-950 dark:text-white' : 'font-extrabold text-slate-900 dark:text-slate-100'}`}>
                            {partnerName}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {lastTime && (
                              <span className={`text-[11px] shrink-0 ${hasUnread ? 'font-black text-emerald-600 dark:text-emerald-400' : 'font-semibold text-slate-400 dark:text-slate-500'}`}>
                                {formatWhatsAppTime(lastTime)}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setChatToDeleteFromList(conv);
                                setIsDeleteConfirmOpen(true);
                              }}
                              className="p-1 rounded-full text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                              title={tr('Delete chat from my phone', 'मेरे फोन से चैट हटाएं', 'મારા ફોનમાંથી ચેટ ડિલીટ કરો')}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {postTopic && postTopic !== lastMsg && (
                          <p className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 truncate mb-0.5">
                            📌 {postTopic}
                          </p>
                        )}

                        <div className="flex items-center justify-between gap-2">
                          <p className={`text-xs truncate ${hasUnread ? 'font-bold text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`}>
                            {lastMsg}
                          </p>
                          {hasUnread && (
                            <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-emerald-500 text-white text-[10px] font-black flex items-center justify-center shrink-0 shadow-2xs">
                              {unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Delete Confirmation Modal inside Chat List */}
        <AnimatePresence>
          {isDeleteConfirmOpen && (
            <div
              className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs"
              style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
            >
              <div className="bg-white dark:bg-slate-800 rounded-3xl p-6 w-full max-w-sm shadow-2xl text-center border border-slate-200 dark:border-slate-700">
                <div className="w-12 h-12 rounded-2xl bg-rose-100 dark:bg-rose-950/60 text-rose-600 flex items-center justify-center mx-auto mb-3">
                  <Trash2 className="w-6 h-6" />
                </div>
                <h3 className="text-base font-black text-slate-900 dark:text-white mb-2">
                  {tr('Delete Chat for Me?', 'मेरे फोन से चैट हटाएं?', 'ચેટ ડિલીટ કરવી છે?')}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
                  {tr(
                    'This chat will only be deleted from your phone.',
                    'यह चैट केवल आपके फोन से हटेगी।',
                    'આ ચેટ ફક્ત તમારા ફોનમાંથી જ ડિલીટ થશે.'
                  )}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsDeleteConfirmOpen(false);
                      setChatToDeleteFromList(null);
                    }}
                    className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold cursor-pointer"
                  >
                    {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                  </button>
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => handleDeleteAndArchiveChat()}
                    className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-black cursor-pointer disabled:opacity-50"
                  >
                    {isDeleting ? tr('Deleting...', 'हटा रहे हैं...', 'ડિલીટ થાય છે...') : tr('Delete for Me', 'हटाएं', 'ડિલીટ કરો')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#FCFAF5] dark:bg-slate-900 relative overflow-hidden transition-colors">
      
      {/* 1. COMPACT UNATSAPP-STYLE TOP HEADER */}
      <div className="flex items-center justify-between px-3 py-2.5 bg-white dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 shadow-xs z-30 sticky top-0 gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <button 
            type="button"
            onClick={() => {
              if (openedFromListRef.current && !isModal) {
                setCurrentIntent(null);
                onIntentChange?.(null);
              } else {
                setCurrentIntent(null);
                onIntentChange?.(null);
                onBack();
              }
            }} 
            className="p-1.5 -ml-1 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors cursor-pointer shrink-0"
            title={isModal ? tr('Close Chat', 'चैट बंद करें', 'ચેટ બંધ કરો') : tr('Back', 'वापस जाएं', 'પાછા જાઓ')}
          >
            {isModal ? (
              <X className="w-5 h-5 text-slate-600 dark:text-slate-300" />
            ) : (
              <ArrowLeft className="w-5 h-5" />
            )}
          </button>

          {/* Profile Clickable Header */}
          <div 
            onClick={() => setIsProfileModalOpen(true)}
            className="flex items-center gap-2.5 cursor-pointer group min-w-0 flex-1"
          >
            <div className="relative shrink-0">
              <div className="w-9 h-9 rounded-full bg-gradient-to-tr from-emerald-600 to-teal-500 text-white font-black text-xs flex items-center justify-center shadow-xs overflow-hidden">
                {((currentIntent as any)?.partnerAvatar || selectedReplierAvatar) ? (
                  <img
                    src={(currentIntent as any)?.partnerAvatar || selectedReplierAvatar || ''}
                    alt={peerName}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  peerName[0]?.toUpperCase() || 'U'
                )}
              </div>
              {unreadNewScrollCount > 0 && (
                <span className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-emerald-500 border-2 border-white dark:border-slate-800 rounded-full"></span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white group-hover:text-indigo-600 transition-colors truncate">
                  {peerName}
                </h2>
                <UserCheck className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                {collaboratorId && selectedReplierId && collaboratorId === selectedReplierId && (
                  <span className="text-[9px] font-black px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 shrink-0">
                    🤝
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                <span
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsMapModalOpen(true);
                  }}
                  className="text-indigo-600 dark:text-indigo-400 font-bold flex items-center gap-0.5 hover:underline cursor-pointer truncate"
                  title={tr('View Location', 'लोकेशन देखें', 'લોકેશન જુઓ')}
                >
                  <MapPin className="w-2.5 h-2.5 shrink-0" />
                  <span className="truncate">
                    {peerLocation}
                    {computedPeerDistanceKm !== null
                      ? computedPeerDistanceKm === 0
                        ? ` (${tr('Same Area', 'उसी क्षेत्र में', 'તમારા જ વિસ્તારમાં')})`
                        : ` (${computedPeerDistanceKm} km)`
                      : peerDistance > 0
                        ? ` (${peerDistance} km)`
                        : ''}
                  </span>
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Right Side: Phone Request (Only if not shared yet) + Replier Switcher + Options Menu (Direct Call/WhatsApp links removed for 100% Privacy) */}
        <div className="flex items-center gap-1.5 shrink-0 relative">
          {!messages.some(m => m?.type === 'phone_shared') && !isPostOwner && (
            <button
              type="button"
              onClick={() => {
                handleSend(
                  language === 'GU'
                    ? '📞 [નંબર વિનંતી] નમસ્તે, કૃપા કરીને તમારો મોબાઇલ નંબર આપવા વિનંતી જેથી હું તમારો સીધો સંપર્ક કરી શકું.'
                    : language === 'HI'
                    ? '📞 [नंबर अनुरोध] नमस्ते, कृपया अपना मोबाइल नंबर साझा करें ताकि मैं आपसे सीधे संपर्क कर सकूँ।'
                    : '📞 [Phone Request] Hi, please share your mobile number so I can contact you directly.',
                  'phone_request'
                );
              }}
              className="px-2.5 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950/80 text-sky-700 dark:text-sky-300 border border-sky-300 dark:border-sky-700 text-[10px] sm:text-xs font-black flex items-center gap-1 shadow-2xs hover:bg-sky-100 transition-all cursor-pointer"
              title={tr('Request Phone Number', 'मोबाइल नंबर मांगें', 'મોબાઇલ નંબર વિનંતી')}
            >
              <Phone className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
              <span>{tr('Request No.', 'नंबर मांगें', 'નંબર વિનંતી')}</span>
            </button>
          )}

          {!isPersonMergedChat && isPostOwner && distinctRepliers.length > 1 && selectedReplierId && (
            <button
              type="button"
              onClick={() => setSelectedReplierId(null)}
              className="px-2 py-1 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[10px] font-black cursor-pointer hover:bg-emerald-100 transition-colors"
              title={tr('Switch Responder', 'जवाब देने वाले बदलें', 'જવાબ આપનાર બદલો')}
            >
              👥 {distinctRepliers.length}
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsHeaderMenuOpen(prev => !prev)}
            className="p-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors cursor-pointer"
            title={tr('Chat Options', 'चैट विकल्प', 'ચેટ વિકલ્પો')}
          >
            <MoreVertical className="w-5 h-5" />
          </button>

          {isHeaderMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setIsHeaderMenuOpen(false)}
              />
              <div className="absolute right-0 top-full mt-1.5 w-52 bg-white dark:bg-slate-800 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 py-1.5 z-50 text-xs font-bold overflow-hidden">
                {selectedReplierId && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsHeaderMenuOpen(false);
                      handleCollaborateWithReplier(selectedReplierId, selectedReplierName || peerName);
                    }}
                    className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/70 text-emerald-700 dark:text-emerald-300 cursor-pointer"
                  >
                    <span>🤝</span>
                    <span>
                      {collaboratorId === selectedReplierId
                        ? tr('Collaborating', 'सहयोगी चयनित', 'સહયોગી પસંદ કરેલ')
                        : tr('Collaborate', 'सहयोग करें (Collaborate)', 'સહયોગ કરો (Collaborate)')}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsHeaderMenuOpen(false);
                    setIsRatingOpen(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/70 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{tr('Mark Task Complete', 'काम पूरा हुआ (Complete)', 'કામ પૂર્ણ થયું (Complete)')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsHeaderMenuOpen(false);
                    setIsMapModalOpen(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/70 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <MapPin className="w-4 h-4 text-indigo-600 shrink-0" />
                  <span>{tr('Location & Map', 'मैप और लोकेशन', 'મેપ અને લોકેશન')}</span>
                </button>

                {isModal && onExpandFullScreen && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsHeaderMenuOpen(false);
                      onExpandFullScreen();
                    }}
                    className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/70 text-slate-700 dark:text-slate-200 cursor-pointer"
                  >
                    <span className="text-sm leading-none">⛶</span>
                    <span>{tr('Full Screen Chat', 'फुल स्क्रीन चैट', 'ફુલ સ્ક્રીન ચેટ')}</span>
                  </button>
                )}

                <div className="my-1 border-t border-slate-100 dark:border-slate-700" />

                <button
                  type="button"
                  onClick={() => {
                    setIsHeaderMenuOpen(false);
                    handleToggleBlockPeer();
                  }}
                  className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 cursor-pointer"
                >
                  <Ban className="w-4 h-4 shrink-0" />
                  <span>
                    {isChatBlocked && blockedByMe
                      ? tr('Unblock User', 'यूज़र अनब्लॉक करें', 'યુઝર અનબ્લોક કરો')
                      : tr('Block User', 'यूज़र ब्लॉक करें', 'યુઝર બ્લોક કરો')}
                  </span>
                </button>

                {isPostOwner && currentIntent?.id && !String(currentIntent.id).startsWith('provider_chat_') && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsHeaderMenuOpen(false);
                      setIsPostDeleteConfirmOpen(true);
                    }}
                    className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4 shrink-0" />
                    <span>{tr('Delete My Post', 'मेरी पोस्ट डिलीट करें', 'મારી પોસ્ટ ડિલીટ કરો')}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsHeaderMenuOpen(false);
                    setChatToDeleteFromList(null);
                    setIsDeleteConfirmOpen(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4 shrink-0" />
                  <span>{tr('Delete Chat (For Me)', 'चैट हटाएं (मेरे लिए)', 'ચેટ ડિલીટ કરો (મારા ફોનમાંથી)')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsHeaderMenuOpen(false);
                    setIsReportChatModalOpen(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-left flex items-center gap-2.5 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 cursor-pointer"
                >
                  <ShieldAlert className="w-4 h-4 shrink-0" />
                  <span>{tr('Report / Block', 'रिपोर्ट / ब्लॉक करें', 'રિપોર્ટ / બ્લોક કરો')}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Compact Very Small Safety Disclaimer Strip at Top of Chat */}
      {!isSafetyBannerDismissed && (
        <div
          style={{ fontSize: '8.5px', lineHeight: '1.2' }}
          className="px-2 py-0.5 bg-amber-50/95 dark:bg-amber-950/70 border-b border-amber-200/80 dark:border-amber-800/80 flex items-center justify-between gap-1.5 font-medium text-amber-900 dark:text-amber-200"
        >
          <span style={{ fontSize: '8.5px', lineHeight: '1.2', display: 'block' }}>
            {language === 'EN'
              ? 'LocoHelp is a free medium to connect community help and local information. We do not charge any direct money or commission for any work, service, or job. Please verify thoroughly on your own before doing any work or financial transaction with anyone.'
              : language === 'GU'
              ? 'લોકો હેલ્પ માત્ર જન સહાય અને સ્થાનિક માહિતી જોડવાનું એક નિશુલ્ક માધ્યમ છે અમે કોઈપણ કામ સર્વિસ કે નોકરી માટે કોઈની પાસેથી સીધા પૈસા કે કમિશન લેતા નથી કૃપા કરીને કોઈ પણ વ્યક્તિ સાથે કામ કે પૈસાની લેવડદેવડ કરતાં પહેલાં જાતે તેની પૂરી તપાસ કરી લો'
              : 'लोको हेल्प केवल जन सहायता और स्थानीय जानकारी जोड़ने का एक निःशुल्क माध्यम है हम किसी भी काम सर्विस या नौकरी के लिए किसी से सीधे पैसे या कमीशन नहीं लेते हैं कृपया किसी भी व्यक्ति के साथ काम या पैसों का लेनदेन करने से पहले स्वयं पूरी जांच कर लें'}
          </span>
          <button
            type="button"
            onClick={() => setIsSafetyBannerDismissed(true)}
            style={{ fontSize: '9px', lineHeight: '1' }}
            className="text-amber-700 dark:text-amber-300 hover:text-amber-950 px-1 font-bold shrink-0 cursor-pointer"
            title={tr('Dismiss', 'हटाएं', 'બંધ કરો')}
          >
            ✕
          </button>
        </div>
      )}

      {/* Report / Block Status Notification Banner */}
      {reportStatusBanner && (
        <div className="px-4 py-2 bg-rose-600 text-white text-xs font-bold flex items-center justify-between gap-2 shadow-sm">
          <span>{reportStatusBanner}</span>
          <button onClick={() => setReportStatusBanner(null)} className="text-white/80 hover:text-white cursor-pointer">✕</button>
        </div>
      )}

      {/* Success Toast */}
      <AnimatePresence>
        {showSuccessToast && (
          <motion.div 
            initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}
            className="bg-emerald-600 text-white px-4 py-2.5 mx-4 mt-2 rounded-2xl shadow-lg flex items-center justify-between text-xs font-bold z-20"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-300 animate-spin" />
              <span>Task complete! Rating & +10 Karma points successfully credited.</span>
            </div>
            <button onClick={() => setShowSuccessToast(false)} className="text-white/80 hover:text-white">✕</button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* If Post Owner has multiple responders, show a 1-tap responder switcher strip */}
      {!isPersonMergedChat && isPostOwner && distinctRepliers.length > 0 && (
        <div className="px-3 py-1.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
          <span className="text-[10px] font-black text-slate-500 dark:text-slate-400 shrink-0">
            {tr('Replies:', 'जवाब:', 'જવાબ:')}
          </span>
          {distinctRepliers.map(rep => {
            const isSelected = Boolean(selectedReplierId && selectedReplierId.toLowerCase() === rep.id.toLowerCase());
            return (
              <button
                key={rep.id}
                type="button"
                onClick={() => {
                  setSelectedReplierId(rep.id);
                  setSelectedReplierName(rep.name);
                  setSelectedReplierEmail(rep.email || null);
                  setSelectedReplierAvatar(rep.avatar || null);
                }}
                className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold flex items-center gap-1.5 shrink-0 transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-emerald-50'
                }`}
              >
                <span className="truncate max-w-[110px]">{rep.name}</span>
                {rep.unreadCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-amber-400 text-slate-950 text-[9px] font-black">
                    {rep.unreadCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* 2. MESSAGES VIEWPORT (Or Responder Selection Inbox if Post Owner hasn't picked a Helper) */}
      <div ref={messagesContainerRef} onScroll={handleContainerScroll} className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-[#F8F6F0] dark:bg-slate-950 relative">
        {/* Post Topic & Attached Photo Card (Pinned at top of conversation) */}
        {currentIntent && (
          <div className="max-w-2xl mx-auto p-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs mb-3 space-y-2">
            <div className="flex items-start justify-between gap-2.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="px-2 py-0.5 rounded-md bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 text-[10px] font-black uppercase tracking-wider">
                    📢 {language === 'GU' ? 'પોસ્ટની જરૂરિયાત' : language === 'HI' ? 'पोस्ट आवश्यकता' : 'Post Requirement'}
                  </span>
                  {currentIntent.category && (
                    <span className="px-2 py-0.5 rounded-md bg-orange-100 dark:bg-orange-950 text-orange-700 dark:text-orange-300 text-[10px] font-black">
                      {currentIntent.category}
                    </span>
                  )}
                </div>
                <p className="text-xs font-black text-slate-900 dark:text-white leading-relaxed">
                  {topicDesc}
                </p>
              </div>

              {/* Attached Photo Thumbnail (Tap to Zoom) */}
              {Boolean(
                (currentIntent as any).imageUrl ||
                (currentIntent as any).attachmentUrl ||
                (currentIntent as any).image_url ||
                (currentIntent as any).photoUrl
              ) && (
                <div
                  onClick={() =>
                    setZoomedImage(
                      (currentIntent as any).imageUrl ||
                      (currentIntent as any).attachmentUrl ||
                      (currentIntent as any).image_url ||
                      (currentIntent as any).photoUrl
                    )
                  }
                  className="relative w-16 h-16 rounded-xl overflow-hidden shrink-0 border-2 border-indigo-200 dark:border-indigo-800 shadow-xs cursor-pointer group bg-slate-100 dark:bg-slate-800"
                  title={language === 'GU' ? 'ફોટો મોટો જોવા ક્લિક કરો' : 'Tap to zoom photo'}
                >
                  <img
                    src={
                      (currentIntent as any).imageUrl ||
                      (currentIntent as any).attachmentUrl ||
                      (currentIntent as any).image_url ||
                      (currentIntent as any).photoUrl
                    }
                    alt="Post photo"
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                    loading="lazy"
                  />
                  <div className="absolute inset-x-0 bottom-0 bg-slate-950/70 text-[8px] font-black text-white text-center py-0.5">
                    🔍 {language === 'GU' ? 'જુઓ' : 'Zoom'}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {!isPersonMergedChat && isPostOwner && distinctRepliers.length > 0 && (
          <div className="max-w-md mx-auto mb-3 p-3 rounded-2xl bg-emerald-50/90 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-black text-emerald-900 dark:text-emerald-200">
                💬 {tr(
                  `Responses received on this post (${distinctRepliers.length})`,
                  `इस पोस्ट पर आए जवाब (${distinctRepliers.length})`,
                  `આ પોસ્ટ પર આવેલા જવાબો (${distinctRepliers.length})`
                )}
              </p>
            </div>
            <div className="space-y-1.5">
              {distinctRepliers.map(rep => {
                const isSelected = Boolean(selectedReplierId && String(selectedReplierId).toLowerCase() === String(rep.id).toLowerCase());
                return (
                  <div
                    key={rep.id}
                    onClick={() => {
                      setSelectedReplierId(rep.id);
                      setSelectedReplierName(rep.name);
                      setSelectedReplierEmail(rep.email || null);
                      setSelectedReplierAvatar(rep.avatar || null);
                    }}
                    className={`p-2.5 rounded-xl border cursor-pointer flex items-center justify-between gap-2.5 transition-all ${
                      isSelected
                        ? 'bg-emerald-600 text-white border-emerald-700 shadow-xs'
                        : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white border-emerald-200 dark:border-slate-700 hover:border-emerald-500'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`w-8 h-8 rounded-full font-black text-xs flex items-center justify-center shrink-0 ${
                          isSelected ? 'bg-white text-emerald-700' : 'bg-emerald-600 text-white'
                        }`}
                      >
                        {rep.name[0]?.toUpperCase() || 'U'}
                      </div>
                      <div className="min-w-0">
                        <h4 className={`text-xs font-black truncate ${isSelected ? 'text-white' : 'text-slate-900 dark:text-white'}`}>
                          {rep.name}
                        </h4>
                        <p className={`text-[11px] font-bold truncate ${isSelected ? 'text-emerald-50' : 'text-slate-600 dark:text-slate-300'}`}>
                          {rep.lastMessage || tr('Tap to view reply', 'जवाब देखने के लिए टैप करें', 'જવાબ જોવા ક્લિક કરો')}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-lg text-[10px] font-black shrink-0 ${
                        isSelected ? 'bg-white text-emerald-700' : 'bg-emerald-100 text-emerald-800'
                      }`}
                    >
                      {isSelected
                        ? tr('Active Chat', 'चैट चालू', 'ચેટ ચાલુ')
                        : tr('View Reply →', 'जवाब देखें →', 'જવાબ જુઓ →')}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {visibleMessages.length === 0 && distinctRepliers.length === 0 ? (
          <div className="py-8 max-w-md mx-auto space-y-3">
            <div className="py-10 px-4 text-center space-y-2 bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 shadow-xs">
              <div className="w-12 h-12 rounded-2xl bg-emerald-100 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400 mx-auto flex items-center justify-center text-xl">
                💬
              </div>
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                {tr('No responses yet', 'अभी तक कोई जवाब नहीं आया', 'હજુ કોઈ જવાબ આવ્યો નથી')}
              </h4>
            </div>
          </div>
        ) : null}
        {visibleMessages.map((msg, idx) => {
          const activeUser = getCurrentUser();
          const isMe = isMessageSentByUser(msg, activeUser);
          const isSystem = msg.authorId === 'system' || msg.type === 'task_completed';
          const senderDisplayName =
            msg.authorName ||
            msg.sender_name ||
            (msg.senderEmail ? msg.senderEmail.split('@')[0] : peerName) ||
            'Community Peer';

          const getMsgDateObj = (iso?: string) => {
            if (!iso) return null;
            const d = new Date(iso);
            return Number.isNaN(d.getTime()) ? null : d;
          };

          const getMsgDateKey = (iso?: string) => {
            const d = getMsgDateObj(iso);
            if (!d) return '';
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          };

          const formatDateSeparatorLabel = (iso?: string) => {
            const d = getMsgDateObj(iso);
            if (!d) return '';
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const yyyy = d.getFullYear();
            const dateStr = `${dd}/${mm}/${yyyy}`;

            const now = new Date();
            const isToday =
              d.getDate() === now.getDate() &&
              d.getMonth() === now.getMonth() &&
              d.getFullYear() === now.getFullYear();
            if (isToday) {
              return `${tr('Today', 'आज', 'આજે')} (${dateStr})`;
            }
            const yesterday = new Date(now);
            yesterday.setDate(now.getDate() - 1);
            const isYesterday =
              d.getDate() === yesterday.getDate() &&
              d.getMonth() === yesterday.getMonth() &&
              d.getFullYear() === yesterday.getFullYear();
            if (isYesterday) {
              return `${tr('Yesterday', 'कल', 'ગઈકાલે')} (${dateStr})`;
            }
            return dateStr;
          };

          const formatBubbleDateTime = (iso?: string) => {
            const d = getMsgDateObj(iso);
            if (!d) return tr('Just now', 'अभी', 'હમણાં જ');
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const yyyy = d.getFullYear();
            const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            return `${dd}/${mm}/${yyyy} • ${timeStr}`;
          };

          const currDateKey = getMsgDateKey(msg.createdAt);
          const prevDateKey = idx > 0 ? getMsgDateKey(visibleMessages[idx - 1]?.createdAt) : '';
          const showDateHeader = Boolean(currDateKey && currDateKey !== prevDateKey);
          const dateHeaderNode = showDateHeader ? (
            <div className="w-full flex justify-center my-2.5 select-none">
              <span className="px-3 py-1 rounded-full bg-slate-200/90 dark:bg-slate-800/90 text-slate-700 dark:text-slate-300 text-[10px] font-black shadow-2xs border border-slate-300/60 dark:border-slate-700">
                📅 {formatDateSeparatorLabel(msg.createdAt)}
              </span>
            </div>
          ) : null;

          // Inline Post / Item / Service Context Tag whenever the topic changes inside a WhatsApp-style person chat
          const currMsgPostId = String(msg.postId || msg.post_id || '').trim();
          const prevMsgPostId = idx > 0 ? String(visibleMessages[idx - 1]?.postId || visibleMessages[idx - 1]?.post_id || '').trim() : '';
          const currMsgPostTitle = String(msg.postTitle || '').trim();
          const shouldShowPostContextTag = Boolean(
            isPersonMergedChat &&
            currMsgPostId &&
            currMsgPostId !== 'general' &&
            currMsgPostId !== prevMsgPostId &&
            currMsgPostTitle
          );
          const contextPrefix = currMsgPostId.startsWith('used_item_chat_')
            ? tr('🛍️ Item:', '🛍️ वस्तु:', '🛍️ વસ્તુ:')
            : currMsgPostId.startsWith('provider_chat_')
            ? tr('🔧 Service:', '🔧 सर्विस:', '🔧 સર્વિસ:')
            : tr('📌 Post:', '📌 पोस्ट:', '📌 પોસ્ટ:');
          const postContextDividerNode = shouldShowPostContextTag ? (
            <div className="w-full flex justify-center my-2 select-none px-2">
              <span className="max-w-[90%] px-3 py-1 rounded-xl bg-indigo-50/95 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 text-[10px] font-extrabold shadow-2xs border border-indigo-200/80 dark:border-indigo-800/80 text-center line-clamp-2">
                {contextPrefix} {currMsgPostTitle}
              </span>
            </div>
          ) : null;

          if (isSystem) {
            return (
              <React.Fragment key={msg.id}>
                {dateHeaderNode}
                {postContextDividerNode}
                <div className="my-2 p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-center text-xs font-bold text-emerald-800 dark:text-emerald-300 shadow-xs flex items-center justify-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{msg.text}</span>
                </div>
              </React.Fragment>
            );
          }

          if (msg.type === 'pin') {
            const urlMatch = msg.text.match(/https?:\/\/[^\s]+/);
            const extractedMapUrl = urlMatch ? urlMatch[0] : `https://www.google.com/maps?q=${encodeURIComponent(peerLocation)}`;
            const cleanPinLabel = msg.text.replace(/\|\s*https?:\/\/[^\s]+/, '').trim();
            return (
              <React.Fragment key={msg.id}>
                {dateHeaderNode}
                {postContextDividerNode}
                <div className={`w-full flex ${isMe ? 'justify-end' : 'justify-start'}`}>
                  <div 
                    className={`max-w-[82%] p-3.5 rounded-2xl flex flex-col gap-2 text-xs font-bold shadow-xs ${
                      isMe
                        ? 'bg-emerald-600 text-white ml-auto rounded-tr-xs'
                        : 'bg-white dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 mr-auto rounded-tl-xs'
                    }`}
                  >
                    {!isMe && (
                      <span className="text-[10px] font-black text-emerald-600 dark:text-emerald-400">
                        {senderDisplayName}
                      </span>
                    )}
                    <div className="flex items-center gap-2">
                      <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${isMe ? 'bg-white/20 text-white' : 'bg-emerald-100 dark:bg-emerald-950 text-emerald-600'}`}>
                        <MapPin className="w-4 h-4 animate-bounce" />
                      </div>
                      <span className="leading-snug">{cleanPinLabel}</span>
                    </div>
                    <a
                      href={extractedMapUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`w-full py-2 px-3 rounded-xl text-[11px] font-black flex items-center justify-center gap-1.5 transition-colors ${
                        isMe
                          ? 'bg-white text-emerald-700 hover:bg-emerald-50'
                          : 'bg-emerald-600 text-white hover:bg-emerald-700'
                      }`}
                    >
                      <Navigation className="w-3.5 h-3.5" />
                      <span>{tr('🗺️ View Location on Google Maps', '🗺️ Google Maps पर लोकेशन देखें', '🗺️ Google Maps પર લોકેશન જુઓ')}</span>
                    </a>
                    <div className={`flex items-center justify-between gap-2 pt-1 border-t ${isMe ? 'border-white/15' : 'border-slate-100 dark:border-slate-700/60'}`}>
                      <span className={`text-[9px] font-semibold ${isMe ? 'text-emerald-100' : 'text-slate-400'}`}>
                        {formatBubbleDateTime(msg.createdAt)}
                      </span>
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          }

          if (msg.type === 'phone_request') {
            return (
              <React.Fragment key={msg.id}>
                {dateHeaderNode}
                {postContextDividerNode}
                <div className={`w-full flex ${isMe ? 'justify-end' : 'justify-start'} my-1`}>
                  {isMe ? (
                    <div className="max-w-[85%] p-3.5 rounded-2xl bg-sky-600 text-white ml-auto rounded-tr-xs shadow-md space-y-1.5">
                      <div className="flex items-center gap-1.5 font-black text-xs text-sky-100">
                        <Phone className="w-3.5 h-3.5 fill-sky-200 shrink-0" />
                        <span>
                          {language === 'GU'
                            ? 'મોબાઇલ નંબર માટે વિનંતી મોકલી છે'
                            : language === 'HI'
                            ? 'मोबाइल नंबर का अनुरोध भेजा गया'
                            : 'Phone Number Requested'}
                        </span>
                      </div>
                      <p className="text-[11px] text-sky-100 leading-snug font-medium">
                        {language === 'GU'
                          ? 'સામેવાળી વ્યક્તિ વિનંતી સ્વીકારશે એટલે તેમનો નંબર અહીં કૉલ બટન સાથે આપમેળે દેખાશે.'
                          : language === 'HI'
                          ? 'सामने वाले व्यक्ति के स्वीकार करते ही उनका नंबर यहाँ सीधे कॉल बटन के साथ दिखेगा।'
                          : 'Their direct phone number and 1-tap call button will appear here once approved.'}
                      </p>
                      <div className="pt-1 border-t border-white/15 flex items-center justify-end">
                        <span className="text-[9px] font-semibold text-sky-100">
                          {formatBubbleDateTime(msg.createdAt)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="max-w-[88%] p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/70 border-2 border-emerald-500 rounded-tl-xs shadow-md space-y-2">
                      <div className="flex items-center gap-2 text-emerald-900 dark:text-emerald-200 font-black text-xs">
                        <Phone className="w-4 h-4 text-emerald-600 animate-pulse shrink-0" />
                        <span>
                          {language === 'GU'
                            ? 'ગ્રાહકે તમારા મોબાઇલ નંબરની વિનંતી કરી છે'
                            : language === 'HI'
                            ? 'ग्राहक ने आपके मोबाइल नंबर का अनुरोध किया है'
                            : 'Client Requested Your Mobile Number'}
                        </span>
                      </div>
                      <p className="text-[11px] text-emerald-800 dark:text-emerald-300 font-medium leading-relaxed">
                        {language === 'GU'
                          ? 'ગ્રાહક તમારી સાથે સીધો સંપર્ક કરવા માંગે છે. "✓ નંબર આપો" પર ક્લિક કરતાં જ તમારો મોબાઇલ નંબર આ ચેટમાં શેર થઈ જશે.'
                          : language === 'HI'
                          ? 'ग्राहक आपसे सीधे बात करना चाहता है। "✓ नंबर दें" पर क्लिक करते ही आपका नंबर चैट में शेयर हो जाएगा।'
                          : 'Client wants to call you directly. Tap "Approve" to share your phone number in this chat.'}
                      </p>
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => handleApprovePhoneRequest(msg)}
                          className="flex-1 py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-sm active:scale-95 transition-all cursor-pointer"
                        >
                          <Check className="w-4 h-4 stroke-[3]" />
                          <span>
                            {language === 'GU'
                              ? '✓ નંબર આપો (Approve)'
                              : language === 'HI'
                              ? '✓ नंबर दें (Approve)'
                              : '✓ Approve & Share'}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeclinePhoneRequest(msg)}
                          className="py-2 px-3 rounded-xl bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 text-slate-700 dark:text-slate-200 text-xs font-bold transition-all cursor-pointer"
                        >
                          <span>{language === 'GU' ? '✕ નકારો' : language === 'HI' ? '✕ नकारें' : '✕ Decline'}</span>
                        </button>
                      </div>
                      <div className="pt-1 border-t border-emerald-200 dark:border-emerald-800/60 flex items-center justify-end">
                        <span className="text-[9px] font-semibold text-emerald-700 dark:text-emerald-400">
                          {formatBubbleDateTime(msg.createdAt)}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </React.Fragment>
            );
          }

          if (msg.type === 'phone_shared') {
            const rawPhone = String(msg.attachmentUrl || msg.text.replace(/\D/g, '').slice(-10)).replace(/\D/g, '').slice(-10);
            const displayPhone = rawPhone && /^[6-9]\d{9}$/.test(rawPhone) ? rawPhone : '';
            return (
              <React.Fragment key={msg.id}>
                {dateHeaderNode}
                {postContextDividerNode}
                <div className="w-full flex justify-center my-2">
                  <div className="w-full max-w-[88%] p-3.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-700 text-white shadow-md flex flex-col gap-2 border border-emerald-400/40">
                    <div className="flex items-center justify-between gap-2 border-b border-white/20 pb-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <ShieldCheck className="w-4 h-4 text-emerald-200 shrink-0" />
                        <span className="text-xs font-black truncate">
                          {language === 'GU'
                            ? 'વેરિફાઇડ મોબાઇલ નંબર શેર કર્યો'
                            : language === 'HI'
                            ? 'वेरिफाइड मोबाइल नंबर साझा किया गया'
                            : 'Verified Phone Number Shared'}
                        </span>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/20 font-extrabold shrink-0">
                        100% Free
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
                      <div className="font-mono text-base font-black tracking-wider text-white">
                        📞 {displayPhone ? `+91 ${displayPhone}` : msg.text}
                      </div>
                      {displayPhone && (
                        <div className="flex items-center gap-2">
                          <a
                            href={`tel:${displayPhone}`}
                            className="py-1.5 px-3 rounded-xl bg-white text-emerald-800 hover:bg-emerald-50 text-xs font-black flex items-center gap-1 shadow-sm active:scale-95 transition-all text-decoration-none"
                          >
                            <Phone className="w-3.5 h-3.5 fill-emerald-800" />
                            <span>{language === 'GU' ? 'કૉલ કરો' : language === 'HI' ? 'कॉल करें' : 'Call'}</span>
                          </a>
                          <a
                            href={`https://wa.me/91${displayPhone}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="py-1.5 px-2.5 rounded-xl bg-emerald-500/80 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1 shadow-sm active:scale-95 transition-all text-decoration-none"
                          >
                            <span>WhatsApp</span>
                          </a>
                        </div>
                      )}
                    </div>
                    <div className="pt-1 border-t border-white/15 flex items-center justify-end">
                      <span className="text-[9px] font-semibold text-emerald-100">
                        {formatBubbleDateTime(msg.createdAt)}
                      </span>
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          }

          return (
            <React.Fragment key={msg.id}>
              {dateHeaderNode}
              {postContextDividerNode}
              <div className={`w-full flex ${isMe ? 'justify-end' : 'justify-start'}`}>
                <motion.div 
                  initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
                  className={`max-w-[80%] p-3.5 rounded-2xl shadow-xs flex flex-col gap-1.5 ${
                    isMe 
                      ? 'bg-indigo-600 text-white self-end ml-auto rounded-tr-xs' 
                      : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 self-start mr-auto rounded-tl-xs'
                  }`}
                >
                  {!isMe && (
                    <div className="flex items-center gap-1.5 pb-0.5 border-b border-slate-100 dark:border-slate-700/60">
                      <span className="text-[10px] font-black text-indigo-600 dark:text-indigo-400 truncate">
                        {senderDisplayName}
                      </span>
                    </div>
                  )}
                  {Boolean(msg.attachmentUrl) && (
                    <div 
                      onClick={() => setZoomedImage(msg.attachmentUrl!)}
                      className="cursor-pointer overflow-hidden rounded-xl border border-white/20 mb-1 bg-black/10"
                    >
                      <img src={msg.attachmentUrl} alt="Chat photo" loading="lazy" decoding="async" className="w-full max-h-64 object-cover hover:scale-102 transition-transform" />
                    </div>
                  )}
                  <p className={`text-xs font-medium leading-relaxed whitespace-pre-wrap ${isMe ? 'text-white' : 'text-slate-900 dark:text-slate-100'}`}>
                    {msg.text}
                  </p>
                  <div className={`flex items-center justify-between gap-2 mt-0.5 pt-1 border-t ${isMe ? 'border-white/15' : 'border-slate-100 dark:border-slate-700/60'}`}>
                    <span className={`text-[9px] font-semibold ${isMe ? 'text-indigo-100' : 'text-slate-400'}`}>
                      {formatBubbleDateTime(msg.createdAt)}
                    </span>
                    {isMe && (
                      msg.sendFailed ? (
                        <button
                          type="button"
                          onClick={() => handleRetryMessage(msg)}
                          className="px-2 py-0.5 rounded-lg bg-rose-500 hover:bg-rose-600 text-white text-[10px] font-black flex items-center gap-1 shadow-xs cursor-pointer"
                          title={msg.sendError || 'Failed to send'}
                        >
                          <RefreshCw className="w-2.5 h-2.5" />
                          <span>{tr('Not Sent • Retry', 'नहीं गया • फिर से भेजें', 'મોકલાયો નથી • ફરી મોકલો')}</span>
                        </button>
                      ) : msg.isSending ? (
                        <span className="text-[10px] font-bold text-indigo-200" title="Sending...">⏳</span>
                      ) : (
                        <span
                          className="flex items-center text-[11px] font-extrabold leading-none tracking-tighter"
                          title={Boolean(msg.isRead || (msg as any).is_read) ? 'Read (✓✓)' : 'Sent (✓)'}
                        >
                          {Boolean(msg.isRead || (msg as any).is_read) ? (
                            <span className="text-sky-300">✓✓</span>
                          ) : (
                            <span className="text-white/80">✓</span>
                          )}
                        </span>
                      )
                    )}
                  </div>
                </motion.div>
              </div>
            </React.Fragment>
          );
        })}
        {showScrollBottomBtn && (
          <div className="sticky bottom-2 left-0 right-0 flex justify-center z-30 pointer-events-none">
            <button
              type="button"
              onClick={scrollToBottom}
              className="pointer-events-auto px-3.5 py-1.5 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-xl flex items-center gap-1.5 transition-all transform hover:scale-105 active:scale-95 cursor-pointer border border-white/20 animate-bounce"
            >
              <span>⬇️</span>
              <span>{tr('New Messages', 'नया संदेश नीचे है', 'નવો મેસેજ નીચે છે')}</span>
              {unreadNewScrollCount > 0 && (
                <span className="w-4 h-4 rounded-full bg-amber-400 text-slate-950 text-[10px] font-black flex items-center justify-center">
                  {unreadNewScrollCount}
                </span>
              )}
            </button>
          </div>
        )}
      </div>

      {/* 3. COMPACT WHATSAPP-STYLE BOTTOM INPUT BAR */}
      <div
        className="px-2.5 py-2.5 bg-white dark:bg-slate-800 border-t border-slate-200 dark:border-slate-700 shadow-lg shrink-0 z-30"
        style={{ paddingBottom: 'calc(0.65rem + env(safe-area-inset-bottom, 8px))' }}
      >
        {isPostOwner && !selectedReplierId ? (
          <div className="p-2.5 rounded-2xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-center text-xs font-bold text-slate-600 dark:text-slate-300">
            {tr(
              '🔒 Select a person from the list above to reply.',
              '🔒 जवाब देने के लिए ऊपर सूची से किसी व्यक्ति को चुनें।',
              '🔒 જવાબ આપવા માટે ઉપરની યાદીમાંથી વ્યક્તિ પસંદ કરો.'
            )}
          </div>
        ) : isChatBlocked ? (
          <div className="p-2.5 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 flex flex-col sm:flex-row items-center justify-between gap-2 text-center sm:text-left">
            <div className="flex items-center gap-2 text-xs font-extrabold text-rose-700 dark:text-rose-300">
              <Ban className="w-4 h-4 shrink-0" />
              <span>
                {blockedByMe
                  ? tr('You blocked this user.', 'आपने इस यूज़र को ब्लॉक किया है।', 'તમે આ યુઝરને બ્લોક કર્યા છે.')
                  : tr('This chat is blocked.', 'यह बातचीत ब्लॉक कर दी गई है।', 'આ વાતચીત બ્લોક કરવામાં આવી છે.')}
              </span>
            </div>
            {blockedByMe && (
              <button
                type="button"
                onClick={handleToggleBlockPeer}
                className="px-3 py-1 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black shrink-0 cursor-pointer"
              >
                {tr('Unblock', 'अनब्लॉक करें', 'અનબ્લોક કરો')}
              </button>
            )}
          </div>
        ) : (
          <form 
            onSubmit={(e) => {
              e.preventDefault();
              handleSend(input);
            }}
            className="flex items-center gap-1.5"
          >
            <input type="file" ref={imageInputRef} className="hidden" onChange={handleFileUpload} accept="image/*" />

            {/* Compact Attachment Icons (Gallery, Camera, Location) */}
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="p-2 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-slate-700 rounded-full transition-colors shrink-0 cursor-pointer"
              title={tr('Upload Photo', 'फोटो अपलोड', 'ફોટો અપલોડ')}
            >
              <ImageIcon className="w-5 h-5" />
            </button>

            <button
              type="button"
              onClick={startCamera}
              className="p-2 text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-slate-700 rounded-full transition-colors shrink-0 cursor-pointer"
              title={tr('Camera Photo', 'कैमरा फोटो', 'કેમેરા ફોટો')}
            >
              <Camera className="w-5 h-5" />
            </button>

            <button
              type="button"
              onClick={() => setIsMapModalOpen(true)}
              className="p-2 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-slate-700 rounded-full transition-colors shrink-0 cursor-pointer"
              title={tr('Share / View Location', 'मैप लोकेशन', 'મેપ લોકેશન')}
            >
              <MapPin className="w-5 h-5" />
            </button>

            <input 
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend(input);
                }
              }}
              placeholder={tr('Type a message...', 'संदेश लिखें...', 'મેસેજ લખો...')}
              className="flex-1 min-w-0 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-full px-3.5 py-2 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 outline-none focus:border-indigo-500 font-medium"
            />

            <button 
              type="submit"
              disabled={!input.trim()}
              className="p-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-full active:scale-95 transition-all shadow-sm shrink-0 flex items-center justify-center cursor-pointer"
              title={tr('Send', 'भेजें', 'મોકલો')}
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        )}
      </div>

      {/* Direct Chat Report & Block Modal */}
      <AnimatePresence>
        {isReportChatModalOpen && (
          <div
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 w-full max-w-md shadow-2xl space-y-4 max-h-[85vh] overflow-y-auto"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="p-2.5 rounded-2xl bg-rose-50 dark:bg-rose-950/70 border border-rose-200 dark:border-rose-800 text-rose-600">
                    <ShieldAlert className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                      {tr('Report Chat to Admin', 'चैट की रिपोर्ट करें (Report Chat to Admin)', 'ચેટની એડમિનને રિપોર્ટ કરો')}
                    </h3>
                    <p className="text-[11px] text-rose-600 dark:text-rose-400 font-bold">
                      {tr('Reported User:', 'रिपोर्ट किया गया यूज़र:', 'રિપોર્ટ કરેલ યુઝર:')} {peerName}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsReportChatModalOpen(false)}
                  className="p-1.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2">
                <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                  {tr('Select Reason:', 'रिपोर्ट का कारण चुनें (Select Reason):', 'રિપોર્ટનું કારણ પસંદ કરો:')}
                </label>
                {COMPLIANCE_REPORT_REASONS.map((item) => {
                  const isSelected = reportReasonKey === item.key;
                  const labelText =
                    language === 'EN' ? item.EN : language === 'GU' ? item.GU : item.HI;
                  return (
                    <label
                      key={item.key}
                      onClick={() => setReportReasonKey(item.key)}
                      className={`flex items-center justify-between p-3 rounded-2xl cursor-pointer transition-all border ${
                        isSelected
                          ? 'bg-rose-50 dark:bg-rose-950/50 border-rose-400 dark:border-rose-700 text-rose-900 dark:text-rose-200 font-extrabold'
                          : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-medium'
                      }`}
                    >
                      <span className="text-xs pr-2">{labelText}</span>
                      <input
                        type="radio"
                        name="chatReportReason"
                        checked={isSelected}
                        onChange={() => setReportReasonKey(item.key)}
                        className="accent-rose-600 shrink-0"
                      />
                    </label>
                  );
                })}
              </div>

              <textarea
                value={reportDetails}
                onChange={(e) => setReportDetails(e.target.value)}
                rows={2}
                placeholder={tr('Write additional details (Optional)...', 'अतिरिक्त विवरण लिखें (वैकल्पिक / Optional details)...', 'વધારાની વિગતો લખો (વૈકલ્પિક)...')}
                className="w-full rounded-2xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 p-3 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 outline-none focus:border-rose-500 resize-none font-medium"
              />

              <label className="flex items-center gap-2.5 p-3 rounded-2xl bg-rose-50/70 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/80 cursor-pointer">
                <input
                  type="checkbox"
                  checked={alsoBlockUser}
                  onChange={(e) => setAlsoBlockUser(e.target.checked)}
                  className="w-4 h-4 accent-rose-600 rounded"
                />
                <div className="text-xs">
                  <span className="font-black text-rose-900 dark:text-rose-200 block">
                    {tr('🚫 Also block this user', '🚫 इस यूज़र को ब्लॉक भी करें (Also block this user)', '🚫 આ યુઝરને બ્લોક પણ કરો')}
                  </span>
                  <span className="text-[10px] text-rose-700 dark:text-rose-300 font-medium">
                    {tr('Once blocked, this user will not be able to send you messages.', 'ब्लॉक करने पर यह यूज़र आपको आगे कोई संदेश नहीं भेज पाएगा।', 'બ્લોક કર્યા પછી આ યુઝર તમને આગળ કોઈ મેસેજ મોકલી શકશે નહીં.')}
                  </span>
                </div>
              </label>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setIsReportChatModalOpen(false)}
                  className="flex-1 py-3 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-extrabold cursor-pointer"
                >
                  {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                </button>
                <button
                  type="button"
                  disabled={isSubmittingReport}
                  onClick={handleSubmitChatReport}
                  className="flex-1 py-3 rounded-2xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black shadow-lg shadow-rose-600/25 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <ShieldAlert className="w-4 h-4" />
                  <span>{isSubmittingReport ? tr('Sending...', 'भेजा जा रहा है...', 'મોકલાઈ રહ્યું છે...') : tr('Submit Report', 'रिपोर्ट सबमिट करें', 'રિપોર્ટ સબમિટ કરો')}</span>
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Photo Preview & Camera Capture Modal */}
      <AnimatePresence>
        {isCameraOpen && (
          <div
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
          >
            <motion.div 
              initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }}
              className="bg-slate-900 border border-slate-700 text-white rounded-3xl p-5 w-full max-w-sm shadow-2xl flex flex-col items-center relative"
            >
              <button onClick={stopCamera} className="absolute top-4 right-4 p-2 text-slate-400 hover:text-white rounded-full bg-slate-800 cursor-pointer">
                <X className="w-5 h-5" />
              </button>

              <h3 className="text-sm font-black mb-3">
                {photoCaptured
                  ? tr('🖼️ Send Photo in Chat', '🖼️ फोटो प्रीव्यू (Send Photo in Chat)', '🖼️ ચેટમાં ફોટો મોકલો')
                  : tr('📸 Take Photo', '📸 कैमरा फोटो (Take Photo)', '📸 કેમેરા ફોટો')}
              </h3>

              <div className="relative w-full aspect-[4/3] rounded-2xl bg-black overflow-hidden border border-slate-700 mb-3 flex items-center justify-center">
                {!photoCaptured ? (
                  <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
                ) : (
                  <img src={photoCaptured} alt="Selected preview" loading="lazy" decoding="async" className="w-full h-full object-contain bg-slate-950" />
                )}

                {cameraError && !photoCaptured && !isGalleryPreview && (
                  <div className="absolute inset-0 bg-slate-900 flex flex-col items-center justify-center p-6 text-center">
                    <p className="text-xs text-slate-300 font-semibold mb-3">
                      {tr('Select photo from Camera or Gallery:', 'कैमरा या गैलरी से फोटो चुनें:', 'કેમેરા અથવા ગેલેરીમાંથી ફોટો પસંદ કરો:')}
                    </p>
                    <div className="flex flex-col gap-3 w-full max-w-[240px]">
                      <button 
                        type="button"
                        onClick={() => fallbackCameraInputRef.current?.click()}
                        className="w-full py-3.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-2xl text-xs font-black flex items-center justify-center gap-2 shadow-lg cursor-pointer active:scale-95 transition-transform"
                      >
                        {tr('📸 Open Mobile Camera', '📸 मोबाइल कैमरा खोलें', '📸 મોબાઈલ કેમેરા ખોલો')}
                      </button>
                      <button 
                        type="button"
                        onClick={() => imageInputRef.current?.click()}
                        className="w-full py-3.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-2xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer border border-slate-700 active:scale-95 transition-transform"
                      >
                        {tr('📁 Choose from Gallery', '📁 गैलरी से फोटो चुनें', '📁 ગેલેરીમાંથી ફોટો પસંદ કરો')}
                      </button>
                    </div>
                  </div>
                )}
                <input 
                  type="file" 
                  accept="image/*" 
                  capture="environment" 
                  ref={fallbackCameraInputRef} 
                  onChange={handleFileUpload} 
                  className="hidden" 
                />
              </div>

              <canvas ref={canvasRef} className="hidden" />

              {!photoCaptured ? (
                <button
                  type="button"
                  onClick={capturePhoto}
                  className="w-full py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-black rounded-2xl text-xs shadow-lg active:scale-95 cursor-pointer"
                >
                  {tr('📸 Capture Photo', '📸 फोटो क्लिक करें (Capture Photo)', '📸 ફોટો ક્લિક કરો')}
                </button>
              ) : (
                <div className="w-full space-y-2.5">
                  <input
                    type="text"
                    value={photoCaption}
                    onChange={(e) => setPhotoCaption(e.target.value)}
                    placeholder={tr('Add a caption (Optional)...', 'फोटो के साथ संदेश लिखें (वैकल्पिक / Optional caption)...', 'ફોટો સાથે સંદેશ લખો (વૈકલ્પિક)...')}
                    className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder:text-slate-400 outline-none focus:border-indigo-500"
                  />
                  <div className="flex gap-2 w-full">
                    <button
                      type="button"
                      onClick={() => {
                        if (isGalleryPreview) {
                          imageInputRef.current?.click();
                        } else {
                          setPhotoCaptured(null);
                        }
                      }}
                      className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-bold cursor-pointer"
                    >
                      {isGalleryPreview ? tr('Choose Another', 'दूसरी फोटो चुनें', 'બીજો ફોટો પસંદ કરો') : tr('Retake', 'दोबारा लें (Retake)', 'ફરીથી લો')}
                    </button>
                    <button
                      type="button"
                      onClick={sendPhotoInChat}
                      className="flex-1 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1.5 shadow-lg cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{tr('Send in Chat', 'चैट में भेजें', 'ચેટમાં મોકલો')}</span>
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Zoom Lightbox */}
      <AnimatePresence>
        {zoomedImage && (
          <div
            onClick={() => setZoomedImage(null)}
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 bg-black/90 flex items-center justify-center p-4"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
          >
            <img src={zoomedImage} alt="Zoomed" loading="lazy" decoding="async" className="max-h-[82vh] max-w-full rounded-2xl object-contain" />
          </div>
        )}
      </AnimatePresence>

      {/* Profile Modal */}
      <UserProfileModal 
        isOpen={isProfileModalOpen}
        onClose={() => setIsProfileModalOpen(false)}
        userName={peerName}
        distance={peerDistance}
        onRequestSent={() => handleSend("🔒 Requested profile details.", "text")}
      />

      {/* Delete Confirmation */}
      <AnimatePresence>
        {isDeleteConfirmOpen && (
          <div
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
          >
            <div className="bg-white dark:bg-slate-800 rounded-3xl p-6 w-full max-w-sm shadow-2xl text-center border border-slate-200 dark:border-slate-700">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 dark:bg-rose-950/60 text-rose-600 flex items-center justify-center mx-auto mb-3">
                <Trash2 className="w-6 h-6" />
              </div>
              <h3 className="text-base font-black text-slate-900 dark:text-white mb-2">
                {tr('Delete Chat for Me?', 'मेरे फोन से चैट हटाएं?', 'ચેટ ડિલીટ કરવી છે?')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
                {tr(
                  'This chat will only be deleted from your phone.',
                  'यह चैट केवल आपके फोन से हटेगी।',
                  'આ ચેટ ફક્ત તમારા ફોનમાંથી જ ડિલીટ થશે.'
                )}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsDeleteConfirmOpen(false);
                    setChatToDeleteFromList(null);
                  }}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold cursor-pointer"
                >
                  {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                </button>
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => handleDeleteAndArchiveChat()}
                  className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {isDeleting ? tr('Deleting...', 'हटा रहे हैं...', 'ડિલીટ થાય છે...') : tr('Delete for Me', 'हटाएं', 'ડિલીટ કરો')}
                </button>
              </div>
            </div>
          </div>
        )}
      </AnimatePresence>

      {/* Delete Own Post Confirmation Modal */}
      <AnimatePresence>
        {isPostDeleteConfirmOpen && currentIntent?.id && (
          <div
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5200 }}
          >
            <div className="bg-white dark:bg-slate-800 rounded-3xl p-6 w-full max-w-sm shadow-2xl text-center border border-rose-200 dark:border-rose-800">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 dark:bg-rose-950/60 text-rose-600 flex items-center justify-center mx-auto mb-3">
                <Trash2 className="w-6 h-6" />
              </div>
              <h3 className="text-base font-black text-slate-900 dark:text-white mb-2">
                {tr('Delete Broadcast Post?', 'मेरी पोस्ट डिलीट करें?', 'પોસ્ટ ડિલીટ કરવી છે?')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
                {tr(
                  'This post will be permanently deleted for everyone.',
                  'यह पोस्ट सभी लोगों के लिए हमेशा के लिए हट जाएगी।',
                  'આ પોસ્ટ બધા ફોન પરથી કાયમ માટે ડિલીટ થઈ જશે.'
                )}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={isDeletingPost}
                  onClick={() => setIsPostDeleteConfirmOpen(false)}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold cursor-pointer"
                >
                  {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                </button>
                <button
                  type="button"
                  disabled={isDeletingPost}
                  onClick={async () => {
                    if (!currentIntent?.id) return;
                    setIsDeletingPost(true);
                    const ok = await deleteIntentOnServer(currentIntent.id, currentIntent.description);
                    setIsDeletingPost(false);
                    setIsPostDeleteConfirmOpen(false);
                    if (ok) {
                      window.dispatchEvent(
                        new CustomEvent('locohelp_intents_updated', { detail: { deletedId: currentIntent.id } })
                      );
                      setCurrentIntent(null);
                      onIntentChange?.(null);
                      if (!openedFromListRef.current || isModal) {
                        onBack();
                      }
                    } else {
                      setReportStatusBanner(
                        tr(
                          'Could not delete post. Please sign in again and retry.',
                          'पोस्ट डिलीट नहीं हो सकी। कृपया दोबारा लॉगिन करें।',
                          'પોસ્ટ ડિલીટ ન થઈ શકી. કૃપા કરીને ફરી લોગિન કરીને પ્રયાસ કરો.'
                        )
                      );
                    }
                  }}
                  className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {isDeletingPost ? tr('Deleting...', 'हटा रहे हैं...', 'ડિલીટ થાય છે...') : tr('Yes, Delete', 'हाँ, हटाएं', 'હા, ડિલીટ કરો')}
                </button>
              </div>
            </div>
          </div>
        )}
      </AnimatePresence>

      {/* Interactive Map Location Modal */}
      <AnimatePresence>
        {isMapModalOpen && (
          <div
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
            style={{ position: 'fixed', top: '52px', left: 0, right: 0, bottom: 0, zIndex: 5000 }}
          >
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 15 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 w-full max-w-sm shadow-2xl flex flex-col items-center relative overflow-hidden"
            >
              <div className="w-full flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-indigo-50 dark:bg-indigo-950/80 text-indigo-600 flex items-center justify-center font-bold">
                    <MapPin className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-black text-slate-900 dark:text-white">
                      {tr('Live Map Location', 'लाइव मैप लोकेशन', 'લાઈવ મેપ લોકેશન')}
                    </h3>
                    <p className="text-[10px] text-slate-500 font-medium">
                      {tr('Verified GPS & Neighborhood Area', 'वेरिफाइड जीपीएस एवं क्षेत्र', 'વેરિફાઈડ GPS અને વિસ્તાર')}
                    </p>
                  </div>
                </div>
                <button onClick={() => setIsMapModalOpen(false)} className="p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
              </div>

              {/* Simulated Interactive Map View Box */}
              <div className="w-full aspect-video rounded-2xl bg-indigo-50 dark:bg-slate-950 border border-indigo-200 dark:border-slate-800 relative flex items-center justify-center mb-4 overflow-hidden shadow-inner">
                <div className="absolute inset-0 opacity-20 bg-[radial-gradient(#6366f1_1px,transparent_1px)] [background-size:16px_16px]"></div>
                <div className="absolute w-24 h-24 rounded-full border border-indigo-400/40 animate-ping"></div>
                <div className="absolute w-16 h-16 rounded-full border border-indigo-500/60 animate-pulse"></div>

                <div className="relative z-10 flex flex-col items-center">
                  <div className="w-10 h-10 rounded-full bg-indigo-600 text-white flex items-center justify-center shadow-lg border-2 border-white animate-bounce">
                    <MapPin className="w-5 h-5" />
                  </div>
                  <div className="px-2.5 py-1 bg-slate-900/90 text-white rounded-lg text-[10px] font-black mt-1 shadow-md border border-slate-700">
                    {peerLocation}
                  </div>
                </div>
              </div>

              <div className="w-full space-y-2 text-xs mb-4 bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-100 dark:border-slate-800">
                <div className="flex justify-between">
                  <span className="text-slate-500 font-medium">{tr('Location Name:', 'लोकेशन का नाम:', 'લોકેશનનું નામ:')}</span>
                  <span className="font-bold text-slate-900 dark:text-white">{peerLocation}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 font-medium">{tr('Distance:', 'दूरी:', 'અંતર:')}</span>
                  <span className="font-bold text-indigo-600 dark:text-indigo-400">{peerDistance} km</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 font-medium">{tr('Status:', 'स्थिति:', 'સ્થિતિ:')}</span>
                  <span className="font-bold text-emerald-600 flex items-center gap-1">🟢 {tr('Pin Verified', 'पिन वेरिफाइड', 'પિન વેરિફાઈડ')}</span>
                </div>
              </div>

              <div className="flex flex-col gap-2 w-full">
                <button
                  type="button"
                  disabled={isSharingLiveLocation}
                  onClick={handleShareLocationInChat}
                  className="w-full py-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-black rounded-xl text-xs shadow-md transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <MapPin className="w-4 h-4" />
                  <span>{isSharingLiveLocation ? tr('Sharing Location...', 'लोकेशन भेजी जा रही है...', 'લોકેશન મોકલાઈ રહ્યું છે...') : tr('📍 Share Location in Chat', '📍 चैट में अपनी लोकेशन भेजें', '📍 ચેટમાં તમારું લોકેશન મોકલો')}</span>
                </button>
                <a 
                  href={`https://www.google.com/maps?q=${encodeURIComponent(peerLocation)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-black rounded-xl text-xs shadow-md transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Navigation className="w-4 h-4" /> {tr('🗺️ Open in Google Maps', '🗺️ Google Maps में खोलें', '🗺️ Google Maps માં ખોલો')}
                </a>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Phone Number Confirmation Modal for Helper */}
      <AnimatePresence>
        {phonePromptModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs"
            onClick={() => setPhonePromptModalOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white dark:bg-slate-800 rounded-3xl p-5 w-full max-w-sm shadow-2xl border border-slate-200 dark:border-slate-700 space-y-3.5"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-100 dark:bg-emerald-950 text-emerald-600 flex items-center justify-center text-lg">
                  📞
                </div>
                <div>
                  <h3 className="text-sm font-black text-slate-900 dark:text-white">
                    {language === 'GU'
                      ? 'મોબાઇલ નંબર શેર કરો'
                      : language === 'HI'
                      ? 'मोबाइल नंबर शेयर करें'
                      : 'Share Mobile Number'}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {language === 'GU'
                      ? 'ગ્રાહકને ડાયરેક્ટ કૉલ કરવા માટે તમારો 10 આંકડાનો નંબર આપો'
                      : language === 'HI'
                      ? 'ग्राहक को सीधे कॉल करने के लिए 10 अंकों का नंबर दें'
                      : 'Provide your 10-digit number to allow direct calling'}
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-black text-slate-700 dark:text-slate-300 mb-1">
                  {language === 'GU' ? 'મોબાઇલ નંબર (+91)' : 'मोबाइल नंबर (+91)'}
                </label>
                <div className="flex items-center rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs font-bold text-slate-900 dark:text-white">
                  <span className="text-slate-400 mr-2 font-mono">+91</span>
                  <input
                    type="tel"
                    maxLength={10}
                    value={promptPhoneVal}
                    onChange={(e) => {
                      setPromptPhoneVal(e.target.value.replace(/\D/g, '').slice(0, 10));
                      setPromptPhoneError('');
                    }}
                    placeholder="9876543210"
                    className="w-full bg-transparent outline-none font-mono text-sm tracking-wider"
                  />
                </div>
                {promptPhoneError && (
                  <p className="text-[10px] text-rose-500 font-bold mt-1">{promptPhoneError}</p>
                )}
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPhonePromptModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 text-slate-700 dark:text-slate-200 text-xs font-bold transition-all cursor-pointer"
                >
                  {language === 'GU' ? 'રદ કરો' : 'रद्द करें'}
                </button>
                <button
                  type="button"
                  onClick={handleConfirmPromptPhone}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-md transition-all cursor-pointer"
                >
                  {language === 'GU' ? '✓ નંબર મોકલો' : '✓ नंबर भेजें'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Login Prompt */}
      <LoginPromptModal
        isOpen={isLoginPromptOpen}
        onClose={() => setIsLoginPromptOpen(false)}
        onGoToLogin={onBack}
        actionTitleEn="Sign In Required to Chat"
        actionTitleHi="चैट करने के लिए लॉगिन करें"
        actionTitleGu="ચેટ કરવા માટે લોગિન કરો"
      />
    </div>
  );
}
