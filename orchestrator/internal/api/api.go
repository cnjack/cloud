// Package api exposes the orchestrator's HTTP surface using the standard-library
// router (Go 1.22 http.ServeMux, which supports method + wildcard patterns).
//
// Justification for std net/http over chi: the 1.22 mux covers everything we
// need — `POST /api/v1/...` method routing and `{id}` path wildcards via
// r.PathValue — so a third-party router would add a dependency for no gain. The
// std-lib-first directive applies.
package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/cnjack/jcloud/internal/auth"
	"github.com/cnjack/jcloud/internal/config"
	"github.com/cnjack/jcloud/internal/credentials"
	"github.com/cnjack/jcloud/internal/domain"
	"github.com/cnjack/jcloud/internal/gitcli"
	"github.com/cnjack/jcloud/internal/jtype"
	"github.com/cnjack/jcloud/internal/jtypeoauth"
	"github.com/cnjack/jcloud/internal/k8s"
	"github.com/cnjack/jcloud/internal/kanbancfg"
	"github.com/cnjack/jcloud/internal/modelcfg"
	"github.com/cnjack/jcloud/internal/modeloauth"
	"github.com/cnjack/jcloud/internal/provider"
	"github.com/cnjack/jcloud/internal/sse"
	"github.com/cnjack/jcloud/internal/store"
)

// ArchiveCleaner erases a service's cold workspace object. *objstore.Client is
// the production implementation; the narrow interface keeps API tests local.
type ArchiveCleaner interface {
	Delete(context.Context, string) error
}

// AttachmentObjectStore is the narrow object-store seam for staged run inputs.
// It deliberately exposes no bucket credentials or generic object listing.
type AttachmentObjectStore interface {
	PresignPut(key string, expiry time.Duration) (string, error)
	PresignGet(key string, expiry time.Duration) (string, error)
	Stat(ctx context.Context, key string) (size int64, contentType string, err error)
	Delete(ctx context.Context, key string) error
}

// Server holds the API dependencies.
type Server struct {
	st       store.Store
	cfg      *config.Config
	log      *slog.Logger
	hub      *sse.Hub
	launcher k8s.JobLauncher // used to delete Jobs on cancel; may be nil in API-only mode
	// archiveCleaner removes the deterministic workspace tarball when a service
	// is destructively deleted. Nil when object storage is disabled.
	archiveCleaner  ArchiveCleaner
	attachmentStore AttachmentObjectStore

	// Auth (M2). cipher encrypts identity tokens; oauth is the set of configured
	// login providers keyed by id; stateKey signs the OAuth CSRF state. All are
	// zero/empty when no OAuth provider is configured — the system then runs on
	// CONSOLE_TOKEN alone (backward compatible).
	cipher   *auth.Cipher
	oauth    map[domain.GitProvider]provider.OAuthProvider
	stateKey []byte

	// M3 runner-contract deps: creds resolves the per-run provider token (source
	// bundle + reconcile push/review), git builds source bundles, srcCache caches
	// them. Built in New from cfg + cipher + oauth so no signature churn.
	creds *credentials.Resolver
	// pluginCredentialIssuer issues a CURRENT runtime access credential for an
	// installation captured in a run snapshot. It is deliberately a narrow seam:
	// handlers never see refresh tokens or provider App private keys, and a
	// GitHub App implementation can mint installation tokens without changing
	// the HTTP contract.
	pluginCredentialIssuer credentials.PluginCredentialIssuer
	git                    *gitcli.Git
	srcCache               *sourceCache

	// factory builds a PR client per resolved token for the live PR-status lookup
	// (M5 GET /runs/{id}/pr). Same seam the reconciler uses; a test overrides it
	// with a fake. Never nil in production (built from cfg.GiteaURL in New).
	factory provider.Factory

	// models resolves (and caches) the effective LLM configuration (Feature A).
	// Shared with the reconciler via Models() so a console PUT/DELETE's
	// Invalidate() is immediately visible to Job scheduling. Never nil.
	models     *modelcfg.Resolver
	modelOAuth *modeloauth.Service
	// modelProviderHTTP performs the server-side model-provider verify/catalog
	// probe (GET base_url/models) for BOTH the cluster-admin and the project-owner
	// endpoints. It has a short timeout AND an SSRF dial guard (guardedDialContext)
	// that refuses to connect to loopback/link-local/private/unspecified IPs — the
	// project endpoints are reachable by any project owner, so without the guard
	// they would be a request oracle against the internal network (incl. the cloud
	// metadata endpoint). Replaceable in package tests.
	modelProviderHTTP *http.Client
	// allowPrivateModelHosts disables the modelProviderHTTP SSRF dial guard. It is
	// false in production (the guard is always on) and set true ONLY by the test
	// harness that points providers at an httptest server on 127.0.0.1, so those
	// tests exercise a real probe without the loopback block tripping.
	allowPrivateModelHosts bool

	// kanban resolves the EFFECTIVE cluster jtype kanban config (the base URL
	// only, D36) at REQUEST time from the console-managed DB row, falling back to
	// the JTYPE_BASE_URL env (D27). Shared with the reconciler + poller via
	// Kanban() so a console PUT/DELETE's Invalidate() takes effect WITHOUT a
	// restart and all three build clients from one HTTP pool. Never nil.
	kanban *kanbancfg.Resolver
	// boardValidatorFor builds a board validator (column fetch) from a resolved
	// jtype Factory + token, used to validate a kanban_link's trigger/done columns
	// at create time. Production wraps *jtype.Factory.Client; a test injects a fake
	// (ignoring the factory) so column validation is exercised without HTTP.
	boardValidatorFor func(f *jtype.Factory, token string) boardValidator
	agentBoardCache   *agentBoardMetadataCache
	// jtypeDiscoveryFor builds a jtype discovery client (workspace + board pickers,
	// D29) from a resolved Factory + token. Production wraps *jtype.Factory.Client;
	// a test injects a fake so the owner-only discovery endpoints are exercised
	// without HTTP. The effective token is used but NEVER serialized to the caller.
	jtypeDiscoveryFor func(f *jtype.Factory, token string) jtypeDiscovery
	// boardProxyFor builds a raw jtype document-API proxy (the member+ board embed,
	// D31) from a resolved Factory + token. Production wraps *jtype.Factory.Client;
	// a test injects a fake so the proxy endpoints are exercised without HTTP. The
	// effective token is applied as a Bearer header inside ProxyDocumentAPI but is
	// NEVER serialized to the caller.
	boardProxyFor func(f *jtype.Factory, token string) jtypeBoardProxy
	// probeProviderConfig verifies a cluster Provider's real external boundary.
	// Tests replace it with a local upstream; production decrypts only the
	// GitHub App private key required for the App-JWT check.
	probeProviderConfig func(context.Context, *domain.ProviderConfig) (provider.ConfigProbeResult, error)

	// connects is the in-memory registry of pending "Connect with jtype" OAuth
	// device flows (D28); no DB persistence — a restart drops in-flight flows.
	connects *connectRegistry
	// deviceFlows is the in-memory registry of pending jcode device-code logins
	// (docs/17 §3); same no-persistence rationale as connects.
	deviceFlows *deviceFlowRegistry
	// oauthClientFor builds a jtype OAuth device-flow client for a base URL.
	// Production wires the confidential full-scope client; tests inject a fake.
	oauthClientFor func(baseURL string) oauthClient
	// validateJtypeToken proves a newly minted full token can list the user's
	// workspaces before the UI is allowed to call the connection complete.
	validateJtypeToken func(ctx context.Context, token string) error

	// Session next-prompt long-poll timings (D22). Zero => the package defaults
	// (25s hold / 500ms poll). Overridable by tests that need a fast hold.
	nextPromptHold time.Duration
	nextPromptPoll time.Duration

	// Device relay (docs/17 §4): deviceHub fans out device-level stream events
	// to the client SSE endpoint, keyed by device id. Never nil (built in New).
	deviceHub *sse.DeviceHub
	// Device command long-poll timings. Zero => the package defaults (30s max
	// hold / 500ms tick). Overridable by tests that need a fast hold.
	devicePollMaxHold time.Duration
	devicePollTick    time.Duration
	// Device pairing expiry window. Zero => domain.DevicePairingWindow (10m).
	// Overridable by tests that exercise the expiry branch without sleeping.
	devicePairingWindow time.Duration
	// Pairing-offer validity window (M11 scan-to-pair). Zero =>
	// domain.DevicePairingOfferWindow (10m). Test-overridable.
	devicePairingOfferWindow time.Duration

	// usageWriteSlots bounds asynchronous usage persistence. Capture must never
	// delay or fail an otherwise healthy provider response.
	usageWriteSlots chan struct{}
}

