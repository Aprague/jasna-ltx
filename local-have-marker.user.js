// ==UserScript==
// @name         本地已有标记 · Local Have Marker
// @namespace    jlq-local-marker
// @version      1.13
// @description  导入本地 txt（一行一个视频名/番号），浏览任何网站时，把名单里已有的视频名染上淡红底色，用来一眼看出「本地已下载」
// @author       you
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// ==/UserScript==

/*
 * 用法（三分钟）
 *   1. Tampermonkey 装好本脚本，随便打开一个网页：右下角有小圆钮（不想要可以在设置里或油猴菜单里关掉，
 *      之后用 Alt+Shift+L 开面板）；插件菜单里还有「显示／隐藏右下角圆钮」「暂停标记」「重新扫描本页」。
 *   2. 点「导入 txt」选本地文件（一行一个视频名，编码 UTF-8 / GBK 都能读），名单存进脚本存储，
 *      以后不用再选文件。导入是追加 + 按行去重，多份清单可以一份一份加；要全新导入就先点
 *      「清空名单」再导。「查看名单」能看已经导入了什么，
 *      上万条也是密集排布 + 一次铺 2000 条，不会卡。
 *   3. 之后打开 Jasna-LTX 资源库或别的站，名单里有的视频名就带上淡红底色。
 *
 * 实现方式：只用浏览器原生的 CSS Custom Highlight API——给命中的文字加高亮区间，
 *   一个节点都不插、也不改页面任何内容。所以往笔记/在线文档里插星号那种"越插越多直到卡死"的问题
 *   从根上没有了：脚本对页面的 DOM 只读不写。
 *   浏览器要求：Chrome / Edge 105+、Safari 17.4+、Firefox 140+。不支持的话面板会明说，页面一切照旧。
 *
 * 为什么不用每次选文件：浏览器出于安全不允许脚本自己去读硬盘上的固定路径（file:// 被 CORS 挡住），
 * 所以只能在导入那一刻拿到文件内容，之后一律用存在脚本存储里的副本。
 *
 * 扫描开销上限（写死在常量里，页面再怪也不该把标签页拖死）：
 *   - 扫描分两段接力：结构遍历（一轮最多 STRUCT_BUDGET 个节点）和正则比对（一轮最多 MATCH_MS 毫秒），
 *     两个游标都记住断点，下一轮从断点接着走，绝不会像早先那样每轮都在同一个地方超时、永远扫不到列表区；
 *   - 页面一直改个不停就退避到最长 4 秒一轮；标签页在后台时完全不扫，切回来再扫。
 *   - 早先版本为了判断"是不是可编辑区域"给每个元素跑 closest('[contenteditable]')，
 *     在 CSDN 那种节点多层级深的页面上直接把主线程吃死。现在不改 DOM 了，这个判断连同整条路径都删掉了。
 *
 * 比对规则：
 *   - 识别番号（默认开）：`SONE-846`、`ssis001`、`SSIS 001`、`hhd800.com@SONE-846-C.mp4` 都能互相命中，
 *     因为只取「字母段 + 数字段」做归一化，忽略大小写、连字符、前缀站点名和 -C / -F / -4K 这类后缀，
 *     001 和 1 也视为同一个番号。所以 txt 里直接放下载文件名（`自制@SONE-846_restored-LTX.mp4`）也管用。
 *   - 没提到番号的那一行（比如纯日文标题）当成整行文本比对，忽略大小写和空格差异。
 */

