import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  Paper,
  PaperSummary,
  SearchHistory,
  UserInteraction,
} from "../../shared/schemas/index";
import { now, parseISO } from "../../shared/utils/dateTime";
import { createLuminaDb, type LuminaDB } from "./db";

/**
 * Lumina IndexedDB (Dexie.js) テスト
 *
 * Design Docsに基づくテストケース:
 * - papers: 論文データ + Embeddingベクトル
 * - paperSummaries: 論文要約データ
 * - searchHistories: 検索履歴
 * - userInteractions: いいね/ブックマーク
 */

describe("LuminaDB", () => {
  let luminaDb: LuminaDB;
  let testDbCounter = 0;

  // 各テスト前に新しいDBを作成
  beforeEach(() => {
    testDbCounter += 1;
    luminaDb = createLuminaDb(`LuminaDB-test-${testDbCounter}`);
  });

  // 各テスト後にDBを削除
  afterEach(async () => {
    await luminaDb.delete();
  });

  describe("papers テーブル", () => {
    it("正常系: 論文を保存して取得できる", async () => {
      const paper: Paper = {
        id: "2401.00001",
        title: "Test Paper Title",
        abstract: "This is a test abstract.",
        authors: ["Author A", "Author B"],
        categories: ["cs.AI", "cs.LG"],
        publishedAt: parseISO("2024-01-01"),
        updatedAt: parseISO("2024-01-02"),
        pdfUrl: "https://arxiv.org/pdf/2401.00001.pdf",
        arxivUrl: "https://arxiv.org/abs/2401.00001",
        embedding: Array(1536).fill(0.1), // 1536次元ベクトル
      };

      // Act
      await luminaDb.papers.add(paper);
      const retrieved = await luminaDb.papers.get("2401.00001");

      // Assert
      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe("2401.00001");
      expect(retrieved?.title).toBe("Test Paper Title");
      expect(retrieved?.embedding?.length).toBe(1536);
    });

    it("正常系: カテゴリで論文を検索できる", async () => {
      const papers: Paper[] = [
        {
          id: "2401.00001",
          title: "AI Paper",
          abstract: "AI abstract",
          authors: ["Author A"],
          categories: ["cs.AI"],
          publishedAt: parseISO("2024-01-01"),
          updatedAt: parseISO("2024-01-01"),
          pdfUrl: "https://arxiv.org/pdf/2401.00001.pdf",
          arxivUrl: "https://arxiv.org/abs/2401.00001",
        },
        {
          id: "2401.00002",
          title: "ML Paper",
          abstract: "ML abstract",
          authors: ["Author B"],
          categories: ["cs.LG"],
          publishedAt: parseISO("2024-01-02"),
          updatedAt: parseISO("2024-01-02"),
          pdfUrl: "https://arxiv.org/pdf/2401.00002.pdf",
          arxivUrl: "https://arxiv.org/abs/2401.00002",
        },
      ];

      // Act
      await luminaDb.papers.bulkAdd(papers);
      const allPapers = await luminaDb.papers.toArray();

      // Assert
      expect(allPapers).toHaveLength(2);
    });

    it("正常系: 公開日でソートして取得できる", async () => {
      const papers: Paper[] = [
        {
          id: "2401.00002",
          title: "Newer Paper",
          abstract: "abstract",
          authors: ["Author"],
          categories: ["cs.AI"],
          publishedAt: parseISO("2024-01-02"),
          updatedAt: parseISO("2024-01-02"),
          pdfUrl: "https://arxiv.org/pdf/2401.00002.pdf",
          arxivUrl: "https://arxiv.org/abs/2401.00002",
        },
        {
          id: "2401.00001",
          title: "Older Paper",
          abstract: "abstract",
          authors: ["Author"],
          categories: ["cs.AI"],
          publishedAt: parseISO("2024-01-01"),
          updatedAt: parseISO("2024-01-01"),
          pdfUrl: "https://arxiv.org/pdf/2401.00001.pdf",
          arxivUrl: "https://arxiv.org/abs/2401.00001",
        },
      ];

      // Act
      await luminaDb.papers.bulkAdd(papers);
      const sorted = await luminaDb.papers.orderBy("publishedAt").reverse().toArray();

      // Assert
      expect(sorted[0].id).toBe("2401.00002"); // 新しい方が先
      expect(sorted[1].id).toBe("2401.00001");
    });
  });

  describe("paperSummaries テーブル", () => {
    it("正常系: 要約を保存して取得できる", async () => {
      const summary: PaperSummary = {
        paperId: "2401.00001",
        summary: "This paper presents a novel approach...",
        keyPoints: ["Point 1", "Point 2", "Point 3"],
        language: "ja",
        createdAt: now(),
      };

      // Act
      await luminaDb.paperSummaries.add(summary);
      // paperSummariesは自動インクリメントIDなので、paperIdでインデックス検索
      const retrieved = await luminaDb.paperSummaries.where("paperId").equals("2401.00001").first();

      // Assert
      expect(retrieved).toBeDefined();
      expect(retrieved?.summary).toBe("This paper presents a novel approach...");
      expect(retrieved?.keyPoints).toHaveLength(3);
    });

    it("正常系: 同じ論文の異なる言語の要約を保存できる", async () => {
      const summaryJa: PaperSummary = {
        paperId: "2401.00001",
        summary: "日本語の要約",
        keyPoints: ["ポイント1"],
        language: "ja",
        createdAt: now(),
      };
      const summaryEn: PaperSummary = {
        paperId: "2401.00001",
        summary: "English summary",
        keyPoints: ["Point 1"],
        language: "en",
        createdAt: now(),
      };

      // Act - 複合キーで保存
      await luminaDb.paperSummaries.add(summaryJa);
      await luminaDb.paperSummaries.add(summaryEn);
      const summaries = await luminaDb.paperSummaries
        .where("paperId")
        .equals("2401.00001")
        .toArray();

      // Assert
      expect(summaries).toHaveLength(2);
    });
  });

  describe("searchHistories テーブル", () => {
    it("正常系: 検索履歴を保存して取得できる", async () => {
      const history: SearchHistory = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        originalQuery: "強化学習",
        expandedQuery: {
          original: "強化学習",
          english: "reinforcement learning",
          synonyms: ["RL", "reward-based learning"],
          searchText: "reinforcement learning RL reward-based learning",
        },
        queryEmbedding: Array(1536).fill(0.1),
        resultCount: 42,
        createdAt: now(),
      };

      // Act
      await luminaDb.searchHistories.add(history);
      const retrieved = await luminaDb.searchHistories.get("550e8400-e29b-41d4-a716-446655440000");

      // Assert
      expect(retrieved).toBeDefined();
      expect(retrieved?.originalQuery).toBe("強化学習");
      expect(retrieved?.expandedQuery.english).toBe("reinforcement learning");
    });

    it("正常系: 作成日時順でソートして取得できる", async () => {
      const histories: SearchHistory[] = [
        {
          id: "id-1",
          originalQuery: "古い検索",
          expandedQuery: {
            original: "古い検索",
            english: "old search",
            synonyms: [],
            searchText: "old search",
          },
          queryEmbedding: [],
          resultCount: 10,
          createdAt: parseISO("2024-01-01"),
        },
        {
          id: "id-2",
          originalQuery: "新しい検索",
          expandedQuery: {
            original: "新しい検索",
            english: "new search",
            synonyms: [],
            searchText: "new search",
          },
          queryEmbedding: [],
          resultCount: 20,
          createdAt: parseISO("2024-01-02"),
        },
      ];

      // Act
      await luminaDb.searchHistories.bulkAdd(histories);
      const sorted = await luminaDb.searchHistories.orderBy("createdAt").reverse().toArray();

      // Assert
      expect(sorted[0].originalQuery).toBe("新しい検索");
    });
  });

  describe("userInteractions テーブル", () => {
    it("正常系: いいねを保存して取得できる", async () => {
      const interaction: UserInteraction = {
        id: "550e8400-e29b-41d4-a716-446655440001",
        paperId: "2401.00001",
        type: "like",
        createdAt: now(),
      };

      // Act
      await luminaDb.userInteractions.add(interaction);
      const retrieved = await luminaDb.userInteractions.get("550e8400-e29b-41d4-a716-446655440001");

      // Assert
      expect(retrieved).toBeDefined();
      expect(retrieved?.type).toBe("like");
    });

    it("正常系: 特定の論文のインタラクションを取得できる", async () => {
      const interactions: UserInteraction[] = [
        {
          id: "id-1",
          paperId: "2401.00001",
          type: "like",
          createdAt: now(),
        },
        {
          id: "id-2",
          paperId: "2401.00001",
          type: "bookmark",
          createdAt: now(),
        },
        {
          id: "id-3",
          paperId: "2401.00002",
          type: "like",
          createdAt: now(),
        },
      ];

      // Act
      await luminaDb.userInteractions.bulkAdd(interactions);
      const paperInteractions = await luminaDb.userInteractions
        .where("paperId")
        .equals("2401.00001")
        .toArray();

      // Assert
      expect(paperInteractions).toHaveLength(2);
    });

    it("正常系: タイプでフィルタリングできる", async () => {
      const interactions: UserInteraction[] = [
        {
          id: "id-1",
          paperId: "2401.00001",
          type: "like",
          createdAt: now(),
        },
        {
          id: "id-2",
          paperId: "2401.00002",
          type: "bookmark",
          createdAt: now(),
        },
        {
          id: "id-3",
          paperId: "2401.00003",
          type: "like",
          createdAt: now(),
        },
      ];

      // Act
      await luminaDb.userInteractions.bulkAdd(interactions);
      const likes = await luminaDb.userInteractions.where("type").equals("like").toArray();

      // Assert
      expect(likes).toHaveLength(2);
    });
  });

  describe("スキーマのアップグレード", () => {
    it("正常系: v1 で保存した検索履歴は v2 で開いても失われず、originalQuery で引ける", async () => {
      const name = `LuminaDB-upgrade-test-${testDbCounter}`;
      const history: SearchHistory = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        originalQuery: "強化学習",
        expandedQuery: {
          original: "強化学習",
          english: "reinforcement learning",
          synonyms: ["RL"],
          searchText: "edited text",
          originalSearchText: "reinforcement learning RL",
        },
        queryEmbedding: [0.1, 0.2, 0.3],
        resultCount: 3,
        createdAt: parseISO("2024-01-01T00:00:00Z"),
      };
      // 旧スキーマ（v1）で作成して保存する
      const legacy = new Dexie(name);
      legacy.version(1).stores({
        papers: "id, publishedAt, *categories",
        paperSummaries: "++, paperId, language, [paperId+language]",
        searchHistories: "id, createdAt",
        userInteractions: "id, paperId, type",
      });
      await legacy.table("searchHistories").add(history);
      legacy.close();

      const upgraded = createLuminaDb(name);
      try {
        expect(await upgraded.searchHistories.get(history.id)).toEqual(history);
        expect(
          await upgraded.searchHistories.where("originalQuery").equals("強化学習").toArray()
        ).toEqual([history]);
        expect(upgraded.verno).toBe(3);
      } finally {
        await upgraded.delete();
      }
    });

    it("正常系: v2 で保存した論文は v3 で開いても書き換わらず、以後の保存だけが保存時刻で引ける", async () => {
      const name = `LuminaDB-upgrade-papers-test-${testDbCounter}`;
      const paper = (id: string): Paper => ({
        id,
        title: `Paper ${id}`,
        abstract: "abstract",
        authors: ["Author"],
        categories: ["cs.AI"],
        publishedAt: parseISO("2024-01-01T00:00:00Z"),
        updatedAt: parseISO("2024-01-02T00:00:00Z"),
        pdfUrl: `https://arxiv.org/pdf/${id}.pdf`,
        arxivUrl: `https://arxiv.org/abs/${id}`,
        embedding: [0.1, 0.2],
      });
      const legacy = new Dexie(name);
      legacy.version(2).stores({
        papers: "id, publishedAt, *categories",
        paperSummaries: "++, paperId, language, [paperId+language]",
        searchHistories: "id, createdAt, originalQuery",
        userInteractions: "id, paperId, type",
      });
      await legacy.table("papers").add(paper("2401.00001"));
      legacy.close();

      const upgraded = createLuminaDb(name);
      try {
        expect(await upgraded.papers.toArray()).toEqual([paper("2401.00001")]);
        expect(await upgraded.papers.where("savedAt").above(0).count()).toBe(0);

        await upgraded.putPapers([paper("2401.00002")]);
        expect(await upgraded.papers.where("savedAt").above(0).primaryKeys()).toEqual([
          "2401.00002",
        ]);
        expect(await upgraded.papers.where("categories").equals("cs.AI").count()).toBe(2);
      } finally {
        await upgraded.delete();
      }
    });
  });

  describe("前の版への切り戻し", () => {
    it("正常系: v3 の DB は v2 の定義でも開いて読み書きでき、v3 で開き直しても失われない", async () => {
      const name = `LuminaDB-rollback-test-${testDbCounter}`;
      const paper = (id: string): Paper => ({
        id,
        title: `Paper ${id}`,
        abstract: "abstract",
        authors: ["Author"],
        categories: ["cs.AI"],
        publishedAt: parseISO("2024-01-01T00:00:00Z"),
        updatedAt: parseISO("2024-01-02T00:00:00Z"),
        pdfUrl: `https://arxiv.org/pdf/${id}.pdf`,
        arxivUrl: `https://arxiv.org/abs/${id}`,
      });
      const current = createLuminaDb(name);
      await current.putPapers([paper("2401.00001")]);
      current.close();

      const previous = new Dexie(name);
      previous.version(2).stores({
        papers: "id, publishedAt, *categories",
        paperSummaries: "++, paperId, language, [paperId+language]",
        searchHistories: "id, createdAt, originalQuery",
        userInteractions: "id, paperId, type",
      });
      await previous.table("papers").add(paper("2401.00002"));
      expect(await previous.table("papers").orderBy("publishedAt").count()).toBe(2);
      previous.close();

      const reopened = createLuminaDb(name);
      try {
        expect(await reopened.papers.count()).toBe(2);
        expect(await reopened.papers.where("savedAt").above(0).primaryKeys()).toEqual([
          "2401.00001",
        ]);
      } finally {
        await reopened.delete();
      }
    });
  });

  describe("論文の保存時刻", () => {
    const paper = (id: string): Paper => ({
      id,
      title: `Paper ${id}`,
      abstract: "abstract",
      authors: ["Author"],
      categories: ["cs.AI"],
      publishedAt: parseISO("2024-01-01T00:00:00Z"),
      updatedAt: parseISO("2024-01-02T00:00:00Z"),
      pdfUrl: `https://arxiv.org/pdf/${id}.pdf`,
      arxivUrl: `https://arxiv.org/abs/${id}`,
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("正常系: 1件ずつ異なる値を付け、端末の時計が戻っても増え続ける", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(2_000);
      const first = await luminaDb.putPapers([paper("2401.00001"), paper("2401.00002")]);
      clock.mockReturnValue(1_000);
      const second = await luminaDb.putPapers([paper("2401.00001")]);

      expect([...first, ...second].map((p) => p.savedAt)).toEqual([2_000, 2_001, 2_002]);
      expect(await luminaDb.papers.orderBy("savedAt").primaryKeys()).toEqual([
        "2401.00002",
        "2401.00001",
      ]);
    });
  });
});