// boardValidator is the slice of *jtype.Client the admin link API needs to
// validate trigger/done column names against a live board.
type boardValidator interface {
	GetBoard(ctx context.Context, workspace, boardRef string) (*jtype.Board, error)
}

// jtypeDiscovery is the slice of *jtype.Client the owner-only discovery endpoints
// use to populate the console's workspace + board pickers (D29).
type jtypeDiscovery interface {
	ListWorkspaces(ctx context.Context) ([]jtype.Workspace, error)
	ListDocuments(ctx context.Context, workspace string) ([]jtype.Doc, error)
	GetDocument(ctx context.Context, workspace, documentID string) (*jtype.Document, error)
	GetBoard(ctx context.Context, workspace, boardRef string) (*jtype.Board, error)
	GetBoardByDoc(ctx context.Context, workspace, docID string) (*jtype.Board, error)
}

// New builds a Server. launcher may be nil (K8s disabled). The token cipher and
// OAuth provider registry are built from cfg, so no OAuth config => empty
// registry => auth endpoints report no providers and CONSOLE_TOKEN still works.
func New(st store.Store, cfg *config.Config, log *slog.Logger, hub *sse.Hub, launcher k8s.JobLauncher) *Server {
	s := &Server{
		st: st, cfg: cfg, log: log, hub: hub, launcher: launcher,
		usageWriteSlots: make(chan struct{}, 64),
	}

	// Token cipher (nil when JCLOUD_MASTER_KEY is unset). config.Load has already
	// validated the key when any provider is configured.
	if c, err := auth.NewCipher(cfg.MasterKey); err != nil {
		log.Error("auth token cipher disabled: invalid JCLOUD_MASTER_KEY", "err", err)
	} else {
		s.cipher = c
	}

	// OAuth provider registry.
	s.oauth = buildOAuthProviders(cfg.OAuthProviders)

	// Derive the HMAC key that signs OAuth state from the token key so it is
	// stable across restarts (a cookie mid-flow survives a rollout). Falls back to
	// a per-process random key when no token key is set (no providers => unused).
	if kb, err := auth.DecodeTokenKey(cfg.MasterKey); err == nil {
		h := sha256.Sum256(append(kb, []byte("jcloud-oauth-state")...))
		s.stateKey = h[:]
	} else {
		rk := make([]byte, 32)
		_, _ = rand.Read(rk)
		s.stateKey = rk
	}

	// M3 runner-contract stack: the credential resolver (shared with the
	// reconciler via Credentials()), the git CLI wrapper, and the source-bundle
	// cache. cipher/oauth may be nil/empty; the resolver then offers only the
	// gitea PAT fallback.
	s.creds = credentials.NewResolver(st, s.cipher, s.oauth, cfg.GiteaToken, log)
	s.pluginCredentialIssuer = s.creds
	s.git = gitcli.New()
	s.srcCache = newSourceCache(cfg.SourceBundleTTL)
	// PR-status client factory (M5). Shares the same builder the reconciler uses;
	// a deployment without a provider simply reports state="unknown" per PR.
	s.factory = provider.NewFactory(cfg.GiteaURL)
	// Effective-model resolver (Feature A): one cached instance for every gate
	// (run create/retry/review, webhook, and — via Models() — the reconciler).
	s.models = modelcfg.NewResolver(st, s.cipher, cfg)
	s.modelOAuth = modeloauth.New(st, s.cipher)
	// Provider verify/catalog probe client. The transport's DialContext carries the
	// SSRF guard (see ssrf.go); the guard reads s.allowPrivateModelHosts at dial
	// time so a test can opt out for an httptest (127.0.0.1) upstream.
	s.modelProviderHTTP = &http.Client{
		Timeout: 8 * time.Second,
		Transport: &http.Transport{
			DialContext:           guardedDialContext(func() bool { return s.allowPrivateModelHosts }),
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          100,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
		},
	}
	// D27 — effective cluster jtype kanban config resolver (DB row set from the
	// console > JTYPE_BASE_URL env; base URL only, D36). One cached instance
	// shared with the poller + reconciler via Kanban(); a console write
	// Invalidate()s it so a stored base URL takes effect without a restart
	// (fail-visible: never a silent no-op).
	s.kanban = kanbancfg.NewResolver(st, cfg)
	// Default board validator: build a token-bound jtype client off the resolved
	// factory. Overridden by tests with a fake that ignores the factory.
	s.boardValidatorFor = func(f *jtype.Factory, token string) boardValidator { return f.Client(token) }
	s.agentBoardCache = newAgentBoardMetadataCache(30*time.Second, 128)
	// Default jtype discovery client (D29 pickers): same token-bound client; tests
	// override with a fake.
	s.jtypeDiscoveryFor = func(f *jtype.Factory, token string) jtypeDiscovery { return f.Client(token) }
	// Default board embed proxy (D31): the same token-bound client, which carries
	// ProxyDocumentAPI; tests override with a fake.
	s.boardProxyFor = func(f *jtype.Factory, token string) jtypeBoardProxy { return f.Client(token) }
	s.probeProviderConfig = s.probeProviderConfiguration
	// D28 — "Connect with jtype" OAuth device flow: an in-memory registry of
	// pending flows + the jtype OAuth device-flow client seam (overridden by tests).
	s.connects = newConnectRegistry()
	s.oauthClientFor = func(baseURL string) oauthClient {
		return jtypeoauth.NewFullClient(
			baseURL,
			cfg.JtypeOAuthClientID,
			cfg.JtypeOAuthClientSecret,
			nil,
		)
	}
	s.validateJtypeToken = func(ctx context.Context, token string) error {
		f, ok := s.kanban.Factory(ctx)
		if !ok {
			return errors.New("jtype integration is not configured")
		}
		_, err := f.Client(token).ListWorkspaces(ctx)
		return err
	}
	// docs/17 — jcode device login: pending RFC 8628 flows live in memory only.
	s.deviceFlows = newDeviceFlowRegistry()
	// docs/17 §4 — device relay: the device-level SSE fan-out hub (client stream).
	s.deviceHub = sse.NewDeviceHub()
	return s
}

