import http from "http";
import https from "https";
import * as vscode from "vscode";

const HYPER_BASE_URL = "https://hyper.charm.land/v1";

interface HyperModel {
	id: string;
	display_name: string;
	context_window: number;
	max_output_tokens: number;
	supports_attachments: boolean;
	supports_reasoning: boolean;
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
							imageInput: m.supports_attachments,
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
		let lines: string[];
		try {
			lines = await httpPostStream(
				`${HYPER_BASE_URL}/chat/completions`,
				body,
				apiKey,
				token,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("401") || msg.includes("authentication")) {
				await this.clearApiKey();
				const newKey = await this.ensureApiKey();
				if (!newKey) {
					throw new vscode.LanguageModelError(
						"Authentication failed. [Set API Key](command:hyper.manageSettings)",
					);
				}
				lines = await httpPostStream(
					`${HYPER_BASE_URL}/chat/completions`,
					body,
					newKey,
					token,
				);
			} else if (msg.includes("402")) {
				throw new vscode.LanguageModelError(
					"Insufficient Hypercredits. [Top up](https://hyper.charm.land)",
				);
			} else if (msg.includes("429")) {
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

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed?.startsWith("data:")) continue;
			const data = trimmed.slice(5).trim();
			if (!data || data === "[DONE]") break;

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

			// Emit complete tool calls on finish_reason
			if (
				choice.finish_reason === "tool_calls" ||
				choice.finish_reason === "stop"
			) {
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
			}
		}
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

interface ApiMessage {
	role: "system" | "user" | "assistant" | "tool";
	content?: string;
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

		const textParts: string[] = [];
		const toolResults: Array<{ id: string; content: string }> = [];
		const toolCalls: Array<{
			id: string;
			type: "function";
			function: { name: string; arguments: string };
		}> = [];

		for (const part of msg.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				textParts.push(part.value);
			} else if (part instanceof vscode.LanguageModelToolResultPart) {
				toolResults.push({
					id: part.callId,
					content:
						part.content
							?.map((c: unknown) =>
								typeof c === "string"
									? c
									: ((c as { value?: string }).value ?? ""),
							)
							.join("") ?? "",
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

		for (const tr of toolResults) {
			result.push({ role: "tool", content: tr.content, tool_call_id: tr.id });
		}

		const apiMsg: ApiMessage = {
			role,
			content: textParts.join("") || undefined,
		};
		if (toolCalls.length > 0) apiMsg.tool_calls = toolCalls;
		result.push(apiMsg);
	}

	return result;
}

// ── HTTP helpers ─────────────────────────────────────────────────────

function httpGet(
	url: string,
	token: vscode.CancellationToken,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, (res: http.IncomingMessage) => {
			let data = "";
			res.on("data", (chunk: Buffer | string) => (data += String(chunk)));
			res.on("end", () => resolve(data));
			res.on("error", reject);
		});
		req.on("error", reject);
		token.onCancellationRequested(() => {
			req.destroy();
			reject(new Error("Cancelled"));
		});
	});
}

function httpGetAuth(url: string, apiKey: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url);
		const req = https.request(
			{
				hostname: parsed.hostname,
				port: parsed.port,
				path: parsed.pathname,
				method: "GET",
				headers: { Authorization: `Bearer ${apiKey}` },
			},
			(res: http.IncomingMessage) => {
				let data = "";
				res.on("data", (chunk: Buffer | string) => (data += String(chunk)));
				res.on("end", () => {
					if ((res.statusCode ?? 0) >= 400) {
						reject(new Error(`${res.statusCode}: ${data}`));
					} else {
						resolve(data);
					}
				});
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

async function httpPostStream(
	url: string,
	body: string,
	apiKey: string,
	token: vscode.CancellationToken,
): Promise<string[]> {
	const parsed = new URL(url);
	const transport = parsed.protocol === "https:" ? https : http;

	const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
		const req = transport.request(
			{
				hostname: parsed.hostname,
				port: parsed.port,
				path: parsed.pathname,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
					"Content-Length": Buffer.byteLength(body),
				},
			},
			(res: http.IncomingMessage) => {
				if ((res.statusCode ?? 0) >= 400) {
					let errBody = "";
					res.on("data", (c: Buffer | string) => (errBody += String(c)));
					res.on("end", () => {
						let detail = errBody;
						try {
							const parsed = JSON.parse(errBody);
							detail = parsed.error?.message ?? parsed.error ?? errBody;
						} catch {
							// use raw body
						}
						reject(new Error(`${res.statusCode} ${detail}`));
					});
					return;
				}
				resolve(res);
			},
		);
		req.on("error", reject);
		token.onCancellationRequested(() => {
			req.destroy();
			reject(new Error("Cancelled"));
		});
		req.write(body);
		req.end();
	});

	const lines: string[] = [];
	let buffer = "";
	for await (const chunk of stream) {
		buffer += String(chunk);
		const parts = buffer.split("\n");
		buffer = parts.pop() ?? "";
		lines.push(...parts);
	}
	if (buffer.trim()) lines.push(buffer);
	return lines;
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
