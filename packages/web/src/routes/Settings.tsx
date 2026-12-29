// Settings: the user's model profiles, and access tokens for the server's MCP endpoint. Creation lives in a modal; the token is shown once there,
// already filled into the connection snippets. With auth mode `none` the endpoint is open, so there is nothing to create.
import { type CreateMcpTokenResponse, MCP_TOKEN_NAME_MAX, type McpTokenRow } from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api, errorMessage } from "../api";
import { ModelGuidanceEditor } from "../components/ModelGuidanceEditor";
import { ModelProfiles } from "../components/ModelProfiles";
import { useToast } from "../components/Toast";
import { claudeCodeCommand, mcpEndpoint, mcpJsonConfig } from "../mcpSnippets";
import { CopyField, CopySnippet, EmptyState, Modal, PageHeader, RelativeTime, Skeleton, useConfirm, useNow, usePageTitle } from "../ui";

const EXPIRY_DAYS = [7, 30, 90, 365];

export function Settings() {
  usePageTitle("Settings");
  // The layout renders routes only once `me` is loaded, so this reads the cache.
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, staleTime: Infinity });
  const url = mcpEndpoint(location.origin);
  return (
    <div className="page">
      <PageHeader title="Settings" />
      <ModelProfiles />
      <ModelGuidanceEditor />
      <section>
        <h3>MCP access</h3>
        <div className="settings-intro">
          <p className="muted">
            Connect your own harness (Claude Code, omp, Cursor, …) to the orchestrator's MCP server and control the app from there.
          </p>
          <CopyField label="Endpoint URL" value={url} />
        </div>
        {me.data &&
          (me.data.user === null ? (
            <div className="settings-intro">
              <p className="warn-box">
                <TriangleAlert size={13} aria-hidden /> This server runs without login (auth mode <code>none</code>), so no token is
                needed: anyone who can reach the endpoint has full control of the orchestrator.
              </p>
              <Snippets url={url} token={null} />
            </div>
          ) : (
            <Tokens url={url} login={me.data.user.login} />
          ))}
      </section>
    </div>
  );
}

function Snippets({ url, token }: { url: string; token: string | null }) {
  return (
    <>
      <CopySnippet label="Claude Code" value={claudeCodeCommand(url, token)} />
      <CopySnippet label="Other clients (JSON config)" value={mcpJsonConfig(url, token)} />
    </>
  );
}

function FullControlWarning({ login }: { login: string }) {
  return (
    <p className="warn-box">
      <TriangleAlert size={13} aria-hidden /> A token gives full control of the orchestrator as <strong>{login}</strong>. Treat it like
      a password, and revoke it when you no longer need it.
    </p>
  );
}

