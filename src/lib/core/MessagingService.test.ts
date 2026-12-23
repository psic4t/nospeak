import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessagingService } from './Messaging';
import { followGate } from '$lib/core/voiceCall/followGate';
import { contactRepo } from '$lib/db/ContactRepository';
import { messageRepo } from '$lib/db/MessageRepository';
import { signer, currentUser } from '$lib/stores/auth';
import { get } from 'svelte/store';
import { connectionManager } from './connection/instance';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nip44 } from 'nostr-tools';
import * as nostrTools from 'nostr-tools';

const { mockVerifyEvent } = vi.hoisted(() => {
    return { mockVerifyEvent: vi.fn().mockReturnValue(true) };
});

vi.mock('nostr-tools', async (importOriginal) => {
    const actual = await importOriginal() as any;
    return {
        ...actual,
        nip19: {
            ...actual.nip19,
            decode: vi.fn().mockReturnValue({ data: 'recipient-pubkey' }),
            npubEncode: vi.fn().mockReturnValue('npub1sender'),
        },
        getEventHash: vi.fn().mockReturnValue('0000000000000000000000000000000000000000000000000000000000000000'),
        verifyEvent: mockVerifyEvent,
    };
});

// Mock dependencies
vi.mock('./connection/publishWithDeadline', () => ({
    publishWithDeadline: vi.fn(),
}));

vi.mock('$lib/core/FileEncryption', () => ({
    encryptFileWithAesGcm: vi.fn().mockResolvedValue({
        ciphertext: new Uint8Array([1, 2, 3]),
        key: 'key',
        nonce: 'nonce',
        size: 3,
        hashEncrypted: 'hash',
        hashPlain: 'hashPlain',
    }),
}));

vi.mock('$lib/stores/sending', () => ({
    initRelaySendStatus: vi.fn(),
    registerRelaySuccess: vi.fn(),
}));

vi.mock('$lib/db/ContactRepository');
vi.mock('$lib/db/MessageRepository');
vi.mock('$lib/db/ConversationRepository', () => ({
    conversationRepo: {
        getConversation: vi.fn().mockResolvedValue(null),
        markActivity: vi.fn().mockResolvedValue(undefined),
    },
    isGroupConversationId: vi.fn().mockReturnValue(false),
    deriveConversationId: vi.fn().mockReturnValue('test-conversation-id'),
}));
vi.mock('$lib/db/ProfileRepository', () => ({
    profileRepo: {
        getProfile: vi.fn().mockResolvedValue({ messagingRelays: ['wss://relay.test'] }),
        getProfileIgnoreTTL: vi.fn(),
        updateProfile: vi.fn(),
    },
}));
vi.mock('./NotificationService');
vi.mock('$lib/stores/auth');
vi.mock('$lib/stores/sync', () => ({
    startSync: vi.fn(),
    updateSyncProgress: vi.fn(),
    endSync: vi.fn(),
}));
vi.mock('svelte/store');
vi.mock('./ProfileResolver');

vi.mock('$lib/stores/reactions', () => ({
    reactionsStore: {
        refreshSummariesForTarget: vi.fn(),
        applyReactionUpdate: vi.fn(),
        subscribeToMessageReactions: vi.fn(),
    },
}));

vi.mock('$lib/db/ReactionRepository', () => ({
    reactionRepo: {
        upsertReaction: vi.fn().mockResolvedValue(undefined),
        getReactionsForTarget: vi.fn().mockResolvedValue([]),
        hasReaction: vi.fn().mockResolvedValue(false),
        hasReactionByContent: vi.fn().mockResolvedValue(false),
        deleteExpiredReadReceipts: vi.fn().mockResolvedValue(0),
    },
}));

vi.mock('$lib/i18n', () => ({
    t: {
        subscribe: vi.fn((fn) => {
            fn((key: string) => key);
            return () => {};
        })
    }
}));

vi.mock('./connection/instance', () => ({
    connectionManager: {
        fetchEvents: vi.fn().mockResolvedValue([]),
        subscribe: vi.fn(),
        getConnectedRelays: vi.fn().mockReturnValue(['wss://relay.example.com']),
        addTemporaryRelay: vi.fn(),
        cleanupTemporaryConnections: vi.fn(),
    },
    retryQueue: {
        enqueue: vi.fn(),
    },
}));

