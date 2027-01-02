import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kts-ui-test-'));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

try {
  // ---- Part 1: 补丁脚本测试（隔离临时目录） ----
  const fakeDist = path.join(tmp, 'desktop-dist');
  fs.mkdirSync(fakeDist);
  const { stripPatch, desktopDistPath } = await import('./patch-lib.mjs');
  const cleanBoot = stripPatch(fs.readFileSync(path.join(desktopDistPath(), 'boot.js'), 'utf8'));
  fs.writeFileSync(path.join(fakeDist, 'boot.js'), cleanBoot, 'utf8');
  const env = { ...process.env, KIMI_DESKTOP_DIST: fakeDist, KIMI_USAGE_UI_BACKUP: path.join(tmp, 'backup') };
  const origHash = sha(path.join(fakeDist, 'boot.js'));

  execFileSync(process.execPath, [path.join(root, 'apply.mjs')], { env, stdio: 'pipe' });
  const afterApply1 = fs.readFileSync(path.join(fakeDist, 'boot.js'), 'utf8');
  assert.equal((afterApply1.match(/KIMI_USAGE_UI_PATCH_START/g) || []).length, 1);
  execFileSync(process.execPath, [path.join(root, 'apply.mjs')], { env, stdio: 'pipe' });
  const afterApply2 = fs.readFileSync(path.join(fakeDist, 'boot.js'), 'utf8');
  assert.equal((afterApply2.match(/KIMI_USAGE_UI_PATCH_START/g) || []).length, 1, '重复 apply 应幂等');
  assert.equal(fs.readFileSync(path.join(tmp, 'backup', 'boot.js'), 'utf8').includes('KIMI_USAGE_UI_PATCH_START'), false, '备份必须保持原版');
  execFileSync(process.execPath, [path.join(root, 'restore.mjs')], { env, stdio: 'pipe' });
  assert.equal(sha(path.join(fakeDist, 'boot.js')), origHash, 'restore 后 SHA256 必须与原版完全一致');
  console.log('PASS 1: apply 幂等 + 原版备份不被覆盖 + restore 哈希 100% 还原');

  // ---- Part 2: 浏览器沙箱测试 injected.js ----
  class El {
    constructor(tag) {
      this.tagName = (tag || 'div').toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = {};
      this.className = '';
      this._text = '';
      this.innerHTML = '';
      this.listeners = {};
      this.style = {};
      this.offsetHeight = 260;
      const self = this;
      this.classList = { contains: (c) => self.className.split(/\s+/).includes(c) };
    }
    get textContent() { return this._text || this.innerHTML.replace(/<[^>]+>/g, ''); }
    set textContent(v) { this._text = String(v); this.innerHTML = ''; this.children = []; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i > 0 ? this.parentElement.children[i - 1] : null;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] !== undefined ? this.attributes[k] : null; }
    appendChild(c) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.push(c); return c; }
    insertBefore(c, ref) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentElement = null; }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    contains(el) { let p = el; while (p) { if (p === this) return true; p = p.parentElement; } return false; }
    getBoundingClientRect() { return { left: 100, right: 460, top: 180, bottom: 220 }; }
    closest(sel) { let p = this.parentElement; while (p) { if (matchSel(p, sel)) return p; p = p.parentElement; } return null; }
    querySelectorAll(sel) { const out = []; walk(this, (n) => { if (n !== this && matchSel(n, sel)) out.push(n); }); return out; }
    querySelector(sel) {
      if (sel.startsWith(':scope > .')) {
        const cls = sel.slice(10);
        return this.children.find((c) => c.classList.contains(cls)) || null;
      }
      return this.querySelectorAll(sel)[0] || null;
    }
  }
  function matchSel(el, sel) {
    if (el.tagName === undefined) return false;
    if (sel === 'textarea') return el.tagName === 'TEXTAREA';
    if (sel === '.se.on[data-session-id]') return el.classList.contains('se') && el.classList.contains('on') && el.getAttribute('data-session-id') !== null;
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    if (sel === '[data-turn-id]') return el.getAttribute('data-turn-id') !== null;
    if (sel === '.se.on[data-session-id]') return el.classList.contains('se') && el.classList.contains('on') && el.getAttribute('data-session-id') !== null;
    return false;
  }
  function walk(node, fn) { fn(node); for (const c of node.children || []) walk(c, fn); }

  const docListeners = {};
  const document = {
    readyState: 'complete',
    documentElement: new El('html'),
    head: new El('head'),
    body: new El('body'),
    createElement: (tag) => new El(tag),
    addEventListener(type, fn) { (docListeners[type] ||= new Set()).add(fn); },
    removeEventListener(type, fn) { if (docListeners[type]) docListeners[type].delete(fn); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
  };

  class FakeWS {
    constructor() { this.ls = []; }
    addEventListener(t, fn) { if (t === 'message') this.ls.push(fn); }
    emit(data) { for (const fn of this.ls) fn({ data: JSON.stringify(data) }); }
  }
  const store = {};
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
  let fetchHandler = null;
  const fetchCalls = [];
  const fetchStub = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    fetchCalls.push({ url, init });
    if (fetchHandler) { const r = fetchHandler(url, init); if (r) return r; }
    return Promise.resolve({ headers: { get: () => '' } });
  };
  const win = {
    WebSocket: FakeWS, localStorage, innerWidth: 1400, innerHeight: 900,
    location: { protocol: 'app:', origin: 'null', search: '?kimi_desktop=1&kimi_origin=' + encodeURIComponent('http://127.0.0.1:26673'), href: 'app://renderer/index.html?kimi_desktop=1' },
    fetch: fetchStub,
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id), setInterval: () => 1,
    MutationObserver: class { constructor() {} observe() {} },
  };
  const ctx = vm.createContext({ ...win, window: win, document, localStorage, MutationObserver: win.MutationObserver, console, URL, URLSearchParams });
  vm.runInContext(fs.readFileSync(path.join(root, 'injected.js'), 'utf8'), ctx);
  assert.ok(win.__ktsUiLoaded, '脚本顶层执行应成功');

  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  const t0El = new El('div'); t0El.className = 'a-msg turn-anchor'; t0El.setAttribute('data-turn-id', '09c9aab0-603a-4752-9477-66aee8497597:0');
  const t1El = new El('div'); t1El.className = 'a-msg turn-anchor'; t1El.setAttribute('data-turn-id', '4eb300e8-d759-467a-8c76-6ca5a205de96:0');
  document.body.appendChild(t0El); document.body.appendChild(t1El);
  const composerWrap = new El('div');
  composerWrap.className = 'composer';
  const composerCard = new El('div');
  composerCard.className = 'composer-card';
  composerWrap.appendChild(composerCard); document.body.appendChild(composerWrap);
  const underlyingBtn = new El('button'); underlyingBtn.className = 'real-btn';
  document.body.appendChild(underlyingBtn);
  let underlyingClicked = 0;
  underlyingBtn.addEventListener('click', () => { underlyingClicked++; });

  const ws = new win.WebSocket('ws://test');
  ws.emit({
    session_id: 'session_A',
    turns: [{
      id: 'msg_aaa', turn_id: 0, ordinal: 1, turn_number: 1,
      started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:00:20.000Z', status: 'ended',
      usage: { input_other: 300, input_cache_read: 3000, input_cache_creation: 0, output: 150 },
      steps: [
        { index: 1, started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:00:05.000Z', usage: { input_other: 100, input_cache_read: 1000, input_cache_creation: 0, output: 50 } },
        { index: 2, started_at: '2026-01-01T00:00:05.000Z', ended_at: '2026-01-01T00:00:13.000Z', usage: { input_other: 200, input_cache_read: 2000, input_cache_creation: 0, output: 100 } },
      ],
      items: [
        { kind: 'tool', id: '09c9aab0-603a-4752-9477-66aee8497597', started_at: '2026-01-01T00:00:13.000Z', ended_at: '2026-01-01T00:00:16.000Z' },
      ],
    }],
  });
  const stepEv = (step, io, cr, out, ft, st) => ({ session_id: 'session_A', turn_id: 1, step, usage: { input_other: io, input_cache_read: cr, input_cache_creation: 0, output: out }, timing: { first_token_ms: ft, stream_ms: st } });
  ws.emit(stepEv(1, 50, 0, 20, 1000, 2000));
  ws.emit(stepEv(1, 50, 0, 20, 1000, 2000));
  ws.emit(stepEv(2, 30, 100, 30, 2000, 3000));
  ws.emit({ session_id: 'session_A', type: 'context', context_tokens: 75000, max_context_tokens: 100000 });
  await new Promise((r) => setTimeout(r, 900));
  if (win.__ktsLastError) console.error('渲染错误:', win.__ktsLastError);

  const pills = document.body.querySelectorAll('.kts-pill');
  assert.equal(pills.length, 2, `应只有2个胶囊, 实际 ${pills.length}`);
  assert.ok(pills[0].textContent.includes('用量 3.5k tok') && pills[0].textContent.includes('用时 20秒') && pills[0].textContent.includes('命中 90.91%'));
  assert.ok(pills[1].textContent.includes('用量 230 tok'));
  const bar = document.querySelector('.kts-statusbar');
  assert.ok(bar && bar.innerHTML.includes('2 轮 4 步 · 10 tok/s') && bar.innerHTML.includes('3.7k tok · 缓存命中 89.08%'));
  assert.equal(bar.parentElement, composerWrap, '状态条应挂在 .composer 容器内');
  assert.equal(composerWrap.children.indexOf(bar), composerWrap.children.indexOf(composerCard) + 1, '状态条应紧跟 .composer-card 之后');
  assert.ok(!bar.style.position, '流式挂载时不应残留 fixed 内联样式');
  assert.ok(!bar.style.bottom && !bar.style.right, '流式挂载时不应残留定位内联样式');
  const diagKey = Object.keys(store).find((k) => k.startsWith('kts-diag-'));
  assert.ok(diagKey, '应写入按会话保存的诊断');
  const diag = JSON.parse(store[diagKey]);
  assert.equal(diag.matchedByUuid, 1, 'turn0 应通过 UUID 精确映射: ' + JSON.stringify(diag));
  assert.equal(diag.matchedByOrder, 1, 'turn1 无 uuid 应走顺序兜底');
  console.log('PASS 2: 统计计算正确，UUID 精确映射 + 顺序兜底命中');

  // 打开/关闭弹窗 + 防遮挡压力测试
  const fireDocPointerDown = (target) => {
    const set = docListeners.pointerdown ? Array.from(docListeners.pointerdown) : [];
    for (const fn of set) fn({ target });
  };
  for (let round = 0; round < 20; round++) {
    pills[0].listeners.click[0].call(pills[0], { stopPropagation() {} });
    let cards = document.body.querySelectorAll('.kts-card');
    assert.equal(cards.length, 1, `第${round + 1}次打开应有1张卡片`);
    assert.equal(document.body.querySelectorAll('.kts-overlay').length, 0, '不允许出现全屏overlay元素');
    // 点卡片内部：不应关闭
    const inner = new El('span'); cards[0].appendChild(inner);
    fireDocPointerDown(inner);
    assert.equal(document.body.querySelectorAll('.kts-card').length, 1, '点卡片内部不应关闭');
    // 点外部：应关闭并摘除监听
    fireDocPointerDown(underlyingBtn);
    assert.equal(document.body.querySelectorAll('.kts-card').length, 0, `第${round + 1}次点外部应关闭`);
    assert.equal(docListeners.pointerdown ? docListeners.pointerdown.size : 0, 0, '关闭后必须摘除 document pointerdown 监听');
    underlyingBtn.listeners.click[0]();
    assert.equal(underlyingClicked, round + 1, '底层按钮点击必须正常');
  }
  console.log('PASS 3: 弹窗开关20次压力测试通过：无 overlay 残留、监听器全部摘除、底层按钮点击正常');

  // 弹窗内容断言
  pills[0].listeners.click[0].call(pills[0], { stopPropagation() {} });
  let cards = document.body.querySelectorAll('.kts-card');
  assert.ok(cards[0].innerHTML.includes('本轮性能与用量概况') && cards[0].innerHTML.includes('3,450 tok') && cards[0].innerHTML.includes('3,300 tok'));
  // 用关闭按钮 × 关闭
  const closeBtn = new El('span'); closeBtn.className = 'kts-close';
  cards[0].listeners.click[0]({ stopPropagation() {}, target: closeBtn });
  assert.equal(document.body.querySelectorAll('.kts-card').length, 0, '点 × 应关闭卡片');
  assert.equal(docListeners.pointerdown ? docListeners.pointerdown.size : 0, 0, '点 × 关闭后监听器应摘除');

  bar.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'sess'); c.parentElement = bar; return c; })() });
  cards = document.body.querySelectorAll('.kts-card');
  assert.ok(cards[0].innerHTML.includes('会话统计') && cards[0].innerHTML.includes('21秒') && cards[0].innerHTML.includes('1.5秒') && cards[0].innerHTML.includes('10 tok/s'));
  fireDocPointerDown(underlyingBtn);
  bar.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'tok'); c.parentElement = bar; return c; })() });
  cards = document.body.querySelectorAll('.kts-card');
  assert.ok(cards[0].innerHTML.includes('3,680 tok') && cards[0].innerHTML.includes('89.08%') && cards[0].innerHTML.includes('380 tok') && cards[0].innerHTML.includes('3,100 tok') && cards[0].innerHTML.includes('200 tok'));
  fireDocPointerDown(underlyingBtn);
  assert.equal(document.body.querySelectorAll('.kts-card').length, 0);
  console.log('PASS 4: 单轮弹窗、会话统计弹窗、Token 用量弹窗内容与关闭行为全部正确');

  // PASS 5: 新一轮 DOM 先出现、usage 数据未到，不能把上一轮数据挂到新容器
  const t2El = new El('div'); t2El.className = 'a-msg turn-anchor'; t2El.setAttribute('data-turn-id', 'aaaaaaaa-1111-2222-3333-444444444444:0');
  document.body.appendChild(t2El);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(t2El.querySelectorAll('.kts-pill').length, 0, '新轮数据未到前不应出现胶囊');
  assert.equal(document.body.querySelectorAll('.kts-pill').length, 2, '已有轮次的胶囊应保持不变');
  ws.emit({ session_id: 'session_A', turn_id: 2, step: 1, usage: { input_other: 10, input_cache_read: 20, input_cache_creation: 0, output: 5 } });
  await new Promise((r) => setTimeout(r, 900));
  const t2Pills = t2El.querySelectorAll('.kts-pill');
  assert.equal(t2Pills.length, 1, '新轮数据到达后应出现1个胶囊');
  assert.ok(t2Pills[0].textContent.includes('用量 35 tok'), '新胶囊应显示新轮用量 35 tok，实际: ' + t2Pills[0].textContent);
  assert.ok(!t2Pills[0].textContent.includes('230'), '新胶囊不能显示上一轮的 230 tok');
  console.log('PASS 5: 新一轮开始时不再显示上一轮用量，数据到达后显示新轮正确用量');

  // PASS 6: 切换会话以侧边栏 .se.on[data-session-id] 为准，旧会话胶囊清理、新会话胶囊/状态条正确
  const rowA = new El('div'); rowA.className = 'se on'; rowA.setAttribute('data-session-id', 'session_A');
  const rowB = new El('div'); rowB.className = 'se'; rowB.setAttribute('data-session-id', 'session_B');
  document.body.appendChild(rowA); document.body.appendChild(rowB);
  ws.emit({
    session_id: 'session_B',
    turns: [{
      id: 'msg_bbb', turn_id: 0, ordinal: 1, turn_number: 1,
      started_at: '2026-01-02T00:00:00.000Z', ended_at: '2026-01-02T00:00:10.000Z', status: 'ended',
      usage: { input_other: 100, input_cache_read: 900, input_cache_creation: 0, output: 50 },
      steps: [{ index: 1, started_at: '2026-01-02T00:00:00.000Z', ended_at: '2026-01-02T00:00:10.000Z', usage: { input_other: 100, input_cache_read: 900, input_cache_creation: 0, output: 50 } }],
      items: [{ kind: 'tool', id: 'bbbbbbbb-1111-2222-3333-444444444444', started_at: '2026-01-02T00:00:05.000Z', ended_at: '2026-01-02T00:00:08.000Z' }],
    }],
  });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(document.body.querySelectorAll('.kts-pill').length, 3, '后台会话数据不应顶替当前会话');
  assert.ok(document.querySelector('.kts-statusbar').innerHTML.includes('3.7k tok'), '状态条仍应是当前会话 session_A 的数值');

  rowA.className = 'se'; rowB.className = 'se on';
  const tB0El = new El('div'); tB0El.className = 'a-msg turn-anchor'; tB0El.setAttribute('data-turn-id', 'bbbbbbbb-1111-2222-3333-444444444444:0');
  document.body.appendChild(tB0El);
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));
  const pillsB = document.body.querySelectorAll('.kts-pill');
  assert.equal(pillsB.length, 1, `切换后只应保留 session_B 的胶囊, 实际 ${pillsB.length}`);
  assert.equal(tB0El.querySelectorAll('.kts-pill').length, 1, 'session_B 的轮次容器应挂上胶囊');
  assert.ok(pillsB[0].textContent.includes('1.1k tok') && pillsB[0].textContent.includes('命中 90.00%'), 'session_B 胶囊数值错误: ' + pillsB[0].textContent);
  assert.ok(document.querySelector('.kts-statusbar').innerHTML.includes('1 轮 1 步') && document.querySelector('.kts-statusbar').innerHTML.includes('1.1k tok'), '状态条应切换为 session_B 的数值');
  const diagB = JSON.parse(store['kts-diag-' + 'session_B'.slice(0, 12)]);
  assert.equal(diagB.sessionId, 'session_B', '诊断应记录当前会话');
  assert.equal(diagB.domActive, 'session_B', '诊断应记录侧边栏当前会话');

  rowA.className = 'se on'; rowB.className = 'se';
  tB0El.remove();
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));
  const pillsA2 = document.body.querySelectorAll('.kts-pill');
  assert.equal(pillsA2.length, 3, `切回 session_A 应恢复3个胶囊, 实际 ${pillsA2.length}`);
  assert.equal(t0El.querySelectorAll('.kts-pill').length, 1, '切回后 session_A 轮次容器应重新挂上胶囊');
  assert.ok(document.querySelector('.kts-statusbar').innerHTML.includes('3.7k tok'), '切回后状态条应恢复 session_A 的数值');
  console.log('PASS 6: 反复切换会话时按侧边栏当前会话渲染，旧胶囊清理、新胶囊与状态条均正确');

  // PASS 7: 同一轮多个 turn（continuation 链）聚合成一个胶囊，时间显示整轮结束时刻
  const t3El = new El('div'); t3El.className = 'a-msg turn-anchor';
  t3El.setAttribute('data-turn-id', 'cccccccc-1111-2222-3333-444444444444:0');
  document.body.appendChild(t3El);
  const rUsage = (io, cr, out) => ({ input_other: io, input_cache_read: cr, input_cache_creation: 0, output: out });
  ws.emit({
    session_id: 'session_A',
    turns: [
      {
        turn_id: 't_round_1', id: 'msg_cccc', ordinal: 10, turn_number: 10,
        started_at: '2026-01-03T00:00:00.000Z', ended_at: '2026-01-03T00:00:30.000Z', status: 'ended',
        continuation: 'background',
        usage: rUsage(100, 900, 100),
        steps: [{ index: 1, started_at: '2026-01-03T00:00:00.000Z', ended_at: '2026-01-03T00:00:30.000Z', usage: rUsage(100, 900, 100) }],
        items: [
          { type: 'user_message', item_id: 'msg_cccc0001', placement: 'opener', prompt_ids: ['msg_cccc0001'] },
          { type: 'assistant_message', item_id: 'cccccccc-1111-2222-3333-444444444444:0' },
        ],
      },
      {
        turn_id: 't_round_2', ordinal: 11, turn_number: 11,
        started_at: '2026-01-03T00:00:40.000Z', ended_at: '2026-01-03T00:01:10.000Z', status: 'ended',
        continuation: 'background',
        usage: rUsage(200, 800, 200),
        steps: [{ index: 1, started_at: '2026-01-03T00:00:40.000Z', ended_at: '2026-01-03T00:01:10.000Z', usage: rUsage(200, 800, 200) }],
        items: [{ type: 'tool_call', item_id: 'call_round_2' }],
      },
      {
        turn_id: 't_round_3', ordinal: 12, turn_number: 12,
        started_at: '2026-01-03T00:01:20.000Z', ended_at: '2026-01-03T00:01:50.000Z', status: 'ended',
        continuation: 'none',
        usage: rUsage(100, 800, 100),
        steps: [{ index: 1, started_at: '2026-01-03T00:01:20.000Z', ended_at: '2026-01-03T00:01:50.000Z', usage: rUsage(100, 800, 100) }],
        items: [{ type: 'tool_call', item_id: 'call_round_3' }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 900));
  const t3Pill = t3El.querySelectorAll('.kts-pill');
  assert.equal(t3Pill.length, 1, '整轮应只挂 1 个胶囊');
  // t_round_1 + t_round_2 是同一轮（continuation: background）；t_round_3（continuation: none）是独立的下一轮
  const dStart = new Date('2026-01-03T00:00:00.000Z');
  const expClock = String(dStart.getHours()).padStart(2, '0') + ':' + String(dStart.getMinutes()).padStart(2, '0');
  assert.ok(t3Pill[0].textContent.includes('2.3k tok'), '胶囊应显示整轮 token 合计(round_1+round_2): ' + t3Pill[0].textContent);
  assert.ok(t3Pill[0].textContent.includes('用时 1分10秒'), '胶囊应显示整轮墙钟用时: ' + t3Pill[0].textContent);
  assert.ok(t3Pill[0].textContent.includes('命中 85.00%'), '胶囊应显示整轮缓存命中: ' + t3Pill[0].textContent);
  assert.ok(t3Pill[0].textContent.includes('· ' + expClock), '胶囊时间应显示整轮开始（发送）时刻 ' + expClock + ': ' + t3Pill[0].textContent);
  assert.ok(document.querySelector('.kts-statusbar').innerHTML.includes('5 轮 8 步'), '状态条轮数应按用户轮分组统计（continuation none 独立成轮）');
  t3Pill[0].listeners.click[0].call(t3Pill[0], { stopPropagation() {} });
  const roundCards = document.body.querySelectorAll('.kts-card');
  assert.ok(roundCards.length === 1 && roundCards[0].innerHTML.includes('2,300 tok') && roundCards[0].innerHTML.includes('2,000 tok'), '弹窗应显示整轮用量分解');
  fireDocPointerDown(underlyingBtn);
  console.log('PASS 7: 同一轮多个 turn（continuation turn/background）聚合为一个胶囊（整轮 token/用时/命中/发送时间），continuation none 独立成新轮');

  // PASS 8: 同一轮多个 a-msg 容器只在最后一个容器上显示胶囊，不重复
  const t4ElA = new El('div'); t4ElA.className = 'a-msg turn-anchor';
  t4ElA.setAttribute('data-turn-id', 'dddddddd-1111-2222-3333-444444444444:0');
  const t4ElB = new El('div'); t4ElB.className = 'a-msg turn-anchor';
  t4ElB.setAttribute('data-turn-id', 'eeeeeeee-1111-2222-3333-444444444444:0');
  document.body.appendChild(t4ElA);
  document.body.appendChild(t4ElB);
  ws.emit({
    session_id: 'session_A',
    turns: [
      {
        turn_id: 't_multi_1', id: 'msg_dddd', ordinal: 13, turn_number: 13,
        started_at: '2026-01-03T00:02:00.000Z', ended_at: '2026-01-03T00:02:20.000Z', status: 'ended',
        continuation: 'background',
        usage: rUsage(100, 400, 100),
        steps: [{ index: 1, started_at: '2026-01-03T00:02:00.000Z', ended_at: '2026-01-03T00:02:20.000Z', usage: rUsage(100, 400, 100) }],
        items: [
          { type: 'user_message', item_id: 'msg_dddd0001', placement: 'opener', prompt_ids: ['msg_dddd0001'] },
          { type: 'assistant_message', item_id: 'dddddddd-1111-2222-3333-444444444444:0' },
        ],
      },
      {
        turn_id: 't_multi_2', ordinal: 14, turn_number: 14,
        started_at: '2026-01-03T00:02:30.000Z', ended_at: '2026-01-03T00:02:50.000Z', status: 'ended',
        continuation: 'background',
        usage: rUsage(100, 300, 100),
        steps: [{ index: 1, started_at: '2026-01-03T00:02:30.000Z', ended_at: '2026-01-03T00:02:50.000Z', usage: rUsage(100, 300, 100) }],
        items: [{ type: 'assistant_message', item_id: 'eeeeeeee-1111-2222-3333-444444444444:0' }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(t4ElA.querySelectorAll('.kts-pill').length, 0, '同轮较早的容器不应重复挂胶囊');
  const t4Pill = t4ElB.querySelectorAll('.kts-pill');
  assert.equal(t4Pill.length, 1, '整轮胶囊只应挂在最后一个容器上');
  assert.ok(t4Pill[0].textContent.includes('1.1k tok'), '胶囊应显示整轮 token 合计: ' + t4Pill[0].textContent);
  assert.ok(document.querySelector('.kts-statusbar').innerHTML.includes('6 轮 10 步'), '状态条轮数与步数应增加 1 轮 2 步');
  console.log('PASS 8: 同一轮多个 a-msg 容器只在最后一个容器上挂胶囊，不重复显示');

  // PASS 9: 真实 Kimi v2.11 实时帧协议回归
  // turn.started/ended 的 turn 不含 items；步骤 usage 走 turn.updated.step；
  // item.updated 的 set.debug 重复携带该步 usage + timing；item.* 帧才带 item_id/step_index。
  // 旧问题：debug usage 被当成额外一步累加（u_0）；新轮缺 opener/continuation=none 被并入上一轮；
  // 旧/新容器胶囊数值互相污染或停在进行中。
  rowA.className = 'se';
  const rowC = new El('div'); rowC.className = 'se on'; rowC.setAttribute('data-session-id', 'session_C');
  document.body.appendChild(rowC);
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));

  const c1El = new El('div'); c1El.className = 'a-msg turn-anchor';
  c1El.setAttribute('data-turn-id', 'cccc0000-0000-0000-0000-000000000000:0');
  document.body.appendChild(c1El);
  ws.emit({
    session_id: 'session_C',
    turns: [{
      turn_id: 't_cA', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', turn_number: 1,
      started_at: '2026-01-05T00:00:00.000Z', ended_at: '2026-01-05T00:00:10.000Z', duration_ms: 10000,
      continuation: 'none',
      usage: rUsage(100, 900, 100),
      steps: [{ index: 1, outcome: 'completed', started_at: '2026-01-05T00:00:00.000Z', ended_at: '2026-01-05T00:00:10.000Z', finish_reason: 'end_turn', usage: rUsage(100, 900, 100) }],
      items: [
        { type: 'user_message', item_id: 'msg_c000', placement: 'opener', origin: { kind: 'user' }, prompt_ids: ['msg_c000'] },
        { type: 'assistant_message', item_id: 'cccc0000-0000-0000-0000-000000000000:0', step_index: 1, text: 'old reply' },
      ],
    }],
  });
  await new Promise((r) => setTimeout(r, 900));
  let c1Pill = c1El.querySelectorAll('.kts-pill');
  assert.equal(c1Pill.length, 1, '旧轮容器应有 1 个胶囊');
  assert.ok(c1Pill[0].textContent.includes('用量 1.1k tok') && c1Pill[0].textContent.includes('用时 10秒') && c1Pill[0].textContent.includes('命中 90.00%'), '旧轮胶囊初始值错误: ' + c1Pill[0].textContent);
  const oldLabel = c1Pill[0].textContent;

  const liveFrame = (type, extra) => Object.assign({ type, session_id: 'session_C', agent_id: 'main' }, extra);
  const cStep1 = { index: 1, outcome: 'completed', started_at: '2026-01-05T00:01:00.000Z', ended_at: '2026-01-05T00:01:05.000Z', finish_reason: 'tool_use', usage: rUsage(10, 90, 5) };
  const cStep2 = { index: 2, outcome: 'completed', started_at: '2026-01-05T00:01:05.000Z', ended_at: '2026-01-05T00:01:10.000Z', finish_reason: 'end_turn', usage: rUsage(1, 9, 2) };
  ws.emit(liveFrame('turn.started', { turn: { turn_id: 't_cB', ordinal: 2, kind: 'agent', status: 'running', turn_number: 2, started_at: '2026-01-05T00:01:00.000Z', steps: [] } }));
  ws.emit(liveFrame('item.started', { turn_id: 't_cB', item: { type: 'user_message', item_id: 'msg_c111', status: 'ended', placement: 'opener', origin: { kind: 'user' }, prompt_ids: ['msg_c111'] } }));
  ws.emit(liveFrame('item.started', { turn_id: 't_cB', item: { type: 'tool_call', item_id: 'call_c1', step_index: 1, status: 'running', name: 'Bash' } }));
  ws.emit(liveFrame('turn.updated', { turn_id: 't_cB', step: cStep1 }));
  ws.emit(liveFrame('item.updated', { turn_id: 't_cB', item_id: 'call_c1', set: { debug: { finish_reason: 'tool_use', usage: rUsage(10, 90, 5), timing: { first_token_ms: 1000, stream_ms: 2000 } } } }));

  const c2El = new El('div'); c2El.className = 'a-msg turn-anchor';
  c2El.setAttribute('data-turn-id', 'bbbb1111-0000-0000-0000-000000000000:0');
  document.body.appendChild(c2El);
  await new Promise((r) => setTimeout(r, 900));
  c1Pill = c1El.querySelectorAll('.kts-pill');
  let c2Pill = c2El.querySelectorAll('.kts-pill');
  assert.equal(c1Pill.length, 1, '新一轮进行中时旧轮胶囊应仍为 1 个');
  assert.equal(c1Pill[0].textContent, oldLabel, '新一轮进行中不应改动旧轮胶囊: ' + c1Pill[0].textContent);
  assert.equal(c2Pill.length, 1, '新轮容器应出现 1 个胶囊');
  assert.ok(c2Pill[0].textContent.includes('用量 105 tok'), '新轮进行中应只算一次 step1 用量 105 tok（debug 不得重复计入）: ' + c2Pill[0].textContent);
  assert.ok(c2Pill[0].textContent.includes('进行中') && c2Pill[0].textContent.includes('命中 90.00%'), '新轮进行中胶囊状态/命中错误: ' + c2Pill[0].textContent);

  ws.emit(liveFrame('turn.updated', { turn_id: 't_cB', step: cStep2 }));
  ws.emit(liveFrame('item.ended', { turn_id: 't_cB', item: { type: 'assistant_message', item_id: 'bbbb1111-0000-0000-0000-000000000000:0', step_index: 2, status: 'ended', outcome: 'completed', created_at: '2026-01-05T00:01:10.000Z', text: 'new reply' } }));
  ws.emit(liveFrame('item.updated', { turn_id: 't_cB', item_id: 'bbbb1111-0000-0000-0000-000000000000:0', set: { debug: { finish_reason: 'end_turn', usage: rUsage(1, 9, 2), timing: { first_token_ms: 500, stream_ms: 1000 } } } }));
  ws.emit(liveFrame('turn.ended', { turn: { turn_id: 't_cB', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', turn_number: 2, started_at: '2026-01-05T00:01:00.000Z', ended_at: '2026-01-05T00:01:10.000Z', duration_ms: 10000, continuation: 'none', usage: rUsage(11, 99, 7), steps: [cStep1, cStep2] } }));
  await new Promise((r) => setTimeout(r, 900));

  c1Pill = c1El.querySelectorAll('.kts-pill');
  c2Pill = c2El.querySelectorAll('.kts-pill');
  assert.equal(c1Pill.length, 1, '新轮结束后旧轮胶囊应保持 1 个');
  assert.ok(c1Pill[0].textContent.includes('用量 1.1k tok') && c1Pill[0].textContent.includes('用时 10秒'), '新轮结束后旧轮胶囊不应被新一轮用量/时间污染: ' + c1Pill[0].textContent);
  assert.equal(c2Pill.length, 1, '新轮容器应保持 1 个胶囊');
  assert.ok(c2Pill[0].textContent.includes('用量 117 tok'), '新轮胶囊应显示 117 tok（step1 105 + step2 12）: ' + c2Pill[0].textContent);
  assert.ok(c2Pill[0].textContent.includes('用时 10秒'), '新轮胶囊应显示已完成用时 10秒: ' + c2Pill[0].textContent);
  assert.ok(c2Pill[0].textContent.includes('命中 90.00%'), '新轮胶囊命中率应为 90.00%: ' + c2Pill[0].textContent);
  assert.ok(!c2Pill[0].textContent.includes('进行中'), '新轮结束后不应停在"进行中": ' + c2Pill[0].textContent);
  const cStart = new Date('2026-01-05T00:01:00.000Z');
  const cClock = String(cStart.getHours()).padStart(2, '0') + ':' + String(cStart.getMinutes()).padStart(2, '0');
  assert.ok(c2Pill[0].textContent.includes('· ' + cClock), '新轮胶囊时间应为发送时刻 ' + cClock + ': ' + c2Pill[0].textContent);
  const cBar = document.querySelector('.kts-statusbar').innerHTML;
  assert.ok(cBar.includes('2 轮 3 步'), '状态条应显示 2 轮 3 步: ' + cBar);
  assert.ok(cBar.includes('1.2k tok · 缓存命中 90.00%'), '状态条总量/命中应正确: ' + cBar);
  c2Pill[0].listeners.click[0].call(c2Pill[0], { stopPropagation() {} });
  const c2Card = document.body.querySelectorAll('.kts-card');
  assert.ok(c2Card.length === 1 && c2Card[0].innerHTML.includes('117 tok') && c2Card[0].innerHTML.includes('99 tok') && c2Card[0].innerHTML.includes('90.00%'), '新轮弹窗用量分解错误');
  fireDocPointerDown(underlyingBtn);
  console.log('PASS 9: 真实实时帧（无 items 的 turn 帧 + step 嵌套 + item.updated debug）下旧轮不被污染、debug usage 不重复计、新轮胶囊正确收尾');

  // PASS 10: 桌面端场景：页面在 app://renderer 上，JS 侧拿不到任何 token（HTTP fetch 不带
  // Authorization，WS 也不带 kimi-code.bearer.* 子协议）；桌面壳会在 Electron 网络层统一注入
  // 鉴权头，因此没有 JS token 时也必须照常翻页补全更早历史；Token 用量=全会话总量，
  // 并区分 页面已加载 / 更早历史。
  fetchCalls.length = 0;
  rowC.className = 'se';
  const rowD = new El('div'); rowD.className = 'se on'; rowD.setAttribute('data-session-id', 'session_D');
  document.body.appendChild(rowD);
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));

  const d1El = new El('div'); d1El.className = 'a-msg turn-anchor';
  d1El.setAttribute('data-turn-id', 'dddd0000-0000-0000-0000-000000000000:0');
  document.body.appendChild(d1El);
  ws.emit({
    session_id: 'session_D', agent_id: 'main', has_more: true,
    turns: [{
      turn_id: 't_d1', ordinal: 10, kind: 'agent', status: 'ended', outcome: 'completed', turn_number: 1,
      started_at: '2026-01-06T00:00:00.000Z', ended_at: '2026-01-06T00:00:10.000Z', duration_ms: 10000,
      continuation: 'none', usage: rUsage(100, 900, 50),
      steps: [{ index: 1, outcome: 'completed', started_at: '2026-01-06T00:00:00.000Z', ended_at: '2026-01-06T00:00:10.000Z', finish_reason: 'end_turn', usage: rUsage(100, 900, 50) }],
      items: [
        { type: 'user_message', item_id: 'msg_d000', placement: 'opener', origin: { kind: 'user' }, prompt_ids: ['msg_d000'] },
        { type: 'assistant_message', item_id: 'dddd0000-0000-0000-0000-000000000000:0', step_index: 1, text: 'latest reply', attachments: [{ ordinal: 1, name: 'pic.png' }] },
      ],
    }],
  });
  // 这里故意不注入任何 token：桌面端 JS 侧学不到鉴权头，翻页请求不带 Authorization，
  // 由桌面壳网络层注入。

  const mkHistTurn = (ord, u) => ({ turn_id: 't_d_h' + ord, ordinal: ord, status: 'ended', continuation: 'none', usage: u, steps: [{ index: 1, usage: u }], items: [] });
  const histPages = {
    10: { turns: [mkHistTurn(9, rUsage(0, 100, 5)), mkHistTurn(8, rUsage(0, 100, 5)), mkHistTurn(7, rUsage(20, 80, 10)), mkHistTurn(6, rUsage(0, 100, 5)), mkHistTurn(5, rUsage(10, 90, 5))], has_more: true },
    5: { turns: [mkHistTurn(4, rUsage(10, 90, 10)), mkHistTurn(3, rUsage(10, 90, 10)), mkHistTurn(2, rUsage(10, 90, 10)), mkHistTurn(1, rUsage(10, 90, 10)), mkHistTurn(0, rUsage(10, 90, 10))], has_more: false },
  };
  fetchHandler = (url) => {
    const m = String(url).match(/\/api\/v1\/sessions\/session_D\/agents\/main\/turns\?.*before_ordinal=(\d+)/);
    if (!m) return null;
    const page = histPages[m[1]] || { turns: [], has_more: false };
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ code: 0, msg: 'success', data: page }),
      clone() { return { text: () => Promise.resolve('') }; },
    });
  };
  await new Promise((r) => setTimeout(r, 1600));

  const histCalls = fetchCalls.filter((c) => c.url.includes('/api/v1/sessions/session_D/agents/main/turns'));
  assert.equal(histCalls.length, 2, '应翻页 2 次取完更早历史: ' + JSON.stringify(histCalls.map((c) => c.url)));
  assert.equal(histCalls[0].url, 'http://127.0.0.1:26673/api/v1/sessions/session_D/agents/main/turns?page_size=200&before_ordinal=10', '翻页应使用 kimi_origin 拼绝对地址: ' + histCalls[0].url);
  assert.ok(histCalls[1].url.includes('before_ordinal=5'), '翻页游标应沿最早 ordinal 前进: ' + histCalls.map((c) => c.url).join(' | '));
  assert.equal(histCalls[0].init.headers.Authorization, undefined, '无 JS token 时不应伪造 Authorization，交给桌面壳网络层注入');
  assert.equal(histCalls[0].init.headers.Accept, 'application/json', '翻页请求应带 Accept: application/json');

  const dPill = d1El.querySelectorAll('.kts-pill');
  assert.equal(dPill.length, 1, '已加载轮容器应只有 1 个胶囊');
  assert.ok(dPill[0].textContent.includes('用量 1.1k tok') && dPill[0].textContent.includes('命中 90.00%'), '胶囊仍只显示该轮用量: ' + dPill[0].textContent);
  const dBarEl = document.querySelector('.kts-statusbar');
  const dBar = dBarEl.innerHTML;
  assert.ok(dBar.includes('2.1k tok · 缓存命中 91.00%'), '状态条应显示全会话总量/命中: ' + dBar);
  assert.ok(dBar.includes('11 轮 11 步'), '状态条轮/步应为全会话（已加载 1 轮 1 步 + 更早历史 10 轮 10 步）: ' + dBar);

  dBarEl.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'tok'); c.parentElement = dBarEl; return c; })() });
  let dCards = document.body.querySelectorAll('.kts-card');
  assert.equal(dCards.length, 1, '应打开 Token 用量卡片');
  const dTokHtml = dCards[0].innerHTML;
  assert.ok(dTokHtml.includes('2,130 tok') && dTokHtml.includes('91.00%') && dTokHtml.includes('180 tok') && dTokHtml.includes('1,820 tok') && dTokHtml.includes('130 tok'), 'Token 用量应为全会话合计（已加载 1050 + 更早历史 1080）: ' + dTokHtml);
  assert.ok(dTokHtml.includes('页面已加载') && dTokHtml.includes('1 个 turn · 1,050 tok') && dTokHtml.includes('更早历史') && dTokHtml.includes('10 个 turn · 1,080 tok'), '应区分页面已加载与更早历史: ' + dTokHtml);
  fireDocPointerDown(underlyingBtn);

  dBarEl.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'sess'); c.parentElement = dBarEl; return c; })() });
  dCards = document.body.querySelectorAll('.kts-card');
  assert.ok(dCards.length === 1 && dCards[0].innerHTML.includes('会话统计') && dCards[0].innerHTML.includes('页面已加载的 1 个 turn'), '会话统计卡片应标注统计范围: ' + dCards[0].innerHTML);
  assert.ok(dCards[0].innerHTML.includes('11 轮 11 步') && dCards[0].innerHTML.includes('更早历史') && dCards[0].innerHTML.includes('10 轮 10 步（10 个 turn）'), '会话统计应分开展示全会话/页面已加载/更早历史轮步: ' + dCards[0].innerHTML);
  fireDocPointerDown(underlyingBtn);

  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(fetchCalls.filter((c) => c.url.includes('/api/v1/sessions/session_D/agents/main/turns')).length, 2, '历史补全完成后不应重复翻页');
  console.log('PASS 10: 桌面端无 JS token 时仍自动翻页补全会话历史，Token 用量=全会话总量并区分页面已加载/更早历史，不重复翻页');

  // PASS 11: web 场景：页面自己拿得到 token（如 WS 子协议 kimi-code.bearer.<token>），
  // 翻页请求应带上对应的 Authorization 头。
  fetchCalls.length = 0;
  new win.WebSocket('ws://test-auth', ['kimi-code.bearer.ws-secret-9']);
  rowD.className = 'se';
  const rowE = new El('div'); rowE.className = 'se on'; rowE.setAttribute('data-session-id', 'session_E');
  document.body.appendChild(rowE);
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));

  const e1El = new El('div'); e1El.className = 'a-msg turn-anchor';
  e1El.setAttribute('data-turn-id', 'eeee0000-0000-0000-0000-000000000000:0');
  document.body.appendChild(e1El);
  ws.emit({
    session_id: 'session_E', agent_id: 'main', has_more: true,
    turns: [{
      turn_id: 't_e1', ordinal: 3, kind: 'agent', status: 'ended', outcome: 'completed', turn_number: 1,
      started_at: '2026-01-07T00:00:00.000Z', ended_at: '2026-01-07T00:00:10.000Z', duration_ms: 10000,
      continuation: 'none', usage: rUsage(100, 400, 50),
      steps: [{ index: 1, outcome: 'completed', started_at: '2026-01-07T00:00:00.000Z', ended_at: '2026-01-07T00:00:10.000Z', finish_reason: 'end_turn', usage: rUsage(100, 400, 50) }],
      items: [
        { type: 'user_message', item_id: 'msg_e000', placement: 'opener', origin: { kind: 'user' }, prompt_ids: ['msg_e000'] },
        { type: 'assistant_message', item_id: 'eeee0000-0000-0000-0000-000000000000:0', step_index: 1, text: 'latest reply e' },
      ],
    }],
  });
  const eHistPage = {
    turns: [
      { turn_id: 't_e_h2', ordinal: 2, status: 'ended', continuation: 'none', usage: rUsage(50, 200, 25), steps: [{ index: 1, usage: rUsage(50, 200, 25) }], items: [] },
      { turn_id: 't_e_h1', ordinal: 1, status: 'ended', continuation: 'none', usage: rUsage(50, 200, 25), steps: [{ index: 1, usage: rUsage(50, 200, 25) }], items: [] },
      { turn_id: 't_e_h0', ordinal: 0, status: 'ended', continuation: 'none', usage: rUsage(0, 100, 0), steps: [{ index: 1, usage: rUsage(0, 100, 0) }], items: [] },
    ],
    has_more: false,
  };
  fetchHandler = (url) => {
    if (!String(url).includes('/api/v1/sessions/session_E/agents/main/turns')) return null;
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ code: 0, msg: 'success', data: eHistPage }),
      clone() { return { text: () => Promise.resolve('') }; },
    });
  };
  await new Promise((r) => setTimeout(r, 1600));

  const histCallsE = fetchCalls.filter((c) => c.url.includes('/api/v1/sessions/session_E/agents/main/turns'));
  assert.equal(histCallsE.length, 1, 'web 场景应翻页 1 次取完更早历史: ' + JSON.stringify(histCallsE.map((c) => c.url)));
  assert.equal(histCallsE[0].url, 'http://127.0.0.1:26673/api/v1/sessions/session_E/agents/main/turns?page_size=200&before_ordinal=3', '翻页应使用 kimi_origin 绝对地址: ' + histCallsE[0].url);
  assert.equal(histCallsE[0].init.headers.Authorization, 'Bearer ws-secret-9', '有 JS token 时翻页请求应带 Authorization');

  const eBarEl = document.querySelector('.kts-statusbar');
  assert.ok(eBarEl.innerHTML.includes('1.2k tok · 缓存命中 81.82%'), '状态条应显示全会话总量/命中: ' + eBarEl.innerHTML);
  eBarEl.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'tok'); c.parentElement = eBarEl; return c; })() });
  const eCards = document.body.querySelectorAll('.kts-card');
  assert.equal(eCards.length, 1, '应打开 Token 用量卡片');
  const eTokHtml = eCards[0].innerHTML;
  assert.ok(eTokHtml.includes('1,200 tok') && eTokHtml.includes('81.82%') && eTokHtml.includes('200 tok') && eTokHtml.includes('900 tok') && eTokHtml.includes('100 tok'), 'Token 用量应为全会话合计（已加载 550 + 更早历史 650）: ' + eTokHtml);
  assert.ok(eTokHtml.includes('页面已加载') && eTokHtml.includes('1 个 turn · 550 tok') && eTokHtml.includes('更早历史') && eTokHtml.includes('3 个 turn · 650 tok'), '应区分页面已加载与更早历史: ' + eTokHtml);
  fireDocPointerDown(underlyingBtn);
  console.log('PASS 11: web 场景翻页请求带上 WS 子协议捕获的 Authorization，Token 用量=全会话总量');

  // PASS 12: 上下文占用百分比配色/进度条 + 会话统计/本轮弹窗新增指标
  ws.emit({ session_id: 'session_E', type: 'context', context_tokens: 92000, max_context_tokens: 100000 });
  await new Promise((r) => setTimeout(r, 900));
  const fBarEl = document.querySelector('.kts-statusbar');
  assert.ok(fBarEl.innerHTML.includes('kts-ctx-danger') && fBarEl.innerHTML.includes('◔ 92%'), '≥90% 上下文状态条应红色分级并显示 92%: ' + fBarEl.innerHTML);

  fBarEl.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'ctx'); c.parentElement = fBarEl; return c; })() });
  let fCards = document.body.querySelectorAll('.kts-card');
  assert.equal(fCards.length, 1, '应打开上下文占用卡片');
  const fCtxHtml = fCards[0].innerHTML;
  assert.ok(fCtxHtml.includes('kts-ctxbar') && fCtxHtml.includes('kts-ctx-danger') && fCtxHtml.includes('width:92.0%') && fCtxHtml.includes('92.0%') && fCtxHtml.includes('92,000 / 100,000 tok'), '上下文弹窗应有 92% 进度条与悬停数值: ' + fCtxHtml);
  fireDocPointerDown(underlyingBtn);

  fBarEl.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'sess'); c.parentElement = fBarEl; return c; })() });
  fCards = document.body.querySelectorAll('.kts-card');
  const fSessHtml = fCards[0].innerHTML;
  assert.ok(fSessHtml.includes('轮数 / 步数') && fSessHtml.includes('1 轮 1 步') && fSessHtml.includes('平均每轮用时') && fSessHtml.includes('10秒') && fSessHtml.includes('工具调用') && fSessHtml.includes('0 次'), '会话统计应补充轮/步、平均每轮用时、工具调用次数: ' + fSessHtml);
  fireDocPointerDown(underlyingBtn);

  const ePillNow = e1El.querySelectorAll('.kts-pill');
  assert.equal(ePillNow.length, 1, 'session_E 胶囊应仍在');
  ePillNow[0].listeners.click[0].call(ePillNow[0], { stopPropagation() {} });
  fCards = document.body.querySelectorAll('.kts-card');
  const fPillHtml = fCards[0].innerHTML;
  assert.ok(fPillHtml.includes('本轮性能与用量概况') && fPillHtml.includes('首 token 平均 (TTFT)') && fPillHtml.includes('步骤数') && fPillHtml.includes('1 步') && fPillHtml.includes('工具调用'), '本轮弹窗应补充 TTFT、步骤数、工具调用: ' + fPillHtml);
  fireDocPointerDown(underlyingBtn);
  console.log('PASS 12: 上下文占用分级配色与进度条、会话统计/本轮弹窗新增指标均正确');

  // PASS 13: 全会话轮数/步数按 continuation 续接合并（历史末轮 + 已加载首轮续接）
  rowE.className = 'se';
  const rowF = new El('div'); rowF.className = 'se on'; rowF.setAttribute('data-session-id', 'session_F');
  document.body.appendChild(rowF);
  for (const fn of docListeners.click || []) fn({});
  await new Promise((r) => setTimeout(r, 900));

  fetchCalls.length = 0;
  fetchHandler = (url) => {
    if (!String(url).includes('/api/v1/sessions/session_F/agents/main/turns')) return null;
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ code: 0, msg: 'success', data: {
        turns: [
          { turn_id: 't_f2', ordinal: 2, status: 'ended', continuation: 'turn', usage: rUsage(10, 40, 10), steps: [{ index: 1, usage: rUsage(10, 40, 10) }], items: [] },
          { turn_id: 't_f1', ordinal: 1, status: 'ended', continuation: 'none', usage: rUsage(10, 40, 10), steps: [{ index: 1, usage: rUsage(10, 40, 10) }], items: [] },
        ],
        has_more: false,
      } }),
      clone() { return { text: () => Promise.resolve('') }; },
    });
  };
  const f1El = new El('div'); f1El.className = 'a-msg turn-anchor';
  f1El.setAttribute('data-turn-id', 'ffffffff-1111-2222-3333-444444444444:0');
  document.body.appendChild(f1El);
  ws.emit({
    session_id: 'session_F', agent_id: 'main', has_more: true,
    turns: [{
      turn_id: 't_f3', ordinal: 3, kind: 'agent', status: 'ended', outcome: 'completed', turn_number: 3,
      started_at: '2026-01-08T00:00:00.000Z', ended_at: '2026-01-08T00:00:10.000Z', continuation: 'background',
      usage: rUsage(10, 40, 10),
      steps: [{ index: 1, started_at: '2026-01-08T00:00:00.000Z', ended_at: '2026-01-08T00:00:10.000Z', usage: rUsage(10, 40, 10) }],
      items: [{ type: 'assistant_message', item_id: 'ffffffff-1111-2222-3333-444444444444:0', step_index: 1, text: 'f reply' }],
    }],
  });
  await new Promise((r) => setTimeout(r, 1600));
  const fBar2 = document.querySelector('.kts-statusbar');
  assert.ok(fBar2.innerHTML.includes('1 轮 3 步'), '历史 t_f1 独立成轮、t_f2 续接、已加载 t_f3(background) 续接并入历史最后一轮，应为 1 轮 3 步: ' + fBar2.innerHTML);
  fBar2.listeners.click[0]({ stopPropagation() {}, target: (() => { const c = new El('span'); c.setAttribute('data-kts-act', 'sess'); c.parentElement = fBar2; return c; })() });
  const fCards2 = document.body.querySelectorAll('.kts-card');
  assert.equal(fCards2.length, 1, '应打开会话统计卡片');
  const fSess2 = fCards2[0].innerHTML;
  assert.ok(fSess2.includes('轮数 / 步数（全会话）') && fSess2.includes('1 轮 3 步') && fSess2.includes('页面已加载') && fSess2.includes('1 轮 1 步') && fSess2.includes('更早历史') && fSess2.includes('1 轮 2 步（2 个 turn）'), '会话统计应按续接合并展示全会话/已加载/更早历史轮步: ' + fSess2);
  fireDocPointerDown(underlyingBtn);
  console.log('PASS 13: 全会话轮数/步数按 continuation 续接合并（历史末轮 + 已加载首轮）正确');

  console.log('\n全部测试通过。');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
