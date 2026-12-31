'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useStore } from '@/lib/store';
import { PASS_HASH, sha256hex } from '@/lib/crypto';
import {
  loadSyncConfig, normalizeDbUrl, normalizePass, parseJoinHash, peekRoom, viewRoomFromPass, type SyncConfig,
} from '@/lib/sync';
import { SYNC_DB_URL } from '@/lib/appConfig';
import type { Provider } from '@/lib/types';
import { Toaster, toast } from './Toast';
import { Button } from './Button';
import { Confirm } from './Modal';
import { SyncBadge } from './SyncBadge';
import { EmptyState } from './EmptyState';
import {
  BallLogo, IconBoard, IconCamera, IconChart, IconGear, IconList, IconMore, IconSave, IconTrophy, IconUsers,
} from './icons';

const TABS = [
  { href: '/', label: '進行ボード', short: 'ボード', icon: IconBoard },
  { href: '/matches', label: '試合一覧', short: '試合', icon: IconList },
  { href: '/standings', label: '順位表', short: '順位', icon: IconTrophy },
  { href: '/players', label: 'チーム・選手', short: '選手', icon: IconUsers },
  { href: '/stats', label: '個人成績', short: '成績', icon: IconChart },
  { href: '/import', label: '写真取り込み', short: '取込', icon: IconCamera },
  { href: '/saves', label: '保存データ', short: '保存', icon: IconSave },
  { href: '/settings', label: '設定', short: '設定', icon: IconGear },
];
const MOBILE_MAIN = TABS.slice(0, 4);
// 閲覧専用の端末では、データを作る・置き換える画面を出さない
const EDIT_ONLY = ['/import', '/saves', '/setup'];

function normPath(p: string | null): string {
  const s = (p || '/').replace(/\/+$/, '');
  return s === '' ? '/' : s;
}