// WithArchiveCleaner wires object-storage cleanup into destructive service
// deletion. It is separate from New so main can share one objstore client with
// both the API and reconciler.
func (s *Server) WithArchiveCleaner(cleaner ArchiveCleaner) *Server {
	s.archiveCleaner = cleaner
	return s
}

func (s *Server) WithAttachmentObjectStore(objectStore AttachmentObjectStore) *Server {
	s.attachmentStore = objectStore
	return s
}

// Cipher exposes the token cipher (nil when JCLOUD_MASTER_KEY is unset) so callers
// that need to seal/open per-link jtype PATs share the API's instance.
func (s *Server) Cipher() *auth.Cipher { return s.cipher }

// Kanban exposes the shared cluster-kanban-config resolver so the poller +
// reconciler resolve the effective jtype config (base URL only, D36) through
// the SAME cache the API invalidates on a console PUT/DELETE (D27).
func (s *Server) Kanban() *kanbancfg.Resolver { return s.kanban }

// JtypeDecrypt returns the per-link token decrypt function (the cipher's
// DecryptString), or nil when no cipher is configured — passed to the poller +
// writeback so a link's encrypted PAT is opened the same way it was sealed.
func (s *Server) JtypeDecrypt() func([]byte) (string, error) {
	if s.cipher == nil {
		return nil
	}
	return s.cipher.DecryptString
}

// Credentials exposes the shared credential resolver so the reconciler resolves
// per-run tokens with the same config the API uses.
func (s *Server) Credentials() *credentials.Resolver { return s.creds }

// Git exposes the git CLI wrapper (source bundle / branch push) so the
// reconciler pushes with the same binary the source endpoint uses.
func (s *Server) Git() *gitcli.Git { return s.git }

// Models exposes the shared model-config resolver so the reconciler resolves
// the effective LLM config through the SAME cache the API invalidates on
// PUT/DELETE (Feature A).
func (s *Server) Models() *modelcfg.Resolver { return s.models }

// buildOAuthProviders constructs the login providers from config. Unknown ids
// are skipped defensively (config only emits gitea/github/gitlab).
func buildOAuthProviders(cfgs []config.OAuthProviderConfig) map[domain.GitProvider]provider.OAuthProvider {
	out := map[domain.GitProvider]provider.OAuthProvider{}
	for _, pc := range cfgs {
		oc := provider.OAuthConfig{
			ClientID:     pc.ClientID,
			ClientSecret: pc.ClientSecret,
			ExternalURL:  pc.ExternalURL,
			InternalURL:  pc.InternalURL,
		}
		switch domain.GitProvider(pc.ID) {
		case domain.ProviderGitea:
			out[domain.ProviderGitea] = provider.NewGiteaOAuth(oc)
		case domain.ProviderGitHub:
			out[domain.ProviderGitHub] = provider.NewGitHubAppOAuth(oc)
		case domain.ProviderGitLab:
			out[domain.ProviderGitLab] = provider.NewGitLabOAuth(oc)
		}
	}
	return out
}

