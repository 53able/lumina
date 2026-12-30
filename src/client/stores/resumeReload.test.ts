/**
 * @vitest-environment jsdom
 *
 * タブの復帰時の読み直し（Issue #127）
 * bfcache・凍結中のタブには別タブの変更通知が届かないことがあるため、
 * bfcache からの復帰（pageshow の persisted）・前面への復帰（visibilitychange）で
 * 要約・いいね/ブックマーク・検索履歴を IndexedDB から読み直す。
 * 論文は件数が多いため全件は読み直さず、保存時刻の差分だけを読む（Issue #137）。
 * 前面への復帰は背面にいた時間がしきい値以上のときだけ、短時間に続く復帰は1回とみなす。
 * 別タブは同じ IndexedDB に直接書き込み、通知は届かなかったものとして模す。
 */
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Paper,
  PaperSummary,
  SearchHistory,
  UserInteraction,
} from "../../shared/schemas/index";
import { now } from "../../shared/utils/dateTime";
import { createLuminaDb, type LuminaDB } from "../db/db";
import {
  RESUME_DEDUPE_MS,
  RESUME_HIDDEN_THRESHOLD_MS,
  subscribeDbChanges,
} from "../lib/dbChangeChannel";
import type { PaperIndexClient, PaperIndexLoadHandlers } from "../lib/paperIndex/client";
import { toPaperListItem } from "../lib/paperIndex/core";
import { resetPaperStoreForTest } from "../testing/paperStoreTestUtils";
import { initializeInteractionStore, useInteractionStore } from "./interactionStore";
import { initializePaperStore, usePaperStore } from "./paperStore";
import { initializeSearchHistoryStore, useSearchHistoryStore } from "./searchHistoryStore";
import { initializeSummaryStore, useSummaryStore } from "./summaryStore";

const summary: PaperSummary = {
  paperId: "2401.00001",
  summary: "別タブで生成した要約",
  keyPoints: ["要点"],
  language: "ja",
  createdAt: now(),
};

const interaction: UserInteraction = {
  id: crypto.randomUUID(),
  paperId: "2401.00001",
  type: "like",
  createdAt: now(),
};

const history: SearchHistory = {
  id: crypto.randomUUID(),
  originalQuery: "別タブの検索",
  expandedQuery: {
    original: "別タブの検索",
    english: "search",
    synonyms: [],
    searchText: "search",
  },
  queryEmbedding: [0.1],
  resultCount: 1,
  createdAt: now(),
};

/** 別タブの書き込み（このタブには通知が届かなかったものとする） */
const writeInOtherTab = async (db: LuminaDB) => {
  await db.paperSummaries.add(summary);
  await db.userInteractions.add(interaction);
  await db.searchHistories.add(history);
};

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
};

/** 経過時間（Date.now に足す） */
let elapsed = 0;
const realNow = Date.now.bind(Date);
/**
 * 時計を止め、elapsed だけで進める
 * （実時間を足すと、背面に回ってから戻るまでの実行時間でしきい値を越え、負荷次第で結果が変わるため）
 */
const mockClock = () => {
  const base = realNow();
  vi.spyOn(Date, "now").mockImplementation(() => base + elapsed);
};

