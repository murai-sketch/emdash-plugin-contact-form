/**
 * 管理画面の表示（Block Kit）。
 *
 * sandboxed プラグインは**ブラウザで動かない。**画面は「こういう部品を並べて」
 * という JSON を返し、EmDash 側が描く。だからここには DOM も React も出てこない。
 *
 * 置いている面は3つ。
 * - ダッシュボードのウィジェット（`inbox`）…… 未読の数と直近の1件
 * - 「問い合わせ」ページ（`/messages`）…… 一覧と、1件の中身
 * - 「設定」ページ（`/settings`）…… 足りない設定と、サイトに貼る雛形
 */

import { LIMITS, type Settings } from "./settings";

export type StoredMessage = {
	name: string;
	email: string;
	message: string;
	status: "new" | "read";
	createdAt: string;
	notified: boolean;
	autoReplied: boolean;
	notifyError?: string;
	autoReplyError?: string;
	/** メールの段そのものが落ちたときの理由（投げられた中身） */
	mailStageError?: string;
	/** そのとき sandbox に何が渡っていたか。**秘密は入れない。型の名前だけ** */
	mailDiag?: string;
};

type Block = Record<string, unknown>;
export type BlockResponse = {
	blocks: Block[];
	toast?: { message: string; type?: "success" | "error" | "info" };
};

export const MESSAGES_PAGE = "/messages";
export const SETTINGS_PAGE = "/settings";
export const WIDGET_ID = "inbox";

/** 一覧に出す1ページ分。Block Kit の表は100行までなので、それより十分に小さく保つ。 */
export const PAGE_SIZE = 20;

