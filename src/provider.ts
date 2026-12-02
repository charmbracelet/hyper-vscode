import http from "http";
import https from "https";
import * as vscode from "vscode";

const HYPER_BASE_URL =
	process.env.HYPER_BASE_URL ?? "https://hyper.charm.land/v1";

interface HyperModel {
	id: string;
	display_name: string;
	context_window: number;
	max_output_tokens: number;
	capabilities?: { vision?: boolean };
}

export class HyperChatProvider
	implements vscode.LanguageModelChatProvider, vscode.Disposable
{
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;

	private apiKey: string | undefined;
	private cachedModels: vscode.LanguageModelChatInformation[] = [];
	private cacheTime = 0;
	private readonly cacheTtl = 5 * 60 * 1000; // 5 minutes
	private secretsDisposable: vscode.Disposable;

	constructor(private readonly secrets: vscode.SecretStorage) {
		// Multi-window sync: when another window sets/clears the key, refresh models
		this.secretsDisposable = secrets.onDidChange((e) => {
			if (e.key === "hyper.apiKey") {
				this.apiKey = undefined;
				this.cachedModels = [];
				this.cacheTime = 0;
				this._onDidChange.fire();
			}
		});
	}

	dispose(): void {
		this._onDidChange.dispose();
		this.secretsDisposable.dispose();
	}

	async setApiKey(key: string): Promise<void> {
		await this.secrets.store("hyper.apiKey", key);
		this.apiKey = key;
		this.cachedModels = [];
		this.cacheTime = 0;
		this._onDidChange.fire();
	}

	async clearApiKey(): Promise<void> {
		await this.secrets.delete("hyper.apiKey");
		this.apiKey = undefined;
		this.cachedModels = [];
		this.cacheTime = 0;
		this._onDidChange.fire();
	}

	// ── Model listing ────────────────────────────────────────────────

	async provideLanguageModelChatInformation(
		options: { silent: boolean },
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		const now = Date.now();
		if (this.cachedModels.length > 0 && now - this.cacheTime < this.cacheTtl) {
			return this.cachedModels;
		}

		try {
			const hasKey = await this.hasApiKey();
			const models = await this.fetchModels(token);
			this.cachedModels = models.map(
				(m) =>
					({
						id: m.id,
						name: m.display_name,
						family: "hyper",
						version: "1.0.0",
						maxInputTokens: m.context_window,
						maxOutputTokens: m.max_output_tokens,
						isUserSelectable: true,
						capabilities: {
							imageInput: m.capabilities?.vision ?? false,
							toolCalling: true,
						},
						tooltip: `${m.display_name} — ${formatTokens(m.context_window)} context`,
						detail: `${formatTokens(m.context_window)} context • ${formatTokens(m.max_output_tokens)} output`,
						// Show warning icon when no API key is configured
						...(!hasKey ? { statusIcon: new vscode.ThemeIcon("warning") } : {}),
					}) as vscode.LanguageModelChatInformation,
			);
			this.cacheTime = now;
			return this.cachedModels;
		} catch {
			if (this.cachedModels.length > 0) return this.cachedModels;
			return [];
		}
	}

	private async fetchModels(
		token: vscode.CancellationToken,
	): Promise<HyperModel[]> {
		const url = `${HYPER_BASE_URL}/models`;
		const body = await httpGet(url, token);
		const json = JSON.parse(body);
		return (json.data ?? []) as HyperModel[];
	}

	// ── Auth helpers ─────────────────────────────────────────────────

	async hasApiKey(): Promise<boolean> {
		if (this.apiKey) return true;
		const stored = await this.secrets.get("hyper.apiKey");
		if (stored) {
			this.apiKey = stored;
			return true;
		}
		return false;
	}

	async getStoredApiKey(): Promise<string | undefined> {
		if (this.apiKey) return this.apiKey;
		const stored = await this.secrets.get("hyper.apiKey");
		if (stored) {
			this.apiKey = stored;
		}
		return stored;
	}

	async validateApiKey(key: string): Promise<number | undefined> {
		try {
			const body = await httpGetAuth(`${HYPER_BASE_URL}/credits`, key);
			const json = JSON.parse(body);
			return typeof json.balance === "number" ? json.balance : undefined;
		} catch {
			return undefined;
		}
	}

	async ensureApiKey(): Promise<string | undefined> {
		const existing = await this.hasApiKey();
		if (existing) return this.apiKey;

		const choice = await vscode.window.showWarningMessage(
			"Charm Hyper API key not configured",
			{ modal: false },
			"Set API Key",
			"Get a Key",
		);

		if (choice === "Get a Key") {
			await vscode.env.openExternal(
				vscode.Uri.parse("https://hyper.charm.land"),
			);
			return this.promptForApiKey();
		}

		if (choice === "Set API Key") {
			return this.promptForApiKey();
		}

		return undefined;
	}

	async promptForApiKey(): Promise<string | undefined> {
		while (true) {
			const key = await vscode.window.showInputBox({
				prompt: "Enter your Charm Hyper API key",
				password: true,
				placeHolder: "sk-hyper-...",
				ignoreFocusOut: true,
				validateInput: (v) =>
					v.startsWith("sk-hyper-") ? null : "Key should start with sk-hyper-",
			});
			if (!key) return undefined;

			let balance: number | undefined;
			try {
				balance = await this.validateApiKey(key);
			} catch {
				// network error etc
			}

			if (balance === undefined) {
				await vscode.window.showErrorMessage(
					"Invalid API key. Could not authenticate with Charm Hyper.",
				);
				continue;
			}

			await this.setApiKey(key);
			vscode.window.showInformationMessage(
				`Charm Hyper connected. ${balance} credits remaining.`,
			);
			return key;
		}
	}

	// ── Chat response ────────────────────────────────────────────────

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		const apiKey = await this.ensureApiKey();
		if (!apiKey) {
			throw new vscode.LanguageModelError(
				"Charm Hyper API key required to send messages.",
			);
		}

		const apiMessages = convertMessages(messages);
		const tools = options.tools?.map((t) => ({
			type: "function" as const,
			function: {
				name: t.name,
				description: t.description,
				parameters: t.inputSchema,
			},
		}));

		const payload: Record<string, unknown> = {
			model: model.id,
			messages: apiMessages,
			stream: true,
		};
		if (tools && tools.length > 0) {
			payload.tools = tools;
			payload.tool_choice =
				options.toolMode === vscode.LanguageModelChatToolMode.Required
					? "required"
					: "auto";
		}

		const body = JSON.stringify(payload);
		const url = `${HYPER_BASE_URL}/chat/completions`;
		let res: http.IncomingMessage;
		try {
			res = await httpPostStream(url, body, apiKey, token);
		} catch (err) {
			const status = err instanceof HttpError ? err.status : undefined;
			const msg = err instanceof Error ? err.message : String(err);
			if (status === 401) {
				await this.clearApiKey();
				const newKey = await this.ensureApiKey();
				if (!newKey) {
					throw new vscode.LanguageModelError(
						"Authentication failed. [Set API Key](command:hyper.manageSettings)",
					);
				}
				res = await httpPostStream(url, body, newKey, token);
			} else if (status === 402) {
				throw new vscode.LanguageModelError(
					"Insufficient Hypercredits. [Top up](https://hyper.charm.land)",
				);
			} else if (status === 429) {
				throw new vscode.LanguageModelError(
					"Rate limit exceeded. Try again in a moment.",
				);
			} else {
				throw new vscode.LanguageModelError(`Charm Hyper request failed: ${msg}`);
			}
		}

		// Stream SSE chunks with proper tool call delta accumulation
		const pendingToolCalls = new Map<
			number,
			{ id: string; name: string; arguments: string }
		>();

		const flushToolCalls = () => {
			for (const [, tc] of pendingToolCalls) {
				if (!tc.name) continue;
				let args: Record<string, unknown> = {};
				try {
					args = JSON.parse(tc.arguments || "{}");
				} catch {
					// malformed arguments
				}
				progress.report(
					new vscode.LanguageModelToolCallPart(
						tc.id || `call_${Date.now()}`,
						tc.name,
						args,
					),
				);
			}
			pendingToolCalls.clear();
		};

		for await (const line of readLines(res, token)) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const data = trimmed.slice(5).trim();
			if (!data) continue;
			if (data === "[DONE]") break;

			let parsed: SSEChunk;
			try {
				parsed = JSON.parse(data);
			} catch {
				continue;
			}

			const choice = parsed.choices?.[0];
			if (!choice) continue;
			const delta = choice.delta;

			// Text content
			if (delta?.content) {
				progress.report(new vscode.LanguageModelTextPart(delta.content));
			}

			// Accumulate tool call deltas by index
			if (delta?.tool_calls) {
				for (const tc of delta.tool_calls) {
					const idx = tc.index ?? 0;
					let pending = pendingToolCalls.get(idx);
					if (!pending) {
						pending = {
							id: tc.id ?? "",
							name: tc.function?.name ?? "",
							arguments: "",
						};
						pendingToolCalls.set(idx, pending);
					}
					if (tc.id) pending.id = tc.id;
					if (tc.function?.name) pending.name = tc.function.name;
					if (tc.function?.arguments)
						pending.arguments += tc.function.arguments;
				}
			}

			// Emit accumulated tool calls once the choice finishes
			if (choice.finish_reason) flushToolCalls();
		}

		// Some backends end the stream without a finish_reason
		flushToolCalls();
	}

	// ── Token counting ───────────────────────────────────────────────

	async provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		const content =
			typeof text === "string"
				? text
				: text.content
						.map((p: unknown) =>
							typeof p === "string"
								? p
								: ((p as { value?: string }).value ?? ""),
						)
						.join("");
		return Math.ceil(content.length / 4);
	}
}

