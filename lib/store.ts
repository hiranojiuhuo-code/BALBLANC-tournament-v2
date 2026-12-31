import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { AiConfig, BuiltMatchup, Data, MatchGender, SavePayload, SaveSlot } from './types';
import { defaultData, muId, muById, normalizePayload, sampleData, syncMatchups, uid } from './logic';
import {
  loadSyncConfig, pushMutation, saveSyncConfig, setAiBox, startSync, stopSync,
  type SyncConfig, type SyncStatus,
} from './sync';
import { openText, sealText } from './crypto';

export const LS_KEY = 'tennis_taikousen_v3';
export const LS_SAVES = 'tennis_taikousen_saves_v3';

// 旧単一HTML版（v2/v1）からのデータ引き継ぎ付きストレージ
const migratingStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === 'undefined') return null;
    const raw = localStorage.getItem(name);
    if (raw) return raw;
    for (const old of ['tennis_taikousen_v2', 'tennis_taikousen_v1']) {
      try {
        const s = localStorage.getItem(old);
        if (s) {
          const d = JSON.parse(s);
          if (d && Array.isArray(d.teams)) {
            const base = defaultData();
            return JSON.stringify({ state: { data: { ...base, ...d, ai: d.ai || base.ai } }, version: 0 });
          }
        }
      } catch { /* ignore */ }
    }
    return null;
  },
  setItem: (name, value) => {
    if (typeof window !== 'undefined') localStorage.setItem(name, value);
  },
  removeItem: (name) => {
    if (typeof window !== 'undefined') localStorage.removeItem(name);
  },
};

interface StoreState {
  data: Data;
  hydrated: boolean;
  boardMu: string; // 進行ボードで選択中の対抗戦（'__all' = 全対抗戦）
  syncStatus: SyncStatus;
  syncRoom: string;
  syncMsg: string;
  readOnly: boolean; // 閲覧用で参加している端末。大会データの変更を一切受け付けない
  viewRoom: string; // 編集する端末のみ。閲覧用の部屋（未設定なら空）
  aiShared: boolean; // 編集用の合言葉でAPIキーを共有中
  aiBorrowed: boolean; // この端末のAPIキーは共有で受け取ったもの
  setBoardMu: (id: string) => void;
  mutate: (fn: (d: Data) => void) => void;
  applySnapshot: (p: SavePayload) => void;
  applyExtraction: (built: BuiltMatchup[]) => string | null;
  resetAll: () => void;
  resetStatus: () => void;
  loadSample: () => void;
  saveAi: (ai: AiConfig) => Promise<void>;
  shareAi: () => Promise<void>;
  unshareAi: () => Promise<void>;
  enableSync: (c: SyncConfig) => Promise<void>;
  disableSync: () => void;
  initSync: () => void;
}

// 共有で最後に受け取った中身。自分のキーが共有元かどうかの判断に使う（保存はしない）
let sharedAi: AiConfig | null = null;
let aiSeq = 0;

async function openAi(pass: string, box: string): Promise<AiConfig | null> {
  const text = await openText(pass, box);
  if (!text) return null;
  try {
    const v = JSON.parse(text) as AiConfig;
    return ['gemini', 'claude', 'openai'].includes(v.provider) && v.key && typeof v.key === 'string'
      ? { provider: v.provider, key: v.key, model: String(v.model || '') }
      : null;
  } catch {
    return null;
  }
}

// 全データを置き換える操作も「変更関数」として表現する。こうしておくと
// 同期時にサーバの最新状態の上へそのまま載せ直せる。
function replaceAll(d: Data, p: SavePayload): void {
  d.teams = p.teams;
  d.players = p.players;
  d.matchups = p.matchups;
  d.matches = p.matches;
  d.courtCount = p.courtCount;
  d.title = p.title;
}

