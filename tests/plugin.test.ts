/**
 * 本番の境界を通した試験。
 *
 * `createPluginRuntimeTestHost()` は、実際の権限・公開ルート・ストレージ・
 * メール配送・定期実行を通してくれる。**素関数だけを呼ぶ試験にしない**のが肝で、
 * 「公開ルートが本当に公開なのか」「Turnstile の往復が落ちたときに通してしまわないか」は
 * ここでしか分からない。
 *
 * 外への往復（Turnstile と Cloudflare の API）は `host.http.respond()` で差し替える。
 */

import { afterEach, describe, expect, it } from "vitest";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";

import readme from "../README.md?raw";

import { formSnippet } from "../src/admin";

type Host = Awaited<ReturnType<typeof createPluginRuntimeTestHost>>;

let host: Host | undefined;

afterEach(async () => {
	await host?.dispose();
	host = undefined;
});

type BlockResponseLike = { blocks: unknown[]; toast?: { type?: string; message?: string } };

const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const ORIGIN = "https://example.test";

/** 受け口が開く最小限の設定。試験ごとに足し引きする。 */
const READY_SETTINGS = {
	siteName: "試験サイト",
	notifyTo: "owner@example.test",
	senderAddress: "contact@example.test",
	turnstileSiteKey: "0x4AAAAAAAAAAAAAAAAAAAAA",
	turnstileSecretKey: "1x0000000000000000000000000000000AA",
	mailProvider: "emdash",
	autoReply: true,
	minFillSeconds: 0,
};

async function setup(settings: Record<string, unknown> = READY_SETTINGS): Promise<Host> {
	const created = await createPluginRuntimeTestHost();
	for (const [key, value] of Object.entries(settings)) {
		await created.fixtures.plugin.setting(key, value);
	}
	await created.actions.plugin.activate();
	return created;
}

/**
 * Turnstile の答えを決める。
 *
 * `http.respond()` は**1回使うと消える待ち行列**なので、呼ぶ回数だけ積む。
 * 積み忘れると往復が失敗し、**プラグインは通さない方へ倒す**（それが正しい挙動）。
 * 余分に積んでも害はない。
 */
async function turnstileSays(h: Host, success: boolean, times = 5) {
	for (let i = 0; i < times; i++) {
		await h.http.respond(
			TURNSTILE_URL,
			new Response(
				JSON.stringify({ success, "error-codes": success ? [] : ["invalid-input-response"] }),
				{ headers: { "content-type": "application/json" } },
			),
		);
	}
}

/** Cloudflare Email Sending の答えを決める。通知と確認メールで2回呼ばれる。 */
async function cloudflareSays(h: Host, url: string, make: () => Response, times = 4) {
	for (let i = 0; i < times; i++) await h.http.respond(url, make());
}

/**
 * ルートの応答は `{ success, data }` で包まれて返る。
 * 中身だけを見たいので、ここで一度ほどく。
 */
async function unwrap(response: Response): Promise<Record<string, unknown>> {
	const envelope = (await response.json()) as { success?: boolean; data?: unknown };
	return (envelope.data ?? envelope) as Record<string, unknown>;
}

async function getToken(h: Host): Promise<string> {
	const response = await h.actions.routes.request("token", { method: "GET", url: `${ORIGIN}/token` });
	const body = await unwrap(response);
	expect(body.ok).toBe(true);
	return body.token as string;
}

type SubmitOverrides = {
	fields?: Record<string, string>;
	origin?: string | null;
	token?: string;
	ip?: string;
};

async function submit(h: Host, overrides: SubmitOverrides = {}) {
	const token = overrides.token ?? (await getToken(h));
	const body = new URLSearchParams({
		name: "山田 太郎",
		email: "visitor@example.net",
		message: "自動返信の確認です。これは試験の送信です。",
		_t: token,
		"cf-turnstile-response": "dummy-turnstile-token",
		...overrides.fields,
	});

	const headers: Record<string, string> = {
		"content-type": "application/x-www-form-urlencoded",
	};
	const origin = overrides.origin === undefined ? ORIGIN : overrides.origin;
	if (origin) headers.origin = origin;
	// 接続元は `meta` ではなくヘッダから取られる。**本番の Cloudflare では
	// `cf` オブジェクトがある要求の `CF-Connecting-IP` だけが信用される**ので、
	// 試験では vitest.config.ts で同じ名前を信用するヘッダに宣言している。
	const ip = overrides.ip === undefined ? "203.0.113.9" : overrides.ip;
	if (ip) headers["cf-connecting-ip"] = ip;

	const response = await h.actions.routes.request("submit", {
		method: "POST",
		url: `${ORIGIN}/submit`,
		headers,
		rawBody: body.toString(),
	});
	return { status: response.status, body: await unwrap(response) };
}

/* ------------------------------------------------------------------ *
 * 設定が足りないとき
 * ------------------------------------------------------------------ */

describe("設定が足りないとき", () => {
	it("受け口は閉じている（開ける方へ倒さない）", async () => {
		host = await setup({ notifyTo: "owner@example.test" });
		await turnstileSays(host, true);
		const result = await submit(host, { token: `0.${"a".repeat(64)}` });
		expect(result.body.ok).toBe(false);
		expect(result.body.error).toBe("フォームは準備中です。");
	});

	it("札も渡さない", async () => {
		host = await setup({});
		const response = await host.actions.routes.request("token", { method: "GET", url: `${ORIGIN}/token` });
		expect((await unwrap(response)).ok).toBe(false);
	});

	it("管理画面は「閉じている」と出す", async () => {
		host = await setup({});
		const page = await host.admin.loadPage("/messages");
		const banner = page.blocks.find((b) => b.type === "banner") as { title?: string } | undefined;
		expect(banner?.title).toBe("受け口は閉じています");
	});
});

/* ------------------------------------------------------------------ *
 * 通し（保存とメール2通）
 * ------------------------------------------------------------------ */

describe("正しく送ったとき", () => {
	it("保存され、通知と確認メールが出る", async () => {
		host = await setup();
		await turnstileSays(host, true);

		const result = await submit(host);
		expect(result.body).toEqual({ ok: true });

		const stored = await host.inspect.storage.list("messages");
		expect(stored).toHaveLength(1);
		const record = stored[0].data as Record<string, unknown>;
		expect(record.name).toBe("山田 太郎");
		expect(record.email).toBe("visitor@example.net");
		expect(record.status).toBe("new");
		expect(record.notified).toBe(true);
		expect(record.autoReplied).toBe(true);

		const mails = await host.inspect.email();
		expect(mails).toHaveLength(2);
		const notify = mails.find((m) => m.to === "owner@example.test");
		const confirm = mails.find((m) => m.to === "visitor@example.net");
		expect(notify?.subject).toBe("[問い合わせ] 新しいご相談が届きました");
		expect(confirm?.subject).toBe("お問い合わせを受け付けました");
	});

	it("確認メールに定型の一文と受付IDが入る", async () => {
		host = await setup();
		await turnstileSays(host, true);
		await submit(host);

		const mails = await host.inspect.email();
		const confirm = mails.find((m) => m.to === "visitor@example.net");
		const text = String(confirm?.text ?? "");
		expect(text).toContain("山田 太郎 様");
		expect(text).toContain("担当者が確認のうえ、改めてご連絡いたします。");
		expect(text).toContain("試験サイト");

		const stored = await host.inspect.storage.list("messages");
		expect(text).toContain(stored[0].id);
	});

	it("既定では、いただいた本文の写しを付けない", async () => {
		host = await setup();
		await turnstileSays(host, true);
		await submit(host, { fields: { message: "ここは秘密の相談内容です。写してはいけません。" } });

		const mails = await host.inspect.email();
		const confirm = mails.find((m) => m.to === "visitor@example.net");
		expect(String(confirm?.text)).not.toContain("秘密の相談内容");
		// 運営者への通知には入る（読むために送っているので）。
		const notify = mails.find((m) => m.to === "owner@example.test");
		expect(String(notify?.text)).toContain("秘密の相談内容");
	});

	it("写しを on にすると付く", async () => {
		host = await setup({ ...READY_SETTINGS, autoReplyIncludeMessage: true });
		await turnstileSays(host, true);
		await submit(host, { fields: { message: "ここは秘密の相談内容です。写してはいけません。" } });

		const mails = await host.inspect.email();
		const confirm = mails.find((m) => m.to === "visitor@example.net");
		expect(String(confirm?.text)).toContain("いただいた内容：");
		expect(String(confirm?.text)).toContain("秘密の相談内容");
	});

	it("確認メールを切ると、通知だけが出る", async () => {
		host = await setup({ ...READY_SETTINGS, autoReply: false });
		await turnstileSays(host, true);
		await submit(host);

		const mails = await host.inspect.email();
		expect(mails).toHaveLength(1);
		expect(mails[0].to).toBe("owner@example.test");
		const stored = await host.inspect.storage.list("messages");
		expect((stored[0].data as Record<string, unknown>).autoReplied).toBe(false);
	});

	it("件名に入力が混ざらない", async () => {
		host = await setup();
		await turnstileSays(host, true);
		await submit(host, { fields: { name: "【緊急】至急ご確認ください" } });

		const mails = await host.inspect.email();
		for (const mail of mails) {
			expect(String(mail.subject)).not.toContain("緊急");
		}
	});

	it("名前に $& や {{id}} を入れても文面が壊れない", async () => {
		host = await setup();
		await turnstileSays(host, true);
		await submit(host, { fields: { name: "$& {{id}} $`" } });

		const mails = await host.inspect.email();
		const confirm = mails.find((m) => m.to === "visitor@example.net");
		const text = String(confirm?.text);
		expect(text).toContain("$& {{id}} $` 様");
		// 名前の中の {{id}} が二重に展開されていない＝受付ID は1か所だけ。
		const stored = await host.inspect.storage.list("messages");
		expect(text.split(stored[0].id)).toHaveLength(2);
	});
});

