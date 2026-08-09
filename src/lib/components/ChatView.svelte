<script lang="ts">
  import type { Message, Conversation } from "$lib/db/db";
  import { messageRepo } from "$lib/db/MessageRepository";
  import { profileRepo } from "$lib/db/ProfileRepository";
  import { messagingService } from "$lib/core/Messaging";
  import { ensureDefaultBlossomServersForCurrentUser } from "$lib/core/DefaultBlossomServers";
  import { getImageMetadata, getVideoMetadata } from "$lib/utils/mediaMetadata";
  import { runtimeConfig } from "$lib/core/runtimeConfig";
  import Avatar from "./Avatar.svelte";
  import GroupAvatar from "./GroupAvatar.svelte";
  import GroupMembersModal from "./GroupMembersModal.svelte";
  import EditGroupNameModal from "./EditGroupNameModal.svelte";
  import { contactRepo } from "$lib/db/ContactRepository";
  import { conversationRepo } from "$lib/db/ConversationRepository";
  import MessageContent from "./MessageContent.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import ChatContextMenu from "./ChatContextMenu.svelte";
  import { exportChatToHtml } from "$lib/core/ChatExporter";
  import MessageReactions from "./MessageReactions.svelte";
  import MediaUploadButton from "./MediaUploadButton.svelte";
  import AttachmentPreviewModal from "./AttachmentPreviewModal.svelte";
  import VoiceMessageSheet from "./VoiceMessageSheet.svelte";
  import { currentUser } from "$lib/stores/auth";
  import { clearChatUnread, getUnreadSnapshot, isActivelyViewingConversation } from "$lib/stores/unreadMessages";
  import { emojis } from "$lib/utils/emojis";
  import { goto } from '$app/navigation';
  import { hapticLightImpact, hapticSelection } from '$lib/utils/haptics';
  import { tapSoundClick } from '$lib/utils/tapSound';
  import { copyTextToClipboard } from '$lib/utils/clipboard';
