import { create } from "zustand";
import { devtools } from "zustand/middleware";
import type { Paper } from "../../shared/schemas/index";
import { isValidAuthorAffiliations } from "../../shared/utils/authorAffiliations";
import type { LuminaDB } from "../db/db";
import type { StoredPaper } from "../db/schema";
import {
  notifyDbChange,
  reloadUnlessChanged,
  subscribeDbChanges,
  subscribeResumeSerially,
} from "../lib/dbChangeChannel";
import {
  createDefaultPaperIndexClient,
  type PaperIndexClient,
  PaperLoadError,
} from "../lib/paperIndex/client";
import {
  mergePapersDesc,
  type PaperListItem,
  type PaperSearchMatches,
  type PaperSearchSource,
  toPaperListItem,
  toStoredPaper,
} from "../lib/paperIndex/core";

/**
 * 保存済み論文の読み込み状態
 * - idle: 未開始
 * - loading: 段階的に読み込み中（一覧は読み込み済みの分だけ表示する）
 * - ready: 全件の準備完了（検索・同期はここから）
 * - error: 読み込み失敗・検索用データが使えない（再試行できる）
 */
export type PaperLoadStatus = "idle" | "loading" | "ready" | "error";

/**
 * paperStore の状態型
 */
interface PaperState {
  /** 一覧用の論文（公開日の降順。Embedding 本体は持たず、検索用索引にだけ置く） */
  papers: PaperListItem[];
  /** 保存済み論文の読み込み状態 */
  loadStatus: PaperLoadStatus;
  /** 読み込み済みの件数 */
  loadedCount: number;
  /** 保存済みの総件数（読み込み開始直後は null） */
  totalCount: number | null;
  /** 読み込みの失敗 */
  loadError: Error | null;
  /** 全件の準備が終わるまで true（読み込み失敗時は false） */
  isLoading: boolean;
  /** DBインスタンス（内部用） */
  _db: LuminaDB | null;
  /** 検索用索引のクライアント（内部用） */
  _index: PaperIndexClient | null;
}

/**
 * paperStore のアクション型
 */
export interface PaperEmbeddingUpdate {
  id: string;
  title: string;
  abstract: string;
  embedding: number[];
}

interface PaperActions {
  /** 論文を追加する（既存の場合は更新）。全件の準備完了を待ってから保存する */
  addPaper: (paper: Paper) => Promise<void>;
  /** 複数の論文を一括追加する。全件の準備完了を待ってから保存する */
  addPapers: (papers: Paper[], options?: { source: "cache" }) => Promise<void>;
  /** 生成元を照合し、現在のメタデータを保ってEmbeddingだけを保存する */
  savePaperEmbeddings: (updates: PaperEmbeddingUpdate[]) => Promise<void>;
  /** 取得元の著者・更新日を照合し、本文で確認した論文単位の所属だけを保存する */
  savePaperAffiliationEvidence: (
    id: string,
    authors: string[],
    updatedAt: Date,
    evidence: NonNullable<Paper["paperAffiliationEvidence"]>
  ) => Promise<void>;
  /** IDで論文を取得する */
  getPaperById: (id: string) => PaperListItem | undefined;
  /** 全件の準備完了を待ってから検索用索引を検索する（signal で中止すると索引での計算も打ち切る） */
  searchPapers: (
    queryEmbedding: number[],
    scoreThreshold: number,
    limit: number,
    signal?: AbortSignal
  ) => Promise<PaperSearchMatches>;
  /** 読み込みをやり直す（失敗時の再試行。表示中の一覧は消さずに統合する） */
  retryLoad: () => Promise<void>;
}

type PaperStore = PaperState & PaperActions;

/** 先頭バッチの後、一覧へ反映する最短間隔（ms）。バッチごとの再描画を間引く */
const BATCH_FLUSH_INTERVAL_MS = 300;

/** 読み込みの世代（再試行で古い読み込みの結果を採用しないため） */
let loadGeneration = 0;

/**
 * この保存時刻までの論文は、IndexedDB から読んで一覧と索引に反映済み（Issue #137）
 * 全件の読み込みと復帰時の読み込みでだけ進める（自タブの保存や別タブの通知では、
 * その前の保存を受け取り損ねていないと言えないため）。
 */
let readSavedAt = 0;

