import type { LuminaDB } from "../db/db";

/**
 * 別タブへの IndexedDB の変更通知（Issue #109）
 *
 * 各ストアは起動時に IndexedDB を読んだ控えを持つため、別タブの書き込みはそのままでは反映されない。
 * 書き込んだタブが BroadcastChannel で「どのテーブルのどの論文が変わったか」を送り、
 * 受け取ったタブのストアがその部分だけを IndexedDB から読み直す。
 * 論文は数万件ありうるため、論文・要約・操作状態は論文ID単位で読み直す（全件の読み直しはしない）。
 *
 * BroadcastChannel は送信したインスタンス自身には届かないため、自タブの書き込みで読み直しは起きない。
 */
export type DbChange =
  /** 保存・更新した論文 */
  | { table: "papers"; paperIds: string[] }
  /** 要約を変更した論文（null は全件の削除） */
  | { table: "paperSummaries"; paperIds: string[] | null }
  /** いいね・ブックマークを変更した論文（null は全件の削除） */
  | { table: "userInteractions"; paperIds: string[] | null }
  /** 検索履歴（件数が少ないため全件を読み直す） */
  | { table: "searchHistories" };

/** 送受信するメッセージ（同じオリジンの別の DB への変更を取り違えないよう DB 名を付ける） */
export type DbChangeMessage = DbChange & { dbName: string };

/** BroadcastChannel の名前 */
export const DB_CHANGE_CHANNEL_NAME = "lumina-db-changes";

let channel: BroadcastChannel | null | undefined;

/** タブ内で1つのチャネルを使う（BroadcastChannel の無い環境では null） */
const getChannel = (): BroadcastChannel | null => {
  if (channel === undefined) {
    channel =
      typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(DB_CHANGE_CHANNEL_NAME);
    // Node（テスト）では開いたチャネルがプロセスの終了を妨げるため参照を外す（ブラウザには unref が無い）
    (channel as { unref?: () => void } | null)?.unref?.();
  }
  return channel;
};

/** 別タブへ変更を通知する（通知に失敗しても書き込み自体は成功しているため例外にしない） */
export const notifyDbChange = (db: LuminaDB, change: DbChange): void => {
  try {
    getChannel()?.postMessage({ ...change, dbName: db.name } satisfies DbChangeMessage);
  } catch (error) {
    console.warn("Failed to notify other tabs of a local data change", error);
  }
};

// 開発時の HMR でモジュールが置き換わるとき、古いチャネルを閉じる（閉じたチャネルの購読は届かなくなる）
import.meta.hot?.dispose(() => {
  channel?.close();
  channel = undefined;
});

/** 論文IDの配列か */
const isPaperIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string");

/**
 * 受け取ったメッセージの形を確かめる
 * 別の版のアプリのタブなど、想定外の形のメッセージで読み直しを誤らないため
 */
export const isDbChangeMessage = (value: unknown): value is DbChangeMessage => {
  if (typeof value !== "object" || value === null) return false;
  const message = value as Record<string, unknown>;
  if (typeof message.dbName !== "string") return false;
  switch (message.table) {
    case "papers":
      return isPaperIds(message.paperIds);
    case "paperSummaries":
    case "userInteractions":
      return message.paperIds === null || isPaperIds(message.paperIds);
    case "searchHistories":
      return true;
    default:
      return false;
  }
};

/**
 * タブの復帰時に読み直す変更（Issue #127）
 *
 * bfcache に入っている間や凍結されている間のタブには、別タブの通知が届かないことがある。
 * 復帰したら、取りこぼした変更を反映するため全件を読み直す。
 * 論文は数万件ありうるため全件は読み直さず、ここでは対象にしない（null）。
 * paperStore が保存時刻の差分だけを読む（Issue #137）。
 */
const resumeReloadChange = (table: DbChange["table"]): DbChange | null => {
  switch (table) {
    case "papers":
      return null;
    case "paperSummaries":
    case "userInteractions":
      return { table, paperIds: null };
    case "searchHistories":
      return { table };
  }
};

/** 背面にいた時間がこれ以上のときだけ、前面への復帰で読み直す（短い切り替えのたびに読み直さない） */
export const RESUME_HIDDEN_THRESHOLD_MS = 30_000;

/** 直近の復帰からこの時間内の復帰は無視する（bfcache 復帰で pageshow と visibilitychange が続けて来ても1回にする） */
export const RESUME_DEDUPE_MS = 1_000;

/**
 * タブの復帰を購読する（Issue #127）
 * - bfcache からの復帰（pageshow の persisted）: 常に復帰とみなす
 * - 前面への復帰（visibilitychange で visible）: 背面にいた時間が RESUME_HIDDEN_THRESHOLD_MS 以上のときだけ
 * 直近の復帰から RESUME_DEDUPE_MS 内の復帰は無視する。
 * @returns 購読の解除関数
 */
