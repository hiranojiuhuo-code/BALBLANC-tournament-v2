'use client';

import type { Data, SavePayload } from './types';
import { normalizePayload, snapshot } from './logic';
import { sha256hex } from './crypto';

/*
 * 端末間同期。Firebase Realtime Database の REST + SSE を直接叩く（SDK不要）。
 *
 * - 同期するのは snapshot() の中身だけ。AIのAPIキーは大会データには混ぜない。
 *   共有を選んだときだけ、合言葉で暗号化したもの(aiBox)を編集用の部屋に置く。
 *   閲覧用の写しには入れない。
 * - ローカル優先: 変更は即座に手元へ反映し、送信は裏で行う（電波が悪くても操作できる）。
 * - 競合はETagの if-match で検出し、最新を取り直してから同じ操作をやり直す。
 *   これにより「2人が別々のコートに試合を入れた」ような操作が消えない。
 */

export type SyncStatus = 'off' | 'connecting' | 'online' | 'offline' | 'error';
/*
 * 編集と閲覧の権限の分け方。
 *
 * 編集する端末は「編集用の部屋」を読み書きし、変更のたびに同じ内容を
 * 「閲覧用の部屋」へ写す。閲覧する端末が知るのは閲覧用の部屋だけで、
 * そこから編集用の部屋の場所を割り出すことはできない。
 * 画面のボタンを隠すだけの制限ではないので、閲覧側から大会データは変えられない。
 */
export type SyncRole = 'edit' | 'view';
export interface SyncConfig {
  dbUrl: string;
  room: string;
  // pass / viewPass は合言葉を入れた端末での表示用。サーバーには送らない
  pass?: string;
  role?: SyncRole; // 省略時は edit（以前の版で保存された設定）
  viewRoom?: string; // 編集する端末だけが持つ。閲覧用の写しの置き場所
  viewPass?: string;
  aiBox?: string; // 最後に見た、共有中のAPIキー（暗号文）
  aiBorrowed?: boolean; // この端末のAPIキーは共有で受け取ったもの
}

const LS_SYNC = 'tennis_sync_v1';
const FLUSH_DELAY = 250;
const RETRY_DELAY = 4000;
// Firebaseは30〜45秒ごとに keep-alive を流す。これが途切れたらストリームが死んだとみなす
const STALE_MS = 120000;
const WATCH_INTERVAL = 20000;

export function loadSyncConfig(): SyncConfig | null {
  try {
    const s = localStorage.getItem(LS_SYNC);
    const c = s ? JSON.parse(s) : null;
    return c && c.dbUrl && c.room ? c : null;
  } catch {
    return null;
  }
}

export function saveSyncConfig(c: SyncConfig | null): void {
  if (c) localStorage.setItem(LS_SYNC, JSON.stringify(c));
  else localStorage.removeItem(LS_SYNC);
}

// 紛らわしい文字（0/o/1/l）を除いた32文字から生成。URLを知られない限り事実上推測できない長さにする
export function newRoomCode(): string {
  const cs = 'abcdefghijkmnpqrstuvwxyz23456789';
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => cs[b % cs.length]).join('');
}

export const MIN_PASS_LEN = 6;

// 全角/半角や前後の空白の違いで別の部屋に入ってしまわないよう、合言葉をそろえる
export function normalizePass(s: string): string {
  return (s || '').normalize('NFKC').trim();
}

/*
 * 合言葉から部屋の名前を決める。同じ合言葉を入れた端末は必ず同じ部屋になる。
 * 合言葉そのものではなくハッシュを部屋名にするので、データベース側に合言葉は残らない。
 */
export async function roomFromPass(pass: string): Promise<string> {
  const h = await sha256hex('balblanc-sync-v1:' + normalizePass(pass));
  return 'p' + h.slice(0, 40);
}

// 閲覧用の部屋。編集用とは混ぜる文字を変え、一方からもう一方を推測できないようにする
export async function viewRoomFromPass(pass: string): Promise<string> {
  const h = await sha256hex('balblanc-view-v1:' + normalizePass(pass));
  return 'v' + h.slice(0, 40);
}