(function () {
  'use strict';

  if (!/^https?:$/.test(location.protocol)) return;

  // ============================================================
  // 0. 常量
  // ============================================================
  const NS = 'jlq';                                   // class / 属性名前缀
  const UI_ID = NS + '-ui';
  const ATTR_UI = 'data-' + NS + '-ui';               // 自己插的面板，扫描时跳过
  const HLT = NS + '-hit';                            // CSS Custom Highlight 的名字
  const K = { names: NS + '.names', part: NS + '.part.n', cfg: NS + '.cfg' };

  const CHUNK = 180000;      // 单个存储键最长多少字符，超出分片存（万条名单也放得下）
  const MAX_LITERALS = 1500; // 整行文本比对最多多少条，太多会让正则变慢
  const MIN_LITERAL = 4;     // 短于 4 个字符的整行不当作文本比对，避免「人」「电影」这种误标
  const PASS_MS = 55;        // 单轮最多占主线程多少毫秒，超了下一轮接着扫，绝不把页面拖死
  const DEBOUNCE = 350;      // DOM 安静多久后扫一次
  const DEBOUNCE_MAX = 4000; // 页面一直改个不停时，最多退避到多久扫一次

  const DEFAULTS = {
    ver: 3,
    paused: false,       // 总开关
    codeMode: true,      // 提取番号比对
    keepLines: false,    // 含番号的行是否也保留整行做文本比对
    ignoreCase: true,
    color: '#ffd9d6',    // 底色，直接用你选的颜色，不再叠透明度
    fab: true,           // 右下角那颗小圆钮显不显示（不显示还能用 Alt+Shift+L 开面板）
    hostDefault: false,   // 新域名默认开不开
    sites: {},           // 域名 -> true/false，单独覆盖默认值
  };

  const SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, TITLE: 1, NOSCRIPT: 1, TEMPLATE: 1,
    TEXTAREA: 1, INPUT: 1, SELECT: 1, OPTION: 1, PROGRESS: 1, IFRAME: 1, FRAME: 1,
    CANVAS: 1, VIDEO: 1, AUDIO: 1, BR: 1, HR: 1, IMG: 1,
  };

  // ============================================================
  // 1. 存取
  // ============================================================
  const store = {
    get(k, d) {
      try {
        const v = (typeof GM_getValue === 'function') ? GM_getValue(k) : localStorage.getItem(k);
        return (v === undefined || v === null) ? d : v;
      } catch (e) { return d; }
    },
    set(k, v) {
      try { (typeof GM_setValue === 'function') ? GM_setValue(k, v) : localStorage.setItem(k, String(v)); }
      catch (e) { toast('保存失败：脚本存储写不进去（名单太长？可只留番号）'); }
    },
    del(k) {
      try { (typeof GM_deleteValue === 'function') ? GM_deleteValue(k) : localStorage.removeItem(k); } catch (e) {}
    },
  };

  function loadNames() {
    const n = parseInt(store.get(K.part, 0), 10) || 0;
    if (n > 0) {
      let s = '';
      for (let i = 0; i < n; i++) s += String(store.get(K.part + '.' + i, '') || '');
      return s;
    }
    return String(store.get(K.names, '') || '');
  }

  function saveNames(text) {
    text = String(text || '');
    if (text.length > CHUNK) {
      let i = 0;
      for (let p = 0; p < text.length; p += CHUNK, i++) store.set(K.part + '.' + i, text.slice(p, p + CHUNK));
      store.set(K.part, i);
      store.del(K.names);
    } else {
      store.set(K.names, text);
      store.set(K.part, 0);
      for (let i = 0; ; i++) {                       // 清掉上一次的分片，避免新旧混在一起
        if (store.get(K.part + '.' + i, null) === null) break;
        store.del(K.part + '.' + i);
      }
    }
  }

  let cfg = (function () {
    const raw = store.get(K.cfg, '');
    let o = {};
    try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
    delete o.badge; delete o.mode; delete o.marker; delete o.outline;   // 早期版本留下的设置项，现在没有对应功能了
    return Object.assign({}, DEFAULTS, o, { sites: Object.assign({}, DEFAULTS.sites, o.sites || {}) });
  })();

  function saveCfg() { store.set(K.cfg, JSON.stringify(cfg)); }

  function hostOk() {
    const v = cfg.sites[location.hostname];
    return v === undefined ? !!cfg.hostDefault : !!v;
  }

  // ============================================================
  // 2. 名单 → 比对索引
  // ============================================================
  // 番号形状：2-6 个字母 + 可选分隔符 + 1-5 位数字。允许 1 位数字是为了让名单里的 "SSIS-1"
  // 也能和页面上的 "SSIS-001" 对上（见 codeKeys）；结尾的 (?!\d) 保证不会把长数字截一段出来
  const CODE_SRC = '(?<![A-Za-z0-9])([A-Za-z]{2,6})[\\s._\\-]?(\\d{1,5})(?!\\d)';
  let codeRe;
  try { codeRe = new RegExp(CODE_SRC, 'g'); }
  catch (e) { codeRe = new RegExp('(^|[^A-Za-z0-9])([A-Za-z]{2,6})[\\s._\\-]?(\\d{1,5})(?!\\d)', 'g'); }
  const RE_HAS_GROUP1 = codeRe.source.indexOf('(?<!') >= 0 ? 1 : 2;   // 退化版里字母组是第 2 组

  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // 一行里的所有番号，归一化成 "SONE846" 这种键；同时补一个去前导零的键，让 SSIS-1 和 SSIS-001 相等
  function codeKeys(letters, digits) {
    const A = letters.toUpperCase();
    const out = [A + digits];
    const n = digits.replace(/^0+(?=\d)/, '');
    if (n !== digits) out.push(A + n);
    return out;
  }

  function eachCode(text, cb) {
    codeRe.lastIndex = 0;
    let m;
    while ((m = codeRe.exec(text))) {
      const letters = m[RE_HAS_GROUP1], digits = m[RE_HAS_GROUP1 + 1];
      const start = m.index + m[0].indexOf(letters);
      const end = m.index + m[0].length;
      if (cb(letters, digits, start, end) === false) break;
      if (codeRe.lastIndex === m.index) codeRe.lastIndex++;   // 空匹配保护
    }
  }

  let idx = null;   // { codes:Set, litRe:RegExp|null, pairs:Set, nLines, nCodes, overflow }

  function buildIndex(raw) {
    const codes = new Set();
    const litSet = new Set();
    let nLines = 0;

    for (const line0 of String(raw || '').split(/[\r\n]+/)) {
      const line = line0.trim();
      if (!line || line[0] === '#' || line[0] === ';') continue;
      nLines++;
      let got = false;
      eachCode(line, function (L, D) {
        got = true;
        codeKeys(L, D).forEach(function (k) { codes.add(k); });
      });
      if ((!got || cfg.keepLines) && line.length >= MIN_LITERAL) litSet.add(line);
    }

    // 长行优先：同一位置上「完整标题」比它的片段先命中
    let lits = Array.from(litSet).sort(function (a, b) { return b.length - a.length; });
    const overflow = Math.max(0, lits.length - MAX_LITERALS);
    lits = lits.slice(0, MAX_LITERALS);

    let litRe = null;
    const pairs = new Set();                     // 每条文本名单的头两个字，用来在跑大正则前先筛掉八成节点
    if (lits.length) {
      const src = lits.map(function (s) {
        return s.split(/[\s　]+/).filter(Boolean).map(escRe).join('[\\s　]+');
      }).join('|');
      try { litRe = new RegExp(src, cfg.ignoreCase ? 'gi' : 'g'); } catch (e) { litRe = null; }
      lits.forEach(function (s) { pairs.add(cfg.ignoreCase ? s.slice(0, 2).toLowerCase() : s.slice(0, 2)); });
    }

    idx = { codes: codes, litRe: litRe, pairs: pairs, nLines: nLines, nCodes: codes.size, overflow: overflow };
    return idx;
  }

  function hasCode(L, D) {
    const keys = codeKeys(L, D);
    for (let i = 0; i < keys.length; i++) if (idx.codes.has(keys[i])) return true;
    return false;
  }

  // 便宜的预筛：文本里连名单里任何一条的头两个字都没出现，就不值得跑那条大正则。
  // 之前只用首字符，可中文/日文标题的首字翻来覆去就那几十个，等于没筛
  function prefilterOk(text) {
    if (!idx.litRe || !idx.pairs.size) return false;
    const t = cfg.ignoreCase ? text.toLowerCase() : text;
    for (let i = 0; i + 1 < t.length; i++) if (idx.pairs.has(t.substr(i, 2))) return true;
    return false;
  }

  /** 一段文字里所有命中的区间，已排序并去掉重叠 */
  function findHits(text) {
    const out = [];
    if (cfg.codeMode && idx.codes.size) {
      eachCode(text, function (L, D, s, e) { if (hasCode(L, D)) out.push([s, e]); });
    }
    if (idx.litRe && prefilterOk(text)) {
      idx.litRe.lastIndex = 0;
      let m;
      while ((m = idx.litRe.exec(text))) {
        if (m[0].trim()) out.push([m.index, m.index + m[0].length]);
        if (idx.litRe.lastIndex === m.index) idx.litRe.lastIndex++;
      }
    }
    if (out.length < 2) return out;
    out.sort(function (a, b) { return a[0] - b[0] || b[1] - b[0] - (a[1] - a[0]); });
    const merged = [out[0]];
    for (let i = 1; i < out.length; i++) {
      const last = merged[merged.length - 1];
      if (out[i][0] < last[1]) { if (out[i][1] > last[1]) last[1] = out[i][1]; }   // 被包含或交叉就并掉
      else merged.push(out[i]);
    }
    return merged;
  }

  // ============================================================
  // 3. 高亮：只加区间，不动 DOM
  // ============================================================
  // 扫描是"接力式"的：结构游标和比对游标各自记住走到哪儿，一轮没扫完下一轮从断点继续。
  // 之前每轮都从头重扫，在这种几千个节点的页面上等于每轮都在同一个地方超时，
  // 结果列表区永远排不到，表现就是"面板说在扫、卡片却不涂色"。
  let hitCount = 0, bailed = false, backoff = DEBOUNCE, timer = null, t0 = 0;
  const outOfTime = () => (Date.now() - t0) > PASS_MS;
  const canHighlight = () => !!(window.CSS && CSS.highlights && typeof Highlight === 'function');

  const STRUCT_BUDGET = 4000;   // 一轮最多为结构遍历看多少个节点
  const MATCH_MS = 40;          // 一轮最多花多少毫秒跑匹配正则
  let wf = null;                // 跨轮次活着的 TreeWalker，别每次重建
  let queue = [], qi = 0, inQ = null;
  let pending = [], inPending = null;   // 文本改过、需要重算的节点（游标只往前走，光靠队列会漏掉改过的）
  let done = new WeakMap();     // 节点 → { t: 比对时用的文本, r: 区间数组 }，文本没变就不重跑正则
  let hl = null;                // 常驻 Highlight 对象，加/减区间都在它身上做

  function walker() { wf = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode: acceptNode }); }

  function markDirty(node) {
    if (!inPending) inPending = new WeakSet();
    if (inPending.has(node)) return;
    inPending.add(node); pending.push(node);
    kick();
  }

  function ensureHL() { if (!hl) { hl = new Highlight(); CSS.highlights.set(HLT, hl); } return hl; }

  function rangesOf(node, hits) {
    const out = [];
    for (let i = 0; i < hits.length; i++) {
      try {
        const r = document.createRange();
        r.setStart(node, hits[i][0]);
        r.setEnd(node, hits[i][1]);
        out.push(r);
      } catch (e) {}                                     // 节点正好被移走，丢掉这一个就行
    }
    return out;
  }

  // 整篇走完一遍时收尾：剔掉已经不在文档里的节点和它们的高亮，然后从头再走
  function endSweep() {
    const keep = [], set = new Set();
    for (let i = 0; i < queue.length; i++) if (queue[i].isConnected !== false) { keep.push(queue[i]); set.add(queue[i]); }
    queue = keep; inQ = set; qi = 0;
    const pk = [], ps = new WeakSet();
    for (let i = 0; i < pending.length; i++) if (pending[i].isConnected !== false && !ps.has(pending[i])) { pk.push(pending[i]); ps.add(pending[i]); }
    pending = pk; inPending = ps;
    if (hl) {
      hl.clear(); hitCount = 0;
      for (let i = 0; i < queue.length; i++) {
        const rec = done.get(queue[i]);
        if (rec && rec.r) { for (let j = 0; j < rec.r.length; j++) hl.add(rec.r[j]); hitCount += rec.r.length; }
      }
    }
    walker();
  }

  // 名单换了 / 设置换了：缓存的比对结果全都不作数，整个推倒
  function resetAll() {
    queue = []; qi = 0; inQ = new Set(); pending = []; inPending = new WeakSet(); done = new WeakMap(); wf = null; hitCount = 0;
    if (hl) hl.clear();
  }

  function acceptNode(node) {
    if (node.nodeType === 1) {
      const el = node;
      if (SKIP_TAGS[String(el.tagName).toUpperCase()]) return NodeFilter.FILTER_REJECT;
      if (el.id === UI_ID || (el.getAttribute && el.getAttribute(ATTR_UI) !== null)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
    const t = node.nodeValue;
    if (!t || t.length < 3 || !t.trim()) return NodeFilter.FILTER_SKIP;
    return NodeFilter.FILTER_ACCEPT;
  }

  /** 一轮扫描。force = 连"后台标签页不干活"这条也让路（从油猴菜单点开面板时用） */
  function scan(force) {
    if (!hostOk() || cfg.paused || !idx) return;
    if (!canHighlight()) { updateBadge(); return; }              // 浏览器不支持就不折腾
    if (document.hidden && !force) return;                       // 后台标签页不干活
    if (!document.body) return;
    if (!idx.codes.size && !idx.litRe) { resetAll(); updateBadge(); return; }   // 名单空着：清空高亮就走

    if (!wf) walker();
    if (!inQ) inQ = new Set();
    bailed = false;

    // ① 结构：从上次断的地方接着找文本节点。已经见过的节点顺手比一下文本变没变，
    //    变了就丢进 dirty —— 光靠游标往前扫会漏掉"原地改文字"的节点（SPA 改标题就是这种）
    t0 = Date.now();
    let guard = STRUCT_BUDGET, n;
    while (guard-- > 0) {
      n = wf.nextNode();
      if (!n) { endSweep(); break; }                             // 走到末尾，收尾后从头再来
      if (n.nodeType === 3) {
        if (!inQ.has(n)) { inQ.add(n); queue.push(n); }
        else { const rec = done.get(n); if (rec && rec.t !== n.nodeValue) markDirty(n); }
      }
      if ((guard & 255) === 0 && outOfTime()) { bailed = true; break; }
    }
    if (guard <= 0) bailed = true;

    // ② 比对：先处理刚改过文本的节点（用户改的那一下要立刻见效），再清结构队列。
    //    扫到哪儿高亮就出到哪儿，没算过或文本变过的才算
    const m0 = Date.now();
    let list = pending, i = 0;
    if (pending.length) { pending = []; inPending = new WeakSet(); }
    for (;;) {
      while (i < list.length) {
        const node = list[i++];
        const text = node.nodeValue;
        if (text && text.length > 2) {
          const rec = done.get(node);
          if (!rec || rec.t !== text) {
            const hits = findHits(text), r = hits.length ? rangesOf(node, hits) : null;
            done.set(node, { t: text, r: r });
            if (rec && rec.r) { if (hl) for (let j = 0; j < rec.r.length; j++) hl.remove(rec.r[j]); hitCount -= rec.r.length; }
            if (r) { const h = ensureHL(); for (let j = 0; j < r.length; j++) h.add(r[j]); hitCount += r.length; }
          }
        }
        if ((i & 31) === 0 && Date.now() - m0 > MATCH_MS) { bailed = true; break; }
      }
      if (list === queue) qi = i;                                // 结构队列的游标每轮都要写回，不然下一轮又从头比一遍
      if (bailed) { if (list === pending) pending = list.slice(i); break; }
      if (list === pending) { list = queue; i = qi; continue; }
      break;
    }
    if (hitCount < 0) hitCount = 0;
    backoff = bailed ? Math.min(DEBOUNCE_MAX, Math.round(backoff * 2)) : DEBOUNCE;   // 扫不完就退避，别追着页面硬扫
    updateBadge();
  }

  // 变动一攒就整轮重建；页面改得越凶，扫得越稀
  function kick() { clearTimeout(timer); timer = setTimeout(scan, backoff); }
  function fullScan(force) { clearTimeout(timer); scan(force); }

  // ============================================================
  // 4. 界面
  // ============================================================
  let ui = null, fab = null, stat = null, fileIn = null;
  let mask = null, mCount = null, mMore = null, mFilter = null, mBox = null;
  let listAll = [], shown = 0;
  const PAGE = 2000;                       // 名单查看一次铺多少条，上万条时不至于卡住

  const STYLE = `
#${UI_ID}{position:fixed;z-index:2147483647;right:0;bottom:0;font:13px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#eaeaea}
#${UI_ID} *{box-sizing:border-box}
#${UI_ID} .${NS}-fab{position:fixed;right:10px;bottom:10px;border:0;background:none;box-shadow:none;cursor:pointer;color:#ff5b52;font-size:15px;line-height:1;display:flex;align-items:center;justify-content:center;padding:2px 5px}
#${UI_ID} .${NS}-fab:hover{opacity:.7}
#${UI_ID} .${NS}-fab.off{color:#8a8c94}
#${UI_ID}.nofab .${NS}-fab{display:none}
#${UI_ID}.nofab .${NS}-panel{bottom:12px}
#${UI_ID} .${NS}-fab b{position:absolute;top:-2px;right:-4px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:#ff5b52;color:#fff;font-size:9px;line-height:14px;text-align:center}
#${UI_ID} .${NS}-panel{position:fixed;right:12px;bottom:48px;width:min(410px,calc(100vw - 24px));max-height:min(72vh,560px);display:none;flex-direction:column;background:#16171a;border:1px solid #2c2d33;border-radius:12px;box-shadow:0 10px 40px #000b;overflow:hidden}
#${UI_ID}.open .${NS}-panel{display:flex}
#${UI_ID} .${NS}-hd{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #2c2d33;background:#1b1c20}
#${UI_ID} .${NS}-hd strong{font-size:13px}
#${UI_ID} .${NS}-hd span{color:#8a8c94;font-size:11px;margin-right:auto}
#${UI_ID} .${NS}-x{border:0;background:0;color:#8a8c94;font-size:20px;line-height:1;cursor:pointer;padding:0 2px}
#${UI_ID} .${NS}-bd{padding:12px;overflow:auto;display:flex;flex-direction:column;gap:10px}
#${UI_ID} .${NS}-mask{position:fixed;inset:0;background:#000000b0;display:none;align-items:center;justify-content:center;padding:16px}
#${UI_ID} .${NS}-mask.on{display:flex}
#${UI_ID} .${NS}-modal{width:min(860px,100%);max-height:82vh;display:flex;flex-direction:column;background:#16171a;border:1px solid #2c2d33;border-radius:12px;overflow:hidden}
#${UI_ID} .${NS}-modal .${NS}-hd{flex:none}
#${UI_ID} .${NS}-mcount{font-size:11px}
#${UI_ID} .${NS}-mtools{padding:8px 12px;border-bottom:1px solid #2c2d33;flex:none}
#${UI_ID} .${NS}-mfilter{width:100%;background:#0f1013;border:1px solid #2c2d33;border-radius:6px;color:#e8e8ea;padding:5px 8px;font:12px/1.5 system-ui,sans-serif}
#${UI_ID} .${NS}-mlist{padding:10px 12px;overflow:auto;align-content:flex-start;text-align:left}
#${UI_ID} .${NS}-it{display:inline-block;margin:0 5px 4px 0;padding:1px 6px;background:#212228;border:1px solid #2c2d33;border-radius:4px;font:11.5px/1.7 ui-monospace,Consolas,monospace;color:#d8d9de;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:top}
#${UI_ID} .${NS}-row{display:flex;gap:6px;flex-wrap:wrap}
#${UI_ID} button{border:1px solid #2c2d33;background:#212227;color:#dcdce0;border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
#${UI_ID} button:hover{border-color:#4a4c55}
#${UI_ID} .${NS}-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;color:#c9cbd2;font-size:12px}
#${UI_ID} .${NS}-grid label{display:flex;align-items:center;gap:6px;min-width:0}
#${UI_ID} .${NS}-grid input[type=color]{width:26px;height:20px;padding:0;border:1px solid #2c2d33;background:0 0}
#${UI_ID} .${NS}-grid select{background:#0f1013;color:#e8e8ea;border:1px solid #2c2d33;border-radius:5px;padding:2px 4px;font-size:12px}
#${UI_ID} .${NS}-mmore{display:none;font-size:11px;padding:2px 8px}
#${UI_ID} .${NS}-stat{color:#9a9ca4;font-size:11.5px}
#${UI_ID} .${NS}-stat b{color:var(--jlq-c,#ff3b30)}
#${UI_ID} .${NS}-tip{color:#7c7e86;font-size:11px;margin:0}
#${UI_ID} .${NS}-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);background:#26272c;color:#eee;border-radius:8px;padding:8px 14px;font-size:12px;box-shadow:0 6px 20px #000a;opacity:0;transition:opacity .2s;pointer-events:none}
#${UI_ID} .${NS}-toast.on{opacity:1}
`;

  function injectStyle() {
    if (document.getElementById(NS + '-style')) return;
    const s = document.createElement('style');
    s.id = NS + '-style';
    s.textContent = STYLE;
    (document.head || document.documentElement).appendChild(s);
  }

  function buildUI() {
    if (ui) return;
    injectStyle();
    ui = document.createElement('div');
    ui.id = UI_ID;
    ui.setAttribute(ATTR_UI, '1');
    ui.innerHTML =
      '<button class="' + NS + '-fab" title="本地已有标记（Alt+Shift+L）">★<b>0</b></button>' +
      '<div class="' + NS + '-panel">' +
        '<div class="' + NS + '-hd"><strong>本地已有标记</strong><span>v1.13 · ' + location.hostname + '</span><button class="' + NS + '-x" type="button">×</button></div>' +
        '<div class="' + NS + '-bd">' +
          '<p class="' + NS + '-tip">一行一个视频名。含番号（SONE-846 / ssis001 / xxx@SONE-846-C.mp4）的行按番号比对，只认字母段＋数字段。<br>名单导入后存在脚本里，不用每次选文件；一次选多个文件会一起加进来。导入是**追加**，重复的行会自动跳过；想从零开始就先点「清空名单」再导入。</p>' +
          '<div class="' + NS + '-row">' +
            '<button type="button" data-act="import" title="追加导入：加到已有名单后面，重复的行自动跳过。想从零开始就先点「清空名单」">导入 txt</button>' +
            '<button type="button" data-act="list">查看名单</button>' +
            '<button type="button" data-act="export">导出 txt</button>' +
            '<button type="button" data-act="clear">清空名单</button>' +
          '</div>' +
          '<input type="file" accept=".txt,.list,.csv,text/plain" multiple hidden>' +
          '<div class="' + NS + '-stat"></div>' +
          '<div class="' + NS + '-grid">' +
            '<label><input type="checkbox" data-k="codeMode">识别番号</label>' +
            '<label><input type="checkbox" data-k="keepLines">整行也比对</label>' +
            '<label><input type="checkbox" data-k="ignoreCase">忽略大小写</label>' +
            '<label>底色<input type="color" data-k="color"></label>' +
            '<label><input type="checkbox" data-k="fab">右下角圆钮</label>' +
            '<label>本站<input type="checkbox" data-k="__host"></label>' +
            '<label>新域名默认<select data-k="hostDefault"><option value="1">全部启用</option><option value="0">全部关闭</option></select></label>' +
            '<label><button type="button" data-act="pause">暂停</button></label>' +
          '</div>' +
          '<p class="' + NS + '-tip">只做一件事：给命中的文字加浏览器原生高亮区间（CSS Custom Highlight API），不往页面里插任何节点，也不改一个字。需要 Chrome / Edge 105+、Safari 17.4+、Firefox 140+。<br>不想一直看到右下角那颗钮，可以在上面关掉，或从 Tampermonkey 菜单里选「隐藏右下角圆钮」——面板随时用 <b>Alt+Shift+L</b> 打开。菜单里另有暂停标记、重新扫描本页两条。</p>' +
        '</div>' +
      '</div>' +
      '<div class="' + NS + '-mask"><div class="' + NS + '-modal">' +
        '<div class="' + NS + '-hd"><strong>已导入的名单</strong><span class="' + NS + '-mcount"></span>' +
          '<button type="button" class="' + NS + '-mmore">再多显示一些</button>' +
          '<button type="button" class="' + NS + '-mx" title="关闭（Esc）">×</button></div>' +
        '<div class="' + NS + '-mtools"><input type="search" class="' + NS + '-mfilter" placeholder="筛一下，比如 846 / SONE / 2025"></div>' +
        '<div class="' + NS + '-mlist"></div>' +
      '</div></div>' +
      '<div class="' + NS + '-toast"></div>';
    (document.body || document.documentElement).appendChild(ui);

    fab = ui.querySelector('.' + NS + '-fab');
    stat = ui.querySelector('.' + NS + '-stat');
    fileIn = ui.querySelector('input[type=file]');
    mask = ui.querySelector('.' + NS + '-mask');
    mCount = ui.querySelector('.' + NS + '-mcount');
    mMore = ui.querySelector('.' + NS + '-mmore');
    mFilter = ui.querySelector('.' + NS + '-mfilter');
    mBox = ui.querySelector('.' + NS + '-mlist');

    fab.addEventListener('click', togglePanel);
    ui.querySelector('.' + NS + '-x').addEventListener('click', function () { ui.classList.remove('open'); });
    ui.querySelectorAll('[data-act]').forEach(bindAct);
    ui.querySelectorAll('[data-k]').forEach(function (el) {
      const k = el.dataset.k;
      if (k === '__host') el.checked = hostOk();
      else if (k === 'hostDefault') el.value = cfg.hostDefault ? '1' : '0';
      else if (el.type === 'checkbox') el.checked = !!cfg[k];
      else el.value = cfg[k];
      el.addEventListener('change', function () {
        if (k === '__host') cfg.sites[location.hostname] = el.checked;
        else if (k === 'hostDefault') cfg.hostDefault = el.value === '1';
        else if (el.type === 'checkbox') cfg[k] = el.checked;
        else cfg[k] = el.value;
        saveCfg();
        if (k === 'fab') menuFab();          // 面板里改的，菜单标题也要跟上
        applyCfg();
      });
    });

    fileIn.addEventListener('change', function () {
      const list = Array.prototype.slice.call(fileIn.files || []);   // 先拷出来，下面清空 value 会让 FileList 失效
      fileIn.value = '';
      readFile(list);
    });

    // 名单弹窗：点蒙层空白处关，× 关，Esc 关
    mask.addEventListener('click', function (e) { if (e.target === mask) closeList(); });
    mask.querySelector('.' + NS + '-mx').addEventListener('click', closeList);
    mMore.addEventListener('click', function () { shown += PAGE; renderList(); });
    mFilter.addEventListener('input', function () { shown = PAGE; renderList(); });
  }

  // ---------------- 名单查看 ----------------
  // 名单可能有上万条，所以一次只铺 PAGE 条，需要再点一下"再多显示一些"；
  // 每条是一个 inline-block 小块，密集排布，一条一行太浪费地方也不好扫
  function parseLines(text) {
    const out = [];
    String(text || '').split(/[\r\n]+/).forEach(function (line) {
      const t = line.trim();
      if (t && t[0] !== '#' && t[0] !== ';') out.push(t);
    });
    return out;
  }

  function openList() {
    listAll = parseLines(loadNames());
    mFilter.value = '';
    shown = PAGE;
    renderList();
    mask.classList.add('on');
  }

  function closeList() { mask.classList.remove('on'); mBox.textContent = ''; }

  function renderList() {
    const q = mFilter.value.trim().toLowerCase();
    const rows = q ? listAll.filter(function (s) { return s.toLowerCase().indexOf(q) >= 0; }) : listAll;
    const n = Math.min(shown, rows.length);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      const s = document.createElement('span');
      s.className = NS + '-it';
      s.textContent = rows[i];                      // 走 textContent，名单里有 <script> 之类的也不会被执行
      frag.appendChild(s);
    }
    mBox.textContent = '';
    mBox.appendChild(frag);
    mCount.textContent = '共 ' + rows.length + ' 条' + (n < rows.length ? '，已显示 ' + n + ' 条' : '');
    mMore.style.display = n < rows.length ? '' : 'none';
  }

  function bindAct(btn) {
    btn.addEventListener('click', function () {
      const act = btn.dataset.act;
      if (act === 'import') fileIn.click();
      else if (act === 'list') openList();
      else if (act === 'export') exportTxt();
      else if (act === 'clear') { if (confirm('清空本地名单？（只清脚本里存的副本，不动你的 txt 文件）')) commit('', 'replace'); }
      else if (act === 'pause') setPaused(!cfg.paused);
    });
    if (btn.dataset.act === 'pause') btn.textContent = cfg.paused ? '继续' : '暂停';
  }

  function togglePanel() {
    if (!ui) buildUI();
    ui.classList.toggle('open');
    if (ui.classList.contains('open')) render();
  }

  function setPaused(on) {
    cfg.paused = !!on;
    saveCfg();
    if (ui) {
      const b = ui.querySelector('[data-act="pause"]');
      if (b) b.textContent = cfg.paused ? '继续' : '暂停';
    }
    menuPause();                       // 油猴菜单里的标题也跟着改，两边状态不打架
    applyCfg();
  }

  function applyCfg() {
    document.documentElement.style.setProperty('--jlq-c', markColor());
    paintHighlightStyle();
    if (fab) fab.classList.toggle('off', !!cfg.paused || !hostOk() || !canHighlight());
    if (ui) ui.classList.toggle('nofab', !cfg.fab);
    fullScan();
  }

  // 右下角圆钮的显隐。隐藏后只能靠 Alt+Shift+L 或油猴菜单开面板，所以一定要把这句话说明白
  function showFab(on) {
    cfg.fab = !!on;
    saveCfg();
    if (ui) ui.classList.toggle('nofab', !cfg.fab);
    menuFab();
    if (!cfg.fab) toast('圆钮已隐藏：要开面板按 Alt+Shift+L，或在这里选「显示右下角圆钮」');
  }

  // 颜色可能被手改坏（设置是从存储里读的），统一在这儿挡一道，别让坏值把样式串整个弄废
  function markColor() { return /^#[0-9a-fA-F]{6}$/.test(cfg.color) ? cfg.color : '#ffd9d6'; }

  // ::highlight() 里 var() 不一定解析得了，所以颜色写成字面值单独放一个 style，改颜色时只换它。
  // 只写 background-color：outline / border / box-shadow 都在这条规则里被浏览器丢掉，
  // text-decoration 上下线 + text-shadow 描字实测糊字，所以描边这条路整个放弃了
  function paintHighlightStyle() {
    let s = document.getElementById(NS + '-dyn');
    if (!s) {
      s = document.createElement('style');
      s.id = NS + '-dyn';
      (document.head || document.documentElement).appendChild(s);
    }
    s.textContent = '::highlight(' + HLT + '){background-color:' + markColor() + '}';
  }

  function render() {                   // 打开面板时补扫一轮，顺手把统计那行写出来
    scan(true);
    updateBadge();
  }

  let lastFab = -1, lastStat = '', lastEmpty = null;      // 每轮都会调这里，没变就别动 DOM
  function updateBadge() {
    if (!fab) return;
    const empty = !idx || !idx.nLines;              // 还没导入名单：钮上显示 !，不弹面板
    if (hitCount !== lastFab || empty !== lastEmpty) {
      lastFab = hitCount; lastEmpty = empty;
      fab.querySelector('b').textContent = empty ? '!' : String(hitCount || 0);
      fab.title = empty ? '还没导入名单：点开面板点「导入 txt」'
                        : '名单 ' + idx.nLines + ' 条 / 番号 ' + idx.nCodes + ' 个 · 本页命中 ' + hitCount + ' 处';
    }
    if (!ui || !ui.classList.contains('open')) return;   // 面板没开着，那串统计文字不用拼
    let s = '名单 <b>' + (idx ? idx.nLines : 0) + '</b> 条 · 番号 <b>' + (idx ? idx.nCodes : 0) + '</b> 个 · 本页命中 <b>' + hitCount + '</b> 处';
    if (!canHighlight()) s += ' · <b>这浏览器不支持高亮 API，标记不会生效</b>';
    else if (!hostOk()) s += ' · <b>本站已关闭</b>';
    else if (cfg.paused) s += ' · <b>已暂停</b>';
    if (bailed) s += ' · 页面较大，已扫到 <b>' + (queue.length ? Math.round(qi * 100 / queue.length) : 100) + '%</b>，' + Math.round(backoff / 100) / 10 + ' 秒后接着扫';
    if (idx && idx.overflow) s += '（整行比对超出 ' + idx.overflow + ' 条未参与）';
    if (s !== lastStat) { lastStat = s; stat.innerHTML = s; }
  }

  let toastEl = null, toastTimer = null;
  function toast(msg) {
    // 面板没建起来（页面太怪、CSP、body 还没出来）也要把话说出来，不能自己先崩
    if (!ui) { try { console.warn('[本地已有标记] ' + msg); } catch (e) {} return; }
    toastEl = toastEl || ui.querySelector('.' + NS + '-toast');
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, 2600);
  }

  // ============================================================
  // 5. 文件读写
  // ============================================================
  function decodeFile(buf) {
    const u8 = new Uint8Array(buf);
    let s = null;
    try { s = new TextDecoder('utf-8', { fatal: true }).decode(u8); }         // 先按 UTF-8 严格试
    catch (e) {
      try { s = new TextDecoder('gbk').decode(u8); }                          // 失败就按 GBK（国内 txt 常见）
      catch (e2) { s = new TextDecoder('utf-8').decode(u8); }                 // 再不行就宽容解码，坏字符变替换符
    }
    return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;                       // 去掉记事本存的 BOM
  }

  async function readFile(files) {
    files = Array.prototype.slice.call(files || []);
    if (!files.length) return;
    const parts = [];
    for (let i = 0; i < files.length; i++) {
      try {
        parts.push(decodeFile(await files[i].arrayBuffer()).replace(/\r\n?/g, '\n'));
      } catch (e) { toast('读取 ' + files[i].name + ' 失败：' + e.message); }
    }
    commit(parts.join('\n'));
  }

  /** 默认 merge = 往已有名单后面追加，重复的行跳过；只有「清空名单」走 replace 整个换掉。
   *  这样"手上有好几份清单，一份一份加进来"是安全的，不会一不小心把之前的冲掉 */
  function commit(text, mode) {
    let next = String(text || ''), fresh = 0;
    if (mode !== 'replace') {
      const before = loadNames();
      const seen = new Set();
      before.split('\n').forEach(function (s) { const t = s.trim(); if (t && t[0] !== '#' && t[0] !== ';') seen.add(t); });
      const add = [];
      next.split('\n').forEach(function (line) {
        const t = line.trim();
        if (!t || t[0] === '#' || t[0] === ';' || seen.has(t)) return;
        seen.add(t); add.push(t);
      });
      fresh = add.length;
      next = before.replace(/\n+$/, '') + (add.length ? '\n' + add.join('\n') : '');
    }
    saveNames(next);
    buildIndex(next);
    resetAll();                     // 比对结果缓存是按旧名单算的，全都不作数了
    fullScan();
    const n = idx.nLines;
    toast(mode === 'replace' ? (n ? '名单已清空后重建：' + n + ' 条' : '名单已清空')
          : fresh ? '新增 ' + fresh + ' 条，合计 ' + n + ' 条，本页命中 ' + hitCount + ' 处'
                  : '没有新条目，名单还是 ' + n + ' 条');
    return fresh;
  }

  function exportTxt() {
    const blob = new Blob([loadNames()], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'local-videos.txt';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }

  // ============================================================
  // 6. 油猴菜单命令：点浏览器工具栏的插件图标就能看到，不用非得找右下角那颗圆钮
  // ============================================================
  const MENU = { fab: 'jlq-fab', pause: 'jlq-pause', rescan: 'jlq-rescan' };

  function menuAdd(id, label, hint, fn) {
    if (typeof GM_registerMenuCommand !== 'function') return;
    // 先注销再注册，标题才能跟着状态变（暂停／继续）；老版本油猴不认第三个参数，退一层试试
    if (typeof GM_unregisterMenuCommand === 'function') { try { GM_unregisterMenuCommand(id); } catch (e) {} }
    try { GM_registerMenuCommand(label, fn, { id: id, title: hint }); }
    catch (e) { try { GM_registerMenuCommand(label, fn); } catch (e2) {} }
  }

  function menuPause() {
    menuAdd(MENU.pause, cfg.paused ? '继续标记（当前已暂停）' : '暂停标记',
      '暂停后不扫描也不上色，名单和设置都原样留着', function () { setPaused(!cfg.paused); });
  }

  function menuFab() {
    menuAdd(MENU.fab, cfg.fab ? '隐藏右下角圆钮' : '显示右下角圆钮', '只管圆钮显不显示，面板仍可用 Alt+Shift+L 打开',
      function () { showFab(!cfg.fab); });
  }

  function setupMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;      // 没有这个 API 的环境就直接跳过
    if (typeof GM_unregisterMenuCommand === 'function') { try { GM_unregisterMenuCommand('jlq-panel'); } catch (e) {} }   // 上一版那条，别留在菜单里
    menuFab();
    menuPause();
    menuAdd(MENU.rescan, '重新扫描本页', '页面结构变了、觉得漏标了就用它，立刻整轮重扫', function () {
      fullScan(true);
      toast('已重新扫描：本页命中 ' + hitCount + ' 处');
    });
  }

  // ============================================================
  // 7. 启动
  // ============================================================
  function startObserver() {
    if (!window.MutationObserver) { setInterval(kick, 2500); return; }
    const mo = new MutationObserver(function (recs) {
      if (cfg.paused || !hostOk()) return;
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        if (r.target && (r.target.id === UI_ID || (r.target.closest && r.target.closest('#' + UI_ID)))) continue;   // 面板自己的变动不用管
        if (r.type === 'characterData' && r.target && r.target.nodeType === 3) markDirty(r.target);              // 只改了文字，标脏就够
        kick();
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) kick(); });   // 回到前台立刻补扫一次
  }

  buildIndex(loadNames());
  buildUI();
  applyCfg();
  startObserver();
  setupMenu();

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && mask && mask.classList.contains('on')) { closeList(); return; }
    if (e.altKey && e.shiftKey && (e.key === 'L' || e.key === 'l')) togglePanel();
  });

  // 注意：这里不要"没名单就自动弹面板"。没导入的话每次刷新都弹一次，比没有提示还烦人。
  // 空名单的提示改成圆钮上那个小红点显示感叹号，安静但看得见。
  if (!canHighlight() && ui) fab.classList.add('off');

  // 排查用：控制台里 jlq.stat()、jlq.test('自制@SONE-846_restored-LTX.mp4')、jlq.scan()
  try {
    window.jlq = {
      cfg: cfg,
      scan: fullScan,
      stat: function () { return { lines: idx.nLines, codes: idx.nCodes, hits: hitCount, hostOk: hostOk(), supported: canHighlight(), backoff: backoff, bailed: bailed, nodes: queue.length, prog: queue.length ? Math.round(qi * 100 / queue.length) : 100 }; },
      test: function (s) { return findHits(String(s)).map(function (r) { return [r[0], r[1], String(s).slice(r[0], r[1])]; }); },
      load: function (text) { buildIndex(String(text)); resetAll(); fullScan(); return idx.nLines; },
    };
  } catch (e) {}
})();