/* ------------------------------------------------------------------ *
 * 防御
 * ------------------------------------------------------------------ */

describe("防御", () => {
	it("罠の欄が埋まっていたら弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { fields: { website: "http://spam.example" } });
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
		expect(await host.inspect.email()).toHaveLength(0);
	});

	it("Origin が無いと弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { origin: null });
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("別サイトの Origin なら弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { origin: "https://evil.example" });
		expect(result.body.ok).toBe(false);
	});

	it("札が改ざんされていたら弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const token = await getToken(host);
		const tampered = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
		const result = await submit(host, { token: tampered });
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("札の形が違えば弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { token: "not-a-token" });
		expect(result.body.ok).toBe(false);
	});

	it("速すぎたら弾く", async () => {
		host = await setup({ ...READY_SETTINGS, minFillSeconds: 60 });
		await turnstileSays(host, true);
		const result = await submit(host);
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("入力の不備は欄ごとの文面で返す", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { fields: { email: "not-an-email", message: "短い" } });
		expect(result.body.ok).toBe(false);
		expect(result.body.error).toBe("入力をご確認ください。");
		expect(result.body.fields).toEqual({
			email: "メールアドレスの形を確かめてください。",
			message: "ご相談内容を10文字以上で書いてください。",
		});
	});

	it("リンクが多すぎる本文を弾く", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const links = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`).join(" ");
		const result = await submit(host, { fields: { message: `ご相談です ${links}` } });
		expect(String((result.body.fields as Record<string, string>).message)).toContain("リンクが多すぎます");
	});

	it("Turnstile が不合格なら弾く", async () => {
		host = await setup();
		await turnstileSays(host, false);
		const result = await submit(host);
		expect(result.body.ok).toBe(false);
		expect(String(result.body.error)).toContain("確認に失敗しました");
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("Turnstile の往復が落ちたら、通さない方へ倒す", async () => {
		host = await setup();
		// 応答を用意しない＝往復が失敗する。**ここで通してしまうと素通しになる。**
		const result = await submit(host);
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("接続元が取れないと受け付けない", async () => {
		host = await setup();
		await turnstileSays(host, true);
		const result = await submit(host, { ip: "" });
		expect(result.body.ok).toBe(false);
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("回数制限は、同じ送信元の4回目で効く（1時間に3回まで）", async () => {
		host = await setup({ ...READY_SETTINGS, perIpPerHour: 3 });
		await turnstileSays(host, true);

		for (let i = 0; i < 3; i++) {
			const ok = await submit(host, { fields: { message: `${i} 回目の送信です。試験です。` } });
			expect(ok.body.ok).toBe(true);
		}
		const blocked = await submit(host, { fields: { message: "4 回目の送信です。試験です。" } });
		expect(blocked.body.ok).toBe(false);
		expect(String(blocked.body.error)).toContain("短い間に送信が続いています");
		expect(await host.inspect.storage.list("messages")).toHaveLength(3);
	});

	it("別の送信元は、相手の制限に巻き込まれない", async () => {
		host = await setup({ ...READY_SETTINGS, perIpPerHour: 1 });
		await turnstileSays(host, true);
		expect((await submit(host, { ip: "203.0.113.1" })).body.ok).toBe(true);
		expect((await submit(host, { ip: "203.0.113.1" })).body.ok).toBe(false);
		expect((await submit(host, { ip: "198.51.100.2" })).body.ok).toBe(true);
	});

	it("サイト全体の蓋も効く", async () => {
		host = await setup({ ...READY_SETTINGS, perIpPerHour: 10, globalPerHour: 2 });
		await turnstileSays(host, true);
		expect((await submit(host, { ip: "203.0.113.1" })).body.ok).toBe(true);
		expect((await submit(host, { ip: "198.51.100.2" })).body.ok).toBe(true);
		expect((await submit(host, { ip: "192.0.2.3" })).body.ok).toBe(false);
	});

	it("保存した記録に IP そのものが入っていない", async () => {
		host = await setup();
		await turnstileSays(host, true);
		await submit(host, { ip: "203.0.113.9" });

		const stored = JSON.stringify(await host.inspect.storage.list("messages"));
		expect(stored).not.toContain("203.0.113.9");
		const kv = JSON.stringify(await host.inspect.kv.list());
		expect(kv).not.toContain("203.0.113.9");
	});
});

/* ------------------------------------------------------------------ *
 * メールが届かなかったとき
 * ------------------------------------------------------------------ */

describe("メールが届かなかったとき", () => {
	const CLOUDFLARE = {
		...READY_SETTINGS,
		mailProvider: "cloudflare",
		cloudflareAccountId: "acct123",
		cloudflareApiToken: "token123",
	};
	const SEND_URL = "https://api.cloudflare.com/client/v4/accounts/acct123/email/sending/send";

	it("問い合わせは落とさず、理由を記録に残す", async () => {
		host = await setup(CLOUDFLARE);
		await turnstileSays(host, true);
		await cloudflareSays(host, SEND_URL, () =>
			new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "nope" }] }), {
				status: 403,
				headers: { "content-type": "application/json" },
			}),
		);

		const result = await submit(host);
		// **送信者には成功を返す**（保存は済んでいるので、再送を促す意味がない）。
		expect(result.body).toEqual({ ok: true });

		const stored = await host.inspect.storage.list("messages");
		const record = stored[0].data as Record<string, unknown>;
		expect(record.notified).toBe(false);
		expect(String(record.notifyError)).toContain("cloudflare");
	});

	it("Cloudflare へ送る中身が、公式の鍵の名前と合っている", async () => {
		// REST の名前付きアドレスは `{ address, name }`、返信先は `reply_to`。
		// Workers のバインディング（`{ email, name }` / `replyTo`）とは**鍵の名前が違う**。
		host = await setup({ ...CLOUDFLARE, siteName: "野良コンサル山田" });
		await turnstileSays(host, true);
		await cloudflareSays(host, SEND_URL, () =>
			new Response(JSON.stringify({ success: true, errors: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		await submit(host);

		const sent = host.http.requests().filter((r) => r.url === SEND_URL);
		expect(sent.length).toBeGreaterThan(0);
		const body = JSON.parse(new TextDecoder().decode(sent[0].body)) as Record<string, unknown>;
		expect(body.from).toEqual({ address: "contact@example.test", name: "野良コンサル山田" });
		expect(body).toHaveProperty("reply_to");
		expect(body).not.toHaveProperty("replyTo");
		expect(typeof body.to).toBe("string");
		expect(typeof body.subject).toBe("string");
	});

	it("メールの経路に何が渡っていたかを記録に残す", async () => {
		// 本番で2通とも「未送信・理由なし」になり、保存のあとが丸ごと落ちていた。
		// **何が渡っていたか**が残っていれば、ログの見えない場所からでも辿れる。
		host = await setup(CLOUDFLARE);
		await turnstileSays(host, true);
		await cloudflareSays(host, SEND_URL, () =>
			new Response(JSON.stringify({ success: false, errors: [] }), {
				status: 500,
				headers: { "content-type": "application/json" },
			}),
		);

		const result = await submit(host);
		expect(result.body).toEqual({ ok: true });

		const stored = await host.inspect.storage.list("messages");
		const record = stored[0].data as Record<string, unknown>;
		const diag = String(record.mailDiag);
		expect(diag).toContain("email:");
		expect(diag).toContain("log:");
		// 秘密は入れない。型の名前しか出さない。
		expect(diag).not.toContain("token123");
	});

	it("200 でも success:false なら成功と見ない", async () => {
		host = await setup(CLOUDFLARE);
		await turnstileSays(host, true);
		await cloudflareSays(host, SEND_URL, () =>
			new Response(JSON.stringify({ success: false, errors: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await submit(host);
		const stored = await host.inspect.storage.list("messages");
		expect((stored[0].data as Record<string, unknown>).notified).toBe(false);
	});

	it("API トークンはヘッダにだけ載り、本文には出ない", async () => {
		host = await setup(CLOUDFLARE);
		await turnstileSays(host, true);
		await cloudflareSays(host, SEND_URL, () =>
			new Response(JSON.stringify({ success: true }), { headers: { "content-type": "application/json" } }),
		);
		await submit(host);

		const calls = host.http.requests().filter((r) => r.url.includes("api.cloudflare.com"));
		expect(calls).toHaveLength(2);
		expect(calls[0].headers.authorization).toBe("Bearer token123");
		expect(new TextDecoder().decode(calls[0].body)).not.toContain("token123");
	});
});

/* ------------------------------------------------------------------ *
 * 保存期間の後始末
 * ------------------------------------------------------------------ */

describe("保存期間の後始末", () => {
	async function seed(h: Host) {
		const day = 24 * 60 * 60 * 1000;
		const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
		const base = {
			name: "名前",
			email: "a@example.net",
			message: "本文",
			status: "new",
			notified: true,
			autoReplied: true,
		};
		await h.fixtures.plugin.storage("messages", "old-1", { ...base, createdAt: ago(400) });
		await h.fixtures.plugin.storage("messages", "old-2", { ...base, createdAt: ago(366) });
		await h.fixtures.plugin.storage("messages", "edge", { ...base, createdAt: ago(364) });
		await h.fixtures.plugin.storage("messages", "fresh", { ...base, createdAt: ago(1) });
	}

	it("1年を過ぎたものだけ消える", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 365 });
		await seed(host);

		await host.transport.invokeHook("cron", { name: "contact-form-purge" });

		const left = (await host.inspect.storage.list("messages")).map((e) => e.id).sort();
		expect(left).toEqual(["edge", "fresh"]);
	});

	it("走った記録が残る（0件と未実行を区別するため）", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 365 });
		await seed(host);
		await host.transport.invokeHook("cron", { name: "contact-form-purge" });

		const state = await host.inspect.kv.get<Record<string, unknown>>("state:lastPurge");
		expect(state?.status).toBe("ok");
		expect(state?.messages).toBe(2);
		expect(state?.retentionDays).toBe(365);
		expect(typeof state?.at).toBe("string");
	});

	it("0 なら消さない（「削除しない」設定）", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 0 });
		await seed(host);
		await host.transport.invokeHook("cron", { name: "contact-form-purge" });
		expect(await host.inspect.storage.list("messages")).toHaveLength(4);
	});

	it("別の名前の定期実行では何もしない", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 365 });
		await seed(host);
		await host.transport.invokeHook("cron", { name: "someone-elses-task" });
		expect(await host.inspect.storage.list("messages")).toHaveLength(4);
		expect(await host.inspect.kv.get("state:lastPurge")).toBeNull();
	});

	it("有効にしたときに毎日の後始末を登録する", async () => {
		host = await setup();
		const tasks = await host.inspect.scheduledTasks();
		expect(JSON.stringify(tasks)).toContain("contact-form-purge");
	});

	it("古い回数制限の記録を落とす", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 365 });
		await host.fixtures.plugin.kv("rate:h:old", { window: "2020-01-01T00", count: 3 });
		await host.fixtures.plugin.kv("rate:g", { window: new Date().toISOString().slice(0, 13), count: 1 });

		await host.transport.invokeHook("cron", { name: "contact-form-purge" });

		expect(await host.inspect.kv.get("rate:h:old")).toBeNull();
		expect(await host.inspect.kv.get("rate:g")).not.toBeNull();
	});
});

/* ------------------------------------------------------------------ *
 * 管理画面とダッシュボード
 * ------------------------------------------------------------------ */

describe("管理画面", () => {
	async function withOneMessage(): Promise<Host> {
		const h = await setup();
		await turnstileSays(h, true);
		await submit(h);
		return h;
	}

	it("ダッシュボードのウィジェットに未読の数が出る", async () => {
		host = await withOneMessage();
		const widget = await host.admin.loadWidget("inbox");
		const stats = widget.blocks.find((b) => b.type === "stats") as
			| { items: Array<{ label: string; value: unknown }> }
			| undefined;
		expect(stats?.items[0]).toMatchObject({ label: "未読", value: 1 });
		expect(stats?.items[1]).toMatchObject({ label: "保存されている数", value: 1 });

		const context = widget.blocks.find((b) => b.type === "context") as { text?: string } | undefined;
		expect(context?.text).toContain("山田 太郎 様");
	});

	it("問い合わせが無いウィジェットは、無いと言う", async () => {
		host = await setup();
		const widget = await host.admin.loadWidget("inbox");
		const context = widget.blocks.find((b) => b.type === "context") as { text?: string } | undefined;
		expect(context?.text).toBe("まだ問い合わせはありません。");
	});

	it("一覧に表が出て、本文の先頭が見える", async () => {
		host = await withOneMessage();
		const page = await host.admin.loadPage("/messages");
		const table = page.blocks.find((b) => b.type === "table") as
			| { rows: Array<Record<string, string>> }
			| undefined;
		expect(table?.rows).toHaveLength(1);
		expect(table?.rows[0]).toMatchObject({ name: "山田 太郎", status: "未読" });
		expect(table?.rows[0].excerpt).toContain("自動返信の確認です");
	});

	it("1件を開くと本文の全文と、メールの結果が出る", async () => {
		host = await withOneMessage();
		const stored = await host.inspect.storage.list("messages");
		const detail = await host.admin.act("/messages", "open", { value: stored[0].id });

		const code = detail.blocks.find((b) => b.type === "code") as { code?: string } | undefined;
		expect(code?.code).toContain("自動返信の確認です。これは試験の送信です。");

		const fields = detail.blocks.find((b) => b.type === "fields") as
			| { fields: Array<{ label: string; value: string }> }
			| undefined;
		const byLabel = Object.fromEntries((fields?.fields ?? []).map((f) => [f.label, f.value]));
		expect(byLabel["運営者への通知"]).toBe("送信済み");
		expect(byLabel["確認メール"]).toBe("送信済み");
	});

	it("既読にできる", async () => {
		host = await withOneMessage();
		const stored = await host.inspect.storage.list("messages");
		const after = await host.admin.act("/messages", "mark_read", { value: stored[0].id });
		expect(after.toast?.message).toBe("既読にしました。");

		const record = await host.inspect.storage.get<Record<string, unknown>>("messages", stored[0].id);
		expect(record?.status).toBe("read");

		const widget = await host.admin.loadWidget("inbox");
		const stats = widget.blocks.find((b) => b.type === "stats") as
			| { items: Array<{ value: unknown }> }
			| undefined;
		expect(stats?.items[0].value).toBe(0);
	});

	it("削除できる", async () => {
		host = await withOneMessage();
		const stored = await host.inspect.storage.list("messages");
		const after = await host.admin.act("/messages", "delete", { value: stored[0].id });
		expect(after.toast?.message).toBe("削除しました。");
		expect(await host.inspect.storage.list("messages")).toHaveLength(0);
	});

	it("設定ページに、貼る雛形と受け口の URL が出る", async () => {
		host = await setup();
		const page = await host.admin.loadPage("/settings");
		const code = page.blocks.find((b) => b.type === "code") as { code?: string } | undefined;
		expect(code?.code).toContain('name="website"');
		// サイトキーは実行時に token から受け取るので、雛形には焼かない（C-1。以前は焼いていた）
		expect(code?.code).not.toContain("data-sitekey");
		expect(code?.code).toContain("/submit");
		expect(code?.code).toContain("/token");
	});

	it("設定ページに入力フォームが出る（ここが無いと設定を入れる場所が無い）", async () => {
		host = await setup();
		const page = await host.admin.loadPage("/settings");
		const form = page.blocks.find((b) => b.type === "form") as
			| { fields: Array<{ action_id: string; type: string; has_value?: boolean }>; submit: { action_id: string } }
			| undefined;
		expect(form).toBeDefined();
		expect(form?.submit.action_id).toBe("save_settings");
		const ids = (form?.fields ?? []).map((f) => f.action_id);
		// 20項目すべてに欄がある
		expect(ids).toHaveLength(20);
		for (const key of ["notifyTo", "turnstileSecretKey", "mailProvider", "autoReplyBody", "retentionDays"]) {
			expect(ids).toContain(key);
		}
		// 秘密は secret_input で、入っていることだけ示す
		const secret = form?.fields.find((f) => f.action_id === "turnstileSecretKey");
		expect(secret?.type).toBe("secret_input");
		expect(secret?.has_value).toBe(true);
	});

	/**
	 * 「秘密を消す」ボタンだけを取り出す。
	 *
	 * **`type: "actions"` の最初のブロックを取ってはいけない。**設定が足りないときは
	 * `readinessBlocks` も actions を出すので、そちらを拾ってしまう。
	 */
	function clearButtons(page: BlockResponseLike): string[] {
		for (const block of page.blocks as Array<{ type: string; elements?: unknown }>) {
			if (block.type !== "actions" || !Array.isArray(block.elements)) continue;
			const values = (block.elements as Array<{ action_id?: string; value?: string }>)
				.filter((e) => e.action_id === "clear_secret")
				.map((e) => String(e.value));
			if (values.length > 0) return values.sort();
		}
		return [];
	}

	/** 秘密の欄が「入っている」と言っているか。**プラグインが見ている値そのもの。** */
	function hasValue(page: BlockResponseLike, actionId: string): boolean | undefined {
		const form = (page.blocks as Array<{ type: string; fields?: unknown }>).find(
			(b) => b.type === "form",
		);
		const fields = (form?.fields ?? []) as Array<{ action_id: string; has_value?: boolean }>;
		return fields.find((f) => f.action_id === actionId)?.has_value;
	}

	it("預かっている秘密を、ボタンで消せる", async () => {
		// **空で保存しても消えない作り**なので、消す口が無いと一度入れた鍵は残り続ける。
		host = await setup({ ...READY_SETTINGS, cloudflareApiToken: "token123" });
		const before = await host.admin.loadPage("/settings");
		expect(clearButtons(before)).toEqual(["cloudflareApiToken", "turnstileSecretKey"]);

		const after = await host.admin.act("/settings", "clear_secret", {
			value: "cloudflareApiToken",
		});
		expect(after.toast?.type).toBe("success");

		// **プラグインから見て空になっていること**を見る。保存されている値そのものは
		// 暗号化された入れ物のままで（空文字も暗号化を通る）、生で比べても分からない。
		expect(hasValue(after, "cloudflareApiToken")).toBe(false);
		// もう片方は触っていない
		expect(hasValue(after, "turnstileSecretKey")).toBe(true);

		// 消したので、そのボタンは出なくなる
		const reloaded = await host.admin.loadPage("/settings");
		expect(clearButtons(reloaded)).toEqual(["turnstileSecretKey"]);
	});

	it("消せるのは秘密の2つだけ（任意の設定を空にされない）", async () => {
		host = await setup();
		const after = await host.admin.act("/settings", "clear_secret", { value: "notifyTo" });
		expect(after.toast?.type).toBe("error");
		// 消えていない
		expect(await host.inspect.setting("notifyTo")).toBe(READY_SETTINGS.notifyTo);
	});

	it("秘密が入っていなければ、消すボタンは出ない", async () => {
		host = await setup({ ...READY_SETTINGS, turnstileSecretKey: "" });
		const page = await host.admin.loadPage("/settings");
		expect(clearButtons(page)).toEqual([]);
	});

	it("フォームから保存できる", async () => {
		host = await setup();
		const after = await host.admin.submit("/settings", "save_settings", {
			siteName: "新しい名前",
			notifyTo: "new@example.test",
			autoReply: false,
			retentionDays: 30,
			turnstileSecretKey: "",
		});
		expect(after.toast?.type).toBe("success");

		expect(await host.inspect.setting("siteName")).toBe("新しい名前");
		expect(await host.inspect.setting("notifyTo")).toBe("new@example.test");
		expect(await host.inspect.setting("autoReply")).toBe(false);
		expect(await host.inspect.setting("retentionDays")).toBe(30);
		// **空で出した秘密は上書きしない**（うっかり消さないため）
		expect(await host.inspect.setting("turnstileSecretKey")).toBe(READY_SETTINGS.turnstileSecretKey);
	});

	it("フォームに無い項目は触らない", async () => {
		host = await setup();
		await host.admin.submit("/settings", "save_settings", { siteName: "名前だけ変える" });
		expect(await host.inspect.setting("siteName")).toBe("名前だけ変える");
		expect(await host.inspect.setting("notifyTo")).toBe(READY_SETTINGS.notifyTo);
		expect(await host.inspect.setting("minFillSeconds")).toBe(READY_SETTINGS.minFillSeconds);
	});

	it("設定ページを開くと、後始末の登録を確かめる", async () => {
		host = await setup();
		await host.admin.loadPage("/settings");
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("contact-form-purge");
	});

	it("写しを on にしていると、設定ページが警告する", async () => {
		host = await setup({ ...READY_SETTINGS, autoReplyIncludeMessage: true });
		const page = await host.admin.loadPage("/settings");
		const banners = page.blocks.filter((b) => b.type === "banner") as Array<{ title?: string }>;
		expect(banners.some((b) => b.title === "確認メールに本文の写しを付けています")).toBe(true);
	});
});

/* ------------------------------------------------------------------ *
 * 文面の設定が実際に効くか
 * ------------------------------------------------------------------ */

describe("文面の設定", () => {
	it("件名と本文の雛形を差し替えられる", async () => {
		host = await setup({
			...READY_SETTINGS,
			autoReplySubject: "受付番号 のご連絡",
			autoReplyBody: "{{name}} さん／{{site}}／{{id}}",
		});
		await turnstileSays(host, true);
		await submit(host);

		const confirm = (await host.inspect.email()).find((m) => m.to === "visitor@example.net");
		expect(confirm?.subject).toBe("受付番号 のご連絡");
		const stored = await host.inspect.storage.list("messages");
		expect(String(confirm?.text)).toBe(`山田 太郎 さん／試験サイト／${stored[0].id}`);
	});

	it("写しの見出しを差し替えられる", async () => {
		host = await setup({
			...READY_SETTINGS,
			autoReplyIncludeMessage: true,
			autoReplyMessageHeading: "ご相談の内容",
		});
		await turnstileSays(host, true);
		await submit(host);

		const confirm = (await host.inspect.email()).find((m) => m.to === "visitor@example.net");
		expect(String(confirm?.text)).toContain("ご相談の内容：");
		expect(String(confirm?.text)).not.toContain("いただいた内容：");
	});

	it("保存期間の日数を差し替えられる（30日）", async () => {
		host = await setup({ ...READY_SETTINGS, retentionDays: 30 });
		const day = 24 * 60 * 60 * 1000;
		const ago = (d: number) => new Date(Date.now() - d * day).toISOString();
		const base = { name: "名前", email: "a@example.net", message: "本文", status: "new", notified: true, autoReplied: true };
		await host.fixtures.plugin.storage("messages", "d40", { ...base, createdAt: ago(40) });
		await host.fixtures.plugin.storage("messages", "d20", { ...base, createdAt: ago(20) });

		await host.transport.invokeHook("cron", { name: "contact-form-purge" });

		const left = (await host.inspect.storage.list("messages")).map((e) => e.id);
		expect(left).toEqual(["d20"]);
	});
});

describe("設定の保存", () => {
	// 1回の実行でホストを呼べるのは10回まで。設定の読み出しで1回使うので、
	// **20項目を毎回書くと落ちる**（2026-11-01、本番で 400 が返った）。
	// 変わったものだけ書く、が守られているかを見る。
	it("変わっていない項目は書かない", async () => {
		host = await setup(READY_SETTINGS);
		const before = await host.admin.loadPage("/settings");
		expect(before.blocks.length).toBeGreaterThan(0);

		const same = await host.admin.submit("/settings", "save_settings", {
			siteName: READY_SETTINGS.siteName,
			notifyTo: READY_SETTINGS.notifyTo,
			turnstileSiteKey: READY_SETTINGS.turnstileSiteKey,
			// 秘密は空＝触らない
			turnstileSecretKey: "",
			cloudflareApiToken: "",
		});
		expect(String(same.toast?.message)).toContain("0件");
	});

	it("変えた項目だけ書く", async () => {
		host = await setup(READY_SETTINGS);
		const after = await host.admin.submit("/settings", "save_settings", {
			siteName: "別の名前",
			notifyTo: READY_SETTINGS.notifyTo,
			turnstileSecretKey: "",
		});
		expect(String(after.toast?.message)).toContain("1件");
	});
});

/**
 * 雛形（設定ページの code ブロック）の中身。
 *
 * 文字列検査なので、**動くこと**は言えない。動くかどうかは、雛形を貼ったページを
 * ローカルで通す突き合わせ（計画 5章 C-1 の7通り）で見る（この試験では未検証）。
 *
 * そのため、動きを名乗る項目は「定義がある」では通さず、**呼び出される場所（順序・直前直後）**を見る。
 * 字句が在るかどうかしか言えない項目は、it の名前に「（字句の有無のみ）」と書く。
 * 変異（呼び出しの削除・順序の入れ替え）を入れて落ちることを、複製で確かめてある（設置手順 2026-11-25）。
 */
describe("サイトに貼る雛形", () => {
	async function snippet(): Promise<string> {
		host = await setup();
		const page = await host.admin.loadPage("/settings");
		const codes = page.blocks.filter((b) => b.type === "code") as Array<{ code?: string }>;
		// 設定ページの code ブロックは雛形の1つだけ（CSS は雛形の文字列の中）
		expect(codes).toHaveLength(1);
		return String(codes[0]?.code);
	}

	/** `needle` から最初の `until` までの切り出し。見つからなければ落とす（空で通さない）。 */
	function between(code: string, needle: string, until: string): string {
		const from = code.indexOf(needle);
		expect(from, `${needle} が無い`).toBeGreaterThanOrEqual(0);
		const to = code.indexOf(until, from + needle.length);
		expect(to, `${until} が無い`).toBeGreaterThan(from);
		return code.slice(from, to);
	}

	it("受け口の包み（{ success, data }）をほどいてから読む（字句の有無のみ）", async () => {
		const code = await snippet();
		expect(code).toContain('"data" in payload');
		// 札も送信の返りも、ほどいた値から読む
		expect(code).toContain("unwrap(await response.json()");
	});

	it("欄ごとのエラーの表示先が name / email / message の3つあり、result.fields を回して表示する", async () => {
		const code = await snippet();
		for (const field of ["name", "email", "message"]) {
			expect(code).toContain(`data-error-for="${field}"`);
		}
		const loop = between(code, "if (result && result.fields) {", "resetTurnstile();");
		expect(loop).toContain("Object.keys(result.fields)");
		expect(loop).toContain("[data-error-for=");
		expect(loop).toContain("el.hidden = false");
		expect(loop).toContain("el.textContent = String(result.fields[keys[i]])");
	});

	it("minlength を含まない（二重の門を戻さない）。maxlength は残る", async () => {
		const code = await snippet();
		expect(code).not.toContain("minlength");
		expect(code).toContain('maxlength="4000"');
		expect(code).toContain("0</span> / 4000 文字（10文字以上）");
	});

	it("失敗の表示の直前と、成功の表示の直前と、通信の失敗で、Turnstile の札を取り直す（呼び出しの位置）", async () => {
		const code = await snippet();
		// 欄ごとのエラーを出したあと、失敗の文面を出す直前
		expect(code).toMatch(/resetTurnstile\(\);\s*show\(errorText\(result,/);
		// 成功：form.reset() のあと、成功の文面の直前
		expect(code).toMatch(/form\.reset\(\);[\s\S]*?resetTurnstile\(\);\s*show\(SUCCESS_TEXT, "ok"\);/);
		// 通信の失敗（札は使われたかもしれない）
		expect(code).toMatch(/catch \(e\) \{[^}]*?resetTurnstile\(\);\s*show\("通信に失敗しました/);
		// 定義の中で、札を捨てて reset を呼ぶ
		const def = between(code, "var resetTurnstile = function () {", "};");
		expect(def).toContain("hasToken = false;");
		expect(def).toContain("window.turnstile.reset(widgetId)");
	});

	it("form.reset() のあと、控えておいた札を入れ直す（2通目が送れる）", async () => {
		const code = await snippet();
		// fetch の前に控える
		expect(code.indexOf("var token = tokenField.value;")).toBeGreaterThan(0);
		expect(code.indexOf("var token = tokenField.value;")).toBeLessThan(code.indexOf("fetch(SUBMIT_URL"));
		// reset の直後に戻す
		expect(code).toMatch(/form\.reset\(\);\s*tokenField\.value = token;/);
	});

	it("submit で、門（札が無い・送信中）を通ったあとに前回のエラーを消す（clearErrors の呼び出しの位置）", async () => {
		const code = await snippet();
		expect(code).toMatch(
			/addEventListener\("submit", async function \(event\) \{\s*event\.preventDefault\(\);\s*if \(!hasToken \|\| sending\) return;\s*clearErrors\(\);/,
		);
		// 消すのはエラー文だけでなく、aria-invalid も
		const def = between(code, "var clearErrors = function () {", "var show = ");
		expect(def).toContain('removeAttribute("aria-invalid")');
		expect(def).toContain("els[i].hidden = true");
	});

	it("Turnstile は明示描画で、onload と待ち合わせる。受け皿は appendChild より前に設定する（順序）", async () => {
		const code = await snippet();
		const append = code.indexOf("document.head.appendChild(api)");
		expect(append).toBeGreaterThan(0);
		for (const setting of [
			"window.__contactTurnstileLoaded = resolve;",
			"api.onerror = resolve;",
			"api.src = ",
		]) {
			const at = code.indexOf(setting);
			expect(at, `${setting} が無い`).toBeGreaterThan(0);
			expect(at, `${setting} が appendChild より後ろ`).toBeLessThan(append);
		}
		expect(code).toContain("render=explicit&onload=__contactTurnstileLoaded");
		// 待ち合わせてから描く
		expect(code.indexOf("await turnstileReady;")).toBeLessThan(code.indexOf("window.turnstile.render("));
		// api.js が読めなかったときの表示は、待ち合わせのあと・描く前
		const afterWait = between(code, "await turnstileReady;", "window.turnstile.render(");
		expect(afterWait).toContain("!window.turnstile");
		expect(afterWait).toContain("確認の読み込みに失敗しました");
	});

	it("ボタンの代入は1か所で、式は hasToken && !sending（押せないまま終わらないことは、この試験では見ていない）", async () => {
		const code = await snippet();
		// 唯一の出入口
		const sync = between(code, "var syncButton = function () {", "};");
		expect(sync).toContain("button.disabled = !(hasToken && !sending);");
		// それ以外の場所で、ボタンを直接触らない（無条件の有効化は、札が無いまま押せる穴になる）
		expect(code.match(/button\.disabled\s*=/g)).toHaveLength(1);
		// 送信中：ハンドラの中で sending を立て、ボタンへ反映し、finally で下ろして反映する
		const handler = code.slice(code.indexOf('addEventListener("submit"'));
		expect(handler).toMatch(/if \(!hasToken \|\| sending\) return;\s*clearErrors\(\);\s*sending = true;\s*syncButton\(\);/);
		expect(handler).toMatch(/finally \{\s*sending = false;\s*syncButton\(\);\s*\}/);
	});

	it("Turnstile の callback / expired-callback / error-callback で札の有無を追い、描いた直後には有効にしない。error-callback は理由を出す（expired-callback は何も出さない・この試験は不問）", async () => {
		const code = await snippet();
		const opts = between(code, "window.turnstile.render(widget, {", "    } catch (e) {");
		const cb = between(opts, "callback: function () {", '"expired-callback"');
		expect(cb).toContain("hasToken = true;");
		expect(cb).toContain("syncButton();");
		const expired = between(opts, '"expired-callback": function () {', '"error-callback"');
		expect(expired).toContain("hasToken = false;");
		expect(expired).toContain("syncButton();");
		const err = opts.slice(opts.indexOf('"error-callback": function () {'));
		expect(err).toContain("hasToken = false;");
		expect(err).toContain("syncButton();");
		// 黙って死なせない：押せないまま、理由を出す
		expect(err).toContain("確認に失敗しました");
		expect(err.indexOf("syncButton();")).toBeLessThan(err.indexOf("showTokenProblem("));
		// B-16：画面と状態の帳尻。立てるのは showTokenProblem の中（成功の表示のときは立てない）。札が来たら解除して文面を消す
		const stp = between(code, "var showTokenProblem = function (text, tone) {", "  };");
		expect(stp).toContain("tokenProblem = true;");
		expect(stp.indexOf("tokenProblem = true;")).toBeLessThan(stp.indexOf("show(text, tone);"));
		expect(cb).toContain("tokenProblem = false;");
		expect(cb).toMatch(/if \(hadProblem && status && status\.dataset\.tone !== "ok"\) status\.hidden = true;/);
		// B-11：戻り値に頼らない（公式では戻り値はログの出し方だけ）
		expect(err).not.toContain("return true");
		// B-12：期限切れの取り直しを既定に頼らず明示する
		expect(opts).toContain('"refresh-expired": "auto"');
		// 描いた直後に、札を待たず有効にしない（初回送信の race）
		const arm = code.slice(code.indexOf("var arm = async function"), code.indexOf("  arm();"));
		expect(arm).not.toContain("button.disabled");
		expect(arm).not.toMatch(/\}\);\s*syncButton\(\)/);
	});

	it("A-5：札が戻らないときの見張り。reset の中で張り、callback で解除し、2段の文面を出す（位置）", async () => {
		const code = await snippet();
		const reset = between(code, "var resetTurnstile = function () {", "  form.addEventListener");
		// reset() のあとで見張りを張る
		expect(reset.indexOf("window.turnstile.reset(widgetId)")).toBeGreaterThan(0);
		expect(reset.indexOf("startWatch(false);")).toBeGreaterThan(reset.indexOf("window.turnstile.reset(widgetId)"));
		// 札を待ち始める arm() でも張る
		const arm = code.slice(code.indexOf("var arm = async function"), code.indexOf("  arm();"));
		expect(arm).toContain("startWatch(true);");
		expect(arm.indexOf("startWatch(true);")).toBeGreaterThan(arm.indexOf("window.turnstile.render("));
		// callback で両方の見張りを解除する
		const cb = between(code, "callback: function () {", '"expired-callback"');
		expect(cb).toContain("stopWatch();");
		// C-12：20秒の追記があとで嘘にならないよう、成功表示なら元の文面に戻す（stopWatch の後）
		expect(cb).toContain('if (status && status.dataset.tone === "ok" && status.textContent !== SUCCESS_TEXT) show(SUCCESS_TEXT, "ok");');
		expect(cb.indexOf('show(SUCCESS_TEXT, "ok")')).toBeGreaterThan(cb.indexOf("stopWatch();"));
		// B-19：期限切れでも見張りを張る（黙って死なせない）
		const exp = between(code, '"expired-callback": function () {', '"error-callback"');
		expect(exp).toContain("startWatch(false);");
		expect(exp.indexOf("startWatch(false);")).toBeGreaterThan(exp.indexOf("hasToken = false;"));
		// 解除は両方のタイマーを消す。張り直す前に前の見張りを解く
		const stop = between(code, "var stopWatch = function () {", "var startWatch");
		expect(stop).toContain("clearTimeout(watch1)");
		expect(stop).toContain("clearTimeout(watch2)");
		const start = between(code, "var startWatch = function (fromStart) {", "  var arm = ");
		expect(start).toContain("stopWatch();");
		expect(start).toContain("setTimeout");
		expect(start.indexOf("stopWatch();")).toBeLessThan(start.indexOf("setTimeout"));
		// 第1段（3秒・失敗と書かない）と第2段（20秒・再読み込み）
		const w1 = between(start, "watch1 = setTimeout", "}, 3000);");
		const w2 = between(start, "watch2 = setTimeout", "}, 20000);");
		expect(w1).toContain("showTokenProblem(\"確認を取り直しています…\", \"busy\")");
		// 第2段：成功のときの文面と、それ以外の文面の2つ。成功のときは tokenProblem を立てない
		const okAt = w2.indexOf('dataset.tone === "ok"');
		expect(okAt).toBeGreaterThanOrEqual(0);
		const okBranch = w2.slice(okAt, w2.indexOf("return;", okAt));
		expect(okBranch).toContain('show(SUCCESS_TEXT + "続けて送る場合は、ページを再読み込みしてください。", "ok")');
		// 成功の文面は1か所で定義し、送信直後と第2段の2か所から使う（長文のコピーが無い）
		expect(code.match(/var SUCCESS_TEXT =/g)).toHaveLength(1);
		expect(code.match(/5分たっても/g)).toHaveLength(1);
		// 3か所：送信直後／第2段／callback での戻し
		expect(code.match(/show\(SUCCESS_TEXT/g)).toHaveLength(3);
		const def = between(code, "var SUCCESS_TEXT =", ";\n");
		expect(def).toContain("5分たっても控えのメールが届かない場合は");
		expect(def).toContain("ご入力いただいたメールアドレスに誤りがある場合があります。");
		expect(okBranch).not.toContain("tokenProblem");
		const rest = w2.slice(w2.indexOf("return;", okAt));
		expect(rest).toContain("showTokenProblem(\"確認を取り直せませんでした。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。\", \"error\")");
		// C-13：規則＝<script> 内の、コメントでない行のうち「再読み込み」を含む文面は、
		// 成功時の追記を除いてすべて「入力内容を控えてから」を含む（本文が残りうる失敗に控えを促す）。
		// 文面の判断は3度ひっくり返ったので、件数だけでなく規則でも守る。
		const scriptOnly = code.slice(code.indexOf("<script"), code.lastIndexOf("</script>"));
		// コメント行は除く（雛形には「再読み込み」を含む日本語コメントが4行入る。下の生 show( の数え方と同じやり方）。
		// 経緯：旧規則は「ページを再読み込み」で拾っていたため、コメントは字句が違って当たらず、除外を外しても件数が狂わなかった（変異 M-n が落ちない＝除外が空振り）。
		// 「再読み込み」に広げた今は、コメント4行が当たるので、除外を外すと件数が狂う（M-n が落ちる）。
		// 広げたもう1つの利点：「画面を再読み込み」のような言い換えも規則に乗る（旧規則は「ページを再読み込み」という特定の言い方しか見ず、書き換えるとすり抜けた）。
		const reloadLines = scriptOnly
			.split("\n")
			.filter((l) => !/^\s*\/\//.test(l))
			.filter((l) => l.includes("再読み込み"))
			// 成功時の追記は除外：送信に成功して form.reset() が走った後なので、控えるものが無い
			.filter((l) => !l.includes('SUCCESS_TEXT + "続けて送る場合は、ページを再読み込みしてください。"'));
		expect(reloadLines).toHaveLength(5);
		for (const l of reloadLines) expect(l).toContain("入力内容を控えてから");
		expect(code.match(/入力内容を控えてから/g)).toHaveLength(5);
		expect(code).toContain("確認に失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みして");
		expect(code).toContain("読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。");
		// 負の対照1：成功の追記に助言が無い
		expect(okBranch).not.toContain("入力内容を控えてから");
		expect(code).toContain("確認の読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。");
		// 通信失敗（送信 submit の catch）：入力は画面に残り、札を取り直せば押せる。再読み込みも「控えてから」も案内しない
		// 負の対照2・3：指すのは「札の取得」の catch ではなく、resetTurnstile() の直後に通信失敗を出す送信の catch
		const submitCatchAt = code.indexOf('show("通信に失敗しました。');
		expect(submitCatchAt).toBeGreaterThan(-1);
		const submitCatchMsg = code.slice(submitCatchAt, code.indexOf('", "error");', submitCatchAt));
		expect(submitCatchMsg).toBe("show(\"通信に失敗しました。接続を確かめてください。確認を取り直せたら、もう一度お試しください。");
		expect(submitCatchMsg).not.toContain("ページを再読み込み");
		expect(submitCatchMsg).not.toContain("入力内容を控えてから");
		expect(code).not.toContain("接続を確かめてページを再読み込み");
	});

	it("札まわりの失敗表示は showTokenProblem 1つを通る。成功の表示は上書きしない（型で守る）", async () => {
		const code = await snippet();
		// 1つだけ定義され、中に「成功なら何もしない」がある（tokenProblem と show より前）
		expect(code.match(/var showTokenProblem = /g)).toHaveLength(1);
		const fn = between(code, "var showTokenProblem = function (text, tone) {", "  };");
		// C-11：書き込む tone で分ける。busy は ok と error の両方を、error は ok だけを上書きしない
		expect(fn).toContain('if (tone === "busy" && (current === "ok" || current === "error")) return;');
		expect(fn).toContain('if (tone === "error" && current === "ok") return;');
		// 送信中は出さない
		expect(fn).toContain("if (sending) return;");
		expect(fn.indexOf("if (sending) return;")).toBeLessThan(fn.indexOf("tokenProblem = true;"));
		expect(fn.indexOf('current === "ok") return;')).toBeLessThan(fn.indexOf("tokenProblem = true;"));
		// T-10：busy 規則の位置も固定（空振り防止の toContain を先に）
		expect(fn).toContain('(current === "ok" || current === "error")) return;');
		expect(fn.indexOf('(current === "ok" || current === "error")) return;')).toBeLessThan(fn.indexOf("tokenProblem = true;"));
		// B-22：current は「いま人に見えている文面」の tone（隠れていれば空）
		expect(fn).toContain('var current = status && !status.hidden ? status.dataset.tone : "";');
		expect(fn.indexOf('current === "ok") return;')).toBeLessThan(fn.indexOf("show(text, tone);"));
		// 生の show( の総数を固定する。増えたら成功の表示を壊しうる。増やすならこの数と理由を書き換える
		// （コメント行は数えない）内訳：show本体の呼び出し1／第2段／arm 3／callback／送信中／成功／失敗／通信失敗 = 10
		const codeOnly = code.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
		expect(codeOnly.match(/(?<![A-Za-z])show\(/g)).toHaveLength(10);
		// 4：callback の消し込みは、成功の表示を消さない（旗は条件の外で下ろす）
		const cb2 = between(code, "callback: function () {", '"expired-callback"');
		expect(cb2).toContain('status.dataset.tone !== "ok") status.hidden = true;');
		expect(cb2.indexOf("tokenProblem = false;")).toBeLessThan(cb2.indexOf("status.hidden = true;"));
		// show() そのものには判定を入れない（次の送信の「送信しています…」が出なくなる）
		const showDef = between(code, "var show = function (text, tone) {", "  };");
		expect(showDef).not.toContain("dataset.tone");
		// 呼び出しは3か所：第1段・第2段の失敗側・error-callback
		expect(code.match(/showTokenProblem\(/g)).toHaveLength(3);
		// 3か所とも生の show( を直接呼ばない（負の対照）。見張り全体と error-callback の中
		const start = between(code, "var startWatch = function (fromStart) {", "  var arm = ");
		const w1 = between(start, "watch1 = setTimeout", "}, 3000);");
		expect(w1).not.toContain("show(");
		expect(w1).toContain("showTokenProblem(");
		const w2 = between(start, "watch2 = setTimeout", "}, 20000);");
		const w2fail = w2.slice(w2.indexOf("return;", w2.indexOf('dataset.tone === "ok"')));
		expect(w2fail).not.toMatch(/(?<!showTokenProblem|[A-Za-z])show\(/);
		expect(w2fail).toContain("showTokenProblem(");
		const err = between(code, '"error-callback": function () {', "    } catch (e) {");
		expect(err).not.toMatch(/(?<![A-Za-z])show\(/);
		expect(err).toContain("showTokenProblem(");
	});

	it("B-13：render() は try の中。失敗したら既存の文面を出す（位置）", async () => {
		const code = await snippet();
		const at = code.indexOf("window.turnstile.render(");
		const tryAt = code.lastIndexOf("try {", at);
		const catchAt = code.indexOf("} catch (e) {", at);
		expect(tryAt).toBeGreaterThan(code.indexOf("await turnstileReady;"));
		expect(catchAt).toBeGreaterThan(at);
		expect(code.slice(catchAt, catchAt + 200)).toContain("確認の読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。");
	});

	it("B-14：状態表示は最初から「確認を読み込んでいます…」が静的に入っている（スクリプトが動かなくても待ちと読める）", async () => {
		const code = await snippet();
		expect(code).toMatch(/<p class="contact__status" data-status[^>]*>確認を読み込んでいます…<\/p>/);
		expect(code.match(/<p class="contact__status"[^>]*>/)?.[0]).not.toContain("hidden");
	});

	it("サイトキーを雛形に焼かない（負の対照）", async () => {
		const code = await snippet();
		expect(code).not.toContain("data-sitekey");
		expect(code).not.toContain("cf-turnstile");
		expect(code).not.toContain("0x4AAAAAAAAAAAAAAAAAAAAA");
		expect(code).not.toMatch(/0x[0-9A-Za-z]{10,}/);
		// サイトキーは token の返りから受け取る
		expect(code).toContain("sitekey: result.siteKey");
	});

	it("札が取れないときはフォームを隠して準備中を出す。探す範囲は雛形の中（フォームの親）に限る", async () => {
		const code = await snippet();
		const miss = between(code, "if (!result || !result.ok", "tokenField.value = result.token;");
		expect(miss).toContain("form.hidden = true;");
		expect(miss).toContain("notReady.hidden = false");
		expect(code).toContain('form.parentNode.querySelector("[data-not-ready]")');
		expect(code).not.toContain('document.querySelector("[data-not-ready]")');
		expect(code).toContain("フォームは準備中です");
		expect(code).toContain("5分たっても控えのメールが届かない場合は");
	});

	it("罠の欄は、インラインの style でも隠す（<style> を消しても見えない）", async () => {
		const code = await snippet();
		const tag = code.match(/<div class="contact__trap"[^>]*>/)?.[0] ?? "";
		expect(tag).toContain('style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden"');
		// <style> を丸ごと消した文字列でも残る
		const withoutStyle = code.slice(0, code.lastIndexOf("\n<style>"));
		expect(withoutStyle).toContain('class="contact__trap"');
		expect(withoutStyle).toContain("left:-9999px");
		// <style> 側は left を inset-inline-start より前に併記する（古い Safari / Chrome）
		const css = code.slice(code.lastIndexOf("\n<style>"));
		expect(css).toMatch(/\.contact__trap \{[^}]*left: -9999px;[^}]*inset-inline-start: -9999px;/);
		// コメントが実態と合っている
		expect(code).toContain("インライン style で隠す");
		expect(code).not.toContain("CSS で隠す");
	});

	it("<form> に action（受け口の URL）がある。HTML 属性として逃がす", async () => {
		const code = await snippet();
		expect(code).toMatch(/<form [^>]*method="post"[^>]*action="[^"]*\/submit"/);
		// 属性として危ない文字は、そのままでは入らない
		const tricky = formSnippet('https://x.test/a?b=1&c="d"<e', "/token");
		expect(tricky).toContain('action="https://x.test/a?b=1&amp;c=&quot;d&quot;&lt;e"');
		expect(tricky).not.toContain('c="d"');
	});

	it("貼り先のサイトの CSS 変数を参照しない。使う --contact-* は .contact の中で定義している", async () => {
		const code = await snippet();
		const css = code.slice(code.lastIndexOf("\n<style>"));
		expect(css).not.toMatch(/var\(--(?!contact-)/);
		for (const name of ["--color-surface", "--color-border", "--color-text", "--color-bg", "--color-text-muted"]) {
			expect(code).not.toContain(name);
		}
		const root = css.match(/\.contact \{([^}]*)\}/)?.[1] ?? "";
		const used = [...css.matchAll(/var\((--contact-[a-z-]+)/g)].map((m) => m[1]);
		expect(used.length).toBeGreaterThan(0);
		for (const name of new Set(used)) {
			expect(root, `${name} が .contact の中で定義されていない`).toContain(`${name}:`);
		}
		// 入力欄の文字色と背景は、必ず対で自分で持つ（貼り先が片方だけ暗くても読める）
		expect(css).toMatch(/\.contact__field input[^{]*\{[^}]*color: var\(--contact-text\)[^}]*background: var\(--contact-surface\)/);
	});

	it("<noscript> が <form> の直前にあり、JS が要る旨だけを出す（宛先は出さない）", async () => {
		const code = await snippet();
		const ns = between(code, "<noscript>", "</noscript>");
		expect(ns).toContain("このフォームの送信には JavaScript が必要です。恐れ入りますが、有効にしてからお送りください。");
		expect(ns).not.toContain("@");
		expect(ns).not.toContain("mailto");
		expect(code.indexOf("</noscript>")).toBeLessThan(code.indexOf("<form "));
		// 直前（間にあるのはコメントだけ）
		const gap = code.slice(code.indexOf("</noscript>") + "</noscript>".length, code.indexOf("<form "));
		expect(gap.replace(/<!--[\s\S]*?-->/g, "").trim()).toBe("");
	});

	it("エラー文が入力欄に結び付く：id と aria-describedby が対で、表示時に aria-invalid を立てる", async () => {
		const code = await snippet();
		for (const field of ["name", "email", "message"]) {
			expect(code).toContain(`id="contact-error-${field}" data-error-for="${field}"`);
			expect(code).toMatch(new RegExp(`name="${field}"[^>]*aria-describedby="contact-error-${field}"`));
		}
		const loop = between(code, "if (result && result.fields) {", "resetTurnstile();");
		expect(loop).toContain('setAttribute("aria-invalid", "true")');
	});

	it("/token と /submit の両方に credentials: omit（公開ルートは Cookie を送らない）", async () => {
		const code = await snippet();
		expect(code).toMatch(/fetch\(TOKEN_URL, \{ credentials: "omit"/);
		expect(code).toMatch(/fetch\(SUBMIT_URL, \{[^}]*credentials: "omit"/);
		expect(code).toContain("公開ルートなので Cookie を送らない");
	});

	it("単独で貼る物として、横の余白・中央寄せ・強調したエラー色を自分で持つ", async () => {
		const code = await snippet();
		const css = code.slice(code.lastIndexOf("\n<style>"));
		const root = css.match(/\.contact \{([^}]*)\}/)?.[1] ?? "";
		expect(root).toMatch(/padding-inline: 1rem;/); // 1rem（既定の文字サイズで16px）
		expect(root).toContain("margin-inline: auto;");
		expect(root).toContain("max-width:");
		expect(root).toContain("box-sizing: border-box;");
		// エラー：色だけに頼らず太字を併用
		expect(css).toMatch(/\.contact__error \{[^}]*font-weight: 700;[^}]*color: var\(--contact-error\)/);
		expect(css).toContain("/* 単独で貼るので、reset に頼らず自分で持つ */");
	});

	it("外せる <style> が末尾に1つあり、直前に外し方と、消しても罠が隠れたままのコメントがある（字句の有無のみ）", async () => {
		const code = await snippet();
		expect(code.match(/^<style>$/gm)).toHaveLength(1);
		expect(code.trimEnd().endsWith("</style>")).toBe(true);
		const note = code.slice(code.lastIndexOf("<!--\n  最低限の見た目"), code.lastIndexOf("\n<style>"));
		expect(note).toContain("この <style> ごと消せば、サイトの既定の見た目になります");
		expect(note).toContain("<style> を消しても、罠の欄は隠れたままです");
		expect(code).toContain(".contact__field");
	});

	it("説明文：前提（同一オリジン・CSP・管理画面を同じドメインで開く）と、<style> を消しても罠が隠れたままであることを書く（字句の有無のみ）", async () => {
		host = await setup();
		const page = await host.admin.loadPage("/settings");
		const idx = page.blocks.findIndex((b) => b.type === "code");
		const ctx = page.blocks[idx - 1] as { type?: string; text?: string };
		expect(ctx.type).toBe("context");
		const text = String(ctx.text);
		expect(text).toContain("同じオリジン");
		expect(text).toContain("CSP");
		expect(text).toContain("https://challenges.cloudflare.com");
		expect(text).toContain("同じドメインで管理画面を開いてからコピー");
		expect(text).toContain("<style> を消しても、罠の欄は隠れたままです");
		expect(text).not.toContain("そのまま貼れば動きます。札");
	});
});

/**
 * README は配る tarball に入る。雛形の説明が、実装と食い違ったまま届かないように守る。
 * 文字列検査のみ（字句の有無のみ）。
 */
describe("README（配布物）", () => {
	it("雛形にサイトキーが入る、と言わない（負の対照）。入らないことと、包みの形を書く（字句の有無のみ）", () => {
		expect(readme).not.toContain("いまのサイトキー");
		expect(readme).not.toContain("サイトキーが入った");
		expect(readme).not.toContain("HTML を押しつけない");
		expect(readme).toContain("サイトキーは雛形に入らない");
		expect(readme).toContain('{ "success": true, "data": { … } }');
		expect(readme).toContain("インラインの `style`");
		// B-10：件数を書かない（書くと腐る。件数は pnpm test の出力で見る）
		expect(readme).not.toMatch(/試験[^\n]*\d+\s*(通り|件)/);
		expect(readme).not.toMatch(/\d+\s*(通り|件)の試験/);
	});
});
