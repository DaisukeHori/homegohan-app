// @vitest-environment node
/**
 * Wave 2 / F17: API セキュリティ修正の contract テスト
 * Issues: #163 #165 #166 #168 #169 #186 #187 #1219
 *
 * route は本番と同じ Node の環境で動かす。jsdom の環境は globalThis.File / Blob を jsdom のものに置き換える。
 * Node 26 の fetch (undici 8) の Request.formData() は、読み取った値が undici の File であることを確かめるので、
 * jsdom の環境では例外になり、/api/upload が 500 を返す (本番の Node では起きない)。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { RECIPE_AUTHOR_DISPLAY_NAMES_RPC } from '@/lib/recipes/viewer-lookups';

// --- shared supabase mock ---
const mockGetUser = vi.fn();
const mockGetSession = vi.fn();
const mockRefreshSession = vi.fn();
const mockFrom = vi.fn();
const mockStorageFrom = vi.fn();
// #257: view_count インクリメントは単一アトミック RPC (increment_recipe_view_count) 経由
const mockRpc = vi.fn().mockResolvedValue({ data: null, error: null });

const supabaseClient = {
  auth: {
    getUser: mockGetUser,
    getSession: mockGetSession,
    refreshSession: mockRefreshSession,
  },
  from: mockFrom,
  rpc: mockRpc,
  storage: { from: mockStorageFrom },
};

// service_role のクライアントは本物の getSupabaseAdmin を通す (#1162。下で差し替えた @supabase/supabase-js の createClient で作る)
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/server')>();
  return {
    createClient: () => supabaseClient,
    getSupabaseAdmin: actual.getSupabaseAdmin,
  };
});

// @supabase/supabase-js の直接インスタンス (service_role 用) もモック
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => supabaseClient,
}));

// #1164 /api/upload は 1 ユーザーあたり 10 回/分 (upload カテゴリ) で制限される。
// #186 の describe は同じユーザー (uid-1) で 10 回を超えて呼び、MIME / サイズ / magic bytes の検証だけを確かめたいので、
// upload カテゴリの判定だけを常に通す。それ以外のカテゴリ (#166 の contact など) は本物の判定を通す。
// upload の制限そのものは src/__tests__/api/upload-rate-limit.test.ts で確かめる。
// (vi.fn() ではなく普通の関数にしているのは、各 describe の vi.resetAllMocks() で挙動が消えないようにするため)
vi.mock('@/lib/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rate-limit')>();
  return {
    ...actual,
    checkRateLimit: (key: string, category: Parameters<typeof actual.checkRateLimit>[1]) =>
      category === 'upload'
        ? Promise.resolve({ success: true, limit: 10, remaining: 9, reset: Date.now() + 60_000, windowSec: 60 })
        : actual.checkRateLimit(key, category),
  };
});

// ─────────────────────────────────────────────
// #163 /api/log — 認証なし書き込み禁止
// ─────────────────────────────────────────────
import { POST as logPOST } from '../src/app/api/log/route';

describe('#163 /api/log POST', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // service_role 呼び出しに必要な環境変数をテスト用に設定
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it('未認証リクエストを 401 で拒否する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    const req = new Request('http://localhost/api/log', {
      method: 'POST',
      body: JSON.stringify({ level: 'error', message: 'hack' }),
    });
    const res = await logPOST(req as any);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'ログインが必要です' });
  });

  it('必須フィールド不足で 400 を返す', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    const req = new Request('http://localhost/api/log', {
      method: 'POST',
      body: JSON.stringify({ level: 'error' }), // message なし
    });
    const res = await logPOST(req as any);
    // message 不足 → 400 (認証チェック前にフィールド検証が走る)
    expect(res.status).toBe(400);
  });

  it('認証済みユーザーはログを書き込める', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
    const insertFn = vi.fn().mockResolvedValue({ error: null });
    mockFrom.mockReturnValue({ insert: insertFn });

    const req = new Request('http://localhost/api/log', {
      method: 'POST',
      body: JSON.stringify({ level: 'info', message: 'ok', metadata: {} }),
    });
    const res = await logPOST(req as any);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true });
  });
});

// ─────────────────────────────────────────────
// #165 /api/auth/session-sync — トークン非露出
// ─────────────────────────────────────────────
import { POST as sessionSyncPOST } from '../src/app/api/auth/session-sync/route';

describe('#165 /api/auth/session-sync POST', () => {
  beforeEach(() => vi.resetAllMocks());

  it('未認証時は 401 を返す', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    mockRefreshSession.mockResolvedValue({ data: { session: null }, error: { message: 'no session' } });
    const res = await sessionSyncPOST();
    expect(res.status).toBe(401);
  });

  it('認証済み時のレスポンスボディにトークンを含まない', async () => {
    mockGetSession.mockResolvedValue({
      data: {
        session: {
          access_token: 'secret-access',
          refresh_token: 'secret-refresh',
          user: { id: 'uid-1' },
        },
      },
      error: null,
    });
    const res = await sessionSyncPOST();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty('accessToken');
    expect(body).not.toHaveProperty('refreshToken');
    expect(body).toMatchObject({ ok: true });
  });
});

// ─────────────────────────────────────────────
// #166 /api/contact — rate limit
// ─────────────────────────────────────────────
import { POST as contactPOST } from '../src/app/api/contact/route';

describe('#166 /api/contact POST rate limit', () => {
  const validBody = JSON.stringify({
    inquiryType: 'general',
    email: 'test@example.com',
    subject: 'hello',
    message: 'world',
  });

  function makeRequest(ip = '1.2.3.4') {
    return new Request('http://localhost/api/contact', {
      method: 'POST',
      headers: { 'x-forwarded-for': ip, 'content-type': 'application/json' },
      body: validBody,
    }) as any;
  }

  beforeEach(() => vi.resetAllMocks());

  it('通常リクエストは 429 にならない', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    // route は保存した行を読み返さない (RETURNING を付けない)。insert の結果だけを返す
    mockFrom.mockReturnValue({ insert: vi.fn().mockResolvedValue({ data: null, error: null }) });

    const res = await contactPOST(makeRequest('10.0.0.1'));
    expect(res.status).not.toBe(429);
  });

  it('同一 IP から 11 回目のリクエストは 429 を返す', async () => {
    // モジュールを動的 import して rate limit map を含む状態にする
    // 11 回連続リクエスト (same IP)
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    mockFrom.mockReturnValue({ insert: vi.fn().mockResolvedValue({ data: null, error: null }) });

    const ip = `rate-limit-test-${Date.now()}`;
    let lastRes: any;
    for (let i = 0; i < 11; i++) {
      lastRes = await contactPOST(makeRequest(ip));
    }
    expect(lastRes.status).toBe(429);
  });
});

// ─────────────────────────────────────────────
// #168 /api/recipes/[id]/comments GET — user_id 非公開
// ─────────────────────────────────────────────
import { GET as commentsGET } from '../src/app/api/recipes/[id]/comments/route';

/** レシピのパスの id (UUID の形でない id は DB に渡さず 404 にするので、UUID の形にする。#1917) */
const RECIPE_ID = '30000000-0000-4000-8000-000000000001';