async function joinRoom(join: SyncConfig) {
  await useStore.getState().enableSync(join);
  toast(join.role === 'view' ? '閲覧専用で参加しました' : `同期に参加しました（部屋 ${join.room.slice(0, 6)}…）`);
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const [locked, setLocked] = useState(true);
  const [more, setMore] = useState(false);
  const [joinAsk, setJoinAsk] = useState<SyncConfig | null>(null);
  const hydrated = useStore((s) => s.hydrated);
  const readOnly = useStore((s) => s.readOnly);
  const noData = useStore((s) => s.data.teams.length === 0 || s.data.matchups.length === 0);
  // 残り試合数は進行中いつでも気になるので、どの画面でもヘッダーに出す
  const matches = useStore((s) => s.data.matches);
  const totalMatches = matches.length;
  const remainingMatches = matches.filter((m) => m.status !== 'done').length;
  const pathname = normPath(usePathname());
  const tabs = readOnly ? TABS.filter((t) => !EDIT_ONLY.includes(t.href)) : TABS;
  const mobileMore = tabs.filter((t) => !MOBILE_MAIN.includes(t));

  // 部屋の内容を採用すると手元のデータは置き換わるので、進行データがあるなら黙って消さない。
  // 閲覧中の端末が持っているのは写しだけなので、確認は要らない
  const requestJoin = useCallback(async (join: SyncConfig) => {
    const { data: d, readOnly: viewing } = useStore.getState();
    if (!viewing && (d.matches.length > 0 || d.players.length > 0)) {
      setJoinAsk(join);
      return;
    }
    await joinRoom(join);
  }, []);

  /*
   * URLハッシュ（#s=参加リンク / #k=APIキー）を処理する。
   * リンクを踏んだ端末がすでにこのアプリを開いていると、同じURLのハッシュが変わるだけで
   * ブラウザは再読み込みしない。マウント時だけ見ていると「タップしたのに参加できていない」
   * のに同期バッジは前のままになるので、hashchange でも同じ処理を通す。
   */
  const consumeHash = useCallback(async () => {
    const hash = location.hash;
    const join = parseJoinHash(hash);
    if (join) {
      history.replaceState(null, '', location.pathname + location.search);
      const cur = loadSyncConfig();
      if (cur && cur.dbUrl === join.dbUrl && cur.room === join.room) {
        toast('すでにこの部屋に参加しています');
        return;
      }
      // 運営が自分で送った閲覧用リンクを試しに開いても、編集できる状態を失わないようにする
      if (cur && join.role === 'view' && cur.viewRoom === join.room) {
        toast('この端末は編集できる状態で参加しています');
        return;
      }
      await requestJoin(join);
      return;
    }
    // #k=APIキー&p=プロバイダ&m=モデル でキーを受け取る（設定リンク機能）
    if (hash.startsWith('#k=') && !useStore.getState().readOnly) {
      try {
        const q = new URLSearchParams(hash.slice(1));
        const k = q.get('k');
        if (k) {
          useStore.getState().mutate((d) => {
            // 共有リンク経由だと末尾に空白や改行が紛れ込むことがある。残すとGoogleに401で弾かれる
            d.ai.key = k.trim();
            const p = q.get('p');
            if (p) d.ai.provider = p as Provider;
            const m = q.get('m');
            if (m) d.ai.model = m.trim();
          });
          history.replaceState(null, '', location.pathname + location.search); // キーをURLから消す
          setTimeout(() => toast('APIキーを設定しました'), 400);
        }
      } catch { /* ignore */ }
    }
  }, [requestJoin]);

  useEffect(() => {
    if (localStorage.getItem('gate_ok') === PASS_HASH) setLocked(false);
    (async () => {
      await useStore.persist.rehydrate();
      useStore.setState({ hydrated: true });
      // 先に今の設定で繋いでおく（設定が無ければ何もしない）。参加リンクの確認を
      // キャンセルしたときに、元の部屋から切れたままにならないようにするため。
      useStore.getState().initSync();
      await consumeHash();
    })();
  }, [consumeHash]);

  // すでに開いている端末で参加リンクを踏んだ場合はここで拾う
  useEffect(() => {
    const onHash = () => { void consumeHash(); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [consumeHash]);

  useEffect(() => {
    setMore(false);
  }, [pathname]);

  const joinConfirm = joinAsk && (
    <Confirm
      message={joinAsk.role === 'view'
        ? '閲覧用の共有に参加します。\nこの端末では編集できなくなり、いまの進行データは共有されている内容に置き換わります。'
        : `別の部屋の参加リンクを開きました（部屋 ${joinAsk.room.slice(0, 6)}…）。\n参加すると、この端末の進行データは参加先の部屋の内容に置き換わります。`}
      okLabel="参加する"
      onOk={() => { void joinRoom(joinAsk); }}
      onClose={() => setJoinAsk(null)}
    />
  );

  // 閲覧専用の人に運営パスコードは渡さない。見るだけなら入口の鍵なしで通す
  if (locked && !readOnly) {
    return (
      <>
        <Gate onUnlock={() => setLocked(false)} onView={requestJoin} />
        {joinConfirm}
        <Toaster />
      </>
    );
  }

  const blockedPage = readOnly && EDIT_ONLY.includes(pathname);
  const waiting = readOnly && noData && pathname !== '/settings';

  const appTitle = 'BALBLANC 試合進行';

  return (
    <div className="min-h-dvh">
      {/* デスクトップ: 左サイドバー */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-line bg-panel/85 backdrop-blur md:flex">
        <div className="flex items-center gap-2.5 px-5 pb-4 pt-6">
          <span className="h-7 w-7 flex-none"><BallLogo /></span>
          <div className="min-w-0">
            <div className="truncate font-display text-[15px] font-extrabold leading-tight">{appTitle}</div>
            {totalMatches > 0 ? (
              <div className="font-num text-[10px] font-bold text-mute">
                残り <b className="text-ink">{remainingMatches}</b> / {totalMatches} 試合
              </div>
            ) : (
              <div className="text-[10px] font-bold tracking-widest text-mute">TAIKOUSEN BOARD</div>
            )}
          </div>
        </div>
        <nav className="flex flex-1 flex-col gap-1 overflow-y-auto px-3 pb-6">
          {tabs.map((t) => {
            const active = pathname === t.href;
            const Icon = t.icon;
            return (
              <Link
                key={t.href}
                href={t.href}
                className={`flex min-h-11 items-center gap-3 rounded-xl px-3.5 text-sm font-bold transition ${
                  active ? 'glow-neon bg-neon/12 text-neon' : 'text-mute hover:bg-panel2 hover:text-ink'
                }`}
              >
                <Icon width={19} height={19} />
                {t.label}
              </Link>
            );
          })}
        </nav>
        <div className="flex items-center justify-between gap-2 px-5 pb-5 text-[10px] text-mute/70">
          BALBLANC tournament v2
          <SyncBadge />
        </div>
      </aside>

      <div className="md:pl-60">
        {/* モバイル: 上部ヘッダー */}
        <header className="sticky top-0 z-30 border-b border-line bg-bg/90 pt-[env(safe-area-inset-top)] backdrop-blur md:hidden">
          <div className="flex items-center gap-2.5 px-4 py-3">
            <span className="h-6 w-6 flex-none"><BallLogo /></span>
            <h1 className="min-w-0 truncate font-display text-base font-extrabold">{appTitle}</h1>
            <div className="ml-auto flex flex-none items-center gap-2">
              {totalMatches > 0 && (
                <span className="font-num whitespace-nowrap rounded-md border border-line bg-panel2 px-1.5 py-0.5 text-[10px] font-bold text-mute">
                  残り <b className="text-ink">{remainingMatches}</b>
                </span>
              )}
              <SyncBadge />
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-5xl px-3 py-4 pb-28 md:px-6 md:py-6 md:pb-10">
          {!hydrated ? (
            <div className="p-10 text-center text-sm text-mute">読み込み中…</div>
          ) : blockedPage ? (
            <EmptyState title="閲覧専用で参加しています" desc="この画面は編集用の合言葉で参加した端末だけが使えます。">
              <Button href="/" variant="primary">進行ボードへ</Button>
            </EmptyState>
          ) : waiting ? (
            <EmptyState title="まだ大会データがありません" desc="運営が大会の準備をすると、ここに自動で表示されます。" />
          ) : children}
        </main>
      </div>

      {/* モバイル: 下部タブバー */}
      <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-panel/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
        <div className="grid grid-cols-5">
          {MOBILE_MAIN.map((t) => {
            const active = pathname === t.href;
            const Icon = t.icon;
            return (
              <Link
                key={t.href}
                href={t.href}
                className={`flex min-h-14 flex-col items-center justify-center gap-0.5 text-[10px] font-bold ${
                  active ? 'text-neon' : 'text-mute'
                }`}
              >
                <Icon width={21} height={21} />
                {t.short}
              </Link>
            );
          })}
          <button
            type="button"
            onClick={() => setMore(true)}
            className={`flex min-h-14 flex-col items-center justify-center gap-0.5 text-[10px] font-bold ${
              mobileMore.some((t) => pathname === t.href) ? 'text-neon' : 'text-mute'
            }`}
          >
            <IconMore width={21} height={21} />
            その他
          </button>
        </div>
      </nav>

      {/* モバイル: その他シート */}
      {more && (
        <div className="fixed inset-0 z-50 bg-black/60 md:hidden" onClick={() => setMore(false)}>
          <div
            className="anim-modal absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-line bg-panel p-4 pb-[calc(20px+env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line" />
            <div className="grid grid-cols-2 gap-2">
              {mobileMore.map((t) => {
                const Icon = t.icon;
                const active = pathname === t.href;
                return (
                  <Link
                    key={t.href}
                    href={t.href}
                    className={`flex min-h-14 items-center gap-3 rounded-xl border px-4 text-sm font-bold ${
                      active ? 'border-neon/50 bg-neon/10 text-neon' : 'border-line bg-panel2 text-ink'
                    }`}
                  >
                    <Icon width={20} height={20} />
                    {t.label}
                  </Link>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {joinConfirm}

      <Toaster />
    </div>
  );
}

const DB_URL = normalizeDbUrl(SYNC_DB_URL);

/*
 * 入口。運営は運営パスコード、見るだけの人は閲覧用の合言葉で入る。
 * 合言葉は日本語でも決められるので、閲覧側は変換が効く普通の入力欄にする。
 */
function Gate({ onUnlock, onView }: { onUnlock: () => void; onView: (c: SyncConfig) => Promise<void> }) {
  const [view, setView] = useState(false);
  const [v, setV] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => ref.current?.focus(), 100);
    return () => clearTimeout(t);
  }, [view]);

  function fail(msg: string) {
    setErr(msg);
    ref.current?.focus();
  }

  async function tryUnlock() {
    const h = await sha256hex(v);
    if (h === PASS_HASH) {
      localStorage.setItem('gate_ok', PASS_HASH);
      onUnlock();
    } else {
      setV('');
      fail('パスコードが違います');
    }
  }

  async function tryView() {
    const p = normalizePass(v);
    if (!p || busy) return;
    setBusy(true);
    setErr('');
    try {
      const c: SyncConfig = { dbUrl: DB_URL, room: await viewRoomFromPass(p), pass: p, role: 'view' };
      if (await peekRoom(c)) await onView(c);
      else fail('この合言葉の共有が見つかりません');
    } catch {
      fail('接続できませんでした。電波を確認してください');
    } finally {
      setBusy(false);
    }
  }

  const submit = view ? tryView : tryUnlock;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-bg p-5">
      <div className="anim-modal w-full max-w-xs rounded-3xl border border-line border-t-2 border-t-neon bg-panel p-8 text-center shadow-2xl">
        <div className="mx-auto mb-4 h-14 w-14"><BallLogo /></div>
        <h2 className="font-display text-xl font-extrabold">BALBLANC 試合進行</h2>
        <p className="mb-5 mt-1 text-xs text-mute">
          {view ? '閲覧用の合言葉を入力してください' : '運営パスコードを入力してください'}
        </p>
        <input
          key={view ? 'view' : 'op'}
          ref={ref}
          type={view ? 'text' : 'password'}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={view ? '閲覧用の合言葉' : 'パスコード'}
          className={`input mb-3 text-center text-lg ${view ? '' : 'tracking-widest'}`}
          value={v}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
          }}
        />
        <Button variant="primary" className="w-full" disabled={busy} onClick={submit}>
          {busy ? '確認中…' : view ? '見る' : '入る'}
        </Button>
        <div className="mt-3 min-h-5 text-[13px] font-bold text-bad">{err}</div>
        {DB_URL && (
          <button
            type="button"
            className="mt-1 min-h-11 text-xs font-bold text-cyan underline"
            onClick={() => { setView(!view); setV(''); setErr(''); }}
          >
            {view ? '運営の方はこちら' : '見るだけの方はこちら'}
          </button>
        )}
      </div>
    </div>
  );
}
