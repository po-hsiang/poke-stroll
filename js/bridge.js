// ---------------------------------------------------------
// 指令橋接 (Bridge)
// widget 的遙控介面是 postMessage——那是瀏覽器內的通道，外部程式碰不到
// （不同行程、沒有共同的瀏覽器語境）。bridge.html 就是那道門：
// 對外連一個訊息來源，把收到的文字或 JSON 翻成遙控指令，對內丟進 iframe。
//
// widget 本體完全不用改、也不知道指令從哪來——來源相關的規則全關在這一層，
// 這正是 PARAMS.md 那段 wrapper 範例的成品版：不必自己寫，帶網址參數就能用。
//
//   bridge.html?ws=wss://your-service.example/stream
//   bridge.html?poll=https://your-service.example/latest.json&pollInterval=3000
//
// 來源想送什麼格式都行，三種都收：
//   1. JSON 指令   {"cmd":"feed","count":2}
//   2. JSON 文字   {"sender":"svc-a","text":"...!feed 2..."}
//   3. 純文字一行  「...!feed 2...」（行裡寫得出是誰發的，就連發訊者一起認，見 parseSenderLine）
// 文字模式只認「前綴 + 已知指令」這個組合（預設 !feed / !poke / …），
// 所以整行包在別的協定裡（前面有時戳、路由前綴之類）也挑得出來，
// 又不會把隨便一個驚嘆號當成指令。
// ---------------------------------------------------------

// 可橋接的指令。drop 不是 widget 的指令，是「spawn 的空投版」的好記別名
const BRIDGE_CMDS = ['spawn', 'poke', 'burst', 'join', 'leave', 'feed', 'roster', 'drop'];
const BRIDGE_NS = 'poke-stroll';
// 斷線重連的退避：1、2、4… 秒，最多等到 30 秒就不再往上加。
// 來源掛掉一整晚也不會變成每秒重連的攻城槌
const BRIDGE_BACKOFF_MS = 1000;
const BRIDGE_BACKOFF_MAX = 30000;
// 到場名單裡同一個人兩道 join 至少隔這麼久：約一次小跳的時間，
// 比這更密的第二則，畫面上本來就還是同一跳（見 makeBridgePresence）
const PRESENCE_MIN_GAP_MS = 300;

// 網址參數 → 橋接設定。看不懂的值一律退回預設，開著就是能用
function parseBridgeConfig(search) {
    const qs = new URLSearchParams(search);
    // 沒帶就用預設。注意不能只看 Number()——Number(null) 是 0 而不是 NaN，
    // 少了這一行 raw 檢查，每個沒帶的數字參數都會靜靜地變成 0
    const num = (name, def, min, max) => {
        const raw = qs.get(name);
        if (raw === null || raw.trim() === '') return def;
        const v = Number(raw);
        return Number.isFinite(v) ? Math.min(Math.max(v, min), max) : def;
    };
    const allowRaw = (qs.get('allow') ?? '').split(',')
        .map(s => s.trim().toLowerCase())
        .filter(s => BRIDGE_CMDS.includes(s));
    // allow=none：一個指令詞都不收。「全部看不懂就當沒帶」是防打錯字靜靜全鎖，
    // 所以要全鎖得明講——只想用到場名單、不想讓來源下任何指令時用這個
    const allowNone = (qs.get('allow') ?? '').trim().toLowerCase() === 'none';
    return {
        ws: qs.get('ws') ?? null,
        poll: qs.get('poll') ?? null,
        control: qs.get('control') ?? null,
        pollInterval: num('pollInterval', 3000, 500, 600000),
        // 連上之後要先送出的行（| 分隔）：有些文字協定得先報到才會開始送資料
        hello: (qs.get('hello') ?? '').split('|').filter(Boolean),
        prefix: qs.get('prefix') || '!',
        // 沒帶 allow 就是全開；帶了但全部看不懂，也當作沒帶（不要靜靜地全鎖）
        allow: new Set(allowNone ? [] : allowRaw.length ? allowRaw : BRIDGE_CMDS),
        // 到場名單（見 makeBridgePresence）：誰發過訊息，誰就有一隻掛著自己名字的常駐成員
        presence: (qs.get('presence') ?? 'off').toLowerCase() === 'on' ? 'on' : 'off',
        // 0 = 不設上限：沒有人會因為名單滿了被請走（widget 那一端仍只裝得下 count 的上限那麼多隻）
        presenceMax: Math.round(num('presenceMax', 12, 0, 49)),
        presenceIdle: num('presenceIdle', 20, 0, 1440), // 分鐘；0 = 不因為安靜而離場
        presenceSkip: new Set((qs.get('presenceSkip') ?? '').split(',')
            .map(s => s.trim().toLowerCase()).filter(Boolean)),
        cooldown: num('cooldown', 3000, 0, 600000),
        // 傳給 widget 的參數：bridge.html?q=theme%3Dgrass 就是橋接 + 草地主題
        query: (qs.get('q') ?? '').replace(/^\?/, ''),
        status: (qs.get('status') ?? 'on').toLowerCase() === 'off' ? 'off' : 'on',
    };
}