export const subscribeResume = (listener: () => void): (() => void) => {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  // 購読を始めた時点で背面なら、その時点から背面にいたものとする
  let hiddenAt: number | null = document.visibilityState === "hidden" ? Date.now() : null;
  let lastResumedAt = Number.NEGATIVE_INFINITY;
  const resume = () => {
    const at = Date.now();
    if (at - lastResumedAt < RESUME_DEDUPE_MS) return;
    lastResumedAt = at;
    listener();
  };
  const handlePageShow = (event: PageTransitionEvent) => {
    // persisted でない pageshow は通常の読み込み（初期ロードで読んでいる）
    if (event.persisted) resume();
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    if (document.visibilityState !== "visible") return;
    const since = hiddenAt;
    hiddenAt = null;
    if (since !== null && Date.now() - since >= RESUME_HIDDEN_THRESHOLD_MS) resume();
  };
  window.addEventListener("pageshow", handlePageShow);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    window.removeEventListener("pageshow", handlePageShow);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };
};

/** 値が同じ内容か（IndexedDB から読んだレコード用。Date は時刻で比べる） */
const isSameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      isSameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
};

/**
 * 全件を読み直した結果が、ストアにある内容と同じか（並び順は問わない）
 * 同じなら反映しない（参照を差し替えて再描画させないため。Issue #127）
 */
export const isSameRecords = <T extends { id: string | number }>(
  current: readonly T[],
  fresh: readonly T[]
): boolean => {
  if (current.length !== fresh.length) return false;
  const byId = new Map<string | number, T>(current.map((record) => [record.id, record]));
  return fresh.every((record) => isSameValue(byId.get(record.id), record));
};

/**
 * 別タブからの指定テーブルの変更を購読する
 *
 * 論文以外のテーブルは、タブの復帰時にも全件の変更として listener を呼ぶ（届かなかった通知を補う）。
 * 復帰が続いても読み直しを積み上げないよう、listener が返した Promise の完了までの復帰は1回にまとめ、
 * 完了後に1回だけ読み直す。
 *
 * @returns 購読の解除関数
 */
export const subscribeDbChanges = <T extends DbChange["table"]>(
  db: LuminaDB,
  table: T,
  listener: (change: Extract<DbChange, { table: T }>) => unknown
): (() => void) => {
  const unsubscribeResume = subscribeResumeReload(table, listener);
  const ch = getChannel();
  if (!ch) return unsubscribeResume;
  const handleMessage = (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (!isDbChangeMessage(message) || message.dbName !== db.name || message.table !== table) {
      return;
    }
    // table が T と一致することは上で確かめている（型引数では絞り込めないため変換する）
    listener(message as unknown as Extract<DbChange, { table: T }>);
  };
  ch.addEventListener("message", handleMessage);
  return () => {
    ch.removeEventListener("message", handleMessage);
    unsubscribeResume();
  };
};

/**
 * タブの復帰を購読し、読み直しを積み上げない
 * listener が返した Promise の完了までの復帰は1回にまとめ、完了後に1回だけ呼ぶ。
 *
 * @returns 購読の解除関数
 */
export const subscribeResumeSerially = (listener: () => unknown): (() => void) => {
  let running = false;
  let pending = false;
  let stopped = false;
  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    do {
      pending = false;
      try {
        await listener();
      } catch (error) {
        console.warn("Failed to reload local data after the tab resumed", error);
      }
    } while (pending && !stopped);
    running = false;
  };
  const unsubscribe = subscribeResume(() => {
    void run();
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
};

/** タブの復帰時に全件の変更として listener を呼ぶ（読み直し中の復帰は完了後の1回にまとめる） */
const subscribeResumeReload = <T extends DbChange["table"]>(
  table: T,
  listener: (change: Extract<DbChange, { table: T }>) => unknown
): (() => void) => {
  const change = resumeReloadChange(table) as Extract<DbChange, { table: T }> | null;
  if (change === null) return () => {};
  return subscribeResumeSerially(() => listener(change));
};

/**
 * IndexedDB から読み直してストアへ反映する（別タブの変更の反映と、初期ロードで使う）
 *
 * 読み直しの間に自タブの操作や別の読み直しがストアを更新した場合、読んだ内容はその更新より古いことがある。
 * ストアの対象部分が読み直しの前後で変わっていたら（参照が異なれば）読み直しをやり直し、
 * 新しい内容を古い内容で上書きしない。
 * maxAttempts 回続けて変わった場合は retryDelayMs 待ってから同じ手順をやり直す（反映を諦めない）。
 *
 * @returns 反映したときに resolve する
 */
export const reloadUnlessChanged = async <S, R>(
  getSnapshot: () => S,
  read: () => Promise<R>,
  apply: (result: R) => void,
  { maxAttempts = 5, retryDelayMs = 100 }: { maxAttempts?: number; retryDelayMs?: number } = {}
): Promise<void> => {
  for (;;) {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const before = getSnapshot();
      const result = await read();
      if (getSnapshot() === before) {
        apply(result);
        return;
      }
    }
    console.warn(
      `Local data kept changing while reloading it (${maxAttempts} attempts); retrying in ${retryDelayMs}ms`
    );
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
};
