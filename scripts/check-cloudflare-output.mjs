import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createClient } from "@libsql/client";
import {
	TextWriter,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipReader,
} from "@zip.js/zip.js";
import { toJSONAsync } from "seroval";
import { createTestHarness } from "wrangler";
import { supportedLocaleOptions } from "../src/app/_constants/locale.ts";
import { readServerFunctions } from "./server-functions.mjs";
import { copyTestDatabase } from "./test-database.mjs";
import { startTursoServer } from "./turso-dev-server.mjs";

const browserSuite = process.env.EVAME_BROWSER_SUITE ?? "all";
const browserType = process.env.EVAME_BROWSER_TYPE ?? "all";

function assertNoAutoTranslate(html, label) {
	assert.ok(
		/<html[^>]*\btranslate="no"/.test(html),
		`${label}: html要素にtranslate="no"を設定する`,
	);
	assert.ok(
		/<meta[^>]*\bname="google"[^>]*\bcontent="notranslate"|<meta[^>]*\bcontent="notranslate"[^>]*\bname="google"/.test(
			html,
		),
		`${label}: Googleの自動翻訳を抑止するmetaタグを含める`,
	);
}
assert.ok(
	[
		"all",
		"editor-drag",
		"editor-lists-clipboard",
		"editor-lists-structure",
		"editor-lists-formatting",
		"reader",
		"header",
		"article",
	].includes(browserSuite),
	`Unknown browser suite: ${browserSuite}`,
);
assert.ok(
	["all", "chromium", "webkit"].includes(browserType),
	`Unknown browser type: ${browserType}`,
);

await mkdir(".data", { recursive: true });
const databasePath = `.data/deployment-${randomUUID()}.db`;
await copyTestDatabase(databasePath);
const tursoServer = await startTursoServer(databasePath, null);
const databaseUrl = tursoServer.url;
const authSecret = "deployment-smoke-test-secret-32-characters";
const database = createClient({ url: databaseUrl });
const queuedTranslations = [];
const queueServer = createServer(async (request, response) => {
	let body = "";
	for await (const chunk of request) body += chunk;
	queuedTranslations.push(JSON.parse(body));
	response.setHeader("Content-Type", "application/json");
	response.end(JSON.stringify({ messageId: randomUUID() }));
});
await new Promise((resolve) => queueServer.listen(0, "127.0.0.1", resolve));
const queueUrl = `http://127.0.0.1:${queueServer.address().port}`;