/** 復帰時の読み込みで1回に読む件数（Embedding を含むため、大きな差分を一度に読まない） */
const RESUME_BATCH_SIZE = 2000;
let resumeBatchSize = RESUME_BATCH_SIZE;

/** 実行中の読み込みの Promise を resolve する（新しい読み込みに置き換えられたときに呼ぶ） */
let resolveCurrentLoad: (() => void) | null = null;

/** 索引クライアントの生成関数（initializePaperStore で差し替えられる。再試行でも使う） */
let createIndexClient: (db: LuminaDB) => PaperIndexClient = createDefaultPaperIndexClient;

/** 計測用のマーク（console には出さない） */
const markPerformance = (name: string) => {
  if (typeof performance !== "undefined" && typeof performance.mark === "function") {
    performance.mark(name);
  }
};

/**
 * 保存済み論文の全件準備完了を待つ
 *
 * ready なら即 resolve、error なら reject、読み込み中・未開始なら完了か失敗まで待つ。
 * 呼び出しごとに購読して Promise を作る（共有 Promise の未処理 reject を出さないため）。
 */
export const whenPapersReady = (): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const settle = (state: PaperState): boolean => {
      if (state.loadStatus === "ready") {
        resolve();
        return true;
      }
      if (state.loadStatus === "error") {
        reject(state.loadError ?? new PaperLoadError("保存済みの論文を読み込めませんでした"));
        return true;
      }
      return false;
    };
    if (settle(usePaperStore.getState())) return;
    const unsubscribe = usePaperStore.subscribe((state) => {
      if (settle(state)) unsubscribe();
    });
  });

/**
 * 保存する論文を組み立てる。
 * Embedding を持たない論文（一覧用の論文を元にした更新など）で、保存済みの Embedding を消さない。
 */
const sameAuthors = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((author, index) => author === right[index]);

const mergeStoredPapers = (
  existing: (StoredPaper | undefined)[],
  papers: Paper[],
  source?: "cache"
): Paper[] =>
  papers.map((incoming, index) => {
    const paper = toStoredPaper(incoming);
    const current = existing[index];
    const validIncoming = isValidAuthorAffiliations(paper.authors, paper.authorAffiliations);
    if (source === "cache" && current) {
      return current.authorAffiliations === undefined &&
        sameAuthors(current.authors, paper.authors) &&
        validIncoming
        ? { ...current, authorAffiliations: paper.authorAffiliations }
        : current;
    }
    if (!validIncoming) {
      delete paper.authorAffiliations;
      if (
        incoming.authorAffiliations === undefined &&
        current &&
        sameAuthors(current.authors, paper.authors) &&
        isValidAuthorAffiliations(current.authors, current.authorAffiliations)
      ) {
        paper.authorAffiliations = current.authorAffiliations;
      }
    }
    if (current) {
      if (
        !sameAuthors(current.authors, paper.authors) ||
        current.updatedAt.getTime() !== paper.updatedAt.getTime()
      ) {
        delete paper.paperAffiliationEvidence;
      } else if (
        paper.paperAffiliationEvidence === undefined &&
        current.paperAffiliationEvidence !== undefined
      ) {
        paper.paperAffiliationEvidence = current.paperAffiliationEvidence;
      }
    }
    if ((!paper.embedding || paper.embedding.length === 0) && current?.embedding?.length) {
      paper.embedding = current.embedding;
    }
    return paper;
  });

/**
 * paperStore - 論文データの管理
 *
 * Zustand + IndexedDB永続化。
 * 一覧用の論文だけを保持し、Embedding と類似度計算は検索用索引（Web Worker）に任せる。
 */
