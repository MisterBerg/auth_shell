import React, { useMemo, useState, useCallback, useRef, useContext } from "react";
import type { ChildSlot, ModuleConfig } from "./types.ts";
import { useAuthContext, useEditMode, useRegisterResources } from "./hooks.ts";
import { loadBundle } from "./loadModule.ts";
import { ModulePicker } from "./ModulePicker.tsx";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { ModuleRegistryEntry } from "./types.ts";
import { SlotContext } from "./SlotContext.tsx";

type SlotContainerProps = {
  slot: ChildSlot;
  parentConfig: ModuleConfig;
  onSlotUpdated?: (updatedSlot: ChildSlot) => void;
  onSlotRemoved?: () => void;
  fallback?: React.ReactNode;
};

export function SlotContainer({ slot, parentConfig, onSlotUpdated, onSlotRemoved, fallback }: SlotContainerProps) {
  const { getS3Client } = useAuthContext();
  const registerResources = useRegisterResources();
  const { editMode } = useEditMode();
  const parentSlotCtx = useContext(SlotContext); // non-null when this SlotContainer is itself nested
  const slotPath = useMemo(
    () => [...(parentSlotCtx?.slotPath ?? []), slot.slotId],
    [parentSlotCtx?.slotPath, slot.slotId]
  );
  const [showPicker, setShowPicker] = useState(false);
  const [swapError, setSwapError] = useState<string | undefined>();
  const [isFocused, setIsFocused] = useState(false);
  // Bumped by the error boundary's Retry button. React.lazy remembers a failed load, so a retry
  // needs a fresh lazy component.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const pendingFocusKey = "auth-shell:pending-slot-focus";

  const slotConfig: ModuleConfig = {
    id: slot.slotId,
    app: slot.app,
    meta: slot.meta,
    resources: slot.resources,
    children: slot.children,
  };

  // Refs so callbacks always read the latest props without needing to be
  // recreated. This prevents stale-closure writes when the parent hasn't
  // re-rendered yet (e.g. immediately after a new slot is added).
  const slotConfigRef      = useRef(slotConfig);
  const slotRef            = useRef(slot);
  const parentConfigRef    = useRef(parentConfig);
  const onSlotUpdatedRef   = useRef(onSlotUpdated);
  const onSlotRemovedRef   = useRef(onSlotRemoved);
  slotConfigRef.current    = slotConfig;
  slotRef.current          = slot;
  parentConfigRef.current  = parentConfig;
  onSlotUpdatedRef.current = onSlotUpdated;
  onSlotRemovedRef.current = onSlotRemoved;

  const LazyModule = useMemo(() => {
    if (slot.resources?.length) {
      registerResources(slot.resources);
    }
    return React.lazy(async () => {
      const Component = await loadBundle(
        slot.app.bucket,
        slot.app.key,
        getS3Client,
        slot.app.exportName ?? "default"
      );
      const Bound = () => <Component config={slotConfigRef.current} />;
      Bound.displayName = `SlotModule[${slot.slotId}]`;
      return { default: Bound };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot.app.bucket, slot.app.key, slot.app.exportName, loadAttempt]);

  // Writes the updated parent config to S3, or propagates up through
  // parentSlotCtx if this SlotContainer is itself nested inside another one.
  const persistParentConfig = useCallback(async (
    updatedSlot: ChildSlot,
    updatedParentChildren: ChildSlot[],
  ) => {
    if (parentSlotCtx) {
      // Nested — propagate up: ask the grandparent to update its children
      // so the change bubbles all the way to the root S3 write.
      await parentSlotCtx.updateSlotChildren(updatedParentChildren);
    } else {
      // Root — write directly to the URL-specified config.json
      const params = new URLSearchParams(window.location.search);
      const configBucket = params.get("bucket");
      const configPath   = params.get("config");
      if (!configBucket || !configPath) throw new Error("Missing ?bucket= or ?config= URL params");
      const currentParent = parentConfigRef.current;
      const updatedConfig: ModuleConfig = { ...currentParent, children: updatedParentChildren };
      const s3 = await getS3Client(configBucket);
      await s3.send(new PutObjectCommand({
        Bucket: configBucket,
        Key: configPath,
        Body: JSON.stringify(updatedConfig, null, 2),
        ContentType: "application/json",
        CacheControl: "no-store",
      }));
    }
    onSlotUpdatedRef.current?.(updatedSlot);
  }, [getS3Client, parentSlotCtx]);

  const updateSlotMeta = useCallback(async (newMeta: Record<string, unknown>) => {
    const currentSlot   = slotRef.current;
    const currentParent = parentConfigRef.current;
    const updatedSlot: ChildSlot = {
      ...currentSlot,
      meta: { ...(currentSlot.meta ?? {}), ...newMeta },
    };
    const existingChildren = currentParent.children ?? [];
    const found = existingChildren.some((c) => c.slotId === currentSlot.slotId);
    const updatedChildren = found
      ? existingChildren.map((c) => c.slotId === currentSlot.slotId ? updatedSlot : c)
      : [...existingChildren, updatedSlot];
    await persistParentConfig(updatedSlot, updatedChildren);
  }, [persistParentConfig]);

  const updateSlotChildren = useCallback(async (newChildren: ChildSlot[]) => {
    const currentSlot   = slotRef.current;
    const currentParent = parentConfigRef.current;
    const updatedSlot: ChildSlot = { ...currentSlot, children: newChildren };
    const existingChildren = currentParent.children ?? [];
    const found = existingChildren.some((c) => c.slotId === currentSlot.slotId);
    const updatedChildren = found
      ? existingChildren.map((c) => c.slotId === currentSlot.slotId ? updatedSlot : c)
      : [...existingChildren, updatedSlot];
    await persistParentConfig(updatedSlot, updatedChildren);
  }, [persistParentConfig]);

  const handleSwap = async (entry: ModuleRegistryEntry) => {
    setShowPicker(false);
    setSwapError(undefined);

    const currentSlot   = slotRef.current;
    const currentParent = parentConfigRef.current;
    const updatedSlot: ChildSlot = {
      ...currentSlot,
      app: { bucket: entry.bundleBucket, key: entry.bundlePath },
    };

    const existingChildren = currentParent.children ?? [];
    const updatedChildren = existingChildren.map((c) =>
      c.slotId === currentSlot.slotId ? updatedSlot : c
    );

    try {
      await persistParentConfig(updatedSlot, updatedChildren);
    } catch (err: unknown) {
      setSwapError(`Failed to save: ${(err as Error).message}`);
      return;
    }

    // Bundle key changed — shell:navigate reloads the new bundle
    window.dispatchEvent(new Event("shell:navigate"));
  };

  // The boundary keeps a module that fails to load (or throws while rendering) inside its own
  // slot, so the rest of the project keeps working. Keyed so swapping the module or retrying
  // starts from a clean state.
  const content = (
    <SlotErrorBoundary
      key={`${slot.app.bucket}/${slot.app.key}#${loadAttempt}`}
      slotId={slot.slotId}
      onRetry={() => setLoadAttempt((n) => n + 1)}
    >
      <React.Suspense fallback={fallback ?? <SlotFallback slotId={slot.slotId} />}>
        <LazyModule />
      </React.Suspense>
    </SlotErrorBoundary>
  );

  React.useEffect(() => {
    let timer: number | undefined;
    const applyFocus = () => {
      wrapperRef.current?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      setIsFocused(true);
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => setIsFocused(false), 2200);
    };
    const handler = (event: Event) => {
      const custom = event as CustomEvent<{ slotPath?: string[] }>;
      const targetPath = custom.detail?.slotPath ?? [];
      if (targetPath.join("/") !== slotPath.join("/")) return;
      applyFocus();
    };

    try {
      const pending = window.sessionStorage.getItem(pendingFocusKey);
      if (pending === slotPath.join("/")) {
        window.sessionStorage.removeItem(pendingFocusKey);
        window.setTimeout(() => applyFocus(), 60);
      }
    } catch {
      // ignore storage issues
    }

    window.addEventListener("shell:focus-slot", handler as EventListener);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("shell:focus-slot", handler as EventListener);
    };
  }, [slotPath]);

  const wrapperStyle: React.CSSProperties = {
    position: "relative",
    height: "100%",
    minHeight: 0,
    outline: editMode ? "1px dashed #3b82f6" : isFocused ? "2px solid #14b8a6" : "none",
    outlineOffset: isFocused ? 2 : 0,
    boxShadow: isFocused ? "0 0 0 3px rgba(20,184,166,0.28)" : undefined,
    transition: "outline-color 180ms ease, box-shadow 180ms ease",
  };

  const slotContextValue = { slotId: slot.slotId, slotPath, updateSlotMeta, updateSlotChildren };

  if (editMode) {
    return (
      <SlotContext value={slotContextValue}>
        <div ref={wrapperRef} data-slot-path={slotPath.join("/")} style={wrapperStyle}>
          {content}
          <div style={{ position: "absolute", top: 4, right: 4, display: "flex", gap: 4, zIndex: 10 }}>
            <button
              onClick={() => setShowPicker(true)}
              style={{
                padding: "2px 8px",
                fontSize: "0.75rem",
                background: "#3b82f6",
                color: "#fff",
                border: "none",
                borderRadius: 4,
                cursor: "pointer",
                opacity: 0.85,
              }}
              title={`Replace slot: ${slot.slotId}`}
            >
              ✎ {slot.slotId}
            </button>
            {onSlotRemoved && (
              <button
                onClick={onSlotRemoved}
                style={{
                  padding: "2px 7px",
                  fontSize: "0.75rem",
                  background: "#7f1d1d",
                  color: "#fca5a5",
                  border: "none",
                  borderRadius: 4,
                  cursor: "pointer",
                  opacity: 0.9,
                }}
                title="Remove module — returns slot to empty"
              >
                ✕
              </button>
            )}
          </div>
          {swapError && (
            <div style={{ position: "absolute", bottom: 4, left: 4, right: 4, fontSize: "0.75rem", color: "#fca5a5", background: "#0b1120", padding: "2px 6px", borderRadius: 4 }}>
              {swapError}
            </div>
          )}
          {showPicker && (
            <ModulePicker onSelect={handleSwap} onCancel={() => setShowPicker(false)} />
          )}
        </div>
      </SlotContext>
    );
  }

  return (
    <SlotContext value={slotContextValue}>
      <div ref={wrapperRef} data-slot-path={slotPath.join("/")} style={wrapperStyle}>
        {content}
      </div>
    </SlotContext>
  );
}