// Handler builds the full route tree with middleware applied.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Health (unauthenticated).
	mux.HandleFunc("GET /healthz", s.handleHealth)
	// Public encrypted Artifact snapshots. These routes never receive the URL
	// fragment key and deliberately bypass auth/onboarding.
	mux.HandleFunc("GET /api/v1/shared-artifacts/{shareID}", s.handleGetSharedArtifact)
	mux.HandleFunc("GET /api/v1/shared-artifacts/{shareID}/content", s.handleGetSharedArtifactContent)

	// Provider webhooks are always present and authenticate against the
	// DB-backed cluster Provider config. A missing/invalid config is fail-visible;
	// the legacy process-wide WEBHOOK_SECRET is not consulted.
	mux.HandleFunc("POST /webhooks/github", s.handlePluginWebhook)
	mux.HandleFunc("POST /webhooks/gitea/{binding}", s.handlePluginWebhook)
	mux.HandleFunc("POST /webhooks/gitlab/{binding}", s.handlePluginWebhook)

	// Auth endpoints (multitenant blueprint §2). Provider list + login start +
	// callback are unauthenticated (they establish the session); link/logout/me
	// require an existing principal.
	mux.HandleFunc("GET /auth/providers", s.handleAuthProviders)
	// Bootstrap is deliberately open only while no setup has completed. The
	// approved product decision makes the first visitor the initial configurator.
	mux.HandleFunc("GET /api/v1/setup", s.handleGetSetup)
	mux.HandleFunc("PUT /api/v1/setup", s.handlePutSetup)
	mux.HandleFunc("GET /auth/login/{provider}", s.handleAuthLogin)
	mux.HandleFunc("GET /auth/callback/{provider}", s.handleAuthCallback)
	mux.Handle("GET /auth/link/{provider}", s.authed(s.handleAuthLink))
	mux.Handle("POST /auth/logout", s.authed(s.handleAuthLogout))
	mux.Handle("GET /auth/mobile-handoff", s.authed(s.handleAuthMobileHandoff))
	mux.Handle("GET /api/v1/me", s.authed(s.handleMe))

	// jcode device login (docs/17 §3 — RFC 8628 device-code flow). code/token
	// are unauthenticated (the CLI has no credential yet — the device_code IS
	// the credential); authorize requires a console session. The browser side of
	// the flow is the console's /device route, not an orchestrator page.
	mux.HandleFunc("POST /auth/device/code", s.handleDeviceCode)
	mux.HandleFunc("POST /auth/device/token", s.handleDeviceToken)
	mux.Handle("POST /auth/device/authorize", s.authed(s.handleDeviceAuthorize))
	mux.Handle("GET /auth/device/authorize", s.authed(s.handleGetDeviceAuthorize))

	// Read-only admin snapshot for the cluster-admin console view (11-api.md §
	// "System / admin"). Never returns a secret.
	mux.Handle("GET /api/v1/system", s.authed(s.handleGetSystem))

	// Runner-image prewarm (console Cluster page "sync runner image"):
	// (re)assert the prewarm DaemonSet and force every node to re-pull the
	// current RUNNER_IMAGE. Cluster-admin only (enforced in the handler).
	mux.Handle("POST /api/v1/system/runner-image/prewarm", s.authed(s.handlePrewarmRunnerImage))

	// Model catalog (D21). CRUD + per-model project grants are cluster-admin only
	// (enforced in the handlers). The plaintext API key is never returned; the
	// base_url is admin-only detail. Members read the models granted to a project
	// via GET /projects/{id}/models below.
	mux.Handle("GET /api/v1/system/models", s.authed(s.handleListModels))
	mux.Handle("POST /api/v1/system/models", s.authed(s.handleCreateModel))
	mux.Handle("PATCH /api/v1/system/models/{id}", s.authed(s.handleUpdateModel))
	mux.Handle("DELETE /api/v1/system/models/{id}", s.authed(s.handleDeleteModel))
	mux.Handle("PUT /api/v1/system/models/{id}/grants/{projectID}", s.authed(s.handleGrantModel))
	mux.Handle("DELETE /api/v1/system/models/{id}/grants/{projectID}", s.authed(s.handleRevokeModel))
	mux.Handle("PUT /api/v1/system/models/{id}/account-grants/{userID}", s.authed(s.handleGrantModelToAccount))
	mux.Handle("DELETE /api/v1/system/models/{id}/account-grants/{userID}", s.authed(s.handleRevokeModelFromAccount))
	mux.Handle("GET /api/v1/system/models/{id}/pricing-revisions", s.authed(s.handleListModelPricingRevisions))
	mux.Handle("POST /api/v1/system/models/{id}/pricing-revisions", s.authed(s.handleCreateModelPricingRevision))
	// Provider-owned model catalog. Credentials are write-only; verification and
	// catalog errors are typed and never replaced with synthetic model data.
	mux.Handle("GET /api/v1/system/model-providers", s.authed(s.handleListModelProviders))
	mux.Handle("POST /api/v1/system/model-providers", s.authed(s.handleCreateModelProvider))
	mux.Handle("PATCH /api/v1/system/model-providers/{id}", s.authed(s.handleUpdateModelProvider))
	mux.Handle("DELETE /api/v1/system/model-providers/{id}", s.authed(s.handleDeleteModelProvider))
	mux.Handle("POST /api/v1/system/model-providers/{id}/verify", s.authed(s.handleVerifyModelProvider))
	mux.Handle("GET /api/v1/system/model-providers/{id}/catalog", s.authed(s.handleModelProviderCatalog))
	mux.Handle("POST /api/v1/system/model-providers/{id}/models", s.authed(s.handleCreateProviderModel))

	// User search (any logged-in user; for the add-member picker).
	mux.Handle("GET /api/v1/users", s.authed(s.handleSearchUsers))

	// Device relay client API (docs/17 §4.3) — the console/mobile view of the
	// caller's OWN devices (session auth; ownership enforced per handler). The
	// stream endpoint also accepts ?access_token= (browser EventSource cannot
	// set a header — same rationale as the run stream).
	mux.Handle("GET /api/v1/devices", s.authed(s.handleListDevices))
	mux.Handle("GET /api/v1/account/settings", s.authed(s.handleGetAccountSettings))
	mux.Handle("GET /api/v1/account/usage", s.authed(s.handleGetAccountUsage))
	mux.Handle("GET /api/v1/account/profile", s.authed(s.handleGetAccountProfile))
	mux.Handle("PUT /api/v1/account/profile", s.authed(s.handleUpdateAccountProfile))
	mux.Handle("GET /api/v1/account/models", s.authed(s.handleListAccountModels))
	mux.Handle("POST /api/v1/account/model-providers/chatgpt", s.authed(s.handleCreateChatGPTProvider))
	mux.Handle("GET /api/v1/account/model-providers/{id}/authorization", s.authed(s.handleModelAuthorization))
	mux.Handle("POST /api/v1/account/model-providers/{id}/authorization", s.authed(s.handleModelAuthorization))
	mux.Handle("POST /api/v1/account/model-providers/{id}/authorization/poll", s.authed(s.handleModelAuthorization))
	mux.Handle("DELETE /api/v1/account/model-providers/{id}/authorization", s.authed(s.handleModelAuthorization))
	mux.Handle("GET /api/v1/account/model-providers", s.authed(s.handleListModelProviders))
	mux.Handle("POST /api/v1/account/model-providers", s.authed(s.handleCreateModelProvider))
	mux.Handle("PATCH /api/v1/account/model-providers/{id}", s.authed(s.handleUpdateModelProvider))
	mux.Handle("DELETE /api/v1/account/model-providers/{id}", s.authed(s.handleDeleteModelProvider))
	mux.Handle("POST /api/v1/account/model-providers/{id}/verify", s.authed(s.handleVerifyModelProvider))
	mux.Handle("GET /api/v1/account/model-providers/{id}/catalog", s.authed(s.handleModelProviderCatalog))
	mux.Handle("POST /api/v1/account/model-providers/{id}/models", s.authed(s.handleCreateProviderModel))
	mux.Handle("PATCH /api/v1/account/model-providers/{id}/models/{mid}", s.authed(s.handleUpdateProjectProviderModel))
	mux.Handle("DELETE /api/v1/account/model-providers/{id}/models/{mid}", s.authed(s.handleDeleteProjectProviderModel))

	mux.Handle("GET /api/v1/account/repositories", s.authed(s.handleListAccountRepositories))
	mux.Handle("GET /api/v1/account/repositories/{provider}/{repo}/branches", s.authed(s.handleListAccountRepositoryBranches))
	mux.Handle("POST /api/v1/account/repositories/{provider}/{repo}/attachments/intents", s.authed(s.handleCreateAccountAttachmentIntent))
	mux.Handle("POST /api/v1/account/tasks", s.authed(s.handleCreateAccountTask))
	mux.Handle("PUT /api/v1/account/settings", s.authed(s.handlePutAccountSettings))
	mux.Handle("GET /api/v1/devices/{id}", s.authed(s.handleGetDevice))
	mux.Handle("DELETE /api/v1/devices/{id}", s.authed(s.handleDeleteDevice))
	mux.Handle("GET /api/v1/devices/{id}/sessions", s.authed(s.handleListDeviceSessions))
	mux.Handle("GET /api/v1/devices/{id}/sessions/{sid}/events", s.authed(s.handleListDeviceSessionEvents))
	// Compatibility tombstone: cloud/mobile never own conversation deletion.
	// Keeping an explicit 405 prevents older clients from interpreting a generic
	// 404 as a transient routing failure and retrying a destructive request.
	mux.Handle("DELETE /api/v1/devices/{id}/sessions/{sid}", s.authed(s.handleRejectDeviceSessionDelete))
	mux.Handle("POST /api/v1/devices/{id}/workspace/browse", s.authed(s.handleDeviceBrowseWorkspace))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/control", s.authed(s.handleDeviceSessionControl))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/changes", s.authed(s.handleDeviceSessionChanges))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/draft-pr/preview", s.authed(s.handleDeviceSessionDraftPreview))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/draft-pr", s.authed(s.handleDeviceSessionDraftPR))
	mux.Handle("GET /api/v1/devices/{id}/commands/{cid}", s.authed(s.handleGetDeviceCommand))
	mux.Handle("GET /api/v1/devices/{id}/stream", s.authedStream(s.handleDeviceStream))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/messages", s.authed(s.handleDeviceSendMessage))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/stop", s.authed(s.handleDeviceStopSession))
	mux.Handle("POST /api/v1/devices/{id}/sessions/{sid}/approval", s.authed(s.handleDeviceApproval))
	// Device pairing — CEK distribution (docs/17 §6.3): the client requests a
	// pairing and polls its state; the device decides over the internal API.
	mux.Handle("POST /api/v1/devices/{id}/pairings", s.authed(s.handleCreateDevicePairing))
	mux.Handle("GET /api/v1/devices/{id}/pairings", s.authed(s.handleListClientDevicePairings))
	mux.Handle("GET /api/v1/devices/{id}/pairings/{pid}", s.authed(s.handleGetDevicePairing))
	mux.Handle("POST /api/v1/devices/{id}/pairings/{pid}/respond", s.authed(s.handleRespondClientDevicePairing))
	// Pairing offers (docs/17 §6.3 — M11 scan-to-pair): the device mints a
	// single-use offer (internal API), the QR-scanning client claims it.
	mux.Handle("POST /api/v1/pairing-offers/{offer_id}/claim", s.authed(s.handleClaimPairingOffer))

	mux.Handle("POST /api/v1/projects", s.authed(s.handleCreateProject))
	mux.Handle("GET /api/v1/projects", s.authed(s.handleListProjects))
	mux.Handle("GET /api/v1/projects/{id}", s.authed(s.handleGetProject))
	mux.Handle("GET /api/v1/projects/{id}/usage", s.authed(s.handleGetProjectUsage))
	mux.Handle("PATCH /api/v1/projects/{id}", s.authed(s.handleUpdateProject))
	mux.Handle("DELETE /api/v1/projects/{id}", s.authed(s.handleDeleteProject))

	// Project Plugin platform. These routes replace the legacy integration and
	// per-board Kanban configuration surfaces for new Console clients.
	// Canonical Project Plugin provider configuration contract.
	mux.Handle("GET /api/v1/system/providers", s.authed(s.handleListProviderConfigs))
	mux.Handle("GET /api/v1/system/providers/{provider}", s.authed(s.handleGetProviderConfig))
	mux.Handle("PUT /api/v1/system/providers/{provider}", s.authed(s.handlePutProviderConfig))
	mux.Handle("POST /api/v1/system/providers/{provider}/test", s.authed(s.handleTestProviderConfig))
	mux.Handle("GET /api/v1/system/providers/{provider}/impact", s.authed(s.handleProviderConfigImpact))
	mux.Handle("GET /api/v1/projects/{id}/plugins", s.authed(s.handleListProjectPlugins))
	mux.Handle("POST /api/v1/projects/{id}/plugins/{provider}/connect", s.authed(s.handleConnectProjectPlugin))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/connect/{connectID}", s.authed(s.handlePollJTypePluginConnect))
	mux.Handle("GET /api/v1/projects/{id}/plugins/jtype/connect/{connectID}", s.authed(s.handlePollJTypePluginConnect))
	mux.Handle("GET /api/v1/projects/{id}/plugins/github/installations", s.authed(s.handleListGitHubAppInstallations))
	mux.Handle("GET /api/v1/projects/{id}/plugins/github/installations/{github_installation}/consent", s.authed(s.handlePreviewGitHubAppInstallationConsent))
	mux.Handle("POST /api/v1/projects/{id}/plugins/github/installations/{github_installation}/select", s.authed(s.handleSelectGitHubAppInstallation))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/impact", s.authed(s.handlePluginImpact))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/audit", s.authed(s.handlePluginAudit))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/repositories", s.authed(s.handleListPluginRepositories))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/workspaces", s.authed(s.handleListPluginWorkspaces))
	mux.Handle("GET /api/v1/projects/{id}/plugins/{installation}/boards", s.authed(s.handleListPluginBoards))
	mux.Handle("PATCH /api/v1/plugins/{installation}", s.authed(s.handleUpdateProjectPlugin))
	mux.Handle("DELETE /api/v1/plugins/{installation}", s.authed(s.handleDeleteProjectPlugin))
	mux.Handle("GET /api/v1/providers/{provider}/capabilities", s.authed(s.handleProviderCapabilities))

	// Project Automations are explicit SCM and Cron policies. JType Kanban is a
	// service affordance with an implicit, default trigger managed below.
	mux.Handle("GET /api/v1/projects/{id}/automations", s.authed(s.handleListPluginAutomations))
	mux.Handle("POST /api/v1/projects/{id}/automations", s.authed(s.handleCreatePluginAutomation))
	mux.Handle("GET /api/v1/automations/{aid}", s.authed(s.handleGetPluginAutomation))
	mux.Handle("PATCH /api/v1/automations/{aid}", s.authed(s.handleUpdatePluginAutomation))
	mux.Handle("DELETE /api/v1/automations/{aid}", s.authed(s.handleDeletePluginAutomation))
	mux.Handle("GET /api/v1/automations/{aid}/executions", s.authed(s.handleListAutomationExecutions))
	mux.Handle("GET /api/v1/automations/{aid}/usage", s.authed(s.handleGetAutomationUsage))
	mux.Handle("POST /api/v1/automations/{aid}/executions", s.authed(s.handleRunAutomationNow))
	mux.Handle("GET /api/v1/automations/{aid}/executions/{eid}", s.authed(s.handleGetAutomationExecution))
	mux.Handle("GET /api/v1/repositories/{id}/agent-board", s.authed(s.handleGetServiceKanban))
	mux.Handle("GET /api/v1/repositories/{id}/usage", s.authed(s.handleGetServiceUsage))
	mux.Handle("GET /api/v1/repositories/{id}/agent-board/policy", s.authed(s.handleGetServiceKanbanPolicy))
	mux.Handle("GET /api/v1/repositories/{id}/agent-board/card-executions", s.authed(s.handleGetServiceKanbanCardExecutions))
	mux.Handle("POST /api/v1/repositories/{id}/agent-board/occurrences", s.authed(s.handleCreateServiceKanbanOccurrence))
	mux.Handle("PUT /api/v1/repositories/{id}/agent-board", s.authed(s.handlePutServiceKanban))
	mux.Handle("DELETE /api/v1/repositories/{id}/agent-board", s.authed(s.handleDeleteServiceKanban))
	mux.Handle("GET /api/v1/projects/{id}/kanban/board/links", s.authed(s.handleListBoardEmbedLinks))
	mux.Handle("GET /api/v1/projects/{id}/kanban/board/documents", s.authed(s.handleBoardListDocuments))
	mux.Handle("GET /api/v1/projects/{id}/kanban/board/documents/{docID}", s.authed(s.handleBoardGetDocument))
	mux.Handle("POST /api/v1/projects/{id}/kanban/board/documents/save", s.authed(s.handleBoardSaveDocument))

	// Models a project is granted (D21). Member+; returns only id/name/model_name
	// (never the base_url or key) plus an env_fallback flag for the ModelGate.
	mux.Handle("GET /api/v1/projects/{id}/models", s.authed(s.handleListProjectModels))

	// Project-owned model providers + models (M1) — the project's own provider
	// manager (jcode parity), usable by all its services. Listing is member+; every
	// mutation is owner-managed. The api_key and custom headers are write-only
	// (echoed only as api_key_set / headers_set); base_url is owner/member-visible.
	// Every {pid}/{mid} handler asserts the row's project_id equals {id}, so a
	// cluster-global row (project_id NULL) or another project's row is a 404 — these
	// routes can never reach outside the project's own scope. A mutation
	// Invalidate()s the shared model resolver so the change takes effect at once.
	mux.Handle("GET /api/v1/projects/{id}/model-providers", s.authed(s.handleListProjectModelProviders))
	mux.Handle("POST /api/v1/projects/{id}/model-providers", s.authed(s.handleCreateProjectModelProvider))
	mux.Handle("PATCH /api/v1/projects/{id}/model-providers/{pid}", s.authed(s.handleUpdateProjectModelProvider))
	mux.Handle("DELETE /api/v1/projects/{id}/model-providers/{pid}", s.authed(s.handleDeleteProjectModelProvider))
	mux.Handle("POST /api/v1/projects/{id}/model-providers/{pid}/verify", s.authed(s.handleVerifyProjectModelProvider))
	mux.Handle("GET /api/v1/projects/{id}/model-providers/{pid}/catalog", s.authed(s.handleProjectModelProviderCatalog))
	mux.Handle("POST /api/v1/projects/{id}/model-providers/{pid}/models", s.authed(s.handleCreateProjectProviderModel))
	mux.Handle("PATCH /api/v1/projects/{id}/model-providers/{pid}/models/{mid}", s.authed(s.handleUpdateProjectProviderModel))
	mux.Handle("DELETE /api/v1/projects/{id}/model-providers/{pid}/models/{mid}", s.authed(s.handleDeleteProjectProviderModel))

	// Project-scoped API keys (F12 / D24) — a revocable automation credential
	// bound to exactly one project, replacing the CONSOLE_TOKEN borrow-pattern
	// for external/CI use. Management is owner-only; a principal authenticated
	// BY a key can never call these routes itself (see api/apikeys.go / D24 "no
	// self-renewal privilege escalation"). The plaintext is returned once, at
	// creation, and never again.
	mux.Handle("GET /api/v1/projects/{id}/apikeys", s.authed(s.handleListAPIKeys))
	mux.Handle("POST /api/v1/projects/{id}/apikeys", s.authed(s.handleCreateAPIKey))
	mux.Handle("DELETE /api/v1/projects/{id}/apikeys/{keyID}", s.authed(s.handleRevokeAPIKey))

	// Project members (owner/cluster-admin manage).
	mux.Handle("GET /api/v1/projects/{id}/members", s.authed(s.handleListMembers))
	mux.Handle("POST /api/v1/projects/{id}/members", s.authed(s.handleAddMember))
	mux.Handle("DELETE /api/v1/projects/{id}/members/{userID}", s.authed(s.handleRemoveMember))

	// Repository is the public execution target. Project/Service remain storage
	// and policy implementation details only.
	mux.Handle("POST /api/v1/projects/{id}/repositories", s.authed(s.handleCreateService))
	mux.Handle("GET /api/v1/projects/{id}/repositories", s.authed(s.handleListServices))
	mux.Handle("GET /api/v1/repositories", s.authed(s.handleListRepositories))
	mux.Handle("GET /api/v1/repositories/{id}", s.authed(s.handleGetRepository))
	mux.Handle("PATCH /api/v1/repositories/{id}", s.authed(s.handleUpdateService))
	mux.Handle("DELETE /api/v1/repositories/{id}", s.authed(s.handleDeleteService))
	// Branches are discovered from the Repository's bound project plugin with a
	// server-issued credential; the browser never receives a Git token.
	mux.Handle("GET /api/v1/repositories/{id}/branches", s.authed(s.handleListServiceBranches))
	mux.Handle("POST /api/v1/repositories/{id}/runs", s.authed(s.handleCreateServiceRun))
	mux.Handle("POST /api/v1/repositories/{id}/attachments/intents", s.authed(s.handleCreateAttachmentIntent))
	mux.Handle("PUT /api/v1/repositories/{id}/attachments/{stage}/content", s.authed(s.handleUploadAttachmentContent))
	mux.Handle("GET /api/v1/repositories/{id}/runs", s.authed(s.handleListServiceRuns))

	// Run creation is service-scoped only (above); listing stays project-scoped.
	mux.Handle("GET /api/v1/projects/{id}/runs", s.authed(s.handleListRuns))
	mux.Handle("GET /api/v1/runs", s.authed(s.handleListRuns))
	mux.Handle("GET /api/v1/runs/{id}", s.authed(s.handleGetRun))
	mux.Handle("GET /api/v1/runs/{id}/events", s.authed(s.handleListEvents))
	// SSE stream also accepts a session/console token via ?access_token= because a
	// browser EventSource cannot set an Authorization header (see 11-api.md §2.3).
	mux.Handle("GET /api/v1/runs/{id}/stream", s.authedStream(s.handleStream))
	mux.Handle("GET /api/v1/runs/{id}/artifact", s.authedStream(s.handleGetArtifact))
	mux.Handle("POST /api/v1/runs/{id}/cancel", s.authed(s.handleCancelRun))
	mux.Handle("POST /api/v1/runs/{id}/retry", s.authed(s.handleRetryRun))
	// Session resume (F9b / D23 ①②): continue a FINISHED session run in a new run
	// that reloads the same ACP session. member+ (same as dispatch/retry).
	mux.Handle("POST /api/v1/runs/{id}/resume", s.authed(s.handleResumeRun))
	// Multi-turn session (D22): feed a follow-up message to a session run, or wind
	// the session down. member+ (same as run dispatch).
	mux.Handle("POST /api/v1/runs/{id}/messages", s.authed(s.handleSendMessage))
	mux.Handle("POST /api/v1/runs/{id}/finish", s.authed(s.handleFinishSession))
	// Session permission approval (F8b / D22): answer a pending permission
	// request of a permission_mode=approval session. member+ (a decision is a
	// mutation; viewers get read-only cards).
	mux.Handle("POST /api/v1/runs/{id}/permission-response", s.authed(s.handlePermissionResponse))
	// PR review (M5): request an AI review of a succeeded agent run's PR, and read
	// the PR's live state + its review runs. review is a mutation (member+); the
	// pr view is read-only (viewer+).
	mux.Handle("POST /api/v1/runs/{id}/review", s.authed(s.handleRequestReview))
	mux.Handle("GET /api/v1/runs/{id}/pr", s.authed(s.handleGetPR))

	// Internal endpoints — require the per-run RUN_TOKEN.
	mux.Handle("POST /internal/v1/runs/{id}/events", s.runToken(s.handleIngestEvents))
	// The runner credential sidecar polls this endpoint using the same RUN_TOKEN
	// as the other internal endpoints. It returns credentials for immutable
	// run snapshots only, so disabling an installation blocks NEW runs while an
	// already-running pod can finish and refresh its short-lived config.
	mux.Handle("GET /internal/v1/runs/{id}/plugins/credentials", s.runToken(s.handleRunPluginCredentials))
	// jcode device uplink (docs/17 §4.1/§4.2) — authenticated by the device token
	// (the "jcd_" Bearer resolves to a device principal in resolvePrincipal;
	// requireDevice rejects anything else).
	mux.Handle("POST /internal/v1/device/register", s.authed(s.handleDeviceRegister))
	mux.Handle("POST /internal/v1/device/heartbeat", s.authed(s.handleDeviceHeartbeat))
	mux.Handle("POST /internal/v1/device/sessions", s.authed(s.handleDeviceSessionsUpsert))
	mux.Handle("POST /internal/v1/device/sessions/{sid}/events", s.authed(s.handleDeviceSessionEvents))
	mux.Handle("POST /internal/v1/device/sessions/{sid}/ephemeral", s.authed(s.handleDeviceSessionEphemeral))
	mux.Handle("GET /internal/v1/device/poll", s.authed(s.handleDevicePoll))
	mux.Handle("POST /internal/v1/device/commands/{id}/ack", s.authed(s.handleDeviceCommandAck))
	// Pairing decisions + token self-revocation (docs/17 §6.3 / §3.3).
	mux.Handle("GET /internal/v1/device/pairings", s.authed(s.handleListDevicePairings))
	mux.Handle("GET /internal/v1/device/pairings/{pid}", s.authed(s.handleGetOwnPairing))
	mux.Handle("POST /internal/v1/device/pairings/{pid}/respond", s.authed(s.handleRespondDevicePairing))
	mux.Handle("POST /internal/v1/device/pairings/rekey", s.authed(s.handleRekeyDevicePairings))
	mux.Handle("GET /internal/v1/device/account-settings", s.authed(s.handleGetAccountSettings))
	mux.Handle("PUT /internal/v1/device/account-settings", s.authed(s.handlePutAccountSettings))
	// Account Sync Key approval + per-provider encrypted Desktop config records
	// (docs/19). Only a device principal may use these routes; browser sessions
	// never receive ASK wraps or encrypted provider material.
	mux.Handle("GET /internal/v1/device/config-key", s.authed(s.handleGetAccountSyncKey))
	mux.Handle("POST /internal/v1/device/config-key/initialize", s.authed(s.handleInitializeAccountSyncKey))
	mux.Handle("POST /internal/v1/device/config-key/request", s.authed(s.handleRequestAccountSyncKey))
	mux.Handle("GET /internal/v1/device/config-key/requests", s.authed(s.handleListAccountSyncKeyRequests))
	mux.Handle("POST /internal/v1/device/config-key/requests/{device_id}/respond", s.authed(s.handleRespondAccountSyncKeyRequest))
	mux.Handle("DELETE /internal/v1/device/config-key/devices/{device_id}", s.authed(s.handleRevokeAccountSyncKeyDevice))
	mux.Handle("GET /internal/v1/device/provider-configs", s.authed(s.handleListAccountProviderConfigs))
	mux.Handle("GET /internal/v1/device/provider-configs/{provider_id}", s.authed(s.handleGetAccountProviderConfig))
	mux.Handle("PUT /internal/v1/device/provider-configs/{provider_id}", s.authed(s.handlePutAccountProviderConfig))
	// Cloud-managed providers exposed to authenticated Desktops. The catalog is
	// secret-free; the proxy resolves the stored provider and injects Cloud-held
	// credentials. Local Desktop providers never use this path.
	mux.Handle("GET /internal/v1/device/cloud-models", s.authed(s.handleListDeviceCloudModels))
	mux.Handle("/internal/v1/device/cloud-models/{model_id}/llm/{rest...}", s.authed(s.handleDeviceCloudModelProxy))
	mux.Handle("POST /internal/v1/device/pairing-offers", s.authed(s.handleCreatePairingOffer))
	mux.Handle("POST /internal/v1/device/revoke", s.authed(s.handleDeviceRevoke))
	mux.Handle("POST /internal/v1/device/artifact-shares/intents", s.authed(s.handleCreateArtifactShareIntent))
	mux.Handle("PUT /internal/v1/device/artifact-shares/{shareID}/content", s.authed(s.handleUploadArtifactShareContent))
	mux.Handle("POST /internal/v1/device/artifact-shares/{shareID}/complete", s.authed(s.handleCompleteArtifactShare))
	mux.Handle("GET /internal/v1/device/artifact-shares", s.authed(s.handleListArtifactShares))
	mux.Handle("DELETE /internal/v1/device/artifact-shares/{shareID}", s.authed(s.handleRevokeArtifactShare))
	mux.Handle("POST /internal/v1/runs/{id}/artifact", s.runToken(s.handleIngestArtifact))
	// The source endpoint remains retired: provider credentials are injected for
	// the checkout. Delivery is different: the credential-free runner uploads a
	// git bundle, then the trusted control plane pushes it and manages the PR.
	// Keep this route aligned with runner/turn-hook.sh and delivery-contract.sh.
	mux.Handle("POST /internal/v1/runs/{id}/bundle", s.runToken(s.handleIngestBundle))
	// Review output may be stored as a run artifact.
	mux.Handle("POST /internal/v1/runs/{id}/review", s.runToken(s.handleIngestReview))
	mux.Handle("POST /internal/v1/runs/{id}/review-plan", s.runToken(s.handleIngestReviewPlan))
	// Multi-turn session (D22): the runner's acpdrive reports each turn's
	// completion and long-polls for the next user message. RUN_TOKEN authed.
	mux.Handle("POST /internal/v1/runs/{id}/turn-complete", s.runToken(s.handleTurnComplete))
	mux.Handle("GET /internal/v1/runs/{id}/next-prompt", s.runToken(s.handleNextPrompt))
	// Session permission approval (F8b): acpdrive's decision poll. Hard
	// constraint: an UNKNOWN request_id answers 204 (pending), never 404 — see
	// handlePermissionDecision.
	mux.Handle("GET /internal/v1/runs/{id}/permissions/{request_id}/decision", s.runToken(s.handlePermissionDecision))
	// Feature D — LLM reverse proxy (architecture O5): the runner's LLM traffic
	// goes through the orchestrator, which injects the real key and forwards to
	// the real model. Method-agnostic so POST /chat/completions and GET /models
	// both work; {rest...} is the OpenAI-style path the client appended. Authed
	// by the same per-run RUN_TOKEN gate as the other internal endpoints.
	mux.Handle("/internal/v1/runs/{id}/llm/{rest...}", s.runToken(s.handleLLMProxy))

	return s.recover(s.logRequests(mux))
}