export const usePaperStore = create<PaperStore>()(
  devtools(
    (set, get) => {
      /**
       * 論文を保存し、索引・一覧へ反映する。
       * 不変条件: 索引への反映（upsert の送信）は一覧の更新より前に行う
       * （一覧の更新で再計算した検索が、更新後の索引を参照するため）。
       */
      const publishPapers = (db: LuminaDB, stored: StoredPaper[]) => {
        get()._index?.upsert(stored);
        set((state) => ({ papers: mergePapersDesc(state.papers, stored.map(toPaperListItem)) }));
        notifyDbChange(db, { table: "papers", paperIds: stored.map((p) => p.id) });
      };

      const savePapers = async (papers: Paper[], source?: "cache"): Promise<void> => {
        const db = get()._db;
        if (!db) throw new Error("DB not initialized");
        // 読み込み中の書き込みで既存論文を新規と取り違えないよう、全件の準備完了を待つ
        await whenPapersReady();
        if (papers.length === 0) return;

        // 保存済み Embedding の読み取りと保存を1つのトランザクションで行う（間に入った補完を上書きしない）
        const stored = await db.transaction("rw", db.papers, async () => {
          const existing = await db.papers.bulkGet(papers.map((paper) => paper.id));
          const merged = mergeStoredPapers(existing, papers, source);
          // 保存済みのまま変わらない論文（キャッシュの再利用）は書き直さない
          // （保存時刻が進むと、他のタブが復帰時に読み直すため）
          const unchanged = existing.filter((current, i) => current && current === merged[i]);
          const written = await db.putPapers(merged.filter((paper, i) => paper !== existing[i]));
          return [...(unchanged as StoredPaper[]), ...written];
        });
        publishPapers(db, stored);
      };

      return {
        // State
        papers: [],
        loadStatus: "idle",
        loadedCount: 0,
        totalCount: null,
        loadError: null,
        isLoading: false,
        _db: null,
        _index: null,

        // Actions
        addPaper: (paper) => savePapers([paper]),

        addPapers: (papers, options) => savePapers(papers, options?.source),

        savePaperEmbeddings: async (updates) => {
          const db = get()._db;
          if (!db) throw new Error("DB not initialized");
          await whenPapersReady();
          if (updates.length === 0) return;
          const stored = await db.transaction("rw", db.papers, async () => {
            const current = await db.papers.bulkGet(updates.map((update) => update.id));
            const merged = updates.map((update, index) => {
              const paper = current[index];
              if (!paper || paper.title !== update.title || paper.abstract !== update.abstract) {
                throw new Error(`Embedding source changed or paper deleted: ${update.id}`);
              }
              return { ...paper, embedding: update.embedding };
            });
            return db.putPapers(merged);
          });
          publishPapers(db, stored);
        },

        savePaperAffiliationEvidence: async (id, authors, updatedAt, evidence) => {
          const db = get()._db;
          if (!db) throw new Error("DB not initialized");
          await whenPapersReady();
          const stored = await db.transaction("rw", db.papers, async () => {
            const current = await db.papers.get(id);
            if (
              !current ||
              !sameAuthors(current.authors, authors) ||
              current.updatedAt.getTime() !== updatedAt.getTime()
            ) {
              throw new Error(`Affiliation source changed or paper deleted: ${id}`);
            }
            return db.putPapers([{ ...current, paperAffiliationEvidence: evidence }]);
          });
          publishPapers(db, stored);
        },

        getPaperById: (id) => {
          return get().papers.find((p) => p.id === id);
        },

        searchPapers: async (queryEmbedding, scoreThreshold, limit, signal) => {
          await whenPapersReady();
          const index = get()._index;
          if (!index) throw new PaperLoadError("検索用データがありません。再読み込みしてください");
          return index.search(queryEmbedding, scoreThreshold, limit, signal);
        },

        retryLoad: async () => {
          const db = get()._db;
          if (!db) throw new Error("DB not initialized");
          await startPaperLoad(db);
        },
      };
    },
    { name: "paper-store" }
  )
);

/**
 * 検索の実行元（paperStore の索引を使う）
 * useSemanticSearch の既定値。全件の準備完了を待ってから検索する。
 */
export const paperStoreSearchSource: PaperSearchSource = {
  isReady: () => usePaperStore.getState().loadStatus === "ready",
  whenReady: whenPapersReady,
  search: (queryEmbedding, scoreThreshold, limit, signal) =>
    usePaperStore.getState().searchPapers(queryEmbedding, scoreThreshold, limit, signal),
};

/**
 * 保存済み論文の読み込みを開始する
 *
 * 一覧は先頭バッチを即時に、以降は BATCH_FLUSH_INTERVAL_MS 間隔でまとめて反映する。
 * 再試行時は表示中の一覧を消さず、届いたバッチを統合する。
 *
 * @returns ready・error になったとき、または新しい読み込みに置き換えられたときに resolve する（reject しない）
 */
