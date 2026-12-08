"use client";

/**
 * FrankenTerminal — Embeddable React component wrapping the FrankenTUI
 * WASM terminal (WebGPU renderer + showcase runner).
 *
 * Usage:
 *   <FrankenTerminal height={500} initialScreen={3} />
 *   <FrankenTerminal width="100%" height="60vh" autoFocus />
 *   <FrankenTerminal width={400} height={300} captureKeys={false} showStatus={false} />
 *
 * Created as part of bd-11i.3.
 */

import {
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  type FrankenTermWebInstance,
  loadFont,
  loadTextAssets,
  loadWasmModules,
  parseAccessibilityUpdate,
  resolveBrowserLocale,
  type ShowcaseRunnerInstance,
} from "@/lib/wasm-loader";
import {
  browserStorage,
  PanePointerRouter,
  restoreWorkspace,
  WorkspaceSaver,
} from "@/lib/pane-workspace";
import type {
  FrankenTerminalHandle,
  FrankenTerminalProps,
  FrankenTerminalState,
} from "./franken-terminal.types";

/** Separate from /web's "ftui-pane-workspace-v1": an embed must not overwrite the full demo's layout. */
const DEFAULT_WORKSPACE_KEY = "ftui-pane-workspace-react-v1";

// ---------------------------------------------------------------------------
// Default loading/error/fallback UI
// ---------------------------------------------------------------------------

function DefaultLoading({ status }: { status: string }) {
  return (
    <div className="flex flex-col items-center justify-center h-full w-full bg-[#0a0a0a] text-slate-400 font-mono text-sm gap-3">
      <div className="h-1 w-48 bg-white/10 rounded-full overflow-hidden">
        <div className="h-full bg-green-500 rounded-full animate-pulse w-2/3" />
      </div>
      <span>{status}</span>
    </div>
  );
}

function DefaultError({ error }: { error: Error }) {
  return (
    <div className="flex flex-col items-center justify-center h-full w-full bg-[#0a0a0a] text-red-400 font-mono text-sm p-8 text-center gap-4">
      <div className="text-lg font-bold">Failed to load terminal</div>
      <div className="text-slate-500 max-w-md">{error.message}</div>
    </div>
  );
}

