import Dexie, { type EntityTable } from "dexie";
import type {
  Paper,
  PaperSummary,
  SearchHistory,
  UserInteraction,
} from "../../shared/schemas/index";

/**
 * IndexedDB に保存した論文
 */
export type StoredPaper = Paper & {
  /**
   * このデバイスに保存した順を表す時刻値（ms）。保存のたびに、それまでの最大値より大きい値を付ける。
   * タブの復帰時に、離れている間に保存された論文だけを読むための索引（Issue #137）。
   * v3 より前のコードで保存した論文は持たない（索引に載らず、全件の読み込みでだけ読まれる）。
   * v3 へ更新した後も動いている旧版のタブ・切り戻した旧版が保存した論文も同じで、
   * 値を引き継いで書き換えた場合は古い値が残る。どちらも復帰時の差分には出ない。
   */
  savedAt?: number;
};

/**
 * Lumina IndexedDB スキーマ定義
 *
 * Design Docsに基づくテーブル構成:
 * - papers: arXiv論文のメタデータとEmbeddingベクトル
 * - paperSummaries: LLMが生成した論文要約とキーポイント
 * - searchHistories: 検索クエリと拡張結果、再検索用ベクトル
 * - userInteractions: ユーザーのいいね・ブックマーク・閲覧履歴
 */
export class LuminaDB extends Dexie {
  /** arXiv論文テーブル（書き込みは putPapers を使う） */
  papers!: EntityTable<StoredPaper, "id">;

  /** 論文要約テーブル（複合インデックス: paperId + language） */
  paperSummaries!: EntityTable<PaperSummary, "paperId">;

  /** 検索履歴テーブル */
  searchHistories!: EntityTable<SearchHistory, "id">;

  /** ユーザーインタラクションテーブル */
  userInteractions!: EntityTable<UserInteraction, "id">;

  constructor(name = "LuminaDB") {
    super(name);

    this.version(1).stores({
      // papers: id（プライマリキー）, publishedAt（ソート用）, categories（フィルタ用）
      papers: "id, publishedAt, *categories",

      // paperSummaries: 自動ID, paperId（検索用）, language（フィルタ用）
      // 複合インデックスで同じ論文の異なる言語の要約を許可
      paperSummaries: "++, paperId, language, [paperId+language]",

      // searchHistories: id（UUID）, createdAt（ソート用）
      searchHistories: "id, createdAt",

      // userInteractions: id（UUID）, paperId（検索用）, type（フィルタ用）
      userInteractions: "id, paperId, type",
    });

    // v2: 同じクエリの履歴の置き換え・復元時の競合判定を全件走査せずに行うため originalQuery を索引する
    this.version(2).stores({
      searchHistories: "id, createdAt, originalQuery",
    });

    // v3: タブの復帰時に差分だけを読むため、論文の保存時刻を索引する（Issue #137）。
    // 索引の作成で全件を走査するが、既存の論文は書き換えない。保存時刻のない論文は
    // 「前から保存されていた」ものとして扱えば足り、数万件の書き換えは起動を長く止め、
    // 保存容量を超えるおそれがあるため
    this.version(3).stores({
      papers: "id, publishedAt, *categories, savedAt",
    });
  }

  /**
   * 論文を保存し、保存時刻を付けた内容を返す
   *
   * 保存時刻は端末の時計が戻っても増え続けるようにする。同じ書き込みの中でも1件ずつ変えて、
   * 保存時刻の順に分割して読めるようにする。rw トランザクション内で最大値を読むため、
   * 保存時刻の順はコミットの順と一致する。
   */
  async putPapers(papers: Paper[]): Promise<StoredPaper[]> {
    return this.transaction("rw", this.papers, async () => {
      const latest = await this.papers.orderBy("savedAt").lastKey();
      const base = Math.max(Date.now(), typeof latest === "number" ? latest + 1 : 0);
      const stored = papers.map((paper, index) => ({ ...paper, savedAt: base + index }));
      await this.papers.bulkPut(stored);
      return stored;
    });
  }

  /**
   * 全テーブルのデータをクリアする
   * テスト用途に使用
   */
  async clearAll(): Promise<void> {
    await this.papers.clear();
    await this.paperSummaries.clear();
    await this.searchHistories.clear();
    await this.userInteractions.clear();
  }
}