describe('#168 /api/recipes/[id]/comments GET', () => {
  beforeEach(() => vi.resetAllMocks());

  it('未認証は401を返す', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });

    const res = await commentsGET(new Request(`http://localhost/api/recipes/${RECIPE_ID}/comments`), {
      params: { id: RECIPE_ID },
    });
    expect(res.status).toBe(401);
  });

  // #948 でこのエンドポイントに認証必須化 (未認証401) が導入されたため、
  // 認証済みユーザーでコメント一覧を取得するケースで検証する。
  it('認証済みユーザーはコメント一覧を取得できる (user_id は含まれない)', async () => {
    // 書いた人の表示名は関数 recipe_author_display_names で引く (#1917・cross/21。埋め込みは PostgREST が解決できない)
    mockRpc.mockImplementation(async (fn: string) =>
      fn === RECIPE_AUTHOR_DISPLAY_NAMES_RPC
        ? { data: [{ author_id: 'uid-alice', display_name: 'Alice' }], error: null }
        : { data: null, error: null },
    );
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-reader' } }, error: null });
    const commentsResult = {
      data: [
        {
          id: 'c1',
          content: 'おいしい',
          rating: 5,
          created_at: '2024-01-01',
          user_id: 'uid-alice',
        },
      ],
      error: null,
    };
    // 並びは order を 2 回重ねる (書いた日時の新しい順 → id の順。#2139 T1)。最後に await した所で結果を返す
    const selectChain = {
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      then: (onFulfilled: (value: typeof commentsResult) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(commentsResult).then(onFulfilled, onRejected),
    };
    mockFrom.mockImplementation(() => ({ select: vi.fn().mockReturnValue(selectChain) }));

    const res = await commentsGET(new Request(`http://localhost/api/recipes/${RECIPE_ID}/comments`), {
      params: { id: RECIPE_ID },
    });
    expect(res.status).toBe(200);
    const { comments } = await res.json();
    expect(comments).toHaveLength(1);
    // user_id がレスポンスに含まれないこと (名前を引くために読んだ user_id も返さない)
    expect(comments[0]).not.toHaveProperty('userId');
    expect(comments[0]).not.toHaveProperty('user_id');
    expect(JSON.stringify(comments)).not.toContain('uid-alice');
    expect(comments[0]).toHaveProperty('authorName', 'Alice');
  });
});

