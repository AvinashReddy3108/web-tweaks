// ==UserScript==
// @name        Custom Notification Sounds for Google Chat
// @namespace   Violentmonkey Scripts
// @version     1.1.3
//
// @match       https://chat.google.com/*
//
// @inject-into content
// @run-at      document-start
//
// @noframes
// @top-level-await
//
// @grant       GM_setValue
// @grant       GM_getValue
// @grant       unsafeWindow
//
// @author      Avinash Reddy (AvinashReddy3108)
// @license     MIT
// @description Play custom Notification Sounds, now with chat, member and volume controls!
//
// ==/UserScript==

(() => {
    'use strict';

    // Script runs in the content context but hooks page-context notification APIs.
    // Keep browser-boundary code isolated from config and sound-selection logic.
    const LOG_PREFIX = '[Chat custom sound]';
    const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
    const storedLogLevel = GM_getValue('chatSoundLogging');
    const DEFAULT_LOG_LEVEL = storedLogLevel || 'debug';
    if (!storedLogLevel) GM_setValue('chatSoundLogging', DEFAULT_LOG_LEVEL);
    const SENDER_LOOKUP_STATE_KEY = 'chatSenderLookupState';

    // True while current tab is temporarily displaying a message for DOM lookup.
    const isSenderLookupActive = () => Boolean(
        sessionStorage.getItem(SENDER_LOOKUP_STATE_KEY)
    );
    // Logging is configurable through GM storage. Metadata stays structured so
    // console output remains searchable without dumping notification payloads.
    const logger = {
        write(level, event, metadata = {}) {
            const threshold = LOG_LEVELS[metadata.logLevel || DEFAULT_LOG_LEVEL]
                || LOG_LEVELS[DEFAULT_LOG_LEVEL];
            if (LOG_LEVELS[level] < threshold) return;

            const { logLevel, accountId, ...details } = metadata;
            const context = accountId ? { accountId, ...details } : details;
            const message = `${LOG_PREFIX} ${event}`;
            const method = console[level] || console.log;
            method.call(console, message, context);
        },
        debug: (event, metadata) => logger.write('debug', event, metadata),
        info: (event, metadata) => logger.write('info', event, metadata),
        warn: (event, metadata) => logger.write('warn', event, metadata),
        error: (event, metadata) => logger.write('error', event, metadata),
    };

    // Account configuration is intentionally isolated. Never merge account data
    // with another account or silently fall back to a different account.
    function getConfig() {
        const defaultConfig = {
            accounts: {
                // Each account is fully isolated. No sound settings are shared
                // between accounts, and every account needs all three sections.
                //
                // '<GAIA ID>': {
                //     defaultSounds: {
                //         // Final fallback for this account.
                //         global: 'https://example.com/account-global.mp3',
                //
                //         // Used when no sender-specific DM sound matches.
                //         directMessage: {
                //             url: 'https://example.com/account-dm.mp3',
                //             volume: 0.8,
                //         },
                //
                //         // Used when no Space/member-specific sound matches.
                //         spaceMessage: 'https://example.com/account-space.mp3',
                //     },
                //
                //     directMessageSounds: {
                //         // Key: sender data-member-id / User ID.
                //         'user/human/103031397202113779454': {
                //             url: 'https://example.com/contact.mp3',
                //             volume: 1,
                //         },
                //     },
                //
                //     spaceMemberSounds: {
                //         // Key: Space ID.
                //         'AAA123456789': {
                //             // Space-wide fallback for this Space.
                //             default: 'https://example.com/project-space.mp3',
                //
                //             // Optional member-specific override.
                //             'user/human/103031397202113779454':
                //                 'https://example.com/project-member.mp3',
                //         },
                //
                //         // A Space may also use one sound for every member.
                //         'BBB987654321': {
                //             url: 'https://example.com/team-space.mp3',
                //             volume: 0.6,
                //         },
                //     },
                // },
                //
                // Example with two fully independent Google Chat accounts:
                // '107921614394275917090': {
                //     defaultSounds: {
                //         global: 'https://example.com/personal-global.mp3',
                //         directMessage: 'https://example.com/personal-dm.mp3',
                //         spaceMessage: 'https://example.com/personal-space.mp3',
                //     },
                //     directMessageSounds: {},
                //     spaceMemberSounds: {},
                // },
                // '200000000000000000001': {
                //     defaultSounds: {
                //         global: 'https://example.com/work-global.mp3',
                //         directMessage: 'https://example.com/work-dm.mp3',
                //         spaceMessage: 'https://example.com/work-space.mp3',
                //     },
                //     directMessageSounds: {},
                //     spaceMemberSounds: {},
                // },
            },
        };

        // GM storage persists the object between userscript reloads.
        let config = GM_getValue('chatSoundConfig');
        if (!config) {
            config = defaultConfig;
            GM_setValue('chatSoundConfig', config);
            logger.info('config.initialized');
        } else {
            logger.debug('config.loaded');
        }

        return config;
    }

    const config = getConfig();

    // Missing account config means no sound. This prevents cross-account leaks.
    function configForAccount(accountId) {
        const accountConfig = accountId && config.accounts?.[accountId];
        return accountConfig && typeof accountConfig === 'object'
            ? accountConfig
            : null;
    }

    // Create one short-lived Audio instance per notification. Event listeners
    // are removed on both success and failure to avoid retaining media objects.
    function playOnce(url, volume) {
        return new Promise((resolve, reject) => {
            const player = new Audio(url);
            let settled = false;

            const cleanup = () => {
                player.removeEventListener('ended', onEnded);
                player.removeEventListener('error', onError);
            };
            const finish = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve();
            };
            const onEnded = () => finish();
            const onError = () => finish(player.error || new Error('Unknown media error'));

            player.volume = Math.max(0, Math.min(1, volume));
            player.addEventListener('ended', onEnded);
            player.addEventListener('error', onError);

            try {
                player.play().catch((error) => finish(error));
            } catch (error) {
                finish(error);
            }
        });
    }

    // Accept compact URL strings or objects carrying URL plus volume.
    function normalizeSound(sound) {
        if (!sound) return null;
        if (typeof sound === 'string') return { url: sound, volume: 1 };
        if (typeof sound === 'object' && sound.url) {
            return {
                url: sound.url,
                volume: typeof sound.volume === 'number' ? sound.volume : 1,
            };
        }
        return null;
    }

    // Mapping keys must match Google Chat member IDs exactly.
    function soundForId(mapping, id) {
        if (!id || !mapping || typeof mapping !== 'object') return null;
        return normalizeSound(mapping[id]);
    }

    // Sender lookup runs only inside the page that owns the DOM. The parent
    // page must not read another window's document due to cross-origin rules.
    function senderFromDom(messageId, root = document) {
        if (!messageId || !root?.querySelector) return null;

        const escapedMessageId = typeof CSS !== 'undefined' && CSS.escape
            ? CSS.escape(messageId)
            : messageId.replace(/"/g, '\\"');
        const sender = root.querySelector(
            `[data-message-id="${escapedMessageId}"][data-member-id],`
            + ` [data-message-id="${escapedMessageId}"] [data-member-id]`
        );

        if (!sender) {
            logger.debug('sender_lookup.dom_missing', { messageId });
            return null;
        }

        const senderId = sender.getAttribute('data-member-id');
        logger.debug('sender_lookup.dom_found', { messageId, senderId });
        return {
            id: senderId,
            name: sender.dataset.name || null,
            email: sender.dataset.hovercardId || null,
        };
    }

    // Push the route through Chat's SPA router instead of reloading the page.
    // Lookup state survives route changes in sessionStorage, not in the URL.
    async function senderFromChatUrl(url, messageId) {
        if (!url || !messageId || typeof window === 'undefined') return null;

        const state = {
            messageId,
            lookupUrl: url,
            returnUrl: `${window.location.pathname}${window.location.search}${window.location.hash}`,
        };
        sessionStorage.setItem(SENDER_LOOKUP_STATE_KEY, JSON.stringify(state));

        logger.debug('sender_lookup.spa_navigate', { messageId, lookupUrl: url });
        window.history.pushState({ chatSenderLookup: messageId }, '', url);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        conductSenderLookupFromDom();
        return null;
    }

    // Chat renders message DOM asynchronously after SPA route changes.
    async function conductSenderLookupFromDom() {
        const rawState = sessionStorage.getItem(SENDER_LOOKUP_STATE_KEY);
        if (!rawState) return false;

        let state;
        try {
            state = JSON.parse(rawState);
        } catch (error) {
            sessionStorage.removeItem(SENDER_LOOKUP_STATE_KEY);
            logger.warn('sender_lookup.state_invalid', { error: String(error) });
            return false;
        }

        const { messageId, returnUrl } = state;
        if (!messageId || !returnUrl) return false;

        for (let attempt = 0; attempt < 40; attempt += 1) {
            const sender = senderFromDom(messageId);
            if (sender) {
                sessionStorage.removeItem(SENDER_LOOKUP_STATE_KEY);
                window.history.pushState({}, '', returnUrl);
                window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
                senderLookupResult = { messageId, sender };
                await replayPendingNotification();
                return true;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }

        sessionStorage.removeItem(SENDER_LOOKUP_STATE_KEY);
        window.history.pushState({}, '', returnUrl);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        logger.warn('sender_lookup.dom_timeout', { messageId });
        return true;
    }

    // Result is held only in memory and consumed by the matching notification.
    let senderLookupResult = null;
    conductSenderLookupFromDom();

    // Google Chat notification data is internal and positional. Keep all shape
    // assumptions here so payload changes have one maintenance point.
    function notificationContextFromData(data) {
        const route = data?.[1]?.[0]?.[3];
        const routeMetadata = route?.[2];
        const spaceId = routeMetadata?.[0]?.[0];
        const privateChatId = routeMetadata?.[2]?.[0];
        const isPrivateMessage = Array.isArray(routeMetadata)
            && routeMetadata[0] === null
            && routeMetadata[1] === null
            && Array.isArray(routeMetadata[2]);

        let conversationType;
        if (typeof spaceId === 'string') {
            conversationType = 'space';
        } else if (isPrivateMessage) {
            conversationType = 'private';
        } else {
            return null;
        }

        const messageId = data?.[1]?.[1];
        const routeThreadId = route?.[1];
        const chatId = conversationType === 'space' ? spaceId : privateChatId;
        if (
            typeof chatId !== 'string'
            || typeof messageId !== 'string'
            || typeof routeThreadId !== 'string'
        ) {
            return null;
        }

        const notificationTag = data?.[0];
        const isThread = routeThreadId !== messageId;
        return {
            type: isThread ? 'thread' : conversationType,
            conversationType,
            isThread,
            accountId: typeof notificationTag === 'string'
                && notificationTag.includes('/')
                ? notificationTag.slice(notificationTag.lastIndexOf('/') + 1)
                : null,
            chatId,
            messageId,
            threadId: isThread ? routeThreadId : null,
            spaceId: conversationType === 'space' ? spaceId : null,
        };
    }

    // Resolution order: member override, Space override, conversation default,
    // then account global fallback. No root-level or cross-account fallback.
    function soundForNotification(notificationContext) {
        if (!notificationContext) {
            logger.warn('notification.context_missing');
            return null;
        }

        const accountConfig = configForAccount(notificationContext.accountId);
        if (!accountConfig) {
            logger.warn('config.account_missing', {
                accountId: notificationContext.accountId,
            });
            return null;
        }

        const defaultSounds = accountConfig.defaultSounds || {};
        const defaultSound = defaultSounds.global;
        const directMessageSound = defaultSounds.directMessage;
        const spaceMessageSound = defaultSounds.spaceMessage;
        const directMessageSounds = accountConfig.directMessageSounds || {};
        const spaceMemberSounds = accountConfig.spaceMemberSounds || {};
        const senderId = notificationContext.sender?.id;
        let senderSound = null;
        let chatSound = null;

        if (notificationContext.conversationType === 'private') {
            senderSound = soundForId(directMessageSounds, senderId);
        } else {
            const spaceConfig = spaceMemberSounds[notificationContext.spaceId];
            if (spaceConfig && typeof spaceConfig === 'object' && !spaceConfig.url) {
                senderSound = soundForId(spaceConfig, senderId);
                chatSound = normalizeSound(spaceConfig.default);
            } else {
                chatSound = normalizeSound(spaceConfig);
            }
        }

        const typeDefault = notificationContext.conversationType === 'space'
            ? spaceMessageSound
            : directMessageSound;
        const resolved = senderSound
            || chatSound
            || normalizeSound(typeDefault)
            || normalizeSound(defaultSound);
        logger.debug('notification.sound_resolved', {
            accountId: notificationContext.accountId,
            type: notificationContext.type,
            conversationType: notificationContext.conversationType,
            chatId: notificationContext.chatId,
            spaceId: notificationContext.spaceId,
            threadId: notificationContext.threadId,
            messageId: notificationContext.messageId,
            senderId,
            hasSound: Boolean(resolved),
        });
        return resolved;
    }

    function playSound({ url, volume = 1 }) {
        logger.debug('sound.play_started', { volume });
        playOnce(url, volume).catch((error) => {
            logger.error('sound.play_failed', { error: String(error) });
        });
    }

    // Notification.data may already be an object or may be JSON text.
    function parseNotificationData(data) {
        if (typeof data !== 'string') return data;
        try {
            return JSON.parse(data);
        } catch (error) {
            return {
                parseError: error.message,
                raw: data,
            };
        }
    }

    // Build the canonical Chat message URL used by the same-tab DOM lookup.
    function chatMessageUrlFromData(data) {
        const route = data?.[1]?.[0]?.[3];
        const routeMetadata = route?.[2];
        const spaceId = routeMetadata?.[0]?.[0];
        const privateChatId = routeMetadata?.[2]?.[0];
        const chatId = typeof spaceId === 'string' ? spaceId : privateChatId;
        const threadId = route?.[1];
        const messageId = data?.[1]?.[1];
        if (
            typeof chatId !== 'string'
            || typeof threadId !== 'string'
            || typeof messageId !== 'string'
        ) {
            return null;
        }
        return `https://chat.google.com/app/chat/${encodeURIComponent(chatId)}`
            + `/topic/${encodeURIComponent(threadId)}/message/${encodeURIComponent(messageId)}`;
    }

    // Resolve and play sound in the same notification callback. Do not navigate
    // to the message first: route changes delay playback and desynchronize sound
    // from native notification creation.
    function handleNotification(api, title, options) {
        const dataParsed = parseNotificationData(options?.data);
        const notificationContext = notificationContextFromData(dataParsed);
        if (!notificationContext?.accountId
            || !configForAccount(notificationContext.accountId)) {
            logger.debug('notification.account_not_configured', {
                accountId: notificationContext?.accountId,
            });
            return;
        }

        const sender = senderFromDom(notificationContext.messageId);
        const hasMatchingSenderResult = senderLookupResult?.messageId
            === notificationContext.messageId;
        if (!sender && !hasMatchingSenderResult) {
            const chatMessageUrl = chatMessageUrlFromData(dataParsed);
            if (chatMessageUrl) {
                sessionStorage.setItem('chatPendingNotification', JSON.stringify({
                    api,
                    title,
                    options,
                }));
                senderFromChatUrl(chatMessageUrl, notificationContext.messageId);
                return;
            }
        }

        notificationContext.sender = sender
            || (hasMatchingSenderResult ? senderLookupResult.sender : null);
        if (hasMatchingSenderResult) senderLookupResult = null;

        logger.debug('notification.received', {
            accountId: notificationContext.accountId,
            api,
            title,
            conversationType: notificationContext.conversationType,
            chatId: notificationContext.chatId,
            messageId: notificationContext.messageId,
            senderId: notificationContext.sender?.id,
        });
        const sound = soundForNotification(notificationContext);
        if (sound) playSound(sound);
    }

    // After returning from same-tab lookup, replay the notification saved before
    // navigation and clear it so a refresh cannot replay it twice.
    async function replayPendingNotification() {
        if (!senderLookupResult) return;

        const pending = sessionStorage.getItem('chatPendingNotification');
        if (!pending) return;
        sessionStorage.removeItem('chatPendingNotification');

        try {
            const { api, title, options } = JSON.parse(pending);
            await handleNotification(api, title, options);
            senderLookupResult = null;
        } catch (error) {
            logger.error('notification.replay_failed', { error: String(error) });
        }
    }

    // Firefox exposes page objects through wrappedJSObject. Bail out cleanly
    // when the userscript bridge is unavailable instead of patching content APIs.
    const pageWindow = unsafeWindow?.wrappedJSObject;
    if (!pageWindow || typeof exportFunction !== 'function') {
        logger.error('bridge.unavailable');
        return;
    }

    const wrappedNotificationConstructors = new WeakSet();
    const wrappedShowNotificationMethods = new WeakSet();

    // Chat may recreate Notification or ServiceWorkerRegistration prototypes
    // during navigation. Recheck periodically, guarded by WeakSets.
    function installNotificationHooks() {
        if (isSenderLookupActive()) return;

        const NativeNotification = pageWindow.Notification;
        if (NativeNotification && !wrappedNotificationConstructors.has(NativeNotification)) {
            const WrappedNotification = exportFunction(function (title, options = {}) {
                const notification = new NativeNotification(title, options);
                handleNotification('Notification', title, options);
                return notification;
            }, pageWindow, { allowCrossOriginArguments: true });
            WrappedNotification.prototype = NativeNotification.prototype;
            pageWindow.Object.setPrototypeOf(WrappedNotification, NativeNotification);
            pageWindow.Notification = WrappedNotification;
            wrappedNotificationConstructors.add(pageWindow.Notification);
            logger.info('hook.notification_installed');
        }

        const registrationPrototype = pageWindow.ServiceWorkerRegistration?.prototype;
        const nativeShowNotification = registrationPrototype?.showNotification;
        if (nativeShowNotification && !wrappedShowNotificationMethods.has(nativeShowNotification)) {
            const wrappedShowNotification = exportFunction(function (title, options = {}) {
                const notification = nativeShowNotification.call(this, title, options);
                handleNotification('ServiceWorkerRegistration.showNotification', title, options);
                return notification;
            }, pageWindow, { allowCrossOriginArguments: true });
            registrationPrototype.showNotification = wrappedShowNotification;
            wrappedShowNotificationMethods.add(registrationPrototype.showNotification);
            logger.info('hook.service_worker_installed');
        }
    }

    // Install immediately, then cover delayed Chat initialization and restore
    // hooks after visibility/navigation-related lifecycle events.
    installNotificationHooks();
    replayPendingNotification();
    window.setInterval(installNotificationHooks, 1000);
    window.addEventListener('pageshow', installNotificationHooks);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) installNotificationHooks();
    });
})();
