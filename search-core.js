/**
 * search-core.js — 全文搜尋的共用邏輯。
 * 建置端（scripts/build-search-index.js）與首頁共用同一份，確保兩邊切詞與分片規則一致。
 *
 * 索引採倒排格式：中文以相鄰雙字為詞（另收每段最後一個單字），英數與型號保留整個詞。
 * 中文詞依首字分到 64 個檔案，英數詞集中在 latin.txt，首頁只下載查詢用得到的檔案。
 *
 * 更動切詞、分片或檔案格式時必須遞增 FORMAT，避免快取中的舊程式誤讀新索引。
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.SearchCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const FORMAT = 1;
    const HAN_SHARDS = 64;
    const LATIN_SHARD = 'latin';
    const HAN_RUN = /\p{Script=Han}+/gu;
    // 英數詞：允許 802.15.4ab、node.js、wi-fi、c++、c# 這類內含符號的寫法
    const WORD = /(?!\p{Script=Han})[\p{L}\p{N}](?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}.+#_'-])*/gu;
    const WORD_TAIL = /[.\-_']+$/;

    // 各種連字號（含不換行連字號）統一為 -，Wi‑Fi 與 Wi-Fi 才會相同
    const normalize = (text) =>
        text.normalize('NFKC').replace(/[\u2010-\u2015\u2212]/g, '-').toLowerCase();
    const isHan = (term) => /^\p{Script=Han}/u.test(term);

    const words = (text) =>
        (text.match(WORD) || []).map((w) => w.replace(WORD_TAIL, ''));

    /** 建置用：取出一篇文章要收錄的所有詞。 */
    const indexTerms = (text) => {
        const source = normalize(text);
        const terms = new Set(words(source));
        // 數值與單位有沒有空格都要找得到：77 GHz 另收 77ghz，5GHz 另收 5
        for (const [, number, unit] of source.matchAll(/(?<![\w.])(\d+(?:\.\d+)?) ?([a-zµμω°%][a-z/]*)/g)) {
            terms.add(number + unit).add(number);
        }
        for (const run of source.match(HAN_RUN) || []) {
            const chars = Array.from(run);
            for (let i = 0; i < chars.length - 1; i++) terms.add(chars[i] + chars[i + 1]);
            // 段尾單字：讓單字查詢（例如「錫」）只靠字首比對就能找齊
            terms.add(chars[chars.length - 1]);
        }
        return terms;
    };

    /**
     * 查詢用：轉成一組條件，文章必須全部符合。
     * match：exact 完全相同、prefix 字首相同、substring 詞內包含。
     */
    const queryTerms = (query) => {
        const source = normalize(query);
        const found = new Map();
        const add = (term, match) => found.set(`${match}:${term}`, { term, match });
        for (const word of words(source)) {
            add(word, Array.from(word).length === 1 ? 'exact' : 'substring');
        }
        for (const run of source.match(HAN_RUN) || []) {
            const chars = Array.from(run);
            if (chars.length === 1) add(chars[0], 'prefix');
            for (let i = 0; i < chars.length - 1; i++) add(chars[i] + chars[i + 1], 'exact');
        }
        return [...found.values()];
    };

    const shardOf = (term) =>
        isHan(term)
            ? `h${String(term.codePointAt(0) % HAN_SHARDS).padStart(2, '0')}`
            : LATIN_SHARD;

    // 文章編號遞增排列，存相鄰差值並以 36 進位表示
    const encodePostings = (ids) => {
        let last = 0;
        return ids
            .map((id) => {
                const delta = (id - last).toString(36);
                last = id;
                return delta;
            })
            .join(',');
    };

    const decodePostings = (text) => {
        let last = 0;
        return text.split(',').map((delta) => (last += parseInt(delta, 36)));
    };

    /** 分片檔第一行是版本，其後每行為「詞<空白>文章編號」。 */
    const parseShard = (text) => {
        const lines = text.split('\n');
        const entries = new Map();
        for (let i = 1; i < lines.length; i++) {
            const cut = lines[i].indexOf(' ');
            if (cut > 0) entries.set(lines[i].slice(0, cut), lines[i].slice(cut + 1));
        }
        return { version: lines[0], entries };
    };

    const lookup = (entries, { term, match }) => {
        const ids = new Set();
        const collect = (postings) => {
            for (const id of decodePostings(postings)) ids.add(id);
        };
        if (match === 'exact') {
            if (entries.has(term)) collect(entries.get(term));
        } else {
            for (const [key, postings] of entries) {
                if (match === 'prefix' ? key.startsWith(term) : key.includes(term)) collect(postings);
            }
        }
        return ids;
    };

    /**
     * 查詢內文，回傳文章編號 Set。
     * getShard(name) 須回傳 parseShard() 的 entries（可為 Promise）。
     */
    const search = async (query, getShard) => {
        const terms = queryTerms(query);
        if (terms.length === 0) return new Set();
        const names = [...new Set(terms.map((t) => shardOf(t.term)))];
        const shards = new Map();
        await Promise.all(
            names.map(async (name) => {
                shards.set(name, await getShard(name));
            }),
        );
        let result = null;
        for (const t of terms) {
            const ids = lookup(shards.get(shardOf(t.term)), t);
            result = result ? new Set([...result].filter((id) => ids.has(id))) : ids;
            if (result.size === 0) break;
        }
        return result;
    };

    return {
        FORMAT,
        HAN_SHARDS,
        LATIN_SHARD,
        normalize,
        indexTerms,
        queryTerms,
        shardOf,
        encodePostings,
        decodePostings,
        parseShard,
        search,
    };
});