// ─────────────────────────────────────────────
// #169 /api/recipes/[id] GET — 未認証で view_count 更新しない
// ─────────────────────────────────────────────
import { GET as recipeGET } from '../src/app/api/recipes/[id]/route';

describe('#169 /api/recipes/[id] GET view_count', () => {
  const recipeRow = {
    id: RECIPE_ID,
    user_id: 'uid-owner',
    is_public: true,
    name: 'Test',
    description: '',
    calories_kcal: null,
    cooking_time_minutes: null,
    servings: null,
    image_url: null,
    ingredients: [],
    steps: [],
    category: null,
    cuisine_type: null,
    difficulty: null,
    tags: [],
    nutrition: null,
    tips: null,
    video_url: null,
    source_url: null,
    view_count: 5,
    like_count: 0,
    created_at: '2024-01-01',
    updated_at: '2024-01-01',
    recipe_comments: [],
  };

  /** 自分のいいね (recipe_likes) を引くクエリ (#1917。埋め込まずに別のクエリで引く)。0 行 */
  const emptyLookup = () => {
    const chain = {
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    return { select: vi.fn().mockReturnValue(chain) };
  };

  beforeEach(() => {
    vi.resetAllMocks();
    // reset で mockRpc が undefined を返すと、作者の表示名の rpc (未ログインでも呼ぶ) の names.error で落ちる
    mockRpc.mockResolvedValue({ data: null, error: null });
  });

  it('未認証リクエストでは view_count を更新しない', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });

    const selectChainDetail = {
      // 埋め込んだコメントの並び (#2166 X6)
      order: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      // #1445: 詳細は .maybeSingle() で読む (0 行を 404 にするため)
      maybeSingle: vi.fn().mockResolvedValue({ data: recipeRow, error: null }),
    };
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue(selectChainDetail),
    });

    const res = await recipeGET(new Request(`http://localhost/api/recipes/${RECIPE_ID}`), {
      params: { id: RECIPE_ID },
    });
    expect(res.status).toBe(200);
    // #257: view_count 更新は increment_recipe_view_count RPC 経由。
    // 未認証時は当該 RPC が呼ばれていないこと(update モックは実装に存在せず検証にならないため RPC を直接検証)。
    expect(mockRpc).not.toHaveBeenCalledWith('increment_recipe_view_count', expect.anything());
    // 作者の表示名は未ログインでも引く (cross/21)
    expect(mockRpc).toHaveBeenCalledWith(RECIPE_AUTHOR_DISPLAY_NAMES_RPC, { p_user_ids: ['uid-owner'] });
  });

  it('認証済みリクエストでは view_count を更新する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-reader' } }, error: null });
    mockRpc.mockResolvedValue({ data: null, error: null });

    // #257: view_count 更新は SELECT+UPDATE ではなく単一アトミック RPC
    // (increment_recipe_view_count) で行われるため、詳細取得の select().eq().maybeSingle()
    // は1回だけ呼ばれ、そのまま recipeRow を返す。
    const selectChainDetail = {
      // 埋め込んだコメントの並び (#2166 X6)
      order: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      // #1445: 詳細は .maybeSingle() で読む (0 行を 404 にするため)
      maybeSingle: vi.fn().mockResolvedValue({ data: recipeRow, error: null }),
    };
    mockFrom.mockImplementation((table: string) =>
      table === 'recipes' ? { select: vi.fn().mockReturnValue(selectChainDetail) } : emptyLookup(),
    );

    const res = await recipeGET(new Request(`http://localhost/api/recipes/${RECIPE_ID}`), {
      params: { id: RECIPE_ID },
    });
    expect(res.status).toBe(200);
    expect(mockRpc).toHaveBeenCalledWith('increment_recipe_view_count', { recipe_id: RECIPE_ID });
  });
});