// 参加する前に、その部屋にもうデータがあるかを確かめる（手元のデータを黙って置き換えないため）
export async function peekRoom(c: SyncConfig): Promise<{ teams: number; matches: number } | null> {
  const res = await fetch(roomUrl(c), { cache: 'no-store' });
  if (!res.ok) throw new Error(`GET ${res.status}`);
  const doc = (await res.json()) as RoomDoc | null;
  if (!doc?.payload) return null;
  const count = (v: unknown) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0);
  return { teams: count(doc.payload.teams), matches: count(doc.payload.matches) };
}

export function normalizeDbUrl(s: string): string {
  const t = s.trim().replace(/\/+$/, '');
  if (!t) return '';
  return /^https?:\/\//.test(t) ? t : 'https://' + t;
}

function roomUrl(c: SyncConfig): string {
  return `${c.dbUrl}/rooms/${encodeURIComponent(c.room)}.json`;
}

/*
 * epoch は「この部屋の中身が作り直された」ことを見分けるための印。
 * rev は作り直しで1に戻るため、rev だけで比べると他の端末が
 * 「自分の書き込みのこだま」と誤判定して更新を無視し続けてしまう。
 */
interface RoomDoc {
  rev: number;
  epoch?: string;
  updatedAt: number;
  by: string;
  payload: SavePayload;
  // 閲覧用の部屋。編集用の部屋にだけ書く。''は「閲覧用を止めた」、無しは「以前の版が書いた＝不明」
  viewRoom?: string;
  aiBox?: string; // 暗号化したAI設定。''は「共有を止めた」、無しは「未設定、または以前の版が書いた」
}

const newEpoch = () => Math.random().toString(36).slice(2, 10);

interface Hooks {
  getLocal: () => Data;
  adopt: (p: SavePayload) => void;
  onStatus: (s: SyncStatus, msg?: string) => void;
  onView: (room: string) => void; // 閲覧用の部屋が決まった/変わった/止まった
  onAiBox: (box: string) => void; // 共有中のAPIキーを確認した/変わった/止まった
}

/* ---------------- モジュール内の状態 ---------------- */
let cfg: SyncConfig | null = null;
let hooks: Hooks | null = null;
let es: EventSource | null = null;
let pending: ((d: Data) => void)[] = [];
let flushing = false;
let localRev = 0;
let localEpoch: string | undefined;
let etagSupported = true; // CORSでETagが読めない環境では後勝ちにフォールバック
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let watchTimer: ReturnType<typeof setInterval> | null = null;
let lastEventAt = 0; // ストリームから最後に何か届いた時刻
let wakeBound = false;
let session = 0; // 接続し直すたびに増やす。前の部屋あての処理が次の部屋に混ざるのを防ぐ
let viewRoom = '';
let aiBox: string | undefined;
let aiSeen = false; // 接続してから一度でも知らせたか
let lastDoc: RoomDoc | null = null; // 編集用の部屋の、手元で確認できている最新
let mirroring = false;
let mirroredKey = ''; // 閲覧用に写し終えた版
const deviceId = Math.random().toString(36).slice(2, 10);

function setStatus(s: SyncStatus, msg?: string) {
  hooks?.onStatus(s, msg);
}

const isViewer = () => cfg?.role === 'view';

const VIEW_MISSING = '閲覧用の共有が見つかりません。運営が共有を終了したか、合言葉を変更した可能性があります';

async function getDoc(c: SyncConfig = cfg!): Promise<{ etag: string; doc: RoomDoc | null }> {
  const res = await fetch(roomUrl(c), {
    headers: { 'X-Firebase-ETag': 'true' },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`GET ${res.status}`);
  const etag = res.headers.get('ETag') || '';
  if (!etag) etagSupported = false;
  const doc = (await res.json()) as RoomDoc | null;
  return { etag, doc };
}

async function putDoc(body: RoomDoc, etag: string, c: SyncConfig = cfg!): Promise<boolean> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (etagSupported && etag) headers['if-match'] = etag;
  const res = await fetch(roomUrl(c), { method: 'PUT', headers, body: JSON.stringify(body) });
  if (res.ok) return true;
  if (res.status === 412) return false; // 競合。取り直してやり直す
  throw new Error(`PUT ${res.status}`);
}

