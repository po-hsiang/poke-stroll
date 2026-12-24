// ---------------------------------------------------------
// postMessage 遙控 (Remote Control)
// ---------------------------------------------------------
// 父頁面（或 OBS 的 wrapper 頁）隔著 iframe 疆界下指令：
//   frame.contentWindow.postMessage({ ns: 'poke-stroll', cmd: 'poke' }, '*')
// 防線是「指令白名單 + 參數夾範圍 + 節流」而非 origin 驗證：
// 指令全是無害的視覺效果，最壞情況是有人在他自己的頁面上讓皮卡丘跳舞。
// 每道指令都回執（{ ns, re, ok, ... }），串接文件見 PARAMS.md / params.html
const REMOTE_NS = 'poke-stroll';
const remoteStamps = []; // 最近一秒內已處理的指令時戳（節流滑動窗）

// 代號（key）：串接方替某一隻取的識別字，之後 poke / swap / leave 用它指名。
// 圖鑑編號指不出「哪一隻」（五隻伊布都是 133），代號才說得清楚是誰的那一隻。
// 字串與數字都收，去掉前後空白、最多 64 個字；空的就當沒帶
function remoteKey(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    return String(raw).trim().slice(0, 64) || null;
}
// 每次入隊各用一筆 { id }，連同一個代號、同一種也能分出是哪次查體型
const remoteJoining = new Map();
// 同一代號的換人照送達順序交接。離場就斷開這一串，免得舊指令換掉重新入隊的那一隻
const remoteSwaps = new Map();
const SWAP_WAIT_MS = 2000;

// 同一代號可能有幾張圖一起等，離場就全數叫醒，讓每一道都能立刻回 key not found
function cancelSwaps(key) {
    const turn = remoteSwaps.get(key);
    if (!turn) return;
    remoteSwaps.delete(key);
    turn.waiting.forEach(stop => stop());
}

// 動圖與備援圖共用兩秒。身高表若缺這一隻，查 API 也只等到同一個期限，
// 逾時先用保底體型；圖則繼續載，載好才演白光。failed 是兩張都確定載不到
async function prepareSwap(id, shiny, turn) {
    const sprite = createPokemonSprite(id, shiny);
    let scale, stop, failed = false;
    const limit = new Promise(resolve => {
        const timer = setTimeout(resolve, SWAP_WAIT_MS);
        stop = () => { clearTimeout(timer); resolve(); };
        turn.waiting.add(stop);
    });
    try {
        const ready = Promise.all([
            getSizeScale(id).then(value => { scale = value; }),
            new Promise(sprite.whenReady).then(loaded => { failed = !loaded; }),
        ]);
        await Promise.race([ready, limit]);
        return { sprite, scale: scale ?? fallbackSizeScale(), failed };
    } finally {
        stop();
        turn.waiting.delete(stop);
    }
}

function removeMember(victim) {
    victim.removed = true; // 圖可能晚於離場才載好，別再啟動登場特效
    clearTimeout(victim.burstTimer);
    clearTimeout(victim.bubbleTimer);
    if (victim.targetBerry) removeBerry(victim.targetBerry);
    victim.breakGreet();
    releaseDrag(victim);
    victim.el.remove();
}

function partyFull() {
    return pokemons.length >= (QUERY_PARAMS.count?.max ?? 50);
}

