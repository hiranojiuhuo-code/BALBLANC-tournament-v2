'use client';

import React, { useState } from 'react';
import { useStore } from '@/lib/store';
import {
  MIN_PASS_LEN, loadSyncConfig, normalizePass, peekRoom, saveSyncConfig, setViewRoom, viewLink, viewRoomFromPass,
  type SyncConfig,
} from '@/lib/sync';
import { Banner } from './Card';
import { Button } from './Button';
import { Confirm } from './Modal';
import { toast } from './Toast';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/*
 * 閲覧だけの人に渡す合言葉の設定。編集する端末にだけ出す。
 * 決めた時点で閲覧用の写しが作られ、以後の変更は自動で写される（lib/sync.ts の mirror）。
 */
export function ViewShare({ cfg, onCopy, onChanged }: {
  cfg: SyncConfig;
  onCopy: (text: string, okMsg: string) => void;
  onChanged: () => void;
}) {
  const room = useStore((s) => s.viewRoom);
  const online = useStore((s) => s.syncStatus === 'online');
  const [pass, setPass] = useState('');
  const [editing, setEditing] = useState(false);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [askStop, setAskStop] = useState(false);

  async function apply(next: string, viewPass: string | undefined, okMsg: string) {
    setBusy(true);
    setErr('');
    try {
      await setViewRoom(next);
      toast(okMsg);
      setPass('');
      setEditing(false);
    } catch (e) {
      setErr(`${errText(e)}`);
    } finally {
      // 前の写しの削除だけ失敗した場合も、新しい設定自体は有効なので合言葉は覚えておく
      const cur = loadSyncConfig();
      if (cur && next && cur.viewRoom === next) saveSyncConfig({ ...cur, viewPass });
      setBusy(false);
      onChanged();
    }
  }

  async function save() {
    const p = normalizePass(pass);
    setErr('');
    if (p.length < MIN_PASS_LEN) { setErr(`閲覧用の合言葉は${MIN_PASS_LEN}文字以上にしてください。`); return; }
    if (cfg.pass && p === cfg.pass) { setErr('編集用と同じ合言葉は使えません。別の合言葉にしてください。'); return; }
    setBusy(true);
    try {
      const next = await viewRoomFromPass(p);
      if (next !== room && (await peekRoom({ dbUrl: cfg.dbUrl, room: next }))) {
        setErr('この合言葉はすでに別の共有で使われています。別の合言葉にしてください。');
        return;
      }
      await apply(next, p, '閲覧用の合言葉を設定しました');
    } catch (e) {
      setErr(`設定できませんでした（${errText(e)}）。電波を確認してください。`);
    } finally {
      setBusy(false);
    }
  }

  const form = (
    <>
      <input
        type="text"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder="例: balblanc-mirudake"
        aria-label="閲覧用の合言葉"
        className="input mb-2"
        value={pass}
        onChange={(e) => setPass(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !busy && online) void save(); }}
      />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy || !online} onClick={save}>
          {busy ? '設定中…' : room ? 'この合言葉に変更' : '閲覧用の合言葉を設定'}
        </Button>
        {room && <Button variant="ghost" onClick={() => { setEditing(false); setPass(''); setErr(''); }}>やめる</Button>}
      </div>
    </>
  );

  return (
    <div className="mt-4 rounded-xl border border-line bg-panel2 p-3">
      <div className="mb-1 text-[13px] font-extrabold">見るだけの人への共有</div>
      <p className="mb-2.5 mt-0 text-[11px] leading-relaxed text-mute">
        編集用とは別の合言葉を決めて渡すと、進行・順位・成績を<b>見ることだけ</b>できます。
        運営パスコードは教えなくて大丈夫です。
      </p>

      {!room ? form : (
        <>
          {cfg.viewPass ? (
            <div className="mb-2.5 flex items-center gap-2">
              <div className="min-w-0 flex-1 break-all rounded-xl border border-line bg-panel px-3 py-2 text-sm font-extrabold">
                {show ? cfg.viewPass : '•'.repeat(Math.min(cfg.viewPass.length, 12))}
              </div>
              <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>{show ? '隠す' : '表示'}</Button>
            </div>
          ) : (
            <Banner className="mb-2.5">
              閲覧用の合言葉は設定済みです（合言葉の文字は、設定した端末でだけ確認できます）。
            </Banner>
          )}
          {editing ? form : (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() => onCopy(viewLink({ dbUrl: cfg.dbUrl, room }), '閲覧用リンクをコピーしました')}
              >
                閲覧用リンクをコピー
              </Button>
              <Button variant="ghost" disabled={busy || !online} onClick={() => setEditing(true)}>合言葉を変更</Button>
              <Button variant="ghost" disabled={busy || !online} onClick={() => setAskStop(true)}>閲覧を終了</Button>
            </div>
          )}
        </>
      )}
      {err && <Banner variant="danger" className="mt-2.5">{err}</Banner>}

      {askStop && (
        <Confirm
          message={'閲覧用の共有を終了しますか？\n閲覧している人には、これ以降の進行が届かなくなります。編集用のデータはそのままです。'}
          okLabel="終了する"
          danger
          onOk={() => { void apply('', undefined, '閲覧用の共有を終了しました'); }}
          onClose={() => setAskStop(false)}
        />
      )}
    </div>
  );
}
