import React, { useState, useEffect, useRef } from 'react';
import { 
  ArrowLeft, User, Camera, MapPin, Briefcase, Award, CheckCircle2, Star, Wrench, 
  ChevronRight, Trash2, Store, Mail, Sparkles, ShieldCheck, Lock, 
  FileCheck2, ShieldAlert, Check, Building2, Phone, Tag, Upload, AlertCircle, Plus, Search, ExternalLink, Clock, Edit3, LogOut, MessageSquare, RefreshCw
} from 'lucide-react';
import { useLanguage } from '../i18n';
import { 
  getCurrentUser, saveUserProfile, getUserProfile, deleteUserProfile, 
  logoutUser, saveHelper, saveShop, getShops, getHelpers, mergeAndSaveCurrentUser 
} from '../auth';
import { isGuestUser } from '../lib/authUtils';
import IdentityVerificationModal from '../components/IdentityVerificationModal';
import {
  getVerificationStatus,
  submitVerification,
  fetchPostConversations,
  deleteConversationOnServer,
  subscribeToRealtimeStream,
  normalizeAndDedupeConversations,
  saveLocalChatReadTimestamp
} from '../api';
import { CATEGORIES, getCategoryName, saveFreeHelperProfile, getFreeHelperProfiles, FreeHelperProfile } from '../data/categories';
import { RegisteredShop, SHOP_TYPES } from '../components/RegisterShopModal';
import { applyIdWatermark } from '../lib/watermark';
import { validateUploadedFile, sanitizeText } from '../lib/security';
import { compressImageToWebP } from '../lib/imageCompression';
import { Screen } from '../types';
import SmartLocationPicker from '../components/SmartLocationPicker';
import {
  getProfileRegisteredLocation,
  saveProfileRegisteredLocation,
  getSavedUserLocation,
  matchesUserLocationFilter,
  UserManualLocation
} from '../data/panIndiaLocations';
import PhonePrivacyToggle from '../components/PhonePrivacyToggle';
import ProtectedSelfieCanvas from '../components/ProtectedSelfieCanvas';
import { LiveSelfieCaptureField, VisitingCardUploadField } from '../components/LiveSelfieCaptureField';

interface ProfileScreenProps {
  onBack: () => void;
  onNavigate?: (screen: Screen) => void;
  onOpenChat?: (intent: any) => void;
  initialTab?: 'user' | 'helper' | 'business';
}

