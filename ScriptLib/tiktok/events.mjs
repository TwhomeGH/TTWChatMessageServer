import { WebcastEvent, ControlEvent, ControlAction } from 'tiktok-live-connector';

/**
 * 取得 TikTok v3 使用者頭像（avatarLarge → avatarMedium → avatarThumb）。
 * @param {object} user 事件的 user 物件。
 * @returns {string} 優先序最高的頭像 URL，取不到時回空字串。
 */
export function getTikTokProfilePic(user) {
    if (!user) return "";
    const urls = user.avatarLarge?.urlList || user.avatarMedium?.urlList || user.avatarThumb?.urlList;
    if (urls && urls.length > 0) {
        return urls.find(u => u.includes("100x100") && u.includes(".webp"))
            || urls.find(u => u.includes("100x100") && u.includes(".jpeg"))
            || urls.find(u => !u.includes("shrink"))
            || urls[0]
            || "";
    }
    return "";
}

/**
 * 註冊所有 TikTok WebcastEvent／ControlEvent 處理器。
 * 所有副作用與跨平台狀態皆由 deps 注入，模組本身不依賴 TikTok.js 全域。
 * @param {object} connection TikTokLiveConnection 實例。
 * @param {object} deps 依賴（見 Docs/MODULES.md「平台事件模組」）。
 */
