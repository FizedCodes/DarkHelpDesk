import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export interface ConfirmOptions {
  title: string;
  message: string;
  target?: string;
  confirmLabel?: string;
  danger?: boolean;
  promptLabel?: string;
  promptDefault?: string;
}

interface ConfirmState extends ConfirmOptions {
  resolve: (value: boolean | string | null) => void;
}

interface ConfirmContextValue {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  prompt: (options: ConfirmOptions) => Promise<string | null>;
}

const ConfirmContext = createContext<ConfirmContextValue | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ConfirmState | null>(null);
  const [promptValue, setPromptValue] = useState("");

  const confirm = useCallback((options: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      setPromptValue(options.promptDefault ?? "");
      setState({ ...options, resolve: (value) => resolve(value === true) });
    });
  }, []);

  const prompt = useCallback((options: ConfirmOptions) => {
    return new Promise<string | null>((resolve) => {
      setPromptValue(options.promptDefault ?? "");
      setState({
        ...options,
        promptLabel: options.promptLabel ?? "New name",
        resolve: (value) => resolve(typeof value === "string" ? value : null),
      });
    });
  }, []);

  const close = (value: boolean | string | null) => {
    state?.resolve(value);
    setState(null);
  };

  const value = useMemo(() => ({ confirm, prompt }), [confirm, prompt]);

  return (
    <ConfirmContext.Provider value={value}>
      {children}
      {state ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/65 p-4" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
          <div className="panel w-full max-w-lg p-5">
            <h2 id="confirm-title" className="text-lg font-semibold">
              {state.title}
            </h2>
            <p className="mt-2 text-sm text-[var(--muted)]">{state.message}</p>
            {state.target ? <p className="mono mt-3 break-all rounded-lg border border-[var(--line)] bg-[#0f131a] px-3 py-2 text-xs">{state.target}</p> : null}
            {state.promptLabel ? (
              <label className="mt-3 block text-sm">
                {state.promptLabel}
                <input
                  className="input mt-1"
                  value={promptValue}
                  autoFocus
                  onChange={(e) => setPromptValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && promptValue.trim()) close(promptValue.trim());
                    if (e.key === "Escape") close(null);
                  }}
                />
              </label>
            ) : null}
            <div className="mt-5 flex justify-end gap-2">
              <button className="btn" onClick={() => close(state.promptLabel ? null : false)}>
                Cancel
              </button>
              <button
                className={`btn ${state.danger === false ? "btn-accent" : "btn-danger"}`}
                disabled={Boolean(state.promptLabel) && !promptValue.trim()}
                onClick={() => close(state.promptLabel ? promptValue.trim() : true)}
              >
                {state.confirmLabel ?? "Confirm"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmContextValue {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm must be used within ConfirmProvider");
  return ctx;
}