export default function ProfileScreen({ onBack, onNavigate, onOpenChat, initialTab = 'user' }: ProfileScreenProps) {
  const { language, t, tr } = useLanguage();
  
  // Tab State: 'user' (Simple Profile) | 'helper' (Helper Profile) | 'business' (Business Registration)
  const [activeTab, setActiveTab] = useState<'user' | 'helper' | 'business'>(initialTab);

  // Dirty-form guards: prevent slow mount-time network responses from overwriting fields the user has started editing
  const userFormDirtyRef = useRef(false);
  const helperFormDirtyRef = useRef(false);
  const shopFormDirtyRef = useRef(false);

  // -------------------------------------------------------------
  // TAB 1: SIMPLE USER PROFILE STATES
  // -------------------------------------------------------------
  const [profilePhoto, setProfilePhoto] = useState<string | null>(null);
  const [rawProfilePhoto, setRawProfilePhoto] = useState<string | null>(null);
  const [userVisitingCard, setUserVisitingCard] = useState<string>('');
  const [userName, setUserName] = useState('');
  const [userEmail, setUserEmail] = useState(() => {
    try {
      const activeUser = getCurrentUser();
      const raw = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim();
      return raw.toLowerCase().endsWith('@phone.locohelp.com') ? '' : raw;
    } catch (e) {
      return '';
    }
  });
  const [userPhone, setUserPhone] = useState('');
  const [userSkills, setUserSkills] = useState('');
  const [userExp, setUserExp] = useState('');
  const [userAddress, setUserAddress] = useState('');
  const [isUserPhonePublic, setIsUserPhonePublic] = useState(false);
  const [hasExistingUserProfile, setHasExistingUserProfile] = useState(false);
  const [isEditingUserProfile, setIsEditingUserProfile] = useState(false);
  const [isSavedNotice, setIsSavedNotice] = useState(false);
  const [isVerificationModalOpen, setIsVerificationModalOpen] = useState(false);
  const [verificationStatus, setVerificationStatus] = useState<'none' | 'pending' | 'approved' | 'rejected' | 'deletion_requested'>('none');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [closureReason, setClosureReason] = useState('');
  const [closureSubmitted, setClosureSubmitted] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // -------------------------------------------------------------
  // 7-DAY RECENT CHATS (MY CHATS) STATE & HANDLERS
  // -------------------------------------------------------------
  const [recentConversations, setRecentConversations] = useState<any[]>([]);
  const [isLoadingChats, setIsLoadingChats] = useState(false);
  const [isDeletingChat, setIsDeletingChat] = useState(false);
  const [convIdToDelete, setConvIdToDelete] = useState<string | null>(null);

  const loadRecentChats = async (silent = false) => {
    const user = getCurrentUser();
    if (!user || !user.uid || isGuestUser()) {
      setRecentConversations([]);
      return;
    }
    if (!silent) setIsLoadingChats(true);
    try {
      const myPhone = String(
        user?.phone ||
        localStorage.getItem('locohelp_last_logged_in_phone') ||
        localStorage.getItem('locohelp_profile_phone') ||
        ''
      ).trim();
      const list = await fetchPostConversations({
        userId: user.uid,
        userEmail: user.email,
        userPhone: myPhone
      });
      const deduplicatedList = normalizeAndDedupeConversations(list, { groupByPerson: true }).sort((a, b) => {
        const timeA = new Date(a.lastMessageAt || a.last_message_at || a.updatedAt || 0).getTime();
        const timeB = new Date(b.lastMessageAt || b.last_message_at || b.updatedAt || 0).getTime();
        return timeB - timeA;
      });

      setRecentConversations(deduplicatedList);

      // Save list of chatted posts (including merged sub-threads) to localStorage so HomeScreen visitor knows they participated
      try {
        const chatted: string[] = JSON.parse(localStorage.getItem('locohelp_chatted_post_ids') || '[]');
        let hasNew = false;
        deduplicatedList.forEach(c => {
          const postIds = [
            c.postId || c.post_id,
            ...(Array.isArray(c.mergedPostIds) ? c.mergedPostIds : [])
          ].filter(Boolean);
          postIds.forEach((pId) => {
            if (pId && !chatted.includes(pId)) {
              chatted.push(pId);
              hasNew = true;
            }
          });
        });
        if (hasNew) {
          localStorage.setItem('locohelp_chatted_post_ids', JSON.stringify(chatted));
        }
      } catch {}
    } catch {
      if (!silent) setRecentConversations([]);
    } finally {
      if (!silent) setIsLoadingChats(false);
    }
  };

  useEffect(() => {
    loadRecentChats();
    if (activeTab !== 'user') return;
    const unsub = subscribeToRealtimeStream({
      onNewResponse: () => {
        loadRecentChats(true);
      }
    });
    return () => {
      unsub();
    };
  }, [activeTab]);

  const handleDeleteConversation = async (convId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setIsDeletingChat(true);
    try {
      const targetConv = recentConversations.find(
        (c) => (c.id || c.conversationId) === convId
      );
      const targetMergedConvIds: string[] = Array.from(
        new Set(
          [
            ...(Array.isArray(targetConv?.mergedConversationIds) ? targetConv.mergedConversationIds : []),
            ...(Array.isArray(targetConv?.mergedThreads)
              ? targetConv.mergedThreads.map((th: any) => String(th?.conversationId || '').trim())
              : []),
            convId
          ]
            .map((x: any) => String(x || '').trim())
            .filter(Boolean)
        )
      );
      const targetMergedPostIds: string[] = Array.from(
        new Set(
          [
            targetConv?.postId || targetConv?.post_id,
            ...(Array.isArray(targetConv?.mergedPostIds) ? targetConv.mergedPostIds : [])
          ]
            .map((x: any) => String(x || '').trim())
            .filter(Boolean)
        )
      );

      await deleteConversationOnServer(convId, {
        postId: targetConv?.postId || targetConv?.post_id,
        helperId: targetConv?.helperId || targetConv?.helper_id || targetConv?.senderId,
        mergedConvIds: targetMergedConvIds
      });

      try {
        localStorage.removeItem(`locohelp_chat_${convId}`);
        targetMergedConvIds.forEach((mc) => {
          if (mc) localStorage.removeItem(`locohelp_chat_${mc}`);
        });
        targetMergedPostIds.forEach((mp) => {
          if (mp) localStorage.removeItem(`locohelp_chat_${mp}`);
        });
        const peerSlugs = [
          targetConv?.canonicalPeerEmail,
          targetConv?.canonicalPeerId,
          targetConv?.partnerEmail,
          targetConv?.partnerId
        ]
          .map((v: any) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9@._-]/g, '_'))
          .filter(Boolean);
        peerSlugs.forEach((slug) => {
          localStorage.removeItem(`locohelp_person_chat_${slug}`);
        });
      } catch {}

      setRecentConversations(prev => prev.filter(c => (c.id || c.conversationId) !== convId));
      setConvIdToDelete(null);
    } catch (err) {
      console.warn("Delete conversation error:", err);
    } finally {
      setIsDeletingChat(false);
    }
  };

  const handleOpenConversation = (conv: any) => {
    if (!onOpenChat) return;
    const user = getCurrentUser();
    const myUid = String(user?.uid || '').trim().toLowerCase();
    const myEmail = String(user?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const myEmailUid = myEmail ? 'email_' + myEmail.replace(/[^a-z0-9]/g, '_') : '';

    const rawConvId = String(conv.conversationId || conv.id || '').trim();
    let parsedPostId = '';
    let parsedHelperId = '';
    if (rawConvId.toLowerCase().startsWith('conv_') && rawConvId.includes('__')) {
      const idx = rawConvId.indexOf('__');
      parsedPostId = rawConvId.slice(5, idx).trim();
      parsedHelperId = rawConvId.slice(idx + 2).trim();
    }

    const cleanPostId = String(conv.postId || conv.post_id || parsedPostId || 'general').trim();
    const posterIdStr = String(conv.posterId || conv.poster_id || '').trim();
    const posterEmailStr = String(conv.posterEmail || conv.poster_email || '').trim().toLowerCase();
    const helperIdStr = String(conv.helperId || conv.helper_id || conv.senderId || parsedHelperId || '').trim();
    const helperEmailStr = String(conv.helperEmail || conv.senderEmail || '').trim().toLowerCase();

    const helperIdLower = helperIdStr.toLowerCase();
    const isHelperMe =
      typeof conv.isViewerHelper === 'boolean'
        ? conv.isViewerHelper
        : Boolean(
            (myUid && helperIdLower === myUid) ||
            (myEmailUid && helperIdLower === myEmailUid) ||
            (myEmail && (helperEmailStr === myEmail || helperIdLower === myEmail))
          );
    const isOwner = typeof conv.isViewerPoster === 'boolean' ? conv.isViewerPoster : !isHelperMe;

    const rawAvatarCandidate = String(
      conv.partnerAvatar || (isOwner ? (conv.helperAvatar || conv.senderAvatar) : conv.posterAvatar) || ''
    ).trim();
    const isRealAvatar =
      Boolean(rawAvatarCandidate) &&
      !rawAvatarCandidate.includes('lh3.googleusercontent.com/a/default-user') &&
      !rawAvatarCandidate.includes('api.dicebear.com');
    const partnerAvatar = isRealAvatar ? rawAvatarCandidate : '';

    const partnerName =
      (conv.partnerName && conv.partnerName !== 'Community Peer' && conv.partnerName !== 'Post Owner' ? conv.partnerName : '') ||
      (isOwner
        ? (conv.helperName || conv.senderName || (helperEmailStr ? helperEmailStr.split('@')[0] : 'Community Helper'))
        : (conv.posterName || (posterEmailStr ? posterEmailStr.split('@')[0] : 'Post Owner')));

    const resolvedConvId =
      rawConvId && rawConvId.toLowerCase().startsWith('conv_')
        ? rawConvId
        : `conv_${cleanPostId}__${helperIdLower}`;

    const resolvedPeerId = String(
      conv.canonicalPeerId || conv.partnerId || (isOwner ? helperIdStr : posterIdStr) || ''
    ).trim();
    const resolvedPeerEmail = String(
      conv.canonicalPeerEmail || conv.partnerEmail || (isOwner ? helperEmailStr : posterEmailStr) || ''
    ).trim().toLowerCase();
    const mergedConvList: string[] = Array.from(
      new Set(
        [
          ...(Array.isArray(conv.mergedConversationIds) ? conv.mergedConversationIds : []),
          rawConvId,
          resolvedConvId
        ]
          .map((x: any) => String(x || '').trim())
          .filter(Boolean)
      )
    );
    const mergedPostList: string[] = Array.from(
      new Set(
        [
          ...(Array.isArray(conv.mergedPostIds) ? conv.mergedPostIds : []),
          cleanPostId
        ]
          .map((x: any) => String(x || '').trim())
          .filter(Boolean)
      )
    );
    const partnerLocation = (isOwner
      ? (conv.helperLocation || conv.location)
      : (conv.posterLocation || conv.location)) || '';

    const intentPayload: any = {
      id: cleanPostId,
      title: conv.postTitle || conv.category || 'Local Request',
      description: conv.postTitle || conv.lastMessage || conv.last_message || 'Direct Chat',
      category: conv.category || 'General',
      location: partnerLocation,
      peerLocation: partnerLocation,
      authorId: isOwner ? (user?.uid || posterIdStr) : (posterIdStr || 'post_owner'),
      authorEmail: isOwner ? (myEmail || posterEmailStr) : posterEmailStr,
      authorName: isOwner ? (user?.displayName || conv.posterName || 'You') : partnerName,
      helperId: helperIdStr,
      selectedReplierId: helperIdStr,
      selectedReplierName: partnerName,
      selectedReplierEmail: isOwner ? helperEmailStr : posterEmailStr,
      selectedReplierAvatar: partnerAvatar,
      partnerAvatar,
      conversationId: resolvedConvId,
      isViewerPostOwner: isOwner,
      isPersonMergedChat: true,
      peerId: resolvedPeerId,
      peerEmail: resolvedPeerEmail,
      mergedConversationIds: mergedConvList,
      mergedPostIds: mergedPostList,
      mergedThreads: Array.isArray(conv.mergedThreads) ? conv.mergedThreads : []
    };

    const targetConvId = conv.id || conv.conversationId || resolvedConvId;
    try {
      saveLocalChatReadTimestamp([
        targetConvId,
        resolvedConvId,
        cleanPostId,
        `${cleanPostId}__${helperIdLower}`,
        `conv_${cleanPostId}__${helperIdLower}`,
        ...mergedConvList,
        ...mergedPostList
      ]);
      const nowIso = new Date().toISOString();
      localStorage.setItem(`locohelp_last_viewed_conv_${targetConvId}`, nowIso);
      localStorage.setItem(`locohelp_last_viewed_conv_${resolvedConvId}`, nowIso);
      mergedConvList.forEach((mc) => {
        if (mc) localStorage.setItem(`locohelp_last_viewed_conv_${mc}`, nowIso);
      });
      mergedPostList.forEach((mp) => {
        if (mp) localStorage.setItem(`locohelp_seen_responses_${mp}`, '999');
      });
      window.dispatchEvent(new CustomEvent('locohelp_responses_seen', { detail: { intentId: cleanPostId } }));
      window.dispatchEvent(new CustomEvent('locohelp_chat_read_updated'));
      setRecentConversations(prev =>
        prev.map(c => ((c.id === conv.id || c.conversationId === conv.conversationId || c.postId === cleanPostId)
          ? { ...c, unreadCount: 0, isRead: true }
          : c))
      );
    } catch {}

    onOpenChat(intentPayload);
  };

  // -------------------------------------------------------------
  // TAB 2: HELPER PROFILE FORM STATES
  // -------------------------------------------------------------
  const [helperName, setHelperName] = useState('');
  const [helperCategory, setHelperCategory] = useState('plumber');
  const [customCategoryName, setCustomCategoryName] = useState('');
  const [helperPhone, setHelperPhone] = useState('');
  const [helperArea, setHelperArea] = useState('');
  const [helperExp, setHelperExp] = useState('1 Year');
  const [helperSkills, setHelperSkills] = useState('');
  const [helperWorkPhoto, setHelperWorkPhoto] = useState<string | null>(null);
  const [helperIdFrontDoc, setHelperIdFrontDoc] = useState<string | null>(null);
  const [helperRawSelfie, setHelperRawSelfie] = useState<string | null>(null);
  const [helperIdFrontName, setHelperIdFrontName] = useState<string | null>(null);
  const [helperIdBackDoc, setHelperIdBackDoc] = useState<string | null>(null);
  const [helperIdBackName, setHelperIdBackName] = useState<string | null>(null);
  const [isHelperPhonePublic, setIsHelperPhonePublic] = useState(false);
  const [helperErrorMsg, setHelperErrorMsg] = useState<string | null>(null);
  const [isSubmittingHelper, setIsSubmittingHelper] = useState(false);
  const [showApprovalNoticeModal, setShowApprovalNoticeModal] = useState(false);
  const [myHelperProfile, setMyHelperProfile] = useState<any>(null);
  const [isEditingHelperProfile, setIsEditingHelperProfile] = useState(false);

  // -------------------------------------------------------------
  // TAB 3: BUSINESS REGISTRATION FORM & LIST STATES
  // -------------------------------------------------------------
  const [shopName, setShopName] = useState('');
  const [shopType, setShopType] = useState('shop');
  const [customShopType, setCustomShopType] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [shopPhone, setShopPhone] = useState('');
  const [shopTimings, setShopTimings] = useState('9:00 AM - 9:00 PM');
  const [shopArea, setShopArea] = useState('');
  const [shopAddress, setShopAddress] = useState('');
  const [shopDescription, setShopDescription] = useState('');
  const [shopPhoto, setShopPhoto] = useState<string | null>(null);
  const [shopPhotos, setShopPhotos] = useState<string[]>([]);
  const [shopIdDoc, setShopIdDoc] = useState<string | null>(null);
  const [shopRawSelfie, setShopRawSelfie] = useState<string | null>(null);
  const [shopIdDocName, setShopIdDocName] = useState<string | null>(null);
  const [isShopPhonePublic, setIsShopPhonePublic] = useState(false);
  const [shopErrorMsg, setShopErrorMsg] = useState<string | null>(null);
  const [isWatermarkingShopId, setIsWatermarkingShopId] = useState(false);
  const [isSubmittingShop, setIsSubmittingShop] = useState(false);
  const [shopSubmitSuccess, setShopSubmitSuccess] = useState(false);
  const [myBusinessProfile, setMyBusinessProfile] = useState<RegisteredShop | null>(null);
  const [isEditingBusiness, setIsEditingBusiness] = useState(false);
  const [registeredShopsList, setRegisteredShopsList] = useState<RegisteredShop[]>([]);
  const [shopSearchQuery, setShopSearchQuery] = useState('');

  // Push history state when internal modals open
  useEffect(() => {
    if (showApprovalNoticeModal || isVerificationModalOpen || showDeleteConfirm) {
      try {
        window.history.pushState({ locohelpScreen: 'profile', locohelpModal: true }, '');
      } catch (e) {}
    }
  }, [showApprovalNoticeModal, isVerificationModalOpen, showDeleteConfirm]);

  // Listen for hardware Back button to close internal modals first
  useEffect(() => {
    const handleCloseModal = (e: Event) => {
      if (showApprovalNoticeModal) {
        e.preventDefault();
        setShowApprovalNoticeModal(false);
        return;
      }
      if (isVerificationModalOpen) {
        e.preventDefault();
        setIsVerificationModalOpen(false);
        return;
      }
      if (showDeleteConfirm) {
        e.preventDefault();
        setShowDeleteConfirm(false);
        return;
      }
    };
    window.addEventListener('locohelp_close_active_modal', handleCloseModal);
    return () => window.removeEventListener('locohelp_close_active_modal', handleCloseModal);
  }, [showApprovalNoticeModal, isVerificationModalOpen, showDeleteConfirm]);

  const [activeLocation, setActiveLocation] = useState<UserManualLocation>(() => getSavedUserLocation());

  useEffect(() => {
    const syncLoc = () => setActiveLocation(getSavedUserLocation());
    window.addEventListener('locohelp_location_changed', syncLoc);
    window.addEventListener('storage', syncLoc);
    return () => {
      window.removeEventListener('locohelp_location_changed', syncLoc);
      window.removeEventListener('storage', syncLoc);
    };
  }, []);

  const populateHelperForm = (prof: any) => {
    if (!prof) return;
    if (prof.name) setHelperName(prof.name);
    if (prof.categoryId) setHelperCategory(prof.categoryId);
    if (prof.customCategoryName) setCustomCategoryName(prof.customCategoryName);
    if (prof.phone) setHelperPhone(prof.phone);
    if (prof.area) setHelperArea(prof.area);
    if (prof.experience) setHelperExp(prof.experience);
    const cardImg = prof.visitingCardUrl || prof.workPhotoUrl || prof.visiting_card_url || prof.work_photo_url || '';
    if (cardImg || prof.visitingCardUrl === '' || prof.visitingCardUrl === null) {
      setHelperWorkPhoto(cardImg);
    }
    const selfieImg =
      prof.watermarkedSelfieUrl ||
      prof.watermarked_selfie_url ||
      prof.idDocUrl ||
      (prof.photoUrl && prof.photoUrl !== cardImg ? prof.photoUrl : '');
    if (selfieImg) {
      setHelperIdFrontDoc(selfieImg);
    }
    if (prof.rawSelfieUrl || prof.raw_selfie_url || prof.idDocUrl || selfieImg) {
      setHelperRawSelfie(prof.rawSelfieUrl || prof.raw_selfie_url || prof.idDocUrl || selfieImg);
    }
    setIsHelperPhonePublic(prof.isPhonePublic === true);
    if (prof.skills) {
      setHelperSkills(Array.isArray(prof.skills) ? prof.skills.join(', ') : String(prof.skills));
    }
  };

  // -------------------------------------------------------------
  // INITIAL DATA LOADING
  // -------------------------------------------------------------
  useEffect(() => {
    const activeUser = getCurrentUser();
    const phoneFromUser = activeUser?.phone || (activeUser?.uid?.startsWith('phone_') ? activeUser.uid.replace('phone_', '') : '');
    const userKey = activeUser?.uid || (phoneFromUser ? `phone_${phoneFromUser}` : 'guest');
    const cleanEmail = (activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const cleanPhone = (phoneFromUser || '').replace(/\D/g, '');

    if (phoneFromUser) {
      setUserPhone(phoneFromUser);
      setHelperPhone(phoneFromUser);
      setShopPhone(phoneFromUser);
    }

    if (activeUser?.displayName && activeUser.displayName !== 'Guest') {
      setUserName(activeUser.displayName);
      setHelperName(activeUser.displayName);
      setOwnerName(activeUser.displayName);
    }

    if (cleanEmail && !cleanEmail.endsWith('@phone.locohelp.com')) {
      setUserEmail(cleanEmail);
    }

    // Load cached profile & existing helper profile linked to user
    let foundHelper: any = null;
    try {
      const userScopedRaw = localStorage.getItem(`locohelp_user_profile_${userKey}`);
      if (userScopedRaw) {
        const userScoped = JSON.parse(userScopedRaw);
        const loadedName = userScoped.name || userScoped.full_name || '';
        if (loadedName) {
          setUserName(loadedName);
          setHasExistingUserProfile(true);
        }
        if (userScoped.phone) setUserPhone(userScoped.phone);
        if (userScoped.email && !String(userScoped.email).toLowerCase().endsWith('@phone.locohelp.com')) {
          setUserEmail(userScoped.email);
        }
        if (userScoped.skills) setUserSkills(userScoped.skills);
        if (userScoped.exp || userScoped.experience) setUserExp(userScoped.exp || userScoped.experience);
        if (userScoped.myHelperProfile) {
          foundHelper = userScoped.myHelperProfile;
        }
        if (userScoped.address) {
          setUserAddress(userScoped.address);
          if (!foundHelper?.area) {
            setHelperArea((prev) => prev || userScoped.address);
          }
          try {
            const savedBizRaw = localStorage.getItem('locohelp_my_business_profile');
            const savedBiz = savedBizRaw ? JSON.parse(savedBizRaw) : null;
            if (!savedBiz?.area) {
              setShopArea((prev) => prev || userScoped.address);
            }
          } catch {
            setShopArea((prev) => prev || userScoped.address);
          }
        }
        const candidateLocalPhoto = userScoped.watermarkedSelfieUrl || userScoped.profilePhoto || userScoped.avatar_url || '';
        if (candidateLocalPhoto && candidateLocalPhoto !== 'https://lh3.googleusercontent.com/a/default-user') {
          setProfilePhoto(candidateLocalPhoto);
        }
        const candidateLocalRawSelfie =
          userScoped.rawSelfieUrl ||
          userScoped.idDocumentWatermarked ||
          userScoped.liveSelfieUrl ||
          '';
        if (candidateLocalRawSelfie && candidateLocalRawSelfie !== 'https://lh3.googleusercontent.com/a/default-user') {
          setRawProfilePhoto(candidateLocalRawSelfie);
        }
        if (userScoped.visitingCardUrl !== undefined || userScoped.visiting_card_url !== undefined) {
          setUserVisitingCard(String(userScoped.visitingCardUrl || userScoped.visiting_card_url || ''));
        }
      } else {
        const savedName = localStorage.getItem('locohelp_profile_name');
        if (savedName) {
          setUserName(savedName);
          setHasExistingUserProfile(true);
        }
        const savedSkills = localStorage.getItem('locohelp_profile_skills');
        if (savedSkills) setUserSkills(savedSkills);
        const savedAddress = localStorage.getItem('locohelp_profile_address');
        if (savedAddress) setUserAddress(savedAddress);
        const savedExp = localStorage.getItem('locohelp_profile_exp');
        if (savedExp) setUserExp(savedExp);
        const savedPhoto = localStorage.getItem('locohelp_profile_photo');
        if (savedPhoto && savedPhoto !== 'https://lh3.googleusercontent.com/a/default-user') {
          setProfilePhoto(savedPhoto);
        }
      }

      const helperData = localStorage.getItem('locohelp_my_helper_profile');
      if (helperData) {
        const parsed = JSON.parse(helperData);
        if (parsed && parsed.name) {
          const pEmail = (parsed.email || '').toLowerCase();
          if (!pEmail || !cleanEmail || pEmail === cleanEmail) {
            // Prefer dedicated locohelp_my_helper_profile over older snapshot in userScoped
            foundHelper = { ...(foundHelper || {}), ...parsed };
          }
        }
      }

      if (!foundHelper) {
        const allLocalHelpers = getFreeHelperProfiles(true);
        foundHelper = allLocalHelpers.find(h =>
          (cleanEmail && (h.email || '').toLowerCase() === cleanEmail) ||
          (userKey && userKey !== 'guest' && h.userId === userKey) ||
          (cleanPhone && (h.phone || '').replace(/\D/g, '') === cleanPhone)
        ) || null;
      }

      if (foundHelper) {
        setMyHelperProfile(foundHelper);
        populateHelperForm(foundHelper);
        setHasExistingUserProfile(true);
      }
    } catch (e) {}

    let serverHelperSynced = false;

    // Cloud profile load
    const loadProfile = async () => {
      try {
        if (!userKey || userKey === 'guest') return;
        const data = await getUserProfile(userKey);
        if (data) {
          if (data.full_name || data.name) {
            setHasExistingUserProfile(true);
          }
          if (!userFormDirtyRef.current) {
            if (data.full_name || data.name) {
              setUserName(data.full_name || data.name);
            }
            if (data.phone) setUserPhone(data.phone);
            if (data.email && !String(data.email).toLowerCase().endsWith('@phone.locohelp.com')) {
              setUserEmail(data.email);
            }
            if (data.skills) setUserSkills(data.skills);
            if (data.address) setUserAddress(data.address);
            if (data.experience || data.exp) setUserExp(data.experience || data.exp);
            if (typeof data.isPhonePublic === 'boolean' || typeof data.is_phone_public === 'boolean') {
              setIsUserPhonePublic(Boolean(data.isPhonePublic ?? data.is_phone_public));
            }
            const remoteWatermarkedPhoto =
              data.watermarkedSelfieUrl ||
              data.watermarked_selfie_url ||
              data.avatar_url ||
              data.profilePhoto ||
              data.liveSelfieUrl ||
              '';
            if (remoteWatermarkedPhoto && remoteWatermarkedPhoto !== 'https://lh3.googleusercontent.com/a/default-user') {
              setProfilePhoto(remoteWatermarkedPhoto);
              try {
                localStorage.setItem('locohelp_profile_photo', remoteWatermarkedPhoto);
              } catch {}
            }
            const remoteRawSelfie =
              data.rawSelfieUrl ||
              data.raw_selfie_url ||
              data.liveSelfieUrl ||
              data.idDocumentWatermarked ||
              '';
            if (remoteRawSelfie) {
              setRawProfilePhoto(remoteRawSelfie);
            }
            if (data.visitingCardUrl !== undefined || data.visiting_card_url !== undefined) {
              setUserVisitingCard(String(data.visitingCardUrl || data.visiting_card_url || ''));
            }
          }
          if (data.myHelperProfile && !serverHelperSynced && !foundHelper) {
            foundHelper = data.myHelperProfile;
            setMyHelperProfile(data.myHelperProfile);
            if (!helperFormDirtyRef.current) {
              populateHelperForm(data.myHelperProfile);
            }
            setHasExistingUserProfile(true);
          }

          if (!userFormDirtyRef.current) {
            localStorage.setItem(
              `locohelp_user_profile_${userKey}`,
              JSON.stringify({
                ...data,
                myHelperProfile: foundHelper || data.myHelperProfile || null
              })
            );
          }
        }
      } catch (err) {
        console.warn("Profile sync notice:", err);
      }
    };
    loadProfile();

    // Sync Helper Profile from Server (including latest Admin approval status)
    getHelpers(true).then(serverHelpers => {
      if (Array.isArray(serverHelpers)) {
        const normCleanPhone = (cleanPhone || '').replace(/\D/g, '').slice(-10);
        const matched = serverHelpers.find((h: any) => {
          const hPhoneDigits = String(h.phone || '').replace(/\D/g, '').slice(-10);
          return (
            (foundHelper && h.id === foundHelper.id) ||
            (cleanEmail && (h.email || '').toLowerCase() === cleanEmail) ||
            (userKey && userKey !== 'guest' && (h.userId === userKey || h.id === userKey)) ||
            (normCleanPhone && hPhoneDigits === normCleanPhone)
          );
        });
        if (matched) {
          serverHelperSynced = true;
          const mergedHelper = {
            ...(foundHelper || {}),
            ...matched,
            phone: matched.phone || foundHelper?.phone || ''
          };
          foundHelper = mergedHelper;
          setMyHelperProfile(mergedHelper);
          if (!helperFormDirtyRef.current) {
            populateHelperForm(mergedHelper);
          }
          setHasExistingUserProfile(true);
          if (mergedHelper.isVerified || mergedHelper.status === 'approved') {
            setVerificationStatus('approved');
          } else if (mergedHelper.status === 'pending') {
            setVerificationStatus('pending');
          }
          try {
            localStorage.setItem('locohelp_my_helper_profile', JSON.stringify(mergedHelper));
          } catch (e) {}
        } else if (foundHelper) {
          try {
            const deletedRaw = localStorage.getItem('locohelp_deleted_ids');
            const deletedIds: string[] = deletedRaw ? JSON.parse(deletedRaw) : [];
            if (foundHelper.id && deletedIds.includes(String(foundHelper.id))) {
              setMyHelperProfile(null);
              localStorage.removeItem('locohelp_my_helper_profile');
            }
          } catch (e) {}
        }
      }
    }).catch(() => {});

    // Check Verification Status
    const checkId = foundHelper?.id || (userKey !== 'guest' ? userKey : '');
    if (checkId) {
      getVerificationStatus(checkId).then(res => {
        if (res.status === 'deletion_requested') {
          setVerificationStatus('deletion_requested');
        } else if (res.isVerified || res.status === 'approved') {
          setVerificationStatus('approved');
          setMyHelperProfile((prev: any) => prev ? { ...prev, isVerified: true, status: 'approved' } : prev);
        } else if (res.status === 'pending') {
          setVerificationStatus('pending');
        } else if (res.status === 'rejected') {
          setVerificationStatus('rejected');
        }
      }).catch(() => {});
    }

    // Load registered shops
    loadShops(userKey, cleanEmail, cleanPhone);
  }, []);

  const loadShops = (userKey?: string, cleanEmail?: string, cleanPhone?: string) => {
    let localBiz: any = null;
    try {
      const myBizRaw = localStorage.getItem('locohelp_my_business_profile');
      if (myBizRaw) {
        const parsedBiz = JSON.parse(myBizRaw);
        if (parsedBiz && parsedBiz.name) {
          localBiz = parsedBiz;
          setMyBusinessProfile(parsedBiz);
          if (parsedBiz.area) setShopArea(parsedBiz.area);
        }
      }
    } catch (e) {}

    // Fetch all shops to check user's own business status + filter public directory to approved only
    getShops(true).then((cloudShops) => {
      if (Array.isArray(cloudShops)) {
        const allValidShops = cloudShops.filter(s => s && s.id && !String(s.id).startsWith('sample_shop_'));
        const approvedOnly = allValidShops.filter(s => s.isVerified === true || s.status === 'approved');
        setRegisteredShopsList(approvedOnly);
        try {
          localStorage.setItem('locohelp_registered_shops', JSON.stringify(allValidShops));
        } catch (e) {}

        if (cleanEmail || userKey || cleanPhone || localBiz?.id) {
          const normCleanPhone = (cleanPhone || '').replace(/\D/g, '').slice(-10);
          const matchedMyShop = cloudShops.find((s: any) => {
            const sPhoneDigits = String(s.phone || '').replace(/\D/g, '').slice(-10);
            return (
              (localBiz?.id && s.id === localBiz.id) ||
              (cleanEmail && (s.ownerEmail || s.email || '').toLowerCase() === cleanEmail) ||
              (userKey && userKey !== 'guest' && (s.userId === userKey || s.owner_id === userKey)) ||
              (normCleanPhone && sPhoneDigits === normCleanPhone)
            );
          });
          if (matchedMyShop) {
            const mergedShop = {
              ...(localBiz || {}),
              ...matchedMyShop,
              phone: matchedMyShop.phone || localBiz?.phone || ''
            };
            setMyBusinessProfile(mergedShop);
            if (mergedShop.area && !shopFormDirtyRef.current) {
              setShopArea(mergedShop.area);
            }
            try {
              localStorage.setItem('locohelp_my_business_profile', JSON.stringify(mergedShop));
            } catch (e) {}
          } else if (localBiz?.id) {
            try {
              const deletedRaw = localStorage.getItem('locohelp_deleted_ids');
              const deletedIds: string[] = deletedRaw ? JSON.parse(deletedRaw) : [];
              if (deletedIds.includes(String(localBiz.id))) {
                setMyBusinessProfile(null);
                localStorage.removeItem('locohelp_my_business_profile');
              }
            } catch (e) {}
          }
        }
      }
    }).catch(() => {});
  };

  const [uploadErrorMsg, setUploadErrorMsg] = useState<string | null>(null);
  const [photoSavedMsg, setPhotoSavedMsg] = useState<string | null>(null);
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const [isSavingSimpleProfile, setIsSavingSimpleProfile] = useState(false);

  // -------------------------------------------------------------
  // TAB 1 ACTIONS: SAVE SIMPLE PROFILE & PHOTO
  // -------------------------------------------------------------
  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setUploadErrorMsg(null);
      setPhotoSavedMsg(null);
      const check = await validateUploadedFile(file, { allowPdf: false });
      if (!check.valid) {
        setUploadErrorMsg(check.error || 'Only safe JPEG, PNG, or WebP images are allowed.');
        e.target.value = '';
        return;
      }
      setIsUploadingPhoto(true);
      try {
        const base64String = await compressImageToWebP(file, { maxWidth: 800, quality: 0.8, folder: 'profiles' });
        setProfilePhoto(base64String);

        const activeUser = getCurrentUser();
        const phoneFromUser = userPhone.replace(/\D/g, '') || activeUser?.phone || '';
        const cleanEmail = (userEmail || activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
        const userKey = activeUser?.uid || (phoneFromUser ? `phone_${phoneFromUser}` : (cleanEmail || 'guest'));
        const resolvedName = userName || myHelperProfile?.name || activeUser?.displayName || (cleanEmail ? cleanEmail.split('@')[0] : 'Community Member');

        try {
          localStorage.setItem('locohelp_profile_photo', base64String);
          const userScopedRaw = localStorage.getItem(`locohelp_user_profile_${userKey}`);
          const userScoped = userScopedRaw ? JSON.parse(userScopedRaw) : {};
          userScoped.profilePhoto = base64String;
          userScoped.avatar_url = base64String;
          if (!userScoped.full_name) userScoped.full_name = resolvedName;
          if (!userScoped.email && cleanEmail) userScoped.email = cleanEmail;
          localStorage.setItem(`locohelp_user_profile_${userKey}`, JSON.stringify(userScoped));

          if (activeUser) {
            mergeAndSaveCurrentUser({
              ...activeUser,
              photoURL: base64String
            });
          }
        } catch (err) {}

        try {
          if (userKey && userKey !== 'guest') {
            await saveUserProfile({
              uid: userKey,
              full_name: resolvedName,
              name: resolvedName,
              email: cleanEmail,
              phone: userPhone || phoneFromUser,
              skills: userSkills,
              address: userAddress,
              experience: userExp,
              avatar_url: base64String,
              profilePhoto: base64String,
              visitingCardUrl: userVisitingCard || undefined,
              myHelperProfile
            });
          }
        } catch (err) {}

        setPhotoSavedMsg(tr('✅ Profile photo uploaded & saved!', '✅ प्रोफाइल फोटो सफलतापूर्वक अपलोड और सेव हो गई!', '✅ પ્રોફાઈલ ફોટો સફળતાપૂર્વક અપલોડ અને સેવ થઈ ગયો!'));
        setTimeout(() => setPhotoSavedMsg(null), 4000);
      } catch {
        const reader = new FileReader();
        reader.onloadend = async () => {
          const base64String = reader.result as string;
          setProfilePhoto(base64String);
          try {
            localStorage.setItem('locohelp_profile_photo', base64String);
          } catch {}
          setPhotoSavedMsg(tr('✅ Profile photo saved!', '✅ प्रोफाइल फोटो सेव हो गई!', '✅ પ્રોફાઇલ ફોટો સેવ થઈ ગયો!'));
          setTimeout(() => setPhotoSavedMsg(null), 4000);
        };
        reader.readAsDataURL(file);
      } finally {
        setIsUploadingPhoto(false);
        if (e.target) e.target.value = '';
      }
    }
  };

  const handleSaveSimpleProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setUploadErrorMsg(null);
    const activeUser = getCurrentUser();
    const cleanPhone = (userPhone || activeUser?.phone || localStorage.getItem('locohelp_last_logged_in_phone') || '').replace(/\D/g, '').slice(-10);
    const userKey = activeUser?.uid || (cleanPhone ? `phone_${cleanPhone}` : 'guest');

    const finalSelfie =
      profilePhoto && profilePhoto !== 'https://lh3.googleusercontent.com/a/default-user'
        ? profilePhoto
        : '';

    if (!finalSelfie) {
      setUploadErrorMsg(
        tr(
          '📸 Mandatory Verification: Please take a Live Selfie before saving your profile.',
          '📸 अनिवार्य सत्यापन: प्रोफ़ाइल सेव करने के लिए अपनी लाइव सेल्फी (Live Selfie) लेना अनिवार्य है।',
          '📸 ફરજિયાત ચકાસણી: પ્રોફાઈલ સેવ કરવા માટે તમારી લાઈવ સેલ્ફી લેવી ફરજિયાત છે.'
        )
      );
      return;
    }

    const safeName = sanitizeText(userName, 120);
    const safeSkills = sanitizeText(userSkills, 500);
    const safeAddress = sanitizeText(userAddress, 300);
    const safeExp = sanitizeText(userExp, 120);

    const alreadyApproved =
      verificationStatus === 'approved' ||
      localStorage.getItem('locohelp_account_approved') === 'true';
    const newStatus = alreadyApproved ? 'approved' : 'pending';
    const newIsVerified = alreadyApproved;

    const adminCleanSelfie = rawProfilePhoto || finalSelfie;
    const profileData = {
      uid: userKey,
      full_name: safeName || (cleanPhone ? `User ${cleanPhone.slice(-4)}` : 'Community User'),
      email: sanitizeText(userEmail || activeUser?.email || '', 150),
      phone: sanitizeText(cleanPhone || userPhone, 30),
      isPhonePublic: isUserPhonePublic,
      is_phone_public: isUserPhonePublic,
      skills: safeSkills,
      address: safeAddress,
      experience: safeExp,
      avatar_url: finalSelfie,
      watermarkedSelfieUrl: finalSelfie,
      rawSelfieUrl: adminCleanSelfie,
      liveSelfieUrl: adminCleanSelfie,
      idDocumentWatermarked: adminCleanSelfie,
      visitingCardUrl: userVisitingCard || '',
      visiting_card_url: userVisitingCard || '',
      myHelperProfile: myHelperProfile || null,
      status: newStatus,
      isVerified: newIsVerified,
      updated_at: new Date().toISOString()
    };

    setIsSavingSimpleProfile(true);

    try {
      // Parse "Taluka, District, State" from safeAddress if formatted by SmartLocationPicker
      const addrParts = safeAddress.split(',').map((s) => s.trim()).filter(Boolean);
      const currentRegLoc = getProfileRegisteredLocation();
      const parsedTaluka = addrParts[0] || currentRegLoc.taluka || 'Gandhinagar';
      const parsedDistrict = addrParts[1] || currentRegLoc.district || 'Gandhinagar';
      const parsedState = addrParts[2] || currentRegLoc.state || 'Gujarat';

      await saveUserProfile(
        {
          ...profileData,
          state: parsedState,
          district: parsedDistrict,
          city: parsedDistrict,
          taluka: parsedTaluka,
          area: parsedTaluka
        },
        { throwOnError: true }
      );

      await saveProfileRegisteredLocation({
        state: parsedState,
        district: parsedDistrict,
        taluka: parsedTaluka,
        area: parsedTaluka
      });

      try {
        localStorage.setItem(`locohelp_user_profile_${userKey}`, JSON.stringify(profileData));
        localStorage.setItem('locohelp_profile_name', safeName);
        localStorage.setItem('locohelp_profile_skills', safeSkills);
        localStorage.setItem('locohelp_profile_address', safeAddress);
        localStorage.setItem('locohelp_profile_exp', safeExp);
        if (profileData.email) localStorage.setItem('locohelp_last_logged_in_email', profileData.email);
        if (finalSelfie) localStorage.setItem('locohelp_profile_photo', finalSelfie);

        const current = getCurrentUser();
        mergeAndSaveCurrentUser({
          ...current,
          uid: userKey,
          displayName: safeName || current?.displayName,
          email: profileData.email || current?.email,
          phone: cleanPhone || userPhone || current?.phone,
          photoURL: finalSelfie
        });
        window.dispatchEvent(new Event('locohelp_profile_updated'));
        window.dispatchEvent(new Event('storage'));
      } catch (e) {}

      setVerificationStatus(newStatus);
      userFormDirtyRef.current = false;
      setHasExistingUserProfile(true);
      setIsEditingUserProfile(false);
      setIsSavedNotice(true);
      if (!alreadyApproved) {
        setShowApprovalNoticeModal(true);
      }
      setTimeout(() => setIsSavedNotice(false), 4000);
    } catch (err: any) {
      setUploadErrorMsg(
        err?.message ||
          tr(
            'Could not save your profile on server. Please check your internet connection and try again.',
            'आपकी प्रोफाइल सर्वर पर सेव नहीं हो सकी। कृपया इंटरनेट चेक करें और फिर से प्रयास करें।',
            'તમારી પ્રોફાઈલ સર્વર પર સેવ થઈ શકી નથી. કૃપા કરીને ઈન્ટરનેટ ચેક કરો અને ફરી પ્રયાસ કરો.'
          )
      );
    } finally {
      setIsSavingSimpleProfile(false);
    }
  };

  // -------------------------------------------------------------
  // TAB 2 ACTIONS: SUBMIT HELPER PROFILE
  // -------------------------------------------------------------
  const handleSaveHelperProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setHelperErrorMsg(null);
    if (!helperName.trim()) {
      setHelperErrorMsg(tr('Please enter your Name', 'कृपया अपना नाम दर्ज करें', 'કૃપા કરીને તમારું નામ દાખલ કરો'));
      return;
    }
    if (!helperArea.trim()) {
      setHelperErrorMsg(tr('Please select your State, City & Area from dropdown', 'कृपया ड्रॉपडाउन से अपना राज्य, शहर और एरिया चुनें', 'કૃપા કરીને ડ્રોપડાઉનમાંથી તમારું રાજ્ય, શહેર અને વિસ્તાર પસંદ કરો'));
      return;
    }

    const finalDoc = helperIdFrontDoc || helperIdBackDoc || myHelperProfile?.idDocUrl;
    if (!finalDoc) {
      setHelperErrorMsg(
        tr(
          '📸 Mandatory Verification: Please take a Live Camera Selfie before saving your Service Expert profile.',
          '📸 अनिवार्य सत्यापन: सर्विस एक्सपर्ट प्रोफाइल सेव करने के लिए अपनी लाइव कैमरा सेल्फी (Live Selfie) लेना अनिवार्य है।',
          '📸 ફરજિયાત ચકાસણી: સર્વિસ એક્સપર્ટ પ્રોફાઈલ સેવ કરવા માટે લાઈવ કેમેરા સેલ્ફી લેવી ફરજિયાત છે.'
        )
      );
      return;
    }

    setIsSubmittingHelper(true);

    const activeUser = getCurrentUser();
    const uid = activeUser?.uid || '';
    const cleanEmail = (userEmail || activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const resolvedHelperPhone = (helperPhone || userPhone || activeUser?.phone || localStorage.getItem('locohelp_last_logged_in_phone') || '').replace(/\D/g, '').slice(-10);

    const safeCustomCat = sanitizeText(customCategoryName.trim(), 100);
    const matchedCat = CATEGORIES.find(c => c.id === helperCategory);
    const finalCatName = helperCategory === 'other' && safeCustomCat 
      ? safeCustomCat 
      : (matchedCat ? matchedCat.nameEn : 'General Helper');

    const skillsList = helperSkills.trim() 
      ? helperSkills.split(',').map(s => sanitizeText(s.trim(), 80)).filter(Boolean)
      : [finalCatName];

    if (helperCategory === 'other' && safeCustomCat && !skillsList.some(s => s.toLowerCase() === safeCustomCat.toLowerCase())) {
      skillsList.unshift(safeCustomCat);
    }

    const finalWorkPhoto = helperWorkPhoto || '';
    const helperLocParts = helperArea.split(',').map(s => s.trim()).filter(Boolean);
    const parsedHelperTaluka = helperLocParts[0] || helperArea.trim() || 'Local Area';
    const parsedHelperCity = helperLocParts[1] || parsedHelperTaluka;

    const wasHelperApproved = Boolean(
      myHelperProfile?.isVerified === true || myHelperProfile?.status === 'approved'
    );
    const nextHelperStatus = wasHelperApproved ? 'approved' : 'pending';

    const adminCleanHelperSelfie =
      helperRawSelfie || (myHelperProfile as any)?.rawSelfieUrl || (myHelperProfile as any)?.idDocUrl || finalDoc;
    const publicWatermarkedSelfie =
      helperIdFrontDoc || (myHelperProfile as any)?.watermarkedSelfieUrl || (myHelperProfile as any)?.photoUrl || finalDoc;

    const helperId = myHelperProfile?.id || `helper_${Date.now()}`;
    const helperDraft = {
      id: helperId,
      userId: uid || myHelperProfile?.userId,
      email: cleanEmail || myHelperProfile?.email,
      name: sanitizeText(helperName.trim(), 120),
      categoryId: helperCategory,
      customCategoryName: helperCategory === 'other' ? safeCustomCat : undefined,
      phone: sanitizeText(resolvedHelperPhone, 30),
      isPhonePublic: isHelperPhonePublic,
      skills: skillsList,
      area: sanitizeText(helperArea.trim() || parsedHelperTaluka, 150),
      city: sanitizeText(parsedHelperCity, 100),
      experience: sanitizeText(helperExp.trim() || '1 Year', 60),
      distance: 0.5,
      photoUrl: publicWatermarkedSelfie || undefined,
      watermarkedSelfieUrl: publicWatermarkedSelfie || undefined,
      visitingCardUrl: finalWorkPhoto || '',
      workPhotoUrl: finalWorkPhoto || '',
      govtIdUploaded: Boolean(finalDoc),
      idDocUrl: adminCleanHelperSelfie || undefined,
      rawSelfieUrl: adminCleanHelperSelfie || undefined,
      isVerified: wasHelperApproved,
      status: nextHelperStatus,
    };

    try {
      const savedServerHelper = await saveHelper(helperDraft, { throwOnError: true });
      const mergedHelperInput = {
        ...helperDraft,
        ...(savedServerHelper && typeof savedServerHelper === 'object' ? savedServerHelper : {}),
        id: savedServerHelper?.id || helperId,
      };
      const newHelper = saveFreeHelperProfile(mergedHelperInput as any);

      setMyHelperProfile(newHelper);
      setIsEditingHelperProfile(false);
      setHasExistingUserProfile(true);

      try {
        localStorage.setItem('locohelp_my_helper_profile', JSON.stringify(newHelper));
        if (uid && uid !== 'guest') {
          const userScopedRaw = localStorage.getItem(`locohelp_user_profile_${uid}`);
          const userScoped = userScopedRaw ? JSON.parse(userScopedRaw) : {};
          userScoped.myHelperProfile = newHelper;
          localStorage.setItem(`locohelp_user_profile_${uid}`, JSON.stringify(userScoped));
        }
        window.dispatchEvent(new Event('locohelp_profile_updated'));
        window.dispatchEvent(new Event('storage'));
      } catch (e) {}

      setVerificationStatus(nextHelperStatus);
      helperFormDirtyRef.current = false;
      if (!wasHelperApproved) {
        setShowApprovalNoticeModal(true);
      }
    } catch (err: any) {
      setHelperErrorMsg(
        err?.message ||
          tr(
            'Could not save your Service Expert profile on server. Please check your connection and try again.',
            'आपकी सर्विस एक्सपर्ट प्रोफाइल सर्वर पर सेव नहीं हो सकी। कृपया इंटरनेट चेक करें और फिर से प्रयास करें।',
            'તમારી સર્વિસ એક્સપર્ટ પ્રોફાઈલ સર્વર પર સેવ થઈ શકી નથી. કૃપા કરીને ઈન્ટરનેટ ચેક કરો અને ફરી પ્રયાસ કરો.'
          )
      );
    } finally {
      setIsSubmittingHelper(false);
    }
  };

  // -------------------------------------------------------------
  // TAB 3 ACTIONS: REGISTER BUSINESS & VENUE
  // -------------------------------------------------------------
  const handleRegisterShop = async (e: React.FormEvent) => {
    e.preventDefault();
    setShopErrorMsg(null);
    if (!shopName.trim()) {
      setShopErrorMsg(tr('Please enter Business / Shop Name', 'कृपया दुकान / बिज़नेस का नाम दर्ज करें', 'કૃપા કરીને દુકાન / બિઝનેસનું નામ દાખલ કરો'));
      return;
    }
    if (!shopArea.trim()) {
      setShopErrorMsg(tr('Please select State, City & Area from dropdown', 'कृपया ड्रॉपडाउन से राज्य, शहर और एरिया चुनें', 'કૃપા કરીને ડ્રોપડાઉનમાંથી રાજ્ય, શહેર અને વિસ્તાર પસંદ કરો'));
      return;
    }

    const finalShopSelfie =
      shopIdDoc ||
      (myBusinessProfile as any)?.watermarkedSelfieUrl ||
      (myBusinessProfile as any)?.idDocumentWatermarked;
    const adminCleanShopSelfie =
      shopRawSelfie ||
      (myBusinessProfile as any)?.rawSelfieUrl ||
      (myBusinessProfile as any)?.idDocumentWatermarked ||
      finalShopSelfie;
    if (!finalShopSelfie) {
      setShopErrorMsg(
        tr(
          '📸 Mandatory Verification: Please take an Owner Live Camera Selfie before registering your Shop/Business.',
          '📸 अनिवार्य सत्यापन: अपनी दुकान/बिज़नेस रजिस्टर करने के लिए मालिक की लाइव कैमरा सेल्फी (Live Selfie) लेना अनिवार्य है।',
          '📸 ફરજિયાત ચકાસણી: તમારી દુકાન/બિઝનેસ રજિસ્ટર કરવા માટે માલિકની લાઈવ કેમેરા સેલ્ફી લેવી ફરજિયાત છે.'
        )
      );
      return;
    }

    setIsSubmittingShop(true);

    const activeUser = getCurrentUser();
    const uid = activeUser?.uid || '';
    const cleanEmail = (userEmail || activeUser?.email || localStorage.getItem('locohelp_last_logged_in_email') || '').trim().toLowerCase();
    const resolvedShopPhone = (shopPhone || userPhone || activeUser?.phone || localStorage.getItem('locohelp_last_logged_in_phone') || '').replace(/\D/g, '').slice(-10);

    const typeObj = SHOP_TYPES.find(t => t.id === shopType);
    const label = shopType === 'other' && customShopType.trim()
      ? customShopType.trim()
      : (typeObj ? tr(typeObj.nameEn, typeObj.nameHi, typeObj.nameGu) : 'Local Business');

    const shopId = myBusinessProfile?.id || ('shop_' + Date.now().toString(36));

    const finalPhotos = shopPhotos.length > 0 ? shopPhotos.slice(0, 3) : (shopPhoto ? [shopPhoto] : []);

    const wasBizApproved = Boolean(
      myBusinessProfile && (myBusinessProfile.isVerified === true || myBusinessProfile.status === 'approved')
    );
    const nextBizStatus = wasBizApproved ? 'approved' : 'pending';

    const resolvedBizCardOrPhoto = finalPhotos[0] || shopPhoto || undefined;

    const newShop: RegisteredShop = {
      id: shopId,
      userId: uid,
      ownerEmail: cleanEmail,
      name: shopName.trim(),
      type: shopType as any,
      categoryLabel: label,
      ownerName: ownerName.trim() || userName.trim() || 'Owner',
      phone: resolvedShopPhone,
      isPhonePublic: isShopPhonePublic,
      timings: shopTimings.trim() || '9:00 AM - 9:00 PM',
      area: shopArea.trim() || 'Local Area',
      address: shopAddress.trim() || shopArea.trim() || 'Market Area',
      description: shopDescription.trim() || 'Welcome to our business!',
      photoUrl: resolvedBizCardOrPhoto,
      photos: finalPhotos.length > 0 ? finalPhotos : resolvedBizCardOrPhoto ? [resolvedBizCardOrPhoto] : undefined,
      rating: myBusinessProfile?.rating || 5.0,
      reviewCount: myBusinessProfile?.reviewCount || 1,
      isVerified: wasBizApproved,
      status: nextBizStatus,
      createdAt: myBusinessProfile?.createdAt || new Date().toISOString()
    };

    try {
      const savedServerShop = await saveShop(
        {
          ...newShop,
          photos: finalPhotos,
          visitingCardUrl: resolvedBizCardOrPhoto || '',
          timings: newShop.timings,
          isPhonePublic: isShopPhonePublic,
          watermarkedSelfieUrl: finalShopSelfie,
          idDocumentWatermarked: adminCleanShopSelfie,
          rawSelfieUrl: adminCleanShopSelfie
        } as any,
        { throwOnError: true }
      );

      const finalSavedShop: RegisteredShop = {
        ...newShop,
        ...(savedServerShop && typeof savedServerShop === 'object' ? savedServerShop : {}),
        id: savedServerShop?.id || shopId,
      };

      try {
        const existingStr = localStorage.getItem('locohelp_registered_shops');
        const existingShops: RegisteredShop[] = existingStr ? JSON.parse(existingStr) : [];
        const updatedShops = [finalSavedShop, ...existingShops.filter(s => s && s.id && s.id !== finalSavedShop.id && !String(s.id).startsWith('sample_shop_'))];
        localStorage.setItem('locohelp_registered_shops', JSON.stringify(updatedShops));
        localStorage.setItem(
          'locohelp_my_business_profile',
          JSON.stringify({
            ...finalSavedShop,
            visitingCardUrl: resolvedBizCardOrPhoto || '',
            watermarkedSelfieUrl: finalShopSelfie,
            idDocumentWatermarked: adminCleanShopSelfie,
            rawSelfieUrl: adminCleanShopSelfie
          })
        );
        setMyBusinessProfile({
          ...finalSavedShop,
          visitingCardUrl: resolvedBizCardOrPhoto || '',
          watermarkedSelfieUrl: finalShopSelfie,
          idDocumentWatermarked: adminCleanShopSelfie,
          rawSelfieUrl: adminCleanShopSelfie
        } as any);
        setIsEditingBusiness(false);
      } catch (e) {}

      shopFormDirtyRef.current = false;
      setShopSubmitSuccess(true);
      setTimeout(() => setShopSubmitSuccess(false), 5000);
    } catch (err: any) {
      setShopErrorMsg(
        err?.message ||
          tr(
            'Could not save your Business profile on server. Please check your connection and try again.',
            'आपकी बिज़नेस प्रोफाइल सर्वर पर सेव नहीं हो सकी। कृपया इंटरनेट चेक करें और फिर से प्रयास करें।',
            'તમારી બિઝનેસ પ્રોફાઈલ સર્વર પર સેવ થઈ શકી નથી. કૃપા કરીને ઈન્ટરનેટ ચેક કરો અને ફરી પ્રયાસ કરો.'
          )
      );
    } finally {
      setIsSubmittingShop(false);
    }
  };

  const handleWhatsAppContact = (shop: RegisteredShop) => {
    const cleanPhone = shop.phone.replace(/\D/g, '');
    const formattedPhone = cleanPhone.length === 10 ? '91' + cleanPhone : cleanPhone;
    const msg = encodeURIComponent(
      `Namaste ${shop.ownerName || shop.name}! 🙏 LocoHelp App par aapki dukan/business list dekh kar contact kar raha hoon.`
    );
    window.open(`https://wa.me/${formattedPhone}?text=${msg}`, '_blank');
  };

  // Only show Admin-approved businesses in public directory (filtered by top-right selected location)
  const filteredShops = registeredShopsList.filter(s => {
    if (!(s.isVerified === true || s.status === 'approved')) return false;
    const isMyOwnShop = Boolean(myBusinessProfile && s.id === myBusinessProfile.id);
    if (!isMyOwnShop && !matchesUserLocationFilter(`${s.area || ''} ${s.address || ''}`, activeLocation)) {
      return false;
    }
    if (!shopSearchQuery.trim()) return true;
    const q = shopSearchQuery.toLowerCase();
    return s.name.toLowerCase().includes(q) || 
           s.categoryLabel.toLowerCase().includes(q) || 
           s.area.toLowerCase().includes(q) ||
           s.description.toLowerCase().includes(q);
  });

  const isHelperApproved = Boolean(myHelperProfile && (myHelperProfile.isVerified === true || myHelperProfile.status === 'approved'));
  const isBusinessApproved = Boolean(myBusinessProfile && (myBusinessProfile.isVerified === true || myBusinessProfile.status === 'approved'));

  return (
    <div
      className="flex flex-col h-full max-h-full min-h-0 bg-[#F8FAFC] dark:bg-slate-900 relative overflow-y-auto overflow-x-hidden overscroll-y-contain transition-colors"
      style={{
        WebkitOverflowScrolling: 'touch',
        touchAction: 'pan-y',
      }}
    >
      
      {/* Top Header Navigation */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-slate-800 sticky top-0 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xl z-20 shadow-xs shrink-0">
        <div className="flex items-center gap-2">
          <button 
            onClick={onBack} 
            className="p-2 -ml-2 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full transition-colors text-slate-700 dark:text-slate-200 cursor-pointer"
            title={tr('Back', 'वापस', 'પાછળ')}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white tracking-tight">
              {tr('Profile', 'प्रोफाइल', 'પ્રોફાઈલ')}
            </h2>
          </div>
        </div>
      </div>

      {/* 3 CORE TABS SELECTOR STRIP */}
      <div className="bg-white dark:bg-slate-850 border-b border-slate-200 dark:border-slate-800 px-3 py-2 sticky top-[53px] z-10 shadow-xs shrink-0">
        <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 dark:bg-slate-900 rounded-2xl">
          <button
            onClick={() => setActiveTab('user')}
            className={`py-2 px-1 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              activeTab === 'user'
                ? 'bg-indigo-600 text-white shadow-md'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <User className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{tr('Simple Profile', 'सामान्य प्रोफाइल', 'સામાન્ય પ્રોફાઈલ')}</span>
          </button>

          <button
            onClick={() => setActiveTab('helper')}
            className={`py-2 px-1 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              activeTab === 'helper'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Wrench className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{tr('Service Expert', 'सर्विस एक्सपर्ट', 'સર્વિસ એક્સપર્ટ')}</span>
          </button>

          <button
            onClick={() => setActiveTab('business')}
            className={`py-2 px-1 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              activeTab === 'business'
                ? 'bg-amber-600 text-white shadow-md'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Store className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{tr('Business Reg.', 'बिज़नेस रजि.', 'બિઝનેસ રજિ.')}</span>
          </button>
        </div>
      </div>

      {/* TAB CONTENT AREA */}
      <div
        className="flex-1 px-3.5 pt-3.5 pb-44 space-y-4"
        style={{
          paddingBottom: 'calc(130px + env(safe-area-inset-bottom, 0px))',
        }}
      >

        {/* ============================================================== */}
        {/* TAB 1: SIMPLE USER PROFILE                                     */}
        {/* ============================================================== */}
        {activeTab === 'user' && (
          <div className="space-y-4">

            {/* Profile Card Header */}
            <div className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs">
              <div className="flex items-start justify-between gap-3">
                <div className="flex flex-col text-left min-w-0 pr-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h1 className="text-lg font-black text-slate-900 dark:text-white tracking-tight truncate">
                      {userName || myHelperProfile?.name || tr('Community Member', 'कम्युनिटी सदस्य', 'કમ્યુનિટી સભ્ય')}
                    </h1>
                    {Boolean(
                      myHelperProfile?.registeredByAdmin ||
                      myHelperProfile?.adminDirectCreate ||
                      String(myHelperProfile?.id || '').startsWith('helper_admin_')
                    ) ? (
                      <span className="text-[10px] bg-indigo-600 text-white font-extrabold px-2 py-0.5 rounded-full flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3" /> {tr('Admin Verified', 'एडमिन वेरिफाइड', 'એડમિન વેરિફાઈડ')}
                      </span>
                    ) : verificationStatus === 'deletion_requested' ? (
                      <span className="text-[10px] bg-rose-600 text-white font-extrabold px-2 py-0.5 rounded-full flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {tr('Deletion Requested', 'हटाने का अनुरोध', 'ડિલીટની વિનંતી')}
                      </span>
                    ) : (verificationStatus === 'pending' && !isHelperApproved) ? (
                      <span className="text-[10px] bg-amber-500 text-white font-extrabold px-2 py-0.5 rounded-full flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {tr('Under Admin Review', 'एडमिन समीक्षा में', 'એડમિન સમીક્ષા હેઠળ')}
                      </span>
                    ) : null}
                  </div>

                  {/* Registered Email Address (Only show real email, never synthetic @phone.locohelp.com) */}
                  {userEmail && !userEmail.toLowerCase().endsWith('@phone.locohelp.com') && (
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 mt-1.5 mb-2 bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 rounded-lg shadow-2xs max-w-full">
                      <Mail className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span className="text-[11px] font-bold text-blue-700 dark:text-blue-300 truncate">
                        {userEmail}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-1 mt-0.5">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <Star key={star} className={`w-3.5 h-3.5 ${star <= 5 ? 'text-amber-400 fill-amber-400' : 'text-slate-200 dark:text-slate-700 fill-slate-200'}`} />
                    ))}
                    <span className="text-xs font-extrabold text-slate-900 dark:text-white ml-1">5.0 / 5.0</span>
                  </div>
                </div>

                {/* Profile Photo */}
                <div className="relative shrink-0 flex flex-col items-center gap-1.5">
                  <div 
                    onClick={() => fileInputRef.current?.click()}
                    className="w-18 h-18 bg-slate-100 dark:bg-slate-800 rounded-full flex items-center justify-center relative overflow-hidden border-2 border-indigo-500/80 shadow-md cursor-pointer group"
                    title={tr('Click to upload profile photo', 'प्रोफाइल फोटो अपलोड करें', 'પ્રોફાઈલ ફોટો અપલોડ કરો')}
                  >
                    {profilePhoto && profilePhoto !== 'https://lh3.googleusercontent.com/a/default-user' ? (
                      <img src={profilePhoto} alt="Profile" loading="lazy" decoding="async" className="w-full h-full object-cover" />
                    ) : (
                      <User className="w-8 h-8 text-slate-400" />
                    )}
                    <div 
                      className="absolute inset-x-0 bottom-0 bg-black/60 group-hover:bg-indigo-600/90 h-5 flex items-center justify-center transition-colors"
                    >
                      <Camera className="w-3 h-3 text-white" />
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isUploadingPhoto}
                    className="px-2 py-0.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/70 hover:bg-indigo-100 text-indigo-600 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-[10px] font-extrabold cursor-pointer transition-colors"
                  >
                    {isUploadingPhoto
                      ? tr('⏳ Saving...', '⏳ सेव हो रहा...', '⏳ સેવ થઈ રહ્યું...')
                      : tr('📷 Change Photo', '📷 फोटो बदलें', '📷 ફોટો બદલો')}
                  </button>
                  <input 
                    type="file" 
                    ref={fileInputRef} 
                    onChange={handlePhotoUpload} 
                    accept="image/*" 
                    className="hidden" 
                  />
                </div>
              </div>
              {photoSavedMsg && (
                <div className="mt-3 p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-extrabold flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  <span>{photoSavedMsg}</span>
                </div>
              )}
              {uploadErrorMsg && (
                <div className="mt-3 p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-extrabold flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                  <span>{uploadErrorMsg}</span>
                </div>
              )}
            </div>



            {/* Existing User Profile View vs Edit Form */}
            {hasExistingUserProfile && !isEditingUserProfile ? (
              <div className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 p-4 rounded-2xl space-y-3.5 shadow-xs">
                <div className="flex items-center justify-end pb-1">
                  <button
                    type="button"
                    onClick={() => setIsEditingUserProfile(true)}
                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300 text-xs font-extrabold flex items-center gap-1.5 hover:bg-indigo-100 transition-colors cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>{tr('Edit Profile', 'प्रोफाइल एडिट करें', 'પ્રોફાઈલ એડિટ કરો')}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-100 dark:border-slate-800">
                    <span className="text-[10px] font-bold text-slate-400 uppercase block">{tr('Full Name', 'पूरा नाम', 'પૂરું નામ')}</span>
                    <span className="font-extrabold text-slate-900 dark:text-white">{userName || myHelperProfile?.name || '—'}</span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-100 dark:border-slate-800">
                    <span className="text-[10px] font-bold text-slate-400 uppercase block">{tr('Mobile Number', 'मोबाइल नंबर', 'મોબાઈલ નંબર')}</span>
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      {(() => {
                        const rawPh = String(userPhone || myHelperProfile?.phone || '').trim();
                        if (!rawPh) return '—';
                        const ten = rawPh.replace(/\D/g, '').slice(-10);
                        return ten.length === 10 ? `+91 ${ten}` : rawPh;
                      })()}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-100 dark:border-slate-800">
                    <span className="text-[10px] font-bold text-slate-400 uppercase block">{tr('Email', 'ईमेल', 'ઈમેલ')}</span>
                    <span className="font-extrabold text-slate-900 dark:text-white break-all">
                      {userEmail && !userEmail.toLowerCase().endsWith('@phone.locohelp.com') ? userEmail : '—'}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-100 dark:border-slate-800">
                    <span className="text-[10px] font-bold text-slate-400 uppercase block">{tr('Location', 'लोकेशन', 'લોકેશન')}</span>
                    <span className="font-extrabold text-slate-900 dark:text-white">
                      {(() => {
                        const reg = getProfileRegisteredLocation();
                        const regLabel = reg.taluka && reg.district ? `${reg.taluka}, ${reg.district}` : '';
                        return userAddress || myHelperProfile?.area || regLabel || '—';
                      })()}
                    </span>
                  </div>
                </div>

                {isSavedNotice && (
                  <p className="text-xs font-bold text-amber-600 dark:text-amber-400 flex items-center gap-1">
                    <Clock className="w-4 h-4 shrink-0" /> {t('prof.reApprovalNotice')}
                  </p>
                )}
              </div>
            ) : (
              /* Simple Profile Create / Edit Form */
              <form onSubmit={handleSaveSimpleProfile} className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 p-4 rounded-2xl space-y-3.5 shadow-xs">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-black uppercase tracking-wider text-slate-400">
                    {hasExistingUserProfile
                      ? tr('Edit / Update Personal Details', 'व्यक्तिगत विवरण अपडेट करें', 'વ્યક્તિગત વિગતો અપડેટ કરો')
                      : tr('Create Personal Profile', 'व्यक्तिगत प्रोफाइल बनाएं', 'વ્યક્તિગત પ્રોફાઈલ બનાવો')}
                  </h3>
                  {hasExistingUserProfile && (
                    <button
                      type="button"
                      onClick={() => {
                        userFormDirtyRef.current = false;
                        setIsEditingUserProfile(false);
                      }}
                      className="text-xs font-bold text-slate-500 hover:text-slate-700 cursor-pointer"
                    >
                      {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                    </button>
                  )}
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    {tr('Your Real Full Name *', 'अपना असली पूरा नाम *', 'તમારું સાચું પૂરું નામ *')}
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input 
                      type="text" 
                      required
                      value={userName} 
                      onChange={(e) => {
                        userFormDirtyRef.current = true;
                        setUserName(e.target.value);
                      }} 
                      placeholder={tr('e.g. Ramesh Kumar', 'उदा. रमेश कुमार', 'દા.ત. રમેશ કુમાર')}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl pl-9 pr-3 py-2 text-xs font-semibold text-slate-900 dark:text-white outline-none focus:border-indigo-500" 
                    />
                  </div>
                </div>

                {/* Smart Location Selector */}
                <SmartLocationPicker
                  value={userAddress}
                  onChange={(val) => {
                    if (userAddress && val !== userAddress) {
                      userFormDirtyRef.current = true;
                    }
                    setUserAddress(val);
                  }}
                  accentColor="indigo"
                />

                {/* Optional Skills / Work Description */}
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    {tr('Work / Skills / Occupation (Optional)', 'आपका काम / व्यवसाय (वैकल्पिक)', 'તમારું કામ / વ્યવસાય (વૈકલ્પિક)')}
                  </label>
                  <input
                    type="text"
                    value={userSkills}
                    onChange={(e) => {
                      userFormDirtyRef.current = true;
                      setUserSkills(e.target.value);
                    }}
                    placeholder={tr('e.g. Teacher, Shopkeeper, Electrician, Student', 'उदा. टीचर, दुकानदार, इलेक्ट्रीशियन, स्टूडेंट', 'દા.ત. શિક્ષક, દુકાનદાર, ઇલેક્ટ્રિશિયન')}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 dark:text-white outline-none focus:border-indigo-500"
                  />
                </div>

                {/* Mandatory Live Selfie Capture */}
                <LiveSelfieCaptureField
                  value={profilePhoto && profilePhoto !== 'https://lh3.googleusercontent.com/a/default-user' ? profilePhoto : ''}
                  onChange={(watermarkedUrl, rawCleanUrl) => {
                    userFormDirtyRef.current = true;
                    setProfilePhoto(watermarkedUrl);
                    if (rawCleanUrl) setRawProfilePhoto(rawCleanUrl);
                    setUploadErrorMsg(null);
                  }}
                  userName={userName || 'Community Member'}
                  entityType="user_profile"
                  required={true}
                  onError={(msg) => setUploadErrorMsg(msg)}
                />

                {/* Optional Visiting Card Upload */}
                <VisitingCardUploadField
                  value={userVisitingCard}
                  onChange={(url) => {
                    userFormDirtyRef.current = true;
                    setUserVisitingCard(url);
                  }}
                  onError={(msg) => setUploadErrorMsg(msg)}
                />

                {/* Phone Privacy Toggle (Private by Default + DB Re-Auth to Make Public) */}
                <PhonePrivacyToggle
                  isPhonePublic={isUserPhonePublic}
                  onChange={(val) => {
                    userFormDirtyRef.current = true;
                    setIsUserPhonePublic(val);
                  }}
                  phoneDisplay={(() => {
                    const rawPh = String(userPhone || getCurrentUser()?.phone || '').trim();
                    const ten = rawPh.replace(/\D/g, '').slice(-10);
                    return ten.length === 10 ? `+91 ${ten}` : rawPh;
                  })()}
                />

                {uploadErrorMsg && (
                  <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-extrabold flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                    <span>{uploadErrorMsg}</span>
                  </div>
                )}

                <button 
                  type="submit" 
                  disabled={isSavingSimpleProfile}
                  className="w-full bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-extrabold py-3.5 rounded-xl transition-all shadow-md flex items-center justify-center gap-2 text-xs cursor-pointer mt-2"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {isSavingSimpleProfile
                      ? tr('Saving Profile...', 'प्रोफाइल सेव हो रही है...', 'પ્રોફાઈલ સેવ થઈ રહી છે...')
                      : isSavedNotice
                      ? tr('Profile Saved Successfully!', 'प्रोफाइल सफलतापूर्वक सेव हो गई!', 'પ્રોફાઈલ સફળતાપૂર્વક સેવ થઈ ગઈ!')
                      : tr('Save Personal Profile', 'प्रोफाइल सेव करें', 'પ્રોફાઈલ સેવ કરો')}
                  </span>
                </button>
              </form>
            )}

          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 2: HELPER PROFILE REGISTRATION & MANAGEMENT               */}
        {/* ============================================================== */}
        {activeTab === 'helper' && (
          <div className="space-y-4">
            
            {/* If Helper Profile already exists and user is not editing: Show Status & Details Card instead of Blank Create Form */}
            {myHelperProfile && !isEditingHelperProfile ? (
              <div className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 rounded-2xl p-4.5 space-y-4 shadow-xs">
                {/* Only show a compact notice if Pending Admin Review */}
                {!isHelperApproved && (
                  <div className="p-3 rounded-2xl border bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 flex items-center gap-2.5">
                    <Clock className="w-4 h-4 text-amber-600 shrink-0" />
                    <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                      {tr('⏳ Under Admin Review', '⏳ एडमिन समीक्षा में', '⏳ એડમિન સમીક્ષા હેઠળ')}
                    </span>
                  </div>
                )}

                {/* Active / Submitted Helper Profile Details */}
                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
                    <div>
                      <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                        <span>{myHelperProfile.name}</span>
                        {Boolean(
                          myHelperProfile.registeredByAdmin ||
                          myHelperProfile.adminDirectCreate ||
                          String(myHelperProfile.id || '').startsWith('helper_admin_')
                        ) ? (
                          <span className="text-[10px] bg-indigo-600 text-white font-extrabold px-2 py-0.5 rounded-full flex items-center gap-1">
                            <ShieldCheck className="w-3 h-3" /> {tr('Admin Verified', 'एडमिन वेरिफाइड', 'એડમિન વેરિફાઈડ')}
                          </span>
                        ) : isHelperApproved ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                        ) : null}
                      </h3>
                    </div>
                    <span className="px-2.5 py-1 rounded-xl bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 text-xs font-black">
                      {myHelperProfile.categoryId === 'other' && myHelperProfile.customCategoryName
                        ? myHelperProfile.customCategoryName
                        : getCategoryName(CATEGORIES.find(c => c.id === myHelperProfile.categoryId), language) || myHelperProfile.categoryId}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    <div className="bg-white dark:bg-slate-850 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                      <span className="text-[10px] text-slate-400 font-bold block">{tr('Mobile Number', 'मोबाइल नंबर', 'મોબાઈલ નંબર')}</span>
                      <span className="font-extrabold text-slate-800 dark:text-slate-200">
                        {(() => {
                          const rawPh = String(myHelperProfile.phone || userPhone || '').trim();
                          if (!rawPh) return '—';
                          const ten = rawPh.replace(/\D/g, '').slice(-10);
                          return ten.length === 10 ? `+91 ${ten}` : rawPh;
                        })()}
                      </span>
                    </div>
                    <div className="bg-white dark:bg-slate-850 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                      <span className="text-[10px] text-slate-400 font-bold block">{tr('Experience', 'अनुभव', 'અનુભવ')}</span>
                      <span className="font-extrabold text-slate-800 dark:text-slate-200">{myHelperProfile.experience || '1 Year'}</span>
                    </div>
                    <div className="col-span-2 bg-white dark:bg-slate-850 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                      <span className="text-[10px] text-slate-400 font-bold block">{tr('Area / Locality', 'क्षेत्र / इलाका', 'વિસ્તાર / સોસાયટી')}</span>
                      <span className="font-extrabold text-slate-800 dark:text-slate-200">{myHelperProfile.area}</span>
                    </div>
                  </div>

                  {Array.isArray(myHelperProfile.skills) && myHelperProfile.skills.length > 0 && (
                    <div>
                      <span className="text-[10px] text-slate-400 font-bold block mb-1">{tr('Skills & Services', 'कौशल और सेवाएं', 'કૌશલ્ય અને સેવાઓ')}</span>
                      <div className="flex flex-wrap gap-1.5">
                        {myHelperProfile.skills.map((sk: string, idx: number) => (
                          <span key={idx} className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-300">
                            {sk}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Edit / Update Profile Button */}
                <button
                  type="button"
                  onClick={() => {
                    populateHelperForm(myHelperProfile);
                    setIsEditingHelperProfile(true);
                  }}
                  className="w-full py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black text-xs shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  <Edit3 className="w-4 h-4" />
                  <span>{tr('Edit / Update Profile', 'प्रोफाइल एडिट / अपडेट करें', 'પ્રોફાઈલ એડિટ / અપડેટ કરો')}</span>
                </button>
              </div>
            ) : (
              /* Helper Registration / Update Form */
              <form onSubmit={handleSaveHelperProfile} className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 p-4.5 rounded-2xl space-y-3.5 shadow-xs">
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
                  <div>
                    <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-1.5">
                      <span>
                        {myHelperProfile
                          ? tr('Update Service Expert Profile', 'सर्विस एक्सपर्ट प्रोफाइल अपडेट करें', 'સર્વિસ એક્સપર્ટ પ્રોફાઈલ અપડેટ કરો')
                          : tr('Service Expert Registration', 'सर्विस एक्सपर्ट रजिस्ट्रेशन', 'સર્વિસ એક્સપર્ટ રજિસ્ટ્રેશન')}
                      </span>
                    </h3>
                  </div>
                  {myHelperProfile && (
                    <button
                      type="button"
                      onClick={() => {
                        helperFormDirtyRef.current = false;
                        setIsEditingHelperProfile(false);
                      }}
                      className="text-xs font-bold text-slate-500 hover:text-slate-700 cursor-pointer"
                    >
                      {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                    </button>
                  )}
                </div>

                {/* 1. Your Name */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Your Name *', 'आपका नाम *', 'તમારું નામ *')}
                  </label>
                  <input 
                    type="text" 
                    required
                    placeholder={tr('e.g. Ramesh Kumar', 'उदा. रमेश कुमार', 'દા.ત. રમેશ કુમાર')}
                    value={helperName}
                    onChange={(e) => {
                      helperFormDirtyRef.current = true;
                      setHelperName(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  />
                </div>

                {/* 2. Work Category Dropdown */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Work Category *', 'काम की श्रेणी *', 'કામની કેટેગરી *')}
                  </label>
                  <select 
                    value={helperCategory}
                    onChange={(e) => {
                      helperFormDirtyRef.current = true;
                      setHelperCategory(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none font-bold"
                  >
                    {CATEGORIES.map(c => (
                      <option key={c.id} value={c.id}>
                        {getCategoryName(c, language)} ({c.nameEn})
                      </option>
                    ))}
                  </select>

                  {helperCategory === 'other' && (
                    <div className="mt-2">
                      <input
                        type="text"
                        required
                        placeholder={tr('Enter Custom Work Category / Profession *', 'अपना कस्टम काम / पेशा दर्ज करें *', 'તમારી કસ્ટમ કામની કેટેગરી / વ્યવસાય લખો *')}
                        value={customCategoryName}
                        onChange={(e) => {
                          helperFormDirtyRef.current = true;
                          setCustomCategoryName(e.target.value);
                        }}
                        className="w-full bg-emerald-50/60 dark:bg-slate-900 border-2 border-emerald-400 dark:border-emerald-600 rounded-xl px-3.5 py-2 text-xs font-bold text-slate-900 dark:text-white focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                {helperErrorMsg && (
                  <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300">
                    ⚠️ {helperErrorMsg}
                  </div>
                )}

                {/* 3. Smart Location Picker */}
                <SmartLocationPicker
                  value={helperArea}
                  onChange={(val) => {
                    if (helperArea && val !== helperArea) {
                      helperFormDirtyRef.current = true;
                    }
                    setHelperArea(val);
                  }}
                  required
                  accentColor="emerald"
                />

                {/* 4. Phone Privacy Toggle */}
                <PhonePrivacyToggle
                  isPhonePublic={isHelperPhonePublic}
                  onChange={(val) => {
                    helperFormDirtyRef.current = true;
                    setIsHelperPhonePublic(val);
                  }}
                  phoneDisplay={helperPhone || userPhone || getCurrentUser()?.phone || ''}
                />

                {/* 5. Experience */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Experience', 'अनुभव', 'અનુભવ')}
                  </label>
                  <select 
                    value={helperExp}
                    onChange={(e) => {
                      helperFormDirtyRef.current = true;
                      setHelperExp(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none font-medium"
                  >
                    <option value="6 Months">{tr('6 Months', '6 महीने', '6 મહિના')}</option>
                    <option value="1 Year">{tr('1 Year', '1 वर्ष', '1 વર્ષ')}</option>
                    <option value="2 Years">{tr('2 Years', '2 वर्ष', '2 વર્ષ')}</option>
                    <option value="3-5 Years">{tr('3 - 5 Years', '3 - 5 वर्ष', '3 - 5 વર્ષ')}</option>
                    <option value="5-10 Years">{tr('5 - 10 Years', '5 - 10 वर्ष', '5 - 10 વર્ષ')}</option>
                    <option value="10+ Years">{tr('10+ Years', '10+ वर्ष', '10+ વર્ષ')}</option>
                  </select>
                </div>

                {/* 6. Skills (Optional) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Skills / Specialties (Optional)', 'कौशल / विशेषज्ञता (वैकल्पिक)', 'કૌશલ્ય / વિશેષતા (વૈકલ્પિક)')}
                  </label>
                  <input 
                    type="text" 
                    placeholder={tr('e.g. Pipe fitting, Tap repair, Water tank cleaning', 'उदा. पाइप फिटिंग, नल रिपेयर, टंकी सफाई', 'દા.ત. પાઈપ ફિટિંગ, નળ રિપેર, ટાંકી સફાઈ')}
                    value={helperSkills}
                    onChange={(e) => {
                      helperFormDirtyRef.current = true;
                      setHelperSkills(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  />
                </div>

                {/* 7. Mandatory Live Camera Selfie Verification */}
                <LiveSelfieCaptureField
                  value={helperIdFrontDoc || (myHelperProfile as any)?.watermarkedSelfieUrl || myHelperProfile?.idDocUrl || ''}
                  onChange={(watermarkedUrl, rawCleanUrl) => {
                    helperFormDirtyRef.current = true;
                    setHelperIdFrontDoc(watermarkedUrl);
                    if (rawCleanUrl) setHelperRawSelfie(rawCleanUrl);
                    setUploadErrorMsg(null);
                    setHelperErrorMsg(null);
                  }}
                  userName={helperName.trim() || userName || 'Service Expert'}
                  entityType="user_profile"
                  required={true}
                  onError={(msg) => setUploadErrorMsg(msg)}
                />

                {/* 8. Visiting Card / Work Photo (Optional) */}
                <VisitingCardUploadField
                  value={helperWorkPhoto || ''}
                  onChange={(url) => {
                    helperFormDirtyRef.current = true;
                    setHelperWorkPhoto(url || null);
                    setUploadErrorMsg(null);
                  }}
                  onError={(msg) => setUploadErrorMsg(msg)}
                />

                {uploadErrorMsg && (
                  <div className="p-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-[11px] font-bold text-rose-700 dark:text-rose-300 flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{uploadErrorMsg}</span>
                  </div>
                )}

                <button 
                  type="submit" 
                  disabled={isSubmittingHelper}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-black py-3.5 rounded-xl transition-all shadow-md flex items-center justify-center gap-2 text-xs cursor-pointer disabled:opacity-60"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {myHelperProfile
                      ? tr('Update Service Expert Profile', 'सर्विस एक्सपर्ट प्रोफाइल अपडेट करें', 'સર્વિસ એક્સપર્ટ પ્રોફાઈલ અપડેટ કરો')
                      : tr('Save Service Expert Profile', 'सर्विस एक्सपर्ट प्रोफाइल सेव करें', 'સર્વિસ એક્સપર્ટ પ્રોફાઈલ સેવ કરો')}
                  </span>
                </button>

              </form>
            )}

          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 3: BUSINESS & VENUE REGISTRATION & LIST                    */}
        {/* ============================================================== */}
        {activeTab === 'business' && (
          <div className="space-y-4">

            {shopSubmitSuccess && (
              <div className="bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 rounded-2xl p-3.5 flex items-start gap-2.5 text-xs font-bold text-amber-900 dark:text-amber-200">
                <Clock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>
                  {tr(
                    'Business registration submitted! Status: Pending Admin Approval. It will appear in the public directory once approved by Admin.',
                    'बिज़नेस रजिस्ट्रेशन सबमिट हो गया! स्टेटस: एडमिन अप्रूवल के लिए पेंडिंग। एडमिन द्वारा अप्रूव होने के बाद यह पब्लिक डायरेक्टरी में दिखेगा।',
                    'બિઝનેસ રજિસ્ટ્રેશન સબમિટ થઈ ગયું! સ્ટેટસ: એડમિન મંજૂરી માટે પેન્ડિંગ. એડમિન દ્વારા મંજૂર થયા પછી તે જાહેર ડિરેક્ટરીમાં દેખાશે.'
                  )}
                </span>
              </div>
            )}

            {/* Existing Business Status Card if user has already registered a business */}
            {myBusinessProfile && !isEditingBusiness ? (
              <div className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 p-4.5 rounded-2xl space-y-3.5 shadow-xs">
                {!isBusinessApproved && (
                  <div className="p-3 rounded-2xl border bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 flex items-center gap-2.5">
                    <Clock className="w-4 h-4 text-amber-600 shrink-0" />
                    <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                      {tr('⏳ Under Admin Review', '⏳ एडमिन समीक्षा में', '⏳ એડમિન સમીક્ષા હેઠળ')}
                    </span>
                  </div>
                )}

                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                      <span>{myBusinessProfile.name}</span>
                      {Boolean(
                        (myBusinessProfile as any).registeredByAdmin ||
                        (myBusinessProfile as any).adminDirectCreate ||
                        String(myBusinessProfile.id || '').startsWith('shop_admin_')
                      ) ? (
                        <span className="text-[10px] bg-indigo-600 text-white font-extrabold px-2 py-0.5 rounded-full flex items-center gap-1">
                          <ShieldCheck className="w-3 h-3" /> {tr('Admin Verified', 'एडमिन वेरिफाइड', 'એડમિન વેરિફાઈડ')}
                        </span>
                      ) : isBusinessApproved ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                      ) : null}
                    </h4>
                    <span className="px-2.5 py-1 rounded-xl bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 text-xs font-black">
                      {myBusinessProfile.categoryLabel}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 font-bold flex items-center gap-1">
                    <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span>{myBusinessProfile.area}{myBusinessProfile.address ? ` • ${myBusinessProfile.address}` : ''}</span>
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    const bizSelfieWatermarked =
                      (myBusinessProfile as any).watermarkedSelfieUrl ||
                      (myBusinessProfile as any).watermarked_selfie_url ||
                      myBusinessProfile.idDocumentWatermarked ||
                      null;
                    const bizSelfieRaw =
                      (myBusinessProfile as any).rawSelfieUrl ||
                      (myBusinessProfile as any).raw_selfie_url ||
                      myBusinessProfile.idDocumentWatermarked ||
                      bizSelfieWatermarked ||
                      null;
                    const bizCard =
                      (myBusinessProfile as any).visitingCardUrl ||
                      (myBusinessProfile as any).visiting_card_url ||
                      (myBusinessProfile.photoUrl &&
                      myBusinessProfile.photoUrl !== bizSelfieWatermarked &&
                      myBusinessProfile.photoUrl !== bizSelfieRaw
                        ? myBusinessProfile.photoUrl
                        : null);
                    const validBizPhotos = (Array.isArray(myBusinessProfile.photos) ? myBusinessProfile.photos : []).filter(
                      (p) => p && p !== bizSelfieWatermarked && p !== bizSelfieRaw
                    );
                    setShopName(myBusinessProfile.name || '');
                    setShopType(myBusinessProfile.type || 'shop');
                    setOwnerName(myBusinessProfile.ownerName || '');
                    setShopPhone(myBusinessProfile.phone || '');
                    setIsShopPhonePublic(Boolean(myBusinessProfile.isPhonePublic === true));
                    setShopTimings(myBusinessProfile.timings || '9:00 AM - 9:00 PM');
                    setShopArea(myBusinessProfile.area || '');
                    setShopAddress(myBusinessProfile.address || '');
                    setShopDescription(myBusinessProfile.description || '');
                    setShopPhoto(bizCard || validBizPhotos[0] || null);
                    setShopPhotos(validBizPhotos.length > 0 ? validBizPhotos : bizCard ? [bizCard] : []);
                    if (bizSelfieWatermarked) setShopIdDoc(bizSelfieWatermarked);
                    if (bizSelfieRaw) setShopRawSelfie(bizSelfieRaw);
                    setIsEditingBusiness(true);
                  }}
                  className="w-full py-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-black text-xs shadow-md flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Edit3 className="w-4 h-4" />
                  <span>{tr('Edit / Update Business Details', 'बिज़नेस विवरण अपडेट करें', 'બિઝનેસ વિગતો અપડેટ કરો')}</span>
                </button>
              </div>
            ) : (
              /* Business Registration Form */
              <form onSubmit={handleRegisterShop} className="bg-white dark:bg-slate-850 border border-slate-200 dark:border-slate-800 p-4.5 rounded-2xl space-y-3.5 shadow-xs">
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
                  <div>
                    <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-1.5">
                      <span>
                        {myBusinessProfile
                          ? tr('Update Business / Shop', 'बिज़नेस / दुकान अपडेट करें', 'બિઝનેસ / દુકાન અપડેટ કરો')
                          : tr('Business / Shop Registration', 'बिज़नेस / दुकान रजिस्ट्रेशन', 'બિઝનેસ / દુકાન રજિસ્ટ્રેશન')}
                      </span>
                    </h3>
                  </div>
                  {myBusinessProfile && (
                    <button
                      type="button"
                      onClick={() => {
                        shopFormDirtyRef.current = false;
                        setIsEditingBusiness(false);
                      }}
                      className="text-xs font-bold text-slate-500 hover:text-slate-700 cursor-pointer"
                    >
                      {tr('Cancel', 'रद्द करें', 'રદ કરો')}
                    </button>
                  )}
                </div>

                {/* 1. Shop Name */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Business / Shop Name *', 'दुकान / बिज़नेस का नाम *', 'દુકાન / બિઝનેસનું નામ *')}
                  </label>
                  <input 
                    type="text" 
                    required
                    placeholder={tr('e.g. Apex Mobile Showroom / City Hospital', 'उदा. एपेक्स मोबाइल शोरूम / सिटी अस्पताल', 'દા.ત. એપેક્સ મોબાઈલ શોરૂમ / સિટી હોસ્પિટલ')}
                    value={shopName}
                    onChange={(e) => {
                      shopFormDirtyRef.current = true;
                      setShopName(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                  />
                </div>

                {/* 2. Shop Category / Type */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Business Type / Category *', 'बिज़नेस का प्रकार / श्रेणी *', 'બિઝનેસનો પ્રકાર / કેટેગરી *')}
                  </label>
                  <select 
                    value={shopType}
                    onChange={(e) => {
                      shopFormDirtyRef.current = true;
                      setShopType(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs font-bold text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                  >
                    {SHOP_TYPES.map(t => (
                      <option key={t.id} value={t.id}>
                        {t.icon} {tr(t.nameEn, t.nameHi, t.nameGu)}
                      </option>
                    ))}
                  </select>

                  {shopType === 'other' && (
                    <div className="mt-2">
                      <input
                        type="text"
                        required
                        placeholder={tr('Enter Custom Business Type / Venue Name *', 'अपना कस्टम बिज़नेस प्रकार दर्ज करें *', 'તમારો કસ્ટમ બિઝનેસ પ્રકાર લખો *')}
                        value={customShopType}
                        onChange={(e) => {
                          shopFormDirtyRef.current = true;
                          setCustomShopType(e.target.value);
                        }}
                        className="w-full bg-amber-50/60 dark:bg-slate-900 border-2 border-amber-400 dark:border-amber-600 rounded-xl px-3.5 py-2 text-xs font-bold text-slate-900 dark:text-white focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                {shopErrorMsg && (
                  <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300">
                    ⚠️ {shopErrorMsg}
                  </div>
                )}

                {/* 3. Owner Name & Timings */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {tr('Owner / Manager Name (Optional)', 'मालिक / मैनेजर का नाम (वैकल्पिक)', 'માલિક / મેનેજરનું નામ (વૈકલ્પિક)')}
                    </label>
                    <input 
                      type="text" 
                      placeholder={tr('Owner Name', 'मालिक का नाम', 'માલિકનું નામ')}
                      value={ownerName}
                      onChange={(e) => {
                        shopFormDirtyRef.current = true;
                        setOwnerName(e.target.value);
                      }}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {tr('Shop Timings (Optional)', 'दुकान का समय (वैकल्पिक)', 'દુકાનનો સમય (વૈકલ્પિક)')}
                    </label>
                    <input 
                      type="text" 
                      placeholder="e.g. 9:00 AM - 9:00 PM"
                      value={shopTimings}
                      onChange={(e) => {
                        shopFormDirtyRef.current = true;
                        setShopTimings(e.target.value);
                      }}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                    />
                  </div>
                </div>

                {/* 4. Smart Location Picker */}
                <SmartLocationPicker
                  value={shopArea}
                  onChange={(val) => {
                    if (shopArea && val !== shopArea) {
                      shopFormDirtyRef.current = true;
                    }
                    setShopArea(val);
                  }}
                  required
                  accentColor="amber"
                />

                {/* 5. Phone Privacy Toggle */}
                <PhonePrivacyToggle
                  isPhonePublic={isShopPhonePublic}
                  onChange={(val) => {
                    shopFormDirtyRef.current = true;
                    setIsShopPhonePublic(val);
                  }}
                  phoneDisplay={shopPhone || userPhone || getCurrentUser()?.phone || ''}
                />

                {/* 6. Address (Optional) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Shop Landmark / Floor (Optional)', 'दुकान का लैंडमार्क (वैकल्पिक)', 'દુકાનનું લેન્ડમાર્ક (વૈકલ્પિક)')}
                  </label>
                  <input 
                    type="text" 
                    placeholder={tr('Shop #12, Ground Floor', 'दुकान नंबर 12, ग्राउंड फ्लोर', 'દુકાન નં. 12, ગ્રાઉન્ડ ફ્લોર')}
                    value={shopAddress}
                    onChange={(e) => {
                      shopFormDirtyRef.current = true;
                      setShopAddress(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                  />
                </div>

                {/* 7. Description (Optional) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Description / Offers / Services (Optional)', 'विवरण / ऑफर / सेवाएं (वैकल्पिक)', 'વિગત / ઓફર / સેવાઓ (વૈકલ્પિક)')}
                  </label>
                  <textarea 
                    rows={2}
                    placeholder={tr('All mobile accessories available. Flat 10% discount on all purchases!', 'सभी सेवाएं और विशेष ऑफर यहाँ लिखें...', 'તમારી બધી સેવાઓ અને ખાસ ઓફર અહીં લખો...')}
                    value={shopDescription}
                    onChange={(e) => {
                      shopFormDirtyRef.current = true;
                      setShopDescription(e.target.value);
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500 focus:outline-none resize-none"
                  />
                </div>

                {/* 8. Multiple Shop Photos Upload (Optional) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {tr('Shop / Business Photos (Optional • Up to 3 photos)', 'दुकान / बिज़नेस की फ़ोटो (वैकल्पिक • 2-3 फ़ोटो)', 'દુકાન / બિઝનેસના ફોટા (વૈકલ્પિક)')}
                  </label>
                  <input 
                    type="file" 
                    multiple
                    accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                    onChange={async (e) => {
                      const files = Array.from(e.target.files || []) as File[];
                      if (files.length === 0) return;
                      setUploadErrorMsg(null);
                      const remainingSlots = 3 - shopPhotos.length;
                      if (remainingSlots <= 0) {
                        setUploadErrorMsg('Maximum 3 shop photos allowed.');
                        e.target.value = '';
                        return;
                      }
                      for (const file of files.slice(0, remainingSlots)) {
                        const check = await validateUploadedFile(file, { allowPdf: false });
                        if (!check.valid) {
                          setUploadErrorMsg(check.error || 'Only safe JPEG, PNG, or WebP images up to 2MB are allowed.');
                          continue;
                        }
                        try {
                          const dataUrl = await compressImageToWebP(file, { maxWidth: 1200, quality: 0.75 });
                          setShopPhotos((prev) => {
                            const updated = [...prev, dataUrl].slice(0, 3);
                            setShopPhoto(updated[0] || null);
                            return updated;
                          });
                        } catch {
                          const reader = new FileReader();
                          reader.onloadend = () => {
                            const dataUrl = reader.result as string;
                            setShopPhotos((prev) => {
                              const updated = [...prev, dataUrl].slice(0, 3);
                              setShopPhoto(updated[0] || null);
                              return updated;
                            });
                          };
                          reader.readAsDataURL(file);
                        }
                      }
                      e.target.value = '';
                    }}
                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-3 file:rounded-xl file:border-0 file:text-xs file:font-bold file:bg-amber-50 file:text-amber-700 dark:file:bg-amber-950 dark:file:text-amber-300 cursor-pointer bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-2 py-1.5"
                  />
                  {shopPhotos.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {shopPhotos.map((photo, idx) => (
                        <div key={idx} className="relative w-24 h-20 rounded-xl overflow-hidden border-2 border-amber-400 shadow-xs">
                          <img src={photo} alt={`Shop Preview ${idx + 1}`} loading="lazy" decoding="async" className="w-full h-full object-cover" />
                          <button 
                            type="button" 
                            onClick={() => {
                              setShopPhotos((prev) => {
                                const next = prev.filter((_, i) => i !== idx);
                                setShopPhoto(next[0] || null);
                                return next;
                              });
                            }}
                            className="absolute top-1 right-1 bg-black/70 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs font-bold cursor-pointer"
                            title="Remove photo"
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 9. Mandatory Owner Live Camera Selfie */}
                <LiveSelfieCaptureField
                  value={shopIdDoc || (myBusinessProfile as any)?.idDocumentWatermarked || ''}
                  onChange={(watermarkedUrl, rawCleanUrl) => {
                    setShopIdDoc(watermarkedUrl);
                    if (rawCleanUrl) setShopRawSelfie(rawCleanUrl);
                    setUploadErrorMsg(null);
                    setShopErrorMsg(null);
                  }}
                  userName={ownerName.trim() || shopName.trim() || 'Business Owner'}
                  entityType="business"
                  required={true}
                  label={tr('📸 Owner Live Selfie', '📸 मालिक की लाइव सेल्फी', '📸 માલિકની લાઈવ સેલ્ફી')}
                  onError={(msg) => setUploadErrorMsg(msg)}
                />

                <button 
                  type="submit" 
                  disabled={isSubmittingShop}
                  className="w-full bg-amber-600 hover:bg-amber-700 text-white font-black py-3.5 rounded-xl transition-all shadow-md flex items-center justify-center gap-2 text-xs cursor-pointer disabled:opacity-60"
                >
                  <Store className="w-4 h-4" />
                  <span>
                    {shopSubmitSuccess
                      ? tr('Submitted for Admin Approval!', 'एडमिन अप्रूवल के लिए सबमिट हो गया!', 'એડમિન મંજૂરી માટે સબમિટ થઈ ગયું!')
                      : (myBusinessProfile
                          ? tr('Update & Submit for Approval', 'अपडेट करें और अप्रूवल के लिए भेजें', 'અપડેટ કરો અને મંજૂરી માટે મોકલો')
                          : tr('Register Business / Venue', 'बिज़नेस / दुकान रजिस्टर करें', 'બિઝનેસ / દુકાન રજિસ્ટર કરો'))}
                  </span>
                </button>

              </form>
            )}
          </div>
        )}

        {/* Logout Option cleanly at the very bottom of the Profile Page */}
        <div className="pt-6 pb-4 border-t border-slate-200 dark:border-slate-800 mt-6">
          <button
            type="button"
            onClick={() => {
              logoutUser().finally(() => {
                onBack();
                window.location.reload();
              });
            }}
            className="w-full flex items-center justify-center gap-2.5 p-4 bg-white dark:bg-slate-850 border border-rose-200 dark:border-rose-900/50 rounded-2xl active:scale-[0.98] transition-all hover:bg-rose-50 dark:hover:bg-rose-950/20 shadow-xs cursor-pointer"
          >
            <LogOut className="w-5 h-5 text-rose-500" />
            <span className="text-rose-600 dark:text-rose-400 font-extrabold tracking-wide text-sm">
              {t('set.logout') || tr('Log Out', 'लॉग आउट (Log Out)', 'લોગ આઉટ (Log Out)')}
            </span>
          </button>
        </div>

        {/* Extra Bottom Spacer so form buttons never hide behind fixed 62px bottom navigation bar */}
        <div className="h-20 shrink-0" />

      </div>

      {/* Helper Profile Approval Confirmation Notice Popup Modal */}
      {showApprovalNoticeModal && (
        <div
          className="fixed inset-x-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto"
          style={{
            position: 'fixed',
            top: '52px',
            left: 0,
            right: 0,
            bottom: 'calc(62px + env(safe-area-inset-bottom, 0px))',
            zIndex: 5000,
          }}
        >
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl p-6 shadow-2xl border border-emerald-200 dark:border-emerald-800 text-center space-y-4 relative z-50 my-auto">
            <div className="w-14 h-14 rounded-2xl bg-emerald-100 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 mx-auto flex items-center justify-center text-3xl shadow-inner">
              ⏳
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                {tr(
                  'Profile Submitted for Admin Approval!',
                  'प्रोफाइल एडमिन अप्रूवल के लिए सबमिट हो गई!',
                  'પ્રોફાઈલ એડમિન મંજૂરી માટે મોકલાઈ ગઈ!'
                )}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-2 leading-relaxed font-medium">
                {tr(
                  'Your Profile & Live Selfie have been recorded successfully and sent to Admin for verification. Once approved, your profile will be active with the Verified Badge (🛡️).',
                  'आपकी प्रोफाइल और लाइव सेल्फी सफलतापूर्वक सेव हो गई है और एडमिन के पास अप्रूवल के लिए भेज दी गई है। एडमिन द्वारा अप्रूव करते ही आपकी प्रोफाइल एक्टिव हो जाएगी।',
                  'તમારી પ્રોફાઈલ અને લાઈવ સેલ્ફી સફળતાપૂર્વક સેવ થઈ ગઈ છે અને એડમિન પાસે મંજૂરી માટે મોકલવામાં આવી છે.'
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowApprovalNoticeModal(false)}
              className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs shadow-md shadow-emerald-600/20 active:scale-95 transition-all cursor-pointer"
            >
              {tr('Okay, Understood', 'ठीक है, समझ गया', 'બરાબર, સમજી ગયો')}
            </button>
          </div>
        </div>
      )}

      {/* Identity Verification Modal */}
      <IdentityVerificationModal
        isOpen={isVerificationModalOpen}
        onClose={() => setIsVerificationModalOpen(false)}
        entityType="user_profile"
        entityId={getCurrentUser().uid}
        entityName={userName}
        onVerificationSubmitted={(_status, liveSelfieUrl, visitingCardUrl) => {
          setVerificationStatus('pending');
          if (liveSelfieUrl) setProfilePhoto(liveSelfieUrl);
          if (visitingCardUrl) setUserVisitingCard(visitingCardUrl);
        }}
      />

    </div>
  );
}