// 查體型、載圖、等前一道同時進行，只有交接要排隊。前一道失敗也輪得到下一道
async function swapMember(key, label, turn) {
    const before = pokemons.find(p => p.key === key);
    if (!before && partyFull()) return { ok: false, reason: 'party is full' };
    const other = current => pickOther(CONFIG.minId, CONFIG.maxId, current);
    let id = other(before?.id);
    if (id === null) return { ok: false, reason: 'no other candidate' };
    if (!before && !turn.last) {
        turn.entry = { id };
        remoteJoining.set(key, turn.entry);
    }

    const shiny = rollShiny();
    const [prepared] = await Promise.allSettled([prepareSwap(id, shiny, turn), turn.last]);
    if (remoteSwaps.get(key) !== turn) return { ok: false, reason: 'key not found' };
    if (prepared.status === 'rejected') throw prepared.reason;
    let { sprite, scale, failed } = prepared.value;
    const old = pokemons.find(p => p.key === key);
    if (!old && partyFull()) return { ok: false, reason: 'party is full' };
    // 只有前一道剛好換成同一種才再抽。輪到自己之後，後面的都還在等
    if (old?.id === id) {
        id = other(old.id);
        if (id === null) return { ok: false, reason: 'no other candidate' };
        ({ sprite, scale, failed } = await prepareSwap(id, shiny, turn));
        if (remoteSwaps.get(key) !== turn) return { ok: false, reason: 'key not found' };
    }
    // 圖一張都沒有還換上去，畫面上就是平白少一隻
    if (failed) return { ok: false, reason: 'image not loaded' };

    // 舊的繼續散步到交接那一刻，位置、方向與名牌都取當下的值
    const lane = old ? 0 : randomInt(0, Math.max(0, CONFIG.count - 1));
    const next = new Pokemon(id, app, scale, lane, groundLevel,
        { key, label: old?.label ?? label, swap: true, shiny, sprite });
    if (old) {
        next.takePlace(old);
        pokemons[pokemons.indexOf(old)] = next;
        removeMember(old);
    } else {
        remoteJoining.delete(key);
        pokemons.push(next);
    }
    next.appear(true);
    return {
        ok: true, key, id, name: pokeName(id), shiny: next.isShiny,
        previous: old ? { id: old.id, name: pokeName(old.id) } : null,
    };
}