// 指令名 + 一個參數 → 遙控訊息。不在白名單上的回 null；
// 參數看不懂就當作沒帶（widget 端本來就有「不帶就隨機」的行為）
function bridgeCommand(name, arg, cfg, more) {
    if (!BRIDGE_CMDS.includes(name) || !cfg.allow.has(name)) return null;
    const n = Number(arg);
    const num = arg !== undefined && arg !== null && arg !== '' && Number.isFinite(n)
        ? Math.round(n) : null;
    if (name === 'drop') return { cmd: 'spawn', delivery: true };
    if (name === 'feed') return num !== null && num >= 1 ? { cmd: 'feed', count: num } : { cmd: 'feed' };
    if (name === 'spawn' || name === 'poke' || name === 'join' || name === 'leave') {
        const out = num !== null && num >= 1 && num <= 1025 ? { cmd: name, id: num } : { cmd: name };
        // 代號與名牌文字：只有 JSON 指令帶得了（文字指令就一個數字參數）。
        // 內容交給 widget 那一端清理，這裡只擋型別
        const plain = v => typeof v === 'string' || typeof v === 'number';
        if (name !== 'spawn' && plain(more?.key)) out.key = more.key;
        if (name === 'join' && plain(more?.label)) out.label = more.label;
        return out;
    }
    return { cmd: name }; // burst / roster 不吃參數
}

// 一行文字 → 遙控訊息。掃出第一個「前綴 + 已知指令」的詞，下一個詞當參數。
// 挑不出來就回 null——大部分的行本來就不是指令，安靜跳過才對
function parseBridgeLine(text, cfg) {
    if (typeof text !== 'string' || !text) return null;
    const words = text.trim().split(/\s+/);
    const at = words.findIndex(w =>
        w.startsWith(cfg.prefix)
        && BRIDGE_CMDS.includes(w.slice(cfg.prefix.length).toLowerCase()));
    if (at < 0) return null;
    return bridgeCommand(words[at].slice(cfg.prefix.length).toLowerCase(), words[at + 1], cfg);
}

// 一行文字裡寫得出「誰發的」的那種 → { sender, name, text }；不是那個形狀就回 null。
// 認的是許多文字協定共用的寫法（最前面那串 @… 是選用的附註）：
//   :xiaoming!id@host PRIVMSG #room :大家好
//   @display-name=小明;color=#fff :xiaoming!id@host PRIVMSG #room :大家好
// sender 是冒號後到 ! 為止那一段，冷卻與到場名單都靠它認人；附註裡有 display-name
// 就拿來當顯示用的名字——sender 多半是全小寫的帳號，顯示名稱才是那個人自己打的樣子
function parseSenderLine(line) {
    if (typeof line !== 'string') return null;
    const m = line.match(/^(?:@(\S*) +)?:([^\s!@]+)\S* +PRIVMSG +\S+ +:?(.*)$/);
    if (!m) return null;
    const shown = (m[1] ?? '').split(';').find(pair => pair.startsWith('display-name='));
    // 附註值的跳脫寫法：\s 是空白、\: 是分號，其餘的反斜線拿掉留下後面那個字
    const name = shown
        ? shown.slice('display-name='.length)
            .replace(/\\(.)/g, (_, c) => (c === 's' || c === 'r' || c === 'n' ? ' ' : c === ':' ? ';' : c))
        : '';
    return { sender: m[2], name: name.trim() || null, text: m[3] };
}

