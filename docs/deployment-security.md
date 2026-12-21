# Deployment Security & Network Hardening Guide

This document describes the production security controls and deployment requirements for AI Opportunity Scout's Express backend, authentication cookies, rate limiting, and outbound ingestion HTTP transport.

---

## 1. Reverse Proxy Trust & Rate Limiting (`TRUSTED_PROXY_HOPS`)

### Configuring Trusted Proxy Hops

Express `trust proxy` is **disabled by default** (`TRUSTED_PROXY_HOPS=0`), meaning `req.ip` uses the direct TCP socket peer address and ignores `X-Forwarded-For`.

Set `TRUSTED_PROXY_HOPS` to an exact integer from `0` to `5` matching the number of trusted reverse-proxy hops in front of the backend:
- `0` (default): Direct connections only (no reverse proxy). Any client-supplied `X-Forwarded-For` header is ignored.
- `1`: Single trusted proxy (e.g., managed platform load balancer or Nginx reverse proxy directly forwarding to Express).
- `2–5`: Multi-hop proxy chains (e.g., CDN -> Load Balancer -> Ingress) with an exact, static hop count.

Boolean (`true`/`false`), negative, fractional, non-numeric, or `> 5` values fail startup validation immediately in `validateEnv()` and `createApp()`.

### Mandatory Proxy Header Sanitization Requirement

Setting `TRUSTED_PROXY_HOPS > 0` assumes your **outermost trusted proxy overwrites or strips untrusted client-supplied `X-Forwarded-For` / `Forwarded` headers** (or appends cleanly so the rightmost `TRUSTED_PROXY_HOPS` entries are solely proxy-added). If an edge proxy trusts client headers untouched, attackers can forge arbitrary leftmost entries. With an exact integer hop count, Express evaluates `TRUSTED_PROXY_HOPS` from the right side of the trusted chain so forged leftmost client entries cannot spoof `req.ip` provided the trusted edge appends the true socket IP.

### Per-Process Rate Limiter Limitations

Independent `express-rate-limit` instances protect `/api/v1/auth/register` (20 req / 15 min), `/api/v1/auth/login` (20 req / 15 min), `/api/v1/profile/cv` (15 req / 15 min), and `/api/v1/admin/ingestion` retry/recovery actions (30 req / 15 min).

> **Multi-replica limitation:** All current limiters use `express-rate-limit`'s in-memory `MemoryStore`, which is **per Node.js process**. In a horizontally scaled deployment (`>1` backend replica), rate-limit counters are not shared across instances. Multi-replica production deployments must either enforce edge/WAF rate limits or replace `MemoryStore` with a shared backend store in a future milestone.

---

## 2. Frontend/Backend Domain Topology, Cookies, CORS & CSRF

Authentication sessions use **HS256 JWTs stored strictly in `HttpOnly`, `SameSite=Lax` cookies** (`Secure` enforced whenever `NODE_ENV=production`), paired with:
- Single-origin credentialed CORS (`origin: FRONTEND_URL`, `credentials: true`, wildcard `*` rejected).
- Strict server-side CSRF `Origin`/`Referer` validation on `POST`, `PUT`, `PATCH`, and `DELETE` requests (`backend/src/middleware/csrf.middleware.ts`), with fail-closed `403` when both `Origin` and `Referer` are absent on cookie-authenticated requests.

### Supported Topologies (`SameSite=Lax` Compatible)

1. **Same-Origin Reverse Proxy (Recommended):** Frontend and `/api/*` backend are served under one origin (e.g., `https://app.example.com` and `https://app.example.com/api/*` via Next.js/Nginx/CDN routing).
2. **Same-Site Subdomains on a Custom Apex Domain:** Frontend (`https://app.example.com`) and backend (`https://api.example.com`) share a custom registrable site (`example.com`). Configure `FRONTEND_URL="https://app.example.com"` and `PUBLIC_BACKEND_URL="https://api.example.com"`.
3. **Local Development:** `http://localhost:3000` and `http://localhost:5001` (both resolve to `localhost` same-site).

### Unsupported Topology (Blocked at Startup)

**Separate cross-site domains are NOT supported** (for example, `https://my-app.vercel.app` + `https://my-api.onrender.com`, or two unrelated PaaS subdomains such as `app-a.onrender.com` + `api-b.onrender.com` under public suffixes). Browsers suppress `SameSite=Lax` cookies on cross-site `fetch(..., { credentials: 'include' })` state-changing requests. Setting a cross-site `PUBLIC_BACKEND_URL` or plain `http://` origin in `NODE_ENV=production` is rejected fail-closed at startup rather than weakening `SameSite=Lax` to `SameSite=None`.

---

## 3. Outbound HTTP Transport, SSRF, and Redirect Protections

All external opportunity source adapters route HTTP requests through `IngestionHttpClient` (`backend/src/ingestion/httpClient.ts`) and `ssrfProtection.ts`:

- **Protocol & Port Policy:** HTTPS-only by default (`allowHttp: false`), embedded URL credentials rejected, standard port (`443`) enforced.
- **Blocked Destinations:** Rejects internal/metadata hostnames (`localhost`, `*.local`, `*.internal`, `metadata.google.internal`, `169.254.169.254`), plus non-public IPv4 CIDRs (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `240.0.0.0/4`, etc.) and IPv6 ranges (`::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `ff00::/8`, `2002::/16`, NAT64, Teredo, and IPv4-mapped `::ffff:0:0/96` / `::/96`).
- **DNS Resolution & Socket Pinning:** Resolves hostnames with `{ all: true, verbatim: true }`, fails closed if DNS fails or returns any non-public IP, and pins the validated IP directly into Node `https.request`'s socket `lookup` function while preserving `servername` for TLS SNI/certificate validation (preventing DNS rebinding TOCTOU between validation and TCP connect).
- **Provider Host Pinning & Greenhouse Validation:** `GreenhouseAdapter` enforces `https://boards-api.greenhouse.io` rooted at `/v1/boards/{boardSlug}/jobs` (matching Ashby, Lever, SmartRecruiters, EURAXESS, and GitHub host allowlists), and passes `allowedHosts` to `IngestionHttpClient` so redirects cannot escape approved vendor domains.
- **Redirect Controls:** Automatic redirects are disabled. Every `301`/`302`/`303`/`307`/`308` hop independently revalidates protocol (blocking HTTPS->HTTP downgrade), redirect loops, maximum hop limit (`5` default, `10` max), `Location` validity, host allowlists, and DNS/IP rules. Sensitive headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `X-API-Key`, `X-Auth-Token`) are stripped whenever a redirect changes `origin`.
