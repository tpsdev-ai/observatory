import { bootConsole, logout, sessionSig } from "../state/store.js";

export function LoginGate() {
  const session = sessionSig.value;
  const providers = session?.providers ?? [];
  const isUnmapped = Boolean(session?.authenticated && !session.mapped);

  return (
    <main class="login-stage">
      <section class="login-terminal" aria-label="Observatory Access Terminal">
        <div class="login-header">
          <div class="brand-lockup">
            <div class="brand-mark">TPS</div>
            <div>
              <h1>OBSERVATORY {"//"} ACCESS GATE</h1>
              <div class="brand-sub">FAIL-CLOSED OAUTH → FLAIR PRINCIPAL VERIFICATION</div>
            </div>
          </div>
        </div>

        {isUnmapped ? (
          <>
            <div class="diagnostic-box" role="alert">
              <strong>
                ACCESS REFUSED {"//"} {(session?.code ?? "forbidden").toUpperCase()}
              </strong>
              <div>{session?.error}</div>
              {session?.oauthSubject && (
                <div>
                  VERIFIED LOGIN: {session.oauthProvider ?? "oauth"}:{session.oauthSubject}
                </div>
              )}
            </div>
            <div class="form-stack">
              <div class="panel-meta">OPERATOR REMEDY</div>
              <pre class="code-block">
                {`flair mcp enable \\
  --instance <your-flair-url> \\
  --idp-subject ${session?.oauthSubject ?? "<login>"} \\
  --principal <agent-id>`}
              </pre>
            </div>
            <div class="toolbar">
              <button type="button" class="btn btn-primary" onClick={() => void bootConsole()}>
                RE-CHECK MAPPING
              </button>
              <button type="button" class="btn btn-danger" onClick={() => void logout()}>
                SIGN OUT
              </button>
            </div>
          </>
        ) : (
          <>
            <p class="text-muted" style="margin: 0;">
              Authenticate via your instance&apos;s configured OAuth provider. Your login resolves
              strictly through Flair&apos;s active{" "}
              <code class="mono">Credential(kind:&quot;idp&quot;)</code> principal mapping —
              anonymous sessions are denied.
            </p>

            {session?.error && (
              <div class="diagnostic-box" role="alert">
                <strong>CONNECTION NOTICE</strong>
                <div>{session.error}</div>
              </div>
            )}

            <div class="form-stack">
              {providers.length > 0 ? (
                providers.map((p) => (
                  <a
                    key={p.id}
                    id={`oauth-login-${p.id}`}
                    href={p.loginUrl}
                    class="btn btn-primary"
                    style="height: 38px; text-decoration: none;"
                  >
                    AUTHENTICATE WITH {p.label.toUpperCase()}
                  </a>
                ))
              ) : (
                <div class="item-card">
                  <div class="panel-meta">NO OAUTH PROVIDERS DETECTED</div>
                  <div class="text-dim">
                    Configure <code class="mono">@harperfast/oauth</code> credentials (for example{" "}
                    <code class="mono">OAUTH_GITHUB_CLIENT_ID</code> +{" "}
                    <code class="mono">OAUTH_GITHUB_CLIENT_SECRET</code>) or set{" "}
                    <code class="mono">OBSERVATORY_OAUTH_PROVIDERS=github</code>. For strictly local
                    loopback development, set{" "}
                    <code class="mono">OBSERVATORY_DEV_LOCAL_PRINCIPAL=&lt;agent-id&gt;</code>.
                  </div>
                </div>
              )}
            </div>

            <div class="toolbar">
              <button type="button" class="btn btn-sm" onClick={() => void bootConsole()}>
                RETRY HANDSHAKE
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