import { isAndroidCapacitorShell, blur } from '$lib/utils/platform';
import { overscroll } from '$lib/utils/overscroll';
import { navigateWithTransition } from '$lib/utils/viewTransition';
  import { lastRelaySendStatus, clearRelayStatus } from '$lib/stores/sending';
  import { readReceiptsStore, updateReadReceipt } from '$lib/stores/readReceipts';
  import { reactionsStore } from '$lib/stores/reactions';
  import { reactionRepo } from '$lib/db/ReactionRepository';
  import { openProfileModal } from '$lib/stores/modals';
  import { openImageViewer } from '$lib/stores/imageViewer';
  import { onDestroy, onMount } from 'svelte';
  import { fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { nativeDialogService, isAndroidNative, isMobileWeb } from '$lib/core/NativeDialogs';
  import { t } from '$lib/i18n';
  import { get } from 'svelte/store';
  import { tick } from 'svelte';
  import { buildChatHistorySearchResults } from '$lib/core/chatHistorySearch';
  import { getRelativeTime as getRelativeTimeUtil } from '$lib/utils/time';
  import { favoriteEventIds, toggleFavorite } from '$lib/stores/favorites';
  import { archivedConversationIds, toggleArchive } from '$lib/stores/archive';
  import { getCurrentPosition } from '$lib/core/LocationService';
  import { isVoiceRecordingSupported } from '$lib/core/VoiceRecorder';
  import { generateGroupTitle } from '$lib/db/ConversationRepository';
  import { resolveDisplayName, resolveMentionLabel } from '$lib/core/nameUtils';
  import Button from '$lib/components/ui/Button.svelte';
  import Textarea from '$lib/components/ui/Textarea.svelte';
  import CircularProgress from '$lib/components/ui/CircularProgress.svelte';
  import UploadProgressOverlay from '$lib/components/UploadProgressOverlay.svelte';
  import { setUploadPhase, setUploadPercent, clearUploadProgress } from '$lib/stores/uploadProgress';
  import { voiceCallService } from '$lib/core/voiceCall/VoiceCallService';
  import { CALL_HISTORY_KIND } from '$lib/core/voiceCall/constants';
  import {
    evaluateFullScreenIntentPermission,
    recordFsiPermissionSkipped
  } from '$lib/core/voiceCall/fullScreenIntentPermission';
  import FullScreenIntentPermissionModal from '$lib/components/FullScreenIntentPermissionModal.svelte';
  import CallEventMessage from './CallEventMessage.svelte';

   let {
     messages = [],
     partnerNpub,
     isGroup = false,
     groupConversation = null,
     onLoadMore,
     isFetchingHistory = false,
      canRequestNetworkHistory = false,
      onRequestNetworkHistory,
      networkHistoryStatus = 'idle',
      networkHistorySummary = null,
       initialSharedMedia = null,
       initialSharedText = null,
       highlightEventId = undefined
   } = $props<{
     messages: Message[];
     partnerNpub?: string;
     isGroup?: boolean;
     groupConversation?: Conversation | null;
     onLoadMore?: () => void;
     isFetchingHistory?: boolean;
     canRequestNetworkHistory?: boolean;
     onRequestNetworkHistory?: () => void;
      networkHistoryStatus?: 'idle' | 'loading' | 'no-more' | 'error';
      networkHistorySummary?: { eventsFetched: number; messagesSaved: number; messagesForChat: number } | null;
       initialSharedMedia?: { file: File; mediaType: 'image' | 'video' | 'audio' } | null;
       initialSharedText?: string | null;
       highlightEventId?: string;
   }>();
   
   // Group chat display state
   let groupTitle = $state<string>('');
   let showMembersModal = $state(false);
   let showEditNameModal = $state(false);
   let pendingGroupSubject = $state<string | null>(null);
   let showNameSavedToast = $state(false);
   let nameSavedToastTimeout: ReturnType<typeof setTimeout> | null = null;
   // Cache participant profiles: { name, picture }
   let participantProfiles = $state<Map<string, { name: string; picture?: string }>>(new Map());
   
   // Load group title and participant profiles
   $effect(() => {
       if (!isGroup || !groupConversation) {
           groupTitle = '';
           return;
       }
       
       // Use subject if available, otherwise generate from participant names
       if (groupConversation.subject) {
           groupTitle = groupConversation.subject;
       } else {
           // Generate title from participant names
           void (async () => {
               const names = await Promise.all(
                   groupConversation.participants
                       .filter((p: string) => p !== $currentUser?.npub)
                       .slice(0, 5)
                        .map(async (npub: string) => {
                            const profile = await profileRepo.getProfileIgnoreTTL(npub);
                            const name = resolveDisplayName(profile?.metadata, npub);
                            const picture = profile?.metadata?.picture;
                            participantProfiles.set(npub, { name, picture });
                            return name;
                       })
               );
               groupTitle = generateGroupTitle(names);
               participantProfiles = new Map(participantProfiles);
           })();
       }
   });
   
   // Helper to get participant name from cache or npub
   function getParticipantName(npub: string): string {
       return participantProfiles.get(npub)?.name || npub.slice(0, 8) + '...';
   }
   
   // Helper to get participant picture from cache
   function getParticipantPicture(npub: string): string | undefined {
       return participantProfiles.get(npub)?.picture;
   }
   
   // Load participant profile on demand (for message sender attribution)
   async function loadParticipantProfile(npub: string): Promise<{ name: string; picture?: string }> {
       if (participantProfiles.has(npub)) {
           return participantProfiles.get(npub)!;
       }
        const profile = await profileRepo.getProfileIgnoreTTL(npub);
        const name = resolveDisplayName(profile?.metadata, npub);
        const picture = profile?.metadata?.picture;
        const profileData = { name, picture };
        participantProfiles.set(npub, profileData);
       participantProfiles = new Map(participantProfiles);
       return profileData;
   }
   
    // Re-read all group participant profiles from DB (called after profiles-updated event)
    async function refreshGroupParticipantProfiles(participants: string[]) {
        const others = participants.filter((p: string) => p !== $currentUser?.npub);
        for (const npub of others) {
             const profile = await profileRepo.getProfileIgnoreTTL(npub);
             const name = resolveDisplayName(profile?.metadata, npub);
             const picture = profile?.metadata?.picture;
             participantProfiles.set(npub, { name, picture });
        }
        participantProfiles = new Map(participantProfiles);

        // Update group title if it's auto-generated (no explicit subject)
        if (groupConversation && !groupConversation.subject) {
            const names = others.slice(0, 5).map(npub => {
                const p = participantProfiles.get(npub);
                return p?.name || npub.slice(0, 8) + '...';
            });
            groupTitle = generateGroupTitle(names);
        }
    }

    // Load profiles for all message senders in view
    $effect(() => {
       if (!isGroup || !messages.length) return;
       
       // Collect unique sender npubs that we don't have profiles for
       const unknownSenders = new Set<string>();
       for (const msg of messages) {
           if (msg.senderNpub && !participantProfiles.has(msg.senderNpub)) {
               unknownSenders.add(msg.senderNpub);
           }
       }
       
        // Load profiles for unknown senders
        if (unknownSenders.size > 0) {
            void (async () => {
                for (const npub of unknownSenders) {
                    await loadParticipantProfile(npub);
                }
            })();
        }
    });

    // Handle saving group name
    async function handleSaveGroupName(newName: string): Promise<void> {
        if (!groupConversation) return;
        
        // Clear any existing toast timeout
        if (nameSavedToastTimeout) {
            clearTimeout(nameSavedToastTimeout);
            nameSavedToastTimeout = null;
        }
        
        if (newName === '') {
            // Clear subject - revert to auto-generated name
            await conversationRepo.updateSubject(groupConversation.id, '');
            pendingGroupSubject = ''; // Empty string signals to clear subject in next message
            // Regenerate title from participant names
            const names = await Promise.all(
                groupConversation.participants
                    .filter((p: string) => p !== $currentUser?.npub)
                    .slice(0, 5)
                    .map(async (npub: string) => {
                         const profile = await profileRepo.getProfileIgnoreTTL(npub);
                         return resolveDisplayName(profile?.metadata, npub);
                    })
            );
            groupTitle = generateGroupTitle(names);
        } else {
            // Set new subject
            await conversationRepo.updateSubject(groupConversation.id, newName);
            pendingGroupSubject = newName;
            groupTitle = newName;
        }
        
        // Show toast
        showNameSavedToast = true;
        nameSavedToastTimeout = setTimeout(() => {
            showNameSavedToast = false;
            nameSavedToastTimeout = null;
        }, 4000);
    }
 
    let inputText = $state("");

  // Chat history search
  let isSearchOpen = $state(false);
  let searchQuery = $state("");
  let mobileSearchInput = $state<HTMLInputElement | null>(null);
  let desktopSearchInput = $state<HTMLInputElement | null>(null);
  let searchResults = $state<Message[]>([]);
  let isSearchingHistory = $state(false);
  let searchDebounceId: ReturnType<typeof setTimeout> | null = null;
  let searchToken = 0;
  let isSearchActive = $derived(searchQuery.trim().length >= 3);

  // Chat header three-dot menu
  let chatMenu = $state<{ isOpen: boolean; x: number; y: number }>({ isOpen: false, x: 0, y: 0 });

  function cancelPendingSearch() {
    searchToken += 1;
    isSearchingHistory = false;

    if (searchDebounceId) {
      clearTimeout(searchDebounceId);
      searchDebounceId = null;
    }
  }

  function closeSearch() {
    cancelPendingSearch();
    isSearchOpen = false;
    searchQuery = "";
    searchResults = [];
  }

  async function openSearch() {
    isSearchOpen = true;
    await tick();
    const isMobile = window.matchMedia('(max-width: 767px)').matches;
    if (isMobile) {
      mobileSearchInput?.focus();
    } else {
      desktopSearchInput?.focus();
    }
  }

  function toggleSearch() {
    if (isSearchOpen) {
      closeSearch();
      return;
    }

    openSearch();
  }

  function handleSearchKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') {
      return;
    }

    e.preventDefault();
    hapticSelection();
    closeSearch();
  }

  // Close the search overlay when the user taps anywhere in the chat
  // outside of the search input itself, the 3-dot menu button, or the
  // portaled chat menu (which lives outside this root).
  // We use pointerdown without preventDefault so the same gesture can still
  // focus the input bar, tap a message, etc.
  function handleChatClickAway(e: PointerEvent) {
    if (!isSearchOpen) return;

    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    if (target.closest('[data-search-keep="true"]')) {
      return;
    }

    closeSearch();
  }

  function openChatMenu(e: MouseEvent) {
    const target = e.currentTarget as HTMLElement | null;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    // Right-align the menu to the button: ChatContextMenu's reposition action
    // treats (x, y) as the menu's top-left, so subtract the menu's min-width
    // (160px, see ChatContextMenu.svelte) from rect.right to anchor the menu's
    // right edge to the button's right edge. Viewport clamping in the menu
    // still handles overflow if the constant ever drifts.
    const ESTIMATED_MENU_WIDTH = 160;
    chatMenu = {
      isOpen: true,
      x: rect.right - ESTIMATED_MENU_WIDTH,
      y: rect.bottom + 4,
    };
  }

  function closeChatMenu() {
    chatMenu.isOpen = false;
  }

  function handleMenuSearch() {
    closeChatMenu();
    openSearch();
  }

  async function handleMenuExport() {
    if (!chatArchiveId) return;
    closeChatMenu();
    try {
      await exportChatToHtml(chatArchiveId);
    } catch (err) {
      console.error('Export failed:', err);
    }
  }

  function handleMenuArchive() {
    if (!chatArchiveId) return;
    toggleArchive(chatArchiveId);
    closeChatMenu();
  }

  function escapeHtml(value: string): string {
    return value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlightPlainTextToHtml(text: string, query: string): string {
    const needle = query.trim();
    if (!needle) {
      return escapeHtml(text);
    }

    const regex = new RegExp(escapeRegExp(needle), 'gi');
    const markClass = 'bg-yellow-200/70 dark:bg-yellow-400/20 rounded px-0.5';

    let result = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;

      result += escapeHtml(text.slice(lastIndex, start));
      result += `<mark class="${markClass}">${escapeHtml(text.slice(start, end))}</mark>`;

      lastIndex = end;
    }

    result += escapeHtml(text.slice(lastIndex));
    return result;
  }

  // Reset search when switching conversations
  $effect(() => {
    partnerNpub;
    closeSearch();
  });

  // Debounced IndexedDB filtering
  $effect(() => {
    const partner = partnerNpub;
    const query = searchQuery.trim();
    messages.length;

    if (typeof window === 'undefined') {
      return;
    }

    if (!partner || partner === 'ALL' || query.length < 3) {
      cancelPendingSearch();
      searchResults = [];
      return;
    }

    if (searchDebounceId) {
      clearTimeout(searchDebounceId);
      searchDebounceId = null;
    }

    const currentToken = ++searchToken;
    isSearchingHistory = true;

    searchDebounceId = setTimeout(() => {
      void (async () => {
        try {
          const allMessages = await messageRepo.getAllMessagesFor(partner);

          if (currentToken !== searchToken) {
            return;
          }

          searchResults = buildChatHistorySearchResults(allMessages, query);
        } catch (e) {
          console.error('Chat history search failed:', e);
          if (currentToken === searchToken) {
            searchResults = [];
          }
        } finally {
          if (currentToken === searchToken) {
            isSearchingHistory = false;
          }
        }
      })();
    }, 250);
  });

  let partnerName = $state("");
  let partnerPicture = $state<string | undefined>(undefined);
  let myPicture = $state<string | undefined>(undefined);
  let isSending = $state(false);
  let optimisticMessages = $state<Message[]>([]);
  let displayMessages = $derived(
    isSearchActive ? searchResults : [...messages, ...optimisticMessages],
  );
  let isDestroyed = false;

  function revokeOptimisticResources(msg: Message) {
    if (typeof window === 'undefined') {
      return;
    }

    if (msg.fileUrl && msg.fileUrl.startsWith('blob:')) {
      URL.revokeObjectURL(msg.fileUrl);
    }
  }

  function makeOptimisticEventId(): string {
    return `optimistic:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  }

  function isPersistedMatch(optimistic: Message, persisted: Message): boolean {
    if (persisted.direction !== 'sent') return false;
    if ((persisted.rumorKind || 14) !== (optimistic.rumorKind || 14)) return false;
    if (persisted.sentAt !== optimistic.sentAt) return false;

    // For group messages, match on conversationId instead of recipientNpub
    if (optimistic.conversationId && persisted.conversationId) {
      if (persisted.conversationId !== optimistic.conversationId) return false;
    } else {
      // For 1-on-1 messages, match on recipientNpub
      if (persisted.recipientNpub !== optimistic.recipientNpub) return false;
    }

    if ((optimistic.rumorKind || 14) === 14) {
      return persisted.message === optimistic.message;
    }

    // Kind 15: attachment placeholder
    return (persisted.fileType || '') === (optimistic.fileType || '');
  }

  $effect(() => {
    const persistedMessages: Message[] = messages;
    if (optimisticMessages.length === 0) {
      return;
    }

    const remaining: Message[] = [];
    for (const optimistic of optimisticMessages) {
      const hasPersisted = persistedMessages.some((m: Message) => isPersistedMatch(optimistic, m));
      if (hasPersisted) {
        revokeOptimisticResources(optimistic);
      } else {
        remaining.push(optimistic);
      }
    }

    if (remaining.length !== optimisticMessages.length) {
      optimisticMessages = remaining;
    }
  });

   onDestroy(() => {
     isDestroyed = true;
     cancelPendingSearch();
     for (const optimistic of optimisticMessages) {
       revokeOptimisticResources(optimistic);
     }
   });

  let chatRoot = $state<HTMLElement>(undefined!);
  let chatContainer = $state<HTMLElement>(undefined!);
  let inputElement = $state<HTMLTextAreaElement>(undefined!);
  let inputBarElement = $state<HTMLElement>(undefined!);
  let currentTime = $state(Date.now());
   let relayStatusTimeout: number | null = null;
   
    let previousScrollHeight = 0;
    let isLoadingMore = false;

    let unreadSnapshotMessageIds = $state<string[]>([]);
    let activeHighlightMessageIds = $state<string[]>([]);
    let unreadSnapshotMessageSet = $derived(new Set(unreadSnapshotMessageIds));
    let activeHighlightMessageSet = $derived(new Set(activeHighlightMessageIds));

    // Track whether we have a pending highlight scroll (suppresses auto-scroll-to-bottom)
    let highlightPending = $state(false);
    let highlightCompleted = $state(false);

    // Reset highlight tracking when highlightEventId changes
    $effect(() => {
      if (highlightEventId) {
        highlightPending = true;
        highlightCompleted = false;
      } else {
        highlightPending = false;
        highlightCompleted = false;
      }
    });

    function clearEphemeralHighlights() {
      activeHighlightMessageIds = [];
    }

    // Scroll to and highlight a specific message by eventId (used by favorites navigation)
    // This effect re-runs whenever displayMessages changes, retrying until the element is in the DOM
    $effect(() => {
      if (!highlightEventId || highlightCompleted || !chatContainer) return;
      // Track displayMessages.length so we re-run when messages load
      if (displayMessages.length === 0) return;
      
      // Wait for DOM to render the new messages
      tick().then(() => {
        if (!chatContainer || highlightCompleted) return;
        const el = chatContainer.querySelector(`[data-event-id="${highlightEventId}"]`);
        if (el) {
          highlightCompleted = true;
          highlightPending = false;
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          // Add temporary highlight
          activeHighlightMessageIds = [highlightEventId];
          setTimeout(() => {
            activeHighlightMessageIds = activeHighlightMessageIds.filter(id => id !== highlightEventId);
          }, 3000);
        }
      });
    });

    function clearUnreadMarkersForChat() {
      if (!$currentUser) return;
      
      // Use conversationId for groups, partnerNpub for 1-on-1
      const chatKey = isGroup ? groupConversation?.id : partnerNpub;
      if (!chatKey) return;

      clearChatUnread($currentUser.npub, chatKey);
      unreadSnapshotMessageIds = [];
      clearEphemeralHighlights();
    }

    $effect(() => {
      const user = $currentUser;
      // Use conversationId for groups, partnerNpub for 1-on-1
      const chatKey = isGroup ? groupConversation?.id : partnerNpub;
      if (!user || !chatKey) {
        unreadSnapshotMessageIds = [];
        clearEphemeralHighlights();
        return;
      }

      const snapshot = getUnreadSnapshot(user.npub, chatKey);
      unreadSnapshotMessageIds = Array.from(snapshot.messages);
      clearEphemeralHighlights();

      clearChatUnread(user.npub, chatKey);
    });

    // Hydrate read receipt store from DB for the current conversation partner
    $effect(() => {
      const partner = partnerNpub;
      if (!partner || isGroup) return;

      reactionRepo.getReadReceiptForAuthor(partner).then(async (reaction) => {
        console.log('[ReadReceipt] hydration for', partner, 'result:', reaction);
        if (!reaction) return;
        const targetMsg = await messageRepo.getMessageByRumorId(reaction.targetEventId);
        if (targetMsg && targetMsg.direction === 'sent') {
          updateReadReceipt(partner, reaction.targetEventId, targetMsg.sentAt);
          console.log('[ReadReceipt] hydrated from DB', { sentAt: targetMsg.sentAt });
        }
      });
    });

    onMount(() => {
      const handleBlur = () => {
        clearEphemeralHighlights();
      };

      const handleFocus = () => {
        // Clear unread state when window regains focus while viewing a chat
        // This handles the case where messages arrive while the window is in background
        if (!$currentUser) return;
        const chatKey = isGroup ? groupConversation?.id : partnerNpub;
        if (chatKey) {
          clearChatUnread($currentUser.npub, chatKey);
        }
      };

      const handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          // Clear unread state when app becomes visible while viewing a chat
          // This handles the case where messages arrive while the window is minimized
          if (!$currentUser) return;
          const chatKey = isGroup ? groupConversation?.id : partnerNpub;
          if (chatKey) {
            clearChatUnread($currentUser.npub, chatKey);
          }
        } else {
          clearEphemeralHighlights();
        }
      };

      const handleNewMessage = (event: Event) => {
        const partner = partnerNpub;
        if (!partner) {
          return;
        }

        const custom = event as CustomEvent<{ recipientNpub?: string; direction?: string; eventId?: string }>;
        const { recipientNpub, direction, eventId } = custom.detail || {};

        if (direction !== 'received' || !eventId || recipientNpub !== partner) {
          return;
        }

        if (!isActivelyViewingConversation(partner)) {
          return;
        }

        if (!activeHighlightMessageIds.includes(eventId)) {
          activeHighlightMessageIds = [...activeHighlightMessageIds, eventId];
        }
      };

      const handleProfilesUpdated = () => {
        fetchPartnerProfile();
        if (isGroup && groupConversation?.participants) {
          void refreshGroupParticipantProfiles(groupConversation.participants);
        }
      };

      window.addEventListener('blur', handleBlur);
      window.addEventListener('focus', handleFocus);
      window.addEventListener('nospeak:new-message', handleNewMessage);
      window.addEventListener('nospeak:profiles-updated', handleProfilesUpdated);
      document.addEventListener('visibilitychange', handleVisibilityChange);

      // Set initial padding based on actual input bar height
      tick().then(() => updateInputBarPadding());

      return () => {
        window.removeEventListener('blur', handleBlur);
        window.removeEventListener('focus', handleFocus);
        window.removeEventListener('nospeak:new-message', handleNewMessage);
        window.removeEventListener('nospeak:profiles-updated', handleProfilesUpdated);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    });
    
    // Single-file media preview state
  let showMediaPreview = $state(false);
  let pendingMediaFile = $state<File | null>(null);
  let pendingMediaType = $state<'image' | 'video' | 'audio' | 'file' | null>(null);
  let pendingMediaObjectUrl = $state<string | null>(null);
  let pendingMediaCaption = $state("");
  let pendingMediaError = $state<string | null>(null);
  let pendingMediaServersHint = $state<string | null>(null);
  let isEnsuringMediaServers = $state(false);

  let showLocationPreview = $state(false);
  let pendingLocation = $state<{ latitude: number; longitude: number } | null>(null);

  let showVoiceSheet = $state(false);


  // Context menu state
  let contextMenu = $state({
    isOpen: false,
    x: 0,
    y: 0,
    message: null as Message | null,
  });
  let longPressTimer: number | null = null;
  const isAndroidShell = isAndroidCapacitorShell();
  const isMobileLayout = isAndroidShell || isMobileWeb();
  const useSmallAvatars = isMobileLayout;

  // On Android, scroll to bottom when the keyboard opens. The native
  // bottomMargin resize removes the browser's automatic scroll-into-view
  // behaviour, so we need to do it ourselves.
  $effect(() => {
      if (!isAndroidShell) return;

      const vv = window.visualViewport;
      if (!vv) return;

      let previousHeight = vv.height;

      function onViewportResize() {
          if (!vv) return;
          const currentHeight = vv.height;
          if (currentHeight < previousHeight) {
              scrollToBottom();
          }
          previousHeight = currentHeight;
      }

      vv.addEventListener('resize', onViewportResize);

      return () => {
          vv.removeEventListener('resize', onViewportResize);
      };
  });

  // Emoji picker state
  let showEmojiPicker = $state(false);
  let emojiSearch = $state("");
  let emojiSelectedIndex = $state(0);
  let filteredEmojis = $derived(
    emojiSearch
      ? emojis
          .filter((e) =>
            e.name.toLowerCase().includes(emojiSearch.toLowerCase()),
          )
          .slice(0, 5)
      : [],
  );

  // Mention picker state
  interface MentionCandidate {
    npub: string;
    name: string;
    displayLabel: string;
    picture?: string;
  }

  let showMentionPicker = $state(false);
  let mentionSearch = $state("");
  let mentionSelectedIndex = $state(0);
  let mentionCandidates = $state<MentionCandidate[]>([]);

  let filteredMentions = $derived(
    showMentionPicker
      ? (mentionSearch
          ? mentionCandidates.filter((c) => {
              const q = mentionSearch.toLowerCase();
              return c.name.toLowerCase().includes(q)
                || c.displayLabel.toLowerCase().includes(q)
                || c.npub.toLowerCase().includes(q);
            })
          : mentionCandidates
        ).slice(0, 5)
      : [],
  );

  // Load mention candidates from contacts + group participants
  $effect(() => {
    // Track reactive dependencies
    const conv = groupConversation;
    const user = $currentUser;

    void (async () => {
      const contacts = await contactRepo.getContacts();
      const npubSet = new Set<string>();
      const candidates: MentionCandidate[] = [];

      // Add all contacts
      for (const c of contacts) {
        if (user && c.npub === user.npub) continue;
        npubSet.add(c.npub);
        const profile = await profileRepo.getProfileIgnoreTTL(c.npub);
        const name = resolveDisplayName(profile?.metadata, c.npub);
        const displayLabel = resolveMentionLabel(profile?.metadata, c.npub);
        candidates.push({ npub: c.npub, name, displayLabel, picture: profile?.metadata?.picture });
      }

      // Add group participants not already in contacts
      if (isGroup && conv?.participants) {
        for (const npub of conv.participants) {
          if (user && npub === user.npub) continue;
          if (npubSet.has(npub)) continue;
          npubSet.add(npub);
          const profile = await profileRepo.getProfileIgnoreTTL(npub);
          const name = resolveDisplayName(profile?.metadata, npub);
          const displayLabel = resolveMentionLabel(profile?.metadata, npub);
          candidates.push({ npub, name, displayLabel, picture: profile?.metadata?.picture });
        }
      }

      candidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      mentionCandidates = candidates;
    })();
  });


  function handleInput(e: Event) {
    const input = e.target as HTMLTextAreaElement;

    // Auto-resize
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 150) + "px";
    updateInputBarPadding();

    const cursorPosition = input.selectionStart || 0;
    const textBeforeCursor = inputText.slice(0, cursorPosition);

    // Find the last word segment before cursor for emoji picker
    const emojiMatch = textBeforeCursor.match(/:(\w*)$/);

    // Check for @mention trigger (@ at start of input or after whitespace)
    const mentionMatch = textBeforeCursor.match(/(?:^|\s)@(\w*)$/);

    if (emojiMatch) {
      showEmojiPicker = true;
      emojiSearch = emojiMatch[1];
      emojiSelectedIndex = 0;
      // Mutual exclusion: close mention picker
      showMentionPicker = false;
    } else if (mentionMatch) {
      showMentionPicker = true;
      mentionSearch = mentionMatch[1];
      mentionSelectedIndex = 0;
      // Mutual exclusion: close emoji picker
      showEmojiPicker = false;
    } else {
      showEmojiPicker = false;
      showMentionPicker = false;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    // Mention picker keyboard navigation
    if (showMentionPicker && filteredMentions.length > 0) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        mentionSelectedIndex =
          (mentionSelectedIndex - 1 + filteredMentions.length) %
          filteredMentions.length;
        return;
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        mentionSelectedIndex = (mentionSelectedIndex + 1) % filteredMentions.length;
        return;
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectMention(filteredMentions[mentionSelectedIndex]);
        return;
      } else if (e.key === "Escape") {
        showMentionPicker = false;
        return;
      }
    }

    // Emoji picker keyboard navigation
    if (showEmojiPicker && filteredEmojis.length > 0) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        emojiSelectedIndex =
          (emojiSelectedIndex - 1 + filteredEmojis.length) %
          filteredEmojis.length;
        return;
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        emojiSelectedIndex = (emojiSelectedIndex + 1) % filteredEmojis.length;
        return;
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectEmoji(filteredEmojis[emojiSelectedIndex]);
        return;
      } else if (e.key === "Escape") {
        showEmojiPicker = false;
        return;
      }
    }

    if (e.key === "Enter") {
      if (isMobileLayout) {
        // Mobile: Ctrl+Enter sends, plain Enter inserts newline (default)
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          send();
        }
      } else {
        // Desktop: Enter sends, Ctrl+Enter inserts newline
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const start = inputElement?.selectionStart ?? inputText.length;
          const end = inputElement?.selectionEnd ?? inputText.length;
          inputText = inputText.slice(0, start) + "\n" + inputText.slice(end);
          tick().then(() => {
            if (inputElement) {
              inputElement.selectionStart = inputElement.selectionEnd = start + 1;
              inputElement.style.height = "auto";
              inputElement.style.height = Math.min(inputElement.scrollHeight, 150) + "px";
              updateInputBarPadding();
            }
          });
          return;
        }
        e.preventDefault();
        send();
      }
    }
  }

  function selectEmoji(emoji: { name: string; char: string }) {
    if (!inputElement) return;

    const cursorPosition = inputElement.selectionStart || 0;
    const textBeforeCursor = inputText.slice(0, cursorPosition);
    const textAfterCursor = inputText.slice(cursorPosition);

    // Replace the :search part with the emoji
    const match = textBeforeCursor.match(/:(\w*)$/);
    if (match) {
      const prefix = textBeforeCursor.slice(0, match.index);
      inputText = prefix + emoji.char + " " + textAfterCursor;

      // Restore focus and cursor position
      setTimeout(() => {
        const newCursorPos = prefix.length + emoji.char.length + 1;
        inputElement.setSelectionRange(newCursorPos, newCursorPos);
        inputElement.focus();
      }, 0);
    }

    showEmojiPicker = false;
  }

  function selectMention(candidate: MentionCandidate) {
    if (!inputElement) return;

    const cursorPosition = inputElement.selectionStart || 0;
    const textBeforeCursor = inputText.slice(0, cursorPosition);
    const textAfterCursor = inputText.slice(cursorPosition);

    // Replace the @search part with nostr:npub
    const match = textBeforeCursor.match(/(?:^|\s)@(\w*)$/);
    if (match) {
      // match.index is the start of the full match (including the leading space if any)
      const matchStart = match.index!;
      // Keep the leading whitespace (if any) but replace from the @ onwards
      const leadingChar = textBeforeCursor[matchStart];
      const prefixEnd = leadingChar === '@' ? matchStart : matchStart + 1;
      const prefix = textBeforeCursor.slice(0, prefixEnd);
      const insertion = `nostr:${candidate.npub} `;
      inputText = prefix + insertion + textAfterCursor;

      // Restore focus and cursor position
      setTimeout(() => {
        const newCursorPos = prefix.length + insertion.length;
        inputElement.setSelectionRange(newCursorPos, newCursorPos);
        inputElement.focus();
        // Re-trigger auto-resize
        inputElement.style.height = "auto";
        inputElement.style.height = Math.min(inputElement.scrollHeight, 150) + "px";
        updateInputBarPadding();
      }, 0);
    }

    showMentionPicker = false;
  }

  function openProfile(npub: string) {
    openProfileModal(npub);
  }

  // Resolve profile info
  function fetchPartnerProfile() {
    if (partnerNpub) {
      profileRepo.getProfileIgnoreTTL(partnerNpub).then((p) => {
        if (p && p.metadata) {
          partnerName = resolveDisplayName(p.metadata, partnerNpub);
          partnerPicture = p.metadata.picture;
        }
      });
    }
  }

  $effect(() => {
    partnerNpub;
    fetchPartnerProfile();
  });

  // Fetch current user's profile picture
  $effect(() => {
    if ($currentUser) {
      profileRepo.getProfileIgnoreTTL($currentUser.npub).then((p) => {
        if (p && p.metadata) {
          myPicture = p.metadata.picture;
        }
      });
    }
  });

  function getLastSentIndex(list: Message[]): number {
    let index = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].direction === "sent") {
        index = i;
      }
    }
    return index;
  }

  // Auto-clear relay status after a short time
  $effect(() => {
    const status = $lastRelaySendStatus;
    if (!status) {
      return;
    }

    if (relayStatusTimeout) {
      clearTimeout(relayStatusTimeout);
      relayStatusTimeout = null;
    }

    relayStatusTimeout = window.setTimeout(() => {
      clearRelayStatus();
      relayStatusTimeout = null;
    }, 8000);

    return () => {
      if (relayStatusTimeout) {
        clearTimeout(relayStatusTimeout);
        relayStatusTimeout = null;
      }
    };
  });

  // Clear relay status when switching conversations
  $effect(() => {
    partnerNpub;
    groupConversation?.id;
    clearRelayStatus();
  });

   // Auto-scroll to bottom on new messages or conversation change
   $effect(() => {
     // Dependencies to trigger scroll
     partnerNpub;
     displayMessages.length;
     isSearchActive;

     if (isSearchActive) {
       return;
     }

     // Skip auto-scroll when navigating to a specific highlighted message
     if (highlightPending || highlightCompleted) {
       return;
     }

     if (!isLoadingMore) {
         scrollToBottom();
    } else if (chatContainer) {
        // Restore scroll position when loading more
        // Use timeout to ensure DOM has updated height
        setTimeout(() => {
            const heightDiff = chatContainer.scrollHeight - previousScrollHeight;
            if (heightDiff > 0) {
                chatContainer.scrollTop = heightDiff;
            }
            isLoadingMore = false;
        }, 0);
    }
  });

   function handleScroll() {
       if (isSearchActive) return;
       if (!chatContainer) return;
      if (chatContainer.scrollTop < 50 && onLoadMore && !isLoadingMore && displayMessages.length > 0) {
          isLoadingMore = true;
          previousScrollHeight = chatContainer.scrollHeight;
          onLoadMore();
      }
  }

  function isPageKey(key: string): boolean {
    return key === 'PageDown' || key === 'PageUp' || key === 'End' || key === 'Home';
  }

  function activateMessageWindow(e: PointerEvent) {
    if (!chatContainer) return;

    // Android WebView shows a default (often orange) focus outline when a non-input
    // container is focused. Desktop needs this for PageUp/PageDown scrolling.
    if (isAndroidShell) return;

    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    if (target.closest('a, button, input, textarea, select, [role="button"], [role="menuitem"], [contenteditable="true"]')) {
      return;
    }

    chatContainer.focus({ preventScroll: true });
  }

  function handlePageKeyScroll(e: KeyboardEvent) {
      if (typeof window === 'undefined') return;
      if (!chatContainer) return;

      // Desktop-only: wide screens, exclude Android native shell
      if (window.innerWidth <= 768 || isAndroidNative()) {
          return;
      }

      const pageAmount = chatContainer.clientHeight * 0.9;

      switch (e.key) {
          case 'PageDown':
              e.preventDefault();
              chatContainer.scrollBy({ top: pageAmount, behavior: 'smooth' });
              break;
          case 'PageUp':
              e.preventDefault();
              chatContainer.scrollBy({ top: -pageAmount, behavior: 'smooth' });
              break;
          case 'End':
              e.preventDefault();
              chatContainer.scrollTo({ top: chatContainer.scrollHeight, behavior: 'smooth' });
              break;
          case 'Home':
              e.preventDefault();
              chatContainer.scrollTo({ top: 0, behavior: 'smooth' });
              break;
      }
  }

  // Global listener so page keys scroll the message list while chat is active
  // (but never while the message input textarea is focused).
  $effect(() => {
      if (typeof window === 'undefined') return;

      const onKeydown = (e: KeyboardEvent) => {
          if (!partnerNpub || !chatContainer) return;
          if (!isPageKey(e.key)) return;

          if (showMediaPreview) {
              return;
          }

          if (typeof document !== 'undefined') {
              const modal = document.querySelector('[aria-modal="true"]');
              if (modal) {
                  return;
              }
          }

          const activeEl = typeof document !== 'undefined'
              ? (document.activeElement as HTMLElement | null)
              : null;

          if (activeEl === inputElement) {
              return;
          }

          const isChatActive = !activeEl ||
              (typeof document !== 'undefined' && activeEl === document.body) ||
              (!!chatRoot && chatRoot.contains(activeEl));

          if (!isChatActive) {
              return;
          }

          handlePageKeyScroll(e);
      };

      window.addEventListener('keydown', onKeydown);
      return () => {
          window.removeEventListener('keydown', onKeydown);
      };
  });

   // Auto-focus input (desktop only)
   $effect(() => {
     partnerNpub; // Trigger on chat switch
     if (!isSending && inputElement && window.innerWidth >= 768) {
       inputElement.focus();
     }
   });

   // Apply any initial shared media or text once the chat is ready
   $effect(() => {
     if (!partnerNpub && !isGroup) {
       return;
     }

     if (initialSharedMedia) {
       openMediaPreview(initialSharedMedia.file, initialSharedMedia.mediaType);
       initialSharedMedia = null;
     }

     if (initialSharedText && initialSharedText.trim().length > 0) {
       inputText = initialSharedText;
       initialSharedText = null;

        if (inputElement) {
          setTimeout(() => {
            inputElement.style.height = "auto";
            inputElement.style.height = Math.min(inputElement.scrollHeight, 150) + "px";
            updateInputBarPadding();
          }, 0);
        }
     }
   });
 
   // Update current time every minute to refresh relative times

  $effect(() => {
    const interval = setInterval(() => {
      currentTime = Date.now();
    }, 60000); // Update every minute

    return () => clearInterval(interval);
  });

  function updateInputBarPadding() {
    if (!inputBarElement || !chatContainer) return;
    const barHeight = inputBarElement.offsetHeight;
    // offsetHeight already includes the input bar's own safe-area padding.
    // Add a small buffer so the last message doesn't touch the bar border.
    const buffer = 24;
    chatContainer.style.paddingBottom = `${barHeight + buffer}px`;

    // If user was near the bottom, keep them there
    const threshold = 80;
    const distanceFromBottom = chatContainer.scrollHeight - chatContainer.scrollTop - chatContainer.clientHeight;
    if (distanceFromBottom < threshold + barHeight) {
      chatContainer.scrollTop = chatContainer.scrollHeight;
    }
  }

  function scrollToBottom() {
    if (chatContainer) {
      // Wait for Svelte to finish DOM updates, then wait for browser layout
      tick().then(() => {
        requestAnimationFrame(() => {
          if (chatContainer) {
            chatContainer.scrollTop = chatContainer.scrollHeight;
            // Scroll again after delay to catch late layout calculations
            // from async components (LocationMap, AudioWaveformPlayer)
            setTimeout(() => {
              if (chatContainer) {
                chatContainer.scrollTop = chatContainer.scrollHeight;
              }
            }, 300);
          }
        });
      });
    }
  }

  function getRelativeTime(timestamp: number): string {
    return getRelativeTimeUtil(timestamp, currentTime);
  }

  function isSameDay(a: number, b: number): boolean {
    const da = new Date(a);
    const db = new Date(b);
    return (
      da.getFullYear() === db.getFullYear() &&
      da.getMonth() === db.getMonth() &&
      da.getDate() === db.getDate()
    );
  }

  function formatDateLabel(timestamp: number): string {
    const now = new Date(currentTime);
    const target = new Date(timestamp);

    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
    const diffDays = Math.round((startOfToday - startOfTarget) / (1000 * 60 * 60 * 24));

    const translateDate = get(t) as (key: string) => string;

    if (diffDays === 0) {
      return translateDate('chat.dateLabel.today');
    }

    if (diffDays === 1) {
      return translateDate('chat.dateLabel.yesterday');
    }

    return target.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  const translate = (key: string, vars?: Record<string, unknown>) =>
    (get(t) as (k: string, v?: Record<string, unknown>) => string)(key, vars);

  function removeOptimisticMessage(eventId: string) {
    const target = optimisticMessages.find((m) => m.eventId === eventId);
    if (target) {
      revokeOptimisticResources(target);
    }
    optimisticMessages = optimisticMessages.filter((m) => m.eventId !== eventId);
  }

  let fsiModalOpen = $state(false);

  async function startVoiceCall() {
    if (!partnerNpub) return;
    const decision = await evaluateFullScreenIntentPermission();
    if (decision.shouldPrompt) {
      fsiModalOpen = true;
      return; // Wait for user choice; they can re-tap call button after.
    }
    await voiceCallService.initiateCall(partnerNpub, 'voice');
  }

  async function startVideoCall() {
    if (!partnerNpub) return;
    const decision = await evaluateFullScreenIntentPermission();
    if (decision.shouldPrompt) {
      fsiModalOpen = true;
      return; // Wait for user choice; they can re-tap call button after.
    }
    await voiceCallService.initiateCall(partnerNpub, 'video');
  }

  /**
   * Start a NIP-AC group voice call anchored to the current group
   * conversation. Voice-only in v1; the chat-header gates this button
   * so it is visible only when the group has 2-4 participants
   * inclusive of self. Reuses the same FSI-permission modal flow as
   * the 1-on-1 call buttons.
   */
  async function startGroupVoiceCall() {
    if (!isGroup || !groupConversation) return;
    if (!voiceCallService.initiateGroupCall) return;
    const decision = await evaluateFullScreenIntentPermission();
    if (decision.shouldPrompt) {
      fsiModalOpen = true;
      return;
    }
    await voiceCallService.initiateGroupCall(groupConversation.id);
  }

  /**
   * Whether the chat-header should render the group-call button.
   * Visible iff:
   *   - the chat is a group with at least 2 participants;
   *   - the local backend exposes `initiateGroupCall` (defensively true
   *     on both web/PWA and Android today, but the predicate keeps the
   *     UI safe if the interface evolves);
   *   - we are NOT running on the Android native shell. The native
   *     multi-PC manager rewrite is deferred to a follow-up change
   *     (see add-group-voice-calling tasks.md §5 "Deferred"); on
   *     Android `VoiceCallServiceNative.initiateGroupCall` throws, so
   *     hiding the button is the correct UX rather than letting users
   *     tap a broken control.
   *
   * Disabled state for groups larger than the cap is handled inline
   * on the button via {@code groupCallDisabled}.
   */
  const showGroupCallButton = $derived(
    isGroup &&
      !!groupConversation &&
      groupConversation.participants.length >= 2 &&
      voiceCallService.initiateGroupCall !== undefined &&
      !isAndroidNative()
  );

  const groupCallDisabled = $derived(
    !!groupConversation && groupConversation.participants.length > 4
  );

  function handleFsiModalClose(action: 'opened-settings' | 'skipped') {
    fsiModalOpen = false;
    if (action === 'skipped') {
      recordFsiPermissionSkipped();
    }
    // Don't auto-resume the call attempt — let the user tap call again.
  }

  async function send() {
    if (!inputText.trim()) return;
    // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
    if (!isGroup && !partnerNpub) return;
    if (isGroup && !groupConversation) return;

    const text = inputText;
    inputText = ""; // Clear immediately for UX
    if (inputElement) {
      inputElement.style.height = "auto";
      inputElement.focus(); // Keep keyboard open after sending
    }
    updateInputBarPadding();

    // Capture timestamp once to ensure optimistic and persisted messages match
    const createdAtSeconds = Math.floor(Date.now() / 1000);
    const sentAtMs = createdAtSeconds * 1000;

    const optimisticEventId = makeOptimisticEventId();
    const optimistic: Message = {
      recipientNpub: isGroup ? groupConversation!.participants[0] : partnerNpub!,
      message: text,
      sentAt: sentAtMs,
      eventId: optimisticEventId,
      direction: 'sent',
      createdAt: Date.now(),
      rumorKind: 14,
      // Group-specific fields
      ...(isGroup && groupConversation ? {
        conversationId: groupConversation.id,
        senderNpub: $currentUser?.npub,
        participants: groupConversation.participants,
      } : {}),
    };

    optimisticMessages = [...optimisticMessages, optimistic];
    scrollToBottom();

    // Capture pending subject before sending (will be cleared on success)
    const subjectToSend = isGroup ? pendingGroupSubject ?? undefined : undefined;
    
    void messagingService
      .sendMessage(
        isGroup ? null : partnerNpub!,
        text,
        undefined,
        createdAtSeconds,
        isGroup ? groupConversation!.id : undefined,
        subjectToSend
      )
      .then(() => {
        if (isDestroyed) return;
        // Clear pending subject after successful send
        if (isGroup && pendingGroupSubject !== null) {
          pendingGroupSubject = null;
        }
        clearUnreadMarkersForChat();
        scrollToBottom();
        hapticLightImpact();
      })
      .catch(async (e) => {
        if (isDestroyed) return;
        console.error("Failed to send message:", e);
        clearRelayStatus();
        removeOptimisticMessage(optimisticEventId);
        await nativeDialogService.alert({
          title: translate('chat.sendFailedTitle'),
          message: translate('chat.sendFailedMessagePrefix') + (e as Error).message,
        });
        inputText = text; // Restore text on failure
      });
   }

   async function handleLocationSelect(latitude: number, longitude: number) {
     // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
     if (!isGroup && !partnerNpub) return;
     if (isGroup && !groupConversation) return;

     // Capture timestamp once to ensure optimistic and persisted messages match
     const createdAtSeconds = Math.floor(Date.now() / 1000);
     const sentAtMs = createdAtSeconds * 1000;

     const optimisticEventId = makeOptimisticEventId();
     const optimistic: Message = {
       recipientNpub: isGroup ? groupConversation!.participants[0] : partnerNpub!,
       message: `geo:${latitude},${longitude}`,
       sentAt: sentAtMs,
       eventId: optimisticEventId,
       direction: 'sent',
       createdAt: Date.now(),
       rumorKind: 14,
       location: {
         latitude,
         longitude
       },
       // Group-specific fields
       ...(isGroup && groupConversation ? {
         conversationId: groupConversation.id,
         senderNpub: $currentUser?.npub,
         participants: groupConversation.participants,
       } : {}),
     };

     optimisticMessages = [...optimisticMessages, optimistic];
     scrollToBottom();

     void messagingService
       .sendLocationMessage(
         isGroup ? null : partnerNpub!,
         latitude,
         longitude,
         createdAtSeconds,
         isGroup ? groupConversation!.id : undefined
       )
       .then(() => {
         if (isDestroyed) return;
         clearUnreadMarkersForChat();
         scrollToBottom();
         hapticLightImpact();
       })
       .catch(async (e: unknown) => {
         if (isDestroyed) return;
         console.error('Failed to send location message:', e);
         clearRelayStatus();
         removeOptimisticMessage(optimisticEventId);
         await nativeDialogService.alert({
           title: translate('chat.sendFailedTitle'),
           message: translate('chat.sendFailedMessagePrefix') + (e as Error).message,
         });
       });
   }

   function resetMediaPreview() {
    showMediaPreview = false;
    pendingMediaCaption = "";
    pendingMediaError = null;
    pendingMediaServersHint = null;
    isEnsuringMediaServers = false;

    if (pendingMediaObjectUrl) {
      URL.revokeObjectURL(pendingMediaObjectUrl);
      pendingMediaObjectUrl = null;
    }

    pendingMediaFile = null;
    pendingMediaType = null;
  }


  function openMediaPreview(file: File, type: 'image' | 'video' | 'audio' | 'file') {
    if (pendingMediaObjectUrl) {
      URL.revokeObjectURL(pendingMediaObjectUrl);
      pendingMediaObjectUrl = null;
    }

    pendingMediaFile = file;
    pendingMediaType = type;
    pendingMediaCaption = "";
    pendingMediaError = null;
    pendingMediaServersHint = null;
    pendingMediaObjectUrl = URL.createObjectURL(file);
    showMediaPreview = true;

    if (!partnerNpub) {
      isEnsuringMediaServers = false;
      return;
    }

    isEnsuringMediaServers = true;
    void (async () => {
      try {
        const ensured = await ensureDefaultBlossomServersForCurrentUser();
        if (ensured.didSetDefaults) {
          pendingMediaServersHint = translate('modals.mediaServersAutoConfigured.message', {
            values: {
              server1: $runtimeConfig.defaultBlossomServers[0] ?? '',
              server2: $runtimeConfig.defaultBlossomServers[1] ?? $runtimeConfig.defaultBlossomServers[0] ?? ''
            }
          });
        }
      } catch {
        // Best-effort; send will still fail if servers missing.
      } finally {
        isEnsuringMediaServers = false;
      }
    })();
  }

  function mediaTypeToMime(type: 'image' | 'video' | 'audio' | 'file'): string {
    if (type === 'image') {
      return 'image/jpeg';
    }
    if (type === 'video') {
      return 'video/mp4';
    }
    if (type === 'audio') {
      return 'audio/mpeg';
    }
    return 'application/octet-stream';
  }

  async function confirmSendMedia() {
    if (!pendingMediaFile || !pendingMediaType) {
      return;
    }
    // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
    if (!isGroup && !partnerNpub) return;
    if (isGroup && !groupConversation) return;

    const file = pendingMediaFile;
    const mediaType = pendingMediaType;
    const caption = pendingMediaCaption.trim();

    // Capture timestamp once to ensure optimistic and persisted messages match
    const createdAtSeconds = Math.floor(Date.now() / 1000);
    const sentAtMs = createdAtSeconds * 1000;

    const optimisticEventId = makeOptimisticEventId();
    const optimisticUrl = URL.createObjectURL(file);
    const optimistic: Message = {
      recipientNpub: isGroup ? groupConversation!.participants[0] : partnerNpub!,
      message: caption,
      sentAt: sentAtMs,
      eventId: optimisticEventId,
      direction: 'sent',
      createdAt: Date.now(),
      rumorKind: 15,
      fileUrl: optimisticUrl,
      fileType: (file.type && !file.type.includes('*')) ? file.type : mediaTypeToMime(mediaType),
      // Group-specific fields
      ...(isGroup && groupConversation ? {
        conversationId: groupConversation.id,
        senderNpub: $currentUser?.npub,
        participants: groupConversation.participants,
      } : {}),
    };

    optimisticMessages = [...optimisticMessages, optimistic];
    setUploadPhase(optimisticEventId, 'encrypting');

    // Dismiss the preview immediately after initiating send.
    resetMediaPreview();
    scrollToBottom();

    void (async () => {
      try {
        // Extract dimensions and blurhash for images/videos (best-effort)
        let mediaMeta: { width?: number; height?: number; blurhash?: string } | undefined;
        if (mediaType === 'image' || mediaType === 'video') {
          try {
            const meta = mediaType === 'image'
              ? await getImageMetadata(file)
              : await getVideoMetadata(file);
            mediaMeta = meta;
          } catch {
            // Proceed without metadata on failure
          }
        }

        let currentPhase: string | null = null;
        await messagingService.sendFileMessage(
          isGroup ? null : partnerNpub!,
          file,
          mediaType,
          createdAtSeconds,
          isGroup ? groupConversation!.id : undefined,
          mediaMeta,
          caption.length > 0 ? caption : undefined,
          (phase, percent) => {
            if (isDestroyed) return;
            if (phase !== currentPhase) {
              currentPhase = phase;
              setUploadPhase(optimisticEventId, phase);
            }
            if (phase === 'uploading' && percent > 0) {
              setUploadPercent(optimisticEventId, percent);
            }
          }
        );

        if (isDestroyed) return;

        // The persisted attachment message will arrive via the parent refresh.
        // Remove the optimistic placeholder to avoid duplicates.
        clearUploadProgress(optimisticEventId);
        setTimeout(() => {
          if (!isDestroyed) {
            removeOptimisticMessage(optimisticEventId);
          }
        }, 0);

        clearUnreadMarkersForChat();
        scrollToBottom();
        hapticLightImpact();
      } catch (e) {
        if (isDestroyed) return;
        console.error('Failed to send file message:', e);
        clearRelayStatus();
        clearUploadProgress(optimisticEventId);
        removeOptimisticMessage(optimisticEventId);

        await nativeDialogService.alert({
          title: translate('chat.sendFailedTitle'),
          message: translate('chat.sendFailedMessagePrefix') + (e as Error).message,
        });

        // Restore preview state for retry
        pendingMediaFile = file;
        pendingMediaType = mediaType;
        pendingMediaCaption = caption;
        pendingMediaError = translate('chat.sendFailedMessagePrefix') + (e as Error).message;
        pendingMediaObjectUrl = URL.createObjectURL(file);
        showMediaPreview = true;
        pendingMediaServersHint = translate('chat.uploadRejectedHint');
        isEnsuringMediaServers = false;
      }
    })();
  }


  function openContextMenu(e: MouseEvent, message: Message) {
    e.preventDefault();
    contextMenu = {
      isOpen: true,
      x: e.clientX,
      y: e.clientY,
      message,
    };
  }

  function closeContextMenu() {
    contextMenu.isOpen = false;
  }

  function handleFavorite() {
    if (!contextMenu.message) return;
    const msg = contextMenu.message;
    const convId = isGroup ? groupConversation?.id : partnerNpub;
    if (!convId || !msg.eventId) return;
    toggleFavorite(msg.eventId, convId);
  }

  function citeMessage() {
    if (!contextMenu.message) return;
    const citedContent = contextMenu.message.message
      .split("\n")
      .map((line) => "> " + line)
      .join("\n");

    inputText = (inputText ? inputText + "\n\n" : "") + citedContent + "\n";

    // Focus input and set cursor to end
    setTimeout(() => {
      if (inputElement) {
        inputElement.focus();
        inputElement.setSelectionRange(inputText.length, inputText.length);
        // Auto-resize if needed
        inputElement.style.height = "auto";
        inputElement.style.height =
          Math.min(inputElement.scrollHeight, 150) + "px";
        updateInputBarPadding();
      }
    }, 0);
  }

  async function copyMessage() {
    if (!contextMenu.message) return;

    const location = contextMenu.message.location;
    const content = location ? `${location.latitude},${location.longitude}` : contextMenu.message.message;
    await copyTextToClipboard(content);
  }

  function handleMouseDown(e: MouseEvent, message: Message) {
    if (window.innerWidth >= 768) return;
    // Start long press timer for touch devices
    longPressTimer = window.setTimeout(() => {
      openContextMenu(e, message);
      longPressTimer = null; // Clear timer after opening menu
    }, 500);
  }

  function handleMouseUp() {
    // Clear long press timer only if menu hasn't opened
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function handleContextMenu(e: MouseEvent, message: Message) {
    if (window.innerWidth >= 768) return;
    openContextMenu(e, message);
  }

  function handleDotClick(e: MouseEvent, message: Message) {
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.bottom + 4;
    contextMenu = {
      isOpen: true,
      x,
      y,
      message,
    };
  }

  async function reactToMessage(emoji: string) {
    if (!contextMenu.message) return;
    // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
    if (!isGroup && !partnerNpub) return;
    if (isGroup && !groupConversation) return;

    hapticSelection();

    if (!contextMenu.message.rumorId) {
      await nativeDialogService.alert({
        title: translate('chat.reactions.cannotReactTitle'),
        message: translate('chat.reactions.cannotReactMessage')
      });
      return;
    }

    // Toggle: if current user already has this reaction, remove it
    const rumorId = contextMenu.message.rumorId;
    const targetReactions = $reactionsStore[rumorId];
    const existingForEmoji = targetReactions?.find(s => s.emoji === emoji);
    const shouldRemove = existingForEmoji?.byCurrentUser === true;

    try {
      if (shouldRemove) {
        if (isGroup && groupConversation) {
          await messagingService.removeGroupReaction(
            groupConversation.id,
            {
              eventId: contextMenu.message.eventId,
              rumorId,
              direction: contextMenu.message.direction,
              senderNpub: contextMenu.message.senderNpub
            },
            emoji
          );
        } else {
          await messagingService.removeReaction(
            partnerNpub!,
            {
              eventId: contextMenu.message.eventId,
              rumorId,
              direction: contextMenu.message.direction
            },
            emoji
          );
        }
      } else {
        if (isGroup && groupConversation) {
          // Group chat: send reaction to all participants
          await messagingService.sendGroupReaction(
            groupConversation.id,
            {
              eventId: contextMenu.message.eventId,
              rumorId,
              direction: contextMenu.message.direction,
              senderNpub: contextMenu.message.senderNpub
            },
            emoji
          );
        } else {
          // 1-on-1 chat: send reaction to single recipient
          await messagingService.sendReaction(
            partnerNpub!,
            {
              recipientNpub: contextMenu.message.recipientNpub,
              eventId: contextMenu.message.eventId,
              rumorId,
              direction: contextMenu.message.direction
            },
            emoji
          );
        }
      }
    } catch (e) {
      console.error('Failed to send reaction:', e);
      await nativeDialogService.alert({
        title: translate('chat.reactions.failedTitle'),
        message:
          translate('chat.reactions.failedMessagePrefix') + (e as Error).message
      });
    }
  }

  async function handleFileSelect(file: File, type: 'image' | 'video' | 'audio' | 'file') {
    // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
    if (!isGroup && !partnerNpub) return;
    if (isGroup && !groupConversation) return;

    openMediaPreview(file, type);
  }

  function resetLocationPreview() {
    showLocationPreview = false;
    pendingLocation = null;
  }

  function confirmSendLocation() {
    if (!pendingLocation) {
      return;
    }

    const { latitude, longitude } = pendingLocation;
    resetLocationPreview();
    void handleLocationSelect(latitude, longitude);
  }

  async function handleShareLocation() {
    try {
      const { latitude, longitude } = await getCurrentPosition();
      pendingLocation = { latitude, longitude };
      showLocationPreview = true;
    } catch (e) {
      await nativeDialogService.alert({
        title: translate('chat.location.errorTitle'),
        message: translate('chat.location.errorMessage')
      });
    }
  }

  const showVoiceButton = $derived(
    typeof window !== 'undefined' &&
      inputText.trim().length === 0 &&
      isVoiceRecordingSupported()
  );

  // Determine archive status: for 1-on-1 chats the ID is partnerNpub, for groups it's groupConversation.id
  const chatArchiveId = $derived(isGroup ? groupConversation?.id : partnerNpub);
  const isArchived = $derived(chatArchiveId ? $archivedConversationIds.has(chatArchiveId) : false);

  async function sendVoiceMessage(file: File): Promise<void> {
    // For 1-on-1 chats, need partnerNpub; for groups, need groupConversation
    if (!isGroup && !partnerNpub) return;
    if (isGroup && !groupConversation) return;

    // Best-effort: ensure default Blossom servers exist.
    try {
      await ensureDefaultBlossomServersForCurrentUser();
    } catch {
      // ignore
    }

    const createdAtSeconds = Math.floor(Date.now() / 1000);
    const sentAtMs = createdAtSeconds * 1000;

    const optimisticEventId = makeOptimisticEventId();
    const optimisticUrl = URL.createObjectURL(file);

    const optimistic: Message = {
      recipientNpub: isGroup ? groupConversation!.participants[0] : partnerNpub!,
      message: '',
      sentAt: sentAtMs,
      eventId: optimisticEventId,
      direction: 'sent',
      createdAt: Date.now(),
      rumorKind: 15,
      fileUrl: optimisticUrl,
      fileType: file.type || 'audio/webm',
      // Group-specific fields
      ...(isGroup && groupConversation ? {
        conversationId: groupConversation.id,
        senderNpub: $currentUser?.npub,
        participants: groupConversation.participants,
      } : {}),
    };

    optimisticMessages = [...optimisticMessages, optimistic];
    scrollToBottom();

    void (async () => {
      try {
        await messagingService.sendFileMessage(
          isGroup ? null : partnerNpub!,
          file,
          'audio',
          createdAtSeconds,
          isGroup ? groupConversation!.id : undefined
        );

        if (isDestroyed) return;

        setTimeout(() => {
          if (!isDestroyed) {
            removeOptimisticMessage(optimisticEventId);
          }
        }, 0);

        clearUnreadMarkersForChat();
        scrollToBottom();
        hapticLightImpact();
      } catch (e) {
        if (isDestroyed) return;

        console.error('Failed to send voice message:', e);
        clearRelayStatus();
        removeOptimisticMessage(optimisticEventId);

        await nativeDialogService.alert({
          title: translate('chat.sendFailedTitle'),
          message: translate('chat.sendFailedMessagePrefix') + (e as Error).message,
        });
      }
    })();
  }

  function openVoiceSheet(): void {
    if (!showVoiceButton) {
      return;
    }
    showVoiceSheet = true;
  }

  function closeVoiceSheet(): void {
    showVoiceSheet = false;
  }
</script>

<svelte:head>
  {#if partnerNpub}
    <title
      >nospeak: chat with {partnerName ||
        partnerNpub.slice(0, 10) + "..."}</title
    >
  {:else if isGroup}
    <title>nospeak: chat in {groupTitle || 'Group Chat'}</title>
  {/if}
</svelte:head>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div bind:this={chatRoot} role="presentation" onpointerdown={handleChatClickAway} class="relative flex flex-col h-full overflow-hidden bg-white/30 dark:bg-slate-900/30 {blur('sm')}">
  {#if showMediaPreview && pendingMediaFile && pendingMediaType}
    <AttachmentPreviewModal
      isOpen={showMediaPreview}
      file={pendingMediaFile}
      mediaType={pendingMediaType}
      objectUrl={pendingMediaObjectUrl}
      title={$t('modals.attachmentPreview.title') as string}
      imageAlt={$t('modals.attachmentPreview.imageAlt') as string}
      noPreviewText={$t('modals.attachmentPreview.noPreview') as string}
      captionLabel={$t('modals.attachmentPreview.captionLabel') as string}
      captionPlaceholder={$t('chat.inputPlaceholder') as string}
      cancelText={$t('modals.attachmentPreview.cancelButton') as string}
      confirmTextIdle={$t('modals.attachmentPreview.sendButtonIdle') as string}
      confirmTextBusy={$t('modals.attachmentPreview.sendButtonSending') as string}
      bind:caption={pendingMediaCaption}
      error={pendingMediaError}
      hint={pendingMediaServersHint}
      isBusy={isSending}
      disableConfirm={isSending || isEnsuringMediaServers}
      onCancel={resetMediaPreview}
      onConfirm={() => void confirmSendMedia()}
    />
  {/if}

  {#if showLocationPreview && pendingLocation}
    <AttachmentPreviewModal
      isOpen={showLocationPreview}
      mode="location"
      location={pendingLocation}
      title={$t('modals.locationPreview.title') as string}
      cancelText={$t('modals.attachmentPreview.cancelButton') as string}
      confirmTextIdle={$t('modals.attachmentPreview.sendButtonIdle') as string}
      confirmTextBusy={$t('modals.attachmentPreview.sendButtonSending') as string}
      isBusy={isSending}
      disableConfirm={isSending}
      onCancel={resetLocationPreview}
      onConfirm={confirmSendLocation}
    />
  {/if}

  {#if showVoiceSheet}
    <VoiceMessageSheet
      isOpen={showVoiceSheet}
      onCancel={closeVoiceSheet}
      onClose={closeVoiceSheet}
      onSend={(file) => void sendVoiceMessage(file)}
    />
  {/if}


  {#if partnerNpub || isGroup}
    <div
      class="absolute top-0 left-0 right-0 z-20 p-2 pt-safe min-h-16 border-b border-gray-200/50 dark:border-slate-700/70 flex justify-between items-center bg-white/80 dark:bg-slate-900/80 backdrop-blur-xl shadow-sm transition-all duration-150 ease-out"
    >
      <div class="flex items-center gap-3 flex-1 min-w-0">
        <button 
            onclick={() => {
                tapSoundClick();
                navigateWithTransition('/chat');
            }}
            class="md:hidden text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 transition-colors duration-150 ease-out flex-shrink-0"
            aria-label="Back to contacts"
        >
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"></path>
            </svg>
        </button>
        {#if isGroup && groupConversation}
          <!-- Group chat avatar and title -->
          <div class="flex items-center gap-2">
              <GroupAvatar 
                  participants={groupConversation.participants.filter((p: string) => p !== $currentUser?.npub)} 
                  size="sm" 
                  class="!w-8 !h-8 md:!w-9 md:!h-9 transition-all duration-150 ease-out"
                  style="view-transition-name: chat-avatar-{groupConversation.id}"
              />
          </div>
          <div class="flex flex-col group flex-1 min-w-0">
              <div class="flex items-center gap-1.5">
                   <span 
                       class="font-bold dark:text-white text-start truncate"
                       style="view-transition-name: chat-name-{groupConversation.id}"
                   >
                       {groupTitle || $t('chat.group.defaultTitle')}
                   </span>
                  <button
                      type="button"
                      class="p-1 rounded-full text-gray-400 dark:text-slate-500 hover:text-gray-600 dark:hover:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 transition-all cursor-pointer opacity-100 md:opacity-0 md:group-hover:opacity-100"
                      onclick={() => { hapticSelection(); showEditNameModal = true; }}
                      aria-label={$t('chat.group.editName')}
                  >
                      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"></path>
                      </svg>
                  </button>
                  {#if showNameSavedToast}
                      <span 
                          class="text-xs text-green-600 dark:text-green-400 bg-green-50 dark:bg-green-900/30 px-2 py-0.5 rounded-full whitespace-nowrap animate-fade-in"
                          in:fly={{ x: -10, duration: 200 }}
                          out:fly={{ x: 10, duration: 150 }}
                      >
                          {$t('chat.group.nameSavedToast')}
                      </span>
                  {/if}
              </div>
              <button
                  type="button"
                   class="text-xs text-gray-500 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-300 hover:underline cursor-pointer transition-colors text-start"
                  onclick={() => { hapticSelection(); showMembersModal = true; }}
                  aria-label={$t('chat.group.viewMembers')}
              >
                  {$t('chat.group.members', { values: { count: groupConversation.participants.length } })}
              </button>
          </div>
        {:else if partnerNpub}
          <button
              class="hover:opacity-80 transition-opacity duration-150 ease-out cursor-pointer"
              onclick={() => partnerNpub && openProfile(partnerNpub)}
              aria-label="Open contact profile"
          >
              <Avatar 
                  npub={partnerNpub} 
                  src={partnerPicture} 
                  size="sm" 
                  class="!w-8 !h-8 md:!w-9 md:!h-9 transition-all duration-150 ease-out"
                  style="view-transition-name: chat-avatar-{partnerNpub}"
              />
          </button>
          <button
              onclick={() => partnerNpub && openProfile(partnerNpub)}
               class="font-bold hover:underline dark:text-white text-start truncate min-w-0"
              style="view-transition-name: chat-name-{partnerNpub}"
          >
              {partnerName || partnerNpub.slice(0, 10) + "..."}
          </button>
        {/if}
      </div>

      {#if (partnerNpub && partnerNpub !== 'ALL') || isGroup}
        <!-- Mobile overlay search input (covers username area) -->
        {#if isSearchOpen}
          <div data-search-keep="true" class="md:hidden absolute bottom-2 h-11 start-24 end-16 z-30">
            <input
              bind:value={searchQuery}
              bind:this={mobileSearchInput}
              placeholder={$t('chat.searchPlaceholder')}
              class="w-full h-full px-4 border border-gray-200 dark:border-slate-700 rounded-full bg-white dark:bg-slate-800 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
              aria-label={$t('chat.searchAriaLabel')}
              onkeydown={handleSearchKeydown}
            />
          </div>
        {/if}

        <div class="flex items-center gap-2 flex-shrink-0">
          <!-- Desktop/tablet inline slide-out -->
          <div
            data-search-keep="true"
            class={`hidden md:block transition-[max-width,opacity] duration-200 ease-out ${
              isSearchOpen
                ? 'max-w-56 opacity-100 overflow-visible'
                : 'max-w-0 opacity-0 overflow-hidden pointer-events-none'
            }`}
          >
            <input
              bind:value={searchQuery}
              bind:this={desktopSearchInput}
              placeholder={$t('chat.searchPlaceholder')}
              class="w-full px-4 h-11 border border-gray-200 dark:border-slate-700 rounded-full bg-white/90 dark:bg-slate-800/90 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
              aria-label={$t('chat.searchAriaLabel')}
              onkeydown={handleSearchKeydown}
            />
          </div>

          {#if partnerNpub && !isGroup}
            <button
              onclick={startVideoCall}
              class="flex h-11 w-11 items-center justify-center rounded-full text-ctp-subtext0 hover:text-ctp-text hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] active:bg-[rgb(var(--color-lavender-rgb)/0.24)] focus-visible:bg-[rgb(var(--color-lavender-rgb)/0.18)] focus:outline-none transition-colors"
              aria-label="Video call"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5">
                <polygon points="23 7 16 12 23 17 23 7"></polygon>
                <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
              </svg>
            </button>
            <button
              onclick={startVoiceCall}
              class="flex h-11 w-11 items-center justify-center rounded-full text-ctp-subtext0 hover:text-ctp-text hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] active:bg-[rgb(var(--color-lavender-rgb)/0.24)] focus-visible:bg-[rgb(var(--color-lavender-rgb)/0.18)] focus:outline-none transition-colors"
              aria-label="Voice call"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5">
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path>
              </svg>
            </button>
          {/if}

          {#if showGroupCallButton}
            <!--
              Group-call button. Visible only in group conversations
              with 2-4 participants (including self). When the group is
              larger than 4, the button is rendered in a disabled state
              with a tooltip rather than hidden, so the user gets a
              clear explanation of the cap.
            -->
            <button
              onclick={startGroupVoiceCall}
              disabled={groupCallDisabled}
              class="flex h-11 w-11 items-center justify-center rounded-full text-ctp-subtext0 hover:text-ctp-text hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] active:bg-[rgb(var(--color-lavender-rgb)/0.24)] focus-visible:bg-[rgb(var(--color-lavender-rgb)/0.18)] focus:outline-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label={groupCallDisabled
                ? $t('voiceCall.groupCallTooLarge')
                : $t('voiceCall.groupCall')}
              title={groupCallDisabled
                ? $t('voiceCall.groupCallTooLarge')
                : $t('voiceCall.groupCall')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5">
                <!-- Phone with two small heads stacked above to read as "group call". -->
                <circle cx="9" cy="6" r="2"></circle>
                <circle cx="15" cy="6" r="2"></circle>
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path>
              </svg>
            </button>
          {/if}

          <button
            data-search-keep="true"
            onclick={(e) => { hapticSelection(); openChatMenu(e); }}
            class="flex h-11 w-11 items-center justify-center rounded-full text-ctp-subtext0 hover:text-ctp-text hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] active:bg-[rgb(var(--color-lavender-rgb)/0.24)] focus-visible:bg-[rgb(var(--color-lavender-rgb)/0.18)] focus:outline-none transition-colors relative z-40 {chatMenu.isOpen ? 'bg-[rgb(var(--color-lavender-rgb)/0.20)]' : ''}"
            aria-label="Chat menu"
            aria-haspopup="menu"
            aria-expanded={chatMenu.isOpen}
          >
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="12" cy="5" r="1.6"/>
              <circle cx="12" cy="12" r="1.6"/>
              <circle cx="12" cy="19" r="1.6"/>
            </svg>
          </button>
        </div>

        <ChatContextMenu
          x={chatMenu.x}
          y={chatMenu.y}
          isOpen={chatMenu.isOpen}
          onClose={closeChatMenu}
          onSearch={handleMenuSearch}
          onExport={chatArchiveId ? handleMenuExport : undefined}
          onArchive={handleMenuArchive}
          isArchived={isArchived}
        />
      {/if}

     </div>
  {/if}

  <div
    bind:this={chatContainer}
    role="region"
    tabindex="-1"
    style="overflow-anchor: none; padding-bottom: calc(7rem + var(--safe-area-inset-bottom, env(safe-area-inset-bottom)));"
    class="flex-1 overflow-x-hidden overflow-y-auto px-4 pt-[calc(5rem+env(safe-area-inset-top))] space-y-4 custom-scrollbar native-scroll focus:outline-none focus:ring-0"
    onscroll={handleScroll}
    onpointerdown={activateMessageWindow}
    use:overscroll
  >
    {#if isSearchActive}
      {#if isSearchingHistory}
        <div class="flex justify-center p-2">
          <div class="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-500"></div>
        </div>
      {:else if displayMessages.length === 0}
        <div class="flex justify-center mt-10">
          <div class="px-4 py-2 rounded-2xl bg-white/80 dark:bg-slate-900/80 border border-gray-200/70 dark:border-slate-700/70 shadow-md {blur('xl')} typ-body text-gray-600 dark:text-slate-200">
            {$t('chat.searchNoMatches')}
          </div>
        </div>
      {/if}
    {:else}
       {#if canRequestNetworkHistory && displayMessages.length > 0}
           <div class="flex flex-col items-center p-2 gap-2">
             <button
              class="typ-meta px-4 py-1.5 rounded-full bg-white/70 dark:bg-slate-800/80 {blur('sm')} border border-gray-200/60 dark:border-slate-700/60 text-gray-700 dark:text-slate-200 hover:bg-white/90 dark:hover:bg-slate-700/90 transition-all shadow-sm"
              type="button"
              onclick={() => onRequestNetworkHistory && onRequestNetworkHistory()}
            >
              {$t('chat.history.fetchOlder')}
            </button>

            {#if networkHistorySummary}
              <div class="px-3 py-1 rounded-full typ-meta bg-white/60 dark:bg-slate-800/60 border border-gray-200/60 dark:border-slate-700/60 text-gray-600 dark:text-slate-200 shadow-sm {blur('sm')}">
                {get(t)('chat.history.summary', { values: { events: networkHistorySummary.eventsFetched, saved: networkHistorySummary.messagesSaved, chat: networkHistorySummary.messagesForChat } })}
              </div>
            {/if}
          </div>

      {:else if networkHistoryStatus === 'no-more' && displayMessages.length > 0}
          <div class="flex justify-center p-2">
            <div class="px-3 py-1 rounded-full typ-meta bg-white/70 dark:bg-slate-800/80 border border-gray-200/70 dark:border-slate-700/70 text-gray-500 dark:text-slate-300 shadow-sm {blur('sm')}">
             {$t('chat.history.none')}
           </div>

         </div>

      {:else if networkHistoryStatus === 'error' && displayMessages.length > 0}
          <div class="flex justify-center p-2">
           <div class="px-3 py-1 rounded-full typ-meta bg-red-50/80 dark:bg-red-900/40 border border-red-200/80 dark:border-red-500/70 text-red-600 dark:text-red-200 shadow-sm {blur('sm')}">
             {$t('chat.history.error')}
           </div>
         </div>

      {/if}
   
      {#if isFetchingHistory}
        <div class="flex justify-center p-2">
          <CircularProgress size={24} strokeWidth={3} />
        </div>
      {/if}
   
      {#if displayMessages.length === 0 && !isFetchingHistory}
        <div class="flex justify-center mt-10">
          <div class="max-w-sm px-4 py-3 rounded-2xl bg-white/80 dark:bg-slate-900/80 border border-gray-200/70 dark:border-slate-700/70 shadow-md {blur('xl')} text-center space-y-1">
            <div class="typ-meta font-semibold uppercase text-gray-500 dark:text-slate-400">
              {$t('chat.empty.noMessagesTitle')}
            </div>
            <div class="typ-body text-gray-600 dark:text-slate-200">
              {#if partnerNpub}
                {get(t)('chat.empty.forContact', { values: { name: partnerName || partnerNpub.slice(0, 10) + '...' } })}
              {:else}
                {$t('chat.empty.generic')}
              {/if}
            </div>
          </div>
        </div>
      {/if}
    {/if}


    {#each displayMessages as msg, i (msg.eventId || msg.id || i)}
      {#if i === 0 || !isSameDay(msg.sentAt, displayMessages[i - 1].sentAt)}
        <div class="flex justify-center my-2">
          <div class="px-3 py-1 rounded-full typ-meta bg-white/70 dark:bg-slate-800/80 border border-gray-200/70 dark:border-slate-700/70 text-gray-600 dark:text-slate-200 shadow-sm {blur('sm')}">
            {formatDateLabel(msg.sentAt)}
          </div>
        </div>
      {/if}

      {#if msg.rumorKind === CALL_HISTORY_KIND}
        <CallEventMessage message={msg} now={currentTime} />
      {:else}
       {@const hasUnreadMarker = msg.direction === "received" && (
         unreadSnapshotMessageSet.has(msg.eventId) ||
         activeHighlightMessageSet.has(msg.eventId)
       )}

        {@const hasYouTubeLink = /https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(msg.message)}
        {@const hasLocation = !!msg.location}
        {@const bubbleWidthClass = (hasYouTubeLink || hasLocation)
          ? 'w-full max-w-full md:w-[560px] md:max-w-full'
          : (isMobileLayout ? 'max-w-[80%]' : 'max-w-[70%]')}

      <div
        data-event-id={msg.eventId}
        class={`flex ${msg.direction === "sent" ? "justify-end" : "justify-start"} items-end gap-2`}
        in:fly={isAndroidShell ? { duration: 0 } : { y: 20, duration: 300, easing: cubicOut }}
      >
        {#if msg.direction === "received"}
          {#if isGroup && msg.senderNpub}
            <!-- Group message: show sender's avatar -->
            <button
              class="mb-1 hover:opacity-80 transition-opacity duration-150 ease-out cursor-pointer"
              onclick={() => msg.senderNpub && openProfile(msg.senderNpub)}
              aria-label="View profile of {getParticipantName(msg.senderNpub)}"
            >
              <Avatar
                npub={msg.senderNpub}
                src={getParticipantPicture(msg.senderNpub)}
                size="md"
                class={`${useSmallAvatars ? '!w-8 !h-8' : '!w-14 !h-14'} md:!w-10 md:!h-10 transition-all duration-150 ease-out`}
              />
            </button>
          {:else if partnerNpub}
            <!-- 1-on-1 chat: show partner's avatar -->
            <button
              class="mb-1 hover:opacity-80 transition-opacity duration-150 ease-out cursor-pointer"
              onclick={() => partnerNpub && openProfile(partnerNpub)}
              aria-label="View profile of {partnerName || partnerNpub.slice(0, 10)}"
            >
              <Avatar
                npub={partnerNpub}
                src={partnerPicture}
                size="md"
                class={`${useSmallAvatars ? '!w-8 !h-8' : '!w-14 !h-14'} md:!w-10 md:!h-10 transition-all duration-150 ease-out`}
              />
            </button>
          {/if}
        {/if}

        <div class={`${bubbleWidthClass} min-w-0 flex flex-col`}>
        <div class="relative">
            {#if $favoriteEventIds.has(msg.eventId)}
               <div class="absolute -top-1.5 -end-1.5 w-5 h-5 bg-[rgb(var(--color-lavender-rgb))] rounded-full flex items-center justify-center shadow-sm z-10">
                <svg class="w-3 h-3 text-white" fill="currentColor" viewBox="0 0 20 20">
                  <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"/>
                </svg>
              </div>
            {/if}
        <div
          role="button"
          tabindex="0"
          class={`min-w-0 overflow-hidden p-3 shadow-sm cursor-pointer transition-all duration-150 ease-out relative ${isAndroidShell ? 'select-none' : ''}
                          ${
                            msg.direction === "sent"
                              ? "bg-blue-50/10 dark:bg-blue-900/40 text-gray-900 dark:text-slate-100 border border-blue-500/10 dark:border-blue-400/10 rounded-2xl rounded-br-none rtl:rounded-br-2xl rtl:rounded-bl-none hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-lavender-rgb)/0.45)]"
                              : "bg-white/95 dark:bg-slate-800/95 md:bg-white/80 md:dark:bg-slate-800/80 md:backdrop-blur-sm dark:text-white border border-gray-100 dark:border-slate-700/50 rounded-2xl rounded-bl-none rtl:rounded-bl-2xl rtl:rounded-br-none hover:bg-white dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-lavender-rgb)/0.45)]"
                           }`}
            oncontextmenu={(e) => handleContextMenu(e, msg)}
           onmousedown={(e) => handleMouseDown(e, msg)}

           onmouseup={handleMouseUp}
          onmouseleave={handleMouseUp}
          onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); const target = e.target as HTMLElement; const rect = target.getBoundingClientRect(); handleContextMenu({ clientX: rect.left, clientY: rect.top, preventDefault: () => {}, stopPropagation: () => {} } as unknown as MouseEvent, msg); } }}
           >
            {#if hasUnreadMarker}
               <div class="absolute start-0 top-2 bottom-2 w-1 rounded-e bg-emerald-400/70"></div>
            {/if}
            
            <!-- Sender name for group messages -->
            {#if isGroup && msg.direction === "received" && msg.senderNpub}
              <button
                class="text-xs font-semibold text-blue-600 dark:text-blue-400 mb-1 hover:underline cursor-pointer"
                onclick={() => msg.senderNpub && openProfile(msg.senderNpub)}
                aria-label="View profile of {getParticipantName(msg.senderNpub)}"
              >
                {getParticipantName(msg.senderNpub)}
              </button>
            {/if}
            
            <div class="relative">
              <MessageContent
                content={msg.message}
                highlight={isSearchActive ? searchQuery : undefined}
               isOwn={msg.direction === "sent"}
               onImageClick={openImageViewer}
               fileUrl={msg.fileUrl}
               fileType={msg.fileType}
               fileEncryptionAlgorithm={msg.fileEncryptionAlgorithm}
               fileKey={msg.fileKey}
               fileNonce={msg.fileNonce}
                authorNpub={msg.direction === "sent" ? $currentUser?.npub : partnerNpub}
                location={msg.location}
                forceEagerLoad={i >= displayMessages.length - 3}
                fileWidth={msg.fileWidth}
                fileHeight={msg.fileHeight}
                fileBlurhash={msg.fileBlurhash}
              />
              {#if msg.eventId?.startsWith('optimistic:') && msg.rumorKind === 15}
                <UploadProgressOverlay eventId={msg.eventId} />
              {/if}
            </div>

            {#if msg.rumorKind === 15 && msg.message && msg.message !== msg.fileUrl}
              <div class="mt-2 text-sm text-gray-900 dark:text-slate-100">
                {@html highlightPlainTextToHtml(msg.message, isSearchActive ? searchQuery : '')}
              </div>
            {/if}

           <div class={`typ-meta mt-1 flex items-center justify-end gap-2 ${msg.direction === "sent" ? "text-blue-100" : "text-gray-400"}`}>
             {#if msg.direction === "sent" && (partnerNpub || isGroup)}
               {@const isLastSent = i === getLastSentIndex(displayMessages)}
               {@const receipt = !isGroup && partnerNpub ? $readReceiptsStore[partnerNpub] : undefined}
               {@const isRead = receipt && msg.sentAt <= receipt.targetSentAt}
               {@const showRelayStatus = isLastSent && $lastRelaySendStatus && ($lastRelaySendStatus.recipientNpub === partnerNpub || $lastRelaySendStatus.conversationId === groupConversation?.id)}
               {#if msg.eventId?.startsWith('optimistic:')}
                 <span>{$t('chat.relayStatus.sending')}</span>
               {:else}
                 <span class="flex items-center gap-1">
                   {#if showRelayStatus}
                     <span>{$lastRelaySendStatus.successfulRelays}/{$lastRelaySendStatus.desiredRelays} relays</span>
                   {/if}
                   {#if isRead}
                     <span class="text-green-400">✓✓</span>
                   {:else if !showRelayStatus || $lastRelaySendStatus.successfulRelays > 0}
                     <span>✓</span>
                   {/if}
                 </span>
               {/if}
             {/if}
             <span class="cursor-help" title={new Date(msg.sentAt).toLocaleString()}>
               {getRelativeTime(msg.sentAt)}
             </span>
              <button
                type="button"
                 class="hidden md:inline-flex py-1 pe-0 ps-px rounded-s hover:bg-gray-100/50 dark:hover:bg-slate-700/50 transition-colors"
                onclick={(e) => handleDotClick(e, msg)}
                aria-label="Message options"
              >
               <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                 <circle cx="12" cy="5" r="2"/>
                 <circle cx="12" cy="12" r="2"/>
                 <circle cx="12" cy="19" r="2"/>
               </svg>
             </button>
           </div>
         </div>
        </div>
        <MessageReactions
          targetEventId={msg.rumorId || ''}
          isOwn={msg.direction === "sent"}
          onReact={(emoji) => reactToMessage(emoji)}
        />
        </div>

        {#if msg.direction === "sent" && $currentUser}
          <button
            class="mb-1 hover:opacity-80 transition-opacity duration-150 ease-out cursor-pointer"
            onclick={() => $currentUser && openProfile($currentUser.npub)}
            aria-label="View your profile"
          >
            <Avatar
              npub={$currentUser.npub}
              src={myPicture}
              size="md"
              class={`${useSmallAvatars ? '!w-8 !h-8' : '!w-14 !h-14'} md:!w-10 md:!h-10 transition-all duration-150 ease-out`}
            />
          </button>
        {/if}
      </div>
      {/if}
    {/each}
  </div>

  {#if !isArchived}
  <div
    bind:this={inputBarElement}
    class="absolute bottom-0 left-0 right-0 z-20 p-4 p-4-safe-bottom border-t border-gray-200/50 dark:border-slate-700/70 bg-white/80 dark:bg-slate-900/80 backdrop-blur-xl shadow-lg transition-all duration-150 ease-out"
  >
    <form
      onsubmit={(e) => {
        e.preventDefault();
        send();
      }}
      class="flex gap-3 items-end relative"
    >
      {#if showEmojiPicker && filteredEmojis.length > 0}
        <div
           class="absolute bottom-full mb-2 start-12 bg-white/80 dark:bg-slate-900/80 {blur('xl')} border border-gray-200 dark:border-slate-700 shadow-xl rounded-lg overflow-hidden w-64 z-50"
        >
          {#each filteredEmojis as emoji, i}
            <button
              type="button"
               class={`w-full text-start px-4 py-2 flex items-center gap-2 hover:bg-gray-100/50 dark:hover:bg-slate-700/50 transition-colors duration-150 ease-out ${i === emojiSelectedIndex ? "bg-blue-50/50 dark:bg-slate-700/80" : ""}`}
              onclick={() => selectEmoji(emoji)}
              aria-label="Select emoji {emoji.name}"
            >
              <span class="text-xl">{emoji.char}</span>
              <span class="text-sm text-gray-600 dark:text-slate-300"
                >:{emoji.name}:</span
              >
            </button>
          {/each}
        </div>
      {/if}

      {#if showMentionPicker && filteredMentions.length > 0}
        <div
           class="absolute bottom-full mb-2 start-12 bg-white/80 dark:bg-slate-900/80 {blur('xl')} border border-gray-200 dark:border-slate-700 shadow-xl rounded-lg overflow-hidden w-72 z-50"
        >
          {#each filteredMentions as candidate, i}
            <button
              type="button"
               class={`w-full text-start px-3 py-2 flex items-center gap-2.5 hover:bg-gray-100/50 dark:hover:bg-slate-700/50 transition-colors duration-150 ease-out ${i === mentionSelectedIndex ? "bg-blue-50/50 dark:bg-slate-700/80" : ""}`}
              onclick={() => selectMention(candidate)}
              aria-label="Select mention {candidate.displayLabel}"
            >
              <Avatar
                npub={candidate.npub}
                src={candidate.picture}
                size="sm"
                class="!w-7 !h-7 flex-shrink-0"
              />
              <div class="flex flex-col min-w-0">
                <span class="text-sm font-medium text-gray-900 dark:text-slate-100 truncate">{candidate.displayLabel}</span>
                <span class="text-xs text-gray-500 dark:text-slate-400 truncate">{candidate.npub.slice(0, 12)}...{candidate.npub.slice(-6)}</span>
              </div>
            </button>
          {/each}
        </div>
      {/if}

      <div
        class="flex-1 flex items-center bg-white/90 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 rounded-3xl px-4 py-1.5 gap-2 shadow-inner focus-within:ring-2 focus-within:ring-blue-500/50 transition-all"
      >
        <MediaUploadButton
          onFileSelect={handleFileSelect}
          showLocationOption={true}
          onShareLocation={() => void handleShareLocation()}
          variant="chat"
          allowedTypes={["image", "video", "audio", "file"]}
        />
        <textarea
          bind:this={inputElement}
          bind:value={inputText}
          oninput={handleInput}
          onkeydown={handleKeydown}
          disabled={isSending}
          rows="1"
          class="flex-1 bg-transparent border-0 focus:outline-none focus:ring-0 text-sm md:text-base dark:text-white disabled:opacity-50 resize-none overflow-hidden placeholder:text-gray-400 dark:placeholder:text-slate-500 py-1"
          placeholder={$t('chat.inputPlaceholder') as string}
          aria-label={$t('chat.inputPlaceholder') as string}
        ></textarea>
      </div>

      {#if showVoiceButton}
        <Button
          type="button"
          variant="primary"
          size="icon"
          class="flex-shrink-0"
          onclick={openVoiceSheet}
          aria-label={$t('chat.voiceMessage.recordAria')}
        >
          <svg viewBox="0 0 24 24" class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" y1="19" x2="12" y2="23" />
            <line x1="8" y1="23" x2="16" y2="23" />
          </svg>
        </Button>
      {/if}

      {#if inputText.trim().length > 0}
        <Button
          type="submit"
          variant="primary"
          size="icon"
          class="flex-shrink-0"
          disabled={isSending}
          aria-label="Send message"
        >
          <svg
            viewBox="0 0 24 24"
            class="w-5 h-5"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="9 6 15 12 9 18"></polyline>
          </svg>
        </Button>
      {/if}
    </form>
  </div>
  {:else}
  <div
    class="absolute bottom-0 left-0 right-0 z-20 p-4 p-4-safe-bottom border-t border-gray-200/50 dark:border-slate-700/70 bg-white/80 dark:bg-slate-900/80 backdrop-blur-xl shadow-lg transition-all duration-150 ease-out"
  >
    <div class="flex items-center justify-center gap-3">
      <span class="text-sm text-gray-500 dark:text-slate-400">{$t('chats.chatArchived')}</span>
      <Button
        type="button"
        variant="filled-tonal"
        size="sm"
        onclick={() => { if (chatArchiveId) toggleArchive(chatArchiveId); }}
      >
        {$t('chats.unarchive')}
      </Button>
    </div>
  </div>
  {/if}
</div>

{#if isGroup && groupConversation}
  <GroupMembersModal
    isOpen={showMembersModal}
    close={() => showMembersModal = false}
    participants={groupConversation.participants}
    onMemberClick={(npub) => { showMembersModal = false; openProfile(npub); }}
  />
  <EditGroupNameModal
    isOpen={showEditNameModal}
    close={() => showEditNameModal = false}
    currentName={groupConversation.subject || ''}
    onSave={handleSaveGroupName}
  />
{/if}

<ContextMenu
  isOpen={contextMenu.isOpen}
  x={contextMenu.x}
  y={contextMenu.y}
  onClose={closeContextMenu}
  onCite={citeMessage}
  onReact={reactToMessage}
  onCopy={copyMessage}
  onFavorite={handleFavorite}
  isFavorited={contextMenu.message?.eventId ? $favoriteEventIds.has(contextMenu.message.eventId) : false}
  message={contextMenu.message}
/>

<FullScreenIntentPermissionModal open={fsiModalOpen} onClose={handleFsiModalClose} />