const REMOTE_COMMANDS = {
    // 客串一隻：帶 id 指定誰路過（不限飛行系，遙控的卡比獸也能飛），
    // 不帶 id 就照常抽池（含傳說機率那一層）
    spawn(msg) {
        // rAF 停著時生成只會凍在半空，跟排程器同一套背景分頁防護
        if (document.hidden) return { ok: false, reason: 'page hidden' };
        // delivery: true → 這趟改派信使鳥叼果實空投（果實關著就送不成）
        if (msg.delivery) {
            if ((CONFIG.berry ?? 'on') === 'off') return { ok: false, reason: 'berry is off' };
            getSizeScale(DELIVERY_ID).then(scale =>
                cameos.push(new Cameo(DELIVERY_ID, scale, { delivery: true })));
            return { ok: true, id: DELIVERY_ID };
        }
        if (msg.id !== undefined) {
            const id = Math.round(Number(msg.id));
            if (!Number.isFinite(id) || id < 1 || id > 1025) {
                return { ok: false, reason: 'id must be 1~1025' };
            }
            getSizeScale(id).then(scale => cameos.push(new Cameo(id, scale)));
            return { ok: true };
        }
        if (!window.POKE_FLYING?.length && !window.POKE_LEGENDARY?.length) {
            return { ok: false, reason: 'cameo pools not loaded' };
        }
        spawnFlyby();
        return { ok: true };
    },
    // 開心跳一下 + 冒愛心：帶 key 只戳那一隻，帶 id 只戳該圖鑑編號的成員，都不帶就全員
    poke(msg) {
        const key = remoteKey(msg.key);
        const targets = (key ? pokemons.filter(p => p.key === key)
            : msg.id !== undefined ? pokemons.filter(p => p.id === Math.round(Number(msg.id)))
            : pokemons
        ).filter(p => p.state !== 'HELD'); // 抓在手上的戳不動，回執也不算牠
        targets.forEach(p => p.poke());
        return { ok: true, count: targets.length };
    },
    // 色違星星立刻重播。先清掉原本的重播計時器再放，
    // 排程鏈維持單一條，不會越 burst 越密
    burst() {
        const shinies = pokemons.filter(p => p.isShiny);
        shinies.forEach(p => { clearTimeout(p.burstTimer); p.celebrateShiny(); });
        return { ok: true, count: shinies.length };
    },
    // 加入一隻「常駐」成員（會留下來散步，不是路過的客串）：
    // 帶 id 指定誰入隊，不帶就照 minId/maxId 抽（一樣吃 team 與夜行偏好，
    // 見 js/roster.js——半夜補進來的那一隻也該是夜行系）。
    // 上限跟 count 參數同一個天花板，指令灌不爆隊伍。
    // 另外兩個選填欄位讓「這一隻是誰的」成立：
    //   label  名牌改寫這段文字（不寫「No.編號 名字」）
    //   key    這一隻的代號。同一個 key 只會有一隻——已經在隊上就不再加，
    //          那一隻跳一下、冒一個隨機的心情當作回應（回執帶 existing: true）。
    //          所以串接方不必自己記「誰來過了」，每次都送同一道 join 就好。
    //          代號不決定是哪一隻：沒帶 id 照樣抽，要固定是誰就連 id 一起帶
    join(msg) {
        const key = remoteKey(msg.key);
        const label = cleanLabel(msg.label);
        if (key) {
            const mate = pokemons.find(p => p.key === key);
            if (mate) {
                // 帶了新的 label 就順手換牌子（改了顯示名稱的人不必先離場再回來）
                if (label && label !== mate.label) {
                    mate.label = label;
                    renderNametag(mate);
                }
                mate.react(); // 正被抓在手上的不動（react 自己會擋）
                return { ok: true, id: mate.id, key, existing: true };
            }
            if (remoteJoining.has(key)) {
                return { ok: true, id: remoteJoining.get(key).id, key, existing: true };
            }
        }
        if (partyFull()) {
            return { ok: false, reason: 'party is full' };
        }
        let id;
        if (msg.id !== undefined) {
            id = Math.round(Number(msg.id));
            if (!Number.isFinite(id) || id < 1 || id > 1025) {
                return { ok: false, reason: 'id must be 1~1025' };
            }
        } else {
            // 有代號也照樣抽：每次入隊都是隨機的一隻，離場之前一直是牠
            id = pickOne(CONFIG.minId, CONFIG.maxId);
        }
        const entry = { id };
        if (key) remoteJoining.set(key, entry);
        getSizeScale(id).then(scale => {
            // leave 會取消，swap 會接手，兩種情況都不能動到後來那一筆
            if (key && remoteJoining.get(key) !== entry) return;
            if (key) remoteJoining.delete(key);
            // 出生跑道隨機挑一條，跟開頁時的排隊邏輯同一套座標系
            pokemons.push(new Pokemon(
                id, app, scale, randomInt(0, Math.max(0, CONFIG.count - 1)), groundLevel,
                { label, key }));
        });
        return key ? { ok: true, id, key } : { ok: true, id };
    },
    swap(msg) {
        const key = remoteKey(msg.key);
        if (!key) return { ok: false, reason: 'key is required' };
        const turn = remoteSwaps.get(key) ?? { waiting: new Set() };
        remoteSwaps.set(key, turn);
        const result = swapMember(key, cleanLabel(msg.label), turn);
        turn.last = result;
        return result.finally(() => {
            if (remoteSwaps.get(key) !== turn || turn.last !== result) return;
            remoteSwaps.delete(key);
            if (turn.entry && remoteJoining.get(key) === turn.entry) remoteJoining.delete(key);
        });
    },
    // 送走一隻常駐成員：帶 key 送那一隻，帶 id 指定圖鑑編號（同編號多隻就送最晚入隊的），
    // 都不帶就隨機挑。最後一隻不送——空蕩蕩的頁尾看起來像壞掉
    leave(msg) {
        const key = remoteKey(msg.key);
        // 還在查體型或載圖、沒真的站上來的那一隻：取消入隊就是送走
        if (key && remoteJoining.has(key)) {
            const { id } = remoteJoining.get(key);
            remoteJoining.delete(key);
            cancelSwaps(key);
            return { ok: true, id, key };
        }
        if (pokemons.length <= 1) {
            return { ok: false, reason: 'last one standing' };
        }
        let idx;
        if (key) {
            idx = pokemons.findIndex(p => p.key === key);
            if (idx < 0) return { ok: false, reason: 'key not found' };
        } else if (msg.id !== undefined) {
            idx = pokemons.map(p => p.id).lastIndexOf(Math.round(Number(msg.id)));
            if (idx < 0) return { ok: false, reason: 'id not found' };
        } else {
            idx = randomInt(0, pokemons.length - 1);
        }
        const [victim] = pokemons.splice(idx, 1);
        cancelSwaps(victim.key);
        removeMember(victim);
        return key ? { ok: true, id: victim.id, key } : { ok: true, id: victim.id };
    },
    // 天降果實：隨機位置掉 count 顆（不帶就隨機顆數）。
    // 「一隻只追一顆」的配對制天然就是上限——最多掉「有空的成員數」顆
    feed(msg) {
        if ((CONFIG.berry ?? 'on') === 'off') return { ok: false, reason: 'berry is off' };
        // 掉落與吃相全靠 rAF 演，背景分頁只會凍在半空，跟 spawn 同一套防護
        if (document.hidden) return { ok: false, reason: 'page hidden' };
        // 參數先驗完再看場面：count 不合法就直說，別報成「在忙」
        let asked = null;
        if (msg.count !== undefined) {
            asked = Math.round(Number(msg.count));
            if (!Number.isFinite(asked) || asked < 1) {
                return { ok: false, reason: 'count must be >= 1' };
            }
        }
        const free = pokemons.filter(p => p.canTakeBerry()).length;
        if (!free) return { ok: false, reason: 'everyone is busy' };
        const want = asked === null ? randomInt(1, free) : Math.min(asked, free);
        let dropped = 0;
        for (let i = 0; i < want; i++) {
            // 高度取畫面上半段，掉落過程才看得見；
            // X 全寬亂撒，搆不到的位置 throwBerry 會自己釘回可達範圍
            const h = window.innerHeight;
            if (throwBerry(randomInt(0, Math.max(0, window.innerWidth - 1)),
                           randomInt(Math.round(h * 0.5), Math.round(h * 0.9)))) dropped++;
        }
        return { ok: true, count: dropped };
    },
    // 盤點常駐陣容（查詢用，不動畫面）：每隻的圖鑑編號、繁中名、是否色違、
    // 體型倍率（0.6 小 / 0.8 中 / 1 大）。外部程式要做陣容面板、
    // 投票名單之類的整合，資料從這裡拿——名字一併給，串接方不必自己再備一張對照表
    // （nametag: 'off' 也照給：關的是畫面上那塊牌子，不是資料）。
    // 有自訂名牌文字或代號的那幾隻多帶 label / key 兩欄——沒有的不給，
    // 不認得這兩欄的舊串接方看到的還是原本那四欄
    roster() {
        return {
            ok: true,
            count: pokemons.length,
            roster: pokemons.map(p => ({
                id: p.id, name: pokeName(p.id), shiny: p.isShiny, size: p.sizeScale,
                ...(p.label ? { label: p.label } : {}),
                ...(p.key ? { key: p.key } : {}),
            })),
        };
    },
};