// 來源送來的一則訊息 → { sender, name, msg }。sender 用來算冷卻與到場名單，沒有就不算；
// name 是顯示用的名字（來源有給才有）。JSON 或純文字都收；解析不出指令時 msg 是 null
function bridgeMessageToCommand(raw, cfg) {
    let data = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        data = null;
        if (trimmed.startsWith('{')) {
            try { data = JSON.parse(trimmed); } catch (e) { data = null; }
        }
        // 不是 JSON（或 JSON 壞掉）就當一行文字處理。行裡寫得出發訊者的，
        // 指令只從「內容」那一段挑——別把名字或房間名裡的字當成指令
        if (!data || typeof data !== 'object') {
            const who = parseSenderLine(raw);
            return who
                ? { sender: who.sender, name: who.name, msg: parseBridgeLine(who.text, cfg) }
                : { sender: null, name: null, msg: parseBridgeLine(raw, cfg) };
        }
    }
    if (!data || typeof data !== 'object') return { sender: null, name: null, msg: null };
    const sender = typeof data.sender === 'string' ? data.sender
        : typeof data.user === 'string' ? data.user : null;
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : null;
    if (typeof data.text === 'string') return { sender, name, msg: parseBridgeLine(data.text, cfg) };
    if (typeof data.cmd === 'string') {
        const cmd = data.cmd.trim().toLowerCase();
        return { sender, name, msg: bridgeCommand(cmd, cmd === 'feed' ? data.count : data.id, cfg, data) };
    }
    return { sender, name, msg: null };
}

// 同一個來源的冷卻。widget 端也有節流，但那是「全場」的額度——
// 這一層讓額度不會被單一個來源一口氣吃光。沒有 sender 就不擋
function makeBridgeGate(cooldownMs) {
    const seen = new Map();
    return {
        allow(sender, at) {
            if (!cooldownMs || !sender) return true;
            const last = seen.get(sender);
            if (last !== undefined && at - last < cooldownMs) return false;
            seen.set(sender, at);
            // 名單不無限長大：滿了就清掉早就過冷卻的
            if (seen.size > 500) {
                for (const [k, v] of seen) if (at - v >= cooldownMs) seen.delete(k);
            }
            return true;
        },
        size: () => seen.size,
    };
}