const userId = randomUUID();
const token = randomUUID();
const handle = `worker-test-${userId}`;
const pageSlug = `worker-test-${userId}`;
let worker;
let harness;
let emptyHome;
try {
	harness = createTestHarness({
		workers: [
			{
				configPath: "dist/server/wrangler.json",
				secrets: {
					SENTRY_DSN: "",
					TURSO_DATABASE_URL: databaseUrl,
					TURSO_AUTH_TOKEN: "",
					BETTER_AUTH_SECRET: authSecret,
					BETTER_AUTH_URL: "http://localhost",
					AUTH_GOOGLE_ID: "deployment-smoke-google-id",
					AUTH_GOOGLE_SECRET: "deployment-smoke-google-secret",
					AUTH_RESEND_KEY: "re_deployment_smoke_test",
					GOOGLE_ANALYTICS_ID: "G-0000000000",
					QSTASH_TOKEN: "deployment-smoke-queue-token",
					QSTASH_URL: queueUrl,
					QSTASH_PUBLISH_BASE_URL: "https://example.test",
				},
			},
		],
	});
	const { url: serverUrl } = await harness.listen();
	worker = harness.getWorker("evame-start");
	for (let request = 0; request < 2; request++) {
		const response = await worker.fetch(
			"http://localhost/api/auth/get-session",
		);
		assert.equal(response.status, 200);
		assert.equal(await response.text(), "null");
	}
	console.log("Workersランタイムで認証APIを繰り返し呼び出せる");
	if (
		process.env.EVAME_BROWSER_TEST === "true" &&
		["all", "reader"].includes(browserSuite)
	) {
		const { chromium, expect } = await import("@playwright/test");
		const browser = await chromium.launch();
		const page = await browser.newPage();
		emptyHome = { browser, page };
		await page.goto(`${serverUrl.origin}/ja`);
		await page.waitForLoadState("networkidle");
		await expect(page.locator("main article")).toHaveCount(0);
	}
	await database.execute({
		sql: "INSERT INTO users (id, name, search_name, handle, email) VALUES (?, ?, ?, ?, ?)",
		args: [
			userId,
			"Worker Test",
			"worker test",
			handle,
			`${userId}@example.test`,
		],
	});
	await database.execute({
		sql: "INSERT INTO sessions (id, token, user_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		args: [
			randomUUID(),
			token,
			userId,
			Date.now() + 5 * 24 * 60 * 60 * 1000,
			Date.now() - 2 * 24 * 60 * 60 * 1000,
			Date.now() - 2 * 24 * 60 * 60 * 1000,
		],
	});
	const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", authSecret).update(token).digest("base64")}`)}`;
	for (const method of ["GET", "HEAD"]) {
		const redirect = await worker.fetch("http://localhost/?view=source", {
			method,
			headers: { cookie: "NEXT_LOCALE=ja" },
			redirect: "manual",
		});
		assert.equal(redirect.status, 307);
		assert.equal(redirect.headers.get("location"), "/ja?view=source");
		assert.equal(redirect.headers.get("cache-control"), "private, no-store");
	}
	const header = await worker.fetch(
		"http://localhost/api/reader-header?locale=ja",
		{ headers: { cookie } },
	);
	assert.equal(header.status, 200);
	assert.equal((await header.json()).user.handle, handle);
	assert.equal(header.headers.get("Cache-Control"), "private, no-store");
	assert.ok(
		header.headers
			.getSetCookie()
			.some((value) => value.startsWith("better-auth.session_token=")),
		"Readerのヘッダー取得でもセッション延長Cookieを返す",
	);
	const renewedSession = await database.execute({
		sql: "SELECT expires_at FROM sessions WHERE token = ?",
		args: [token],
	});
	assert.ok(
		Number(renewedSession.rows[0].expires_at) >
			Date.now() + 6 * 24 * 60 * 60 * 1000,
		"閲覧中のセッションを既存と同じ7日間へ延長する",
	);
	const session = await worker.fetch("http://localhost/api/auth/get-session", {
		headers: { cookie },
	});
	assert.equal(session.status, 200);
	assert.equal((await session.json()).user.id, userId);
	const functions = await readServerFunctions("dist/server/assets");
	const editFunction = functions.editPageContent_createServerFn_handler;
	assert.ok(editFunction, "記事保存のServer Functionが生成されている");
	const imageForm = new FormData();
	imageForm.set(
		"image",
		new File([await readFile("public/logo.png")], "logo.png", {
			type: "image/png",
		}),
	);
	const uploadRequest = new Request(
		"http://localhost/api/reader-actions?action=uploadImage",
		{
			method: "POST",
			headers: { cookie, origin: "http://localhost", "x-tsr-serverFn": "true" },
			body: imageForm,
		},
	);
	const uploadBody = await uploadRequest.arrayBuffer();
	const uploaded = await worker.fetch(uploadRequest.url, {
		method: uploadRequest.method,
		headers: Object.fromEntries(uploadRequest.headers),
		body: uploadBody.slice(0),
	});
	const uploadedBody = await uploaded.text();
	assert.equal(uploaded.status, 200, uploadedBody);
	const imageUrl = uploadedBody.match(/"https?:\/\/[^"]+"/)?.[0];
	assert.ok(imageUrl, uploadedBody);
	const uploadedUrl = new URL(JSON.parse(imageUrl));
	assert.equal(uploadedUrl.origin, "https://images.evame.tech");
	assert.ok(uploadedUrl.pathname.startsWith("/uploads/"), uploadedUrl.pathname);
	assert.equal(
		(await worker.fetch(`http://localhost/api/uploads${uploadedUrl.pathname}`))
			.status,
		404,
	);
	console.log(
		"WorkersランタイムでPNGをJPEGに変換し、R2へ画像をアップロードできる",
	);
	for (const text of ["Cloudflareで新規保存", "Cloudflareで更新保存"]) {
		const form = new FormData();
		form.set("pageSlug", pageSlug);
		form.set("userLocale", "ja");
		form.set("title", "Workers保存テスト");
		form.set(
			"pageContent",
			`<h2>Workersの目次見出し</h2><p>${text}</p><p><a href="https://x.com/example/status/123456789">X</a></p><h3>親の目次見出し</h3><h4>子の目次見出し</h4>`,
		);
		// NodeとWranglerのUndiciでFormDataの実装が異なるため、HTTP本文として渡す。
		const request = new Request(`http://localhost/_serverFn/${editFunction}`, {
			method: "POST",
			headers: { cookie, origin: "http://localhost", "x-tsr-serverFn": "true" },
			body: form,
		});
		const saved = await worker.fetch(request.url, {
			method: request.method,
			headers: Object.fromEntries(request.headers),
			body: await request.arrayBuffer(),
		});
		const savedBody = await saved.text();
		assert.equal(saved.status, 200, savedBody);
		const stored = await database.execute({
			sql: "SELECT status, mdast_json FROM pages WHERE slug = ?",
			args: [pageSlug],
		});
		assert.equal(stored.rows[0]?.status, "DRAFT", savedBody);
		assert.ok(
			JSON.stringify(stored.rows[0]?.mdast_json).includes(text),
			"保存した本文がDBに入っている",
		);
	}
	const exportContent = await database.execute(
		"INSERT INTO contents (kind) VALUES ('PAGE') RETURNING id",
	);
	const exportId = Number(exportContent.rows[0].id);
	await database.batch(
		[
			{
				sql: "INSERT INTO pages (id,slug,source_locale,status,user_id,mdast_json) VALUES (?,?,'ja','ARCHIVE',?,?)",
				args: [
					exportId,
					`export-${exportId}`,
					userId,
					JSON.stringify({
						type: "root",
						children: [
							{
								type: "paragraph",
								children: [
									{ type: "text", value: "アーカイブの原文" },
									{ type: "image", url: uploadedUrl.href, alt: "保存済み画像" },
								],
							},
						],
					}),
				],
			},
			{
				sql: "INSERT INTO segments (content_id,number,text,text_and_occurrence_hash) VALUES (?,0,'書き出し確認',?)",
				args: [exportId, randomUUID()],
			},
		],
		"write",
	);
	assert.equal(
		(await worker.fetch("http://localhost/api/export-pages")).status,
		401,
	);
	const exportResponse = await worker.fetch(
		"http://localhost/api/export-pages",
		{ headers: { cookie } },
	);
	assert.equal(exportResponse.status, 200);
	assert.equal(
		exportResponse.headers.get("cache-control"),
		"private, no-store",
	);
	const exportedZip = new ZipReader(
		new Uint8ArrayReader(new Uint8Array(await exportResponse.arrayBuffer())),
		{ useWebWorkers: false },
	);
	try {
		const entries = await exportedZip.getEntries();
		const document = entries.find(
			(entry) =>
				entry.filename === `documents/${exportId}-export-${exportId}.md`,
		);
		assert.ok(document && !document.directory);
		const markdown = await document.getData(new TextWriter());
		assert.ok(markdown.includes("アーカイブの原文"));
		assert.ok(markdown.includes('status: "ARCHIVE"'));
		const image = entries.find((entry) => entry.filename.startsWith("images/"));
		assert.ok(image && !image.directory);
		assert.ok(markdown.includes(`../${image.filename}`));
		const imageBytes = await image.getData(new Uint8ArrayWriter());
		assert.equal(imageBytes[0], 255);
		assert.equal(imageBytes[1], 216);
		assert.equal(
			entries.filter((entry) => entry.filename.startsWith("documents/")).length,
			2,
		);
	} finally {
		await exportedZip.close();
	}
	console.log(
		"Workersランタイムで非公開・アーカイブの原文とR2画像をストリームZIPへ書き出せる",
	);
	const editor = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}/edit`,
		{ headers: { cookie } },
	);
	const editorHtml = await editor.text();
	assert.equal(editor.status, 200, editorHtml);
	assert.ok(
		editorHtml.includes("Workers保存テスト"),
		"保存した記事を編集画面で再取得できる",
	);
	assertNoAutoTranslate(editorHtml, "編集画面");
	console.log(
		"Workersランタイムで認証済みセッションを検証し、非公開記事の新規保存・更新・編集画面を確認できる",
	);
	// 5件/ページで154ページある本番規模でも、保存時に一覧を再生成しない。
	await database.batch(
		[
			"WITH RECURSIVE n(id) AS (SELECT -1 UNION ALL SELECT id-1 FROM n WHERE id > -768) INSERT INTO contents (id,kind) SELECT id,'PAGE' FROM n",
			{
				sql: "INSERT INTO pages (id,slug,source_locale,status,user_id,created_at,published_at,mdast_json) SELECT id,'load-test-' || (-id),'ja','PUBLIC',?,0,0,'{\"type\":\"root\",\"children\":[]}' FROM contents WHERE id < 0",
				args: [userId],
			},
			"INSERT INTO segments (content_id,number,text,text_and_occurrence_hash) SELECT id,0,slug,slug FROM pages WHERE id < 0",
		],
		"write",
	);
	const childContent = await database.execute(
		"INSERT INTO contents (kind) VALUES ('PAGE') RETURNING id",
	);
	const childPageId = Number(childContent.rows[0].id);
	await database.execute({
		sql: "INSERT INTO pages (id, slug, source_locale, status, user_id, mdast_json, parent_id) SELECT ?, ?, source_locale, 'PUBLIC', user_id, mdast_json, id FROM pages WHERE slug = ?",
		args: [childPageId, `${pageSlug}-child`, pageSlug],
	});
	await database.execute({
		sql: "INSERT INTO segments (content_id, number, text, text_and_occurrence_hash) SELECT ?, number, text, text_and_occurrence_hash FROM segments WHERE content_id = (SELECT id FROM pages WHERE slug = ?)",
		args: [childPageId, pageSlug],
	});
	const article = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}`,
		{ headers: { cookie } },
	);
	const articleHtml = await article.text();
	assert.equal(article.status, 200, articleHtml);
	assertNoAutoTranslate(articleHtml, "記事ページ");
	assert.ok(
		(articleHtml.match(/<link[^>]+rel="stylesheet"/g) ?? []).length === 1,
		"記事の小さいCSSはHTMLに含め、大きい共通CSSだけを別に取得する",
	);
	assert.ok(
		!articleHtml.includes('component-export="TweetsIsland"'),
		"埋め込みは本文全体のReact起動を待たず必要なページだけで読み込む",
	);
	assert.ok(
		articleHtml.includes('data-tweet-id="123456789"'),
		"埋め込みの起動に必要なIDをHTMLに含める",
	);
	assert.ok(
		articleHtml.includes("Cloudflareで更新保存"),
		"記事本文をSSRできる",
	);
	const tocScript = articleHtml.match(/src="([^"]*toc\.astro[^"]*\.js)"/)?.[1];
	assert.ok(tocScript, "目次のある記事だけで専用の開閉処理を配信する");
	const readerAssetPath = articleHtml.match(/component-url="([^"]+)"/)?.[1];
	assert.ok(readerAssetPath?.startsWith("/_astro/"));
	const readerAsset = await worker.fetch(`http://localhost${readerAssetPath}`);
	assert.equal(readerAsset.status, 200, "同じWorkerからAstroのJSを取得できる");
	assert.ok(readerAsset.headers.get("Content-Type")?.includes("javascript"));
	assert.ok(readerAsset.headers.get("Cache-Control")?.includes("immutable"));
	assert.equal(readerAsset.headers.get("Set-Cookie"), null);
	console.log("Workersランタイムで保存した記事の閲覧ページを表示できる");
	const childArticle = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}-child`,
	);
	const childArticleHtml = await childArticle.text();
	assert.equal(childArticle.status, 200);
	assert.ok(
		childArticleHtml.includes("Cloudflareで更新保存"),
		"親記事のある記事でも本文をSSRできる",
	);
	assert.ok(
		childArticleHtml.includes('aria-label="page tree"'),
		"親記事のある記事で階層ナビゲーションをSSRできる",
	);
	console.log("親記事のある記事で本文と階層ナビゲーションをSSRできる");
	const storedPage = await database.execute({
		sql: "SELECT id FROM pages WHERE slug = ?",
		args: [pageSlug],
	});
	const publishFunction = functions.togglePublishAction_createServerFn_handler;
	assert.ok(publishFunction, "公開状態を変更するServer Functionが生成される");
	const published = await worker.fetch(
		"http://localhost/_serverFn/" + publishFunction,
		{
			method: "POST",
			headers: {
				cookie,
				origin: "http://localhost",
				"x-tsr-serverFn": "true",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(
				await toJSONAsync({
					data: { pageId: Number(storedPage.rows[0].id), locale: "ja" },
				}),
			),
		},
	);
	assert.equal(published.status, 200, await published.text());
	if (emptyHome) {
		const publishedHome = await fetch(`${serverUrl.origin}/ja`);
		assert.equal(publishedHome.status, 200);
		assert.ok(
			(await publishedHome.text()).includes("Workers保存テスト"),
			"公開APIの成功直後に、空だったトップのHTMLにも記事を反映する",
		);
		const { expect } = await import("@playwright/test");
		await emptyHome.page.evaluate(() =>
			window.dispatchEvent(new Event("focus")),
		);
		await expect(
			emptyHome.page.getByRole("link", { name: "Workers保存テスト" }).first(),
		).toBeVisible();
		await expect(
			emptyHome.page
				.locator("main article")
				.first()
				.getByRole("button", { name: "Like", exact: true }),
		).toBeEnabled();
		await emptyHome.browser.close();
		console.log(
			"記事が0件のトップからも自動更新で記事と操作可能ないいねを表示できる",
		);
	}
	const commentIds = [];
	for (let index = 0; index < 22; index++) {
		const text =
			index === 21
				? "reply-marker-last"
				: `comment-marker-${String(index + 1).padStart(2, "0")}`;
		const content = await database.execute(
			"INSERT INTO contents (kind) VALUES ('PAGE_COMMENT') RETURNING id",
		);
		const id = Number(content.rows[0].id);
		await database.execute({
			sql: "INSERT INTO page_comments (id, page_id, user_id, parent_id, locale, mdast_json, created_at) VALUES (?, ?, ?, ?, 'ja', ?, ?)",
			args: [
				id,
				storedPage.rows[0].id,
				userId,
				index === 21 ? commentIds[20] : null,
				JSON.stringify({
					type: "root",
					children: [
						{ type: "paragraph", children: [{ type: "text", value: text }] },
					],
				}),
				Date.UTC(2026, 0, 1, 0, 0, index),
			],
		});
		await database.execute({
			sql: "INSERT INTO segments (content_id, number, text, text_and_occurrence_hash) VALUES (?, 0, ?, ?)",
			args: [id, text, text],
		});
		commentIds.push(id);
	}
	await database.execute({
		sql: "INSERT INTO segment_translations (segment_id, user_id, locale, text) SELECT id, ?, 'en', 'Existing English translation' FROM segments WHERE content_id = ? AND number = 1",
		args: [userId, storedPage.rows[0].id],
	});
	const publicArticle = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}`,
	);
	const publicArticleHtml = await publicArticle.text();
	assert.equal(publicArticle.status, 200, publicArticleHtml);
	assert.equal(
		publicArticle.headers.get("X-Evame-HTML"),
		"astro",
		"事前生成せず最初の閲覧で本文をSSRする",
	);
	assert.ok(
		publicArticleHtml.includes("Cloudflareで更新保存"),
		"ログインせずに公開記事の本文を読める",
	);
	assert.ok(
		publicArticleHtml.includes(">comment-marker-01<"),
		"最初のコメントをSSRする",
	);
	assert.ok(
		!publicArticleHtml.includes("comment-marker-21"),
		"21件目のスレッドを初回に取得しない",
	);
	assert.ok(
		publicArticleHtml.includes(
			`href="/ja/${handle}/${pageSlug}?page=2#comments"`,
		),
		"続きのコメントへのリンクを表示する",
	);
	const secondCommentPage = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}?page=2`,
	);
	assert.equal(secondCommentPage.status, 200);
	const secondCommentHtml = await secondCommentPage.text();
	assert.ok(
		secondCommentHtml.includes(">comment-marker-21<"),
		"2ページ目で21件目のコメントを読める",
	);
	assert.ok(
		secondCommentHtml.includes(">reply-marker-last<"),
		"2ページ目のコメントに付いた返信も読める",
	);
	assert.ok(
		!secondCommentHtml.includes("comment-marker-01"),
		"2ページ目では1ページ目のコメントを取得しない",
	);
	console.log(
		"Workersランタイムで20件ずつコメントをSSRし、続きのページと返信も表示できる",
	);
	const image = await worker.fetch(
		"http://localhost/api/og?slug=deployment-smoke-missing-page&locale=ja",
	);
	assert.equal(image.status, 200);
	assert.equal(image.headers.get("content-type"), "image/png");
	assert.deepEqual(
		new Uint8Array(await image.arrayBuffer()).slice(0, 8),
		new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
	);
	console.log("WorkersランタイムでDBに接続し、OG画像をPNGで生成できる");

	for (const { code: locale } of supportedLocaleOptions) {
		const response = await worker.fetch("http://localhost/" + locale);
		const html = await response.text();
		assert.equal(response.status, 200, html.slice(0, 500));
		assertNoAutoTranslate(html, `${locale} トップ`);
		assert.ok(
			(html.match(/<link[^>]+rel="stylesheet"/g) ?? []).length === 1,
			`${locale}: トップも大きい共通CSSだけを別に取得する`,
		);
		assert.ok(
			html.includes("astro-island"),
			locale + ": AstroでHTMLを描画する",
		);
		assert.ok(
			!/<[a-z][^>]*\bclass="[^"]*\babout-section\b/.test(html),
			locale + ": トップに長い説明文を表示しない",
		);
		assert.ok(
			html.includes("Workers保存テスト"),
			locale + ": 最初のHTMLに記事一覧を含める",
		);
		assert.ok(
			!html.includes('component-export="HomeFeedIsland"'),
			`${locale}: 一覧全体をhydrateしない`,
		);
		assert.ok(
			!html.includes('component-export="TranslationsIsland"'),
			`${locale}: 段落を操作しないトップには翻訳フォームを配信しない`,
		);
		assert.ok(
			!html.includes(tocScript),
			`${locale}: トップに目次のコードを配信しない`,
		);
		const feed = await worker.fetch(
			`http://localhost/api/home-feed?locale=${locale}`,
		);
		const feedHtml = await feed.text();
		assert.equal(feed.status, 200, feedHtml.slice(0, 500));
		assert.equal(feed.headers.get("cache-control"), "private, no-store");
		assert.ok(
			feedHtml.includes("data-home-pages") &&
				feedHtml.includes("Workers保存テスト"),
		);
		assert.ok(
			!feedHtml.includes("<html") && !feedHtml.includes("<header"),
			`${locale}: 一覧のHTMLだけを更新する`,
		);
		assert.ok(
			!html.includes("better-auth.session_token="),
			locale + ": 認証セッションをHTMLに含めない",
		);
		assert.ok(
			html.includes("G-0000000000"),
			locale + ": Analytics設定を保持する",
		);
	}
	console.log(
		"全21言語で記事一覧を最初のAstro HTMLに含め、説明文をAboutに分離できる",
	);
	for (const query of ["", "?locale=unknown", "?locale=ja%2F..%2Fen"]) {
		assert.equal(
			(await worker.fetch(`http://localhost/api/home-feed${query}`)).status,
			400,
		);
	}
	const about = await worker.fetch("http://localhost/ja/about");
	assert.equal(about.status, 200);
	assert.ok(
		(await about.text()).includes("about-section"),
		"Aboutで説明文を維持する",
	);
	if (process.env.EVAME_BROWSER_TEST === "true") {
		const { chromium, webkit } = await import("@playwright/test");
		const browserTypes =
			browserType === "all"
				? [chromium, webkit]
				: [browserType === "chromium" ? chromium : webkit];
		const includeReader = browserSuite === "all" || browserSuite === "reader";
		if (includeReader) {
			const { checkAppLogin } = await import("./check-app-login.mjs");
			await checkAppLogin(serverUrl.origin, cookie);
		}
		if (browserSuite === "all" || browserSuite.startsWith("editor-")) {
			const { checkEditorBrowser } = await import("./check-editor-browser.mjs");
			await checkEditorBrowser(
				serverUrl.origin,
				cookie,
				browserTypes,
				browserSuite,
				uploadedUrl.href,
			);
		}
		if (includeReader || browserSuite === "header") {
			const notificationActorId = randomUUID();
			await database.execute({
				sql: "INSERT INTO users (id, name, search_name, handle, email) VALUES (?, '通知確認ユーザー', 'notification actor', ?, ?)",
				args: [
					notificationActorId,
					`notification-${notificationActorId}`,
					`${notificationActorId}@example.test`,
				],
			});
			await database.execute({
				sql: "INSERT INTO notifications (user_id, actor_id, type) VALUES (?, ?, 'FOLLOW')",
				args: [userId, notificationActorId],
			});
			if (browserSuite === "all" || browserSuite === "header") {
				const { checkPublicBrowser } = await import(
					"./check-public-browser.mjs"
				);
				await checkPublicBrowser(
					browserTypes,
					"header",
					serverUrl.origin,
					cookie,
					handle,
					pageSlug,
				);
			}
		}
		if (includeReader) {
			const { checkReaderBrowser } = await import("./check-reader-browser.mjs");
			await checkReaderBrowser(serverUrl.origin, cookie, handle, pageSlug);
			assert.equal(
				queuedTranslations.length,
				4,
				"コメント翻訳をローカルのキューへ投入する",
			);
		}
		if (browserSuite === "all" || browserSuite === "article") {
			const articleUserId = randomUUID();
			const articleHandle = `article-${articleUserId}`;
			const articleToken = randomUUID();
			await database.batch(
				[
					{
						sql: "INSERT INTO users (id,name,search_name,handle,email) VALUES (?, 'Article Test', 'Article Test', ?, ?)",
						args: [
							articleUserId,
							articleHandle,
							`${articleHandle}@example.test`,
						],
					},
					{
						sql: "INSERT INTO sessions (id,token,user_id,expires_at) VALUES (?,?,?,?)",
						args: [
							randomUUID(),
							articleToken,
							articleUserId,
							Date.now() + 3600000,
						],
					},
				],
				"write",
			);
			let articleParentId = null;
			for (const suffix of ["", "-child"]) {
				const content = await database.execute(
					"INSERT INTO contents (kind) VALUES ('PAGE') RETURNING id",
				);
				const id = Number(content.rows[0].id);
				await database.execute({
					sql: "INSERT INTO pages (id,slug,source_locale,status,user_id,mdast_json,parent_id) SELECT ?, ?, source_locale, 'PUBLIC', ?, mdast_json, ? FROM pages WHERE slug = ?",
					args: [
						id,
						`${articleHandle}${suffix}`,
						articleUserId,
						articleParentId,
						pageSlug,
					],
				});
				await database.execute({
					sql: "INSERT INTO segments (content_id,number,text,text_and_occurrence_hash) SELECT ?,number,text,text_and_occurrence_hash FROM segments WHERE content_id = (SELECT id FROM pages WHERE slug = ?)",
					args: [id, pageSlug],
				});
				if (articleParentId === null) articleParentId = id;
			}
			await database.execute({
				sql: "INSERT INTO segment_translations (segment_id,user_id,locale,text) SELECT id, ?, 'en', 'Existing English translation' FROM segments WHERE content_id = ? AND number = 1",
				args: [articleUserId, articleParentId],
			});
			const articleCookie = `better-auth.session_token=${encodeURIComponent(`${articleToken}.${createHmac("sha256", authSecret).update(articleToken).digest("base64")}`)}`;
			const queuedBeforeArticle = queuedTranslations.length;
			try {
				const { checkPublicBrowser } = await import(
					"./check-public-browser.mjs"
				);
				await checkPublicBrowser(
					browserTypes,
					"article",
					serverUrl.origin,
					articleCookie,
					articleHandle,
					articleHandle,
				);
				assert.equal(
					queuedTranslations.length - queuedBeforeArticle,
					browserTypes.length * 4,
					"各ブラウザーのコメント2件を英語・中国語への翻訳キューへ投入する",
				);
			} finally {
				await database.batch(
					[
						{
							sql: "DELETE FROM contents WHERE id IN (SELECT id FROM page_comments WHERE user_id = ?)",
							args: [articleUserId],
						},
						{
							sql: "DELETE FROM contents WHERE id IN (SELECT id FROM pages WHERE user_id = ?)",
							args: [articleUserId],
						},
						{ sql: "DELETE FROM users WHERE id = ?", args: [articleUserId] },
					],
					"write",
				);
			}
		}
	}
	const publicEdit = new FormData();
	publicEdit.set("pageSlug", pageSlug);
	publicEdit.set("userLocale", "ja");
	publicEdit.set("title", "Workers保存テスト");
	publicEdit.set("pageContent", "<p>公開記事を更新した本文</p>");
	const publicRequest = new Request(
		`http://localhost/_serverFn/${editFunction}`,
		{
			method: "POST",
			headers: { cookie, origin: "http://localhost", "x-tsr-serverFn": "true" },
			body: publicEdit,
		},
	);
	const saveStarted = performance.now();
	const publicBody = await publicRequest.arrayBuffer();
	const saves = await Promise.all(
		[1, 2].map(() =>
			worker.fetch(publicRequest.url, {
				method: "POST",
				headers: Object.fromEntries(publicRequest.headers),
				body: publicBody.slice(0),
			}),
		),
	);
	for (const saved of saves) {
		assert.equal(saved.status, 200, await saved.text());
	}
	const saveMs = performance.now() - saveStarted;
	assert.ok(
		saveMs < 30000,
		`768記事以上の本文更新が30秒未満で完了する: ${Math.round(saveMs)}ms`,
	);
	console.log(
		`154ページ以上の一覧がある状態で公開記事の同時保存2件: ${Math.round(saveMs)}ms`,
	);
	const revised = await worker.fetch(
		`http://localhost/ja/${handle}/${pageSlug}`,
	);
	assert.equal(revised.status, 200);
	assert.ok(
		(await revised.text()).includes("公開記事を更新した本文"),
		"公開記事の保存後に本文HTMLを更新する",
	);
	const changed = await worker.fetch(
		"http://localhost/_serverFn/" + publishFunction,
		{
			method: "POST",
			headers: {
				cookie,
				origin: "http://localhost",
				"x-tsr-serverFn": "true",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(
				await toJSONAsync({
					data: { pageId: Number(storedPage.rows[0].id), locale: "ja" },
				}),
			),
		},
	);
	assert.equal(changed.status, 200, await changed.text());
	const hiddenArticle = await worker.fetch(
		"http://localhost/ja/" + handle + "/" + pageSlug,
	);
	assert.equal(
		hiddenArticle.status,
		404,
		"非公開にした記事をキャッシュに残さない",
	);
	const updatedHome = await worker.fetch("http://localhost/ja");
	assert.equal(updatedHome.status, 200);
	assert.ok(
		!(await updatedHome.text()).includes("Workers保存テスト"),
		"非公開にした記事を一覧から除外する",
	);
	console.log(
		"非公開化のHTTP処理でAstroキャッシュを無効化し、本文と一覧を更新できる",
	);
	const archiveFunction = functions.archivePageAction_createServerFn_handler;
	assert.ok(archiveFunction, "削除のServer Functionが生成される");
	for (const [action, expectedStatus] of [
		[publishFunction, 200],
		[archiveFunction, 404],
	]) {
		const result = await worker.fetch(`http://localhost/_serverFn/${action}`, {
			method: "POST",
			headers: {
				cookie,
				origin: "http://localhost",
				"x-tsr-serverFn": "true",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(
				await toJSONAsync({
					data: { pageId: Number(storedPage.rows[0].id), locale: "ja" },
				}),
			),
		});
		assert.equal(result.status, 200);
		const visible = await worker.fetch(
			`http://localhost/ja/${handle}/${pageSlug}`,
		);
		assert.equal(
			visible.status,
			expectedStatus,
			"削除後は本文の配信を停止する",
		);
	}
	console.log("公開後の本文更新・再公開・削除のHTTP操作をHTMLへ反映できる");
	const normalImage = await worker.fetch(
		"http://localhost/api/og?slug=evame-ja&locale=ja",
	);
	assert.equal(normalImage.status, 200);
	assert.equal(normalImage.headers.get("content-type"), "image/png");
	assert.deepEqual(
		new Uint8Array(await normalImage.arrayBuffer()).slice(0, 8),
		new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
	);
	console.log(
		"Workersランタイムで日本語フォントとロゴを使ったOG画像を生成できる",
	);

	await harness.update((options) => ({
		...options,
		workers: options.workers.map((config) => ({
			...config,
			secrets: { ...config.secrets, CF_IMAGE_HOST: "" },
		})),
	}));
	const previewWorker = harness.getWorker("evame-start");
	const previewUpload = await previewWorker.fetch(uploadRequest.url, {
		method: uploadRequest.method,
		headers: Object.fromEntries(uploadRequest.headers),
		body: uploadBody.slice(0),
	});
	const previewUploadBody = await previewUpload.text();
	assert.equal(previewUpload.status, 200, previewUploadBody);
	const previewImageUrl = previewUploadBody.match(
		/"\/api\/uploads\/uploads\/[^"]+"/,
	)?.[0];
	assert.ok(previewImageUrl, previewUploadBody);
	const previewImage = await previewWorker.fetch(
		new URL(JSON.parse(previewImageUrl), "http://localhost").href,
	);
	assert.equal(previewImage.status, 200);
	assert.equal(previewImage.headers.get("content-type"), "image/jpeg");
	assert.equal(
		previewImage.headers.get("content-security-policy"),
		"default-src 'none'; sandbox",
	);
	assert.deepEqual(
		new Uint8Array(await previewImage.arrayBuffer()).slice(0, 3),
		new Uint8Array([255, 216, 255]),
	);
	console.log(
		"Previewでは画像のアップロードと表示を同じWorkerのR2へ揃えられる",
	);

	await harness.update((options) => ({
		...options,
		workers: options.workers.map((config) => ({
			...config,
			secrets: { ...config.secrets, DATABASE_MIGRATION: "true" },
		})),
	}));
	const stoppedWorker = harness.getWorker("evame-start");
	for (const path of ["/ja", "/api/auth/get-session"]) {
		const response = await stoppedWorker.fetch(`http://localhost${path}`);
		assert.equal(response.status, 503);
		assert.equal(response.headers.get("retry-after"), "60");
	}
	console.log("DB移行中は公開HTMLとAPIを503で停止できる");
} catch (error) {
	const logs = harness?.getLogs();
	if (logs?.length)
		console.error(JSON.stringify({ workerLogs: logs.slice(-20) }));
	throw error;
} finally {
	await emptyHome?.browser.close();
	await harness?.close();
	await new Promise((resolve, reject) =>
		queueServer.close((error) => (error ? reject(error) : resolve())),
	);
	database.close();
	await tursoServer.stop();
	for (const suffix of ["", "-wal", "-shm"])
		await rm(databasePath + suffix, { force: true });
}
