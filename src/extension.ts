import * as vscode from "vscode";
import { HyperChatProvider } from "./provider";

let provider: HyperChatProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
	provider = new HyperChatProvider(context.secrets);

	context.subscriptions.push(
		vscode.lm.registerLanguageModelChatProvider("hyper", provider),

		vscode.commands.registerCommand("hyper.manageSettings", async () => {
			const hasKey = await provider?.hasApiKey();

			const statusLabel = hasKey
				? "✓ API key configured"
				: "✗ No API key configured";

			const items: vscode.QuickPickItem[] = [
				{ label: statusLabel, kind: vscode.QuickPickItemKind.Separator },
				{
					label: "$(key) Set API Key",
					description: "Enter or update your Charm Hyper API key",
				},
				{
					label: "$(link-external) Open Dashboard",
					description: "View usage, models, and billing at hyper.charm.land",
				},
			];

			if (hasKey) {
				items.push({
					label: "$(trash) Clear API Key",
					description: "Remove stored API key",
				});
			}

			const action = await vscode.window.showQuickPick(items, {
				placeHolder: "Charm Hyper Settings",
			});

			if (action?.label.includes("Set API Key")) {
				const key = await provider?.promptForApiKey();
				if (!key && !hasKey) {
					vscode.window.showWarningMessage(
						"No API key set. Charm Hyper models won't work until you add one.",
					);
				}
			} else if (action?.label.includes("Open Dashboard")) {
				await vscode.env.openExternal(
					vscode.Uri.parse("https://hyper.charm.land"),
				);
			} else if (action?.label.includes("Clear API Key")) {
				await provider?.clearApiKey();
				vscode.window.showInformationMessage("Charm Hyper API key cleared.");
			}
		}),

		provider,
	);

	// Show welcome walkthrough on first activation
	const hasSeenWelcome = context.globalState.get<boolean>("hyper.hasSeenWelcome");
	if (!hasSeenWelcome) {
		void vscode.commands.executeCommand(
			"workbench.action.openWalkthrough",
			"charmbracelet.hyper-vscode#hyperGettingStarted",
			false,
		);
		void context.globalState.update("hyper.hasSeenWelcome", true);
	}
}

export function deactivate(): void {
	provider = undefined;
}
