<script lang="ts">
  import { currentUser } from "$lib/stores/auth";
  import ConnectionStatus from "./ConnectionStatus.svelte";
  import { authService } from "$lib/core/AuthService";
  import { contactRepo } from "$lib/db/ContactRepository";
  import { messageRepo } from "$lib/db/MessageRepository";
  import { conversationRepo, generateGroupTitle, isGroupConversationId } from "$lib/db/ConversationRepository";
  import { liveQuery } from "dexie";
  import { profileRepo } from "$lib/db/ProfileRepository";
  import type { ContactItem, Conversation, Message, Profile } from "$lib/db/db";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { navigateWithTransition } from "$lib/utils/viewTransition";
  import Avatar from "./Avatar.svelte";
  import GroupAvatar from "./GroupAvatar.svelte";
  import { hapticSelection } from "$lib/utils/haptics";
  import { onMount } from "svelte";

  import * as modals from "$lib/stores/modals";
  import { t } from "$lib/i18n";
  import { get } from "svelte/store";
  import { isAndroidNative } from "$lib/core/NativeDialogs";
  import Button from "$lib/components/ui/Button.svelte";
  import Tab from "$lib/components/ui/Tab.svelte";
  import { getMediaPreviewLabel, getLocationPreviewLabel, getCallEventPreviewLabel } from "$lib/utils/mediaPreview";
  import { CALL_HISTORY_KIND } from "$lib/core/voiceCall/constants";
  import { getRelativeTime } from "$lib/utils/time";
  import { overscroll } from "$lib/utils/overscroll";
  import { tabSwipe } from "$lib/utils/tabSwipe";
  import { db } from "$lib/db/db";
  import { archivedConversationIds, toggleArchive } from "$lib/stores/archive";
  import { archiveRepo } from "$lib/db/ArchiveRepository";
  import { resolveDisplayName } from "$lib/core/nameUtils";
  import ChatContextMenu from "./ChatContextMenu.svelte";
  import { exportChatToHtml } from "$lib/core/ChatExporter";

  // Extended contact type that includes group chats
  interface ChatListItem {
    id: string; // npub for contacts, conversationId for groups
    isGroup: boolean;
    name: string;
    picture?: string;
    participants?: string[]; // Only for groups
    hasUnread: boolean;
    lastMessageTime: number;
    nip05?: string;
    nip05Status?: 'valid' | 'invalid' | 'unknown';
    lastMessageText?: string;
  }

  let chatItems = $state<ChatListItem[]>([]);
  let filter = $state<'all' | 'unread' | 'groups' | 'archive'>('all');
  let archivesCount = $state(0);

  // Tab swipe support
  const tabValues = ['all', 'unread', 'groups', 'archive'] as const;
  let tabIndex = $derived(tabValues.indexOf(filter));
  let swipeProgress = $state<number | undefined>(undefined);

  function handleTabIndexChange(index: number): void {
    filter = tabValues[index];
  }

  function handleSwipeProgress(progress: number): void {
    swipeProgress = progress;
  }

  // Reset swipe progress when filter changes (e.g. via tap)
  $effect(() => {
    // Reading filter to subscribe
    filter;
    swipeProgress = undefined;
  });

  // Subscribe to archives count
  $effect(() => {
    const sub = liveQuery(() => db.archives.count()).subscribe((count) => {
      archivesCount = count;
    });
    return () => sub.unsubscribe();
  });

  // Sync archives from relays when the archive tab is selected
  $effect(() => {
    if (filter === 'archive') {
      syncArchivesFromRelay();
    }
  });

  async function syncArchivesFromRelay() {
    try {
      const { archiveSyncService } = await import('$lib/core/ArchiveSyncService');
      const { loadArchives } = await import('$lib/stores/archive');
      await archiveSyncService.fetchAndSyncArchives();
      await loadArchives();
    } catch (e) {
      console.error('Failed to sync archives from relay:', e);
    }
  }

  let filteredChatItems = $derived(
    filter === 'all' ? chatItems.filter(item => !$archivedConversationIds.has(item.id)) :
    filter === 'unread' ? chatItems.filter(item => item.hasUnread && !$archivedConversationIds.has(item.id)) :
    filter === 'groups' ? chatItems.filter(item => item.isGroup && !$archivedConversationIds.has(item.id)) :
    chatItems.filter(item => $archivedConversationIds.has(item.id))
  );

  // Pre-computed filtered lists for each panel (used in multi-panel swipe layout)
  let allItems = $derived(chatItems.filter(item => !$archivedConversationIds.has(item.id)));
  let unreadItems = $derived(chatItems.filter(item => item.hasUnread && !$archivedConversationIds.has(item.id)));
  let groupItems = $derived(chatItems.filter(item => item.isGroup && !$archivedConversationIds.has(item.id)));
  let archiveItems = $derived(chatItems.filter(item => $archivedConversationIds.has(item.id)));

  const isAndroidApp = isAndroidNative();
  let myPicture = $state<string | undefined>(undefined);
  let favoritesCount = $state(0);

  // Subscribe to favorites count
  $effect(() => {
    const sub = liveQuery(() => db.favorites.count()).subscribe((count) => {
      favoritesCount = count;
    });
    return () => sub.unsubscribe();
  });

  // Update current time every minute to refresh relative times
  let currentTime = $state(Date.now());
  $effect(() => {
    const interval = setInterval(() => {
      currentTime = Date.now();
    }, 60000);
    return () => clearInterval(interval);
  });

  $effect(() => {
    if (!$currentUser) {
      myPicture = undefined;
      return;
    }

    const npub = $currentUser.npub;

    const sub = liveQuery(() =>
      profileRepo.getProfileIgnoreTTL(npub),
    ).subscribe((p) => {
      if (p && p.metadata) {
        myPicture = p.metadata.picture;
      } else {
        myPicture = undefined;
      }
    });

    return () => {
      sub.unsubscribe();
    };
  });

  function parseMarkdownPreview(text: string): string {
    // Strip citation markers for preview
    text = text.replace(/^> /gm, "");
    // Strip list markers for preview (- item, * item, 1. item)
    text = text.replace(/^[-*] /gm, "");
    text = text.replace(/^\d+\. /gm, "");
    // Strip bold markers (**text** → text)
    text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
    // Strip italic markers (*text* → text)
    text = text.replace(/\*([^*]+)\*/g, "$1");
    // Strip strikethrough markers (~~text~~ → text)
    text = text.replace(/~~([^~]+)~~/g, "$1");
    // Strip inline code backticks (`code` → code)
    text = text.replace(/`([^`]+)`/g, "$1");
    return text;
  }

  const npubMentionRegex = /nostr:(npub1[a-z0-9]{58,})/g;

  /**
   * Replace nostr:npub mentions with @displayName using a provided profile cache.
   * Synchronous - no DB lookups on the critical path.
   */
  function replaceNpubMentionsInPreview(text: string, profileCache: Map<string, Profile | undefined>): string {
    return text.replace(npubMentionRegex, (_match, npub: string) => {
      const profile = profileCache.get(npub);
      return '@' + resolveDisplayName(profile?.metadata, npub);
    });
  }

  /**
   * Build a ChatListItem for a 1-on-1 chat from pre-fetched data.
   * Synchronous - all DB data must be provided, no awaits.
   */
  function buildContactChatItem(
    npub: string,
    lastReadAt: number | undefined,
    lastActivityAt: number | undefined,
    profile: Profile | undefined,
    lastMsg: Message | undefined,
    profileCache: Map<string, Profile | undefined>,
  ): ChatListItem {
    const lastMsgTime = lastMsg ? lastMsg.sentAt : 0;
    const lastReceivedTime = (lastMsg && lastMsg.direction === "received") ? lastMsg.sentAt : 0;
    const lastActivityTime = Math.max(
      lastReceivedTime,
      lastActivityAt || 0,
    );

    let lastMessageText = "";
    let suppressYouPrefix = false;
    if (lastMsg) {
      if (lastMsg.rumorKind === CALL_HISTORY_KIND) {
        // Call-event row (kind 1405). The localized pill copy already
        // encodes role (e.g. "Cancelled" implies local user, "Call
        // declined" implies peer declined our call), so we suppress
        // the "You: " prefix that normally fires for direction === "sent".
        // `callMediaType` selects voice vs video copy + emoji.
        lastMessageText = getCallEventPreviewLabel(
          lastMsg.callEventType,
          lastMsg.callDuration,
          lastMsg.callInitiatorNpub,
          get(currentUser)?.npub,
          lastMsg.callMediaType,
        );
        suppressYouPrefix = true;
      } else if (lastMsg.fileUrl && lastMsg.fileType) {
        lastMessageText = getMediaPreviewLabel(lastMsg.fileType);
      } else if (lastMsg.location) {
        lastMessageText = getLocationPreviewLabel();
      } else {
        lastMessageText = (lastMsg.message || "").replace(/\s+/g, " ").trim();
      }

      if (lastMessageText && lastMsg.direction === "sent" && !suppressYouPrefix) {
        lastMessageText = `${get(t)("contacts.youPrefix") || "You"}: ${lastMessageText}`;
      }
    }

    if (lastMessageText) {
      lastMessageText = replaceNpubMentionsInPreview(lastMessageText, profileCache);
    }

    let name = npub.slice(0, 10) + "...";
    let picture = undefined;
    let nip05: string | undefined = undefined;
    let nip05Status: "valid" | "invalid" | "unknown" | undefined = undefined;

    if (profile && profile.metadata) {
      name = resolveDisplayName(profile.metadata, npub);
      picture = profile.metadata.picture;
      nip05 = profile.metadata.nip05 || undefined;
      nip05Status = profile.nip05Status;
    }

    return {
      id: npub,
      isGroup: false,
      name,
      picture,
      hasUnread: lastActivityTime > (lastReadAt || 0),
      lastMessageTime: lastMsgTime,
      nip05,
      nip05Status,
      lastMessageText: lastMessageText || undefined,
    };
  }

  async function refreshChatList(dbContacts: ContactItem[]): Promise<void> {
    // ── Phase 1: Gather IDs we need data for ─────────────────────────
    const contactNpubs = dbContacts.map(c => c.npub);
    const contactNpubSet = new Set(contactNpubs);

    const groupConversations = await conversationRepo.getGroupConversations();
    const groupConvIds = groupConversations.map(g => g.id);
    const groupConvIdSet = new Set(groupConvIds);

    const archivedIds = get(archivedConversationIds);
    const orphanedArchiveNpubs = [...archivedIds].filter(
      id => !contactNpubSet.has(id) && !groupConvIdSet.has(id) && !isGroupConversationId(id)
    );
    const orphanNpubSet = new Set(orphanedArchiveNpubs);

    // All 1-on-1 npubs that need last-message lookup
    const allContactNpubs = [...contactNpubs, ...orphanedArchiveNpubs];
    const allContactNpubSet = new Set(allContactNpubs);

    // ── Phase 2: Fetch last message per contact/group in parallel ─────
    // Use compound indexes with limit(1) — each is a single cursor seek.
    // No wrapping transaction so IndexedDB can overlap reads.
    const contactLastMsgs = new Map<string, Message>();
    const groupLastMsgs = new Map<string, Message>();

    const contactMsgPromises = allContactNpubs.map(async (npub) => {
      // Fetch last 2 by [recipientNpub+sentAt], filter out group msgs, keep first
      const items = await db.messages
        .where('[recipientNpub+sentAt]')
        .between([npub, -Infinity], [npub, Infinity], true, true)
        .reverse()
        .limit(2)
        .toArray();
      const nonGroup = items.find(m => !(m.conversationId && m.conversationId !== m.recipientNpub));
      if (nonGroup) contactLastMsgs.set(npub, nonGroup);
    });

    const groupMsgPromises = groupConvIds.map(async (convId) => {
      const items = await db.messages
        .where('[conversationId+sentAt]')
        .between([convId, -Infinity], [convId, Infinity], true, true)
        .reverse()
        .limit(1)
        .toArray();
      if (items[0]) groupLastMsgs.set(convId, items[0]);
    });

    await Promise.all([...contactMsgPromises, ...groupMsgPromises]);

    // ── Phase 3: Batch-fetch all profiles ────────────────────────────
    // Collect all npubs we need profiles for: contacts, orphans, group participants, group message senders
    const profileNpubs = new Set(allContactNpubs);
    for (const conv of groupConversations) {
      for (const p of conv.participants) profileNpubs.add(p);
    }
    for (const [, msg] of groupLastMsgs) {
      if (msg.senderNpub) profileNpubs.add(msg.senderNpub);
    }
    // Also collect npubs mentioned in message previews
    for (const [, msg] of contactLastMsgs) {
      if (msg.message) {
        for (const m of msg.message.matchAll(npubMentionRegex)) profileNpubs.add(m[1]);
      }
    }
    for (const [, msg] of groupLastMsgs) {
      if (msg.message) {
        for (const m of msg.message.matchAll(npubMentionRegex)) profileNpubs.add(m[1]);
      }
    }

    const profileNpubArr = [...profileNpubs];
    const bulkProfiles = await db.profiles.bulkGet(profileNpubArr);
    const profileCache = new Map<string, Profile | undefined>();
    for (let i = 0; i < profileNpubArr.length; i++) {
      profileCache.set(profileNpubArr[i], bulkProfiles[i] ?? undefined);
    }

    // ── Phase 4: Build contact items (synchronous, no DB reads) ──────
    const contactItems: ChatListItem[] = dbContacts.map(c =>
      buildContactChatItem(
        c.npub, c.lastReadAt, c.lastActivityAt,
        profileCache.get(c.npub), contactLastMsgs.get(c.npub),
        profileCache,
      ),
    );

    // ── Phase 5: Build group items (synchronous using cache) ─────────
    const groupItems: ChatListItem[] = groupConversations.map(conv => {
      const lastMsg = groupLastMsgs.get(conv.id);
      const lastMsgTime = lastMsg ? lastMsg.sentAt : conv.lastActivityAt;
      const lastReceivedTime = (lastMsg && lastMsg.direction === "received") ? lastMsg.sentAt : 0;

      let lastMessageText = "";
      let suppressGroupSenderPrefix = false;
      if (lastMsg) {
        if (lastMsg.rumorKind === CALL_HISTORY_KIND) {
          // Forward-compat: there are no group voice calls today, but
          // this branch keeps the preview from rendering blank if a
          // future build lands them. Suppress both the "You: " and
          // "<sender>: " prefixes since role is already encoded.
          // `callMediaType` selects voice vs video copy + emoji.
          lastMessageText = getCallEventPreviewLabel(
            lastMsg.callEventType,
            lastMsg.callDuration,
            lastMsg.callInitiatorNpub,
            get(currentUser)?.npub,
            lastMsg.callMediaType,
          );
          suppressGroupSenderPrefix = true;
        } else if (lastMsg.fileUrl && lastMsg.fileType) {
          lastMessageText = getMediaPreviewLabel(lastMsg.fileType);
        } else if (lastMsg.location) {
          lastMessageText = getLocationPreviewLabel();
        } else {
          lastMessageText = (lastMsg.message || "").replace(/\s+/g, " ").trim();
        }

        if (!suppressGroupSenderPrefix) {
          if (lastMessageText && lastMsg.direction === "sent") {
            lastMessageText = `${get(t)("contacts.youPrefix") || "You"}: ${lastMessageText}`;
          } else if (lastMessageText && lastMsg.senderNpub) {
            const senderProfile = profileCache.get(lastMsg.senderNpub);
            const senderName = resolveDisplayName(senderProfile?.metadata, lastMsg.senderNpub);
            lastMessageText = `${senderName}: ${lastMessageText}`;
          }
        }
      }

      if (lastMessageText) {
        lastMessageText = replaceNpubMentionsInPreview(lastMessageText, profileCache);
      }

      // Generate group title from participants or use stored subject
      let groupName = conv.subject;
      if (!groupName) {
        const participantNames = conv.participants
          .filter((p: string) => p !== $currentUser?.npub)
          .slice(0, 5)
          .map((npub: string) => {
            const profile = profileCache.get(npub);
            return resolveDisplayName(profile?.metadata, npub);
          });
        groupName = generateGroupTitle(participantNames);
      }

      const hasUnread = lastReceivedTime > (conv.lastReadAt || 0);

      return {
        id: conv.id,
        isGroup: true,
        name: groupName,
        participants: conv.participants,
        hasUnread,
        lastMessageTime: lastMsgTime,
        lastMessageText: lastMessageText || undefined,
      };
    });

    // ── Phase 6: Build orphaned archive items (synchronous) ──────────
    const orphanedArchiveItems: ChatListItem[] = orphanedArchiveNpubs.map(npub =>
      buildContactChatItem(
        npub, Date.now(), undefined,
        profileCache.get(npub), contactLastMsgs.get(npub),
        profileCache,
      ),
    );

    // ── Phase 7: Combine, deduplicate, filter, sort ────────────────
    // Deduplicate by id: contacts take priority over groups (handles edge
    // case where a 1-on-1 conversation is stored with isGroup:true due to
    // other clients redundantly including the sender in p-tags).
    const seenIds = new Set<string>();
    const allItems: ChatListItem[] = [];
    for (const item of [...contactItems, ...groupItems, ...orphanedArchiveItems]) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        allItems.push(item);
      }
    }
    const itemsWithMessages = allItems.filter(item => item.lastMessageTime > 0);
    const sortedItems = itemsWithMessages.sort(
      (a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0),
    );

    chatItems = sortedItems;
  }

  // Concurrent refresh guard: only one refreshChatList runs at a time.
  // If a second is requested while one is running, it queues and runs after.
  let refreshInProgress = false;
  let pendingRefreshContacts: ContactItem[] | null = null;

  async function guardedRefreshChatList(dbContacts: ContactItem[]): Promise<void> {
    if (refreshInProgress) {
      pendingRefreshContacts = dbContacts;
      return;
    }
    refreshInProgress = true;
    try {
      await refreshChatList(dbContacts);
    } finally {
      refreshInProgress = false;
      if (pendingRefreshContacts) {
        const queued = pendingRefreshContacts;
        pendingRefreshContacts = null;
        await guardedRefreshChatList(queued);
      }
    }
  }

  // Sync contacts and group conversations from DB
  // Use onMount instead of $effect to avoid infinite loop when updating store
  onMount(() => {
    // Watch contacts table changes for reactivity
    const contactsSub = liveQuery(() => {
      return contactRepo.getContacts();
    }).subscribe(async (dbContacts) => {
      await guardedRefreshChatList(dbContacts as ContactItem[]);
    });

    const handleEvent = async () => {
      try {
        const dbContacts = await contactRepo.getContacts();
        await guardedRefreshChatList(dbContacts as ContactItem[]);
      } catch (e) {
        console.error("ChatList: Failed to refresh after event", e);
      }
    };

    if (typeof window !== "undefined") {
      window.addEventListener(
        "nospeak:new-message",
        handleEvent as EventListener,
      );
      window.addEventListener(
        "nospeak:profiles-updated",
        handleEvent as EventListener,
      );
      window.addEventListener(
        "nospeak:conversation-updated",
        handleEvent as EventListener,
      );
    }

    return () => {
      console.log("ChatList: Cleaning up liveQuery subscription");
      contactsSub.unsubscribe();
      if (typeof window !== "undefined") {
        window.removeEventListener(
          "nospeak:new-message",
          handleEvent as EventListener,
        );
        window.removeEventListener(
          "nospeak:profiles-updated",
          handleEvent as EventListener,
        );
        window.removeEventListener(
          "nospeak:conversation-updated",
          handleEvent as EventListener,
        );
      }
    };
  });

  function selectChat(id: string) {
    hapticSelection();
    navigateWithTransition(`/chat/${id}`, { invalidateAll: true });
  }

  // Context menu state
  let contextMenu = $state<{
    isOpen: boolean;
    x: number;
    y: number;
    conversationId: string;
  }>({ isOpen: false, x: 0, y: 0, conversationId: '' });

  let longPressTimer: number | null = null;

  function openContextMenuAt(x: number, y: number, conversationId: string) {
    contextMenu = { isOpen: true, x, y, conversationId };
  }

  function handleMouseDown(e: MouseEvent, conversationId: string) {
    if (window.innerWidth >= 768) return;
    longPressTimer = window.setTimeout(() => {
      openContextMenuAt(e.clientX, e.clientY, conversationId);
      longPressTimer = null;
    }, 500);
  }

  function handleMouseUp() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function handleContextMenu(e: MouseEvent, conversationId: string) {
    if (window.innerWidth >= 768) return;
    e.preventDefault();
    openContextMenuAt(e.clientX, e.clientY, conversationId);
  }

  function handleDotClick(e: MouseEvent, conversationId: string) {
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.bottom + 4;
    contextMenu = { isOpen: true, x, y, conversationId };
  }

  function closeContextMenu() {
    contextMenu.isOpen = false;
  }

  async function handleExport() {
    if (!contextMenu.conversationId) return;
    contextMenu.isOpen = false;
    await exportChatToHtml(contextMenu.conversationId);
  }

  async function handleArchiveToggle() {
    if (!contextMenu.conversationId) return;
    await toggleArchive(contextMenu.conversationId);
    contextMenu.isOpen = false;
  }
</script>

<div
  role="presentation"
  oncontextmenu={(e) => {
    if (!isAndroidApp) return;
    e.preventDefault();
    e.stopPropagation();
  }}
  onselectstart={(e) => {
    if (!isAndroidApp) return;
    e.preventDefault();
  }}
  class:select-none={isAndroidApp}
  class:androidNoCallout={isAndroidApp}
  class="relative flex flex-col h-full bg-white/50 dark:bg-slate-900/50 {isAndroidApp ? '' : 'backdrop-blur-sm'} border-r border-gray-200/50 dark:border-slate-700/70 overflow-hidden"
>
  <div
    class="absolute top-0 left-0 right-0 z-20 flex flex-col pt-safe bg-white/80 dark:bg-slate-900/80 backdrop-blur-xl border-b border-gray-200/50 dark:border-slate-700/70 shadow-sm transition-all duration-200"
  >
    <div class="p-2 h-16 flex items-center justify-between relative">
      {#if $currentUser}
        <div class="flex items-center gap-2">
          <button
            onclick={() => {
              hapticSelection();
              modals.openProfileModal($currentUser.npub);
            }}
            class="flex items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            aria-label="Open profile"
          >
            <Avatar
              npub={$currentUser.npub}
              src={myPicture}
              size="md"
              class="!w-11 !h-11 transition-all duration-150 ease-out"
            />
          </button>

          <Button
            onclick={() => {
              modals.showUserQrModal.set(true);
            }}
            size="icon"
            aria-label="Show nostr QR code"
          >
            <svg
              class="w-6 h-6"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect x="3" y="3" width="6" height="6"></rect>
              <rect x="15" y="3" width="6" height="6"></rect>
              <rect x="3" y="15" width="6" height="6"></rect>
              <path d="M15 15h2v2h-2z"></path>
              <path d="M19 15h2v2h-2z"></path>
              <path d="M15 19h2v2h-2z"></path>
            </svg>
          </Button>
        </div>
      {/if}

      <span
        class="absolute left-1/2 -translate-x-1/2 typ-section text-gray-900 dark:text-white tracking-tight pointer-events-none"
      >
        nospeak
      </span>
      <Button
        onclick={() => {
          modals.showSettingsModal.set(true);
        }}
        size="icon"
        aria-label="Open settings"
      >
        <svg
          class="w-6 h-6"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
          ></path>
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
          ></path>
        </svg>
      </Button>
    </div>
    <Tab
      bind:value={filter}
      tabs={[
        { value: 'all', label: $t('chats.filterAll') },
        { value: 'unread', label: $t('chats.filterUnread') },
        { value: 'groups', label: $t('chats.filterGroups') },
        { value: 'archive', label: $t('chats.archived') }
      ]}
      ariaLabel="Filter chats"
      class="px-2"
      progress={swipeProgress}
    />
  </div>

  {#snippet chatItemRow(item: ChatListItem)}



    <div
      role="button"
      tabindex="0"
      onclick={() => selectChat(item.id)}
      onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectChat(item.id); } }}
      oncontextmenu={(e) => handleContextMenu(e, item.id)}
      onmousedown={(e) => handleMouseDown(e, item.id)}
      onmouseup={handleMouseUp}
      onmouseleave={handleMouseUp}
      onselectstart={(e) => {
        if (!isAndroidApp) return;
        e.preventDefault();
      }}
      class:select-none={isAndroidApp}
      class={`p-3 mx-2 my-1.5 rounded-full cursor-pointer flex items-center gap-3 transition-all duration-200 ease-out group active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-lavender-rgb)/0.45)] ${
        page.url.pathname.includes(item.id)
          ? "bg-[rgb(var(--color-lavender-rgb)/0.20)] dark:bg-[rgb(var(--color-lavender-rgb)/0.24)] text-gray-900 dark:text-[rgb(var(--color-text-rgb)/0.92)] shadow-sm hover:shadow hover:bg-[rgb(var(--color-lavender-rgb)/0.26)] dark:hover:bg-[rgb(var(--color-lavender-rgb)/0.30)] active:bg-[rgb(var(--color-lavender-rgb)/0.32)] dark:active:bg-[rgb(var(--color-lavender-rgb)/0.36)]"
          : "bg-transparent text-gray-700 dark:text-gray-400 hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] dark:hover:bg-[rgb(var(--color-lavender-rgb)/0.16)] hover:text-gray-900 dark:hover:text-white"
      }`}
    >
      <div class="relative shrink-0">
        {#if item.isGroup}
          <GroupAvatar
            participants={item.participants || []}
            size="md"
            class="!w-14 !h-14 md:!w-10 md:!h-10 transition-all duration-150 ease-out"
            style="view-transition-name: chat-avatar-{item.id}"
          />
        {:else}
          <Avatar
            npub={item.id}
            src={item.picture}
            size="md"
            class="!w-14 !h-14 md:!w-10 md:!h-10 transition-all duration-150 ease-out"
            style="view-transition-name: chat-avatar-{item.id}"
          />
        {/if}
        {#if item.hasUnread}
          <div class="absolute bottom-0 right-0 w-3 h-3 bg-green-500 rounded-full border-2 border-[rgb(var(--color-base-rgb))]"></div>
        {/if}
      </div>

      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-1 min-w-0">
          <span
            class="font-bold text-gray-800 dark:text-slate-100 truncate text-[15px]"
            style="view-transition-name: chat-name-{item.id}"
            >{item.name}</span
          >
          {#if item.isGroup}
            <!-- Group icon indicator -->
            <svg
              class="shrink-0 text-gray-600 dark:text-slate-300"
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
              <circle cx="9" cy="7" r="4"></circle>
              <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
              <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
            </svg>
          {:else if item.nip05Status === "valid"}
            <svg
              class="shrink-0 text-green-500"
              xmlns="http://www.w3.org/2000/svg"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
              <path d="m9 12 2 2 4-4"></path>
            </svg>
          {/if}
          {#if item.lastMessageTime > 0}
            <span
              class="ms-auto text-xs text-gray-500 dark:text-slate-400 shrink-0"
              title={new Date(item.lastMessageTime).toLocaleString()}
            >
              {getRelativeTime(item.lastMessageTime, currentTime)}
            </span>
          {/if}
          <button
            type="button"
            class="hidden md:inline-flex py-1 pe-0 ps-px rounded-s hover:bg-gray-100/50 dark:hover:bg-slate-700/50 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            onclick={(e) => handleDotClick(e, item.id)}
            aria-label="Chat options"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="12" cy="5" r="2"/>
              <circle cx="12" cy="12" r="2"/>
              <circle cx="12" cy="19" r="2"/>
            </svg>
          </button>
        </div>
        {#if item.lastMessageText}
          <div
            class="typ-body text-gray-800 dark:text-slate-300 truncate"
          >
            {parseMarkdownPreview(item.lastMessageText)}
          </div>
        {/if}
      </div>
    </div>
  {/snippet}

  {#snippet loadingSkeleton()}
    <div class="space-y-3 p-3 animate-pulse">
      {#each Array(5) as _}
        <div
          class="flex items-center gap-3 p-3 rounded-full bg-[rgb(var(--color-lavender-rgb)/0.10)] dark:bg-[rgb(var(--color-lavender-rgb)/0.14)]"
        >
          <div
            class="w-12 h-12 rounded-full bg-gray-200/50 dark:bg-slate-700/50"
          ></div>
          <div class="flex-1 space-y-2">
            <div
              class="h-4 bg-gray-200/50 dark:bg-slate-700/50 rounded w-2/3"
            ></div>
            <div
              class="h-3 bg-gray-200/50 dark:bg-slate-700/50 rounded w-1/3"
            ></div>
          </div>
        </div>
      {/each}
      <div class="text-center text-sm text-gray-700 dark:text-slate-400 mt-4">
        {$t("chats.emptyHint")}
      </div>
    </div>
  {/snippet}

  {#snippet favoritesRow()}
    {#if favoritesCount > 0}



      <div
        role="button"
        tabindex="0"
        onclick={() => goto('/chat/favorites')}
        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goto('/chat/favorites'); } }}
        class={`py-2 px-4 mx-2 my-1.5 rounded-full cursor-pointer flex items-center gap-2.5 transition-all duration-200 ease-out group active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-lavender-rgb)/0.45)] ${
          page.url.pathname === '/chat/favorites'
            ? "bg-[rgb(var(--color-lavender-rgb)/0.20)] dark:bg-[rgb(var(--color-lavender-rgb)/0.24)] text-gray-900 dark:text-[rgb(var(--color-text-rgb)/0.92)] shadow-sm hover:shadow hover:bg-[rgb(var(--color-lavender-rgb)/0.26)] dark:hover:bg-[rgb(var(--color-lavender-rgb)/0.30)] active:bg-[rgb(var(--color-lavender-rgb)/0.32)] dark:active:bg-[rgb(var(--color-lavender-rgb)/0.36)]"
            : "bg-transparent text-gray-700 dark:text-gray-400 hover:bg-[rgb(var(--color-lavender-rgb)/0.12)] dark:hover:bg-[rgb(var(--color-lavender-rgb)/0.16)] hover:text-gray-900 dark:hover:text-white"
        }`}
      >
        <svg class="w-4 h-4 shrink-0 text-[rgb(var(--color-lavender-rgb))]" fill="currentColor" viewBox="0 0 20 20">
          <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"/>
        </svg>
        <span class="font-bold text-[15px] truncate">{$t('chats.favorites')}</span>
        <span class="text-xs text-gray-500 dark:text-slate-400">{favoritesCount}</span>
      </div>
    {/if}
  {/snippet}

  <!-- Swipe container: horizontal flex with 4 panels, one per tab -->
  <div class="flex-1 overflow-hidden">
    <div
      class="flex h-full"
      style="width: {tabValues.length * 100}%"
      use:tabSwipe={{
        tabCount: tabValues.length,
        activeIndex: tabIndex,
        onIndexChange: handleTabIndexChange,
        onProgress: handleSwipeProgress
      }}
    >
      <!-- Panel: All -->
      <div class="h-full overflow-y-auto custom-scrollbar native-scroll pt-[calc(120px+env(safe-area-inset-top))] pb-safe-offset-16" style="width: {100 / tabValues.length}%" use:overscroll>
        {#if chatItems.length === 0}
          {@render loadingSkeleton()}
        {:else if allItems.length === 0}
          <div class="text-center text-sm text-gray-500 dark:text-slate-400 mt-8 px-4">
            {$t("chats.emptyHint")}
          </div>
        {:else}
          {@render favoritesRow()}
          {#each allItems as item (item.id)}
            {@render chatItemRow(item)}
          {/each}
        {/if}
      </div>

      <!-- Panel: Unread -->
      <div class="h-full overflow-y-auto custom-scrollbar native-scroll pt-[calc(120px+env(safe-area-inset-top))] pb-safe-offset-16" style="width: {100 / tabValues.length}%" use:overscroll>
        {#if chatItems.length === 0}
          {@render loadingSkeleton()}
        {:else if unreadItems.length === 0}
          <div class="text-center text-sm text-gray-500 dark:text-slate-400 mt-8 px-4">
            {$t("chats.emptyUnread")}
          </div>
        {:else}
          {#each unreadItems as item (item.id)}
            {@render chatItemRow(item)}
          {/each}
        {/if}
      </div>

      <!-- Panel: Groups -->
      <div class="h-full overflow-y-auto custom-scrollbar native-scroll pt-[calc(120px+env(safe-area-inset-top))] pb-safe-offset-16" style="width: {100 / tabValues.length}%" use:overscroll>
        {#if chatItems.length === 0}
          {@render loadingSkeleton()}
        {:else if groupItems.length === 0}
          <div class="text-center text-sm text-gray-500 dark:text-slate-400 mt-8 px-4">
            {$t("chats.emptyGroups")}
          </div>
        {:else}
          {#each groupItems as item (item.id)}
            {@render chatItemRow(item)}
          {/each}
        {/if}
      </div>

      <!-- Panel: Archive -->
      <div class="h-full overflow-y-auto custom-scrollbar native-scroll pt-[calc(120px+env(safe-area-inset-top))] pb-safe-offset-16" style="width: {100 / tabValues.length}%" use:overscroll>
        {#if chatItems.length === 0}
          {@render loadingSkeleton()}
        {:else if archiveItems.length === 0}
          <div class="text-center text-sm text-gray-500 dark:text-slate-400 mt-8 px-4">
            {$t("chats.emptyArchive")}
          </div>
        {:else}
          {#each archiveItems as item (item.id)}
            {@render chatItemRow(item)}
          {/each}
        {/if}
      </div>
    </div>
  </div>

  <ConnectionStatus />

  <!-- FAB button to open contacts -->
  <button
    onclick={() => {
      hapticSelection();
      if (isAndroidApp) {
        goto('/contacts');
      } else {
        modals.showManageContactsModal.set(true);
      }
    }}
    class="absolute end-4 w-14 h-14 rounded-full bg-[rgb(var(--color-lavender-rgb))] text-white dark:text-[rgb(var(--color-crust-rgb))] shadow-lg flex items-center justify-center z-30 hover:scale-105 active:scale-95 transition-transform mb-safe {isAndroidApp ? 'bottom-24' : 'bottom-16'}"
    aria-label={$t("chats.addContact")}
  >
    <svg
      class="w-7 h-7"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  </button>
</div>

<ChatContextMenu
  isOpen={contextMenu.isOpen}
  x={contextMenu.x}
  y={contextMenu.y}
  onClose={closeContextMenu}
  onExport={handleExport}
  onArchive={handleArchiveToggle}
  isArchived={$archivedConversationIds.has(contextMenu.conversationId)}
/>

<style>
  .androidNoCallout :global(*) {
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
</style>