// ─────────────────────────────────────────────
// #186 /api/upload — MIME / size 検証
// ─────────────────────────────────────────────
import { POST as uploadPOST } from '../src/app/api/upload/route';

function makeJpegBuffer() {
  return new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]); // JPEG magic
}

function makeFakeBuffer() {
  return new Uint8Array([0x00, 0x01, 0x02, 0x03]);
}

/**
 * 32 バイトの RIFF コンテナのバイト列を作る (#1219)。
 * 'RIFF' (offset 0-3) + ファイルサイズ (offset 4-7, little endian) + 形式を表す FourCC (offset 8-11) + 本体。
 * WebP なら formType は 'WEBP'、WAV なら 'WAVE'、AVI なら 'AVI '。
 */
function makeRiffBuffer(formType: string) {
  const bytes = new Uint8Array(32);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
  bytes.set([bytes.length - 8, 0x00, 0x00, 0x00], 4); // サイズ欄
  bytes.set(Array.from(formType, (c) => c.charCodeAt(0)), 8); // offset 8-11 の FourCC
  return bytes;
}

function makeUploadRequest(file: File) {
  const formData = new FormData();
  formData.append('file', file);
  return new Request('http://localhost/api/upload', {
    method: 'POST',
    body: formData,
  }) as any;
}

