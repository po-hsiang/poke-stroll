// ---------------------------------------------------------
// 名牌 (Nametag)
// ---------------------------------------------------------
// 頭頂上的「No.25 皮卡丘」。少了這一塊，看到一隻很可愛的也問不出牠是誰——
// 認得出名字才有話題；編號則是給嵌入方看的，想把牠釘進陣容就是
// ?ids=25 的那個 25，滑鼠移上去就抄得到，不必回去翻圖鑑。
//
// 名字對照表在 pokemon_names.js（PokeAPI 的 zh-hant 官方譯名，1~1025）。
// 元素掛在 pokemon-container 裡（跟水面倒影同一套做法）：左右位置、隱藏、
// 移除都跟著本體走。但「離地高度」不跟——那一段寫在 sprite 自己的 transform
// 裡，所以 updateDOM 每幀會另外把它接到名牌上（見那裡的 overlayLift）。
// 這裡原本寫的是「位置都跟著本體走，不必另外照顧」，結果抓起來拖到半空時
// 名牌留在原地、身體直接穿過自己的名字，0.46.1 才補上。
//
// 為什麼不做成像素字：對話框那些圖案是 canvas 一格一格畫出來的點陣圖，
// 那套做法要為每個字造字模——中文字沒辦法這樣搞。名牌因此走純文字排版，
// 靠深色藥丸底 + 淺色字維持辨識度（背景透明是這個 widget 的前提，
// 名字疊在誰家的網頁上都得看得清楚，所以底色不能省）。

// 自訂名牌文字最多幾個字（照「人看到的字」算，不是 UTF-16 單位——表情符號算一個）。
// 名牌是一行，放任它長就會蓋住左右鄰居
const NAMETAG_LABEL_MAX = 24;

// 外面給的名牌文字 → 乾淨的一行。不是字串也不是數字、或清完是空的，就回 null（＝沒有自訂）。
// 換行與控制字元一律當空白：這段文字來自網址或遙控指令，寫的人不一定是嵌入方自己。
// 內容只會經 textContent 上畫面，所以這裡管的是「排版不被弄壞」，不是跳脫
function cleanLabel(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const text = String(raw).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
        .replace(/\s+/g, ' ').trim();
    return text ? Array.from(text).slice(0, NAMETAG_LABEL_MAX).join('') : null;
}

// 圖鑑編號 → 顯示用的名字。查不到就退回「No.編號」，不開天窗
// （對照表沒載到、或哪天圖鑑又多了幾隻的情況）
function pokeName(id) {
    return window.POKE_NAMES?.[id] ?? `No.${id}`;
}

// 掛名牌。'off' 時連元素都不產生——OBS 掛整天，不必為關掉的功能付錢
function attachNametag(pokemon) {
    const mode = CONFIG.nametag ?? 'hover';
    if (mode === 'off') return;

    const tag = document.createElement('div');
    // on-hover：平常收著，滑鼠移到身上才浮出來（純 CSS，不吃每一幀）
    tag.className = 'nametag'
        + (mode === 'hover' ? ' on-hover' : '')
        + (pokemon.isShiny ? ' shiny' : ''); // 色違的名字用金色，跟星星特效同一組色
    // 字級不跟體型縮放：名字是拿來讀的，小隻的名字更小只會更難讀
    tag.style.fontSize = `${Math.min(Math.max(CONFIG.nametagSize ?? 11, 6), 40)}px`;

    // 編號與名字各自一個 span：編號壓暗一階退到後面，視線先落在名字上
    const dex = document.createElement('span');
    dex.className = 'dex';
    tag.appendChild(dex);
    tag.appendChild(document.createElement('span'));

    pokemon.nametag = tag;
    renderNametag(pokemon);
    pokemon.el.appendChild(tag);
}

// 名牌上寫什麼：有自訂文字（pokemon.label）就只寫它，沒有才是「No.編號 名字」。
// 自訂文字是嵌入方特地給的（labels 參數、遙控 join 的 label），那塊牌子要回答的
// 問題從「這是哪一種」變成「這是誰的」——兩個都寫，一行就太長了。
// 獨立成一支是因為文字會在入隊之後才換：同一個 key 再 join 一次、帶了新的 label
function renderNametag(pokemon) {
    const tag = pokemon.nametag;
    if (!tag) return;
    const [dex, text] = tag.children;
    const custom = pokemon.label ?? null;
    dex.textContent = custom ? '' : `No.${pokemon.id}`;
    dex.style.display = custom ? 'none' : ''; // 空的 span 還是會留下 3px 的右邊距
    text.textContent = custom ?? pokeName(pokemon.id);
}
