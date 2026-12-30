# Utano Platform Administration

A separate, restricted server-rendered static application and Node.js API gateway in the Utano backend repository. It does not share the clinic web app, clinic JWTs, patient permissions or the legacy setup API key. This MVP is for subscription operations only.

## Available once configured and validated

- Paginated, searchable practice directory including tier, subscription status, verified-account indicator and recorded expiry date.
- Summary counts across practices.
- Extend a previously started trial, or restart an expired trial (1 to 365 days). Both restore Professional entitlements.
- Record a Starter or Professional active plan. Professional requires a future expiry. This is manual administration, **not** payment collection, automated recurring billing or guaranteed automatic expiry enforcement.
- Each successful portal change records operator, reason, exact before/after subscription state and UTC timestamp in `identity."PlatformSubscriptionAudits"`. Plan changes and feature grants are committed in the same database transaction.
- No patient, appointment, clinical, billing record, practice contact address or staff credentials are fetched.
- Verify current practice row version before applying a change, and validate the request again at the backend.

Pending: platform-specific MFA policy setup, production acceptance testing, automated subscription expiry, immediate suspension/session revocation, configurable default trial duration and pricing, general system health/uptime monitoring and audit retention policy. No bulk mutation in this MVP. Legacy admin endpoints and historical manual SQL changes are not audited by this portal.

## Local validation (no production data)

```sh
cd tools/utano-admin
npm test
npm run check
```

From the repository root, on a machine with .NET 10 SDK:

```sh
dotnet build Utano.slnx --configuration Release
dotnet test tests/Utano.Integration.Tests/Utano.Integration.Tests.csproj --configuration Release --no-build
```

The database integration test is opt-in with `UTANO_PLATFORM_TEST_DB`, pointing strictly to a disposable localhost PostgreSQL database called `utano_platform_test`. It runs the identity migrations, uses synthetic test practices, checks successful tier/feature/audit updates, stale-version rejection and unverified account rejection. Never point tests at a production database. GitHub Actions provisions a fresh test database for the test.

## Security design

- Cloudflare Access must be configured to allow only named platform operators, ideally with MFA in the identity provider. The origin validates each `Cf-Access-Jwt-Assertion` signature using keys from the configured team domain, exact issuer, audience, application token type, lifetime and email allowlist. No bypass mode, no client-side key, no credentials stored in the browser.
- The Node gateway uses a dedicated server-side platform API credential in `X-Platform-Api-Key`; the backend refuses missing, short, reused or invalid platform keys. Existing `X-Api-Key` (setup/legacy endpoints) and clinic JWT cannot authorize these routes.
- Backend consumes the operator email from a header injected exclusively by the authenticated gateway. Treat the dedicated API key like a high-privilege secret: restrict access, rotate it and never paste it into logs, source, UI or chat. Prefer private service-to-service networking once available, with HTTPS. Compromise of that secret would permit direct platform API access.
- Only explicit practice listing, audit, and subscription routes are proxied. POST requires same-origin JSON, input validation and operator confirmation. Admin responses are non-cacheable and cannot be framed.
- Business validation excludes inactive/unverified practices, existing paid plans from trial restart, and stale edits. Professional expiry is recorded but legacy subscription middleware does not enforce expiry or revoke current clinic tokens immediately. Users should log out/sign back in after an entitlement change.

## Deploy only after the backend and database tests pass

1. Back up the production DB and review/apply the new Identity EF migration via your normal migration process (migration `20261231090000_AddPlatformSubscriptionAudit`). Validate it on a staging database first; changing database schema is not part of deploying this UI.
2. Create a unique random 32+ character secret securely (e.g. `openssl rand -hex 32` on your local machine). Configure the existing .NET API Render service environment variable `PlatformAdmin__ApiKey`. Do not reuse the legacy `ApiKey`. Leave it unset until ready: the platform endpoints fail closed.
3. Create an independent Render **Web Service** from this repo, root directory `tools/utano-admin`, Node runtime, build command `npm run check`, start command `npm start`. Set the health check path to `/healthz`. Or use its Dockerfile. No NPM dependencies are required.
4. Choose a separate hostname (proposed `admin.usenemihealth.com`). Configure a Render custom domain and the appropriate Cloudflare DNS record provided by Render; enable Cloudflare proxy and configure TLS Full (strict). Do not expose this domain publicly without a Cloudflare Access self-hosted application covering the entire hostname.
5. In Cloudflare Zero Trust, add a self-hosted Access application for the admin hostname, restrict policy to explicit operator email addresses, enforce MFA with your identity provider, choose a short session duration and copy the Application Audience (AUD). Use the team's HTTPS cloudflareaccess.com origin, not the public admin hostname, as issuer.
6. Add the following server-side environment variables to the **admin service**:

| Variable | Value |
| --- | --- |
| `ADMIN_ORIGIN` | Exact public admin HTTPS origin |
| `UTANO_API_ORIGIN` | Existing Utano API HTTPS origin (not the practice frontend URL) |
| `CF_ACCESS_TEAM_ORIGIN` | `https://<team>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | Access application's audience tag |
| `ADMIN_ALLOWED_EMAILS` | Comma-separated explicitly approved operator emails |
| `PLATFORM_API_KEY` | Same unique secret as .NET `PlatformAdmin__ApiKey` |

No sign-up or ordinary login route is exposed. Direct requests to the Render origin without a valid assertion must return 403 except the non-informative health probe. Test with a synthetic/staging practice before allowing production changes. Confirm audit entry, feature grants, same-origin restriction, wrong audience/key rejection and direct-origin denial. The legacy clinic application remains deployed separately.

Cloudflare documentation: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
