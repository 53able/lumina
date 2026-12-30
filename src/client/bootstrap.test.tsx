/**
 * @vitest-environment jsdom
 *
 * 起動時のローカルデータ初期化に失敗したとき、白い画面で止まらずエラー画面を出すことを検証する（Issue #87）
 * DB の upgrade が他のタブに妨げられたとき・初期化が終わらないときに待機中の表示を出すことも検証する（Issue #110）
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, within } from "@testing-library/react";
import Dexie from "dexie";
import type { Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapApp } from "./bootstrap";
import { LuminaDB } from "./db/db";
import { usePaperStore } from "./stores/paperStore";
import { useSettingsStore } from "./stores/settingsStore";
import { resetPaperStoreForTest } from "./testing/paperStoreTestUtils";

/** LuminaDB より新しい版の DB を先に作っておき、LuminaDB の open を VersionError で失敗させる */
const createDbThatFailsToOpen = async (name: string): Promise<LuminaDB> => {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 100);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  return new LuminaDB(name);
};

/**
 * LuminaDB の v1 の DB を作り、別タブの古い接続を模して開いたままにする。
 * versionchange を受けても閉じないため、LuminaDB（より新しい版）の open は blocked になる
 */
const holdOldVersionConnection = async (name: string): Promise<IDBDatabase> => {
  const v1 = new Dexie(name);
  v1.version(1).stores({
    papers: "id, publishedAt, *categories",
    paperSummaries: "++, paperId, language, [paperId+language]",
    searchHistories: "id, createdAt",
    userInteractions: "id, paperId, type",
  });
  await v1.open();
  v1.close();
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
};

/** 別タブが新しい版で DB を開くのを模す（他の接続が閉じるまで完了しない） */
const openNewerVersion = (name: string, version: number): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

let dbCounter = 0;
const uniqueDbName = () => `LuminaDB-bootstrap-test-${Date.now()}-${dbCounter++}`;

const ERROR_HEADING = { level: 1, name: "Lumina を起動できませんでした" } as const;
const BLOCKED_HEADING = { level: 1, name: "他のタブを閉じてください" } as const;
const SLOW_HEADING = { level: 1, name: "Lumina の起動に時間がかかっています" } as const;
/** 元に戻せないサイトデータ削除の案内（失敗が確定したときだけ出す） */
const SITE_DATA_DELETION = /サイトのデータを削除/;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const BOOT_LOADING_TEXT = "Lumina を読み込んでいます";

const readIndexHtml = (): Document =>
  new DOMParser().parseFromString(
    readFileSync(resolve(import.meta.dirname, "../../index.html"), "utf8"),
    "text/html"
  );

/** 本番と同じ状態から始めるため、index.html の #root の中身を置く */
const putStaticShell = (element: HTMLElement) => {
  element.innerHTML = readIndexHtml().getElementById("root")?.innerHTML ?? "";
  expect(element.textContent).toContain(BOOT_LOADING_TEXT);
};