// 到場名單：誰發過訊息，誰就有一隻掛著自己名字的常駐成員；再發一則，他那一隻
// 跳一下、冒一個隨機的心情。這裡只記「誰、最後一次是什麼時候」並決定要送哪幾道指令，
// 不碰 DOM 也不碰連線。
//
// 每一則都送 join，而不是「第一次 join、之後 poke」：widget 那一端認得 key，已經在的
// 那一隻只會跳一下、不會多一隻。這樣 widget 重新載入、兩邊的名單對不上時，
// 下一則訊息自己就補回來了——這一層不必去聽回執、也不必猜對面現在有誰。
//
// 不吃 cooldown：那是指令的額度，而講一句話就該看得到一下反應。只有同一個人
// PRESENCE_MIN_GAP_MS 內的第二則不送，免得單一來源洗光 widget 那份全場共用的額度
function makeBridgePresence(cfg) {
    const seen = new Map(); // key → { at: 最後一次發訊息, sent: 最後一次送出 join }
    const idleMs = cfg.presenceIdle * 60000;
    return {
        // 一則訊息 → 要送的指令（0 ~ 2 道）
        touch(sender, name, at) {
            const key = String(sender ?? '').trim().toLowerCase();
            if (!key || cfg.presenceSkip.has(key)) return [];
            const label = name || String(sender).trim();
            const mine = seen.get(key);
            if (mine) {
                mine.at = at; // 安靜多久、誰最久沒出聲，都從最後一則算——沒送出的也算講過話
                if (at - mine.sent < PRESENCE_MIN_GAP_MS) return [];
                mine.sent = at;
                return [{ cmd: 'join', key, label }];
            }
            const out = [];
            if (cfg.presenceMax > 0 && seen.size >= cfg.presenceMax) {
                // 滿了：請最久沒出聲的那一位先離場。名額用完就不理新來的話，
                // 剛開口的人看不到自己那一隻——這個功能對後到的人就等於不存在
                let oldest = null;
                for (const [k, v] of seen) if (oldest === null || v.at < seen.get(oldest).at) oldest = k;
                seen.delete(oldest);
                out.push({ cmd: 'leave', key: oldest });
            }
            seen.set(key, { at, sent: at });
            out.push({ cmd: 'join', key, label });
            return out;
        },
        // 太久沒出聲的離場（presenceIdle 分鐘；0 = 不清）。回傳要送的 leave
        sweep(at) {
            const out = [];
            if (!idleMs) return out;
            for (const [k, v] of seen) {
                if (at - v.at >= idleMs) {
                    seen.delete(k);
                    out.push({ cmd: 'leave', key: k });
                }
            }
            return out;
        },
        size: () => seen.size,
    };
}

// ---------------------------------------------------------
// 執行期：連線、轉譯、投遞。由 bridge.html 在 DOM 就緒後呼叫，
// 上面那些純函式不碰 DOM，所以測試可以單獨拿來驗
// ---------------------------------------------------------
// 來源與控制通道各自退避，連上其中一條不會讓另一條又從一秒開始重試。
// 回執只送給此刻連著的那一端，斷線期間不累積舊訊息
function connectBridgeSocket(url, setStatus, onOpen, onFrame) {
    let backoff = BRIDGE_BACKOFF_MS;
    let current = null;
    const connect = () => {
        setStatus('wait', '連線中…');
        let sock;
        try {
            sock = new WebSocket(url);
        } catch (e) {
            setStatus('down', `連線位址無效：${url}`);
            return;
        }
        sock.onopen = () => {
            current = sock;
            backoff = BRIDGE_BACKOFF_MS;
            onOpen?.(sock);
            setStatus('live', '已連線');
        };
        sock.onmessage = ev => onFrame(ev.data, sock);
        sock.onclose = () => {
            current = null;
            setStatus('down', `已斷線，${Math.round(backoff / 1000)} 秒後重連…`);
            setTimeout(connect, backoff);
            backoff = Math.min(backoff * 2, BRIDGE_BACKOFF_MAX);
        };
        // onerror 之後一定會來 onclose，重連與狀態提示交給它一個地方做就好
        sock.onerror = () => sock.close();
    };
    connect();
    return data => {
        if (current && current.readyState === WebSocket.OPEN) current.send(JSON.stringify(data));
    };
}