export const useStore = create<StoreState>()(
  persist(
    (set, get) => ({
      data: defaultData(),
      hydrated: false,
      boardMu: '__all',
      syncStatus: 'off',
      syncRoom: '',
      syncMsg: '',
      readOnly: false,
      viewRoom: '',
      aiShared: false,
      aiBorrowed: false,
      setBoardMu: (id) => set({ boardMu: id }),

      // ローカル優先: 手元に即反映し、同期中なら同じ操作を裏で送る
      mutate: (fn) => {
        // 編集ボタンは画面側で隠しているが、漏れがあっても変更されないようここで止める
        if (get().readOnly) return;
        set((s) => {
          const d = structuredClone(s.data);
          fn(d);
          return { data: d };
        });
        pushMutation(fn);
      },

      // 保存データ読込。ai（キー含む）は保持する
      applySnapshot: (p) => {
        const snap = structuredClone(p);
        get().mutate((d) => replaceAll(d, structuredClone(snap)));
        set({ boardMu: '__all' });
      },

      // 写真取り込み結果の反映（同名チームのid共有・左右入替の整合を含む）
      applyExtraction: (built) => {
        // 同期でやり直されても同じ結果になるよう、idは先に決めておく
        const pool = Array.from({ length: built.reduce((n, b) => n + b.matches.length * 4 + 4, 8) }, () => uid());
        let lastMid: string | null = null;

        const apply = (d: Data) => {
          let pi = 0;
          const nid = () => pool[pi++] ?? uid();
          const reg: Record<string, string> = {};
          const findTeamByName = (name: string) => {
            const n = (name || '').trim();
            return d.teams.find((t) => t.name.trim() === n)
              || d.teams.find((t) => t.name.trim().toLowerCase() === n.toLowerCase());
          };
          const getTeam = (name: string) => {
            let t = findTeamByName(name);
            if (!t) {
              t = { id: nid(), name: (name || 'チーム').trim() };
              d.teams.push(t);
            }
            return t;
          };
          const getP = (teamId: string, name: string, gender: MatchGender) => {
            const key = teamId + '|' + name;
            if (reg[key]) return reg[key];
            let p = d.players.find((x) => x.teamId === teamId && x.name === name);
            if (!p) {
              p = { id: nid(), teamId, name, gender };
              d.players.push(p);
            } else if (p.gender === 'X' && gender !== 'X') p.gender = gender;
            reg[key] = p.id;
            return p.id;
          };
          built.forEach((b) => {
            const ta = getTeam(b.aName), tb = getTeam(b.bName);
            const mid = muId(ta.id, tb.id);
            if (!muById(d, mid)) d.matchups.push({ id: mid, aId: ta.id, bId: tb.id });
            const mu = muById(d, mid)!;
            const aIsFirst = mu.aId === ta.id;
            d.matches = d.matches.filter((m) => m.matchupId !== mid); // この対抗戦は入れ替え
            b.matches.forEach((m, i) => {
              const taIds = m.aNames.map((n) => getP(ta.id, n, m.gender));
              const tbIds = m.bNames.map((n) => getP(tb.id, n, m.gender));
              d.matches.push({
                id: nid(), matchupId: mid, cat: m.cat, no: m.no, gender: m.gender, order: i,
                sideA: aIsFirst ? taIds : tbIds, sideB: aIsFirst ? tbIds : taIds,
                court: null, status: 'pending', scoreA: null, scoreB: null,
                startedAt: null, endedAt: null,
              });
            });
            lastMid = mid;
          });
          syncMatchups(d);
        };

        get().mutate(apply);
        return lastMid;
      },

      // リセット時も ai.key は保持
      resetAll: () => {
        const base = defaultData();
        get().mutate((d) => replaceAll(d, {
          teams: [], players: [], matchups: [], matches: [],
          courtCount: base.courtCount, title: base.title,
        }));
        set({ boardMu: '__all' });
      },

      resetStatus: () => {
        get().mutate((d) => {
          d.matches.forEach((m) => {
            m.status = 'pending';
            m.court = null;
            m.scoreA = null;
            m.scoreB = null;
            m.tbA = null;
            m.tbB = null;
            m.startedAt = null;
            m.endedAt = null;
            m.queuedAt = null;
          });
        });
      },

      loadSample: () => {
        const s = sampleData();
        get().mutate((d) => replaceAll(d, structuredClone(s)));
        set({ boardMu: '__all' });
      },

      /* ---------------- AIの設定とその共有 ---------------- */
      saveAi: async (ai) => {
        if (get().readOnly) return;
        const next: AiConfig = { ...ai, key: ai.key.trim(), model: ai.model.trim() };
        const { data, aiShared, aiBorrowed } = get();
        // 共有元の端末で変えたら、配っている中身も合わせて変える
        const source = aiShared && !aiBorrowed && !!sharedAi && sharedAi.key === data.ai.key;
        const keyChanged = next.key !== data.ai.key;
        set((s) => ({ data: { ...s.data, ai: next } }));
        if (aiBorrowed && keyChanged) {
          const cur = loadSyncConfig();
          if (cur) saveSyncConfig({ ...cur, aiBorrowed: false });
          set({ aiBorrowed: false });
        }
        if (source) {
          await (next.key ? get().shareAi() : get().unshareAi());
        } else if (!next.key && aiShared && sharedAi) {
          // 自分のキーを消したら、共有されているキーに切り替える
          const lent = sharedAi;
          const cur = loadSyncConfig();
          if (cur) saveSyncConfig({ ...cur, aiBorrowed: true });
          set((s) => ({ data: { ...s.data, ai: lent }, aiBorrowed: true }));
        }
      },

      shareAi: async () => {
        const pass = loadSyncConfig()?.pass;
        const { ai } = get().data;
        if (!pass || !ai.key) throw new Error('合言葉とAPIキーの両方が必要です');
        await setAiBox(await sealText(pass, JSON.stringify({ provider: ai.provider, key: ai.key, model: ai.model })));
      },

      unshareAi: () => setAiBox(''),

      /* ---------------- 端末間同期 ---------------- */
      enableSync: async (c) => {
        const prev = loadSyncConfig();
        // 前の部屋で借りていたキーを、別の部屋へ持ち越さない
        if (prev?.aiBorrowed && prev.room !== c.room) {
          set((s) => ({ data: { ...s.data, ai: { ...s.data.ai, key: '' } } }));
        }
        sharedAi = null;
        aiSeq++;
        saveSyncConfig(c);
        const view = c.role === 'view';
        set({
          syncRoom: c.room, syncStatus: 'connecting', syncMsg: '',
          readOnly: view, viewRoom: view ? '' : c.viewRoom ?? '',
          aiShared: !!c.aiBox, aiBorrowed: !!c.aiBorrowed,
        });
        await startSync(c, {
          getLocal: () => get().data,
          adopt: (p) =>
            set((s) => ({ data: { ...defaultData(), ...normalizePayload(p), ai: s.data.ai } })),
          onStatus: (st, msg) => set({ syncStatus: st, syncMsg: msg || '' }),
          onView: (room) => {
            const cur = loadSyncConfig();
            if (cur && cur.room === c.room) {
              // 別の端末が閲覧用の合言葉を変えたら、この端末が覚えている合言葉は古い
              saveSyncConfig({ ...cur, viewRoom: room, viewPass: cur.viewRoom === room ? cur.viewPass : undefined });
            }
            set({ viewRoom: room });
          },
          onAiBox: async (box) => {
            const my = ++aiSeq;
            const opened = box && c.pass ? await openAi(c.pass, box) : null;
            const cur = loadSyncConfig();
            if (my !== aiSeq || !cur || cur.room !== c.room) return; // 待つ間に状況が変わった
            sharedAi = opened;
            let borrowed = !!cur.aiBorrowed;
            const { ai } = get().data;
            // 自分でキーを入れている端末のキーは上書きしない
            if (opened && (!ai.key || (borrowed && cur.aiBox !== box))) {
              set((s) => ({ data: { ...s.data, ai: opened } }));
              borrowed = true;
            } else if (!box && borrowed) {
              set((s) => ({ data: { ...s.data, ai: { ...s.data.ai, key: '' } } }));
              borrowed = false;
            }
            saveSyncConfig({ ...cur, aiBox: box, aiBorrowed: borrowed });
            set({ aiShared: !!box, aiBorrowed: borrowed });
          },
        });
      },

      disableSync: () => {
        const { readOnly: wasViewer, aiBorrowed } = get();
        stopSync();
        saveSyncConfig(null);
        sharedAi = null;
        aiSeq++;
        // 借りていたキーは返す。自分で入れたキーはそのまま残る
        if (aiBorrowed) set((s) => ({ data: { ...s.data, ai: { ...s.data.ai, key: '' } } }));
        // 閲覧していた内容は借り物なので端末に残さない（APIキーは消さない）
        if (wasViewer) set((s) => ({ data: { ...defaultData(), ai: s.data.ai }, boardMu: '__all' }));
        set({ syncStatus: 'off', syncRoom: '', syncMsg: '', readOnly: false, viewRoom: '', aiShared: false, aiBorrowed: false });
      },

      // 起動時、保存済みの設定があれば自動で接続する
      initSync: () => {
        const c = loadSyncConfig();
        if (c) void get().enableSync(c);
      },
    }),
    {
      name: LS_KEY,
      storage: createJSONStorage(() => migratingStorage),
      partialize: (s) => ({ data: s.data }),
      // 同期を経由して配列が壊れた状態で保存されている場合があるので、読み込み時に必ず直す
      merge: (persisted, current) => {
        const p = (persisted || {}) as { data?: Partial<Data> };
        if (!p.data) return current;
        const base = defaultData();
        return {
          ...current,
          data: { ...base, ...normalizePayload(p.data), ai: { ...base.ai, ...(p.data.ai || {}) } },
        };
      },
      skipHydration: true, // SSG プリレンダとの hydration mismatch 回避。AppShell で手動 rehydrate
    },
  ),
);

/* ---------------- 保存スロット（名前付きスナップショット） ---------------- */
export function loadSaves(): SaveSlot[] {
  try {
    return JSON.parse(localStorage.getItem(LS_SAVES) || '[]') || [];
  } catch {
    return [];
  }
}

export function writeSaves(arr: SaveSlot[]): void {
  localStorage.setItem(LS_SAVES, JSON.stringify(arr));
}