function handleRemoteMessage(e) {
    const msg = e.data;
    if (!msg || typeof msg !== 'object' || msg.ns !== REMOTE_NS) return; // 不是寄給我們的信，別拆
    if ((CONFIG.remote ?? 'on') === 'off') return; // 總開關關閉：連回執都不給，像沒這功能
    const reply = payload => {
        // req 是發送方拿來對帳的，數字 0 和字串 "0" 要能分得出來
        const receipt = { ns: REMOTE_NS, re: msg.cmd ?? null, ...payload };
        if (typeof msg.req === 'string') receipt.req = Array.from(msg.req).slice(0, 64).join('');
        else if (typeof msg.req === 'number') receipt.req = msg.req;
        // 回執讓串接方能除錯與確認送達；對方視窗可能已經關了，失敗就算了
        try { e.source && e.source.postMessage(receipt, '*'); }
        catch (err) { /* 靜默 */ }
    };
    const fn = Object.hasOwn(REMOTE_COMMANDS, msg.cmd) && REMOTE_COMMANDS[msg.cmd];
    if (!fn) {
        console.warn(`[PokéFooter] 未知的遙控指令：${msg.cmd}`);
        return reply({ ok: false, reason: 'unknown cmd' });
    }
    // 節流：滑動窗超額就整道丟棄（高頻洗版時保住渲染效能）
    const t = Date.now();
    while (remoteStamps.length && t - remoteStamps[0] >= 1000) remoteStamps.shift();
    if (remoteStamps.length >= (CONFIG.remoteRateLimit ?? 10)) {
        return reply({ ok: false, reason: 'rate limited' });
    }
    remoteStamps.push(t);
    // 只有等結果的指令才延後回執，其他指令在這一輪就回
    const result = fn(msg);
    if (typeof result?.then === 'function') {
        result.then(reply, () => reply({ ok: false }));
    } else {
        reply(result);
    }
}
window.addEventListener('message', handleRemoteMessage);