describe('#186 /api/upload POST', () => {
  beforeEach(() => vi.resetAllMocks());

  it('未認証リクエストを 401 で拒否する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    const file = new File([makeJpegBuffer()], 'test.jpg', { type: 'image/jpeg' });
    const res = await uploadPOST(makeUploadRequest(file));
    expect(res.status).toBe(401);
  });

  it('許可外 MIME タイプを 400 で拒否する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
    const file = new File([makeJpegBuffer()], 'script.exe', { type: 'application/x-msdownload' });
    const res = await uploadPOST(makeUploadRequest(file));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'このファイルの種類はアップロードできません。JPEG・PNG・WebP の画像か PDF を選んでください',
    });
  });

  it('magic bytes が合わないファイルを 400 で拒否する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
    // MIME は image/jpeg と名乗るが中身は違う
    const file = new File([makeFakeBuffer()], 'fake.jpg', { type: 'image/jpeg' });
    const res = await uploadPOST(makeUploadRequest(file));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'ファイルの中身が、アップロードできる種類 (JPEG・PNG・WebP の画像か PDF) と一致しません',
    });
  });

  it('10MB 超ファイルを 400 で拒否する', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
    // 11MB のバッファ (magic bytes は JPEG)
    const large = new Uint8Array(11 * 1024 * 1024);
    large[0] = 0xFF; large[1] = 0xD8; large[2] = 0xFF;
    const file = new File([large], 'big.jpg', { type: 'image/jpeg' });
    const res = await uploadPOST(makeUploadRequest(file));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'ファイルの大きさは 10MB までです' });
  });

  it('正常な JPEG ファイルは 200 を返す', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });

    const uploadChain = { upload: vi.fn().mockResolvedValue({ error: null }) };
    const publicUrlChain = { getPublicUrl: vi.fn().mockReturnValue({ data: { publicUrl: 'https://storage/file.jpg' } }) };
    mockStorageFrom.mockReturnValue({ ...uploadChain, ...publicUrlChain });

    const file = new File([makeJpegBuffer()], 'photo.jpg', { type: 'image/jpeg' });
    const res = await uploadPOST(makeUploadRequest(file));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ url: expect.stringContaining('https://') });
  });

  // #1219: 以前は WebP を先頭 4 バイトの 'RIFF' だけで判定していたため、
  // WAV / AVI など他の RIFF ファイルも image/webp として保存・公開できてしまった。
  // 今は offset 8-11 の 'WEBP' (FourCC) まで確認する。PNG / PDF も短すぎる先頭一致をやめて標準のシグネチャ全体を見る。
  describe('magic bytes の厳密化 (#1219)', () => {
    /** 認証済みユーザーで Storage への保存が成功する状態にして、upload のモックを返す */
    function mockUploadSuccess() {
      mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
      const upload = vi.fn().mockResolvedValue({ error: null });
      const getPublicUrl = vi.fn().mockReturnValue({ data: { publicUrl: 'https://storage/file' } });
      mockStorageFrom.mockReturnValue({ upload, getPublicUrl });
      return upload;
    }

    /** 受け付けられ、期待した MIME タイプと拡張子で保存されることを確認する */
    async function expectAccepted(file: File, expected: { contentType: string; ext: string }) {
      const upload = mockUploadSuccess();
      const res = await uploadPOST(makeUploadRequest(file));
      expect(res.status).toBe(200);
      expect(upload).toHaveBeenCalledTimes(1);
      const [path, , options] = upload.mock.calls[0];
      expect(path).toMatch(new RegExp(`^uid-1/uploads/.+\\.${expected.ext}$`));
      expect(options).toMatchObject({ contentType: expected.contentType });
    }

    /** 400 で拒否され、Storage には一切触れないことを確認する */
    async function expectRejected(file: File) {
      mockGetUser.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
      const res = await uploadPOST(makeUploadRequest(file));
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'ファイルの中身が、アップロードできる種類 (JPEG・PNG・WebP の画像か PDF) と一致しません',
      });
      expect(mockStorageFrom).not.toHaveBeenCalled();
    }

    // 実在する 1x1 の WebP ファイル (画像として読み込めることを確認済み)。先頭は 'RIFF' + サイズ + 'WEBP' + 最初のチャンク
    const REAL_WEBP_FILES = [
      { label: 'lossy (VP8 )', base64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA' },
      { label: 'lossless (VP8L)', base64: 'UklGRiAAAABXRUJQVlA4TBQAAAAvAAAAAAdQgVQIIAAKmv7HiIj+Bw==' },
    ];

    it.each(REAL_WEBP_FILES)(
      '本物の WebP ファイル $label は 200 で、image/webp の .webp として保存する',
      async ({ base64 }) => {
        const file = new File([Buffer.from(base64, 'base64')], 'photo.webp', { type: 'image/webp' });
        await expectAccepted(file, { contentType: 'image/webp', ext: 'webp' });
      },
    );

    it('署名の 12 バイト (RIFF + サイズ + WEBP) ちょうどのヘッダーは受け付ける', async () => {
      const file = new File([makeRiffBuffer('WEBP').slice(0, 12)], 'min.webp', { type: 'image/webp' });
      await expectAccepted(file, { contentType: 'image/webp', ext: 'webp' });
    });

    it.each([
      { label: 'WAV (音声)', formType: 'WAVE' },
      { label: 'AVI (動画)', formType: 'AVI ' },
    ])('RIFF だが WEBP ではない $label を image/webp と偽っても 400 で拒否する', async ({ formType }) => {
      await expectRejected(new File([makeRiffBuffer(formType)], 'fake.webp', { type: 'image/webp' }));
    });

    // 11 バイトは署名 (12 バイト) にちょうど 1 バイト足りない境界
    it.each([0, 4, 8, 11])('短すぎるファイル (%i バイト) は 400 で拒否する', async (length) => {
      const file = new File([makeRiffBuffer('WEBP').slice(0, length)], 'short.webp', { type: 'image/webp' });
      await expectRejected(file);
    });

    it('WEBP の位置が offset 8 でない (RIFF の直後にある) ファイルは 400 で拒否する', async () => {
      const bytes = new Uint8Array(32);
      bytes.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
      bytes.set([0x57, 0x45, 0x42, 0x50], 4); // 'WEBP' が offset 4 にある
      await expectRejected(new File([bytes], 'shifted.webp', { type: 'image/webp' }));
    });

    it('先頭が RIFF でなければ offset 8 が WEBP でも 400 で拒否する', async () => {
      const bytes = makeRiffBuffer('WEBP');
      bytes.set([0x58, 0x58, 0x58, 0x58], 0); // 'XXXX'
      await expectRejected(new File([bytes], 'not-riff.webp', { type: 'image/webp' }));
    });

    it('PNG は 8 バイトのシグネチャ全体が一致すれば受け付ける', async () => {
      const png = new Uint8Array(16);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      await expectAccepted(new File([png], 'photo.png', { type: 'image/png' }), {
        contentType: 'image/png',
        ext: 'png',
      });
    });

    it('PNG の先頭 4 バイトだけ合っていて続きが違うファイルは 400 で拒否する', async () => {
      const fakePng = new Uint8Array(16);
      fakePng.set([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00], 0);
      await expectRejected(new File([fakePng], 'fake.png', { type: 'image/png' }));
    });

    it('PDF は %PDF- で始まれば受け付ける', async () => {
      const pdf = new TextEncoder().encode('%PDF-1.7\n%....');
      await expectAccepted(new File([pdf], 'doc.pdf', { type: 'application/pdf' }), {
        contentType: 'application/pdf',
        ext: 'pdf',
      });
    });

    it('%PDF の直後が - ではないファイルは 400 で拒否する', async () => {
      const fakePdf = new TextEncoder().encode('%PDFX1.7\n%....');
      await expectRejected(new File([fakePdf], 'fake.pdf', { type: 'application/pdf' }));
    });
  });
});

