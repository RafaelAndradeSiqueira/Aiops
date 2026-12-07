import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, loadSession, saveSession, type Session } from './api.js';
import { go, Link, useRoute } from './router.js';
import { ApprovalsPage } from './pages/Approvals.js';
import { AuditPage } from './pages/Audit.js';
import { CatalogPage } from './pages/Catalog.js';
import { DashboardPage } from './pages/Dashboard.js';
import { IncidentDetailPage, IncidentsPage } from './pages/Incidents.js';
import { IntegrationsPage } from './pages/Integrations.js';
import { InvestigationPage } from './pages/Investigation.js';
import { LabPage } from './pages/Lab.js';

function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);

    try {
      const authResponse = await api<Omit<Session, 'orgId'>>('/auth/login', { method: 'POST', body: { email, password } });

      if (!authResponse.organizations.length) throw new Error('Usuário sem organização');
      onLogin({ ...authResponse, orgId: authResponse.organizations[0]!.id });
    } catch (loginError) {
      setError((loginError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form onSubmit={submit} className="card login-card">
        <h1>AIOps Commander</h1>
        <p className="muted">Investigação de incidentes com aprovação humana obrigatória.</p>
        <label>
          E-mail
          <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="username" />
        </label>
        <label>
          Senha
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required autoComplete="current-password" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
      </form>
    </div>
  );
}

const NAV = [
  ['/', 'Painel'],
  ['/incidents', 'Incidentes'],
  ['/approvals', 'Aprovações'],
  ['/catalog', 'Projetos e serviços'],
  ['/integrations', 'Integrações'],
  ['/lab', 'Laboratório'],
  ['/audit', 'Auditoria'],
] as const;

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession());
  const route = useRoute();
  const queryClient = useQueryClient();

  const set = (nextSession: Session | null) => {
    saveSession(nextSession);
    setSession(nextSession);
    queryClient.clear();
  };

  if (!session || route[0] === 'login') return <Login onLogin={(nextSession) => (set(nextSession), go('/'))} />;
  const activeOrganization = session.organizations.find((organization) => organization.id === session.orgId);
  const role = activeOrganization?.role;
  const [section, id] = route;
  let page;

  if (!section) page = <DashboardPage />;
  else if (section === 'incidents' && id) page = <IncidentDetailPage id={id} role={role} />;
  else if (section === 'incidents') page = <IncidentsPage role={role} />;
  else if (section === 'investigations' && id) page = <InvestigationPage id={id} role={role} />;
  else if (section === 'approvals') page = <ApprovalsPage role={role} />;
  else if (section === 'catalog') page = <CatalogPage role={role} />;
  else if (section === 'integrations') page = <IntegrationsPage role={role} />;
  else if (section === 'lab') page = <LabPage role={role} />;
  else if (section === 'audit') page = <AuditPage role={role} />;
  else page = <p>Página não encontrada.</p>;
  const current = `/${section ?? ''}`;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">AIOps Commander</div>
        <nav>
          {NAV.map(([to, label]) => (
            <Link key={to} to={to} className={current === to ? 'active' : ''}>
              {label}
            </Link>
          ))}
        </nav>
        <div className="sidebar-foot">
          <select value={session.orgId} onChange={(event) => set({ ...session, orgId: event.target.value })} aria-label="Organização">
            {session.organizations.map((organization) => (
              <option key={organization.id} value={organization.id}>
                {organization.name}
              </option>
            ))}
          </select>
          <div className="muted small">
            {session.user.email} · {role}
          </div>
          <button className="link" onClick={() => (set(null), go('/login'))}>
            Sair
          </button>
        </div>
      </aside>
      <main className="content">{page}</main>
    </div>
  );
}
