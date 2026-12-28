import { useState, type FormEvent } from "react";
import { api } from "../api";

export function LoginPage({ onSuccess }: { onSuccess: () => void }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }) });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form className="panel w-full max-w-sm p-6" onSubmit={submit}>
        <div className="text-xs uppercase tracking-[0.22em] text-[var(--accent)]">Lab Panel</div>
        <h1 className="mt-1 text-2xl font-semibold">DarkHelpDesk</h1>
        <p className="mt-2 text-sm text-[var(--muted)]">Enter the dashboard PIN to continue.</p>
        <input
          className="input mt-4"
          type="password"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          autoFocus
        />
        {error ? <p className="mt-2 text-sm text-[var(--danger)]">{error}</p> : null}
        <button className="btn btn-accent mt-4 w-full" type="submit">
          Unlock
        </button>
      </form>
    </div>
  );
}