// サーバーの最新を手元に取り込む
function take(doc: RoomDoc) {
  localRev = doc.rev ?? 0;
  localEpoch = doc.epoch;
  if (!isViewer()) {
    lastDoc = doc;
    if (doc.viewRoom !== undefined && doc.viewRoom !== viewRoom) {
      viewRoom = doc.viewRoom;
      hooks?.onView(viewRoom);
    }
    if (doc.aiBox !== undefined && (!aiSeen || doc.aiBox !== aiBox)) {
      aiSeen = true;
      aiBox = doc.aiBox;
      hooks?.onAiBox(aiBox);
    }
  }
  hooks?.adopt(doc.payload);
}

/*
 * 閲覧用の部屋へ最新を写す。写しは編集する端末のどれかが行えばよい。
 * 書いた端末が写す前に閉じられることもあるので、見張り(watchdog)からも呼び、
 * 別の端末が気づいて埋める。遅れて届いた古い版で新しい写しを巻き戻さない。
 */
async function mirror(): Promise<void> {
  if (!cfg || isViewer() || mirroring) return;
  const my = session;
  mirroring = true;
  try {
    for (let i = 0; i < 6; i++) {
      if (my !== session || !cfg || !viewRoom || !lastDoc) return;
      const d = lastDoc;
      const key = `${viewRoom}|${d.epoch}|${d.rev}`;
      if (key === mirroredKey) return;
      const target: SyncConfig = { dbUrl: cfg.dbUrl, room: viewRoom };
      const { etag, doc: cur } = await getDoc(target);
      if (my !== session) return;
      const ahead = !!cur?.payload && cur.epoch === d.epoch && cur.rev >= d.rev;
      // 編集用の部屋を割り出せる情報は写しに入れない
      const copy: RoomDoc = {
        rev: d.rev, epoch: d.epoch, updatedAt: d.updatedAt, by: d.by, payload: d.payload,
      };
      if (ahead || (await putDoc(copy, etag, target))) {
        if (my === session) mirroredKey = key;
      }
    }
  } catch {
    /* 電波が戻ったとき、または次の見張りで写す */
  } finally {
    if (my === session) mirroring = false;
  }
}

// 未送信の操作を、サーバの最新状態の上に載せ直してから書き込む
async function flush(): Promise<void> {
  if (!cfg || !hooks || isViewer() || flushing || pending.length === 0) return;
  const my = session;
  flushing = true;
  const fns = pending.splice(0);
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const { etag, doc } = await getDoc();
      if (my !== session) return;
      const local = hooks.getLocal();
      const base: Data = doc?.payload
        ? ({ ...normalizePayload(structuredClone(doc.payload)), ai: local.ai } as Data) // Firebaseは空の配列を落とす
        : structuredClone(local);
      fns.forEach((f) => f(base));
      const body: RoomDoc = {
        rev: (doc?.rev ?? 0) + 1,
        epoch: doc?.epoch ?? newEpoch(), // 部屋が空なら作り直しとして新しい印を振る
        updatedAt: Date.now(),
        by: deviceId,
        payload: snapshot(base),
        viewRoom: doc?.viewRoom ?? viewRoom,
        aiBox: doc?.aiBox ?? aiBox,
      };
      const ok = await putDoc(body, etag);
      if (my !== session) return;
      if (ok) {
        take(body);
        setStatus('online');
        flushing = false;
        if (pending.length) schedule();
        void mirror();
        return;
      }
    }
    throw new Error('競合が続いたため中断しました');
  } catch (e) {
    if (my !== session) return;
    pending.unshift(...fns); // 失われないよう戻して後で再試行
    setStatus('offline', e instanceof Error ? e.message : String(e));
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; void flush(); }, RETRY_DELAY);
  } finally {
    if (my === session) flushing = false;
  }
}

function schedule() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, FLUSH_DELAY);
}