function shorten(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** 日時の表示。保存は UTC の ISO で、読む人のために時差をずらして出す。 */
export function showDate(iso: string, offsetMinutes = 540): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return iso;
	const shifted = new Date(at.getTime() + offsetMinutes * 60 * 1000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return (
		`${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
		`${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
	);
}

/**
 * 設定が足りないときの帯。
 *
 * **足りないまま「動いています」と見せない。**受け口は閉じているので、
 * 画面にもそう出す。
 */
function readinessBlocks(missing: string[]): Block[] {
	if (missing.length === 0) {
		return [
			{
				type: "banner",
				title: "受け付けています",
				description: "必要な設定はそろっています。",
			},
		];
	}
	return [
		{
			type: "banner",
			variant: "alert",
			title: "受け口は閉じています",
			description: `次の設定が足りません：${missing.join("、")}。そろうまで、送信は受け付けません（素通しのフォームを公開しないため）。`,
		},
		{
			type: "actions",
			elements: [{ type: "link", label: "設定を開く", target: { kind: "plugin-settings" }, appearance: "primary" }],
		},
	];
}

/* ------------------------------------------------------------------ *
 * ダッシュボードのウィジェット
 * ------------------------------------------------------------------ */

export function inboxWidget(input: {
	unread: number;
	total: number;
	latest?: { id: string; data: StoredMessage };
	missing: string[];
}): BlockResponse {
	const blocks: Block[] = [];

	if (input.missing.length > 0) {
		blocks.push({
			type: "banner",
			variant: "alert",
			title: "受け口は閉じています",
			description: `足りない設定：${input.missing.join("、")}`,
		});
	}

	blocks.push({
		type: "stats",
		items: [
			{
				label: "未読",
				value: input.unread,
				trend: input.unread > 0 ? "up" : "neutral",
				description: input.unread > 0 ? "読んでいないものがあります" : "すべて読み終えています",
			},
			{ label: "保存されている数", value: input.total },
		],
	});

	if (input.latest) {
		blocks.push({
			type: "context",
			text: `直近：${showDate(input.latest.data.createdAt)}　${input.latest.data.name} 様 — ${shorten(input.latest.data.message, 40)}`,
		});
	} else {
		blocks.push({ type: "context", text: "まだ問い合わせはありません。" });
	}

	blocks.push({
		type: "actions",
		elements: [
			{
				type: "link",
				label: "問い合わせを見る",
				target: { kind: "plugin-page", path: MESSAGES_PAGE },
				appearance: "primary",
			},
		],
	});

	return { blocks };
}

/* ------------------------------------------------------------------ *
 * 一覧
 * ------------------------------------------------------------------ */

export function messagesList(input: {
	items: Array<{ id: string; data: StoredMessage }>;
	cursor?: string;
	unread: number;
	total: number;
	missing: string[];
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const blocks: Block[] = [
		{ type: "header", text: "問い合わせ" },
		...readinessBlocks(input.missing),
		{
			type: "stats",
			items: [
				{ label: "未読", value: input.unread, trend: input.unread > 0 ? "up" : "neutral" },
				{ label: "保存されている数", value: input.total },
			],
		},
	];

	if (input.items.length === 0) {
		blocks.push({
			type: "empty",
			title: "まだ問い合わせはありません",
			description: "サイトのフォームから届くと、ここに並びます。",
		});
		return { blocks, toast: input.toast };
	}

	blocks.push({
		type: "table",
		page_action_id: "browse",
		empty_text: "まだ問い合わせはありません。",
		next_cursor: input.cursor,
		columns: [
			{ key: "createdAt", label: "受付" },
			{ key: "name", label: "お名前" },
			{ key: "email", label: "メール" },
			{ key: "status", label: "状態" },
			{ key: "excerpt", label: "内容" },
		],
		rows: input.items.map(({ data }) => ({
			createdAt: showDate(data.createdAt),
			name: data.name,
			email: data.email,
			status: data.status === "new" ? "未読" : "既読",
			excerpt: shorten(data.message, 50),
		})),
	});

	// 表の行は押せないので、開く先はここから選ぶ。
	blocks.push({
		type: "actions",
		elements: [
			{
				type: "menu",
				action_id: "open",
				label: "1件を開く",
				items: input.items.map(({ id, data }) => ({
					label: `${showDate(data.createdAt)}　${data.name} 様`,
					value: id,
				})),
			},
		],
	});

	// 届かなかったメールがあれば、一覧の段で気づけるようにする。
	const failed = input.items.filter((i) => !i.data.notified || (i.data.autoReplied === false && i.data.autoReplyError));
	if (failed.length > 0) {
		blocks.push({
			type: "banner",
			variant: "error",
			title: `メールが送れていないものが ${failed.length} 件あります`,
			description: "1件ずつ開くと、理由が出ます。問い合わせ自体は保存されています。",
		});
	}

	return { blocks, toast: input.toast };
}

/* ------------------------------------------------------------------ *
 * 1件の中身
 * ------------------------------------------------------------------ */

export function messageDetail(id: string, data: StoredMessage, toast?: BlockResponse["toast"]): BlockResponse {
	const mailState = (sent: boolean, error?: string) =>
		sent ? "送信済み" : error ? `未送信（${error}）` : "未送信";

	return {
		blocks: [
			{ type: "header", text: `${data.name} 様からの問い合わせ` },
			{
				type: "fields",
				fields: [
					{ label: "受付", value: showDate(data.createdAt) },
					{ label: "状態", value: data.status === "new" ? "未読" : "既読" },
					{ label: "メール", value: data.email },
					{ label: "受付ID", value: id },
					{ label: "運営者への通知", value: mailState(data.notified, data.notifyError) },
					{ label: "確認メール", value: mailState(data.autoReplied, data.autoReplyError) },
					// 2通とも「未送信」で理由が空のときに、何が起きたのかを辿れるようにする。
					...(data.mailStageError
						? [{ label: "メールの段で落ちた", value: data.mailStageError }]
						: []),
					...(data.mailDiag && !(data.notified && data.autoReplied)
						? [{ label: "メールの経路", value: data.mailDiag }]
						: []),
				],
			},
			{ type: "divider" },
			{ type: "code", code: data.message },
			{
				type: "actions",
				elements: [
					data.status === "new"
						? { type: "button", label: "既読にする", action_id: "mark_read", value: id, style: "primary" }
						: { type: "button", label: "未読に戻す", action_id: "mark_new", value: id },
					{
						type: "button",
						label: "削除する",
						action_id: "delete",
						value: id,
						style: "danger",
						confirm: {
							title: "この問い合わせを削除しますか",
							text: "元に戻せません。返信がまだなら、先に返信してください。",
							confirm: "削除する",
							deny: "やめる",
							style: "danger",
						},
					},
					{ type: "link", label: "一覧へ戻る", target: { kind: "plugin-page", path: MESSAGES_PAGE } },
				],
			},
			{
				type: "context",
				text: "返信はご自身のメールソフトから。このプラグインは返信を送りません（送った記録が残らないため）。",
			},
		],
		toast,
	};
}

/* ------------------------------------------------------------------ *
 * 設定ページ（足りないものと、サイトに貼る雛形）
 * ------------------------------------------------------------------ */

export function settingsPage(input: {
	settings: Settings;
	missing: string[];
	origin: string;
	submitUrl: string;
	tokenUrl: string;
	/** すでに入っている秘密。**値は渡さない**（画面に書き戻さないため） */
	hasSecrets: { turnstileSecretKey: boolean; cloudflareApiToken: boolean };
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const { settings } = input;
	const snippet = formSnippet(input.submitUrl, input.tokenUrl);

	return {
		blocks: [
			{ type: "header", text: "設定" },
			...readinessBlocks(input.missing),
			settingsForm(settings, input.hasSecrets),
			...clearSecretBlocks(input.hasSecrets),
			{ type: "divider" },
			{
				type: "fields",
				fields: [
					{ label: "メールの送り方", value: settings.mailProvider === "cloudflare" ? "Cloudflare Email Sending" : "EmDash のメール配送" },
					{ label: "通知の宛先", value: settings.notifyTo || "（未設定）" },
					{ label: "差出人", value: settings.senderAddress || "（未設定）" },
					{ label: "確認メール", value: settings.autoReply ? "送る" : "送らない" },
					{
						label: "本文の写しを付ける",
						value: settings.autoReplyIncludeMessage
							? `付ける（見出し：${settings.autoReplyMessageHeading}）`
							: "付けない",
					},
					{ label: "保存する日数", value: settings.retentionDays === 0 ? "削除しない" : `${settings.retentionDays}日` },
					{ label: "回数制限", value: `IP 1時間 ${settings.perIpPerHour} / IP 1日 ${settings.perIpPerDay} / 全体 1時間 ${settings.globalPerHour}` },
					{ label: "最短の送信時間", value: `${settings.minFillSeconds}秒` },
				],
			},
			...(settings.autoReplyIncludeMessage
				? [
						{
							type: "banner",
							variant: "alert",
							title: "確認メールに本文の写しを付けています",
							description:
								"Turnstile を通せる人が、選んだ宛先へ、選んだ文章を、あなたのドメインの差出人で届けられる状態です。必要がなければ切ってください。",
						} as Block,
					]
				: []),
			{
				type: "context",
				text:
					"接続元（IP）が取れない要求は受け付けません。Cloudflare の上で動いていれば自動で取れますが、" +
					"別の構成（リバースプロキシの後ろなど）では EMDASH_TRUSTED_PROXY_HEADERS に信用するヘッダ名を宣言してください。" +
					"宣言が無いと、偽装できるヘッダを信用しないため、すべての送信が落ちます。",
			},
			{
				type: "banner",
				title: "保存期間は、書いた文面と揃えてください",
				description: `いまの設定は ${settings.retentionDays === 0 ? "「削除しない」" : `${settings.retentionDays}日`} です。プライバシーポリシーに別の期間を書いていると、文面が嘘になります。`,
			},
			{ type: "divider" },
			{ type: "header", text: "サイトに貼る雛形" },
			{
				type: "context",
				text: "そのまま貼れば動きます。ただし前提が3つあります。" +
						"(1) 貼るページが、受け口と同じオリジン（同じドメイン）であること。" +
						"(2) そのページの CSP（Content-Security-Policy）が、インラインの <script> と https://challenges.cloudflare.com を許していること。" +
						"(3) 雛形の受け口の URL は、いま開いているこの管理画面の URL から作られるので、公開サイトと同じドメインで管理画面を開いてからコピーすること" +
						"（*.workers.dev で開いてコピーすると、独自ドメインのサイトに貼った時点で別オリジンになります）。" +
						"どれに当たっても、画面には「送信を受け付けられませんでした」としか出ず、原因は分かりません。" +
						"札（_t）とサイトキーは、貼ったページが開いたときに受け口から受け取るので、雛形にサイトキーを書く必要はありません（設定で変えても貼り直し不要）。" +
						"欄ごとのエラー表示・送信中のボタン停止・失敗後の札の取り直し・「準備中」の表示まで入っています。" +
						"見た目は末尾の <style> ブロックだけで付けています。この <style> ごと消せば、サイトの既定の見た目になります。<style> を消しても、罠の欄は隠れたままです。クラス名は contact__* です。" +
						"罠の欄（website）と札の欄（_t）は消さないでください。",
			},
			// `language` は ts/tsx/jsonc/bash/css しか受け付けない。html は無いので付けない。
			{ type: "code", code: snippet },
		],
		toast: input.toast,
	};
}

/** 設定フォームの action_id。保存のときにこの名前で値が返ってくる。 */
export const SAVE_SETTINGS = "save_settings";

/**
 * 預かっている秘密を消す action_id。`value` に消す項目の名前が入る。
 *
 * **これが無いと、一度入れた秘密を消す口がどこにも無い。**秘密の欄は
 * 「空のまま保存したら変えない」作りで（他の項目だけ直せるようにするため）、
 * 空にしても消えない。入れた鍵が要らなくなっても残り続けるのは、
 * **預かる理由が無くなったものを預かり続ける**ということ。
 */
export const CLEAR_SECRET = "clear_secret";

/** 消せる秘密。**ここに無い名前は受け付けない**（任意の設定を空にされないため）。 */
export const CLEARABLE_SECRETS = {
	turnstileSecretKey: {
		label: "Turnstile の秘密鍵",
		warning: "消すと、設定し直すまでフォームは送信を受け付けません（照合できないため）。",
	},
	cloudflareApiToken: {
		label: "Cloudflare の API トークン",
		warning:
			"消しても、メールの送り方が「EmDash のメール配送」なら影響はありません。Cloudflare 側のトークンも、あわせて削除してください（ここで消えるのは預かっている写しだけです）。",
	},
} as const;

export type ClearableSecret = keyof typeof CLEARABLE_SECRETS;

/** 画面から来た名前が、消してよい項目かどうか。 */
export function isClearableSecret(value: unknown): value is ClearableSecret {
	return typeof value === "string" && value in CLEARABLE_SECRETS;
}

/**
 * 預かっている秘密を消すボタン。**入っているものだけ出す。**
 *
 * フォームの外に置く。フォームの中に入れると、保存と同じ往復に混ざって
 * 「消したのか保存したのか」が分からなくなる。
 */
function clearSecretBlocks(hasSecrets: {
	turnstileSecretKey: boolean;
	cloudflareApiToken: boolean;
}): Block[] {
	const held = (Object.keys(CLEARABLE_SECRETS) as ClearableSecret[]).filter(
		(key) => hasSecrets[key],
	);

	// **空で保存したときの扱いが、欄によって違う。**ここに書いていなかったため、
	// アカウントIDを空のまま保存して消してしまった（2026-11-02）。
	const asymmetry: Block = {
		type: "context",
		text:
			"空のまま保存したときの扱いは、欄によって違います。" +
			"**秘密の欄（Turnstile の秘密鍵・API トークン）は変わりません**——他の項目だけ直せるようにするためです。" +
			"**それ以外の欄は、空が保存されます。**消したくない値は、空のまま保存しないでください。",
	};
	if (held.length === 0) return [asymmetry];

	return [
		asymmetry,
		{
			type: "context",
			text:
				"要らなくなった鍵は、下のボタンで消してください。" +
				"**預かる理由が無くなったものを、預かり続けないために。**",
		},
		{
			type: "actions",
			elements: held.map((key) => ({
				type: "button",
				label: `${CLEARABLE_SECRETS[key].label}を消す`,
				action_id: CLEAR_SECRET,
				value: key,
				style: "danger",
				confirm: {
					title: `${CLEARABLE_SECRETS[key].label}を消しますか`,
					text: `${CLEARABLE_SECRETS[key].warning}\n\n消したあと、ここから値を見ることはできません。`,
					confirm: "消す",
					deny: "やめる",
					style: "danger",
				},
			})) as Block["elements"],
		},
	] as Block[];
}

/**
 * 設定を入れるフォーム。
 *
 * **ここが無いと、設定を入れる場所がどこにも無い。**`settingsSchema` は
 * 「どれを暗号化するか」をホストに伝えるものなので、それだけでは画面に欄が出ない。
 *
 * 秘密の欄は `has_value` で「入っている」ことだけを示し、**値は書き戻さない。**
 * 空のまま保存したときは**上書きしない**（うっかり消さないため）。
 */
export function settingsForm(
	settings: Settings,
	hasSecrets: { turnstileSecretKey: boolean; cloudflareApiToken: boolean },
): Block {
	return {
		type: "form",
		block_id: "contact-form-settings",
		submit: { label: "保存する", action_id: SAVE_SETTINGS },
		fields: [
			{ type: "text_input", action_id: "siteName", label: "サイト名", initial_value: settings.siteName, placeholder: "野良コンサル山田" },
			{ type: "text_input", action_id: "notifyTo", label: "通知の宛先", initial_value: settings.notifyTo, placeholder: "you@example.com" },
			{ type: "text_input", action_id: "senderAddress", label: "差出人のアドレス", initial_value: settings.senderAddress, placeholder: "contact@example.com" },
			{ type: "text_input", action_id: "allowedOrigin", label: "許す送信元（空なら受け口と同じオリジンだけ）", initial_value: settings.allowedOrigin },

			{ type: "text_input", action_id: "turnstileSiteKey", label: "Turnstile のサイトキー", initial_value: settings.turnstileSiteKey, placeholder: "0x…" },
			{
				type: "secret_input",
				action_id: "turnstileSecretKey",
				label: "Turnstile の秘密鍵（空のままなら変えません）",
				has_value: hasSecrets.turnstileSecretKey,
			},

			{
				type: "select",
				action_id: "mailProvider",
				label: "メールの送り方",
				initial_value: settings.mailProvider,
				options: [
					{ value: "emdash", label: "EmDash のメール配送を使う" },
					{ value: "cloudflare", label: "Cloudflare Email Sending（API トークン）" },
				],
			},
			{ type: "text_input", action_id: "cloudflareAccountId", label: "Cloudflare のアカウントID", initial_value: settings.cloudflareAccountId },
			{
				type: "secret_input",
				action_id: "cloudflareApiToken",
				label: "Cloudflare の API トークン（空のままなら変えません）",
				has_value: hasSecrets.cloudflareApiToken,
			},

			{ type: "toggle", action_id: "autoReply", label: "問い合わせた人に確認メールを送る", initial_value: settings.autoReply },
			{ type: "text_input", action_id: "autoReplySubject", label: "確認メールの件名", initial_value: settings.autoReplySubject },
			{ type: "text_input", action_id: "autoReplyBody", label: "確認メールの本文（{{name}} {{id}} {{received}} {{site}} が置き換わります）", initial_value: settings.autoReplyBody, multiline: true },
			{
				type: "toggle",
				action_id: "autoReplyIncludeMessage",
				label: "確認メールに、いただいた本文の写しを付ける",
				description: "付けると、Turnstile を通せる人が、選んだ宛先へ、選んだ文章を、あなたのドメインの差出人で届けられます。",
				initial_value: settings.autoReplyIncludeMessage,
			},
			{ type: "text_input", action_id: "autoReplyMessageHeading", label: "写しの見出し", initial_value: settings.autoReplyMessageHeading },

			{ type: "number_input", action_id: "retentionDays", label: "問い合わせを残す日数（0 なら削除しない）", initial_value: settings.retentionDays, min: 0, max: 3650 },
			{ type: "number_input", action_id: "perIpPerHour", label: "同じ送信元から1時間に何回まで", initial_value: settings.perIpPerHour, min: 1, max: 1000 },
			{ type: "number_input", action_id: "perIpPerDay", label: "同じ送信元から1日に何回まで", initial_value: settings.perIpPerDay, min: 1, max: 10000 },
			{ type: "number_input", action_id: "globalPerHour", label: "サイト全体で1時間に何回まで", initial_value: settings.globalPerHour, min: 1, max: 100000 },
			{ type: "number_input", action_id: "minFillSeconds", label: "送信までの最短秒数", initial_value: settings.minFillSeconds, min: 0, max: 600 },
			{ type: "number_input", action_id: "formTtlSeconds", label: "フォームの有効期限（秒）", initial_value: settings.formTtlSeconds, min: 60, max: 604800 },
		],
	};
}

/**
 * サイト側に貼る雛形。**どんなサイトにも貼れる素の HTML + JS。**
 *
 * 本番ページ（emdash-test の contact.astro）で動いている実装からの移植。
 * - 札（_t）とサイトキーは、貼ったあとに `token` から受け取る。**サイトキーはここに焼かない**
 *   （設定画面で変えても、貼ったページが古い鍵を出し続けないため）
 * - 受け口の返りは `{ success, data }` で包まれてくるので、`unwrap()` でほどく
 * - 下限（minlength）はブラウザに持たせない。数える門は受け口の1か所だけ
 * - **罠の欄はインライン style で隠す。** 末尾の `<style>` は消せるので、そこだけに頼ると
 *   消した人のサイトで罠が見え、正当な問い合わせが黙って弾かれる
 * - **貼り先のサイトの CSS 変数は参照しない。** 変数は `--contact-*` を `.contact` の中で持つ
 *
 * `submitUrl` / `tokenUrl` は JS の文字列として埋める（JSON.stringify を通す）。
 * `submitUrl` は `<form action>` にも埋めるので、HTML 属性として逃がす。
 * 末尾の `<style>` は、ごと消せばサイトの既定の見た目になる。
 */
export function formSnippet(submitUrl: string, tokenUrl: string): string {
	const submit = JSON.stringify(submitUrl).replace(/</g, "\\u003c");
	const token = JSON.stringify(tokenUrl).replace(/</g, "\\u003c");
	const action = submitUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	return `<section class="contact">
  <p class="contact__notice" data-not-ready role="status" hidden>
    フォームは準備中です。恐れ入りますが、しばらく経ってからお越しください。
  </p>

  <noscript>
    <p class="contact__notice">
      このフォームの送信には JavaScript が必要です。恐れ入りますが、有効にしてからお送りください。
    </p>
  </noscript>

  <!-- action は、JavaScript が付かなかったときに自分自身の URL へ POST しないための保険 -->
  <form id="contact-form" class="contact__form" method="post" action="${action}">
    <!-- 札は受け口から取る。読み込んだあとに埋まる。 -->
    <input type="hidden" name="_t" value="">

    <!-- 罠の欄。人には見せない。インライン style で隠す（<style> を消しても隠れたまま。hidden 属性だと機械にも分かる） -->
    <div class="contact__trap" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden">
      <label for="contact-website">ウェブサイト</label>
      <input id="contact-website" name="website" type="text" tabindex="-1" autocomplete="off">
    </div>

    <div class="contact__field">
      <label for="contact-name">お名前<span class="contact__required">必須</span></label>
      <input id="contact-name" name="name" type="text" required maxlength="${LIMITS.name}" autocomplete="name" aria-describedby="contact-error-name">
      <p class="contact__error" id="contact-error-name" data-error-for="name" hidden></p>
    </div>

    <div class="contact__field">
      <label for="contact-email">メールアドレス<span class="contact__required">必須</span></label>
      <input id="contact-email" name="email" type="email" required maxlength="${LIMITS.email}" autocomplete="email" inputmode="email" aria-describedby="contact-error-email">
      <p class="contact__error" id="contact-error-email" data-error-for="email" hidden></p>
    </div>

    <div class="contact__field">
      <label for="contact-message">ご相談内容<span class="contact__required">必須</span></label>
      <!-- 下限の属性は付けない。門が2つあると、日本語入力の変換中に食い違う。数えるのは受け口の1か所だけ -->
      <textarea id="contact-message" name="message" required rows="8" maxlength="${LIMITS.message}" aria-describedby="contact-error-message"></textarea>
      <p class="contact__hint"><span data-counter>0</span> / ${LIMITS.message} 文字（${LIMITS.messageMin}文字以上）</p>
      <p class="contact__error" id="contact-error-message" data-error-for="message" hidden></p>
    </div>

    <!-- サイトキーは設定から来るので、ここには書けない。明示描画で後から入れる。 -->
    <div data-turnstile></div>

    <!-- 札が入るまでは押させない。 -->
    <button type="submit" class="contact__submit" disabled>送信する</button>

    <p class="contact__status" data-status data-tone="busy" role="status" aria-live="polite">確認を読み込んでいます…</p>
  </form>
</section>

<script>
(function () {
  var SUBMIT_URL = ${submit};
  var TOKEN_URL = ${token};

  var form = document.getElementById("contact-form");
  if (!form) return;
  var button = form.querySelector(".contact__submit");
  var status = form.querySelector("[data-status]");
  var counter = form.querySelector("[data-counter]");
  var messageField = form.querySelector("[name=message]");
  var tokenField = form.querySelector('input[name="_t"]');
  var widget = form.querySelector("[data-turnstile]");
  // 貼り先の別の要素と取り違えないよう、この雛形の中（フォームの親）だけから探す
  var notReady = form.parentNode ? form.parentNode.querySelector("[data-not-ready]") : null;

  if (counter && messageField) {
    var update = function () { counter.textContent = String(messageField.value.length); };
    messageField.addEventListener("input", update);
    update();
  }

  var clearErrors = function () {
    var els = form.querySelectorAll("[data-error-for]");
    for (var i = 0; i < els.length; i++) { els[i].hidden = true; els[i].textContent = ""; }
    var invalid = form.querySelectorAll("[aria-invalid]");
    for (var j = 0; j < invalid.length; j++) invalid[j].removeAttribute("aria-invalid");
  };

  var show = function (text, tone) {
    if (!status) return;
    status.hidden = false;
    status.textContent = text;
    status.setAttribute("data-tone", tone);
  };

  // 受け口の返りは { success, data } で包まれて来る。ほどいてから読む。
  var unwrap = function (payload) {
    return payload && typeof payload === "object" && "data" in payload ? payload.data : payload;
  };

  // 画面に出すのは文字列だけ。包みの中身が形違いでも、そのまま出さない。
  var errorText = function (result, fallback) {
    return result && typeof result.error === "string" ? result.error : fallback;
  };

  // 押せる状態と札がある状態を一致させる。
  // 押せるのは「Turnstile の札がある」かつ「送信中でない」ときだけ（札が無いまま送ると、
  // 再読み込みの要らない失敗に、再読み込みを案内してしまう）。
  var hasToken = false;
  var sending = false;
  // 画面の文面が「札の待ち・失敗」のものか。最初は静的な「確認を読み込んでいます…」が出ているので true。
  // 札が来る（callback）と、この文面を消す。
  var tokenProblem = true;
  var watch1 = null;
  var watch2 = null;
  var syncButton = function () {
    if (button) button.disabled = !(hasToken && !sending);
  };

  // api.js は、読み終わったら onload で知らせてくる。札の取得と競走するので、
  // 先に約束を作って待ち合わせる。読めなかったときも約束は果たし、あとで表示する。
  var turnstileReady = new Promise(function (resolve) {
    if (window.turnstile) { resolve(); return; }
    window.__contactTurnstileLoaded = resolve;
    var api = document.createElement("script");
    api.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__contactTurnstileLoaded";
    api.async = true;
    api.defer = true;
    api.onerror = resolve;
    document.head.appendChild(api);
  });

  // 成功の文面。ここ1か所で持ち、送信直後と見張りの第2段の両方で使う（コピーしない）。
  var SUCCESS_TEXT =
    "送信しました。内容を読んでから、いただいたメールアドレスへ返信します。" +
    "5分たっても控えのメールが届かない場合は、" +
    "ご入力いただいたメールアドレスに誤りがある場合があります。";

  var widgetId = null;

  // 札が戻らないときの見張り（reset() のあとに callback が必ず来るとは文書に無い）。
  // 第1段（3秒）：取り直し中と知らせる（失敗とは書かない）。
  // 第2段（20秒）：自動の再試行（8秒間隔）が2回は走った後でも来なければ、再読み込みを案内する。
  var stopWatch = function () {
    if (watch1 !== null) { clearTimeout(watch1); watch1 = null; }
    if (watch2 !== null) { clearTimeout(watch2); watch2 = null; }
  };
  // 札の状態に由来する失敗・待ちの表示は、必ずこの1つを通す（show() を直接呼ばない）。
  // （arm() の3つは、まだ成功の表示が出ない時点なので show() を直接呼ぶ）
  // 成功の表示が出ているときは何もしない（送れた人に失敗と見せない）。tokenProblem も立てない
  // （立てると callback が成功の表示ごと消す）。show() 自体には判定を入れない
  // （次の送信の「送信しています…」まで出なくなるため）。
  // 待ち（busy）は、結果（成功・失敗）が出ているときは出さない。失敗（error）は成功だけを上書きしない。
  var showTokenProblem = function (text, tone) {
    // 送信中は出さない（POST の最中に「失敗した」と読める一瞬を作らない）。
    // 取りこぼしは無い：送信が終われば resetTurnstile() → startWatch(false) が走る。
    if (sending) return;
    var current = status && !status.hidden ? status.dataset.tone : "";
    if (tone === "busy" && (current === "ok" || current === "error")) return;
    if (tone === "error" && current === "ok") return;
    tokenProblem = true;
    show(text, tone);
  };
  var startWatch = function (fromStart) {
    stopWatch();
    // 最初の待ちは、静的な「読み込んでいます…」が既に出ているので第1段は要らない
    if (!fromStart) {
      watch1 = setTimeout(function () {
        if (hasToken) return;
        showTokenProblem("確認を取り直しています…", "busy");
      }, 3000);
    }
    watch2 = setTimeout(function () {
      if (hasToken) return;
      if (status && status.dataset.tone === "ok") {
        // 成功を打ち消さない。問題の旗は立てない
        show(SUCCESS_TEXT + "続けて送る場合は、ページを再読み込みしてください。", "ok");
        return;
      }
      showTokenProblem("確認を取り直せませんでした。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。", "error");
    }, 20000);
  };

  // 札とサイトキーを取り、Turnstile を描く。押せるようになるのは、札が来たとき（callback）。
  var arm = async function () {
    var result;
    try {
      var response = await fetch(TOKEN_URL, { credentials: "omit", headers: { accept: "application/json" } });
      result = unwrap(await response.json());
    } catch (e) {
      show("読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。", "error");
      return;
    }

    // 設定が足りないときは開ける方へ倒さない。フォームを隠して理由を出す。
    if (!result || !result.ok || !result.token || !result.siteKey) {
      form.hidden = true;
      if (notReady) notReady.hidden = false;
      return;
    }
    tokenField.value = result.token;

    await turnstileReady;
    if (!window.turnstile || !widget) {
      show("確認の読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。", "error");
      return;
    }
    try {
      widgetId = window.turnstile.render(widget, {
        sitekey: result.siteKey,
        language: "ja",
        // 期限切れの札は、既定（auto）で取り直される。渡して固定している。
        // expired-callback と取り直しの呼び出し順は文書に無いので、順序に頼る処理は入れない。
        "refresh-expired": "auto",
        // 札が来た
        callback: function () {
          stopWatch();
          if (status && status.dataset.tone === "ok" && status.textContent !== SUCCESS_TEXT) show(SUCCESS_TEXT, "ok");
          hasToken = true;
          syncButton();
          // 旗は必ず下ろす。画面を消すのは、成功の表示でないときだけ（この行だけ読めば安全）。
          var hadProblem = tokenProblem;
          tokenProblem = false;
          if (hadProblem && status && status.dataset.tone !== "ok") status.hidden = true;
        },
        // 期限切れ（札は使えない。Turnstile が取り直す）
        "expired-callback": function () {
          hasToken = false;
          syncButton();
          startWatch(false);
        },
        // 失敗。押せないまま、理由を出す（黙って死なせない）
        "error-callback": function () {
          hasToken = false;
          syncButton();
          showTokenProblem("確認に失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みして、もう一度お試しください。", "error");
        },
      });
    } catch (e) {
      show("確認の読み込みに失敗しました。お手数ですが、入力内容を控えてから、ページを再読み込みしてください。", "error");
      return;
    }
    startWatch(true);
  };

  arm();

  // 札は単回使い。使ったら（成否によらず）捨てて、新しい札が来るまで押せなくする。
  var resetTurnstile = function () {
    hasToken = false;
    syncButton();
    if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId);
    startWatch(false);
  };

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (!hasToken || sending) return;
    clearErrors();
    sending = true;
    syncButton();
    show("送信しています…", "busy");

    // form.reset() は hidden も空にするので、入れ直すために控える。
    var token = tokenField.value;

    try {
      var response = await fetch(SUBMIT_URL, {
        method: "POST",
        // 公開ルートなので Cookie を送らない（/token と同じ理由）
        credentials: "omit",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams(new FormData(form)),
      });
      var result = unwrap(await response.json().catch(function () { return {}; }));

      if (response.ok && result && result.ok) {
        form.reset();
        tokenField.value = token;
        if (counter) counter.textContent = "0";
        resetTurnstile();
        show(SUCCESS_TEXT, "ok");
        return;
      }

      if (result && result.fields) {
        var keys = Object.keys(result.fields);
        for (var i = 0; i < keys.length; i++) {
          var el = form.querySelector('[data-error-for="' + keys[i] + '"]');
          if (el) { el.hidden = false; el.textContent = String(result.fields[keys[i]]); }
          var input = form.querySelector('[name="' + keys[i] + '"]');
          if (input) input.setAttribute("aria-invalid", "true");
        }
      }
      resetTurnstile();
      show(errorText(result, "送信できませんでした。もう一度お試しください。"), "error");
    } catch (e) {
      // 送ったあとに切れた可能性があり、札は使われたかもしれない。取り直す。
      // この時点で入力はまだ画面に残っている（form.reset() は成功時だけ）。下の札の取り直しで
      // 札が戻るので、回線が戻ればボタンは押せる。ここで再読み込みを案内すると、直っているのに入力を捨てさせる。
      // 回復しなかった場合の「控えてから再読み込み」は、見張りの第2段（20秒）が引き受ける。
      // 「もう一度お試しください」だけにしない（C-16）：ここに落ちる最大の原因は回線切れで、その間は
      // 札が取れずボタンは灰色のまま。できない操作を案内することになる。行動は「確認を取り直せたら」の条件の下に置く。
      resetTurnstile();
      show("通信に失敗しました。接続を確かめてください。確認を取り直せたら、もう一度お試しください。", "error");
    } finally {
      sending = false;
      syncButton();
    }
  });
})();
</script>

<!--
  最低限の見た目。この <style> ごと消せば、サイトの既定の見た目になります。
  <style> を消しても、罠の欄は隠れたままです（隠しはインライン style にもあります）。
  クラス名（contact__*）は、本番ページの実装と同じです。
  色は --contact-* を .contact の中で持っています。貼り先のサイトの変数は参照しません。
-->
<style>
.contact {
  --contact-surface: #fff;
  --contact-text: #1a1a1a;
  --contact-border: #8a8a8a;
  --contact-button-bg: #1a1a1a;
  --contact-button-text: #fff;
  --contact-error: #b3261e;
  box-sizing: border-box;
  max-width: 38em;
  margin-inline: auto;
  padding-block: clamp(2.5rem, 6vw, 4.5rem);
  padding-inline: 1rem;
}
.contact__notice { padding: 1rem 1.25rem; border: 1px solid var(--contact-border); border-radius: 0.5rem; }
.contact__form { display: grid; gap: 1.5rem; }
/* 罠の欄。display:none だと埋めない機械もいるので、見えない位置へ逃がす。インライン style にも同じものがある。 */
.contact__trap { position: absolute; left: -9999px; inset-inline-start: -9999px; width: 1px; height: 1px; overflow: hidden; }
.contact__field { display: grid; gap: 0.4rem; }
.contact__field label { font-weight: 600; display: flex; align-items: baseline; gap: 0.5rem; }
.contact__required { font-size: 0.7rem; font-weight: 500; padding: 0.1rem 0.4rem; border-radius: 0.25rem; border: 1px solid var(--contact-border); opacity: 0.8; }
/* 単独で貼るので、reset に頼らず自分で持つ */
.contact__field input, .contact__field textarea { font: inherit; color: var(--contact-text); background: var(--contact-surface); border: 1px solid var(--contact-border); border-radius: 0.4rem; padding: 0.6rem 0.7rem; width: 100%; box-sizing: border-box; }
.contact__field textarea { resize: vertical; line-height: 1.7; }
.contact__hint { font-size: 0.85rem; opacity: 0.8; margin: 0; }
/* 色だけに頼らず、太字も併用する */
.contact__error { font-size: 0.85rem; font-weight: 700; color: var(--contact-error); margin: 0; }
.contact__submit { font: inherit; font-weight: 600; padding: 0.7rem 1.5rem; border-radius: 0.4rem; border: 1px solid var(--contact-button-bg); background: var(--contact-button-bg); color: var(--contact-button-text); cursor: pointer; justify-self: start; }
.contact__submit:disabled { opacity: 0.6; cursor: progress; }
.contact__status { margin: 0; padding: 0.8rem 1rem; border-radius: 0.4rem; border: 1px solid var(--contact-border); }
.contact__status[data-tone="ok"] { font-weight: 600; }
.contact__status[data-tone="error"] { font-weight: 700; color: var(--contact-error); }
</style>`;
}