export function registerTikTokEvents(connection, deps) {
    const {
        tiktokName, isTK,
        notify, sendSocketMessage,
        logRawEvent, writeLog, writeFileSync,
        dedup, sentCache, processFilter, reportFiltered, reportTraffic,
        replaceEmojis, recordChatHeat, chatMetadata, translate, chatStats,
        tikTokChatGuard,
        giftNames, getGiftMapReady,
        getCacheUserNum, setCacheUserList,
        setTikTokViewerCount, updateCombinedViewerCount,
        getAutoClip,
        isEnd, setStreamEnded, cancelReconnect, onStreamEnd,
        logger = console,
    } = deps;

    // 本場累計；隨每則 socket payload 帶給 monitor。
    const sessionStats = deps.sessionStats || {
        joins: 0, likes: 0, chats: 0, follows: 0, subscriptions: 0, gifts: 0, peakViewers: 0
    };
    const sessionSnapshot = () => ({ ...sessionStats });
    const tiktokEnabled = () => (typeof isTK === 'function' ? isTK() : isTK === true);

    const handlerErrorLog = new Map();
    function describeException(value) {
        if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
        if (value && typeof value === 'object') {
            try { return JSON.stringify(value); } catch { return String(value); }
        }
        return String(value);
    }

    /** 單一事件處理失敗只記錄，不讓 connector 把它當成連線錯誤。 */
    function logHandlerError(event, data, error) {
        const detail = describeException(error);
        const type = data?.common?.method || data?.method || data?.type || '';
        const key = `${event}|${type}|${detail.split('\n')[0]}`;
        const now = Date.now();
        if (now - (handlerErrorLog.get(key) || 0) < 10000) return;
        handlerErrorLog.set(key, now);
        if (handlerErrorLog.size > 100) handlerErrorLog.clear();
        logger.error(`[TikTok] ${event}${type ? ` (${type})` : ''} 處理失敗: ${detail}`);
        try { writeLog("Default", `${event}${type ? ` (${type})` : ''} 處理失敗\n${detail}`, "HandlerError"); } catch { /* ignore */ }
    }

    /** 包住 WebcastEvent handler；同步錯誤與 async rejection 都不會傳回 connector。 */
    const safeEvent = (event, handler) => {
        connection.on(event, (...args) => {
            try {
                const result = handler(...args);
                if (result && typeof result.catch === 'function') {
                    result.catch(error => logHandlerError(event, args[0], error));
                }
                return result;
            } catch (error) {
                logHandlerError(event, args[0], error);
                return undefined;
            }
        });
    };

    // 以固定 category／platform 送 socket 訊息的便利包裝。
    const sendCat = (category, user, message, img, giftImg, isMain = true, dedupUser, dedupMessage, useTTS = isMain, entrySource = '') =>
        sendSocketMessage(user, message, { img, giftImg, isMain, useTTS, entrySource, dedupUser, dedupMessage, category, platform: 'tiktok', session: sessionSnapshot() });

    // 重播聊天過濾統計（僅本模組使用）。
    let lastTikTokReplayLog = 0;
    let tikTokReplayDropped = 0;

    // 加入事件：socket 逐筆送、bark/ntfy 累計 3 秒後合併。
    let memberBarkAccum = [];
    let memberBarkTimer = null;

    // 點讚合併：同一位使用者在一個視窗內只送一則累計 like。
    // 逐筆送會在熱門直播變成 socket／monitor／SQLite 的灌水來源。
    const configuredLikeFlushMs = Number(deps.likeFlushMs ?? process.env.TIKTOK_LIKE_FLUSH_MS);
    const likeFlushMs = Number.isFinite(configuredLikeFlushMs) ? Math.max(0, configuredLikeFlushMs) : 3000;
    let likeUsers = new Map();
    let likeFlushTimer = null;

    function scheduleLikeFlush() {
        if (likeFlushTimer) return;
        likeFlushTimer = setTimeout(flushLikes, likeFlushMs);
    }

    /** 把視窗內每個使用者的點讚合併成 socket 列與一則通知。 */
    function flushLikes() {
        likeFlushTimer = null;
        if (likeUsers.size === 0) return;
        const entries = [...likeUsers.values()];
        likeUsers = new Map();
        for (const item of entries) {
            const mess = `喜歡你 ${item.cumulative} 次`;
            sendCat('like', item.nickname, mess, item.avatar, "", false);
            dedup.add(item.nickname.trim(), mess);
        }
        const total = entries.reduce((sum, item) => sum + item.delta, 0);
        const body = entries.length > 5
            ? `${entries.slice(0, 5).map(item => `${item.nickname} ${item.delta} 次`).join('、')}⋯等 ${total} 次`
            : `${entries.map(item => `${item.nickname} ${item.delta} 次`).join('、')}（合計 ${total} 次）`;
        notify('❤️ 點讚', body, entries[0].avatar);
        logger.log(`[Like] ${entries.length} 位使用者，合計 ${total} 次`);
    }

    /**
     * 將累計的加入事件合併成一則推播（超過 5 人以「⋯等 N 人」摘要）。
     * @returns {void}
     */
    function flushMemberBark() {
        if (memberBarkAccum.length === 0) return;
        const count = memberBarkAccum.length;
        const names = memberBarkAccum.map(e => e.nickname);
        const randomAvatar = memberBarkAccum[Math.floor(Math.random() * count)].avatar;
        const body = count > 5
            ? `${names.slice(0, 5).join('、')}⋯等${count}人`
            : names.join('、');
        notify('👋 加入', body, randomAvatar);
        memberBarkAccum = [];
        memberBarkTimer = null;
    }

    // 點讚累加狀態（依使用者，逾時清空）。
    const userLikeClearTimer = process.env.USER_LIKE_CLEAR_TIMER ? Number(process.env.USER_LIKE_CLEAR_TIMER) : 60 * 1000;
    let UserLikeCount = new Map();

    /**
     * 累加點讚數，並在超過指定秒數未更新時自動清空。
     * @param {string} user 使用者 ID。
     * @param {number} likeCount 本次點讚數。
     * @returns {number} 該使用者最新的累計點讚數。
     */
    function likeUserCount(user, likeCount) {
        const now = Date.now();
        let userData = UserLikeCount.get(user);

        if (!userData) {
            userData = { count: 0, lastLikeTimestamp: now };
        } else if (now - userData.lastLikeTimestamp > userLikeClearTimer) {
            userData.count = 0;
        }

        userData.count += likeCount;
        userData.lastLikeTimestamp = now;
        UserLikeCount.set(user, userData);

        return userData.count;
    }

    // 連擊進度先延後送出；若期間收到 repeatEnd，只保留最終結果。
    // 這樣短連擊不會同時留下「連擊了」與「送出了」兩列。
    const configuredGiftDelay = Number(deps.giftProgressDelayMs ?? process.env.TIKTOK_GIFT_PROGRESS_DELAY_MS);
    const giftProgressDelayMs = Number.isFinite(configuredGiftDelay) ? Math.max(0, configuredGiftDelay) : 1200;
    const giftProgressPending = new Map();
    // 避免 progress 的非同步處理在 final 之後才完成，又補送一則過期進度。
    const giftFinalizedAt = new Map();
    const GIFT_FINALIZED_GUARD_MS = 3000;

    function clearGiftProgressTimers() {
        for (const pending of giftProgressPending.values()) clearTimeout(pending.timer);
        giftProgressPending.clear();
    }

    connection.on(ControlEvent.DISCONNECTED, (e) => {
        logger.log('Disconnected :( (error code: ' + e.errorCode + ', reason: ' + e.reason + ')');

        notify("TikTok 直播間已斷線", `已從 ${tiktokName} 的直播間斷線`, "");
        sendCat('system', "系統", `TikTok 直播間已斷線，已從 ${tiktokName} 的直播間斷線`, "", "", false);

        deps.stopViewCache?.();

        if (isEnd()) return;

        // 直播真正結束（使用者結束 / 平台封鎖）→ 不重連；否則有限次數自動重連
        if (deps.getStreamEnded?.()) {
            logger.log('⏹️ 直播已結束，不進行重連');
            return;
        }
        deps.scheduleReconnect?.();
    });

    connection.on(ControlEvent.ERROR, (err) => {
        const info = err?.info || '';
        const exception = err?.exception || err;
        const detail = describeException(exception);
        if (info === 'Failed to process decoded data') {
            const key = 'decoded|' + detail.split('\n')[0];
            const now = Date.now();
            if (now - (handlerErrorLog.get(key) || 0) >= 10000) {
                handlerErrorLog.set(key, now);
                logger.error(`[TikTok] 訊息處理錯誤: ${detail}`);
                try { writeLog("Default", `訊息處理錯誤\n${detail}`, "DecodedDataError"); } catch { /* ignore */ }
            }
            return;
        }
        const msg = exception?.message || detail || String(info);
        logger.error('TikTok 連線錯誤:', info, msg);
        if (exception?.message === 'Unexpected server response: 200') {
            logger.error('[TikTok] WebSocket 200 錯誤 — 簽名可能無效或連線協定不符');
        }
        sendCat('system', "系統", `TikTok 連線錯誤: ${String(msg).substring(0, 100)}`, "", "", false);
    });

    safeEvent(WebcastEvent.CAPTION_MESSAGE, (data) => {
        logRawEvent('CAPTION_MESSAGE', data);
        const content = Array.isArray(data?.content) ? data.content : [];
        if (content.length) {
            const lines = content.map(c => `[${c?.lang || ''}] ${c?.content || ''}`).join(' ');
            writeLog("Default", `Caption (${data?.timestampMs || ''}): ${lines}`, "Caption");
        }
    });

    safeEvent(WebcastEvent.ROOM_USER, data => {
        logRawEvent('ROOM_USER', data);
        const viewerCount = data.total ?? data.totalUser ?? connection.state?.roomInfo?.data?.user_count;
        const viewerNum = Number(viewerCount);
        logger.log(`Viewer Count: ${Number.isFinite(viewerNum) ? viewerNum : '未知'}`);
        const ranksList = Array.isArray(data?.ranks) ? data.ranks : [];
        const topGifter = ranksList[0];
        if (topGifter?.user) {
            const uniqueId = topGifter.user.displayId;
            const nickname = topGifter.user.nickname;
            if (uniqueId) logger.log(`Top gifter uniqueId: ${uniqueId} (${topGifter.score})`);
            if (nickname) logger.log(`Top gifter nickname: ${nickname} (${topGifter.score})`);
        }

        setCacheUserList(ranksList.map(item => item?.user?.nickname).filter(Boolean));
        if (Number.isFinite(viewerNum) && viewerNum >= 0) {
            const effective = setTikTokViewerCount(viewerNum);
            getAutoClip()?.updatePlatformViewers('TikTok', effective);
        }
        // userList 可能改變，即使人數沒變也要送一次。
        updateCombinedViewerCount(true);
    });

    safeEvent(WebcastEvent.MEMBER, data => {
        reportTraffic({ platform: 'TikTok', eventType: 'join', id: data.msgId || data.common?.msgId, sentAt: data.createTime || data.common?.createTime, userId: data.user?.userId || data.user?.id, user: data.user?.nickname });
        logRawEvent('MEMBER', data);
        if (!data?.user?.nickname) return;

        let iconn = getTikTokProfilePic(data.user);

        logger.log(data.user.nickname, "加入了");
        logger.log("STATE View", connection.state?.roomInfo?.data?.user_count, getCacheUserNum());

        // 跨路徑去重：檢查是否已被 userscript 路徑送出（檢查 syncBuffer）
        const isCrossPathDuplicate = dedup.isDuplicate(data.user.nickname.trim(), "加入了");

        if (isCrossPathDuplicate) {
            logger.log('🚫 跨路徑重複(來自userscript):', data.user.nickname, "加入了");
            writeLog("Default", `跨路徑重複訊息被過濾(來自userscript): ${data.user.nickname} : 加入了`, "CrossPathDuplicate");
            return;
        }

        const fr = processFilter({ user: data.user.nickname, message: "加入了" });
        if (fr.blocked) {
            const filterLabel = fr.field === 'throttle' ? '頻率規則阻擋' : '過濾器阻擋';
            logger.log(`🚫 ${filterLabel}:`, data.user.nickname, "加入了", `(規則: ${fr.reason}, 欄位: ${fr.field || '—'})`);
            writeLog("Default", `${filterLabel}訊息: ${data.user.nickname} : 加入了 (規則: ${fr.reason})`, "FilterBlocked");
            dedup.add(data.user.nickname.trim(), "加入了");
            return;
        }

        let nickname = fr.modified && fr.user ? fr.user : data.user.nickname;
        let message = fr.modified && fr.message ? fr.message : "加入了";

        if (!nickname || !message) {
            logger.log('⚠️ 過濾後 nick/message 為空，跳過:', data.user.nickname, "加入了");
            writeLog("Default", `過濾後 nick/message 為空，跳過: ${data.user.nickname} : 加入了`, "FilterEmpty");
            dedup.add(data.user.nickname.trim(), "加入了");
            return;
        }

        // socket：維持逐筆發送；本場加入數同步給 monitor。
        sessionStats.joins += 1;
        sendCat('member', nickname, "來了", iconn, "", false, data.user.nickname, "加入了", false, data.clientEnterSource);

        // bark：累計後合併發送
        memberBarkAccum.push({ nickname, avatar: iconn });
        if (memberBarkTimer) clearTimeout(memberBarkTimer);
        memberBarkTimer = setTimeout(flushMemberBark, 3000);

        dedup.add(data.user.nickname.trim(), "加入了");
    });

    safeEvent(WebcastEvent.FOLLOW, data => {
        logRawEvent('FOLLOW', data);
        if (!data?.user?.nickname) return;
        let iconn = getTikTokProfilePic(data.user);
        logger.log(data.user.nickname, "關注了主播");

        sessionStats.follows += 1;
        notify(data.user.nickname, "關注了主播", iconn);
        sendCat('follow', data.user.nickname, "關注了主播", iconn, "", false);
        dedup.add(data.user.nickname.trim(), "關注了主播");
    });

    safeEvent(WebcastEvent.CHAT, data => {
        const chatInfo = {
            id: data?.msgId || data?.common?.msgId,
            user: data?.user?.nickname,
            at: Date.now()
        };
        chatStats?.received('tiktok', chatInfo);
        if (!data?.user?.nickname) {
            chatStats?.dropped('tiktok', 'invalid', chatInfo);
            return;
        }
        reportTraffic({ platform: 'TikTok', eventType: 'chat', id: data.msgId || data.common?.msgId, sentAt: data.createTime || data.common?.createTime, userId: data.user?.userId || data.user?.id, user: data.user?.nickname, message: data.comment });
        if (tiktokEnabled()) {
            const result = tikTokChatGuard.check(data);
            if (!result.accepted) {
                tikTokReplayDropped++;
                chatStats?.dropped('tiktok', 'replay', chatInfo);
                if (Date.now() - lastTikTokReplayLog >= 10000) {
                    lastTikTokReplayLog = Date.now();
                    logger.log(`[TikTok] 忽略重播聊天: ${result.reason}，累計 ${tikTokReplayDropped} 筆`);
                }
                return;
            }
        }
        logRawEvent('CHAT', data);

        if (!data.content) {
            writeFileSync(`./logs/TikTok/CHAT_NO_CONTENT_${Date.now()}.json`, JSON.stringify(data, null, 2), 'utf-8');
            logger.log('⚠️ CHAT 事件缺少 content，已寫入 logs/TikTok/CHAT_NO_CONTENT_*.json');

            if (data.emotes && data.emotes.length > 0) {
                data.content = `[表情] ${data.emotes[0]?.emote || ''}`;
            } else {
                chatStats?.dropped('tiktok', 'invalid', chatInfo);
                return;
            }
        }

        const uniqueKey = `chat_${data.user.nickname}_${data.content}`;
        if (sentCache.alreadySent(uniqueKey)) {
            chatStats?.dropped('tiktok', 'duplicate', chatInfo);
            return;
        }

        const fr = processFilter({ user: data.user.nickname, message: data.content });
        if (fr.blocked) {
            reportFiltered(fr, { platform: 'TikTok', id: data.msgId || data.common?.msgId, sentAt: data.createTime || data.common?.createTime, userId: data.user?.userId || data.user?.id, user: data.user.nickname, message: data.content });
            const filterLabel = fr.field === 'throttle' ? '頻率規則阻擋' : '過濾器阻擋';
            logger.log(`🚫 ${filterLabel}:`, data.user.nickname, data.content, `(規則: ${fr.reason}, 欄位: ${fr.field || '—'})`);
            writeLog("Default", `${filterLabel}訊息: ${data.user.nickname} : ${data.content} (規則: ${fr.reason})`, "FilterBlocked");
            dedup.add(data.user.nickname.trim(), data.content.trim());
            chatStats?.dropped('tiktok', 'filtered', chatInfo);
            return;
        }

        let nickname = fr.modified && fr.user ? fr.user : data.user.nickname;
        let comment = fr.modified && fr.message ? fr.message : data.content;
        let iconn = getTikTokProfilePic(data.user);

        logger.log(`Chat:${nickname} : ${comment}`);

        writeLog("Default", `原始訊息: ${data.user.nickname} : ${data.content}\n過濾後訊息: ${nickname} : ${comment}`, "Chat原過濾對比");

        if (!nickname || !comment) {
            logger.log('⚠️ 過濾後 nick/comment 為空，跳過:', data.user.nickname, data.content);
            writeLog("Default", `過濾後 nick/comment 為空，跳過: ${data.user.nickname} : ${data.content}`, "FilterEmpty");
            dedup.add(data.user.nickname.trim(), data.content.trim());
            chatStats?.dropped('tiktok', 'invalid', chatInfo);
            return;
        }

        // 表情取代必須在翻譯之前，避免 shortcode 被當成外文翻譯
        comment = replaceEmojis(comment);

        if (!recordChatHeat(comment, { platform: 'TikTok', ...{ id: chatMetadata(data).id, sentAt: chatMetadata(data).time }, userId: data.user?.id, user: data.user?.nickname })) {
            chatStats?.dropped('tiktok', 'duplicate', chatInfo);
            return;
        }

        notify(nickname, comment, iconn);

        translate(comment).then(RES => {
            var RESCHAT = `${comment}`;
            if (comment != RES) {
                RESCHAT += `\n${RES}`;
            }

            writeLog("Default", `${nickname} : ${RESCHAT}`, "Chat");

            if (RES.toLowerCase() != comment.toLowerCase()) {
                notify(nickname + "[翻譯]", RES, iconn);
            }

            sessionStats.chats += 1;
            if (sendCat('chat', nickname, RESCHAT, iconn, "", true, data.user.nickname, data.content) !== false) {
                chatStats?.sent('tiktok', chatInfo);
            } else {
                chatStats?.dropped('tiktok', 'socket-duplicate', chatInfo);
            }

            // 翻譯屬於同一則留言，不重複統計。

            dedup.add(data.user.nickname.trim(), data.content.trim());
        });
    });

    safeEvent(WebcastEvent.SOCIAL, data => {
        logRawEvent('SOCIAL', data);

        var LOG_SOCIAL = [];

        if (data.action) LOG_SOCIAL.push(`Social action: ${data.action}`);
        const uniqueId = data.user?.displayId;
        const nickname = data.user?.nickname;
        if (uniqueId) LOG_SOCIAL.push(`User uniqueId: ${uniqueId}`);
        if (nickname) LOG_SOCIAL.push(`User nickname: ${nickname}`);
        if (data.shareType || data.shareTarget) LOG_SOCIAL.push(`Share type: ${data.shareType}, share target: ${data.shareTarget}`);

        writeLog("Default", LOG_SOCIAL.join("\n"), "Social分享");
    });

    safeEvent(WebcastEvent.EMOTE, (data) => {
        logRawEvent('EMOTE', data);
        const uniqueId = data.user?.displayId;
        const nickname = data.user?.nickname;
        const profilePic = getTikTokProfilePic(data.user);

        var LOG_R = [];

        if (uniqueId) LOG_R.push(`User uniqueId: ${uniqueId}`);
        if (nickname) LOG_R.push(`User nickname: ${nickname}`);

        const emoteId = data.emoteList?.[0]?.emoteId;

        if (emoteId) {
            LOG_R.push(`Emote id: ${emoteId}`);
            const mess = `發送了表情 ${emoteId}`;
            sendCat('emote', nickname, mess, profilePic, "", true);
            notify(nickname, mess, profilePic);
            writeLog("Default", LOG_R.join("\n"), "Emote表情");
        }
    });

    safeEvent(WebcastEvent.ROOM_MESSAGE, data => {
        logRawEvent('ROOM_MESSAGE', data);

        var LOG_ROOM = [];

        if (data.content) LOG_ROOM.push(`Room message: ${data.content}`);
        if (data.source) LOG_ROOM.push(`Source: ${data.source}`);

        LOG_ROOM.push(`Scene: ${data.scene}`);

        writeLog("Default", LOG_ROOM.join('\n'), "Room message");
    });

    safeEvent(WebcastEvent.LIKE, data => {
        logRawEvent('LIKE', data);
        if (!data?.user?.nickname) return;

        const delta = Math.max(0, Number(data.count) || 0);
        if (delta <= 0) return;
        sessionStats.likes += delta;
        const iconn = getTikTokProfilePic(data.user);
        const cumulative = likeUserCount(data.user.nickname, delta);
        const key = data.user.id || data.user.displayId || data.user.nickname;
        const existing = likeUsers.get(key);

        if (existing) {
            existing.delta += delta;
            existing.cumulative = cumulative;
            if (!existing.avatar) existing.avatar = iconn;
        } else {
            likeUsers.set(key, {
                nickname: data.user.nickname, avatar: iconn, delta, cumulative
            });
        }
        scheduleLikeFlush();
    });

    safeEvent(WebcastEvent.GIFT, async data => {
        logRawEvent('GIFT', data);
        if (!data?.user?.nickname) return;
        await getGiftMapReady();
        const giftInfo = data.gift;
        const originalGiftName = giftInfo?.name || "";
        const translatedGiftName = await giftNames.ensureGiftNameTranslation(originalGiftName);
        const giftNameForDisplay = translatedGiftName || originalGiftName;
        const iconn = getTikTokProfilePic(data.user);
        const giftImg = giftInfo?.icon?.urlList?.[0] || "";
        const giftKey = `${data.user.id || data.user.displayId || data.user.nickname}:${giftInfo?.id || giftInfo?.name || ''}`;

        if (giftInfo?.type === 1 && !data.repeatEnd) {
            // 連擊進行中：先延後送出；短連擊會被下面的 repeatEnd 取消。
            const finalizedAt = giftFinalizedAt.get(giftKey) || 0;
            if (Date.now() - finalizedAt < GIFT_FINALIZED_GUARD_MS) return;
            const pending = giftProgressPending.get(giftKey);
            if (pending) {
                pending.repeatCount = data.repeatCount;
                pending.giftNameForDisplay = giftNameForDisplay;
                pending.iconn = iconn;
                pending.giftImg = giftImg;
                return;
            }
            const timer = setTimeout(() => {
                const latest = giftProgressPending.get(giftKey);
                giftProgressPending.delete(giftKey);
                if (!latest) return;
                const mess = `連擊了 ${latest.giftNameForDisplay} ${latest.repeatCount} 個`;
                logger.log(`連擊了 ${latest.nickname} : ${latest.giftNameForDisplay} x${latest.repeatCount}`);
                notify(latest.nickname, mess, latest.giftImg);
                sendCat('gift', latest.nickname, mess, latest.iconn, latest.giftImg, true);
                dedup.add(latest.nickname.trim(), mess);
                writeLog("Default", `${latest.nickname} ${mess}`, "Gift連擊");
            }, giftProgressDelayMs);
            giftProgressPending.set(giftKey, {
                timer, nickname: data.user.nickname, iconn, giftImg, giftNameForDisplay,
                repeatCount: data.repeatCount
            });
            return;
        }

        // 連擊結束 / 非連擊禮物：取消尚未送出的進度，只留最終結果。
        const pending = giftProgressPending.get(giftKey);
        if (pending) {
            clearTimeout(pending.timer);
            giftProgressPending.delete(giftKey);
        }
        giftFinalizedAt.set(giftKey, Date.now());
        if (giftFinalizedAt.size > 200) {
            const cutoff = Date.now() - GIFT_FINALIZED_GUARD_MS;
            for (const [key, at] of giftFinalizedAt) if (at < cutoff) giftFinalizedAt.delete(key);
        }

        const mess = `送出了 ${giftNameForDisplay} ${data.repeatCount} 個`;
        logger.log(`送出了 ${data.user.nickname} : ${giftNameForDisplay} ${data.repeatCount} 個`);
        sessionStats.gifts += 1;

        notify(data.user.nickname, mess, giftImg);
        sendCat('gift', data.user.nickname, mess, iconn, giftImg, true);
        dedup.add(data.user.nickname.trim(), mess);
        writeLog("Default", `${data.user.nickname} ${mess}`, "Gift");
    });

    safeEvent(WebcastEvent.SHARE, data => {
        logRawEvent('SHARE', data);
        if (!data?.user?.nickname) return;
        let mess = "分享直播間";
        let iconn = getTikTokProfilePic(data.user);
        logger.log(`${data.user.nickname} ${mess}`);

        notify(data.user.nickname, mess, iconn);
        sendCat('share', data.user.nickname, mess, iconn, "", false);
        dedup.add(data.user.nickname.trim(), mess);

        writeLog("Default", `${data.user.nickname} 分享了直播間！`, "Share");
    });

    safeEvent(WebcastEvent.ENVELOPE, data => {
        logRawEvent('ENVELOPE', data);
        const envelope = data.envelopeInfo;
        if (!envelope) return;

        if (envelope.envelopeId) logger.log(`Envelope ${envelope.envelopeId}`);
        if (envelope.sendUserName) logger.log(`From: ${envelope.sendUserName}`);
        logger.log(`Diamonds: ${envelope.diamondCount}, People: ${envelope.peopleCount}`);

        // Skip empty/system envelopes
        if (!envelope.diamondCount && !envelope.peopleCount) {
            logger.log("⚠️ 跳過空的寶箱事件");
            return;
        }

        let mess = `送出了寶箱，包含 ${envelope.diamondCount} 鑽石`;
        const senderName = envelope.sendUserName || data.nickname || "未知用戶";
        const profilePic = getTikTokProfilePic(data.user) || envelope.sendUserAvatar?.urlList?.[0] || "";
        notify(senderName, mess, profilePic);
        sendCat('envelope', senderName, mess, profilePic, "", true);

        writeLog("Default", `${senderName} 送出了寶箱，包含 ${envelope.diamondCount} 鑽石`, "Envelope");
    });

    safeEvent(WebcastEvent.SUPER_FAN, (data) => {
        logRawEvent('SUPER_FAN', data);
        logger.log('A user became a superfan!');
        let mess = "鐵粉出現啦！";
        let iconn = getTikTokProfilePic(data.user);
        const nickname = data.user?.nickname || "用戶";
        logger.log(`${nickname} ${mess}`);

        notify(nickname, mess, iconn);
        sendCat('superfan', nickname, mess, iconn, "", true);

        writeLog("Default", `${nickname} 成為了鐵粉！`, "SuperFan");
    });

    safeEvent(WebcastEvent.STREAM_END, ({ action }) => {
        let IMG = "https://img.icons8.com/?size=100&id=xruQNezCArqC&format=png&color=000000";
        let mess = "直播結束啦";

        logger.log(JSON.stringify({ action }, "", 4));

        if (action === ControlAction.CONTROL_ACTION_STREAM_ENDED) {
            writeLog("Default", "直播結束，用戶主動結束或推流斷線", "Stream Status");
            logger.log('Stream ended by user');
            notify(tiktokName, mess, IMG);
            sendCat('system', tiktokName, mess, IMG, '', false);
        }
        if (action === ControlAction.CONTROL_ACTION_STREAM_SUSPENDED) {
            logger.log('Stream ended by platform moderator (ban)');
            notify(tiktokName, mess, IMG);
            sendCat('system', tiktokName, mess, IMG, '', false);

            writeLog("Default", "直播被強行終止了 :(", "Stream Status");
        }
        // 直播真正結束：清掉尚未送出的合併計時器，先把已累積的點讚補送。
        clearGiftProgressTimers();
        if (likeFlushTimer) {
            clearTimeout(likeFlushTimer);
            likeFlushTimer = null;
        }
        flushLikes();
        // 直播真正結束：取消排程中的重連，不再自動重試
        setStreamEnded();
        cancelReconnect();
        // 明確關台：強制歸零，不必等 0 值確認。
        setTikTokViewerCount(0, true);
        updateCombinedViewerCount(true);
        onStreamEnd?.();
    });
}