function DefaultFallback() {
  return (
    <div className="flex flex-col items-center justify-center h-full w-full bg-[#0a0a0a] text-slate-300 font-sans text-center p-8 gap-4">
      <div className="text-xl font-bold text-green-500">FrankenTUI Live Demo</div>
      <div className="text-slate-400">
        Unable to initialize the terminal renderer in this browser.
      </div>
      <div className="text-sm text-slate-500">
        Try Chrome, Edge, Safari, or Firefox on a recent OS version.
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const FrankenTerminal = forwardRef<FrankenTerminalHandle, FrankenTerminalProps>(
  function FrankenTerminal(props, ref) {
    const {
      width = "100%",
      height = "400px",
      className,
      initialCols,
      initialRows,
      cellWidth = 8,
      cellHeight = 16,
      zoom: initialZoom = 1.0,
      autoFocus = false,
      captureKeys = true,
      showStatus = true,
      loadTextAssets: shouldLoadTextAssets = true,
      workspaceStorageKey = DEFAULT_WORKSPACE_KEY,
      onReady,
      onError,
      onResize,
      onFrame,
      loadingComponent,
      errorComponent,
      fallbackComponent,
    } = props;

    // ── State ──────────────────────────────────────────────────────────
    const [state, setState] = useState<FrankenTerminalState>("checking-webgpu");
    const [statusText, setStatusText] = useState("Checking WebGPU...");
    const [error, setError] = useState<Error | null>(null);
    const [dimensions, setDimensions] = useState<{ cols: number; rows: number } | null>(null);

    // ── Refs ───────────────────────────────────────────────────────────
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const a11yMirrorRef = useRef<HTMLDivElement>(null);
    const a11yPoliteRef = useRef<HTMLDivElement>(null);
    const a11yAssertiveRef = useRef<HTMLDivElement>(null);
    const termRef = useRef<FrankenTermWebInstance | null>(null);
    const runnerRef = useRef<ShowcaseRunnerInstance | null>(null);
    const rafRef = useRef<number>(0);
    const lastTsRef = useRef(0);
    const totalFramesRef = useRef(0);
    const runningRef = useRef(false);
    const mountedRef = useRef(false);
    const resizeObserverRef = useRef<ResizeObserver | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const userZoomRef = useRef(initialZoom);
    const applyZoomRef = useRef<(() => void) | null>(null);

    // ── Cleanup function ───────────────────────────────────────────────
    const cleanup = useCallback(() => {
      runningRef.current = false;
      lastTsRef.current = 0;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      applyZoomRef.current = null;
      try {
        runnerRef.current?.destroy();
      } catch {
        /* already freed */
      }
      try {
        termRef.current?.destroy();
      } catch {
        /* already freed */
      }
      runnerRef.current = null;
      termRef.current = null;
      if (a11yMirrorRef.current) a11yMirrorRef.current.textContent = "";
      if (a11yPoliteRef.current) a11yPoliteRef.current.textContent = "";
      if (a11yAssertiveRef.current) a11yAssertiveRef.current.textContent = "";
    }, []);

    // ── Imperative handle ──────────────────────────────────────────────
    useImperativeHandle(
      ref,
      () => ({
        goToScreen(screen: number) {
          const runner = runnerRef.current;
          if (!runner) return;
          // Select directly. The previous digit-key / repeated-Tab approach
          // landed one screen late from screen 11 on, because Tab advances from
          // the guided tour's active screen rather than from current_screen.
          if (runner.gotoScreen) {
            runner.gotoScreen(screen - 1);
            return;
          }
          // Bundle predates gotoScreen: fall back to the digit keys, which were
          // correct for the first ten screens.
          const screenIdx = screen - 1;
          if (screenIdx < 10) {
            const key = screenIdx === 9 ? "0" : String(screenIdx + 1);
            runner.pushEncodedInput(
              JSON.stringify({
                kind: "key",
                phase: "down",
                key,
                code: `Digit${key}`,
                mods: 0,
                repeat: false,
              }),
            );
          }
        },
        sendInput(event) {
          termRef.current?.input(event);
        },
        getGeometry() {
          return dimensions ?? { cols: 80, rows: 24 };
        },
        getCanvas() {
          return canvasRef.current;
        },
        setZoom(zoom: number) {
          userZoomRef.current = zoom;
          if (applyZoomRef.current) {
            applyZoomRef.current();
          } else {
            termRef.current?.setZoom(zoom);
          }
        },
        forceRender() {
          termRef.current?.render();
        },
        destroy() {
          cleanup();
        },
      }),
      [dimensions, cleanup],
    );

    // ── Main initialization effect ─────────────────────────────────────
    useEffect(() => {
      // Strict mode guard: prevent double-init
      if (mountedRef.current) return;
      mountedRef.current = true;

      let cancelled = false;

      async function init() {
        // Note: WebGPU check removed — the WASM renderer has a WebGL/Canvas2D
        // fallback path and works on browsers without WebGPU (e.g. Safari/iOS).

        try {
          // 2. Load font
          setState("loading-font");
          setStatusText("Loading fonts...");
          await loadFont();
          if (cancelled) return;

          // 3. Load WASM modules
          setState("loading-wasm");
          setStatusText("Loading WASM modules...");
          const { FrankenTermWeb, ShowcaseRunner } = await loadWasmModules();
          if (cancelled) return;

          // 4. Initialize terminal
          setState("initializing");
          setStatusText("Initializing WebGPU terminal...");

          const canvas = canvasRef.current;
          const container = containerRef.current;
          if (!canvas || !container) {
            throw new Error("Canvas or container element not found");
          }

          const term = new FrankenTermWeb();
          termRef.current = term;

          const dpr = window.devicePixelRatio || 1.0;
          const initCols = initialCols ?? 80;
          const initRows = initialRows ?? 24;

          await term.init(canvas, {
            cols: initCols,
            rows: initRows,
            cellWidth,
            cellHeight,
            dpr,
            focused: autoFocus,
          });
          if (cancelled) return;

          // 5. Apply initial zoom before fitToContainer
          if (userZoomRef.current !== 1.0 && typeof term.setZoom === "function") {
            term.setZoom(userZoomRef.current);
          }

          // 6. Fit to container
          const geo = term.fitToContainer(container.clientWidth, container.clientHeight, dpr);
          let currentCols = geo.cols;
          let currentRows = geo.rows;
          setDimensions({ cols: currentCols, rows: currentRows });

          // 7. Create showcase runner
          const runner = new ShowcaseRunner(currentCols, currentRows);
          runnerRef.current = runner;

          // Configure component-scoped accessibility, preferences, and browser locale
          // BEFORE init() so the first frame's ARIA tree and RTL/locale direction match.
          // Explicit setAccessibilityEnabled(true) also selects manual delivery on
          // wrapped runners so multiple <FrankenTerminal /> instances never collide on
          // a global #a11y-proxy element.
          try {
            runner.setAccessibilityEnabled?.(true);
          } catch {
            /* optional */
          }
          const initialLocale = resolveBrowserLocale(
            typeof navigator !== "undefined" ? navigator.language : null,
            typeof document !== "undefined" ? document.documentElement?.lang : null,
          );
          if (initialLocale) {
            try {
              runner.setLocale?.(initialLocale);
            } catch {
              /* optional */
            }
          }
          // Sync initial host media-query preferences before runner.init() so
          // the very first rendered frame reflects reduced-motion/high-contrast.
          // (Live change subscriptions are managed inside the wrapped runner's
          // `init()` so we avoid registering duplicate matchMedia listeners.)
          if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
            try {
              runner.setAccessibilityPreferences?.(
                Boolean(window.matchMedia("(prefers-reduced-motion: reduce)")?.matches),
                Boolean(window.matchMedia("(prefers-contrast: more)")?.matches),
                Boolean(window.matchMedia("(forced-colors: active)")?.matches),
              );
            } catch {
              /* optional */
            }
          }

          const MAX_LIVE_ENTRIES = 16;
          function appendLiveAnnouncement(region: HTMLDivElement | null, text: string) {
            if (!region) return;
            const doc = region.ownerDocument;
            if (!doc) return;
            const entry = doc.createElement("p");
            entry.textContent = text;
            region.appendChild(entry);
            while (region.childNodes.length > MAX_LIVE_ENTRIES && region.firstChild) {
              region.removeChild(region.firstChild);
            }
          }

          let lastMirrorSignature = "";
          function syncAccessibility(r: ShowcaseRunnerInstance) {
            if (typeof r.takeAccessibilityUpdateJson !== "function") return;
            try {
              const update = parseAccessibilityUpdate(r.takeAccessibilityUpdateJson());
              if (!update || update.enabled === false) return;

              const mirrorEl = a11yMirrorRef.current;
              if (mirrorEl) {
                const mirrorText = update.lines.join("\n");
                if (mirrorText !== lastMirrorSignature) {
                  lastMirrorSignature = mirrorText;
                  mirrorEl.textContent = mirrorText;
                }
              }

              if (
                update.announcements.length > 0 &&
                !(typeof document !== "undefined" && document.hidden)
              ) {
                const politeLines: string[] = [];
                const assertiveLines: string[] = [];
                for (const item of update.announcements) {
                  const text = typeof item.text === "string" ? item.text.trim() : "";
                  if (!text) continue;
                  if (item.urgency === "assertive") {
                    assertiveLines.push(text);
                  } else {
                    politeLines.push(text);
                  }
                }
                if (politeLines.length > 0) {
                  appendLiveAnnouncement(a11yPoliteRef.current, politeLines.join(". "));
                }
                if (assertiveLines.length > 0) {
                  appendLiveAnnouncement(a11yAssertiveRef.current, assertiveLines.join(". "));
                }
              }
            } catch {
              // Accessibility bridge errors must never kill the render loop.
            }
          }

          runner.init();
          syncAccessibility(runner);

          // 7b. Restore the saved pane layout, then keep saving it as it changes.
          const workspaceStorage = workspaceStorageKey === null ? null : browserStorage();
          const workspaceKey = workspaceStorageKey ?? "";
          restoreWorkspace(runner, workspaceStorage, workspaceKey);
          const workspaceSaver = new WorkspaceSaver(runner, workspaceStorage, workspaceKey);
          // Mouse drags on splitters go through the pane API too, which is
          // what makes the layout a workspace the saver can persist.
          const paneRouter = new PanePointerRouter(runner);

          // 8. Apply initial patches and render first frame
          const initPatches = runner.takeFlatPatches();
          if (initPatches.cells.length > 0) {
            term.applyPatchBatchFlat(initPatches.spans, initPatches.cells);
          }
          term.render();

          // 9. Load text assets in background (non-blocking)
          if (shouldLoadTextAssets) {
            loadTextAssets().then((assets) => {
              if (cancelled || !assets || !runnerRef.current) return;
              try {
                runnerRef.current.setShakespeareText(assets.shakespeare);
                runnerRef.current.setSqliteSource(assets.sqlite);
              } catch (e) {
                console.warn("[FrankenTerminal] Failed to inject text assets", e);
              }
            });
          }

          // 10. Helper: apply zoom with container refit
          function applyZoom() {
            const t = termRef.current;
            const r = runnerRef.current;
            const c = containerRef.current;
            if (!t || !r || !c) return;
            const z = userZoomRef.current;
            if (typeof t.setZoom === "function") {
              t.setZoom(z);
            }
            const newDpr = window.devicePixelRatio || 1.0;
            const newGeo = t.fitToContainer(c.clientWidth, c.clientHeight, newDpr);
            if (newGeo.cols !== currentCols || newGeo.rows !== currentRows) {
              currentCols = newGeo.cols;
              currentRows = newGeo.rows;
              r.resize(currentCols, currentRows);
              setDimensions({ cols: currentCols, rows: currentRows });
              onResize?.(currentCols, currentRows);
            }
            if (Math.abs(z - 1.0) > 0.01) {
              setStatusText(
                `${currentCols}\u00d7${currentRows} \u2014 zoom ${Math.round(z * 100)}%`,
              );
            } else {
              setStatusText(`${currentCols}\u00d7${currentRows}`);
            }
          }
          applyZoomRef.current = applyZoom;

          // 11. Start frame loop
          runningRef.current = true;
          setState("running");
          setStatusText(`${currentCols}\u00d7${currentRows}`);
          if (autoFocus) canvasRef.current?.focus();
          onReady?.();

          function frame(timestamp: number) {
            if (!runningRef.current) return;

            const dt = lastTsRef.current === 0 ? 16.0 : timestamp - lastTsRef.current;
            lastTsRef.current = timestamp;

            const r = runnerRef.current;
            const t = termRef.current;
            if (!r || !t) return;

            r.advanceTime(dt);

            const inputs = t.drainEncodedInputs();
            for (let i = 0; i < inputs.length; i++) {
              r.pushEncodedInput(inputs[i]);
            }

            const result = r.step();
            workspaceSaver.maybeSave(timestamp);

            if (result.rendered) {
              const patches = r.takeFlatPatches();
              if (patches.cells.length > 0) {
                t.applyPatchBatchFlat(patches.spans, patches.cells);
              }
              t.render();
              syncAccessibility(r);
              totalFramesRef.current++;
              onFrame?.(result.frame_idx);
            }

            if (result.running) {
              rafRef.current = requestAnimationFrame(frame);
            } else {
              runningRef.current = false;
            }
          }

          rafRef.current = requestAnimationFrame(frame);

          // 12. ResizeObserver for container changes
          const resizeObserver = (resizeObserverRef.current = new ResizeObserver(() => {
            const t = termRef.current;
            const r = runnerRef.current;
            const c = containerRef.current;
            if (!t || !r || !c) return;

            const newDpr = window.devicePixelRatio || 1.0;
            const newGeo = t.fitToContainer(c.clientWidth, c.clientHeight, newDpr);
            if (newGeo.cols !== currentCols || newGeo.rows !== currentRows) {
              currentCols = newGeo.cols;
              currentRows = newGeo.rows;
              r.resize(currentCols, currentRows);
              setDimensions({ cols: currentCols, rows: currentRows });
              const z = userZoomRef.current;
              if (Math.abs(z - 1.0) > 0.01) {
                setStatusText(
                  `${currentCols}\u00d7${currentRows} \u2014 zoom ${Math.round(z * 100)}%`,
                );
              } else {
                setStatusText(`${currentCols}\u00d7${currentRows}`);
              }
              onResize?.(currentCols, currentRows);
            }
          }));
          resizeObserver.observe(container);

          // 13. Input event listeners
          const abortController = (abortControllerRef.current = new AbortController());
          const signal = abortController.signal;

          // Keep runner locale synced live when browser language preferences change.
          if (typeof window !== "undefined") {
            window.addEventListener(
              "languagechange",
              () => {
                const nextLocale = resolveBrowserLocale(
                  typeof navigator !== "undefined" ? navigator.language : null,
                  typeof document !== "undefined" ? document.documentElement?.lang : null,
                );
                if (nextLocale) {
                  try {
                    runnerRef.current?.setLocale?.(nextLocale);
                  } catch {
                    /* ignore */
                  }
                }
              },
              { signal },
            );
          }

          function safeInput(ev: unknown) {
            try {
              termRef.current?.input(ev);
            } catch {
              /* ignore */
            }
          }

          function domKeyToInput(e: KeyboardEvent, phase: string) {
            return {
              kind: "key",
              phase,
              key: typeof e.key === "string" ? e.key : "",
              code: typeof e.code === "string" ? e.code : "",
              mods:
                (e.shiftKey ? 1 : 0) |
                (e.altKey ? 2 : 0) |
                (e.ctrlKey ? 4 : 0) |
                (e.metaKey ? 8 : 0),
              repeat: e.repeat || false,
            };
          }

          function domMouseToInput(e: MouseEvent, phase: string) {
            const rect = canvas!.getBoundingClientRect();
            const cw = rect.width / currentCols;
            const ch = rect.height / currentRows;
            const x = Math.floor((e.clientX - rect.left) / cw);
            const y = Math.floor((e.clientY - rect.top) / ch);
            return {
              kind: "mouse",
              phase,
              button: e.button,
              x: Math.max(0, Math.min(x, currentCols - 1)),
              y: Math.max(0, Math.min(y, currentRows - 1)),
              mods:
                (e.shiftKey ? 1 : 0) |
                (e.altKey ? 2 : 0) |
                (e.ctrlKey ? 4 : 0) |
                (e.metaKey ? 8 : 0),
            };
          }

          function domWheelToInput(e: WheelEvent) {
            const rect = canvas!.getBoundingClientRect();
            const cw = rect.width / currentCols;
            const ch = rect.height / currentRows;
            return {
              kind: "wheel",
              x: Math.max(0, Math.min(Math.floor((e.clientX - rect.left) / cw), currentCols - 1)),
              y: Math.max(0, Math.min(Math.floor((e.clientY - rect.top) / ch), currentRows - 1)),
              dx: Math.round(e.deltaX),
              dy: Math.round(e.deltaY),
              mods:
                (e.shiftKey ? 1 : 0) |
                (e.altKey ? 2 : 0) |
                (e.ctrlKey ? 4 : 0) |
                (e.metaKey ? 8 : 0),
            };
          }

          // Keyboard events
          if (captureKeys) {
            // Ctrl/Cmd+V and Shift+Insert must reach the browser untouched:
            // `paste` is a default action of this keydown, so preventDefault()
            // below would stop the clipboard event from ever firing, and
            // forwarding the chord would also type its letter into the widget.
            const isClipboardPasteShortcut = (e: KeyboardEvent) => {
              if (e.altKey) return false;
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return true;
              return e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === "Insert";
            };

            canvas.addEventListener(
              "keydown",
              (e) => {
                if (e.isComposing || e.key === "Process") return;
                if (isClipboardPasteShortcut(e)) return;

                // Zoom: Ctrl/Cmd +/-/0
                const zoomMod = e.ctrlKey || e.metaKey;
                if (zoomMod && (e.key === "+" || e.key === "=")) {
                  e.preventDefault();
                  userZoomRef.current = Math.min(3.0, userZoomRef.current * 1.1);
                  applyZoom();
                  return;
                }
                if (zoomMod && e.key === "-") {
                  e.preventDefault();
                  userZoomRef.current = Math.max(0.3, userZoomRef.current / 1.1);
                  applyZoom();
                  return;
                }
                if (zoomMod && e.key === "0") {
                  e.preventDefault();
                  userZoomRef.current = 1.0;
                  applyZoom();
                  return;
                }

                e.preventDefault();
                safeInput(domKeyToInput(e, "down"));
              },
              { signal, capture: true },
            );

            canvas.addEventListener(
              "keyup",
              (e) => {
                if (e.isComposing || e.key === "Process") return;
                if (isClipboardPasteShortcut(e)) return;
                e.preventDefault();
                safeInput(domKeyToInput(e, "up"));
              },
              { signal, capture: true },
            );
          }

          // Mouse events with drag tracking
          let mouseButtonsDown = 0;
          let dragButton = 0;

          // Copy out: the widget captures the mouse, so Shift+drag is reserved
          // for selecting text (the usual terminal convention) and the renderer
          // extracts it for the clipboard.
          let selectionAnchor: number | null = null;
          let selectionActive = false;
          let hasSelection = false;

          const cellOffsetFromEvent = (e: MouseEvent) => {
            const rect = canvas!.getBoundingClientRect();
            const cols = Math.max(1, currentCols);
            const rows = Math.max(1, currentRows);
            const cw = rect.width / cols;
            const ch = rect.height / rows;
            const x = Math.max(0, Math.min(Math.floor((e.clientX - rect.left) / cw), cols - 1));
            const y = Math.max(0, Math.min(Math.floor((e.clientY - rect.top) / ch), rows - 1));
            return y * cols + x;
          };
          const clearSelection = () => {
            selectionAnchor = null;
            selectionActive = false;
            if (!hasSelection) return;
            hasSelection = false;
            try {
              termRef.current?.clearSelection?.();
            } catch {
              /* torn down */
            }
          };
          const updateSelection = (e: MouseEvent) => {
            if (selectionAnchor === null) return;
            const head = cellOffsetFromEvent(e);
            try {
              termRef.current?.setSelectionRange?.(
                Math.min(selectionAnchor, head),
                Math.max(selectionAnchor, head) + 1,
              );
              hasSelection = true;
            } catch {
              hasSelection = false;
            }
          };

          canvas.addEventListener(
            "copy",
            ((e: ClipboardEvent) => {
              let text: string | undefined;
              try {
                text = termRef.current?.copySelection?.();
              } catch {
                text = undefined;
              }
              if (!text) return;
              e.preventDefault();
              e.clipboardData?.setData("text/plain", text);
            }) as EventListener,
            { signal },
          );

          canvas.addEventListener(
            "mousedown",
            (e) => {
              e.preventDefault();
              canvas.focus();
              if (e.shiftKey) {
                selectionAnchor = cellOffsetFromEvent(e);
                selectionActive = true;
                updateSelection(e);
                return;
              }
              clearSelection();
              mouseButtonsDown = e.buttons;
              dragButton = e.button;
              const point = domMouseToInput(e, "down");
              if (e.button >= 0 && e.button <= 2) {
                paneRouter.down(e.button, point.x, point.y, point.mods);
              }
              safeInput(point);
            },
            { signal },
          );
          // While a pane drag is active, follow the mouse on window so the
          // drag survives leaving the canvas; canvas events bubble here too.
          window.addEventListener(
            "mousemove",
            (e) => {
              if (!paneRouter.isActive) return;
              const point = domMouseToInput(e, "move");
              paneRouter.move(point.x, point.y, point.mods);
            },
            { signal },
          );
          window.addEventListener(
            "mouseup",
            (e) => {
              if (!paneRouter.isActive) return;
              const point = domMouseToInput(e, "up");
              paneRouter.up(e.button, point.x, point.y, point.mods);
            },
            { signal },
          );
          canvas.addEventListener(
            "mouseup",
            (e) => {
              e.preventDefault();
              if (selectionActive) {
                updateSelection(e);
                selectionActive = false;
                return;
              }
              mouseButtonsDown = e.buttons;
              safeInput(domMouseToInput(e, "up"));
            },
            { signal },
          );
          canvas.addEventListener(
            "mousemove",
            (e) => {
              if (selectionActive) {
                e.preventDefault();
                updateSelection(e);
                return;
              }
              mouseButtonsDown = e.buttons;
              if (mouseButtonsDown) {
                const ev = domMouseToInput(e, "drag");
                ev.button = dragButton;
                safeInput(ev);
              } else {
                safeInput(domMouseToInput(e, "move"));
              }
            },
            { signal },
          );
          canvas.addEventListener(
            "contextmenu",
            (e) => {
              e.preventDefault();
            },
            { signal },
          );

          canvas.addEventListener(
            "wheel",
            (e) => {
              e.preventDefault();
              safeInput(domWheelToInput(e));
            },
            { signal, passive: false },
          );

          // Paste
          canvas.addEventListener(
            "paste",
            ((e: ClipboardEvent) => {
              const text = e.clipboardData?.getData("text");
              if (!text) return;
              e.preventDefault();
              safeInput({ kind: "paste", data: text });
            }) as EventListener,
            { signal },
          );

          // Focus/blur
          canvas.addEventListener("focus", () => safeInput({ kind: "focus", focused: true }), {
            signal,
          });
          canvas.addEventListener("blur", () => safeInput({ kind: "focus", focused: false }), {
            signal,
          });

          // IME composition
          canvas.addEventListener(
            "compositionstart",
            () => {
              safeInput({ kind: "composition", phase: "start" });
            },
            { signal },
          );
          canvas.addEventListener(
            "compositionupdate",
            ((e: CompositionEvent) => {
              safeInput({ kind: "composition", phase: "update", data: e.data || "" });
            }) as EventListener,
            { signal },
          );
          canvas.addEventListener(
            "compositionend",
            ((e: CompositionEvent) => {
              safeInput({ kind: "composition", phase: "end", data: e.data || "" });
            }) as EventListener,
            { signal },
          );

          // ── Touch state machine ───────────────────────────────────────
          const TOUCH_IDLE = 0,
            TOUCH_TRACKING = 1,
            TOUCH_SCROLLING = 2,
            TOUCH_PINCHING = 3;
          let touchState = TOUCH_IDLE;
          let touchStartX = 0,
            touchStartY = 0,
            touchStartTime = 0;
          let touchLastX = 0,
            touchLastY = 0;
          let touchScrollAccX = 0,
            touchScrollAccY = 0;
          let pinchStartDist = 0,
            pinchStartZoom = 1.0;
          const TAP_MAX_DIST = 10;
          const TAP_MAX_TIME = 300;

          // Touch devices have no Tab key, which is how the showcase cycles
          // screens, so dragging inward from a bezel moves between them: left
          // edge goes back, right edge goes forward.
          const EDGE_SWIPE_ZONE_PX = 44;
          const EDGE_SWIPE_ARM_PX = 16;
          const EDGE_SWIPE_COMMIT_PX = 72;
          let edgeSwipeFrom = 0; // -1 left bezel, +1 right bezel, 0 none
          let edgeSwipeArmed = false;

          function commitEdgeSwipe(totalDx: number) {
            if (Math.abs(totalDx) < EDGE_SWIPE_COMMIT_PX) return;
            const back = edgeSwipeFrom < 0;
            runnerRef.current?.pushEncodedInput(
              JSON.stringify({
                kind: "key",
                phase: "down",
                key: back ? "BackTab" : "Tab",
                code: "Tab",
                mods: back ? 1 : 0,
                repeat: false,
              }),
            );
          }

          function touchScrollStepsPx() {
            const rect = canvas!.getBoundingClientRect();
            const rawX = currentCols > 0 ? rect.width / currentCols : cellWidth;
            const rawY = currentRows > 0 ? rect.height / currentRows : cellHeight;
            return {
              x: Math.max(4, Math.round(rawX || cellWidth)),
              y: Math.max(4, Math.round(rawY || cellHeight)),
            };
          }

          function touchCellCoords(clientX: number, clientY: number) {
            const rect = canvas!.getBoundingClientRect();
            const cw = rect.width / currentCols;
            const ch = rect.height / currentRows;
            return {
              x: Math.max(0, Math.min(Math.floor((clientX - rect.left) / cw), currentCols - 1)),
              y: Math.max(0, Math.min(Math.floor((clientY - rect.top) / ch), currentRows - 1)),
            };
          }

          function pinchDistance(t0: Touch, t1: Touch) {
            const dx = t1.clientX - t0.clientX;
            const dy = t1.clientY - t0.clientY;
            return Math.sqrt(dx * dx + dy * dy);
          }

          canvas.addEventListener(
            "touchstart",
            (e) => {
              e.preventDefault();
              canvas!.focus();
              const touches = e.touches;
              if (touches.length === 1) {
                touchState = TOUCH_TRACKING;
                touchStartX = touchLastX = touches[0].clientX;
                touchStartY = touchLastY = touches[0].clientY;
                touchStartTime = Date.now();
                touchScrollAccX = 0;
                touchScrollAccY = 0;
                const bounds = canvas!.getBoundingClientRect();
                const localX = touches[0].clientX - bounds.left;
                const zone = Math.max(EDGE_SWIPE_ZONE_PX, bounds.width * 0.07);
                edgeSwipeArmed = false;
                edgeSwipeFrom = localX <= zone ? -1 : localX >= bounds.width - zone ? 1 : 0;
              } else if (touches.length === 2) {
                edgeSwipeFrom = 0;
                edgeSwipeArmed = false;
                touchState = TOUCH_PINCHING;
                pinchStartDist = pinchDistance(touches[0], touches[1]);
                pinchStartZoom = userZoomRef.current;
              }
            },
            { signal, passive: false },
          );

          canvas.addEventListener(
            "touchmove",
            (e) => {
              e.preventDefault();
              const touches = e.touches;

              if (touches.length === 2 && touchState !== TOUCH_IDLE) {
                if (touchState !== TOUCH_PINCHING) {
                  touchState = TOUCH_PINCHING;
                  pinchStartDist = pinchDistance(touches[0], touches[1]);
                  pinchStartZoom = userZoomRef.current;
                  return;
                }
                const dist = pinchDistance(touches[0], touches[1]);
                if (pinchStartDist > 0) {
                  const scale = dist / pinchStartDist;
                  userZoomRef.current = Math.max(0.3, Math.min(3.0, pinchStartZoom * scale));
                  applyZoom();
                }
                return;
              }

              if (
                touches.length === 1 &&
                (touchState === TOUCH_TRACKING || touchState === TOUCH_SCROLLING)
              ) {
                const cx = touches[0].clientX;
                const cy = touches[0].clientY;
                const dx = cx - touchLastX;
                const dy = cy - touchLastY;
                touchLastX = cx;
                touchLastY = cy;

                // Claim bezel drags before the scroll accumulator sees them, so
                // the two gestures never fight over the same finger.
                if (edgeSwipeFrom !== 0) {
                  const totalDx = cx - touchStartX;
                  const totalDy = cy - touchStartY;
                  const inward = Math.sign(totalDx) === -edgeSwipeFrom;
                  if (
                    !edgeSwipeArmed &&
                    inward &&
                    Math.abs(totalDx) >= EDGE_SWIPE_ARM_PX &&
                    Math.abs(totalDx) > Math.abs(totalDy)
                  ) {
                    edgeSwipeArmed = true;
                  } else if (!edgeSwipeArmed && Math.abs(totalDy) > Math.abs(totalDx)) {
                    // Mostly vertical: an ordinary scroll that began near an edge.
                    edgeSwipeFrom = 0;
                  }
                  if (edgeSwipeArmed) {
                    touchState = TOUCH_SCROLLING;
                    return;
                  }
                }

                if (touchState === TOUCH_TRACKING) {
                  const totalDx = cx - touchStartX;
                  const totalDy = cy - touchStartY;
                  if (Math.abs(totalDx) > TAP_MAX_DIST || Math.abs(totalDy) > TAP_MAX_DIST) {
                    touchState = TOUCH_SCROLLING;
                  } else {
                    return;
                  }
                }

                touchScrollAccX += dx;
                touchScrollAccY += dy;
                const scrollStep = touchScrollStepsPx();
                const cell = touchCellCoords(cx, cy);
                while (Math.abs(touchScrollAccY) >= scrollStep.y) {
                  const sign = touchScrollAccY > 0 ? -1 : 1;
                  safeInput({ kind: "wheel", x: cell.x, y: cell.y, dx: 0, dy: sign, mods: 0 });
                  touchScrollAccY -= touchScrollAccY > 0 ? scrollStep.y : -scrollStep.y;
                }
                while (Math.abs(touchScrollAccX) >= scrollStep.x) {
                  const sign = touchScrollAccX > 0 ? -1 : 1;
                  safeInput({ kind: "wheel", x: cell.x, y: cell.y, dx: sign, dy: 0, mods: 0 });
                  touchScrollAccX -= touchScrollAccX > 0 ? scrollStep.x : -scrollStep.x;
                }
              }
            },
            { signal, passive: false },
          );

          canvas.addEventListener(
            "touchend",
            (e) => {
              e.preventDefault();
              // An armed edge swipe owns the gesture and must not also tap.
              if (edgeSwipeArmed) {
                const t = e.changedTouches[0];
                if (t) commitEdgeSwipe(t.clientX - touchStartX);
                edgeSwipeArmed = false;
                edgeSwipeFrom = 0;
                if (e.touches.length === 0) touchState = TOUCH_IDLE;
                return;
              }
              edgeSwipeFrom = 0;
              if (touchState === TOUCH_TRACKING && e.changedTouches.length > 0) {
                const elapsed = Date.now() - touchStartTime;
                const t = e.changedTouches[0];
                const dist = Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY);
                if (elapsed < TAP_MAX_TIME && dist < TAP_MAX_DIST) {
                  const cell = touchCellCoords(t.clientX, t.clientY);
                  safeInput({
                    kind: "mouse",
                    phase: "down",
                    button: 0,
                    x: cell.x,
                    y: cell.y,
                    mods: 0,
                  });
                  safeInput({
                    kind: "mouse",
                    phase: "up",
                    button: 0,
                    x: cell.x,
                    y: cell.y,
                    mods: 0,
                  });
                }
              }
              if (e.touches.length === 0) {
                touchState = TOUCH_IDLE;
              } else if (e.touches.length === 1 && touchState === TOUCH_PINCHING) {
                touchState = TOUCH_TRACKING;
                touchStartX = touchLastX = e.touches[0].clientX;
                touchStartY = touchLastY = e.touches[0].clientY;
                touchStartTime = Date.now();
                touchScrollAccX = 0;
                touchScrollAccY = 0;
              }
            },
            { signal, passive: false },
          );

          canvas.addEventListener(
            "touchcancel",
            (e) => {
              e.preventDefault();
              touchState = TOUCH_IDLE;
              edgeSwipeArmed = false;
              edgeSwipeFrom = 0;
            },
            { signal, passive: false },
          );
        } catch (e) {
          if (cancelled) return;
          const err = e instanceof Error ? e : new Error(String(e));
          setState("error");
          setError(err);
          onError?.(err);
        }
      }

      init();

      return () => {
        cancelled = true;
        mountedRef.current = false;
        cleanup();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []); // Mount-only effect — config is read from refs/props at init time

    // ── Render ─────────────────────────────────────────────────────────
    const cssWidth = typeof width === "number" ? `${width}px` : width;
    const cssHeight = typeof height === "number" ? `${height}px` : height;

    let content: ReactNode;

    if (state === "unsupported") {
      content = fallbackComponent ?? <DefaultFallback />;
    } else if (state === "error" && error) {
      content = errorComponent ?? <DefaultError error={error} />;
    } else if (state === "running") {
      content = null; // Canvas is visible
    } else {
      content = loadingComponent ?? <DefaultLoading status={statusText} />;
    }

    return (
      <div
        ref={containerRef}
        className={className}
        style={{
          width: cssWidth,
          height: cssHeight,
          position: "relative",
          overflow: "hidden",
          background: "#0a0a0a",
          overscrollBehavior: "none",
        }}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="application"
          aria-label="FrankenTUI terminal interface"
          style={{
            display: state === "running" ? "block" : "none",
            width: "100%",
            height: "100%",
            imageRendering: "pixelated",
            touchAction: "none",
            WebkitTouchCallout: "none",
            WebkitUserSelect: "none",
            userSelect: "none",
          }}
        />
        <div
          ref={a11yMirrorRef}
          role="document"
          aria-label="Terminal content (accessible mirror)"
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            overflow: "hidden",
            clip: "rect(0, 0, 0, 0)",
            whiteSpace: "nowrap",
            pointerEvents: "none",
          }}
        />
        <div
          ref={a11yPoliteRef}
          role="log"
          aria-live="polite"
          aria-atomic="false"
          aria-relevant="additions"
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            overflow: "hidden",
            clip: "rect(0, 0, 0, 0)",
            whiteSpace: "nowrap",
            pointerEvents: "none",
          }}
        />
        <div
          ref={a11yAssertiveRef}
          role="log"
          aria-live="assertive"
          aria-atomic="false"
          aria-relevant="additions"
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            overflow: "hidden",
            clip: "rect(0, 0, 0, 0)",
            whiteSpace: "nowrap",
            pointerEvents: "none",
          }}
        />
        {content}
        {showStatus && state === "running" && dimensions && (
          <div
            style={{
              position: "absolute",
              bottom: 8,
              right: 12,
              color: "#666",
              font: '12px/1 "Pragmasevka NF", monospace',
              pointerEvents: "none",
              zIndex: 10,
            }}
          >
            {statusText}
          </div>
        )}
      </div>
    );
  },
);

export default FrankenTerminal;