function onEvent(ev: MessageEvent) {
  if (!hooks) return;
  let msg: { path: string; data: unknown };
  try {
    msg = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (msg.data == null) {
    if (isViewer() && msg.path === '/') setStatus('error', VIEW_MISSING);
    return;
  }
  // 未送信の操作がある間は採用しない（このあとの flush が最新の上に載せ直す）
  if (pending.length > 0 || flushing) return;
  if (msg.path === '/') {
    const doc = msg.data as RoomDoc;
    if (!doc.payload) return;
    // 部屋が作り直されていれば rev が戻っていても必ず採用する
    const recreated = doc.epoch !== localEpoch;
    if (!recreated && doc.rev <= localRev) return; // 自分の書き込みのエコーは無視
    take(doc);
    if (isViewer()) setStatus('online');
  } else {
    void refresh();
  }
}

async function refresh() {
  if (!cfg || !hooks) return;
  const my = session;
  try {
    const { doc } = await getDoc();
    if (my !== session) return;
    if (!doc?.payload && isViewer()) setStatus('error', VIEW_MISSING);
    if (!doc?.payload || pending.length > 0 || flushing) return;
    if (doc.epoch === localEpoch && doc.rev <= localRev) return;
    take(doc);
    if (isViewer()) setStatus('online');
  } catch { /* 次のイベントで拾う */ }
}

function connect() {
  if (!cfg) return;
  setStatus('connecting');
  if (es) es.close();
  es = new EventSource(roomUrl(cfg));
  lastEventAt = Date.now();
  const stamp = () => { lastEventAt = Date.now(); };
  es.addEventListener('put', onEvent as EventListener);
  es.addEventListener('patch', onEvent as EventListener);
  es.addEventListener('keep-alive', stamp);
  // 繋ぎ直した直後は取りこぼしがあり得るので、必ず最新を取り直す
  es.onopen = () => { stamp(); setStatus('online'); void refresh(); };
  // EventSource は自動で再接続するので、ここでは表示を切り替えるだけ
  es.onerror = () => setStatus('offline', '接続が切れました。再接続を試みています');
}

/*
 * スマホの画面が消えている間などに、エラーを出さないままストリームだけ死ぬことがある。
 * この状態はバッジが「同期中」のまま更新が止まるので運営が気づけない。
 * 生存を自前で見張り、死んでいたら繋ぎ直す。
 */
function streamDead(): boolean {
  return !es || es.readyState === 2 || Date.now() - lastEventAt > STALE_MS;
}

function watchdog() {
  if (!cfg) return;
  if (streamDead()) connect();
  void mirror();
}

// 端末が起きた/電波が戻った時は、待たずにその場で追いつく
function wake() {
  if (!cfg) return;
  if (streamDead()) connect();
  else void refresh();
  void flush();
  void mirror();
}

function bindWake() {
  if (wakeBound || typeof window === 'undefined') return;
  wakeBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
  });
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
}

/* ---------------- 公開API ---------------- */

// 部屋に接続する。部屋が空なら手元のデータで作り、データがあればそれを採用する。
// 閲覧用で参加したときは読むだけで、部屋が無くても作らない
export async function startSync(c: SyncConfig, h: Hooks): Promise<void> {
  stopSync();
  const my = session;
  cfg = c;
  hooks = h;
  etagSupported = true;
  viewRoom = c.role === 'view' ? '' : c.viewRoom ?? '';
  aiBox = c.role === 'view' ? undefined : c.aiBox;
  setStatus('connecting');
  try {
    const { etag, doc } = await getDoc();
    if (my !== session) return;
    if (doc?.payload) {
      take(doc);
    } else if (c.role === 'view') {
      setStatus('error', VIEW_MISSING); // 共有が再開されたら拾えるよう、接続は続ける
    } else {
      const body: RoomDoc = {
        rev: 1, epoch: newEpoch(), updatedAt: Date.now(), by: deviceId,
        payload: snapshot(h.getLocal()), viewRoom, aiBox,
      };
      const ok = await putDoc(body, etag);
      if (my !== session) return;
      if (ok) { localRev = 1; localEpoch = body.epoch; lastDoc = body; }
    }
  } catch (e) {
    if (my !== session) return;
    // 圏外で開いただけなら、つながり次第追いつけるよう接続の見張りは始めておく
    if (!(e instanceof TypeError)) {
      setStatus('error', e instanceof Error ? e.message : String(e));
      return;
    }
  }
  connect();
  bindWake();
  watchTimer = setInterval(watchdog, WATCH_INTERVAL);
  void mirror();
}

export function stopSync(): void {
  session++;
  if (es) { es.close(); es = null; }
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  cfg = null;
  hooks = null;
  pending = [];
  flushing = false;
  localRev = 0;
  localEpoch = undefined;
  viewRoom = '';
  aiBox = undefined;
  aiSeen = false;
  lastDoc = null;
  mirroring = false;
  mirroredKey = '';
}