const startPaperLoad = (db: LuminaDB): Promise<void> => {
  // 置き換えられる読み込みの結果は採用しないが、待っている呼び出し元は待たせ続けない
  resolveCurrentLoad?.();
  resolveCurrentLoad = null;
  loadGeneration += 1;
  const generation = loadGeneration;
  const isCurrent = () => generation === loadGeneration;

  usePaperStore.getState()._index?.dispose();
  readSavedAt = 0;
  usePaperStore.setState({
    _db: db,
    _index: null,
    loadStatus: "loading",
    isLoading: true,
    loadError: null,
    loadedCount: 0,
    totalCount: null,
  });

  return new Promise<void>((resolve) => {
    resolveCurrentLoad = resolve;
    /** 一覧へ未反映のバッチ */
    let pending: PaperListItem[] = [];
    let pendingLoadedCount = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFlushAt = 0;
    let hasFlushed = false;
    /** 読み込んだ論文の保存時刻の最大値（全件を1つのトランザクションで読むため、これ以下は読み漏れがない） */
    let loadedSavedAt = 0;

    const flush = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!isCurrent() || pending.length === 0) return;
      const incoming = pending;
      pending = [];
      lastFlushAt = Date.now();
      usePaperStore.setState((state) => ({
        papers: mergePapersDesc(state.papers, incoming),
        loadedCount: pendingLoadedCount,
      }));
      if (!hasFlushed) {
        hasFlushed = true;
        markPerformance("lumina:first-papers-rendered");
      }
    };

    const fail = (error: Error) => {
      flush();
      if (!isCurrent()) return;
      usePaperStore.setState({ loadStatus: "error", isLoading: false, loadError: error });
      resolve();
    };

    let index: PaperIndexClient;
    try {
      index = createIndexClient(db);
    } catch (error) {
      fail(
        new PaperLoadError(
          `検索用データを準備できませんでした: ${error instanceof Error ? error.message : String(error)}`
        )
      );
      return;
    }
    usePaperStore.setState({ _index: index });

    index.load({
      onProgress: (total) => {
        if (isCurrent()) usePaperStore.setState({ totalCount: total });
      },
      onBatch: (papers, loadedCount) => {
        if (!isCurrent()) return;
        for (const paper of papers) loadedSavedAt = Math.max(loadedSavedAt, paper.savedAt ?? 0);
        pending = pending.concat(papers);
        pendingLoadedCount = loadedCount;
        const elapsed = Date.now() - lastFlushAt;
        if (!hasFlushed || elapsed >= BATCH_FLUSH_INTERVAL_MS) {
          flush();
        } else if (flushTimer === null) {
          flushTimer = setTimeout(flush, BATCH_FLUSH_INTERVAL_MS - elapsed);
        }
      },
      onLoaded: (loadedCount) => {
        pendingLoadedCount = loadedCount;
        flush();
        if (!isCurrent()) return;
        readSavedAt = loadedSavedAt;
        usePaperStore.setState({
          loadStatus: "ready",
          isLoading: false,
          loadedCount,
          totalCount: loadedCount,
        });
        markPerformance("lumina:papers-ready");
        resolve();
      },
      // 完了後に索引が使えなくなった場合も error にする（一覧は残し、再試行で読み込み直す）
      onError: fail,
    });
  });
};

/**
 * paperStoreを初期化する
 * 保存済みの論文を検索用索引（Web Worker）で段階的に読み込み、一覧へ反映する。
 * 描画を待たせないため、呼び出し元は戻り値を待たなくてよい。
 *
 * @param db LuminaDBインスタンス
 * @param options createIndexClient: 索引クライアントの生成関数（テスト用。既定は Worker）
 *   resumeBatchSize: 復帰時の読み込みで1回に読む件数（テスト用）
 * @returns ready または error になったら resolve する（reject しない）
 */