function startBridge() {
    const cfg = parseBridgeConfig(location.search);
    const frame = document.getElementById('frame');
    const statusEl = document.getElementById('status');
    const helpEl = document.getElementById('help');
    const gate = makeBridgeGate(cfg.cooldown);
    const presence = cfg.presence === 'on' ? makeBridgePresence(cfg) : null;
    const modeLabel = cfg.ws ? '已連線' : '輪詢中';
    let sent = 0;

    if (cfg.status === 'off') statusEl.style.display = 'none';
    let sourceStatus = null;
    let controlStatus = null;
    const renderStatus = () => {
        if (cfg.status === 'off') return;
        const parts = [controlStatus, sourceStatus].filter(Boolean);
        statusEl.dataset.state = parts.find(s => s.state !== 'live')?.state ?? 'live';
        statusEl.textContent = parts.map(s => s.text).join(' · ');
    };
    const setStatus = (state, text) => {
        sourceStatus = { state, text };
        renderStatus();
    };

    let sendReceipt;
    window.addEventListener('message', e => {
        const data = e.data;
        if (e.source !== frame.contentWindow || data?.ns !== BRIDGE_NS || typeof data.re !== 'string') return;
        if (data.ok === false) console.warn('[PokéBridge] 指令被拒絕：', data);
        if (data.req !== undefined) sendReceipt?.(data);
    });

    if (cfg.control) {
        const setControl = (state, text) => {
            controlStatus = { state, text: '控制通道' + text };
            renderStatus();
        };
        setControl('wait', '等待 widget 載入…');
        // 對方一連上就可能送第一道指令。等 iframe 掛好監聽器，才不會永遠等不到回執
        frame.addEventListener('load', () => {
            sendReceipt = connectBridgeSocket(cfg.control, setControl, null, raw => {
                // 可信通道一個文字 frame 就是一道指令，不拆行、不翻譯，也不計入到場名單
                if (typeof raw !== 'string') return;
                let msg;
                try { msg = JSON.parse(raw); } catch (e) { return; }
                if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.cmd !== 'string') return;
                frame.contentWindow.postMessage({ ...msg, ns: BRIDGE_NS }, '*');
            });
        }, { once: true });
    }
    frame.src = './pokemon_footer_widget.html' + (cfg.query ? '?' + cfg.query : '');

    // 沒設定來源：這一頁自己說明用法，不要開著一個什麼都不做的空白頁
    if (!cfg.ws && !cfg.poll) {
        if (cfg.control) return;
        helpEl.hidden = false;
        setStatus('idle', '未設定訊息來源');
        return;
    }

    // 來源只送翻譯過的欄位，不帶 req，回執才不會混進控制通道
    const post = msg => {
        frame.contentWindow.postMessage({ ns: BRIDGE_NS, ...msg }, '*');
        sent++;
        setStatus('live', `${modeLabel} · 送出 ${sent} 道 · 最近：${msg.cmd}${msg.id ? ' ' + msg.id : ''}`
            + (presence ? ` · 名單 ${presence.size()} 位` : ''));
    };
    // 轉譯 + 投遞。到場名單開著時，認得出發訊者的每一則都算數——不必是指令。
    // cooldown 只擋指令：到場名單自己管太密的那幾則（見 makeBridgePresence）
    const deliver = raw => {
        const { sender, name, msg } = bridgeMessageToCommand(raw, cfg);
        const at = Date.now();
        if (presence !== null && sender !== null) presence.touch(sender, name, at).forEach(post);
        if (msg && gate.allow(sender, at)) post(msg);
    };
    // 太久沒出聲的離場。半分鐘掃一次就夠：門檻是以分鐘計的
    if (presence && cfg.presenceIdle > 0) {
        const sweep = () => {
            presence.sweep(Date.now()).forEach(post);
            setTimeout(sweep, 30000);
        };
        setTimeout(sweep, 30000);
    }

    if (cfg.ws) {
        connectBridgeSocket(cfg.ws, setStatus, sock => cfg.hello.forEach(line => sock.send(line)), (raw, sock) => {
            for (const line of String(raw).split(/\r?\n/)) {
                if (!line) continue;
                // 保活：許多文字協定會定期送 PING，沒回就把你踢掉
                if (line.startsWith('PING')) { sock.send('PONG' + line.slice(4)); continue; }
                deliver(line);
            }
        });
        return;
    }

    // 輪詢模式：連不上 WebSocket 的環境（或來源本來就只有一個 JSON 檔）用這個。
    // no-store 是必要的——不然瀏覽器會很樂意一直回同一份快取
    const tick = () => {
        fetch(cfg.poll, { cache: 'no-store' })
            .then(r => r.json())
            .then(data => {
                setStatus('live', `${modeLabel} · 送出 ${sent} 道`);
                (Array.isArray(data) ? data : [data]).forEach(deliver);
            })
            .catch(() => setStatus('down', '讀取失敗，下一輪再試'))
            .then(() => setTimeout(tick, cfg.pollInterval));
    };
    tick();
}