// ── Message conversion ───────────────────────────────────────────────

type ApiContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } };

interface ApiMessage {
	role: "system" | "user" | "assistant" | "tool";
	content?: string | ApiContentPart[];
	tool_calls?: Array<{
		id: string;
		type: "function";
		function: { name: string; arguments: string };
	}>;
	tool_call_id?: string;
}

function convertMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
): ApiMessage[] {
	const result: ApiMessage[] = [];

	for (const msg of messages) {
		const role =
			msg.role === vscode.LanguageModelChatMessageRole.User
				? "user"
				: "assistant";

		const parts: ApiContentPart[] = [];
		const toolCalls: NonNullable<ApiMessage["tool_calls"]> = [];

		for (const part of msg.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				parts.push({ type: "text", text: part.value });
			} else if (
				part instanceof vscode.LanguageModelDataPart &&
				part.mimeType.startsWith("image/")
			) {
				const b64 = Buffer.from(part.data).toString("base64");
				parts.push({
					type: "image_url",
					image_url: { url: `data:${part.mimeType};base64,${b64}` },
				});
			} else if (part instanceof vscode.LanguageModelToolResultPart) {
				// Tool results must directly follow the assistant tool_calls turn
				result.push({
					role: "tool",
					tool_call_id: part.callId,
					content: part.content.map(partText).join(""),
				});
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				toolCalls.push({
					id: part.callId,
					type: "function",
					function: {
						name: part.name,
						arguments: JSON.stringify(part.input),
					},
				});
			}
		}

		if (parts.length === 0 && toolCalls.length === 0) continue;

		const apiMsg: ApiMessage = { role };
		if (parts.some((p) => p.type === "image_url")) {
			apiMsg.content = parts;
		} else if (parts.length > 0) {
			apiMsg.content = parts
				.map((p) => (p.type === "text" ? p.text : ""))
				.join("");
		}
		if (toolCalls.length > 0) apiMsg.tool_calls = toolCalls;
		result.push(apiMsg);
	}

	return result;
}