export const initializePaperStore = (
  db: LuminaDB,
  options: {
    createIndexClient?: (db: LuminaDB) => PaperIndexClient;
    resumeBatchSize?: number;
  } = {}
): Promise<void> => {
  createIndexClient = options.createIndexClient ?? createDefaultPaperIndexClient;
  resumeBatchSize = options.resumeBatchSize ?? RESUME_BATCH_SIZE;
  usePaperStore.setState({ papers: [] });
  unsubscribeRemoteChanges?.();
  const unsubscribeChanges = subscribeDbChanges(db, "papers", ({ paperIds }) => {
    reloadPapers(db, paperIds).catch((error: unknown) => {
      console.warn("Failed to reload papers changed in another tab", error);
    });
  });
  // bfcache・凍結中は通知が届かないことがあるため、復帰時に保存時刻の差分を読む
  const unsubscribeResume = subscribeResumeSerially(() => reloadPapersSavedSinceLastRead(db));
  unsubscribeRemoteChanges = () => {
    unsubscribeChanges();
    unsubscribeResume();
  };
  return startPaperLoad(db);
};

/** 別タブの変更の購読の解除関数（再初期化で二重に購読しないため） */
let unsubscribeRemoteChanges: (() => void) | null = null;

// 開発時の HMR でモジュールが置き換わるとき、古いストアへの購読を解除する
import.meta.hot?.dispose(() => unsubscribeRemoteChanges?.());

/**
 * 別タブで保存された論文を IndexedDB から読み直し、索引・一覧へ反映する（全件は読み直さない）
 *
 * 全件の準備完了を待ってから反映する（読み込み中の索引・一覧と二重にしない）。
 * 読み込みに失敗している間は反映しない（再試行の読み込みで DB から読み直される）。
 * 読み直しの間に自タブの保存が一覧を更新した場合は読み直す（古い内容で上書きしない）。
 */
const reloadPapers = async (db: LuminaDB, paperIds: string[]): Promise<void> => {
  try {
    await whenPapersReady();
  } catch {
    return;
  }
  await reloadUnlessChanged(
    () => usePaperStore.getState().papers,
    async () =>
      (await db.papers.bulkGet(paperIds)).filter((paper): paper is Paper => paper !== undefined),
    applyReadPapers
  );
};

/** IndexedDB から読み直した論文を索引・一覧へ反映する */
const applyReadPapers = (stored: StoredPaper[]): void => {
  if (stored.length === 0) return;
  // savePapers と同じく、索引への反映は一覧の更新より前に行う
  usePaperStore.getState()._index?.upsert(stored);
  usePaperStore.setState((state) => ({
    papers: mergePapersDesc(state.papers, stored.map(toPaperListItem)),
  }));
};

/**
 * 最後に読んだ保存時刻より後に保存された論文を読み、索引・一覧へ反映する（Issue #137）
 *
 * 読み込み中の復帰は全件の準備完了を待つ。読み込みに失敗している間は反映しない。
 * 先に索引のキー（保存時刻と ID）だけを読み、一覧に無いか一覧より新しい論文だけ本体を読む
 * （自タブの保存や通知で反映済みの論文は、Embedding を含む本体を読み直さない）。
 */
const reloadPapersSavedSinceLastRead = async (db: LuminaDB): Promise<void> => {
  try {
    await whenPapersReady();
  } catch {
    return;
  }
  const generation = loadGeneration;
  /** 一覧に反映済みの内容より新しいかを判定する関数（呼んだ時点の一覧で判定する） */
  const newerThanListed = () => {
    const listed = new Map(usePaperStore.getState().papers.map((p) => [p.id, p.savedAt ?? 0]));
    return (id: string, savedAt: number) => (listed.get(id) ?? -1) < savedAt;
  };
  for (;;) {
    const keys: { id: string; savedAt: number }[] = [];
    await db.papers
      .where("savedAt")
      .above(readSavedAt)
      .limit(resumeBatchSize)
      .eachKey((savedAt, cursor) => {
        keys.push({ id: cursor.primaryKey as string, savedAt: savedAt as number });
      });
    const last = keys.at(-1);
    if (!last) return;
    const isNewKey = newerThanListed();
    const ids = keys.filter((key) => isNewKey(key.id, key.savedAt)).map((key) => key.id);
    const records = ids.length > 0 ? await db.papers.bulkGet(ids) : [];
    // 読み込みがやり直された場合は、そちらで全件が読まれる
    if (generation !== loadGeneration) return;
    // 本体を読んでいる間の保存を、古い内容で上書きしない
    const isNew = newerThanListed();
    applyReadPapers(
      records.filter((p): p is StoredPaper => p !== undefined && isNew(p.id, p.savedAt ?? 0))
    );
    readSavedAt = last.savedAt;
    if (keys.length < resumeBatchSize) return;
  }
};
