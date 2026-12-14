import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { ApiRequestError, api, errorMessage } from "../api";
import { PageHeader, Skeleton, usePageTitle } from "../ui";

/** Password auth mode's sign-in form; the server's `GET /auth/login` redirects here. */
export function Login() {
  usePageTitle("Log in");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, staleTime: Infinity });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: api.login,
    onSuccess: (res) => {
      qc.setQueryData(["me"], res);
      navigate("/flows", { replace: true });
    },
  });

  if (me.error) return <p className="error pad">{errorMessage(me.error)}</p>;
  if (!me.data) {
    return (
      <div className="page login-page">
        <Skeleton />
      </div>
    );
  }
  if (me.data.authMode !== "password" || me.data.user) return <Navigate to="/" replace />;

  return (
    <div className="page login-page">
      <PageHeader title="Agent Orchestrator" subtitle="Log in to continue" />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          login.mutate({ username, password });
        }}
      >
        <label className="field">
          Username
          <input autoFocus autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="field">
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {login.error && (
          <p className="error" role="alert">
            {login.error instanceof ApiRequestError && login.error.status === 401
              ? "Invalid username or password."
              : login.error instanceof ApiRequestError && login.error.status === 429
                ? "Too many failed attempts. Wait a few seconds and try again."
                : errorMessage(login.error)}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={login.isPending}>
          {login.isPending ? "Logging in…" : "Log in"}
        </button>
      </form>
    </div>
  );
}