function partText(p: unknown): string {
	if (p instanceof vscode.LanguageModelTextPart) return p.value;
	if (
		p instanceof vscode.LanguageModelDataPart &&
		(p.mimeType.startsWith("text/") || p.mimeType.includes("json"))
	) {
		return Buffer.from(p.data).toString("utf8");
	}
	return (p as { value?: string })?.value ?? "";
}

// ── HTTP helpers ─────────────────────────────────────────────────────

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(`${status} ${message}`);
	}
}

function readBody(res: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let data = "";
		res.setEncoding("utf8");
		res.on("data", (chunk: string) => (data += chunk));
		res.on("end", () => resolve(data));
		res.on("error", reject);
	});
}

function request(
	url: string,
	init: { method: string; headers?: http.OutgoingHttpHeaders; body?: string },
	token?: vscode.CancellationToken,
): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const req = https.request(url, init, async (res) => {
			const status = res.statusCode ?? 0;
			if (status < 400) return resolve(res);
			const raw = await readBody(res).catch(() => "");
			let detail = raw;
			try {
				const parsed = JSON.parse(raw);
				detail = parsed.error?.message ?? parsed.error ?? raw;
			} catch {
				// use raw body
			}
			reject(new HttpError(status, String(detail)));
		});
		req.on("error", reject);
		const sub = token?.onCancellationRequested(() => {
			req.destroy();
			reject(new Error("Cancelled"));
		});
		req.on("close", () => sub?.dispose());
		if (init.body) req.write(init.body);
		req.end();
	});
}

async function httpGet(
	url: string,
	token: vscode.CancellationToken,
): Promise<string> {
	return readBody(await request(url, { method: "GET" }, token));
}

async function httpGetAuth(url: string, apiKey: string): Promise<string> {
	return readBody(
		await request(url, {
			method: "GET",
			headers: { Authorization: `Bearer ${apiKey}` },
		}),
	);
}

function httpPostStream(
	url: string,
	body: string,
	apiKey: string,
	token: vscode.CancellationToken,
): Promise<http.IncomingMessage> {
	return request(
		url,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				Authorization: `Bearer ${apiKey}`,
				"Content-Length": Buffer.byteLength(body),
			},
			body,
		},
		token,
	);
}

async function* readLines(
	res: http.IncomingMessage,
	token: vscode.CancellationToken,
): AsyncGenerator<string> {
	const sub = token.onCancellationRequested(() => res.destroy());
	try {
		res.setEncoding("utf8");
		let buffer = "";
		for await (const chunk of res) {
			buffer += chunk;
			const parts = buffer.split("\n");
			buffer = parts.pop() ?? "";
			yield* parts;
		}
		if (buffer.trim()) yield buffer;
	} catch (err) {
		if (!token.isCancellationRequested) throw err;
	} finally {
		sub.dispose();
		res.destroy();
	}
}

// ── SSE types ────────────────────────────────────────────────────────

interface SSEChunk {
	choices?: Array<{
		delta?: {
			content?: string;
			tool_calls?: Array<{
				index?: number;
				id?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
		finish_reason?: string;
	}>;
}

// ── Utilities ────────────────────────────────────────────────────────

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
	return String(n);
}