type SlotErrorBoundaryProps = {
  slotId: string;
  onRetry: () => void;
  children: React.ReactNode;
};

class SlotErrorBoundary extends React.Component<SlotErrorBoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[SlotContainer] Module in slot "${this.props.slotId}" failed:`, error, info);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div style={{ padding: "1rem", fontFamily: "monospace", fontSize: "0.8rem", color: "#fca5a5", background: "#0b1120", height: "100%", boxSizing: "border-box", overflow: "auto" }}>
        <strong>Module in slot "{this.props.slotId}" failed</strong>
        <pre style={{ marginTop: "0.5rem", whiteSpace: "pre-wrap" }}>{error.message || String(error)}</pre>
        <button
          onClick={this.props.onRetry}
          style={{ marginTop: "0.5rem", padding: "2px 10px", fontSize: "0.75rem", background: "#1f2937", color: "#e5e7eb", border: "1px solid #374151", borderRadius: 4, cursor: "pointer" }}
        >
          Retry
        </button>
      </div>
    );
  }
}

function SlotFallback({ slotId }: { slotId: string }) {
  return (
    <div style={{ padding: "1rem", display: "flex", alignItems: "center", justifyContent: "center", color: "#6b7280", fontSize: "0.85rem" }}>
      Loading {slotId}…
    </div>
  );
}