// --- middleware -------------------------------------------------------------

// authed resolves the request principal (session cookie, Bearer session token,
// or CONSOLE_TOKEN) and places it in the context. A 401 with the machine-readable
// code "unauthorized" (which the console keys off) is returned when unresolved.
func (s *Server) authed(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := s.resolvePrincipal(r, false)
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		h(w, r.WithContext(withPrincipal(r.Context(), p)))
	})
}

// authedStream is authed for the read-only stream/download endpoints: it also
// accepts a session or console token via ?access_token= (browser EventSource /
// anchor download cannot attach an Authorization header). Every mutating endpoint
// remains header/cookie only.
func (s *Server) authedStream(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := s.resolvePrincipal(r, true)
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		h(w, r.WithContext(withPrincipal(r.Context(), p)))
	})
}

// runToken wraps an internal handler with per-run token auth. The run whose
// token matches is placed in the request context so the handler need not
// re-resolve it, and the path {id} must match that run.
func (s *Server) runToken(h func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := auth.BearerToken(r.Header.Get("Authorization"))
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized", "run token required")
			return
		}
		runID := r.PathValue("id")
		run, err := s.st.GetRun(r.Context(), runID)
		if errors.Is(err, store.ErrNotFound) {
			// Do not leak existence; same 401 as a bad token.
			writeError(w, http.StatusUnauthorized, "unauthorized", "run token invalid")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal", "lookup failed")
			return
		}
		// Constant-time compare of the presented token's hash against stored hash.
		if run.TokenHash == "" || !auth.ConstantTimeEqual(auth.HashToken(tok), run.TokenHash) {
			writeError(w, http.StatusUnauthorized, "unauthorized", "run token invalid")
			return
		}
		// A run token is a capability for the lifetime of an active task only.
		// Once the task reaches a terminal state it must not retain access to the
		// model proxy, credential issuer, or any mutating internal endpoint.
		switch run.Status {
		case domain.StatusScheduling, domain.StatusRunning, domain.StatusAwaitingInput:
		default:
			writeError(w, http.StatusConflict, "run_not_active", "run token is no longer active")
			return
		}
		// Stash the already-loaded run so hot internal handlers (the LLM proxy)
		// reuse it instead of re-reading (P4).
		h(w, r.WithContext(withRunToken(r.Context(), run)), runID)
	})
}