// ─────────────────────────────────────────────
// #187 /api/org/members GET — select 列制限
// (旧 /api/org/users は /api/org/members に統合済み: docs/design/00-existing-cleanup.md#L53)
// ─────────────────────────────────────────────
// org/members は cookies() を使う旧スタイルのため直接 import すると型エラーになりやすい。
// ここでは select 引数の変更が反映されているかをファイル内容で確認するスモークテストとする。
// #2073 S4 で GET は service_role で読むようになり、列は共通の定数 ORG_MEMBER_NAME_COLUMNS (4 つ。厳密な集合は
// tests/legal-text-1901.test.ts の T-32・route の単体テスト src/__tests__/api/org/members/list.test.ts が見る)
describe('#187 /api/org/members select 列制限', () => {
  it('select 引数に * が含まれないこと (ソースファイル確認)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const filePath = path.resolve(__dirname, '../src/app/api/org/members/route.ts');
    const source = fs.readFileSync(filePath, 'utf-8');
    // select('*') が残っていないことを確認
    expect(source).not.toMatch(/\.select\(['"`]\*['"`]\)/);
    // 必要カラムが明示されていることを確認 (列の定数を使い、その定数に * が無い)
    expect(source).toContain('.select(ORG_MEMBER_NAME_COLUMNS)');
    const { ORG_MEMBER_NAME_COLUMNS } = await import('@/schemas/membership/organization-member-name');
    expect(ORG_MEMBER_NAME_COLUMNS).not.toContain('*');
    expect(ORG_MEMBER_NAME_COLUMNS.startsWith('id,')).toBe(true);
  });
});
