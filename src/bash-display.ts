import { Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { registerCleanup, registerTimer } from "./disposable.js";

const BASH_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const BASH_SPINNER_INTERVAL_MS = 200;
const BASH_SPINNER_STATE_KEY = "__piToolDisplayBashSpinner";
const BASH_SPINNER_TOOL_CALL_ID_KEY = "__piToolDisplayBashSpinnerToolCallId";

interface BashCallArgs {
	command?: string;
	commandPrefix?: string;
	shellPath?: string;
	timeout?: number;
}

interface BashCallRenderTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

interface BashSpinnerState {
	frameIndex: number;
	startedAt?: number;
	timer?: ReturnType<typeof setInterval>;
}

interface BashSpinnerStateCarrier {
	[BASH_SPINNER_STATE_KEY]?: BashSpinnerState;
	[BASH_SPINNER_TOOL_CALL_ID_KEY]?: string;
}

interface BashCallRenderContextLike {
	executionStarted: boolean;
	expanded?: boolean;
	isPartial: boolean;
	invalidate?: () => void;
	lastComponent?: unknown;
	state?: unknown;
	toolCallId?: string;
}

const spinnerStatesByToolCallId = new Map<string, BashSpinnerState>();
let nextSyntheticToolCallId = 0;

function toStateCarrier(value: unknown): BashSpinnerStateCarrier | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	return value as BashSpinnerStateCarrier;
}

function getSyntheticToolCallId(carrier: BashSpinnerStateCarrier | undefined): string | undefined {
	if (!carrier) {
		return undefined;
	}

	if (!carrier[BASH_SPINNER_TOOL_CALL_ID_KEY]) {
		carrier[BASH_SPINNER_TOOL_CALL_ID_KEY] = `state:${++nextSyntheticToolCallId}`;
	}
	return carrier[BASH_SPINNER_TOOL_CALL_ID_KEY];
}

function getToolCallId(context: BashCallRenderContextLike): string | undefined {
	if (typeof context.toolCallId === "string" && context.toolCallId.trim().length > 0) {
		return context.toolCallId;
	}
	return getSyntheticToolCallId(toStateCarrier(context.state));
}

function getOrCreateSpinnerState(
	toolCallId: string | undefined,
	carrier: BashSpinnerStateCarrier | undefined,
): BashSpinnerState | undefined {
	if (!toolCallId) {
		return undefined;
	}

	let state = spinnerStatesByToolCallId.get(toolCallId);
	if (!state) {
		state = { frameIndex: 0 };
		spinnerStatesByToolCallId.set(toolCallId, state);
	}
	if (carrier) {
		carrier[BASH_SPINNER_STATE_KEY] = state;
	}
	return state;
}

function stopSpinner(toolCallId: string | undefined, state: BashSpinnerState | undefined): void {
	if (!state) {
		return;
	}

	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	state.frameIndex = 0;
	state.startedAt = undefined;
	if (toolCallId) {
		spinnerStatesByToolCallId.delete(toolCallId);
	}
}

function formatElapsed(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
	if (totalSeconds < 60) {
		return `${totalSeconds}s`;
	}

	const totalMinutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (totalMinutes < 60) {
		return `${totalMinutes}m ${seconds}s`;
	}

	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return `${hours}h ${minutes}m`;
}

function isDefaultShellPath(shellPath: string): boolean {
	const normalized = shellPath.trim().replace(/\\/g, "/").toLowerCase();
	const basename = normalized.split("/").pop() || normalized;
	return basename === "bash" || basename === "cmd.exe";
}

function buildCommandDisplay(args: BashCallArgs): string {
	const command =
		typeof args.command === "string" && args.command.trim().length > 0
			? args.command
			: "...";
	const prefix =
		typeof args.commandPrefix === "string" && args.commandPrefix.trim().length > 0
			? args.commandPrefix.trim()
			: "";
	return prefix ? `${prefix} ${command}` : command;
}

interface BashCallTextParts {
	head: string;
	suffix: string;
}

function buildBashCallParts(
	args: BashCallArgs,
	theme: BashCallRenderTheme,
	spinnerFrame?: string,
	elapsedMs?: number,
): BashCallTextParts {
	const commandDisplay = buildCommandDisplay(args);
	const shellSuffix =
		typeof args.shellPath === "string" &&
		args.shellPath.trim().length > 0 &&
		!isDefaultShellPath(args.shellPath)
			? theme.fg("muted", ` [shell: ${args.shellPath}]`)
			: "";
	const timeoutSuffix = args.timeout
		? theme.fg("muted", ` (timeout ${args.timeout}s)`)
		: "";
	const spinnerPrefix = spinnerFrame ? `${theme.fg("warning", `${spinnerFrame} `)}` : "";
	const elapsedSuffix =
		spinnerFrame && elapsedMs !== undefined
			? theme.fg("muted", ` · ${formatElapsed(elapsedMs)}`)
			: "";

	// Bold and colour each line on its own so the styling survives line wrapping and truncation.
	const styledCommand = commandDisplay
		.split("\n")
		.map((line) => theme.fg("text", theme.bold(line)))
		.join("\n");

	return {
		head: `${spinnerPrefix}${theme.fg("toolTitle", theme.bold("$"))} ${styledCommand}`,
		suffix: `${shellSuffix}${timeoutSuffix}${elapsedSuffix}`,
	};
}

