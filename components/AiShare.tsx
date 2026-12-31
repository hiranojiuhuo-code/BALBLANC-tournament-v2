'use client';

import React, { useState } from 'react';
import { useStore } from '@/lib/store';
import { loadSyncConfig } from '@/lib/sync';
import { Banner } from './Card';
import { Button } from './Button';
import { Confirm } from './Modal';
import { toast } from './Toast';

/*
 * APIキーを、編集用の合言葉で参加している端末に配る。
 * 費用や利用枠はキーの持ち主にかかるので、自動では配らず、持ち主が押したときだけ始める。
 */
export function AiShare() {
  const hasKey = useStore((s) => !!s.data.ai.key);
  const shared = useStore((s) => s.aiShared);
  const borrowed = useStore((s) => s.aiBorrowed);
  const status = useStore((s) => s.syncStatus);
  const shareAi = useStore((s) => s.shareAi);
  const unshareAi = useStore((s) => s.unshareAi);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [ask, setAsk] = useState<'share' | 'stop' | null>(null);

  if (borrowed || (!hasKey && !shared)) return null;
  const online = status === 'online';
  const hasPass = status !== 'off' && !!loadSyncConfig()?.pass;

  async function run(fn: () => Promise<void>, ok: string) {
    setBusy(true);
    setErr('');
    try {
      await fn();
      toast(ok);
    } catch (e) {
      setErr(`変更できませんでした（${e instanceof Error ? e.message : String(e)}）`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 rounded-xl border border-line bg-panel2 p-3">
      <div className="mb-1 text-[13px] font-extrabold">編集する人とキーを共有</div>
      <p className="mb-2.5 mt-0 text-[11px] leading-relaxed text-mute">
        {shared && !hasKey && !hasPass
          ? 'キーは共有されていますが、この端末はリンクで参加しているため受け取れません。同期を停止して、編集用の合言葉で参加し直すと使えます。'
          : shared
          ? '共有中です。編集用の合言葉を入れた端末は、キーを貼り付けなくても写真を取り込めます。'
          : '共有すると、ほかの端末は編集用の合言葉を入れるだけで写真を取り込めます。キーは合言葉で暗号化して送り、見るだけの人には渡りません。'}
      </p>
      {shared ? (
        <Button variant="ghost" disabled={busy || !online} onClick={() => setAsk('stop')}>共有をやめる</Button>
      ) : hasPass ? (
        <Button variant="primary" disabled={busy || !online} onClick={() => setAsk('share')}>
          {busy ? '共有中…' : 'このキーを共有する'}
        </Button>
      ) : (
        <p className="m-0 text-[11px] font-bold text-mute">
          先に、上の「端末間の同期」で編集用の合言葉を入れて同期を始めてください。
        </p>
      )}
      {err && <Banner variant="danger" className="mt-2.5">{err}</Banner>}

      {ask && (
        <Confirm
          message={ask === 'share'
            ? '保存済みのAPIキーを共有しますか？\n編集用の合言葉を知っている人は全員、このキーを使えるようになります。利用枠や料金は、キーの持ち主の分として数えられます。'
            : 'キーの共有をやめますか？\n共有で受け取った端末からは、次につながったときにキーが消えます。'}
          okLabel={ask === 'share' ? '共有する' : 'やめる'}
          danger={ask === 'stop'}
          onOk={() => {
            void (ask === 'share' ? run(shareAi, 'キーを共有しました') : run(unshareAi, '共有をやめました'));
          }}
          onClose={() => setAsk(null)}
        />
      )}
    </div>
  );
}