function Tokens({ url, login }: { url: string; login: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const [confirm, confirmDialog] = useConfirm();
  const [adding, setAdding] = useState(false);
  const tokens = useQuery({ queryKey: ["mcp-tokens"], queryFn: api.listMcpTokens, refetchInterval: 30_000 });
  const revoke = useMutation({
    mutationFn: api.revokeMcpToken,
    onSuccess: () => toast("Token revoked", { kind: "success" }),
    onError: (err) => toast(`Revoke failed: ${errorMessage(err)}`, { kind: "error" }),
    // Also after a failure: a 404 means it was already revoked elsewhere.
    onSettled: () => qc.invalidateQueries({ queryKey: ["mcp-tokens"] }),
  });

  const remove = async (t: McpTokenRow) => {
    const ok = await confirm({
      title: `Revoke “${t.name}”?`,
      body: "Clients using this token lose access at once. This cannot be undone; to reconnect them, create a new token.",
      confirmLabel: "Revoke",
      danger: true,
    });
    if (ok) revoke.mutate(t.id);
  };

  return (
    <>
      <div className="settings-intro">
        <FullControlWarning login={login} />
      </div>
      <div className="settings-tokens-head">
        <h4>Access tokens</h4>
        <button type="button" className="btn primary" onClick={() => setAdding(true)}>
          <Plus size={15} aria-hidden />
          Create token
        </button>
      </div>
      {adding && <CreateTokenModal url={url} login={login} onClose={() => setAdding(false)} />}
      {confirmDialog}
      {tokens.isPending ? (
        <Skeleton rows={2} />
      ) : !tokens.data ? (
        <p className="error">{errorMessage(tokens.error)}</p>
      ) : tokens.data.length === 0 ? (
        <EmptyState icon={<KeyRound size={32} />} title="No access tokens">
          Create one to connect an MCP client.
        </EmptyState>
      ) : (
        <div className="runner-grid">
          {tokens.data.map((t) => (
            <div key={t.id} className="runner-card">
              <div className="runner-card-head">
                <strong className="token-name">{t.name}</strong>
                <button
                  type="button"
                  className="btn small danger"
                  title={`Revoke ${t.name}`}
                  disabled={revoke.isPending}
                  onClick={() => void remove(t)}
                >
                  <Trash2 size={13} aria-hidden />
                  Revoke
                </button>
              </div>
              <div className="runner-facts">
                <div className="runner-fact">
                  <span className="runner-fact-label">Created</span>
                  <RelativeTime ts={t.createdAt} />
                </div>
                <div className="runner-fact">
                  <span className="runner-fact-label">Last used</span>
                  {t.lastUsedAt === null ? <span className="muted">Never</span> : <RelativeTime ts={t.lastUsedAt} />}
                </div>
                <div className="runner-fact">
                  <span className="runner-fact-label">Expires</span>
                  <Expiry ts={t.expiresAt} now={now} />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Expiry({ ts, now }: { ts: number | null; now: number }) {
  if (ts === null) return <span className="muted">Never</span>;
  const date = new Date(ts);
  const expired = ts <= now;
  return (
    <time className={expired ? "error" : undefined} dateTime={date.toISOString()} title={date.toLocaleString()}>
      {expired ? `Expired ${date.toLocaleDateString()}` : date.toLocaleDateString()}
    </time>
  );
}

function CreateTokenModal({ url, login, onClose }: { url: string; login: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [days, setDays] = useState("");
  const [created, setCreated] = useState<CreateMcpTokenResponse | null>(null);
  const create = useMutation({
    mutationFn: api.createMcpToken,
    // The response holds the plaintext token: drop it from the mutation cache when the dialog closes, not 5 minutes later.
    gcTime: 0,
    onSuccess: (res) => {
      setCreated(res);
      toast("Access token created", { kind: "success" });
      qc.invalidateQueries({ queryKey: ["mcp-tokens"] });
    },
  });

  return (
    <Modal
      title={created ? "Access token created" : "Create access token"}
      // Closing while the request runs, or by accident afterwards, would lose the one-time token: only "Done" closes then.
      onClose={created || create.isPending ? undefined : onClose}
      wide
      footer={
        created ? (
          <button type="button" className="btn primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="btn" disabled={create.isPending} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" form="create-token-form" className="btn primary" disabled={!name.trim() || create.isPending}>
              {create.isPending ? "Creating…" : "Create token"}
            </button>
          </>
        )
      }
    >
      {created ? (
        <div className="token-result">
          <p className="small">
            Token <strong className="token-name">{created.name}</strong> created. It is shown only once; store it now.
          </p>
          <CopyField label="Token" value={created.token} />
          <Snippets url={url} token={created.token} />
        </div>
      ) : (
        <form
          id="create-token-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || create.isPending) return;
            create.mutate({ name: name.trim(), ...(days ? { expiresInDays: Number(days) } : {}) });
          }}
        >
          <FullControlWarning login={login} />
          <label className="field">
            Name
            <input
              autoFocus
              maxLength={MCP_TOKEN_NAME_MAX}
              placeholder="name, e.g. Claude Code on laptop"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field">
            Expires
            <select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="">Never</option>
              {EXPIRY_DAYS.map((d) => (
                <option key={d} value={d}>
                  In {d} days
                </option>
              ))}
            </select>
          </label>
          {create.error && (
            <p className="error" role="alert">
              {errorMessage(create.error)}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