/**
 * Text component for the bash call line that can cap the number of rendered
 * lines. Long or multi-line commands (heredocs, chained scripts) are cut to
 * `maxLines` rendered rows, followed by a muted `… +N lines` row that keeps the
 * shell, timeout and elapsed suffixes visible.
 */
export class BashCallText extends Text {
	private parts: BashCallTextParts = { head: "", suffix: "" };
	private maxLines = 0;
	private overflowLabel: (hidden: number) => string = (hidden) => `… +${hidden} lines`;
	private cacheKey?: string;
	private cachedRender?: string[];

	setParts(parts: BashCallTextParts, maxLines: number, overflowLabel: (hidden: number) => string): void {
		this.parts = parts;
		this.maxLines = Math.max(0, Math.floor(maxLines));
		this.overflowLabel = overflowLabel;
		this.setText(`${parts.head}${parts.suffix}`);
	}

	/** Replace the text while keeping the current line cap (used by the spinner timer). */
	updateParts(parts: BashCallTextParts): void {
		this.setParts(parts, this.maxLines, this.overflowLabel);
	}

	override invalidate(): void {
		super.invalidate();
		this.cacheKey = undefined;
		this.cachedRender = undefined;
	}

	override render(width: number): string[] {
		if (this.maxLines <= 0) {
			return super.render(width);
		}

		const key = `${width}\u0000${this.maxLines}\u0000${this.parts.head}\u0000${this.parts.suffix}`;
		if (this.cacheKey === key && this.cachedRender) {
			return this.cachedRender;
		}

		const contentWidth = Math.max(1, width);
		const headLines = wrapTextWithAnsi(this.parts.head.replace(/\t/g, "   "), contentWidth);
		let lines: string[];
		if (headLines.length <= this.maxLines) {
			lines = super.render(width);
		} else {
			const hidden = headLines.length - this.maxLines;
			const overflow = wrapTextWithAnsi(`${this.overflowLabel(hidden)}${this.parts.suffix}`, contentWidth);
			lines = [...headLines.slice(0, this.maxLines), ...overflow].map((line) => {
				const padding = Math.max(0, width - visibleWidth(line));
				return line + " ".repeat(padding);
			});
		}

		this.cacheKey = key;
		this.cachedRender = lines;
		return lines;
	}
}

export interface BashCallRenderOptions {
	/** Max rendered lines for the command while the row is collapsed. 0 disables the cap. */
	maxCommandLines?: number;
}

export function renderBashCall(
	args: BashCallArgs,
	theme: BashCallRenderTheme,
	context: BashCallRenderContextLike,
	options: BashCallRenderOptions = {},
): Text {
	const text = context.lastComponent instanceof BashCallText ? context.lastComponent : new BashCallText("", 0, 0);
	const carrier = toStateCarrier(context.state);
	const toolCallId = getToolCallId(context);
	const spinnerState = getOrCreateSpinnerState(toolCallId, carrier);
	const shouldSpin = context.executionStarted && context.isPartial;
	const maxLines = context.expanded ? 0 : (options.maxCommandLines ?? 0);
	const overflowLabel = (hidden: number): string =>
		theme.fg("muted", `… +${hidden} ${hidden === 1 ? "line" : "lines"}`);
	const update = (spinnerFrame?: string, elapsedMs?: number): void => {
		text.setParts(buildBashCallParts(args, theme, spinnerFrame, elapsedMs), maxLines, overflowLabel);
	};

	if (!shouldSpin) {
		stopSpinner(toolCallId, spinnerState);
		update();
		return text;
	}

	if (spinnerState) {
		spinnerState.startedAt ??= Date.now();
		if (!spinnerState.timer && typeof context.invalidate === "function") {
			const timer = setInterval(() => {
				spinnerState.frameIndex = (spinnerState.frameIndex + 1) % BASH_SPINNER_FRAMES.length;
				text.updateParts(
					buildBashCallParts(
						args,
						theme,
						BASH_SPINNER_FRAMES[spinnerState.frameIndex],
						Date.now() - (spinnerState.startedAt ?? Date.now()),
					),
				);
				context.invalidate?.();
			}, BASH_SPINNER_INTERVAL_MS);
			spinnerState.timer = timer;
			registerTimer(timer);
			registerCleanup(() => {
				if (spinnerStatesByToolCallId.get(toolCallId || "") === spinnerState) {
					stopSpinner(toolCallId, spinnerState);
				}
			});
		}
	}

	const spinnerFrame = spinnerState ? BASH_SPINNER_FRAMES[spinnerState.frameIndex] : undefined;
	const elapsedMs = spinnerState?.startedAt !== undefined
		? Date.now() - spinnerState.startedAt
		: undefined;
	update(spinnerFrame, elapsedMs);
	return text;
}