// runTokenCtxKey is the context key for the run resolved by the runToken middleware.
type runTokenCtxKey struct{}

// withRunToken stores the run the runToken middleware verified so a handler can
// reuse it without a second GetRun.
func withRunToken(ctx context.Context, run *domain.Run) context.Context {
	return context.WithValue(ctx, runTokenCtxKey{}, run)
}

// runFromToken returns the run stashed by the runToken middleware, or nil.
func runFromToken(ctx context.Context) *domain.Run {
	run, _ := ctx.Value(runTokenCtxKey{}).(*domain.Run)
	return run
}

// logRequests logs method, path and status.
func (s *Server) logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		s.log.Info("http", "method", r.Method, "path", r.URL.Path, "status", sw.status)
	})
}

// recover turns a panic into a 500 rather than crashing the process.
func (s *Server) recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				s.log.Error("panic", "err", rec, "path", r.URL.Path)
				writeError(w, http.StatusInternalServerError, "internal", "internal server error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

type statusWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (w *statusWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

// Flush lets SSE handlers stream through the wrapper.
func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// --- helpers ----------------------------------------------------------------

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// errorBody is the uniform error envelope: {"error":{"code","message"}}.
type errorBody struct {
	Error errorDetail `json:"error"`
}
type errorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, errorBody{Error: errorDetail{Code: code, Message: msg}})
}

// decodeJSON strictly decodes the request body into v.
func decodeJSON(r *http.Request, v any) error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}
