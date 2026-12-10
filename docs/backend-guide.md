# CivicPulse Backend — Plain-English, Line-by-Line Guide

This document explains the **entire backend** of CivicPulse: six Java Spring Boot services plus one Node/Express email service. It is written for someone with **no programming background**. Every section explains what the code is doing in ordinary language, in the order the lines appear in the file.

It covers only the application backend. Deployment (Docker, Kubernetes, Helm, CI) is deliberately left out — that belongs to a separate DevOps track.

---

## Table of contents

1. [How to read this document](#1-how-to-read-this-document)
2. [The words you need](#2-the-words-you-need)
3. [The big picture](#3-the-big-picture)
4. [How one request travels](#4-how-one-request-travels)
5. [The parent build file](#5-the-parent-build-file)
6. [Shared module (`common`)](#6-shared-module-common)
7. [API gateway (`:8080`)](#7-api-gateway-8080)
8. [Auth service (`:8081`)](#8-auth-service-8081)
9. [Poll service (`:8082`)](#9-poll-service-8082)
10. [Feedback service (`:8083`)](#10-feedback-service-8083)
11. [Notification service (`:8084`)](#11-notification-service-8084)
12. [Email service — Express (`:8090`)](#12-email-service--express-8090)
13. [Verified end-to-end run](#13-verified-end-to-end-run)
14. [Five design rules](#14-five-design-rules)
15. [Wiring fixes applied](#15-wiring-fixes-applied)
16. [Appendix A — API endpoints](#appendix-a--api-endpoints)
17. [Appendix B — Database tables](#appendix-b--database-tables)
18. [Appendix C — File inventory](#appendix-c--file-inventory)

---

## 1. How to read this document

Code is organised into **files**, and each file is explained from top to bottom.

- A reference like **lines 30–41** means: look at that numbered range in the file.
- A link like [AuthService.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/service/AuthService.java#L30) opens the file at the relevant line on GitHub-style viewers.
- Words in `backticks` are exact names from the code.
- Anything marked **Observation** is a note about style or a minor limitation, not a bug.

You do not need to remember the code. The goal is that you can explain, in an interview or viva, **what each part does and why it exists**.

---

## 2. The words you need

| Word | What it means in plain English |
|---|---|
| **HTTP request** | A message a phone or browser sends to a server, such as "give me the list of polls" (`GET`) or "save this report" (`POST`). The server answers with a status number: `200` OK, `201` created, `400` bad input, `401` not logged in, `403` not allowed, `404` not found, `409` conflict, `500` server error. |
| **JSON** | A text format shaped like `{ "name": "value" }`. It is the common language between the Flutter app, the React admin panel, and the services. |
| **Service** | A small, independent program with one job. CivicPulse has six Java services and one Node service, each listening on its own port number. |
| **Port** | A numbered door on the computer. `8080` is the gateway, `8081` auth, and so on. |
| **Database** | Permanent storage. This project uses MySQL, and each service has its own database: `authdb`, `polldb`, `feedbackdb`, `notificationdb`. |
| **Table** | A grid inside a database, like a spreadsheet: rows are records, columns are fields. |
| **Transaction** | A group of database writes that must all succeed or all be undone. Like a bank transfer: money leaves one account and arrives in the other, or neither happens. |
| **Migration (Flyway)** | A numbered SQL file (`V1__...sql`, `V2__...sql`) that builds or changes tables in order. The app never silently changes the schema; these files are the single source of truth. |
| **JWT** | "JSON Web Token". A signed digital ID card. The auth service issues it; the gateway checks it on every request. |
| **Entity** | A Java class that mirrors one database table. Each field is a column. |
| **Repository** | A Java interface that reads/writes one entity. Spring writes most of the SQL for you based on method names. |
| **Controller** | The class that receives HTTP requests and calls the service. It contains almost no business logic. |
| **Service class** | Where the actual rules live: validations, permissions, calculations. |
| **DTO** | "Data Transfer Object". A small record that shapes what goes in or comes out over HTTP, so database internals never leak. |
| **`@Transactional`** | "Run this method as one all-or-nothing transaction." |

---

## 3. The big picture

```
Flutter mobile app / React admin panel
              |
              |  HTTP + JSON
              v
   API GATEWAY  :8080        <- the only public backend door
      |  checks the JWT, adds trusted X-User-* headers
      |
      +--> auth-service         :8081  -> authdb
      +--> poll-service         :8082  -> polldb
      +--> feedback-service     :8083  -> feedbackdb
      |         |
      |         +-- after saving a status change, calls notification-service
      |             directly on the internal network (not through the gateway)
      |
      +--> notification-service :8084  -> notificationdb
      |         |
      |         +-- calls email-service (Node/Express) :8090
      |
      +--> /uploads/**  -> feedback-service (serves report photos)

MySQL :3306 (inside containers) / :3307 (local development only)
```

### Ports at a glance

| Port | Service | Technology | Owns database |
|---|---|---|---|
| 8080 | API gateway | Spring Cloud Gateway (reactive) | none |
| 8081 | auth-service | Spring Boot (servlet) | `authdb` |
| 8082 | poll-service | Spring Boot | `polldb` |
| 8083 | feedback-service | Spring Boot | `feedbackdb` |
| 8084 | notification-service | Spring Boot | `notificationdb` |
| 8090 | email-service | Node.js + Express | none (no database) |
| 3306 / 3307 | MySQL | MySQL 8.4 | all four databases |

### Built-in demo accounts

| Role | Email | Password |
|---|---|---|
| Admin | `admin@civicpulse.in` | `Admin@123` |
| Citizen | register your own via `POST /api/v1/auth/register` | your choice (8–72 characters) |

The admin row is created by a database migration (section 8.2). The password in the database is a BCrypt hash, never the plain text.

---

## 4. How one request travels

Take a simple action: a citizen submits a report.

1. The Flutter app sends `POST /api/v1/feedback` with a JSON body and `Authorization: Bearer <token>`.
2. The **gateway** receives it. The path is not public, so it verifies the token's signature and expiry. If valid, it deletes any client-supplied identity headers and adds verified ones: `X-User-Id`, `X-User-Role`, `X-User-Name`, `X-User-Email`.
3. The gateway forwards the request to **feedback-service** on port 8083.
4. The controller reads the caller via `@CurrentUser`, validates the body, and calls the service.
5. The service saves a row in `feedbackdb` inside a transaction.
6. The response travels back through the gateway to the phone as `{ "success": true, "data": {...} }`.

Now take an admin changing that report's status:

1. The admin panel sends `PATCH /api/v1/feedback/2` with `{ "newStatus": "IN_PROGRESS" }`.
2. Gateway verifies and forwards, adding the admin's identity headers.
3. feedback-service checks that the caller is an admin, that the transition is legal, updates the row and writes an audit row — all in one transaction.
4. **After** that transaction commits, a listener posts the event to notification-service on `:8084` using a shared service key.
5. notification-service saves an inbox row in `notificationdb`, then calls the Express email service on `:8090`.
6. Express validates its service key, and in development mode **logs** the email instead of sending it (no SMTP needed).
7. The citizen's phone refreshes the alerts screen, sees the row, and deep-links to the report.

Every hop is separately protected: tokens at the edge, service keys between services.

---

## 5. The parent build file

File: [services/pom.xml](../services/pom.xml)

This is the **master recipe** for all six Java modules. Maven is the build tool.

- **Lines 7–12** — inherits from `spring-boot-starter-parent` version 3.3.5. This brings consistent library versions and sensible compiler settings.
- **Lines 14–17** — identity of the project:
  - `groupId` = `com.example.feedbackapp` (organisation),
  - `artifactId` = `feedbackapp-backend` (project name),
  - `version` = `0.1.0-SNAPSHOT` ("snapshot" means under construction),
  - `packaging` = `pom`, i.e. this file builds no jar itself; it is a folder of sub-projects.
- **Lines 21–28** — the `modules` list, in build order: `common`, `api-gateway`, `auth-service`, `poll-service`, `feedback-service`, `notification-service`. `common` is first because the others depend on it.
- **Lines 30–38** — versions kept in one place:
  - `java.version` = 21,
  - `spring-cloud.version` = 2023.0.3 (provides the gateway),
  - `springdoc.version` = 2.6.0 (auto-generates the Swagger API-docs page),
  - `jjwt.version` = 0.12.6 (creates and reads JWTs),
  - `testcontainers.version` = 1.21.3 (throwaway databases for tests; tests are skipped in the capstone build).
- **Lines 40–75** — `dependencyManagement`: a **catalogue of versions**. Declaring something here downloads nothing; it only says "when any module asks for jjwt, use 0.12.6". Lines 69–73 make every module inherit the same `common` version automatically.
- **Lines 77–89** — tells the Spring Boot packaging plugin to produce "layered" jars (a layout that is friendly to container images). No application code runs here.

Each child module (for example [services/auth-service/pom.xml](../services/auth-service/pom.xml)) then lists what it needs: `common`, Spring Web, Spring Security, JPA, Validation, Actuator, Flyway, the MySQL driver, Swagger, and the JWT libraries. Nothing exotic.

---

## 6. Shared module (`common`)

Every service depends on this module so that responses, errors, and caller identity look identical everywhere.

### 6.1 The success envelope

File: [ApiResponse.java](../services/common/src/main/java/com/example/feedbackapp/common/api/ApiResponse.java)

- **Line 13** — `record ApiResponse<T>(boolean success, T data, String message, Instant timestamp)`.
  - A `record` is a compact, immutable data class; Java generates the constructor, getters, `equals`, `hashCode`, and `toString`.
  - `<T>` means the `data` field can be any type: one user, a list of polls, a page of reports.
  - `success` — did the request work;
  - `data` — the payload;
  - `message` — a human-readable note such as "Poll created";
  - `timestamp` — when the server answered, in UTC.
- **Lines 15–17** — `ok(data)` builds a success with no message.
- **Lines 19–21** — `ok(data, message)` is the one controllers use most.
- **Lines 23–25** — `error(message)` builds a failure with no data. In practice failures are produced by exceptions (section 6.5), but the helper exists for completeness.

### 6.2 The error envelope

File: [ErrorResponse.java](../services/common/src/main/java/com/example/feedbackapp/common/api/ErrorResponse.java)

- **Line 10** — `(String code, String message, Map<String, Object> details, Instant timestamp)`.
  - `code` is a stable machine string such as `RES-404`; clients can branch on it without parsing English.
  - `details` holds field-level problems.
- **Lines 12–14** — `of(code, message)` with empty details.
- **Lines 16–18** — `of(code, message, details)`.
- The gateway writes this shape directly when it rejects a request (section 7.2).

### 6.3 Stable error codes

File: [ErrorCode.java](../services/common/src/main/java/com/example/feedbackapp/common/error/ErrorCode.java)

- **Lines 9–15** — a fixed list of codes:
  - `VALIDATION_FAILED("VAL-400")`
  - `UNAUTHORIZED("AUT-401")`
  - `FORBIDDEN("AUT-403")`
  - `NOT_FOUND("RES-404")`
  - `CONFLICT("RES-409")`
  - `ALREADY_VOTED("POL-409")`
  - `INTERNAL_ERROR("SYS-500")`
- The prefix names the family (VAL = validation, AUT = authentication, RES = resource, POL = poll, SYS = system). The number mirrors the HTTP status.
- **Lines 17–25** — an `enum` is a fixed set of named constants. Each carries its text, and `value()` returns it.

### 6.4 The exception base class

File: [ServiceException.java](../services/common/src/main/java/com/example/feedbackapp/common/error/ServiceException.java)

- **Line 7** — `abstract class ServiceException extends RuntimeException`.
  - `abstract` means it is never created directly; instead its small children are used: `NotFound`, `Conflict`, `Forbidden`, `Unauthorized`, `ValidationFailed`, `AlreadyVoted`, `InternalError`. Each child is an eight-line file that just passes an error code and a message to this constructor.
- **Line 9** — every such exception stores an `ErrorCode`.
- **Lines 11–14** — constructor stores the message (through `super`) and the code.
- **Lines 16–18** — `errorCode()` accessor used by the handler below.

Why this matters: business code says `throw new ConflictException("Poll is not open for voting")`, and the decision "that becomes HTTP 409" lives in exactly one place.

### 6.5 Turning exceptions into friendly HTTP replies

File: [GlobalExceptionHandler.java](../services/common/src/main/java/com/example/feedbackapp/common/web/GlobalExceptionHandler.java)

- **Line 23** — `@RestControllerAdvice` means: whenever any controller throws, run these methods.
- **Lines 28–35 — validation failures.** Bean validation (the `@Valid` annotations on request bodies) raises `MethodArgumentNotValidException`.
  - Lines 30–32 collect each bad field and its message into a map.
  - Line 33 builds an `ErrorResponse` with `VAL-400`.
  - Line 34 returns HTTP 400 in the standard `ApiResponse` failure shape.
  - **Observation:** `details` is computed but the outer `ApiResponse` has no slot for it, so that map never reaches the client. Harmless, just unused.
- **Lines 37–50 — expected business exceptions.**
  - Lines 39–46 translate the error code into the right HTTP status:
    - `UNAUTHORIZED` → 401,
    - `FORBIDDEN` → 403,
    - `NOT_FOUND` → 404,
    - `CONFLICT` and `ALREADY_VOTED` → 409,
    - `VALIDATION_FAILED` → 400,
    - `INTERNAL_ERROR` → 500.
  - Lines 47–49 wrap the exception's message in the standard envelope.
- **Lines 52–58 — the safety net.** Any other exception is logged with its stack trace (line 54) and the caller receives a generic 500 "Something went wrong". Internal details never leak.

### 6.6 Reading the logged-in user

Files: [CurrentUser.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CurrentUser.java), [CurrentUserArgumentResolver.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CurrentUserArgumentResolver.java), [GatewayUser.java](../services/common/src/main/java/com/example/feedbackapp/common/web/GatewayUser.java)

`@CurrentUser` is a small marker annotation with one switch: `required` (default `true`). When a controller writes `@CurrentUser GatewayUser user`, Spring uses the resolver to fill it in.

Resolver, line by line:

- **Lines 16–19** — the four header names: `X-User-Id`, `X-User-Role`, `X-User-Name`, `X-User-Email`.
- **Lines 22–25** — "I only handle parameters annotated `@CurrentUser` whose type is `GatewayUser`."
- **Lines 32–39** — read the id header. If it is missing or blank:
  - for an **optional** parameter (`required = false`), return `null` — used by public endpoints that show "have you voted?" only when logged in;
  - otherwise throw `UnauthorizedException`; the message tells the caller to go through the gateway.
- **Lines 40–51** — convert the id text to a number and build `GatewayUser(id, role, name, email)`. A non-numeric id becomes `null` (optional) or 401 (required).

`GatewayUser`:

- **Line 10** — a record of the four fields.
- **Lines 12–14** — `isAdmin()` returns true only when `role` equals `"ADMIN"`. This single method is the project's entire admin check.

**Security note baked into the design:** services trust these headers **only because** the gateway deletes any client-supplied copies first (section 7.2). If a service port were exposed directly to the internet, anyone could forge `X-User-Role: ADMIN`. That is why only port 8080 is published.

### 6.7 Auto-wiring for servlet services

File: [CommonWebAutoConfiguration.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CommonWebAutoConfiguration.java)

- **Lines 14–16** — `@AutoConfiguration` plus two conditions:
  - only inside a **servlet** web application,
  - only where Spring MVC (`WebMvcConfigurer`) exists.
  - The gateway is **reactive** (Spring WebFlux), so this configuration is skipped there — exactly what we want, because the gateway has its own filter.
- **Lines 19–22** — register the user resolver as a bean (a managed object).
- **Lines 24–27** — register the exception handler.
- **Lines 29–37** — hook the resolver into Spring's argument-resolver list, which is what makes `@CurrentUser` work.

---

## 7. API gateway (`:8080`)

The gateway is the only public entrance. It does two jobs: **routing** (send each path to the right service) and **authentication** (check the JWT).

### 7.1 Routing table

File: [api-gateway/application.yml](../services/api-gateway/src/main/resources/application.yml)

- **Lines 9–29** — the routing table, read like a postal redirect list:
  - lines 10–13: `/api/v1/auth/**` → auth-service (`AUTH_SERVICE_URL`, default `http://localhost:8081`),
  - lines 14–17: `/api/v1/polls/**` → poll-service (8082),
  - lines 18–21: `/api/v1/feedback/**` → feedback-service (8083),
  - lines 22–25: `/uploads/**` → feedback-service (photo files),
  - lines 26–29: `/api/v1/notifications/**` → notification-service (8084).
- **Lines 30–35** — CORS ("which websites may call me from a browser"), wide open for development.
- **Lines 37–41** — expose health, info, prometheus, and gateway actuator endpoints.
- **Lines 43–46** — the shared JWT secret and issuer name. The same values must exist in auth-service, or tokens issued there will not verify here.
- **Lines 48–50** — DEBUG logging for project packages (useful in a demo, noisy in production).

### 7.2 The bouncer

File: [JwtAuthGlobalFilter.java](../services/api-gateway/src/main/java/com/example/feedbackapp/gateway/security/JwtAuthGlobalFilter.java)

- **Line 36** — `implements GlobalFilter, Ordered`: it runs on every routed request, with a priority number.
- **Lines 39–44** — the guest list, allowed without a token:
  - register and login,
  - the public community-stats teaser,
  - uploaded photos,
  - actuator health.
  Everything else requires a token.
- **Line 46** — the exact prefix `"Bearer "`.
- **Lines 52–55** — constructor builds the HMAC signing key from the secret and remembers the issuer. HMAC-SHA256 uses the same secret to sign and verify.
- **Lines 57–64 — the filter itself.** Read the path. If it is public, still `sanitize()` the request (strip fake identity headers) and continue.
- **Lines 66–69** — non-public path, no `Authorization: Bearer ...` header → 401 "Missing or malformed Authorization header".
- **Lines 71–74** — token present but invalid, expired, or wrong issuer → 401 "Invalid or expired token".
- **Lines 76–82 — the happy path.** Sanitize first, then add the four `X-User-*` headers taken from the **verified** token:
  - `X-User-Id` = token subject,
  - `X-User-Role`, `X-User-Name`, `X-User-Email` = token claims.
- **Lines 85–88** — `getOrder()` returns `-100`, so this runs before routing filters. No business request reaches a service unchecked.
- **Lines 90–92** — `isPublic`: Ant-style pattern matching with `*` wildcards.
- **Lines 94–105 — `sanitize`.** Removes any `X-User-*` the client sent. This is the anti-spoofing trick: a request containing `X-User-Role: ADMIN` loses that header before the gateway writes its own.
- **Lines 107–113** — `extractBearerToken`: slice off `"Bearer "` and return the remainder.
- **Lines 115–126** — `parse`: verify the signature and require the expected issuer. Any problem returns an empty `Optional` instead of throwing.
- **Lines 128–143 — `reject`.** Writes a JSON `ErrorResponse` straight to the response, because there is no controller to throw from.
  - Line 131 sets the content type.
  - Lines 132–134 choose AUT-401 or AUT-403.
  - Lines 135–140 serialise; if even that fails, raw text is written.

`JwtProperties` ([file](../services/api-gateway/src/main/java/com/example/feedbackapp/gateway/security/JwtProperties.java)) binds `app.jwt.secret` and `app.jwt.issuer` into a record so the filter can just ask for them.

---

## 8. Auth service (`:8081`)

Responsibilities: register citizens, log them in, issue JWTs, return the current profile, and let admins list users and change roles.

### 8.1 The users table

File: [V1__create_users.sql](../services/auth-service/src/main/resources/db/migration/V1__create_users.sql)

- **Lines 2–5** — `id` auto-numbered; `email` required; `password_hash` required, max 100 characters (enough for a BCrypt hash); `name` optional.
- **Line 6** — `role` is an `ENUM('CITIZEN','ADMIN')` defaulting to `CITIZEN`. The database itself refuses a misspelled role.
- **Lines 7–8** — `created_at` and `updated_at`. `ON UPDATE CURRENT_TIMESTAMP` makes MySQL refresh `updated_at` on every edit.
- **Line 9** — a unique constraint on `email`: the database forbids duplicate accounts even if application code had a bug.
- **Line 12** — an index on `role`, for "list all admins" style queries.

### 8.2 The seeded admin

File: [V2__seed_admin.sql](../services/auth-service/src/main/resources/db/migration/V2__seed_admin.sql)

- **Lines 3–4** — insert `admin@civicpulse.in` with a **BCrypt hash** of `Admin@123`. The comment on line 2 records the plain password for developers; the hash is one-way, so the password is not stored.
- **Line 5** — `ON DUPLICATE KEY UPDATE email = email`: if the row already exists, do nothing instead of crashing. (Flyway normally runs each file only once anyway.)

### 8.3 The `User` entity

File: [User.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/entity/User.java)

`@Entity @Table(name = "users")` means "this class mirrors the `users` table".

- **Lines 21–23** — nested enum `Role { CITIZEN, ADMIN }`.
- **Lines 25–27** — `@Id @GeneratedValue(IDENTITY)`: the database assigns the id (MySQL `AUTO_INCREMENT`).
- **Lines 29–30** — email, unique and required.
- **Lines 32–33** — `password_hash` maps to the snake_case column, max 100 characters.
- **Lines 38–40** — `@Enumerated(STRING)` stores the **name** ("ADMIN"), not a number. Safe if the enum order ever changes.
- **Lines 42–46** — timestamps. `updatable = false` on `created_at` means JPA never includes it in updates.
- **Lines 48–56 — `@PrePersist`** runs automatically before the first insert:
  - stamps both timestamps,
  - defaults the role to CITIZEN if the caller did not set one (line 53 uses the shared `UserRoles` constant).
- **Lines 58–61 — `@PreUpdate`** refreshes `updated_at`.
- **Lines 63–101** — ordinary getters and setters. Nothing clever; this is how JPA reads and writes fields.

### 8.4 Registration and login logic

File: [AuthService.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/service/AuthService.java)

- **Line 23** — the password encoder: BCrypt with the default cost. Each hash is deliberately slow (roughly 100 ms), which defeats brute-force guessing.
- **Lines 30–41 — `register`**, `@Transactional` (all or nothing):
  - line 32: normalise the email (trim spaces, lowercase), so `A@x.com` and `a@x.com` are one account;
  - lines 33–35: if it already exists, throw `ConflictException` (HTTP 409);
  - lines 36–39: build the user with the **encoded** password and a trimmed name;
  - line 40: save and convert to a safe response DTO — the hash never leaves the service.
- **Lines 43–54 — `login`**:
  - line 45: normalise the email;
  - lines 46–47: find the user, otherwise 401 with a deliberately vague message ("Invalid email or password") — never reveal which part was wrong;
  - line 48: `passwordEncoder.matches(raw, storedHash)`; BCrypt re-hashes the attempt and compares;
  - lines 51–53: issue the token with id, email, role, and name, and return it with its lifetime and the user profile.
- **Lines 56–60 — `me`**: fetch by id for `/me`; a missing user is a 404.

### 8.5 Issuing and checking tokens

File: [JwtTokenProvider.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/security/JwtTokenProvider.java)

- **Lines 24–32** — constructor: build the HMAC key from the shared secret; remember issuer and lifetime (24 hours from `app.jwt.access-ttl`).
- **Lines 34–46 — `issueAccessToken`.** A JWT has three base64 parts: `header.payload.signature`.
  - line 37: `subject` = user id (the `sub` claim),
  - line 38: `issuer` = `feedbackapp-auth`,
  - line 39: issued-at time, line 40: expiry,
  - lines 41–43: custom claims `email`, `role`, `name`,
  - line 44: `signWith(key)` applies a tamper-evident seal,
  - line 45: `compact()` produces the final string.
- **Lines 49–60 — `parse`.** Verify signature, require the issuer, return the claims. Any `JwtException` or bad input becomes an empty `Optional`; the caller decides what to do.
- **Lines 62–64** — token lifetime in seconds, sent to clients.

### 8.6 The service's own security rules

File: [SecurityConfig.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/config/SecurityConfig.java)

- **Lines 21–28** — public paths: register, login, actuator, and Swagger docs.
- **Lines 33–42**:
  - line 34: CSRF off. Safe because there are no cookies or sessions.
  - lines 35–37: CORS off **deliberately**. The gateway already adds CORS headers; adding them twice makes browsers reject responses.
  - line 38: sessions are `STATELESS` — the server remembers nothing between requests; every request must carry its token.
  - line 40: permit the public list.
  - line 41: require authentication for everything else.
  - line 42: insert the JWT filter before Spring's default login filter.

### 8.7 The per-request token check

File: [JwtAuthenticationFilter.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/security/JwtAuthenticationFilter.java)

- **Lines 37–40** — if a Bearer token is present and nobody is authenticated yet...
- **Lines 41–49** — parse it; on success build a `UserPrincipal` and register it in Spring's `SecurityContext` with authority `ROLE_<role>` (line 47).
- **Line 51** — always continue the chain. This filter only **adds** identity; rejecting is `SecurityConfig`'s job.
- **Lines 54–60** — map the token claims into the principal record.

### 8.8 HTTP endpoints

File: [AuthController.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/controller/AuthController.java)

- **Lines 33–38** — `POST /api/v1/auth/register` → 201 Created, returns the new profile.
- **Lines 40–45** — `POST /api/v1/auth/login` → 200 with the token.
- **Lines 47–53** — `POST /logout` does nothing server-side (line 48 comment). With stateless JWTs, logging out means the phone deletes its token. The response is a courtesy.
- **Lines 55–60** — `GET /me`: takes the principal Spring Security resolved and returns the fresh profile.

### 8.9 Admin user management

File: [AdminUserController.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/controller/AdminUserController.java)

- **Lines 24–26** — base path `/api/v1/auth/admin`, tagged "User Management".
- **Lines 35–46** — `GET /users`: optional role filter, search text, page, and size. `requireAdmin` runs first.
- **Lines 48–56** — `PATCH /users/{id}/role`: change a user's role; `requireAdmin` again.
- **Lines 58–62** — `requireAdmin`: a null principal or a role other than `ADMIN` gets 403.
- The accompanying `AdminUserService` clamps paging (1–100 per page), prevents an admin from demoting themselves (409), and notes that an already-issued token keeps the **old** role until it expires — a known consequence of stateless JWTs.

### 8.10 Configuration

File: [auth-service/application.yml](../services/auth-service/src/main/resources/application.yml)

- **Line 9** — `authdb` on MySQL.
- **Lines 13–20** — Hibernate validates the schema but never changes it; Flyway owns it; times are UTC.
- **Lines 22–23** — Flyway enabled.
- **Lines 25–29** — JWT secret, issuer, and a 24-hour lifetime.
- **Lines 31–35** — health, info, and metrics endpoints.
- **Lines 37–39** — the Swagger UI path.
- **Lines 41–43** — DEBUG logging for project packages.

---

## 9. Poll service (`:8082`)

Responsibilities: admins create polls; citizens vote once; results are visible; polls open and close automatically by time; admins can close early.

### 9.1 The `Poll` entity

File: [Poll.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/Poll.java)

- **Lines 22–42** — fields: id, title, description (TEXT), start and end time, `is_anonymous`, creator id, created-at.
- **Lines 47–49 — the options relationship.**
  - `@OneToMany(mappedBy = "poll", cascade = ALL, orphanRemoval = true)`: one poll owns many options.
  - `cascade = ALL` means saving the poll also saves its options.
  - `orphanRemoval` deletes options removed from the list.
  - `@OrderBy("id ASC")` keeps them in creation order.
- **Lines 51–54** — `@PrePersist` stamps creation time.
- **Lines 56–62 — `status(now)`.** There is **no status column**. Status is computed from the clock:
  - before start → `SCHEDULED`,
  - before end → `ACTIVE`,
  - otherwise → `CLOSED`.
  This means polls open and close by themselves with no background job.
- **Lines 64–70 — `addOption`.**
  - creates a child option,
  - `option.setPoll(this)` links it back (required for the owning side of the relationship),
  - starts votes at 0,
  - adds it to the list.
- **Lines 72–130** — getters and setters.

### 9.2 Participation — the anti-double-vote device

Files: [PollParticipation.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/PollParticipation.java), [PollParticipationId.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/PollParticipationId.java)

`PollParticipationId` is an `@Embeddable` — a composite-key class with two columns: `poll_id` and `user_id`.

- **Lines 26–35** — `equals` and `hashCode`. JPA requires these for keys, otherwise lookups misbehave.

`PollParticipation`:

- **Line 21** — `implements Persistable<...>`.
- **Line 26** — `@EmbeddedId`: the primary key is the pair.
- **Lines 42–45 — `isNew()` always returns `true`.** The comment above the class explains the trap:
  - Spring Data normally sees a filled-in key and assumes the row already exists, so it issues an UPDATE (which silently does nothing on a missing row).
  - Forcing "always new" makes it INSERT, so MySQL's primary-key rule can actually **reject a second vote**.
- The database enforces one vote per poll per user. There is no "check first, then insert" race window.

### 9.3 The anonymous ballot

File: [Ballot.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/Ballot.java)

- **Lines 24–28** — a ballot records **poll + option only — no user id**. Results cannot be traced back to a person.
- Eligibility ("has this user voted?") lives in `poll_participation`; the ballot is what gets counted. Two tables, two separate purposes, privacy preserved.

### 9.4 Schema

File: [V1__create_polls.sql](../services/poll-service/src/main/resources/db/migration/V1__create_polls.sql)

- **Lines 1–11** — polls table. Line 10, `CHECK (end_time > start_time)`, means even raw SQL cannot create a backwards poll.
- **Lines 13–19** — options. Line 18, the foreign key with `ON DELETE CASCADE`: deleting a poll removes its options automatically.
- **Lines 21–27** — participation. Line 26, `PRIMARY KEY (poll_id, user_id)`, is the one-vote rule.
- **Lines 29–37** — ballots, again with no `user_id` (line 29 comment). Foreign keys cascade with poll/option deletion.
- **Lines 39–43** — indexes for lookup speed. Line 43 helps find polls by time window.

### 9.5 The logic

File: [PollService.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/service/PollService.java)

- **Lines 49–74 — `createPoll`.**
  - line 51: `requireAdmin` (lines 187–191: null or non-admin → 403);
  - lines 52–54: end must be strictly after start, otherwise 409;
  - lines 55–57: at least two options;
  - lines 58–60: options must be distinct after trimming (a "Yes/Yes" poll is rejected);
  - lines 62–69: build the poll with a trimmed title, creator = admin id, and each option;
  - lines 71–73: save and return the detailed response.
- **Lines 76–87 — `listPolls(status)`.**
  - line 79 picks a branch, case-insensitive;
  - `all` → everything;
  - `scheduled` → fetch all and filter by computed status (lines 81–82; fine at this scale);
  - `closed` → a repository query for polls whose end passed;
  - default `active` → a repository query for start ≤ now < end.
- **Lines 89–92 — `getPoll`**: detail by id, 404 if missing.
- **Lines 94–102 — `getPollForUser`**: results are user-neutral, then line 101 overlays `hasVoted` for this caller (or leaves it off for anonymous viewers).
- **Lines 104–106 — `hasVoted`**: existence check on the composite key.
- **Lines 108–132 — `castVote`, the heart of the service:**
  1. line 111: load the poll (404 if missing);
  2. lines 112–115: status must be ACTIVE, otherwise 409 "not open";
  3. lines 116–118: the chosen option must belong to this poll, otherwise 404;
  4. lines 120–125: save the participation row and **flush** immediately. Flushing sends the INSERT now, so the primary-key violation happens **here**, inside our transaction, and can be converted to `AlreadyVotedException` (409). Without the flush, the error could surface later in a confusing place;
  5. line 127: save the anonymous ballot;
  6. line 128: `incrementVotes` — an atomic `UPDATE ... votes_count + 1` (section 9.7), immune to two voters racing;
  7. line 131: return fresh results with `hasVoted = true`.
- **Lines 134–139 — `getResults`**: live counts. The app polls this endpoint every few seconds because there are no websockets.
- **Lines 141–157 — `closePoll`.**
  - line 143: admin only;
  - lines 147–152: a SCHEDULED poll cannot be "closed" by setting end = now, because that would violate the CHECK constraint (end must be after start). Such polls must be edited instead; the message says so;
  - lines 153–155: if still active, `endTime = now`; because status is computed, it instantly becomes CLOSED.
- **Lines 159–180 — `analyticsSummary`.** Counts active polls, sums all votes, finds the top poll (lines 169–176, ignoring zero-vote polls), and computes average votes per poll (line 177, rounded to one decimal). Feeds the admin dashboard.
- **Lines 182–185 — `getPollOrThrow`**: shared 404 helper.
- **Lines 193–206 — `toSummaryResponse`.** List view: computes total votes and each option's percentage. The formula `Math.round(votes * 1000.0 / total) / 10.0` gives one decimal (for example 66.7), with a divide-by-zero guard.
- **Lines 208–220 — `toDetailResponse`.** Same idea for the detail payload, including `anonymous` and `hasVoted = false` (the caller overlays the real flag).

### 9.6 Endpoints

File: [PollController.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/controller/PollController.java)

- **37–43** — `POST /api/v1/polls`, create (admin) → 201.
- **45–51** — `GET /api/v1/polls?status=...`, list.
- **53–59** — `GET /{id}`, detail. `@CurrentUser(required = false)` allows anonymous viewing.
- **61–67** — `GET /{id}/results`, live results.
- **69–76** — `POST /{id}/vote` with `VoteRequest.optionId` → 200.
- **78–83** — `POST /{id}/close` (admin).
- **85–94** — `GET /analytics/summary`. The controller checks `user.isAdmin()` itself (lines 90–92) and throws 403 otherwise.

### 9.7 The atomic counter

File: [PollOptionRepository.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/repository/PollOptionRepository.java)

- **Line 11** — `@Modifying(clearAutomatically = true, flushAutomatically = true)`. This is an UPDATE, not a SELECT. It flushes pending changes first and clears the persistence cache afterwards so later reads do not return stale numbers.
- **Line 12** — `UPDATE PollOption o SET o.votesCount = o.votesCount + 1 WHERE o.id = :optionId`. The database does the arithmetic in one atomic statement, so no read-modify-write race exists.

---

## 10. Feedback service (`:8083`)

The largest service. Responsibilities: submit geo-tagged reports, list/filter/search, upvote, comment, admin workflow (status transitions, assignment, notes, hide), photos, audit trail, community stats, and analytics.

### 10.1 The `Feedback` entity

File: [Feedback.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/entity/Feedback.java)

- **Lines 21–37** — id, title, description, category and status enums (stored as text), status defaults to OPEN.
- **Lines 39–41** — `@Column(columnDefinition = "POINT SRID 4326") Point location`: a true geographic point (latitude/longitude in the WGS-84 standard used by GPS). Nullable, because geo-tagging is optional.
- **Lines 43–47** — reporter's user id and the public upvote counter.
- **Lines 49–66 — admin workflow fields:**
  - `assignedTo`,
  - `reporterName` and `reporterEmail` — copied from the gateway headers at submit time, so this service never queries `authdb`;
  - `publicNote`, `internalNote`,
  - `hidden` — soft moderation: hidden reports return 404 for citizens but stay in the database for staff.
- **Lines 68–72** — timestamps.
- **Lines 74–87** — `@PrePersist` defaults status to OPEN and stamps times; `@PreUpdate` refreshes `updated_at`.
- **Lines 89–204** — getters and setters.

### 10.2 Schema versions 1 to 4

File: [V1__create_feedback.sql](../services/feedback-service/src/main/resources/db/migration/V1__create_feedback.sql)

- **Lines 1–14** — `feedback` table. Line 7 is the spatial location; lines 9–10 are sentiment columns (removed later, see V3); line 11 is upvotes.
- **Lines 16–22** — `feedback_images`, foreign key cascades (delete a report → delete its image rows).
- **Lines 24–32** — `feedback_status_history`: `old_status` is nullable (the first row has no "from"), `new_status`, who changed it, when. This is the audit trail.
- **Lines 34–39** — `feedback_upvotes` with **composite primary key `(feedback_id, user_id)`** — the same one-person-one-upvote trick as polls.
- **Lines 41–48** — `comments`, with cascade.
- **Lines 50–52** — indexes on category, status, and user: the three most common filters.

File: [V2__admin_operations.sql](../services/feedback-service/src/main/resources/db/migration/V2__admin_operations.sql) adds `assigned_to`, `public_note`, `internal_note`, `hidden`, and an index on assignment.

File: [V3__drop_sentiment_columns.sql](../services/feedback-service/src/main/resources/db/migration/V3__drop_sentiment_columns.sql) removes the unused sentiment columns. This is migration discipline: schema changes are versioned, never hand-edited.

File: [V4__reporter_contact.sql](../services/feedback-service/src/main/resources/db/migration/V4__reporter_contact.sql) adds `reporter_name` and `reporter_email`, so the notification/email path does not need to call auth-service (comment lines 1–3).

### 10.3 The rules engine

File: [FeedbackService.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/FeedbackService.java)

- **Line 48** — a geometry factory pinned to SRID 4326, used to build points.
- **Lines 50–54 — `ALLOWED_TRANSITIONS`**, the only legal status moves:
  - OPEN → IN_PROGRESS or RESOLVED,
  - IN_PROGRESS → RESOLVED or back to OPEN,
  - RESOLVED → OPEN (re-open).
  Anything else is refused.
- **Lines 77–93 — `submit`.**
  - build a report from the request;
  - trim title and description;
  - copy user id, name, and email from the verified headers;
  - if both coordinates were supplied, convert to a `Point` (line 87);
  - save, log, return a summary.
- **Lines 95–124 — `list`, dynamic filtering with JPA `Specification`** (a programmatic WHERE clause):
  - lines 99–104: non-staff, or staff who did not ask for hidden items, get `hidden = false` added to the filter;
  - lines 105–110: optional category and status equality;
  - lines 111–116: optional case-insensitive search over title and description (`coalesce` protects a null description), wrapped in `%...%`;
  - line 117: combine all with AND;
  - lines 119–122: clamp size to 1–100 and page to at least 0, newest first.
- **Lines 126–131 — `nearMe`**: convert kilometres to metres (×1000) and call the native spatial query, optionally filtered by status.
- **Lines 133–145 — `upvote`, with a subtle order:**
  - line 137 checks the report exists **first**. Otherwise a foreign-key violation for a non-existent report would be caught below and misreported as "already upvoted" (409) instead of 404. The comment says exactly this;
  - lines 138–143: insert the upvote row and flush, so the composite-key violation surfaces here → 409 "already upvoted";
  - line 144: atomic counter increment.
- **Lines 147–152 — `requireAdmin`**: same guard as polls.
- **Lines 154–173 — `transitionStatus` (single status change):**
  - line 156: admin only; line 157: load (404);
  - lines 158–162: verify the move is in the allowed map, otherwise 409;
  - line 163: change the status;
  - line 164: write the history row (who, from, to);
  - lines 166–170: publish a `StatusChangedEvent`. Because the listener runs **after commit**, the notification is sent only once the change is genuinely saved. The comment states the guarantee: a notification outage cannot fail this;
  - line 172: return the updated detail.
- **Lines 175–215 — `adminUpdate`, partial update where `null` means "leave unchanged".** This is why the DTO uses boxed types such as `Boolean`, not primitive `boolean`.
  - lines 186–199: if a new status was supplied and differs, run the exact same validated, audited transition path and publish the event;
  - lines 200–202: assignment (blank clears it);
  - lines 203–208: public and internal notes (blank clears them);
  - lines 209–211: hidden flag;
  - lines 212–214: log and return fresh detail.
- **Lines 217–235 — `auditTrail`**: newest-first history, limit clamped to 1–500. Lines 224–231 fetch the report title and category for each row.
  - **Observation:** it calls `findById` twice per row (an N+1 query pattern). Fine at capstone scale; a production system would join instead.
- **Lines 237–242 — `addComment`**: ensure the report exists, save the trimmed comment, return the refreshed detail.
- **Lines 244–272 — `getDetail`:**
  - load the report;
  - lines 247–252: if hidden and the viewer is not staff → 404. Pretending it does not exist is safer than 403, which would confirm its existence;
  - lines 253–257 map comments; lines 258–263 map history;
  - lines 265–271 assemble the detail including photo URLs.
- **Lines 274–279 — `myReports`**: the caller's own reports, newest first.
- **Lines 281–292 — `communityStats`**: public numbers — total reports, resolved, resolution rate (rounded integer, divide-by-zero guarded), total upvotes. No personal data, which is why the gateway allows it without a token.
- **Lines 294–301 — `trend`**: days clamped to 7–90, delegated to a native recursive query, mapped to `(day, count)`.
- **Lines 303–321 — `analyticsSummary`**: builds a status→count map and a category→count map by iterating the enum (each is a COUNT query), plus average resolution hours and reports in the last seven days.
- **Lines 323–332** — `getFeedbackOrThrow` (404 helper) and `point(lat, lng)`. The point is created as `Coordinate(lng, lat)`: **longitude is X, latitude is Y**. This is a classic bug source, hence the comment on line 329.
- **Lines 334–348** — `latOf` and `lngOf` (Y and X, null-safe) plus `toSummary`.

### 10.4 Endpoints

File: [FeedbackController.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/controller/FeedbackController.java)

- **47–53** — `POST /api/v1/feedback`, submit (authenticated).
- **55–67** — `GET /api/v1/feedback`, paged list. Note `@CurrentUser(required = false)` (line 64) so anonymous browsing works, and `includeHidden` defaults to false (line 65).
- **69–77** — `PATCH /{id}`, admin partial update.
- **79–88** — `POST /{id}/photos`, multipart upload handled by the image service.
- **90–100** — `GET /admin/audit`, with an inline admin check (96–98).
- **102–107** — `GET /mine`, the caller's own reports.
- **109–118** — `GET /near-me?lat&lng&radiusKm&status`, radius default 5 km.
- **120–126** — `GET /{id}`, detail.
- **128–134** — `POST /{id}/upvote`.
- **136–143** — `POST /{id}/status`.
- **145–153** — `PUT /{id}/status`, same handler, because some clients send PUT. The comment calls it a spec convenience.
- **155–162** — `POST /{id}/comments`.
- **164–169** — `GET /community-stats`, public.
- **171–181** — `GET /admin/trend`, inline admin check.
- **183–192** — `GET /analytics/summary`, inline admin check.

Route order matters: `/community-stats` is declared before `/{id}`; otherwise Spring would try to read "community-stats" as an id.

### 10.5 Database queries

File: [FeedbackRepository.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/repository/FeedbackRepository.java)

- **Line 12** — extends the JPA repository plus the specification executor, enabling the dynamic filters from section 10.3.
- **Line 14** — `findByUserIdOrderByIdDesc`: a derived query. Spring reads the method name and writes the SQL.
- **Lines 16–18** — atomic upvote increment, same pattern as poll options.
- **Lines 20–34 — the native radius query:**
  - line 23: `ST_Distance_Sphere(point, ST_SRID(Point(:lng, :lat), 4326))` computes great-circle **metres** on the Earth's surface between the report and the caller;
  - line 27: keep only rows within `radiusMeters`;
  - line 28: `COALESCE(:status, f.status)` — a null status means "do not filter". One query serves both cases;
  - line 29: nearest first;
  - lines 24–25: return latitude and longitude through `ST_X` and `ST_Y`.
- **Lines 36–48 — daily trend with a recursive CTE:**
  - lines 38–42 generate one row per day, starting `:days` ago up to today;
  - lines 43–46 LEFT JOIN count reports per day. The LEFT JOIN is why days with zero reports still appear as 0; a simple GROUP BY on feedback alone would skip empty days and break the chart.
- **Lines 50–57** — average hours from submission to first RESOLVED: `TIMESTAMPDIFF(SECOND, created, changed) / 3600`. Returns null if nothing has been resolved.
- **Line 59** — count created after a timestamp (last seven days).

### 10.6 Photo storage

File: [FeedbackImageService.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/FeedbackImageService.java)

- **Lines 36–39** — limits: 3 photos per report, 5 MB each, only JPEG, PNG, or WebP. (Spring's multipart cap is 6 MB per file and 20 MB per request — see 10.8 — so the friendlier 5 MB check fires first.)
- **Lines 45–51** — the upload directory comes from `app.upload-dir` (default `./uploads`).
- **Lines 53–92 — `store`:**
  - line 55: access check;
  - lines 56–58: reject an empty file; 59–61: reject oversize; 62–65: reject the wrong type (never trust the file extension; trust the declared content type);
  - lines 66–69: reject the fourth photo;
  - lines 70–74: choose the extension from the content type;
  - line 75: build a **random** filename with a UUID, so two users cannot overwrite each other and guessing URLs is hard;
  - lines 76–79: **path-traversal guard** — resolve and normalise, then confirm the result still starts inside the upload directory. This blocks `../` tricks;
  - lines 80–84: create folders and copy the bytes;
  - lines 85–88: disk errors become a clean 500;
  - line 89: record the relative path in the database;
  - line 91: return it.
- **Lines 94–99 — `viewUrls`**: turn stored keys into `/uploads/...` URLs that the gateway routes back to this service.
- **Lines 101–111 — `requireAccess`**: only the report's author or staff may add photos; anyone else gets 403.

### 10.7 Serving the photos

File: [UploadsWebConfig.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/config/UploadsWebConfig.java)

- **Lines 24–27** — map the URL `/uploads/**` to the absolute upload folder on disk. Spring then streams files directly; no controller is needed.

### 10.8 Configuration

File: [feedback-service/application.yml](../services/feedback-service/src/main/resources/application.yml)

- **Line 9** — `feedbackdb` on MySQL.
- **Lines 13–16** — `ddl-auto: none`: Hibernate must not invent tables; Flyway owns them. The comment explains that validating a spatial column produces false alarms, so validation is off.
- **Lines 18–19** — Flyway on.
- **Lines 21–24** — multipart limits.
- **Lines 26–30** — health and metrics endpoints.
- **Lines 36–37** — upload directory.

### 10.9 Telling the notification service

Files: [StatusChangedEvent.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/StatusChangedEvent.java), [NotificationForwarder.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/NotificationForwarder.java)

The event (lines 8–11) is a plain record carrying everything the notification service needs: user id, email, name, report id and title, old and new status. No later lookup is required.

The forwarder:

- **Lines 30–41** — an HTTP client pointed at `notification.url` (environment variable `NOTIFICATION_URL`, default `http://localhost:8084`), with 3-second connect and read timeouts, and the shared service key.
- **Line 43** — `@TransactionalEventListener(phase = AFTER_COMMIT)`. This method runs **only after** the database transaction commits. If the transaction rolls back, no notification is sent — and no "status changed" email about something that did not change.
- **Lines 45–54** — POST `/internal/notifications` with the service key and a mirrored payload record (lines 64–65).
- **Lines 55–60** — any failure (service down, timeout, 500) is logged and swallowed. Notifications are supporting infrastructure and must never break the citizen's status update.

---

## 11. Notification service (`:8084`)

Responsibilities: keep each citizen's inbox, track unread state, and trigger the email. It owns `notificationdb`.

### 11.1 The `Notification` entity

File: [Notification.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/entity/Notification.java)

- **Lines 22–47** — id, `user_id`, `type` (for example `REPORT_STATUS`), title, body, `ref_id` (the report or poll id for deep links), `read_at` (null means unread), `created_at`.
- **Lines 49–52** — stamp creation time automatically.
- **Line 54** — a protected no-argument constructor, required by JPA.
- **Lines 57–63** — a convenient constructor for new rows.
- **Lines 65–71** — `isUnread()` is simply "read_at is null"; `markRead()` records the time. Storing **when** it was read is more useful than a boolean.
- **Lines 73–103** — getters.

### 11.2 Repository

File: [NotificationRepository.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/repository/NotificationRepository.java)

- **Line 10** — newest 50 for one user. A bounded result means a predictable payload size.
- **Line 12** — count unread, for the badge.

### 11.3 Schema

File: [V1__create_notifications.sql](../services/notification-service/src/main/resources/db/migration/V1__create_notifications.sql)

- Lines 1–10 create the table.
- Line 12 indexes user lookups.
- Line 13 indexes `(user_id, read_at)` — exactly what the unread count needs.

### 11.4 Logic

File: [NotificationService.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/service/NotificationService.java)

- **Lines 32–50 — `createReportStatusNotification`**, `@Transactional`:
  - lines 34–35: title "Report update: <title>", body "Status changed from X to Y";
  - line 36: save the inbox row. This is the durable part;
  - lines 39–49: only if an email exists, try sending. Any exception is caught and logged (lines 44–47). The comment restates the invariant: the inbox row is already saved, so email is best effort.
- **Lines 52–55 — `inbox`**: read-only transaction, newest 50.
- **Lines 57–60 — `unreadCount`**: read-only.
- **Lines 62–69 — `markRead`**: load by id, **filter by owner** (line 65), otherwise 404. Without that filter, user A could mark user B's notifications read by guessing ids.
- **Lines 71–78 — `markAllRead`**: load the recent 50, flip each unread one, return how many changed.
- **Lines 80–83** — the internal event record, mirroring the feedback service's payload.

### 11.5 Citizen endpoints

File: [InboxController.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/controller/InboxController.java)

- **Lines 35–43 — `InboxItem` DTO**: strips the entity to safe fields, converts `readAt` into `unread`, and the timestamp into text.
- **Lines 45–51** — `GET /api/v1/notifications`: the caller's inbox.
- **Lines 53–58** — `/inbox` alias, because the mobile app uses that path. It delegates to the same method rather than duplicating logic.
- **Lines 60–65** — `/unread-count`, for the badge.
- **Lines 67–73** — `PUT /{id}/read`.
- **Lines 75–81** — `POST /{id}/read` alias (mobile compatibility).
- **Lines 83–88** — `PUT /read-all`.
- **Lines 90–95** — `POST /read-all` alias.

The aliases are pragmatic compatibility shims: the mobile app and the admin panel do not need to agree on the verb as long as the meaning is the same.

### 11.6 The internal door

File: [InternalNotificationController.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/controller/InternalNotificationController.java)

- **Lines 38–41** — the request record with validation annotations (`@NotNull`, `@NotBlank`).
- **Lines 43–56 — `reportStatus`:**
  - lines 48–50: the caller must present `X-Service-Key` matching ours. Line 48 uses `constantTimeEquals` (lines 58–60, `MessageDigest.isEqual`) so response timing cannot leak the key byte by byte;
  - lines 51–54: create the inbox row and email;
  - line 55: 201 Created.
- **Comment line 22** — this path is **not** routed through the gateway. It is service-to-service on the internal network, which is why it has its own key check instead of a JWT.

### 11.7 Calling the email service

File: [EmailClient.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/client/EmailClient.java)

- **Lines 25–35** — build an HTTP client from `app.email-service.base-url` with 3-second timeouts, and remember the service key.
- **Lines 37–52 — `sendReportStatusEmail`:** POST `/api/email/report-status` with the header `X-Service-Key` and the payload. Line 46 logs success; lines 47–51 catch **everything** and warn. The same best-effort principle: a mail failure never becomes a user-facing failure.
- **Lines 54–57** — the payload record, mirroring Express's contract. Field names must match exactly: `email`, `name`, `reportId`, `reportTitle`, `oldStatus`, `newStatus`.

### 11.8 Configuration

File: [notification-service/application.yml](../services/notification-service/src/main/resources/application.yml)

- **Line 9** — `notificationdb`.
- **Lines 13–20** — Hibernate validates the schema, Flyway owns it, times are UTC.
- **Lines 25–31** — `app.internal.service-key`, `app.email-service.base-url`, and `app.email-service.service-key`. Each has a development default and each is overridable by an environment variable (`SERVICE_KEY`, `EMAIL_SERVICE_URL`).
- **Lines 33–37** — health and metrics.

---

## 12. Email service — Express (`:8090`)

The only non-Java service: about 120 lines, no database, no business rules. It exists to demonstrate a second technology and to keep SMTP (the mail protocol) out of Java.

### 12.1 Package

File: [email-service/package.json](../email-service/package.json)

- **Line 2** — the package name. **Line 5** — the entry point, `src/index.js`.
- **Lines 6–10** — scripts:
  - `start`: normal run;
  - `dev`: auto-restart on file save via `node --watch`;
  - `test`: `jest --runInBand` (runs tests one at a time, avoiding port clashes).
- **Lines 12–15** — only two runtime dependencies: `express` (HTTP framework) and `nodemailer` (SMTP client). A minimal surface is a minimal attack surface.
- **Lines 16–19** — dev-only tools: `jest` and `supertest` (simulates HTTP calls against the app without opening a real port).

### 12.2 The launcher

File: [email-service/src/index.js](../email-service/src/index.js)

- **Line 1** — `'use strict'` opts into stricter JavaScript rules.
- **Line 3** — import the configured app from `server.js`. All logic lives there so tests can import it without starting a listener.
- **Line 5** — the port comes from `PORT` or defaults to 8090.
- **Lines 7–10** — start listening and print one line so you can see it booted.

### 12.3 The actual service

File: [email-service/src/server.js](../email-service/src/server.js)

- **Lines 3–18** — a comment acting as the contract: one endpoint, one header, development versus production behaviour, and 502 on SMTP failure. It is the API documentation.
- **Lines 20–21** — import Express and Nodemailer.
- **Line 23** — create the app. **Line 24** — `express.json()` parses JSON request bodies into `req.body`.
- **Line 26** — `SERVICE_KEY` from `EXPRESS_SERVICE_KEY`, default `dev-service-key`.
- **Line 27** — development mode if `EMAIL_DEV_MODE=true` **or** no SMTP host is configured. A fresh clone therefore works with zero mail setup.
- **Line 28** — the sender address.
- **Lines 29–36** — SMTP settings: host, port (587 is the submission port), `secure` for implicit TLS, and credentials only if a username exists.
- **Line 38** — build the transporter once unless in development mode (null). Reusing one transport is efficient.
- **Lines 40–47 — `safeEqual`:** constant-time string comparison.
  - line 43: different lengths fail immediately;
  - line 45: XOR-accumulate every byte;
  - line 46: true only if the accumulator stayed 0.
  Same idea as Java's `MessageDigest.isEqual`.
- **Lines 49–60 — `renderHtml`:** the HTML email.
  - heading with the report title;
  - greeting with a fallback "there" when the name is missing (line 53);
  - the transition sentence (54–55);
  - a call to action and a footer.
  Plain strings, no framework.
- **Lines 62–66 — `renderText`:** a plain-text alternative for clients that block HTML. Good email practice is to always send both.
- **Lines 68–70 — `GET /health`:** returns `{ "status": "ok", "mode": "development" | "smtp" }`. Compose and Kubernetes use this to know when the container is ready.
- **Lines 72–117 — `POST /api/email/report-status`:**
  1. line 74: verify the service key; wrong or missing → 401. This endpoint must never be reachable by a citizen's phone;
  2. lines 79–85: read the six expected fields and require five of them (`name` is optional); missing → 400 listing the requirements;
  3. lines 86–88: a simple email-format check, because sending to garbage addresses wastes SMTP reputation;
  4. lines 92–100: **development mode** logs exactly what would be sent (recipient, subject, body) and returns 200. Your local run does this, which is why the logs show `[email:dev] would send ->` instead of a real email;
  5. lines 104–112: production — `transporter.sendMail` with from, to, subject, text, and HTML, then 200 "Email sent";
  6. lines 113–116: SMTP failure → 502 "Email delivery failed". The Java caller catches that and logs it; the citizen's status change has already succeeded.
- **Lines 119–123 — the error middleware.** Four parameters is how Express recognises an error handler. Any unhandled or malformed-JSON error becomes 400 "Malformed request". The lint comment on line 119 suppresses an unused-parameter warning (`next` must exist for Express to treat it as error middleware).
- **Line 125** — export `app` and `DEV_MODE` for tests.

### 12.4 Tests

File: [email-service/test/server.test.js](../email-service/test/server.test.js)

Six tests, one per rule:

- lines 17–20: no key → 401;
- lines 22–28: wrong key → 401;
- lines 30–36: incomplete body → 400;
- lines 38–44: bad email format → 400;
- lines 46–54: valid payload in development mode → 200 and `success: true`;
- lines 56–60: health endpoint reports `ok`.

`supertest` sends fake requests directly to the app object: no port, no network, fast.

---

## 13. Verified end-to-end run

This exact flow was executed against the locally running stack and verified from the logs.

### Flow

1. Admin login with `admin@civicpulse.in` / `Admin@123`.
2. Register a new citizen (unique email) and log in.
3. Citizen submits a report through the gateway:
   `POST /api/v1/feedback` with title "Broken streetlight near demo park", category `ELECTRICITY`, and coordinates.
4. Admin changes the status:
   `PATCH /api/v1/feedback/2` with `{ "newStatus": "IN_PROGRESS" }`.
5. Citizen checks the inbox:
   `GET /api/v1/notifications`.

### Observed results

| Step | Result |
|---|---|
| Admin login | `success = true` |
| Citizen registration | `success = true` |
| Report submission | created report id `2` |
| Status change | `success = true`, status `IN_PROGRESS` |
| Inbox | 1 row: `[REPORT_STATUS] Report update: Broken streetlight near demo park`, `refId = 2`, `unread = true` |

### Log evidence

Notification service:

```
Inbox row saved for user 5 (report 2)
Report-status email dispatched for report 2
```

Email service (development mode):

```
[email:dev] would send -> {
  "to": "citizen.notify.1796897703@example.com",
  "subject": "Report #2 is now IN_PROGRESS",
  "text": "Hi Demo Citizen,\n\nYour report #2 — Broken streetlight near demo park moved from OPEN to IN_PROGRESS.\n\n— CivicPulse"
}
```

This proves the chain works end to end: gateway → feedback-service → after-commit forwarder → notification-service → Express. In development the email is printed instead of sent, because `EMAIL_DEV_MODE=true` and no SMTP server is configured.

---

## 14. Five design rules

1. **One public door.** Only the gateway port is published. Services trust the `X-User-*` headers because only the gateway can reach them on the deployment network. This is also why MySQL's alternate port is labelled "local tooling only".
2. **Database per service.** `authdb`, `polldb`, `feedbackdb`, `notificationdb`. A service cannot join another service's tables. Reporter name and email are copied into feedback at submit time (migration V4) instead of reaching across to auth.
3. **The database enforces the invariants.** One vote and one upvote are composite primary keys, not `if` statements, so races cannot beat them. Poll windows have a CHECK constraint. Emails are unique at database level.
4. **Failures are classified.** Every expected problem is a `ServiceException` with a stable code. Unexpected ones become a generic 500 with the stack trace kept in the log. Supporting failures (email, notification) are logged, never surfaced to the user.
5. **The clock and the database are the truth.** Poll status is not stored; it is derived from start and end times. History and audit rows are append-only records of what actually happened. Schema changes are numbered migrations, never manual edits.

---

## 15. Wiring fixes applied

While preparing this guide and the end-to-end test, three small wiring defects were fixed.

1. **Email URL was never read.** [EmailClient.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/client/EmailClient.java#L25) read `${email.url}` and `${email-service.service-key}`, while the service's own YAML defines `app.email-service.base-url` and `app.email-service.service-key`. The result was that `EMAIL_SERVICE_URL` (set in Docker Compose, Kubernetes, and Helm) was silently ignored and the code always fell back to `localhost:8090`. It now reads the real keys.
2. **Internal service key mismatch.** [InternalNotificationController.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/controller/InternalNotificationController.java#L33) read `${internal.service-key}`, while the YAML defines `app.internal.service-key` (fed by `SERVICE_KEY`). Aligned, so a custom service key now actually takes effect.
3. **Two stale comments.**
   - [FeedbackImage.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/entity/FeedbackImage.java#L13) said photos live in MinIO; they actually live on local disk.
   - [FeedbackRepository.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/repository/FeedbackRepository.java#L20) claimed a SPATIAL index is used; no such index is created, and the query computes distances per row.

After the fix, the notification service was rebuilt and the end-to-end test in section 13 confirmed that the email reaches the Express log.

---

## Appendix A — API endpoints

All paths below go through the gateway on port 8080. "Token" means a valid JWT is required. "Admin" means the token must belong to an admin.

| Method | Path | Access | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | public | Create a citizen account |
| POST | `/api/v1/auth/login` | public | Log in, receive a 24-hour token |
| POST | `/api/v1/auth/logout` | token | Stateless courtesy endpoint |
| GET | `/api/v1/auth/me` | token | Current user profile |
| GET | `/api/v1/auth/admin/users` | admin | List users (role filter, search, paging) |
| PATCH | `/api/v1/auth/admin/users/{id}/role` | admin | Change a user's role |
| POST | `/api/v1/polls` | admin | Create a poll |
| GET | `/api/v1/polls?status=active\|scheduled\|closed\|all` | public | List polls |
| GET | `/api/v1/polls/{id}` | public (token enriches) | Poll detail with live results |
| GET | `/api/v1/polls/{id}/results` | public (token enriches) | Live results |
| POST | `/api/v1/polls/{id}/vote` | token | Cast a vote |
| POST | `/api/v1/polls/{id}/close` | admin | Close a poll early |
| GET | `/api/v1/polls/analytics/summary` | admin | Poll participation analytics |
| POST | `/api/v1/feedback` | token | Submit a report |
| GET | `/api/v1/feedback` | public (staff sees more) | Paged, filtered report list |
| PATCH | `/api/v1/feedback/{id}` | admin | Partial update (status, assignment, notes, hidden) |
| POST | `/api/v1/feedback/{id}/photos` | author or staff | Upload a report photo |
| GET | `/api/v1/feedback/admin/audit` | admin | Status-transition audit trail |
| GET | `/api/v1/feedback/admin/trend?days=30` | admin | Daily report trend |
| GET | `/api/v1/feedback/mine` | token | Caller's own reports |
| GET | `/api/v1/feedback/near-me?lat&lng&radiusKm&status` | public | Reports within a radius |
| GET | `/api/v1/feedback/{id}` | public (token enriches) | Report detail with comments and history |
| POST | `/api/v1/feedback/{id}/upvote` | token | One upvote per citizen |
| POST | `/api/v1/feedback/{id}/status` | admin | Status transition (audited) |
| PUT | `/api/v1/feedback/{id}/status` | admin | Same transition, PUT form |
| POST | `/api/v1/feedback/{id}/comments` | token | Add a comment |
| GET | `/api/v1/feedback/community-stats` | public | Community impact numbers |
| GET | `/api/v1/feedback/analytics/summary` | admin | Feedback analytics |
| GET | `/api/v1/notifications` | token | Caller's inbox |
| GET | `/api/v1/notifications/inbox` | token | Alias used by the mobile app |
| GET | `/api/v1/notifications/unread-count` | token | Unread badge count |
| PUT | `/api/v1/notifications/{id}/read` | token | Mark one read |
| POST | `/api/v1/notifications/{id}/read` | token | Alias of the above |
| PUT | `/api/v1/notifications/read-all` | token | Mark all read |
| POST | `/api/v1/notifications/read-all` | token | Alias of the above |
| GET | `/uploads/**` | public | Report photos |
| POST | `/internal/notifications` | service key only | Service-to-service intake (not routed through the gateway) |
| POST | `/api/email/report-status` | service key only | Express email endpoint (called by notification-service) |
| GET | `/health` | public | Express health check |

---

## Appendix B — Database tables

### `authdb`

| Table | Purpose | Key rule |
|---|---|---|
| `users` | One row per account | Unique email; role is CITIZEN or ADMIN; BCrypt password hash |

### `polldb`

| Table | Purpose | Key rule |
|---|---|---|
| `polls` | Poll question and time window | CHECK end > start |
| `poll_options` | Choices per poll | Cascades with the poll |
| `poll_participation` | Proof that a user voted | Primary key `(poll_id, user_id)` — one vote per person |
| `ballots` | Anonymous counted votes | No user id — cannot be traced |

### `feedbackdb`

| Table | Purpose | Key rule |
|---|---|---|
| `feedback` | One row per report | Optional spatial point; status OPEN/IN_PROGRESS/RESOLVED |
| `feedback_images` | Photo paths per report | Cascades with the report |
| `feedback_status_history` | Every status change | Append-only audit trail |
| `feedback_upvotes` | Who upvoted what | Primary key `(feedback_id, user_id)` — one upvote per person |
| `comments` | Comments per report | Cascades with the report |

### `notificationdb`

| Table | Purpose | Key rule |
|---|---|---|
| `notifications` | One row per inbox message | `read_at` null means unread; indexed by user and read state |

---

## Appendix C — File inventory

### Build

- [services/pom.xml](../services/pom.xml) — parent build recipe.

### `common`

- [ApiResponse.java](../services/common/src/main/java/com/example/feedbackapp/common/api/ApiResponse.java)
- [ErrorResponse.java](../services/common/src/main/java/com/example/feedbackapp/common/api/ErrorResponse.java)
- [ErrorCode.java](../services/common/src/main/java/com/example/feedbackapp/common/error/ErrorCode.java)
- [ServiceException.java](../services/common/src/main/java/com/example/feedbackapp/common/error/ServiceException.java)
- [GlobalExceptionHandler.java](../services/common/src/main/java/com/example/feedbackapp/common/web/GlobalExceptionHandler.java)
- [CurrentUser.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CurrentUser.java)
- [CurrentUserArgumentResolver.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CurrentUserArgumentResolver.java)
- [GatewayUser.java](../services/common/src/main/java/com/example/feedbackapp/common/web/GatewayUser.java)
- [CommonWebAutoConfiguration.java](../services/common/src/main/java/com/example/feedbackapp/common/web/CommonWebAutoConfiguration.java)

### `api-gateway`

- [application.yml](../services/api-gateway/src/main/resources/application.yml)
- [JwtProperties.java](../services/api-gateway/src/main/java/com/example/feedbackapp/gateway/security/JwtProperties.java)
- [JwtAuthGlobalFilter.java](../services/api-gateway/src/main/java/com/example/feedbackapp/gateway/security/JwtAuthGlobalFilter.java)

### `auth-service`

- [application.yml](../services/auth-service/src/main/resources/application.yml)
- [V1__create_users.sql](../services/auth-service/src/main/resources/db/migration/V1__create_users.sql)
- [V2__seed_admin.sql](../services/auth-service/src/main/resources/db/migration/V2__seed_admin.sql)
- [User.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/entity/User.java)
- [AuthService.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/service/AuthService.java)
- [AuthController.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/controller/AuthController.java)
- [JwtTokenProvider.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/security/JwtTokenProvider.java)
- [JwtAuthenticationFilter.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/security/JwtAuthenticationFilter.java)
- [SecurityConfig.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/config/SecurityConfig.java)
- [AdminUserController.java](../services/auth-service/src/main/java/com/example/feedbackapp/auth/controller/AdminUserController.java)
- `AdminUserService.java` — list users, role changes, self-demotion guard, paging clamp.

### `poll-service`

- [application.yml](../services/poll-service/src/main/resources/application.yml)
- [V1__create_polls.sql](../services/poll-service/src/main/resources/db/migration/V1__create_polls.sql)
- [Poll.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/Poll.java)
- [PollParticipation.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/PollParticipation.java)
- [PollParticipationId.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/PollParticipationId.java)
- [Ballot.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/entity/Ballot.java)
- [PollService.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/service/PollService.java)
- [PollController.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/controller/PollController.java)
- [PollOptionRepository.java](../services/poll-service/src/main/java/com/example/feedbackapp/polls/repository/PollOptionRepository.java)

### `feedback-service`

- [application.yml](../services/feedback-service/src/main/resources/application.yml)
- [V1__create_feedback.sql](../services/feedback-service/src/main/resources/db/migration/V1__create_feedback.sql)
- [V2__admin_operations.sql](../services/feedback-service/src/main/resources/db/migration/V2__admin_operations.sql)
- [V3__drop_sentiment_columns.sql](../services/feedback-service/src/main/resources/db/migration/V3__drop_sentiment_columns.sql)
- [V4__reporter_contact.sql](../services/feedback-service/src/main/resources/db/migration/V4__reporter_contact.sql)
- [Feedback.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/entity/Feedback.java)
- [FeedbackImage.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/entity/FeedbackImage.java)
- [FeedbackService.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/FeedbackService.java)
- [FeedbackController.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/controller/FeedbackController.java)
- [FeedbackRepository.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/repository/FeedbackRepository.java)
- [FeedbackImageService.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/FeedbackImageService.java)
- [UploadsWebConfig.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/config/UploadsWebConfig.java)
- [StatusChangedEvent.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/StatusChangedEvent.java)
- [NotificationForwarder.java](../services/feedback-service/src/main/java/com/example/feedbackapp/feedback/service/NotificationForwarder.java)

### `notification-service`

- [application.yml](../services/notification-service/src/main/resources/application.yml)
- [V1__create_notifications.sql](../services/notification-service/src/main/resources/db/migration/V1__create_notifications.sql)
- [Notification.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/entity/Notification.java)
- [NotificationRepository.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/repository/NotificationRepository.java)
- [NotificationService.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/service/NotificationService.java)
- [InboxController.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/controller/InboxController.java)
- [InternalNotificationController.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/controller/InternalNotificationController.java)
- [EmailClient.java](../services/notification-service/src/main/java/com/example/feedbackapp/notifications/client/EmailClient.java)

### `email-service`

- [package.json](../email-service/package.json)
- [src/index.js](../email-service/src/index.js)
- [src/server.js](../email-service/src/server.js)
- [test/server.test.js](../email-service/test/server.test.js)

---

*End of document.*