/** 背面に回り、ms だけ経ってから前面に戻る */
const hideFor = (ms: number) => {
  setVisibility("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  elapsed += ms;
  setVisibility("visible");
  document.dispatchEvent(new Event("visibilitychange"));
};

const showFromBfcache = () => {
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
};

/** 読み直しが始まるなら呼ばれているはずの時間を待つ */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const expectRemoteChangesShown = async () => {
  await vi.waitFor(() => {
    expect(useSummaryStore.getState().summaries.map((s) => s.summary)).toEqual([summary.summary]);
    expect(useInteractionStore.getState().interactions.map((i) => i.id)).toEqual([interaction.id]);
    expect(useSearchHistoryStore.getState().histories.map((h) => h.id)).toEqual([history.id]);
  });
};

describe("subscribeDbChanges の復帰時の呼び出し", () => {
  const db = { name: "resumeReload-subscribe-test" } as LuminaDB;

  beforeEach(() => {
    mockClock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setVisibility("visible");
  });

  it("論文は件数が多いため、復帰しても全件を読み直さない（listener を呼ばない）", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDbChanges(db, "papers", listener);
    try {
      showFromBfcache();
      hideFor(RESUME_HIDDEN_THRESHOLD_MS);
      await settle();

      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("前面への復帰は、背面にいた時間がしきい値以上のときだけ読み直す", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDbChanges(db, "userInteractions", listener);
    try {
      hideFor(RESUME_HIDDEN_THRESHOLD_MS - 1);
      await settle();
      expect(listener).not.toHaveBeenCalled();

      hideFor(RESUME_HIDDEN_THRESHOLD_MS);
      await settle();
      expect(listener).toHaveBeenCalledExactlyOnceWith({
        table: "userInteractions",
        paperIds: null,
      });
    } finally {
      unsubscribe();
    }
  });

  it("bfcache から復帰したときは、背面にいた時間によらず読み直す", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDbChanges(db, "searchHistories", listener);
    try {
      showFromBfcache();
      await settle();
      expect(listener).toHaveBeenCalledExactlyOnceWith({ table: "searchHistories" });
    } finally {
      unsubscribe();
    }
  });

  it("bfcache 復帰で pageshow と visibilitychange が続けて来ても、読み直しは1回にする", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDbChanges(db, "paperSummaries", listener);
    try {
      setVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      elapsed += RESUME_HIDDEN_THRESHOLD_MS;
      showFromBfcache();
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(listener).toHaveBeenCalledTimes(1);

      // 短時間が過ぎた後の復帰は読み直す
      elapsed += RESUME_DEDUPE_MS;
      showFromBfcache();
      await settle();
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("読み直しの間に復帰が続いても積み上げず、完了後に1回だけ読み直す", async () => {
    const reads: Array<() => void> = [];
    const listener = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          reads.push(resolve);
        })
    );
    const unsubscribe = subscribeDbChanges(db, "paperSummaries", listener);
    try {
      // 読み直しが長引いている間に、短時間の間引きを超えて復帰が続く
      for (let i = 0; i < 5; i += 1) {
        elapsed += RESUME_DEDUPE_MS;
        showFromBfcache();
      }
      expect(listener).toHaveBeenCalledExactlyOnceWith({ table: "paperSummaries", paperIds: null });

      reads[0]?.();
      await vi.waitFor(() => {
        expect(listener).toHaveBeenCalledTimes(2);
      });
      reads[1]?.();
      await settle();
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("購読を解除したら、復帰しても呼ばない", async () => {
    const listener = vi.fn();
    subscribeDbChanges(db, "searchHistories", listener)();

    showFromBfcache();
    hideFor(RESUME_HIDDEN_THRESHOLD_MS);
    await settle();

    expect(listener).not.toHaveBeenCalled();
  });
});

// ストアの購読はファイルの最後まで残るため、ストアのテストは最後に置く
describe("タブの復帰時の読み直し", () => {
  let db: LuminaDB;
  let counter = 0;

  beforeEach(async () => {
    counter += 1;
    db = createLuminaDb(`resumeReload-test-${counter}`);
    mockClock();
    setVisibility("visible");
    await initializeSummaryStore(db);
    await initializeInteractionStore(db);
    await initializeSearchHistoryStore(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setVisibility("visible");
    await db.delete();
  });

  it("bfcache から復帰したら（pageshow の persisted）、離れている間の別タブの変更を表示する", async () => {
    await writeInOtherTab(db);

    showFromBfcache();

    await expectRemoteChangesShown();
  });

  it("しばらく背面にいてから前面に戻ったら、離れている間の別タブの変更を表示する", async () => {
    await writeInOtherTab(db);

    hideFor(RESUME_HIDDEN_THRESHOLD_MS);

    await expectRemoteChangesShown();
  });

  it("通常の読み込みの pageshow・背面に回ったとき・短い切り替えでは読み直さない", async () => {
    const summaryRead = vi.spyOn(db.paperSummaries, "toCollection");
    const interactionRead = vi.spyOn(db.userInteractions, "toArray");
    const historyRead = vi.spyOn(db.searchHistories, "orderBy");

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();

    expect(summaryRead).not.toHaveBeenCalled();
    expect(interactionRead).not.toHaveBeenCalled();
    expect(historyRead).not.toHaveBeenCalled();
  });

  it("読み直した内容が変わっていなければ、ストアを更新しない（再描画させない）", async () => {
    await useSummaryStore.getState().addSummary(summary);
    await useInteractionStore.getState().toggleLike(interaction.paperId);
    await useSearchHistoryStore.getState().addHistory(history);
    const before = {
      summaries: useSummaryStore.getState().summaries,
      interactions: useInteractionStore.getState().interactions,
      histories: useSearchHistoryStore.getState().histories,
    };
    const historyRead = vi.spyOn(db.searchHistories, "orderBy");

    showFromBfcache();
    await vi.waitFor(() => {
      expect(historyRead).toHaveBeenCalled();
    });
    await settle();

    expect(useSummaryStore.getState().summaries).toBe(before.summaries);
    expect(useInteractionStore.getState().interactions).toBe(before.interactions);
    expect(useSearchHistoryStore.getState().histories).toBe(before.histories);
  });
});

describe("タブの復帰時の論文の差分読み込み（Issue #137）", () => {
  let db: LuminaDB;
  let counter = 0;
  /** 復帰後に IndexedDB から読んだ論文のID */
  let readIds: string[] = [];

  const paper = (id: string, overrides: Partial<Paper> = {}): Paper => ({
    id,
    title: `Paper ${id}`,
    abstract: "abstract",
    authors: ["Author"],
    categories: ["cs.AI"],
    publishedAt: new Date("2024-01-01T00:00:00Z"),
    updatedAt: new Date("2024-01-02T00:00:00Z"),
    pdfUrl: `https://arxiv.org/pdf/${id}.pdf`,
    arxivUrl: `https://arxiv.org/abs/${id}`,
    embedding: [1, 0],
    ...overrides,
  });

  const listedIds = () => usePaperStore.getState().papers.map((p) => p.id);

  const searchedIds = async () =>
    (await usePaperStore.getState().searchPapers([1, 0], 0.5, 10_000)).matches.map((m) => m.id);

  /** 読み込みを終えてから、以降に読まれた論文を記録する */
  const loadAndRecordReads = async (options?: { resumeBatchSize: number }) => {
    await initializePaperStore(db, options);
    readIds = [];
    db.papers.hook("reading", (stored) => {
      // bulkGet で見つからない ID は undefined で呼ばれる
      if (stored) readIds.push(stored.id);
      return stored;
    });
  };

  beforeEach(async () => {
    counter += 1;
    db = createLuminaDb(`resumeReload-papers-test-${counter}`);
    mockClock();
    setVisibility("visible");
    // 保存時刻を持たない論文（v3 より前の保存）と持つ論文
    await db.papers.add(paper("2401.00001"));
    await db.putPapers([paper("2401.00002")]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setVisibility("visible");
    resetPaperStoreForTest();
    await db.delete();
  });

  it.each([
    ["bfcache からの復帰", showFromBfcache],
    ["しばらく背面にいた後の前面への復帰", () => hideFor(RESUME_HIDDEN_THRESHOLD_MS)],
  ])("%s で、別タブが保存した論文だけを読んで一覧と検索に反映する", async (_, resume) => {
    await loadAndRecordReads();
    await db.putPapers([paper("2401.00003")]);

    resume();

    await vi.waitFor(() => {
      expect(listedIds()).toContain("2401.00003");
    });
    expect(await searchedIds()).toContain("2401.00003");
    expect(readIds).toEqual(["2401.00003"]);
  });

  it("別タブが更新した保存済みの論文（保存時刻なし）も反映する", async () => {
    await loadAndRecordReads();
    await db.putPapers([paper("2401.00001", { title: "Updated", embedding: [0, 1] })]);

    showFromBfcache();

    await vi.waitFor(() => {
      expect(usePaperStore.getState().getPaperById("2401.00001")?.title).toBe("Updated");
    });
    expect(await searchedIds()).toEqual(["2401.00002"]);
  });

  it("次の復帰では、前の復帰で読んだ論文を読み直さない", async () => {
    await loadAndRecordReads();
    await db.putPapers([paper("2401.00003")]);
    showFromBfcache();
    await vi.waitFor(() => {
      expect(listedIds()).toContain("2401.00003");
    });

    readIds = [];
    await db.putPapers([paper("2401.00004")]);
    elapsed += RESUME_DEDUPE_MS;
    showFromBfcache();

    await vi.waitFor(() => {
      expect(listedIds()).toContain("2401.00004");
    });
    expect(readIds).toEqual(["2401.00004"]);
  });

  it("自タブの保存で反映済みの論文は本体を読み直さず、一覧も更新しない", async () => {
    await loadAndRecordReads();
    await usePaperStore.getState().addPaper(paper("2401.00003"));
    const before = usePaperStore.getState().papers;
    readIds = [];
    const keyRead = vi.spyOn(db.papers, "where");

    showFromBfcache();

    await vi.waitFor(() => {
      expect(keyRead).toHaveBeenCalled();
    });
    await settle();
    expect(readIds).toEqual([]);
    expect(usePaperStore.getState().papers).toBe(before);
  });

  it("内容が変わらないキャッシュの再保存は、保存時刻を進めない", async () => {
    await loadAndRecordReads();
    const before = await db.papers.get("2401.00002");

    await usePaperStore.getState().addPapers([paper("2401.00002")], { source: "cache" });

    expect(await db.papers.get("2401.00002")).toEqual(before);
  });

  it("自タブの保存より前に別タブが保存した論文は、復帰時に反映する", async () => {
    await loadAndRecordReads();
    await db.putPapers([paper("2401.00003")]);
    await usePaperStore.getState().addPaper(paper("2401.00004"));

    showFromBfcache();

    await vi.waitFor(() => {
      expect(listedIds()).toContain("2401.00003");
    });
  });

  it("1回で読む件数を超える差分は、分けて読んですべて反映する", async () => {
    await loadAndRecordReads({ resumeBatchSize: 2 });
    const added = Array.from({ length: 5 }, (_, i) => paper(`2402.0000${i}`));
    await db.putPapers(added);
    readIds = [];
    const batchRead = vi.spyOn(db.papers, "bulkGet");

    showFromBfcache();

    await vi.waitFor(() => {
      expect(listedIds()).toHaveLength(7);
    });
    expect(readIds).toHaveLength(5);
    expect(batchRead.mock.calls.map(([ids]) => ids.length)).toEqual([2, 2, 1]);
  });

  it("v2 で保存した論文は、v3 への移行後も一覧に出て検索できる", async () => {
    const name = `resumeReload-upgrade-test-${counter}`;
    const legacy = new Dexie(name);
    legacy.version(2).stores({
      papers: "id, publishedAt, *categories",
      paperSummaries: "++, paperId, language, [paperId+language]",
      searchHistories: "id, createdAt, originalQuery",
      userInteractions: "id, paperId, type",
    });
    await legacy.table("papers").add(paper("2401.00009"));
    legacy.close();
    const upgraded = createLuminaDb(name);
    try {
      await initializePaperStore(upgraded);

      expect(upgraded.verno).toBe(3);
      expect(listedIds()).toEqual(["2401.00009"]);
      expect(await searchedIds()).toEqual(["2401.00009"]);
    } finally {
      await upgraded.delete();
    }
  });

  /** 読み込みの完了を手動で流す索引クライアント */
  const manualIndexClient = () => {
    let handlers: PaperIndexLoadHandlers | null = null;
    return {
      complete: async () => {
        const stored = await db.papers.toArray();
        handlers?.onBatch(stored.map(toPaperListItem), stored.length);
        return () => handlers?.onLoaded(stored.length);
      },
      createIndexClient: (): PaperIndexClient => ({
        load: (loadHandlers) => {
          handlers = loadHandlers;
        },
        upsert: () => {},
        search: async () => ({ matches: [], totalMatchCount: 0 }),
        dispose: () => {},
      }),
    };
  };

  /** 次の bulkGet の結果を、release を呼ぶまで返さない */
  const holdNextBulkGet = () => {
    const original = db.papers.bulkGet.bind(db.papers);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(db.papers, "bulkGet").mockImplementationOnce((async (ids: string[]) => {
      const records = await original(ids);
      await gate;
      return records;
    }) as unknown as typeof db.papers.bulkGet);
    return { spy, release };
  };

  it("読み込みの途中で復帰した場合は、完了を待ってから、読み込み後に保存された論文を反映する", async () => {
    const fake = manualIndexClient();
    const load = initializePaperStore(db, { createIndexClient: fake.createIndexClient });
    const finish = await fake.complete();
    await db.putPapers([paper("2401.00003")]);

    showFromBfcache();
    await settle();
    expect(listedIds()).not.toContain("2401.00003");
    finish();
    await load;

    await vi.waitFor(() => {
      expect(listedIds()).toContain("2401.00003");
    });
  });

  it("本体を読んでいる間に保存された内容を、古い内容で上書きしない", async () => {
    await loadAndRecordReads();
    await db.putPapers([paper("2401.00003", { title: "Old" })]);
    const { spy, release } = holdNextBulkGet();

    showFromBfcache();
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
    await usePaperStore.getState().addPaper(paper("2401.00003", { title: "New" }));
    release();
    await settle();

    expect(usePaperStore.getState().getPaperById("2401.00003")?.title).toBe("New");
  });

  it("本体を読んでいる間に読み込みをやり直したら、読んだ内容は反映しない", async () => {
    const fake = manualIndexClient();
    const load = initializePaperStore(db, { createIndexClient: fake.createIndexClient });
    (await fake.complete())();
    await load;
    await db.putPapers([paper("2401.00003")]);
    const { spy, release } = holdNextBulkGet();

    showFromBfcache();
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
    void usePaperStore.getState().retryLoad();
    release();
    await settle();

    expect(listedIds()).not.toContain("2401.00003");
  });
});