describe("bootstrapApp", () => {
  let rootElement: HTMLDivElement;
  let root: Root | undefined;
  let db: LuminaDB | undefined;
  let consoleError: ReturnType<typeof vi.spyOn>;
  let consoleWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootElement = document.createElement("div");
    document.body.appendChild(rootElement);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    window.history.pushState({}, "", "/");
    document.title = "Lumina";
  });

  afterEach(() => {
    act(() => {
      toast.dismiss();
    });
    act(() => root?.unmount());
    root = undefined;
    db?.close();
    db = undefined;
    rootElement.remove();
    vi.restoreAllMocks();
    resetPaperStoreForTest();
  });

  it("初期化に成功したらアプリを描画する", async () => {
    db = new LuminaDB(uniqueDbName());

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    const view = within(rootElement);
    expect(await view.findByRole("banner")).toBeInTheDocument();
    expect(await view.findByRole("main")).toBeInTheDocument();
    expect(view.queryByRole("heading", ERROR_HEADING)).toBeNull();
  });

  it("保存済み論文の読み込み完了を待たずにアプリを描画する（Issue #65）", async () => {
    db = new LuminaDB(uniqueDbName());
    // 論文の読み込み（読み取りトランザクション）が終わらない状態にする
    const pendingDb = db;
    vi.spyOn(pendingDb, "transaction").mockImplementation(
      (() => new Promise<never>(() => {})) as unknown as typeof pendingDb.transaction
    );

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    const view = within(rootElement);
    expect(await view.findByRole("banner")).toBeInTheDocument();
    expect(view.queryByRole("heading", ERROR_HEADING)).toBeNull();
    expect(usePaperStore.getState().loadStatus).toBe("loading");
  });

  it("保存済み論文の読み込みに失敗しても起動エラー画面にせず、読み込み状態で示す（Issue #65）", async () => {
    db = new LuminaDB(uniqueDbName());
    const failingDb = db;
    vi.spyOn(failingDb, "transaction").mockImplementation((() =>
      Promise.reject(new Error("papers read failed"))) as unknown as typeof failingDb.transaction);

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    const view = within(rootElement);
    expect(await view.findByRole("banner")).toBeInTheDocument();
    await vi.waitFor(() => expect(usePaperStore.getState().loadStatus).toBe("error"));
    expect(view.queryByRole("heading", ERROR_HEADING)).toBeNull();
  });

  it("API key の暗号化移行に失敗してもエラー画面にせず起動を続ける", async () => {
    db = new LuminaDB(uniqueDbName());
    vi.spyOn(useSettingsStore.getState(), "initializeStore").mockRejectedValue(
      new Error("crypto.subtle is unavailable")
    );

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    const view = within(rootElement);
    expect(await view.findByRole("banner")).toBeInTheDocument();
    expect(view.queryByRole("heading", ERROR_HEADING)).toBeNull();
    expect(consoleWarn).toHaveBeenCalled();
  });

  it("DB の open に失敗したらエラー画面を表示し、再読み込みできる", async () => {
    db = await createDbThatFailsToOpen(uniqueDbName());
    const reload = vi.fn();

    root = await bootstrapApp(rootElement, { db, reload });

    expect(await screen.findByRole("heading", ERROR_HEADING)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "保存済みのデータについて" })).toBeInTheDocument();
    expect(document.title).toBe("起動エラー - Lumina");

    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(reload).toHaveBeenCalledTimes(1);

    // 内部のエラー名・メッセージは画面に出さない
    expect(rootElement.textContent).not.toMatch(/VersionError|Dexie|version/i);
  });

  it("ストアの初期化に失敗したらエラー画面を表示し、エラーのメッセージやスタックを出さない", async () => {
    db = new LuminaDB(uniqueDbName());
    const secretError = new Error("read failed for sk-test-SECRET-123");
    secretError.stack =
      "Error: read failed\n    at initializeInteractionStore (/Users/someone/lumina/src/x.ts:1:1)";
    vi.spyOn(db.userInteractions, "toArray").mockRejectedValue(secretError);

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    expect(await screen.findByRole("heading", ERROR_HEADING)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "再読み込み" })).toBeInTheDocument();

    const text = rootElement.textContent ?? "";
    expect(text).not.toContain("sk-test-SECRET-123");
    expect(text).not.toContain("read failed");
    expect(text).not.toContain("/Users/someone");
    // 調査用に開発者ツールには残す
    expect(consoleError).toHaveBeenCalled();
  });

  it.each([
    "/papers/2401.00001v2",
    "/papers/2401.00001v2/",
  ])("論文詳細のURL（%s）で失敗したら、DB を使わない arXiv へのリンクを出す", async (path) => {
    window.history.pushState({}, "", path);
    db = await createDbThatFailsToOpen(uniqueDbName());

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    const link = await within(rootElement).findByRole("link", { name: "arXiv で開く" });
    expect(link).toHaveAttribute("href", "https://arxiv.org/abs/2401.00001v2");
  });

  it("論文IDが arXiv の形式でなければ arXiv へのリンクを出さない", async () => {
    window.history.pushState({}, "", "/papers/not-an-id");
    db = await createDbThatFailsToOpen(uniqueDbName());

    root = await bootstrapApp(rootElement, { db, reload: vi.fn() });

    await within(rootElement).findByRole("button", { name: "再読み込み" });
    expect(within(rootElement).queryByRole("link", { name: "arXiv で開く" })).toBeNull();
  });

  it("他のタブの古い接続で upgrade が blocked になったら、他のタブを閉じる案内を出し、閉じたら起動を続ける（Issue #110）", async () => {
    const name = uniqueDbName();
    const oldConnection = await holdOldVersionConnection(name);
    try {
      db = new LuminaDB(name);
      const reload = vi.fn();

      // blocked の案内が出た後に時間切れになるよう、時間切れを少し遅らせる
      const pending = bootstrapApp(rootElement, { db, reload, slowInitMs: 300 });

      const heading = await screen.findByRole("heading", BLOCKED_HEADING);
      expect(within(screen.getByRole("status")).getByRole("heading", BLOCKED_HEADING)).toBe(
        heading
      );
      expect(document.title).toBe("起動待ち - Lumina");
      // 失敗が確定していないので、元に戻せないサイトデータ削除は案内しない
      expect(rootElement.textContent).not.toMatch(SITE_DATA_DELETION);
      fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
      expect(reload).toHaveBeenCalledTimes(1);

      // 時間切れになっても blocked の案内を残す
      await act(() => wait(400));
      expect(screen.getByRole("heading", BLOCKED_HEADING)).toBeInTheDocument();
      expect(screen.queryByRole("heading", SLOW_HEADING)).toBeNull();

      // 他のタブが接続を閉じると upgrade が進み、アプリに切り替わる
      oldConnection.close();
      root = await pending;

      const view = within(rootElement);
      expect(await view.findByRole("banner")).toBeInTheDocument();
      expect(view.queryByRole("heading", BLOCKED_HEADING)).toBeNull();
      expect(document.title).toBe("Lumina");
    } finally {
      oldConnection.close();
    }
  });

  it("初期化が一定時間で終わらなければ待機中の表示に切り替え、終わったらアプリを描画する（Issue #110）", async () => {
    db = new LuminaDB(uniqueDbName());
    let finishRead: (value: never[]) => void = () => {};
    vi.spyOn(db.userInteractions, "toArray").mockReturnValue(
      new Promise<never[]>((resolve) => {
        finishRead = resolve;
      }) as unknown as ReturnType<typeof db.userInteractions.toArray>
    );

    const pending = bootstrapApp(rootElement, { db, reload: vi.fn(), slowInitMs: 10 });

    const heading = await screen.findByRole("heading", SLOW_HEADING);
    expect(within(screen.getByRole("status")).getByRole("heading", SLOW_HEADING)).toBe(heading);
    expect(document.title).toBe("起動待ち - Lumina");
    expect(screen.getByRole("button", { name: "再読み込み" })).toBeInTheDocument();
    expect(rootElement.textContent).not.toMatch(SITE_DATA_DELETION);

    finishRead([]);
    root = await pending;

    expect(await within(rootElement).findByRole("banner")).toBeInTheDocument();
    expect(screen.queryByRole("heading", SLOW_HEADING)).toBeNull();
  });

  it("待機中の表示から初期化が失敗したら、エラー画面とタイトルに切り替える（Issue #110）", async () => {
    db = new LuminaDB(uniqueDbName());
    let failRead: () => void = () => {};
    const readGate = new Promise<void>((resolve) => {
      failRead = resolve;
    });
    vi.spyOn(db.userInteractions, "toArray").mockImplementation((async () => {
      await readGate;
      throw new Error("read failed");
    }) as unknown as typeof db.userInteractions.toArray);

    const pending = bootstrapApp(rootElement, { db, reload: vi.fn(), slowInitMs: 10 });
    expect(await screen.findByRole("heading", SLOW_HEADING)).toBeInTheDocument();

    failRead();
    root = await pending;

    expect(await screen.findByRole("heading", ERROR_HEADING)).toBeInTheDocument();
    expect(screen.queryByRole("heading", SLOW_HEADING)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.title).toBe("起動エラー - Lumina");
    expect(rootElement.textContent).toMatch(SITE_DATA_DELETION);
  });

  // jsdom はアニメーションを実行しないため、遅延表示の指定そのものを確かめる
  it("index.html の起動中表示は 0.3 秒後に見えるようにする（Issue #129）", () => {
    const style = readIndexHtml().querySelector("style")?.textContent ?? "";

    expect(style).toMatch(/visibility:\s*hidden/);
    expect(style).toMatch(/animation:\s*boot-loading-show 0s linear 0\.3s forwards/);
    expect(style).toMatch(/@keyframes boot-loading-show\s*{\s*to\s*{\s*visibility:\s*visible/);
  });

  // ライブリージョンは中身が現れる前からある必要があるため、非表示になる要素の外側に置く
  it("index.html の起動中表示は、表示される前からある status の中に置く（Issue #129）", () => {
    const status = readIndexHtml().querySelector('#root [role="status"]');

    expect(status).not.toBeNull();
    expect(status?.closest(".boot-loading")).toBeNull();
    expect(status?.querySelector(".boot-loading")?.textContent).toContain(BOOT_LOADING_TEXT);
  });

  it("初期化が終わるまで index.html の起動中表示を残し、アプリの描画で置き換える（Issue #129）", async () => {
    putStaticShell(rootElement);
    db = new LuminaDB(uniqueDbName());
    let finishRead: (value: never[]) => void = () => {};
    vi.spyOn(db.userInteractions, "toArray").mockReturnValue(
      new Promise<never[]>((resolve) => {
        finishRead = resolve;
      }) as unknown as ReturnType<typeof db.userInteractions.toArray>
    );

    const pending = bootstrapApp(rootElement, { db, reload: vi.fn() });
    await act(() => wait(50));
    expect(rootElement.textContent).toContain(BOOT_LOADING_TEXT);

    finishRead([]);
    root = await pending;

    expect(await within(rootElement).findByRole("banner")).toBeInTheDocument();
    expect(rootElement.textContent).not.toContain(BOOT_LOADING_TEXT);
  });

  it("待機中の表示は index.html の起動中表示を置き換える（Issue #129）", async () => {
    putStaticShell(rootElement);
    db = new LuminaDB(uniqueDbName());
    let finishRead: (value: never[]) => void = () => {};
    vi.spyOn(db.userInteractions, "toArray").mockReturnValue(
      new Promise<never[]>((resolve) => {
        finishRead = resolve;
      }) as unknown as ReturnType<typeof db.userInteractions.toArray>
    );

    const pending = bootstrapApp(rootElement, { db, reload: vi.fn(), slowInitMs: 10 });

    expect(await screen.findByRole("heading", SLOW_HEADING)).toBeInTheDocument();
    expect(rootElement.textContent).not.toContain(BOOT_LOADING_TEXT);

    finishRead([]);
    root = await pending;
  });

  it("時間切れより前に初期化が終わったら、後から待機中の表示に切り替えない（Issue #110）", async () => {
    db = new LuminaDB(uniqueDbName());

    root = await bootstrapApp(rootElement, { db, reload: vi.fn(), slowInitMs: 50 });
    expect(await within(rootElement).findByRole("banner")).toBeInTheDocument();

    await act(() => wait(100));
    expect(screen.queryByRole("heading", SLOW_HEADING)).toBeNull();
    expect(within(rootElement).getByRole("banner")).toBeInTheDocument();
    expect(document.title).toBe("Lumina");
  });

  it("起動後に他のタブが新しい版で DB を開いたら、このタブの接続を閉じて再読み込みを促す（Issue #110）", async () => {
    const name = uniqueDbName();
    db = new LuminaDB(name);
    const reload = vi.fn();
    root = await bootstrapApp(rootElement, { db, reload });
    expect(await within(rootElement).findByRole("banner")).toBeInTheDocument();
    expect(db.isOpen()).toBe(true);

    // このタブが接続を閉じないと完了しない
    const newer = await openNewerVersion(name, 1000);
    newer.close();

    // 接続を閉じること自体は Dexie 標準の versionchange ハンドラでも成り立つ。このテストで修正を検証しているのはトースト
    expect(db.isOpen()).toBe(false);
    expect(await screen.findByText("別のタブで保存データの更新が始まりました")).toBeInTheDocument();
    expect(screen.getByText(/このタブは古い版のまま動いています/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