describe('MessagingService - Auto-add Contacts', () => {
    let messagingService: MessagingService;
    let mockSigner: any;

    beforeEach(async () => {
        vi.clearAllMocks();
        messagingService = new MessagingService();

        mockSigner = {
            getPublicKey: vi.fn().mockResolvedValue('79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef'), // 64 chars
            decrypt: vi.fn(),
            encrypt: vi.fn().mockResolvedValue('ciphertext'),
            signEvent: vi.fn().mockResolvedValue({}),
        };

        vi.mocked(get).mockReturnValue(mockSigner);
        vi.mocked(contactRepo.getContacts).mockResolvedValue([]);
        vi.mocked(contactRepo.addContact).mockResolvedValue();
        vi.mocked(messageRepo.countMessages).mockResolvedValue(1);
        vi.mocked(messageRepo.hasMessage).mockResolvedValue(false);
        vi.mocked(messageRepo.hasMessages).mockResolvedValue(new Set());
        vi.mocked(messageRepo.saveMessage).mockResolvedValue();
        vi.mocked(messageRepo.saveMessages).mockResolvedValue();
        vi.mocked(messageRepo.getMessageByRumorId).mockResolvedValue(undefined);

        // Mock profileResolver
        const { profileResolver } = await import('./ProfileResolver');
        vi.mocked(profileResolver.resolveProfile).mockResolvedValue();
    });

    describe('autoAddContact method', () => {
        it('should add unknown contact', async () => {
            const npub = 'npub1test';

            await (messagingService as any).autoAddContact(npub);

            expect(contactRepo.getContacts).toHaveBeenCalled();
            expect(contactRepo.addContact).toHaveBeenCalledWith(npub, expect.any(Number), expect.any(Number));
        });

        it('should not add contact if already exists', async () => {
            const npub = 'npub1existing';
            vi.mocked(contactRepo.getContacts).mockResolvedValue([{ npub, createdAt: Date.now() }]);

            await (messagingService as any).autoAddContact(npub);

            expect(contactRepo.addContact).not.toHaveBeenCalled();
        });

        it('should handle errors gracefully', async () => {
            const npub = 'npub1error';
            vi.mocked(contactRepo.addContact).mockRejectedValue(new Error('Database error'));

            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => { });

            await (messagingService as any).autoAddContact(npub);

            expect(consoleSpy).toHaveBeenCalledWith('Failed to auto-add contact:', expect.any(Error));
            consoleSpy.mockRestore();
        });
    });

    describe('fetchHistory method', () => {
        it('should return early if no signer available', async () => {
            vi.mocked(get).mockReturnValue(null);

            const result = await messagingService.fetchHistory();

            expect(result).toEqual({ totalFetched: 0, processed: 0, messagesSaved: 0 });
        });

        it('first-time sync pages until relays return 0 events', async () => {
            const nowSeconds = 2_000_000_000;
            const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(nowSeconds * 1000);

            vi.mocked(messageRepo.countMessages).mockResolvedValue(0);

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            vi.mocked(messageRepo.hasMessages).mockImplementation(async (eventIds: string[]) => new Set(eventIds));

            const makeEvents = (prefix: string, start: number) =>
                Array.from({ length: 50 }, (_, index) => ({
                    id: `${prefix}-${index}`,
                    pubkey: 'sender',
                    content: 'cipher',
                    created_at: start - index,
                    tags: [],
                })) as any[];

            // Batch 1: 50 events
            const batch1 = makeEvents('b1', nowSeconds);
            // Batch 2: 50 more events
            const batch2 = makeEvents('b2', nowSeconds - 50);
            // Batch 3: empty - signals end of history

            let callCount = 0;
            vi.mocked(connectionManager.fetchEvents).mockImplementation(async () => {
                callCount += 1;
                if (callCount === 1) return batch1;
                if (callCount === 2) return batch2;
                return []; // Batch 3: empty, stops pagination
            });

            vi.spyOn(messagingService as any, 'processGiftWrapToMessage').mockResolvedValue(null);

            await messagingService.fetchHistory();

            // Should fetch 3 batches: 2 with events, 1 empty to signal end
            expect(connectionManager.fetchEvents).toHaveBeenCalledTimes(3);
            dateSpy.mockRestore();
        });

        it('returning-user sync still fetches only one batch', async () => {
            const nowSeconds = 2_000_000_000;
            const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(nowSeconds * 1000);

            vi.mocked(messageRepo.countMessages).mockResolvedValue(123);

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const batch = Array.from({ length: 50 }, (_, index) => ({
                id: `evt-${index}`,
                pubkey: 'sender',
                content: 'cipher',
                created_at: nowSeconds - index,
                tags: [],
            })) as any[];

            vi.mocked(messageRepo.hasMessages).mockImplementation(async (eventIds: string[]) => new Set(eventIds));
            vi.mocked(connectionManager.fetchEvents).mockResolvedValue(batch);

            vi.spyOn(messagingService as any, 'processGiftWrapToMessage').mockResolvedValue(null);

            await messagingService.fetchHistory();

            expect(connectionManager.fetchEvents).toHaveBeenCalledTimes(1);
            dateSpy.mockRestore();
        });

        it('should have debouncing mechanism properties', () => {
            // Test that debouncing properties exist
            expect((messagingService as any).isFetchingHistory).toBeDefined();
            expect((messagingService as any).lastHistoryFetch).toBeDefined();
            expect((messagingService as any).HISTORY_FETCH_DEBOUNCE).toBe(5000);
        });
    });

    describe('Group network history backfill', () => {
        function useUserAndSigner() {
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });
        }

        function makeEvents(ids: string[], startCreatedAt: number) {
            return ids.map((id, index) => ({
                id,
                pubkey: 'sender',
                content: 'cipher',
                created_at: startCreatedAt - index,
                tags: [],
            })) as any[];
        }

        // Map each gift-wrap event to a saved message; conversationId is derived
        // from the event id prefix ('g' = target group, else 'other').
        function stubProcessing() {
            vi.spyOn(messagingService as any, 'processGiftWrapToMessage').mockImplementation(
                async (event: any) => ({
                    recipientNpub: 'npub1sender',
                    conversationId: event.id.startsWith('g') ? 'group123' : 'other-convo',
                    direction: 'received',
                    sentAt: event.created_at * 1000,
                    eventId: event.id,
                    rumorId: event.id,
                    message: 'hi',
                })
            );
        }

        it('counts messagesSavedForConversationId by conversationId', async () => {
            useUserAndSigner();
            vi.mocked(messageRepo.hasMessages).mockResolvedValue(new Set());
            stubProcessing();
            vi.mocked(connectionManager.fetchEvents).mockResolvedValue(
                makeEvents(['g1', 'g2', 'o1', 'o2'], 1000)
            );

            const result = await (messagingService as any).fetchMessages({
                until: 2000,
                limit: 100,
                abortOnDuplicates: false,
                maxBatches: 1,
                targetConversationId: 'group123',
            });

            expect(result.messagesSaved).toBe(4);
            expect(result.messagesSavedForConversationId).toBe(2);
        });

        it('returns an advancing oldestUntilReached cursor', async () => {
            useUserAndSigner();
            vi.mocked(messageRepo.hasMessages).mockResolvedValue(new Set());
            stubProcessing();
            // created_at: 100, 90, 80 -> oldest is 80
            vi.mocked(connectionManager.fetchEvents).mockResolvedValue([
                { id: 'g1', pubkey: 'p', content: 'c', created_at: 100, tags: [] },
                { id: 'g2', pubkey: 'p', content: 'c', created_at: 90, tags: [] },
                { id: 'g3', pubkey: 'p', content: 'c', created_at: 80, tags: [] },
            ] as any[]);

            const result = await (messagingService as any).fetchMessages({
                until: 2000,
                limit: 100,
                abortOnDuplicates: false,
                maxBatches: 1,
                targetConversationId: 'group123',
            });

            expect(result.oldestUntilReached).toBe(79);
        });

        it('sets reachedEnd only when a batch returns zero events', async () => {
            useUserAndSigner();
            vi.mocked(messageRepo.hasMessages).mockResolvedValue(new Set());
            stubProcessing();

            let call = 0;
            vi.mocked(connectionManager.fetchEvents).mockImplementation(async () => {
                call += 1;
                return call === 1 ? makeEvents(['g1', 'g2'], 1000) : [];
            });

            const ended = await (messagingService as any).fetchMessages({
                until: 2000,
                limit: 100,
                abortOnDuplicates: false,
                maxBatches: 3,
                targetConversationId: 'group123',
            });
            expect(ended.reachedEnd).toBe(true);

            // A full batch stopped by maxBatches is NOT the end of relay history.
            vi.mocked(connectionManager.fetchEvents).mockResolvedValue(makeEvents(['g1', 'g2'], 1000));
            const capped = await (messagingService as any).fetchMessages({
                until: 2000,
                limit: 100,
                abortOnDuplicates: false,
                maxBatches: 1,
                targetConversationId: 'group123',
            });
            expect(capped.reachedEnd).toBe(false);
        });

        it('fetchOlderMessages forwards targetConversationId and maxBatches to fetchMessages', async () => {
            useUserAndSigner();
            vi.mocked(connectionManager.getConnectedRelays).mockReturnValue(['wss://relay.example.com'] as any);

            const fetchMessagesSpy = vi
                .spyOn(messagingService as any, 'fetchMessages')
                .mockResolvedValue({
                    totalFetched: 5,
                    processed: 5,
                    messagesSaved: 5,
                    messagesSavedForConversationId: 2,
                    oldestUntilReached: 1234,
                    reachedEnd: false,
                });

            const result = await messagingService.fetchOlderMessages(2000, {
                targetConversationId: 'group123',
                maxBatches: 5,
            });

            expect(fetchMessagesSpy).toHaveBeenCalledTimes(1);
            expect(fetchMessagesSpy.mock.calls[0][0]).toMatchObject({
                until: 2000,
                maxBatches: 5,
                targetConversationId: 'group123',
            });
            expect(result.messagesSavedForConversationId).toBe(2);
            expect(result.oldestUntilReached).toBe(1234);
            expect(result.reachedEnd).toBe(false);
        });
    });

    describe('listenForMessages', () => {
        it('subscribes without a since filter', () => {
            const unsubscribeMock = vi.fn();
            vi.mocked(connectionManager.subscribe).mockReturnValue(unsubscribeMock);

            const pubkey = 'test-pubkey';
            const unsubscribe = messagingService.listenForMessages(pubkey);

            expect(connectionManager.subscribe).toHaveBeenCalledTimes(1);
            const [filters] = vi.mocked(connectionManager.subscribe).mock.calls[0];

            expect(Array.isArray(filters)).toBe(true);
            expect(filters).toHaveLength(1);
            // After NIP-AC migration the JS layer subscribes to both kind
            // 1059 (chat / call-history) and kind 21059 (NIP-AC ephemeral
            // signaling) on the same filter.
            expect(filters[0].kinds).toEqual([1059, 21059]);
            expect(filters[0]['#p']).toEqual([pubkey]);
            expect(filters[0].since).toBeUndefined();
            expect(unsubscribe).toBe(unsubscribeMock);
        });

        it('startSubscriptionsForCurrentUser starts a single global subscription', async () => {
            const unsubscribeMock = vi.fn();
            vi.mocked(connectionManager.subscribe).mockReturnValue(unsubscribeMock);

            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue('test-pubkey'),
            };

            // First call to get() returns signer, second call returns currentUser
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                if (store === (currentUser as any)) return { npub: 'npub1test' };
                return null;
            });

            const startWatching = vi.spyOn(followGate, 'startWatching').mockReturnValue(undefined);
            const stopWatching = vi.spyOn(followGate, 'stopWatching').mockReturnValue(undefined);

            await (messagingService as any).startSubscriptionsForCurrentUser();

            expect(connectionManager.subscribe).toHaveBeenCalledTimes(1);
            expect(startWatching).toHaveBeenCalledTimes(1);

            // Calling again with same user should be idempotent
            await (messagingService as any).startSubscriptionsForCurrentUser();
            expect(connectionManager.subscribe).toHaveBeenCalledTimes(1);

            // Stopping should call underlying unsubscribe once
            (messagingService as any).stopSubscriptions();
            expect(unsubscribeMock).toHaveBeenCalledTimes(1);
            expect(stopWatching).toHaveBeenCalledTimes(1);
        });

        it('deduplicates live events across multiple relays by id', async () => {
            const unsubscribeMock = vi.fn();
            let handler: any = null;

            vi.mocked(connectionManager.subscribe).mockImplementation((_filters: any[], onEvent: (event: any) => void) => {
                handler = onEvent as any;
                return unsubscribeMock;
            });

            const pubkey = 'test-pubkey';
            messagingService.listenForMessages(pubkey);

            const event = { id: 'event-id-1', pubkey: 'sender', content: 'cipher', created_at: 1, tags: [] } as any;

            const hasMessageSpy = vi.mocked(messageRepo.hasMessage);
            hasMessageSpy.mockResolvedValue(false);

            const handleGiftWrapSpy = vi.spyOn(messagingService as any, 'handleGiftWrap').mockResolvedValue(undefined);

            await handler?.(event);
            await handler?.(event);

            expect(handleGiftWrapSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe('notification suppression for history messages', () => {
        it('should have isFetchingHistory property', () => {
            // Test that the isFetchingHistory property exists for tracking history state
            expect((messagingService as any).isFetchingHistory).toBeDefined();
            expect(typeof (messagingService as any).isFetchingHistory).toBe('boolean');
        });

        it('should track isFetchingHistory state during fetchHistory', async () => {
            // Test that we can set and get the isFetchingHistory state
            expect((messagingService as any).isFetchingHistory).toBe(false);

            // Simulate setting the flag
            (messagingService as any).isFetchingHistory = true;
            expect((messagingService as any).isFetchingHistory).toBe(true);

            // Reset for other tests
            (messagingService as any).isFetchingHistory = false;
        });
    });

    describe('fetchOlderMessages', () => {
        it('should call fetchMessages with correct parameters', async () => {
            // We spy on the private method fetchMessages by casting to any
            const spy = vi.spyOn(messagingService as any, 'fetchMessages').mockResolvedValue({ totalFetched: 10, processed: 10, messagesSaved: 0 });

            await messagingService.fetchOlderMessages(1234567890);

            expect(spy).toHaveBeenCalledWith(expect.objectContaining({
                until: 1234567890,
                limit: 100,
                maxBatches: 1,
                abortOnDuplicates: false,
                timeoutMs: 5000,
            }));

            const callArg = spy.mock.calls[0][0] as any;
            expect(callArg.minUntil).toBeUndefined();
            expect(callArg.targetChatNpub).toBeUndefined();
        });

        it('should set isFetchingHistory flag while running', async () => {
            // Mock fetchMessages to take some time
            vi.spyOn(messagingService as any, 'fetchMessages').mockImplementation(async () => {
                await new Promise(resolve => setTimeout(resolve, 10));
                return { totalFetched: 0, processed: 0, messagesSaved: 0 };
            });

            const fetchPromise = messagingService.fetchOlderMessages(1234567890);
            expect((messagingService as any).isFetchingHistory).toBe(true);
            await fetchPromise;
            expect((messagingService as any).isFetchingHistory).toBe(false);
        });
    });

    describe('send confirmation semantics', () => {
        it('sendMessage saves locally after at least one recipient relay success', async () => {
            const { publishWithDeadline } = await import('./connection/publishWithDeadline');
            vi.mocked(publishWithDeadline as any).mockResolvedValue({
                successfulRelays: ['wss://relay.test'],
                failedRelays: [],
                timedOutRelays: [],
            });

            vi.spyOn(messagingService as any, 'createGiftWrap')
                .mockResolvedValueOnce({ id: 'recipient-wrap', kind: 1059 } as any)
                .mockResolvedValueOnce({ id: 'self-wrap', kind: 1059 } as any);

            await messagingService.sendMessage('npub1recipient', 'hello');

            expect(messageRepo.saveMessage).toHaveBeenCalledTimes(1);
            expect(vi.mocked(messageRepo.saveMessage).mock.calls[0][0].message).toBe('hello');
        });

        it('sendMessage throws and does not save when no recipient relays succeed', async () => {
            const { publishWithDeadline } = await import('./connection/publishWithDeadline');
            vi.mocked(publishWithDeadline as any).mockResolvedValue({
                successfulRelays: [],
                failedRelays: ['wss://relay.test'],
                timedOutRelays: [],
            });

            vi.spyOn(messagingService as any, 'createGiftWrap')
                .mockResolvedValueOnce({ id: 'self-wrap', kind: 1059 } as any)
                .mockResolvedValueOnce({ id: 'recipient-wrap', kind: 1059 } as any);

            await expect(messagingService.sendMessage('npub1recipient', 'hello')).rejects.toThrow('Failed to send message to any relay');
            expect(messageRepo.saveMessage).not.toHaveBeenCalled();
        });

        it('sendFileMessage throws and does not save when no recipient relays succeed', async () => {
            const { publishWithDeadline } = await import('./connection/publishWithDeadline');
            vi.mocked(publishWithDeadline as any).mockResolvedValue({
                successfulRelays: [],
                failedRelays: ['wss://relay.test'],
                timedOutRelays: [],
            });

            vi.spyOn(messagingService as any, 'uploadEncryptedMedia').mockResolvedValue('https://example.com/file');
            vi.spyOn(messagingService as any, 'createGiftWrap')
                .mockResolvedValueOnce({ id: 'self-wrap', kind: 1059 } as any)
                .mockResolvedValueOnce({ id: 'recipient-wrap', kind: 1059 } as any);

            const file = new File([new Uint8Array([1, 2, 3])], 'test.png', { type: 'image/png' });

            await expect(messagingService.sendFileMessage('npub1recipient', file, 'image')).rejects.toThrow('Failed to send message to any relay');
            expect(messageRepo.saveMessage).not.toHaveBeenCalled();
        });
    });

    describe('reactions handling', () => {
        it('processReactionRumor stores reaction via repository', async () => {
            const hexPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue(hexPubkey),
            };

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const messaging = new MessagingService();
            const rumor: any = {
                kind: 7,
                pubkey: hexPubkey,
                content: '+',
                created_at: 123,
                tags: [
                    ['p', hexPubkey],
                    ['e', 'target-event-id'],
                ],
            };

            const { reactionRepo } = await import('$lib/db/ReactionRepository');
            const upsertSpy = vi.spyOn(reactionRepo, 'upsertReaction');

            await (messaging as any).processReactionRumor(rumor, 'wrap-id');

            expect(upsertSpy).toHaveBeenCalledTimes(1);
            const callArg = upsertSpy.mock.calls[0][0];
            expect(callArg.targetEventId).toBe('target-event-id');
            expect(callArg.emoji).toBe('👍');
        });

        it('processReactionRumor updates contact activity and triggers notification for incoming reactions', async () => {
            const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
            const otherPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
            };

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const messaging = new MessagingService();
            const rumor: any = {
                kind: 7,
                pubkey: otherPubkey,
                content: '❤️',
                created_at: 456,
                tags: [
                    ['p', myPubkey],
                    ['e', 'target-event-id'],
                ],
            };

            const { contactRepo } = await import('$lib/db/ContactRepository');
            const markActivitySpy = vi.spyOn(contactRepo, 'markActivity').mockResolvedValue();
            const { notificationService } = await import('./NotificationService');
            const notifSpy = vi.spyOn(notificationService, 'showReactionNotification').mockResolvedValue();

            await (messaging as any).processReactionRumor(rumor, 'wrap-id');

            expect(markActivitySpy).toHaveBeenCalledTimes(1);
            const [npubArg, timestampArg] = markActivitySpy.mock.calls[0];
            expect(typeof npubArg).toBe('string');
            expect(timestampArg).toBe(456 * 1000);

            expect(notifSpy).toHaveBeenCalledTimes(1);
        });

        it('sendReaction method is exposed', () => {
            const messaging = new MessagingService();
            expect(typeof (messaging as any).sendReaction).toBe('function');
        });

        it('sendGroupReaction method is exposed', () => {
            const messaging = new MessagingService();
            expect(typeof (messaging as any).sendGroupReaction).toBe('function');
        });

        it('sendFileMessage method is exposed', () => {
            const messaging = new MessagingService();
            expect(typeof (messaging as any).sendFileMessage).toBe('function');
        });

        it('processReactionRumor uses conversationId for group reactions', async () => {
            const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
            const otherPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const groupConversationId = 'group123456789ab';
            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
            };

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            // Mock the target message lookup to return a group message
            vi.mocked(messageRepo.getMessageByRumorId).mockResolvedValue({
                recipientNpub: 'npub1other',
                conversationId: groupConversationId,
                message: 'test',
                sentAt: Date.now(),
                eventId: 'event-id',
                rumorId: 'target-event-id',
                direction: 'received',
                createdAt: Date.now(),
            });

            const messaging = new MessagingService();
            const rumor: any = {
                kind: 7,
                pubkey: otherPubkey,
                content: '👍',
                created_at: 789,
                tags: [
                    ['p', myPubkey],
                    ['e', 'target-event-id'],
                ],
            };

            const { conversationRepo } = await import('$lib/db/ConversationRepository');
            const markActivitySpy = vi.spyOn(conversationRepo, 'markActivity').mockResolvedValue();
            const { contactRepo } = await import('$lib/db/ContactRepository');
            const contactMarkActivitySpy = vi.spyOn(contactRepo, 'markActivity').mockResolvedValue();

            await (messaging as any).processReactionRumor(rumor, 'wrap-id');

            // For group reactions, should mark conversation activity, not contact activity
            expect(markActivitySpy).toHaveBeenCalledWith(groupConversationId);
            expect(contactMarkActivitySpy).not.toHaveBeenCalled();
        });

        it('processReactionRumor falls back to contact activity for 1-on-1 reactions', async () => {
            const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
            const otherPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
            };

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            // Mock the target message lookup to return a 1-on-1 message
            // (conversationId equals recipientNpub for 1-on-1)
            vi.mocked(messageRepo.getMessageByRumorId).mockResolvedValue({
                recipientNpub: 'npub1other',
                conversationId: 'npub1other',
                message: 'test',
                sentAt: Date.now(),
                eventId: 'event-id',
                rumorId: 'target-event-id',
                direction: 'received',
                createdAt: Date.now(),
            });

            const messaging = new MessagingService();
            const rumor: any = {
                kind: 7,
                pubkey: otherPubkey,
                content: '❤️',
                created_at: 456,
                tags: [
                    ['p', myPubkey],
                    ['e', 'target-event-id'],
                ],
            };

            const { conversationRepo } = await import('$lib/db/ConversationRepository');
            const convMarkActivitySpy = vi.spyOn(conversationRepo, 'markActivity').mockResolvedValue();
            const { contactRepo } = await import('$lib/db/ContactRepository');
            const contactMarkActivitySpy = vi.spyOn(contactRepo, 'markActivity').mockResolvedValue();

            await (messaging as any).processReactionRumor(rumor, 'wrap-id');

            // For 1-on-1 reactions, should mark contact activity, not conversation activity
            expect(contactMarkActivitySpy).toHaveBeenCalledTimes(1);
            expect(convMarkActivitySpy).not.toHaveBeenCalled();
        });

        it('createMessageFromRumor calculates rumorId', async () => {
            const s: any = {
                getPublicKey: vi.fn().mockResolvedValue('79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef'),
            };
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return s;
                return null;
            });

            const messaging = new MessagingService();
            const rumor: any = {
                kind: 14,
                pubkey: '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef',
                content: 'test message',
                created_at: 1600000000,
                tags: [['p', '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef']],
            };

            const msg = await (messaging as any).createMessageFromRumor(rumor, 'wrap-id');
            expect(msg.rumorId).toBeDefined();
            expect(typeof msg.rumorId).toBe('string');
            expect(msg.rumorId).toBe('0000000000000000000000000000000000000000000000000000000000000000');
        });
    });

    describe('NIP-17 seal signature verification (security)', () => {
        let messagingService: MessagingService;
        let mockSigner: any;
        const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
        const senderPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

        beforeEach(() => {
            vi.clearAllMocks();
            messagingService = new MessagingService();

            // Create valid seal and rumor JSON
            const validRumor = JSON.stringify({
                kind: 14,
                pubkey: senderPubkey,
                content: 'test message',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
            });

            const validSeal = JSON.stringify({
                kind: 13,
                pubkey: senderPubkey,
                content: 'A'.repeat(132), // Must be >= 132 chars to pass NIP-44 payload length validation
                created_at: 1600000000,
                tags: [],
                sig: 'valid-signature',
            });

            mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
                decrypt: vi.fn()
                    .mockResolvedValueOnce(validSeal)  // First call: decrypt gift wrap -> seal
                    .mockResolvedValueOnce(validRumor), // Second call: decrypt seal -> rumor
                encrypt: vi.fn().mockResolvedValue('ciphertext'),
                signEvent: vi.fn().mockResolvedValue({}),
            };

            vi.mocked(get).mockReturnValue(mockSigner);
            mockVerifyEvent.mockReturnValue(true);
        });

        it('should reject gift wrap with invalid seal signature', async () => {
            mockVerifyEvent.mockReturnValue(false);

            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(consoleSpy).toHaveBeenCalledWith(
                'Failed to unwrap/decrypt message:',
                expect.objectContaining({ message: expect.stringContaining('Invalid seal signature') })
            );
            consoleSpy.mockRestore();
        });

        it('should reject gift wrap when seal.pubkey does not match rumor.pubkey', async () => {
            // Create mismatched seal - seal.pubkey differs from rumor.pubkey
            const rumorWithDifferentPubkey = JSON.stringify({
                kind: 14,
                pubkey: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', // Different!
                content: 'forged message',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
            });

            const sealWithSenderPubkey = JSON.stringify({
                kind: 13,
                pubkey: senderPubkey, // Doesn't match rumor.pubkey
                content: 'A'.repeat(132), // Must be >= 132 chars to pass NIP-44 payload length validation
                created_at: 1600000000,
                tags: [],
                sig: 'valid-signature',
            });

            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(sealWithSenderPubkey)
                .mockResolvedValueOnce(rumorWithDifferentPubkey);

            mockVerifyEvent.mockReturnValue(true); // Signature is valid

            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(consoleSpy).toHaveBeenCalledWith(
                'Failed to unwrap/decrypt message:',
                expect.objectContaining({ message: expect.stringContaining('Seal pubkey does not match rumor pubkey') })
            );
            consoleSpy.mockRestore();
        });

        it('should accept gift wrap with valid seal signature and matching pubkeys', async () => {
            mockVerifyEvent.mockReturnValue(true);

            const processRumorSpy = vi.spyOn(messagingService as any, 'processRumor').mockResolvedValue(undefined);

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(mockVerifyEvent).toHaveBeenCalled();
            expect(processRumorSpy).toHaveBeenCalled();
        });

        it('processGiftWrapToMessage should also reject invalid seal signatures', async () => {
            mockVerifyEvent.mockReturnValue(false);

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            const result = await (messagingService as any).processGiftWrapToMessage(giftWrapEvent);

            expect(result).toBeNull();
        });

        it('handleGiftWrap returns early when event.content is empty', async () => {
            const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: '',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(consoleSpy).toHaveBeenCalledWith(
                '[NIP-17] Gift wrap event has no content to decrypt, id:',
                expect.any(String)
            );
            expect(mockSigner.decrypt).not.toHaveBeenCalled();
            consoleSpy.mockRestore();
        });

        it('handleGiftWrap logs error when decrypted seal is not valid JSON', async () => {
            mockSigner.decrypt = vi.fn().mockResolvedValueOnce('not-valid-json');
            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(consoleSpy).toHaveBeenCalledWith(
                'Failed to unwrap/decrypt message:',
                expect.any(Error)
            );
            consoleSpy.mockRestore();
        });

        it('handleGiftWrap logs error when decrypted seal has wrong structure', async () => {
            mockSigner.decrypt = vi.fn().mockResolvedValueOnce(JSON.stringify({ foo: 'bar' }));
            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            await (messagingService as any).handleGiftWrap(giftWrapEvent);

            expect(consoleSpy).toHaveBeenCalledWith(
                'Failed to unwrap/decrypt message:',
                expect.objectContaining({ message: expect.stringContaining('not a valid Nostr event') })
            );
            consoleSpy.mockRestore();
        });

        it('processGiftWrapToMessage should reject mismatched seal/rumor pubkeys', async () => {
            const rumorWithDifferentPubkey = JSON.stringify({
                kind: 14,
                pubkey: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
                content: 'forged message',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
            });

            const sealWithSenderPubkey = JSON.stringify({
                kind: 13,
                pubkey: senderPubkey,
                content: 'A'.repeat(132), // Must be >= 132 chars to pass NIP-44 payload length validation
                created_at: 1600000000,
                tags: [],
                sig: 'valid-signature',
            });

            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(sealWithSenderPubkey)
                .mockResolvedValueOnce(rumorWithDifferentPubkey);

            mockVerifyEvent.mockReturnValue(true);

            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const giftWrapEvent = {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;

            const result = await (messagingService as any).processGiftWrapToMessage(giftWrapEvent);

            expect(result).toBeNull();
        });
    });

    describe('NIP-17 relay hints in p-tags', () => {
        it('sendEnvelope adds relay hints to p-tags from discovered relays', async () => {
            const recipientPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const recipientNpub = 'npub1recipient';
            const senderPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
            const discoveredRelay = 'wss://recipient-relay.example.com';

            const mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(senderPubkey),
                decrypt: vi.fn(),
                encrypt: vi.fn().mockResolvedValue('ciphertext'),
                signEvent: vi.fn().mockResolvedValue({}),
            };

            vi.mocked(get).mockReturnValue(mockSigner);

            // Mock nip19.decode to return correct pubkeys
            const { nip19 } = await import('nostr-tools');
            vi.mocked(nip19.decode).mockImplementation((input: string) => {
                if (input === recipientNpub) {
                    return { type: 'npub', data: recipientPubkey } as any;
                }
                return { type: 'npub', data: senderPubkey } as any;
            });

            // Mock profile repo to return messaging relays
            const { profileRepo } = await import('$lib/db/ProfileRepository');
            vi.mocked(profileRepo.getProfile).mockImplementation(async (npub: string) => {
                if (npub === recipientNpub) {
                    return { messagingRelays: [discoveredRelay] } as any;
                }
                return { messagingRelays: ['wss://sender-relay.example.com'] } as any;
            });

            const { publishWithDeadline } = await import('./connection/publishWithDeadline');
            vi.mocked(publishWithDeadline as any).mockResolvedValue({
                successfulRelays: [discoveredRelay],
                failedRelays: [],
                timedOutRelays: [],
            });

            const messaging = new MessagingService();

            // Capture the rumor passed to createGiftWrap
            let capturedRumor: any = null;
            vi.spyOn(messaging as any, 'createGiftWrap').mockImplementation(async (rumor: any) => {
                capturedRumor = rumor;
                return { id: 'gift-wrap-id', kind: 1059 } as any;
            });

            // Create a rumor with a p-tag without relay hint
            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: 'test message',
                tags: [['p', recipientPubkey]], // No relay hint initially
            };

            await (messaging as any).sendEnvelope({
                recipients: [recipientNpub],
                rumor,
                messageDbFields: { message: 'test' },
            });

            // Verify the rumor's p-tag was updated with relay hint
            expect(capturedRumor).not.toBeNull();
            const pTag = capturedRumor.tags.find((t: string[]) => t[0] === 'p');
            expect(pTag).toBeDefined();
            expect(pTag.length).toBe(3); // ['p', pubkey, relay_hint]
            expect(pTag[2]).toBe(discoveredRelay);
        });
    });

    describe('Group subject stamping (re-sync title persistence)', () => {
        const senderPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';

        function setupGroupSend() {
            const mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(senderPubkey),
                decrypt: vi.fn(),
                encrypt: vi.fn().mockResolvedValue('ciphertext'),
                signEvent: vi.fn().mockResolvedValue({}),
            };
            vi.mocked(get).mockReturnValue(mockSigner);

            return import('./connection/publishWithDeadline').then(({ publishWithDeadline }) => {
                vi.mocked(publishWithDeadline as any).mockResolvedValue({
                    successfulRelays: ['wss://relay.test'],
                    failedRelays: [],
                    timedOutRelays: [],
                });
            });
        }

        function captureRumor(messaging: MessagingService): { current: any } {
            const captured: { current: any } = { current: null };
            vi.spyOn(messaging as any, 'createGiftWrap').mockImplementation(async (rumor: any) => {
                if (!captured.current) captured.current = rumor;
                return { id: 'gift-wrap-id', kind: 1059 } as any;
            });
            return captured;
        }

        const groupConversation = {
            id: 'abcdef0123456789',
            isGroup: true,
            participants: ['npub1alice', 'npub1bob', 'npub1sender'],
            subject: 'Weekend Trip',
            lastActivityAt: 0,
            createdAt: 0,
        } as any;

        it('stamps the conversation subject onto a group kind-14 message that has no subject tag', async () => {
            await setupGroupSend();
            const messaging = new MessagingService();
            const captured = captureRumor(messaging);

            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: 'hello group',
                tags: [['p', 'alice-pubkey'], ['p', 'bob-pubkey']],
            };

            await (messaging as any).sendEnvelope({
                recipients: ['npub1alice', 'npub1bob'],
                rumor,
                conversationId: groupConversation.id,
                conversation: groupConversation,
                messageDbFields: { message: 'hello group' },
            });

            const subjectTag = captured.current.tags.find((t: string[]) => t[0] === 'subject');
            expect(subjectTag).toEqual(['subject', 'Weekend Trip']);
        });

        it('does not stamp a subject onto group reactions (kind 7)', async () => {
            await setupGroupSend();
            const messaging = new MessagingService();
            const captured = captureRumor(messaging);

            const rumor = {
                kind: 7,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: '+',
                tags: [['p', 'alice-pubkey'], ['p', 'bob-pubkey']],
            };

            await (messaging as any).sendEnvelope({
                recipients: ['npub1alice', 'npub1bob'],
                rumor,
                conversationId: groupConversation.id,
                conversation: groupConversation,
                skipDbSave: true,
            });

            const subjectTag = captured.current.tags.find((t: string[]) => t[0] === 'subject');
            expect(subjectTag).toBeUndefined();
        });

        it('does not duplicate an explicit subject tag already on the rumor', async () => {
            await setupGroupSend();
            const messaging = new MessagingService();
            const captured = captureRumor(messaging);

            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: 'renamed',
                tags: [['p', 'alice-pubkey'], ['p', 'bob-pubkey'], ['subject', 'New Name']],
            };

            await (messaging as any).sendEnvelope({
                recipients: ['npub1alice', 'npub1bob'],
                rumor,
                conversationId: groupConversation.id,
                conversation: groupConversation,
                messageDbFields: { message: 'renamed' },
            });

            const subjectTags = captured.current.tags.filter((t: string[]) => t[0] === 'subject');
            expect(subjectTags).toEqual([['subject', 'New Name']]);
        });

        it('does not stamp a subject onto 1-on-1 messages', async () => {
            await setupGroupSend();
            const messaging = new MessagingService();
            const captured = captureRumor(messaging);

            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: 'dm',
                tags: [['p', 'alice-pubkey']],
            };

            await (messaging as any).sendEnvelope({
                recipients: ['npub1alice'],
                rumor,
                messageDbFields: { message: 'dm' },
            });

            const subjectTag = captured.current.tags.find((t: string[]) => t[0] === 'subject');
            expect(subjectTag).toBeUndefined();
        });

        it('reconstructs a new group conversation with the subject carried on an inbound rumor', async () => {
            const { conversationRepo } = await import('$lib/db/ConversationRepository');
            (conversationRepo as any).getConversation = vi.fn().mockResolvedValue(undefined);
            const upsert = vi.fn().mockResolvedValue(undefined);
            (conversationRepo as any).upsertConversation = upsert;

            const messaging = new MessagingService();

            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1600000000,
                content: 'hello group',
                tags: [['p', 'alice-pubkey'], ['p', 'bob-pubkey'], ['subject', 'Weekend Trip']],
            } as any;

            await (messaging as any).ensureGroupConversation(
                'abcdef0123456789',
                ['npub1alice', 'npub1bob', 'npub1sender'],
                rumor
            );

            expect(upsert).toHaveBeenCalledTimes(1);
            expect(upsert.mock.calls[0][0]).toMatchObject({
                id: 'abcdef0123456789',
                isGroup: true,
                subject: 'Weekend Trip',
            });
        });
    });

    // NIP-40 voice-call signal expiration tests removed: NIP-AC no longer
    // uses NIP-40 expiration on signaling events. The ephemeral kind range
    // (21059 wrap, 25050-25054 inner) signals transience to relays, and
    // the receive path applies a 60-second created_at staleness check
    // instead. NIP-AC wrap shape is exhaustively tested in
    // src/lib/core/voiceCall/nipAcGiftWrap.test.ts.

    describe('createGiftWrap expiration propagation (NIP-17 SHOULD)', () => {
        let messaging: MessagingService;
        let mockSigner: any;
        let senderPubkey: string;
        let recipientPubkey: string;

        beforeEach(() => {
            vi.clearAllMocks();
            messaging = new MessagingService();

            const senderSk = generateSecretKey();
            senderPubkey = getPublicKey(senderSk);
            const recipientSk = generateSecretKey();
            recipientPubkey = getPublicKey(recipientSk);

            mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(senderPubkey),
                encrypt: vi.fn().mockResolvedValue('A'.repeat(200)),
                // Echo back the seal as the "signed seal" so we can inspect tags.
                signEvent: vi.fn().mockImplementation(async (e: any) => ({
                    ...e,
                    id: 'sealid',
                    sig: 'sealsig',
                })),
                decrypt: vi.fn(),
            };

            vi.mocked(get).mockReturnValue(mockSigner);

            // Stub the outer gift-wrap nip44 crypto and finalizeEvent. We're not
            // testing crypto here; we're testing tag propagation. jsdom's Uint8Array
            // realm mismatch with bundled @noble/hashes makes the real calls throw.
            // The stubbed finalizeEvent preserves the partial event's tags so the
            // outer-wrap tag assertion can inspect them on the returned object.
            vi.spyOn(nip44.v2.utils, 'getConversationKey').mockReturnValue(new Uint8Array(32));
            vi.spyOn(nip44.v2, 'encrypt').mockReturnValue('encrypted-seal-stub');
            vi.spyOn(nostrTools, 'finalizeEvent').mockImplementation((evt: any) => ({
                ...evt,
                id: 'wrapid',
                sig: 'wrapsig',
            }));
        });

        it('adds expiration tag to BOTH seal and gift wrap when expiresAt is provided', async () => {
            const expiresAt = 9999999999;
            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1700000000,
                content: 'x',
                tags: [['p', recipientPubkey]],
            };

            const wrap = await (messaging as any).createGiftWrap(rumor, recipientPubkey, mockSigner, expiresAt);

            // Outer wrap tag check
            const wrapExp = wrap.tags.find((t: string[]) => t[0] === 'expiration');
            expect(wrapExp).toBeDefined();
            expect(wrapExp[1]).toBe(String(expiresAt));

            // Seal tag check — the mocked signEvent received the seal partial.
            const sealCalls = mockSigner.signEvent.mock.calls;
            expect(sealCalls.length).toBe(1);
            const sealPartial = sealCalls[0][0];
            const sealExp = sealPartial.tags.find((t: string[]) => t[0] === 'expiration');
            expect(sealExp).toBeDefined();
            expect(sealExp[1]).toBe(String(expiresAt));
        });

        it('does NOT add expiration tag when expiresAt is undefined', async () => {
            const rumor = {
                kind: 14,
                pubkey: senderPubkey,
                created_at: 1700000000,
                content: 'x',
                tags: [['p', recipientPubkey]],
            };

            const wrap = await (messaging as any).createGiftWrap(rumor, recipientPubkey, mockSigner);

            expect(wrap.tags.find((t: string[]) => t[0] === 'expiration')).toBeUndefined();

            const sealPartial = mockSigner.signEvent.mock.calls[0][0];
            expect(sealPartial.tags.find((t: string[]) => t[0] === 'expiration')).toBeUndefined();
        });
    });

    describe('NIP-40 receive-side expiration drop', () => {
        let messaging: MessagingService;
        let mockSigner: any;
        const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
        const senderPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

        function makeRumorJson(opts: {
            kind: number;
            tags: string[][];
        }): string {
            return JSON.stringify({
                kind: opts.kind,
                pubkey: senderPubkey,
                content: 'x',
                created_at: 1600000000,
                tags: opts.tags,
            });
        }

        function makeSealJson(): string {
            return JSON.stringify({
                kind: 13,
                pubkey: senderPubkey,
                content: 'A'.repeat(132),
                created_at: 1600000000,
                tags: [],
                sig: 'valid-signature',
            });
        }

        function giftWrap() {
            return {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;
        }

        beforeEach(() => {
            vi.clearAllMocks();
            messaging = new MessagingService();
            mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
                decrypt: vi.fn(),
                encrypt: vi.fn(),
                signEvent: vi.fn(),
            };
            vi.mocked(get).mockReturnValue(mockSigner);
            mockVerifyEvent.mockReturnValue(true);
        });

        it('handleGiftWrap drops a rumor whose expiration is in the past', async () => {
            const pastExpiration = Math.floor(Date.now() / 1000) - 10;
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey], ['expiration', String(pastExpiration)]]
                }));

            const processRumorSpy = vi.spyOn(messaging as any, 'processRumor').mockResolvedValue(undefined);

            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processRumorSpy).not.toHaveBeenCalled();
        });

        it('handleGiftWrap dispatches a rumor whose expiration is in the future', async () => {
            const futureExpiration = Math.floor(Date.now() / 1000) + 60;
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey], ['expiration', String(futureExpiration)]]
                }));

            const processRumorSpy = vi.spyOn(messaging as any, 'processRumor').mockResolvedValue(undefined);

            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processRumorSpy).toHaveBeenCalledTimes(1);
        });

        it('handleGiftWrap dispatches a rumor with no expiration tag', async () => {
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey]]
                }));

            const processRumorSpy = vi.spyOn(messaging as any, 'processRumor').mockResolvedValue(undefined);

            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processRumorSpy).toHaveBeenCalledTimes(1);
        });

        it('handleGiftWrap dispatches a rumor with non-numeric expiration tag', async () => {
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey], ['expiration', 'not-a-number']]
                }));

            const processRumorSpy = vi.spyOn(messaging as any, 'processRumor').mockResolvedValue(undefined);

            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processRumorSpy).toHaveBeenCalledTimes(1);
        });

        it('processGiftWrapToMessage drops a rumor whose expiration is in the past', async () => {
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const pastExpiration = Math.floor(Date.now() / 1000) - 10;
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey], ['expiration', String(pastExpiration)]]
                }));

            const result = await (messaging as any).processGiftWrapToMessage(giftWrap());

            expect(result).toBeNull();
        });

        it('processGiftWrapToMessage processes a rumor whose expiration is in the future', async () => {
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const futureExpiration = Math.floor(Date.now() / 1000) + 60;
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 14,
                    tags: [['p', myPubkey], ['expiration', String(futureExpiration)]]
                }));

            const result = await (messaging as any).processGiftWrapToMessage(giftWrap());

            // Result should be a message-shaped object (not null) when not dropped.
            expect(result).not.toBeNull();
        });

        it('handleGiftWrap dispatches a Kind 7 read-receipt rumor with 7-day-future expiration', async () => {
            // Spec scenario: read receipts continue to function under generic expiration check.
            const sevenDaysFromNow = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson({
                    kind: 7,
                    tags: [['p', myPubkey], ['e', 'target-event-id'], ['expiration', String(sevenDaysFromNow)]]
                }));

            const processReactionRumorSpy = vi.spyOn(messaging as any, 'processReactionRumor')
                .mockResolvedValue(undefined);

            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processReactionRumorSpy).toHaveBeenCalledTimes(1);
        });

        it('processGiftWrapToMessage drops a voice-call signaling rumor (does not persist as chat)', async () => {
            // Spec: voice-call signaling rumors must never be persisted to the message DB.
            // Mirror the handleGiftWrap voice-call filter on the history-fetch path so old
            // voice signals from previous calls don't accumulate as garbage chat entries.
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });

            const futureExpiration = Math.floor(Date.now() / 1000) + 60;
            const signalContent = JSON.stringify({
                type: 'voice-call',
                action: 'ice-candidate',
                callId: 'abc123',
                candidate: { candidate: 'candidate:foo', sdpMid: '0', sdpMLineIndex: 0 }
            });
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(JSON.stringify({
                    kind: 14,
                    pubkey: senderPubkey,
                    content: signalContent,
                    created_at: 1600000000,
                    tags: [
                        ['p', myPubkey],
                        ['type', 'voice-call'],
                        ['expiration', String(futureExpiration)]
                    ]
                }));

            const result = await (messaging as any).processGiftWrapToMessage(giftWrap());

            // Voice-call rumor must NOT be returned as a message-shaped object.
            // Returning null means the history-fetch pipeline skips the save.
            expect(result).toBeNull();
        });
    });

    /**
     * Coverage for the call-history kind hard-switch from 16 (NIP-18 Generic
     * Repost — incorrect public semantics) to 1405 (unassigned regular-range
     * kind). See openspec/changes/move-call-history-to-kind-1405.
     *
     * The receive path MUST accept kind 1405 sealed rumors carrying
     * call-event tags AND MUST reject kind 16 rumors entirely (no message
     * row created from them).
     */
    describe('call-history kind switch (16 → 1405)', () => {
        let messaging: MessagingService;
        let mockSigner: any;
        const myPubkey = '79dff8f426826fdd7c32deb1d9e1f9c01234567890abcdef1234567890abcdef';
        const senderPubkey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

        function makeRumorJson(kind: number, extraTags: string[][] = []): string {
            return JSON.stringify({
                kind,
                pubkey: senderPubkey,
                content: '',
                created_at: 1600000000,
                tags: [
                    ['p', myPubkey],
                    ['type', 'call-event'],
                    ['call-event-type', 'ended'],
                    ['call-initiator', senderPubkey],
                    ['call-duration', '47'],
                    ['call-id', 'abc123'],
                    ...extraTags,
                ],
            });
        }

        function makeSealJson(): string {
            return JSON.stringify({
                kind: 13,
                pubkey: senderPubkey,
                content: 'A'.repeat(132),
                created_at: 1600000000,
                tags: [],
                sig: 'valid-signature',
            });
        }

        function giftWrap() {
            return {
                id: 'gift-wrap-id',
                kind: 1059,
                pubkey: 'ephemeral-pubkey',
                content: 'encrypted-seal',
                created_at: 1600000000,
                tags: [['p', myPubkey]],
                sig: 'gift-wrap-sig',
            } as any;
        }

        beforeEach(() => {
            vi.clearAllMocks();
            messaging = new MessagingService();
            mockSigner = {
                getPublicKey: vi.fn().mockResolvedValue(myPubkey),
                decrypt: vi.fn(),
                encrypt: vi.fn(),
                signEvent: vi.fn(),
            };
            vi.mocked(get).mockImplementation((store: any) => {
                if (store === signer) return mockSigner;
                if (store === (currentUser as any)) return { npub: 'npub1me' };
                return null;
            });
            mockVerifyEvent.mockReturnValue(true);
        });

        it('processGiftWrapToMessage accepts a Kind 1405 call-history rumor and produces a call-event message', async () => {
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson(1405));

            const result = await (messaging as any).processGiftWrapToMessage(giftWrap());

            expect(result).not.toBeNull();
            // Call-history rows carry rumorKind=1405, an empty message body,
            // and the parsed call metadata.
            expect(result.rumorKind).toBe(1405);
            expect(result.message).toBe('');
            expect(result.callEventType).toBe('ended');
            expect(result.callDuration).toBe(47);
            expect(result.callId).toBe('abc123');
        });

        it('processGiftWrapToMessage rejects a legacy Kind 16 rumor (hard switch)', async () => {
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson(16));

            // Kind 16 is no longer in the allow-list; the inner kind check
            // throws which is swallowed by the outer try/catch and surfaced
            // as a null return so the history-fetch pipeline drops the row.
            const result = await (messaging as any).processGiftWrapToMessage(giftWrap());
            expect(result).toBeNull();
        });

        it('handleGiftWrap rejects a legacy Kind 16 rumor without invoking processRumor', async () => {
            mockSigner.decrypt = vi.fn()
                .mockResolvedValueOnce(makeSealJson())
                .mockResolvedValueOnce(makeRumorJson(16));

            const processRumorSpy = vi.spyOn(messaging as any, 'processRumor').mockResolvedValue(undefined);

            // handleGiftWrap swallows decode errors internally; we only need
            // to assert that the kind-16 rumor never reaches processRumor.
            await (messaging as any).handleGiftWrap(giftWrap());

            expect(processRumorSpy).not.toHaveBeenCalled();
        });
    });
});
