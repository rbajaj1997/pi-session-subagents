import type { Component, OverlayHandle, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

type OverlayDispatch = {
	hit: boolean;
	result?: TuiMouseEventResult & {
		target: { component: Component; originX: number; originY: number; width: number; height: number };
	};
};
type Dismissal = { handle: OverlayHandle; close: () => void };
// Pi's TUI proxy forwards symbol values unchanged but wraps functions on every read, so state lives under a symbol.
const STATE = Symbol.for("pi-session-subagents.outside-click");
type PatchedTui = {
	[STATE]?: Set<Dismissal>;
	dispatchMouseToOverlay?: (event: TuiMouseEvent) => OverlayDispatch;
};

/**
 * Closes an overlay on a left click outside it. Pi 1.5.2 routes fullscreen mouse input to overlays before
 * extension input listeners run, so this wraps its private overlay dispatch once per renderer.
 */
export function dismissOnOutsideClick(tui: TUI, handle: OverlayHandle, close: () => void): () => void {
	const router = tui as unknown as PatchedTui;
	const original = router.dispatchMouseToOverlay;
	if (tui.mode !== "fullscreen" || typeof original !== "function") return () => {};

	let dismissals = router[STATE];
	if (!dismissals) {
		const active = new Set<Dismissal>();
		dismissals = active;
		router[STATE] = active;
		router.dispatchMouseToOverlay = (event) => claimOutsidePress(event, active) ?? original.call(tui, event);
	}
	const dismissal = { handle, close };
	dismissals.add(dismissal);
	return () => dismissals.delete(dismissal);
}

function claimOutsidePress(event: TuiMouseEvent, active: Set<Dismissal>): OverlayDispatch | undefined {
	if (event.type !== "press" || event.button !== "left") return undefined;
	const dismissal = [...active].find(({ handle }) => handle.isFocused());
	const bounds = dismissal?.handle.getBounds();
	if (!dismissal || !bounds) return undefined;
	const inside =
		event.screenX >= bounds.col &&
		event.screenX < bounds.col + bounds.width &&
		event.screenY >= bounds.row &&
		event.screenY < bounds.row + bounds.height;
	if (inside) return undefined;
	// Claim the whole gesture. Pi sends click only after a release without a drag.
	const component: Component = {
		render: () => [],
		invalidate: () => {},
		handleMouse: (next) => {
			if (next.type === "click" && active.has(dismissal) && dismissal.handle.isFocused()) dismissal.close();
			return { handled: true };
		},
	};
	return {
		hit: true,
		result: {
			handled: true,
			target: {
				component,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		},
	};
}