// 大会データ以外の項目を編集用の部屋に書く。書く前の内容を返す
async function updateDoc(patch: Pick<RoomDoc, 'viewRoom' | 'aiBox'>): Promise<RoomDoc> {
  if (!cfg || !hooks || isViewer()) throw new Error('同期していません');
  const my = session;
  const c = cfg;
  const gone = () => { if (my !== session) throw new Error('同期が止まりました'); };
  for (let i = 0; i < 6; i++) {
    const { etag, doc } = await getDoc(c);
    gone();
    if (!doc?.payload) throw new Error('部屋が見つかりません');
    const body: RoomDoc = { ...doc, ...patch, rev: doc.rev + 1, updatedAt: Date.now(), by: deviceId };
    const ok = await putDoc(body, etag, c);
    gone();
    if (!ok) continue;
    // 未送信の操作があるときは、このあとの flush が最新に載せ直して取り込む
    if (pending.length === 0 && !flushing) take(body);
    return doc;
  }
  throw new Error('他の端末の操作と重なりました。もう一度お試しください');
}

/*
 * 閲覧用の部屋を決める（''で停止）。編集用の部屋に記録するので、
 * 編集する端末すべてが同じ閲覧用の部屋へ写すようになる。
 * 前の閲覧用の部屋は消す。前の合言葉やリンクでは、以後の進行は見られない。
 */
export async function setViewRoom(next: string): Promise<void> {
  const dbUrl = cfg?.dbUrl ?? '';
  const known = viewRoom;
  const old = (await updateDoc({ viewRoom: next })).viewRoom ?? known;
  if (viewRoom !== next) {
    viewRoom = next;
    hooks?.onView(next);
  }
  await mirror();
  if (old && old !== next) {
    // 写しを消すだけなので、失敗しても編集用のデータには影響しない
    const res = await fetch(roomUrl({ dbUrl, room: old }), { method: 'DELETE' }).catch(() => null);
    if (!res?.ok) throw new Error('設定は変わりましたが、前の閲覧用データを消せませんでした');
  }
}

// 暗号化したAI設定を編集する端末に配る（''で停止）
export async function setAiBox(box: string): Promise<void> {
  await updateDoc({ aiBox: box });
}

export function isSyncActive(): boolean {
  return cfg != null;
}

export function pushMutation(fn: (d: Data) => void): void {
  if (!cfg || isViewer()) return;
  pending.push(fn);
  schedule();
}

export function pendingCount(): number {
  return pending.length;
}

/*
 * 他の端末に共有する参加用リンク。
 * 区切りに「|」を使うと、LINEなどのメッセージアプリが自動リンクをそこで打ち切り、
 * 部屋コードの部分が欠けたリンクが相手に届くことがある。URLとして安全な文字だけで組む。
 */
export function joinLink(c: SyncConfig): string {
  const base = location.origin + location.pathname;
  return `${base}#${new URLSearchParams({ s: c.dbUrl, room: c.room }).toString()}`;
}

/*
 * 閲覧用のリンク。編集用と項目名を変えてあるのは、更新前のアプリで開かれたときに
 * 編集する端末として参加してしまわないようにするため（その場合は何も起きない）。
 */
export function viewLink(c: { dbUrl: string; room: string }): string {
  const base = location.origin + location.pathname.replace(/settings\/?$/, '');
  return `${base}#${new URLSearchParams({ v: c.room, db: c.dbUrl }).toString()}`;
}

export function parseJoinHash(hash: string): SyncConfig | null {
  const body = hash.replace(/^#/, '');
  if (!body) return null;

  const q = new URLSearchParams(body);
  const v = q.get('v'), db = q.get('db');
  if (v && db) {
    const dbUrl = normalizeDbUrl(db);
    return dbUrl ? { dbUrl, room: v, role: 'view' } : null;
  }
  const s = q.get('s'), room = q.get('room');
  if (s && room) {
    const dbUrl = normalizeDbUrl(s);
    return dbUrl ? { dbUrl, room } : null;
  }

  // 旧形式 #s=<URL>|<部屋コード> のリンクも引き続き開けるようにしておく
  if (hash.startsWith('#s=')) {
    const [u, r] = hash.slice(3).split('|');
    if (!u || !r) return null;
    const dbUrl = normalizeDbUrl(decodeURIComponent(u));
    const legacyRoom = decodeURIComponent(r);
    return dbUrl && legacyRoom ? { dbUrl, room: legacyRoom } : null;
  }
  return null;
}
