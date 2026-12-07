import type { ChangeEvent, ReactNode } from 'react';

type FieldElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

export function bindField<T extends Record<K, string>, K extends keyof T & string>(form: T, setForm: (next: T) => void, name: K) {
  return { value: form[name], onChange: (event: ChangeEvent<FieldElement>) => setForm({ ...form, [name]: event.target.value }) };
}

export const formatDate = (date?: string | null) => (date ? new Date(date).toLocaleString('pt-BR') : '—');

export function Badge({ value, kind }: { value: string; kind?: string }) {
  return <span className={`badge badge-${(kind ?? value).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}>{value}</span>;
}

export function ModeBadge({ mode, model }: { mode: string; model?: string | null }) {
  if (mode === 'rule-based')
    return (
      <span className="badge badge-mode-rule" title="Modo controlado: regras determinísticas, sem LLM. Não representa a qualidade de um modelo de IA.">
        modo controlado (sem LLM)
      </span>
    );

  return <span className="badge badge-mode-llm">LLM · {model ?? mode}</span>;
}

export function Card({ title, actions, children }: { title?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header className="card-head">
          <h2>{title}</h2>
          <div className="card-actions">{actions}</div>
        </header>
      )}
      {children}
    </section>
  );
}

export function Loading({ error }: { error?: unknown }) {
  if (error) return <p className="error">Erro: {(error as Error).message}</p>;

  return <p className="muted">Carregando…</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted empty">{children}</p>;
}
