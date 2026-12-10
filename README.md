# Todo API

A fully type-safe Todo REST API built with Express, Drizzle ORM and Zod, including JWT authentication
with persistent refresh tokens, role/permission based authorization, shared todo lists and threaded
comments with live updates.

## Tech Stack

**Runtime & Framework**
- **Node.js 24** (see `.nvmrc`) / **TypeScript** - type-safe JavaScript
- **Express 5** - web framework
- **Zod** - request validation (body, params and query) and type inference
- **Pino / pino-http** - structured logging (`pino-pretty` in development, `pino-roll` for rotated log files)
- **Server-Sent Events** - live updates of todo discussions (no extra library)

**Database**
- **PostgreSQL 16** - database
- **Drizzle ORM** (`drizzle-orm`, `drizzle-kit`, `drizzle-zod`) - queries, schema and migrations
- **postgres.js** - database driver
- **PGlite** - in-memory PostgreSQL used for tests

**Authentication & Authorization**
- **Jose** - signing and verifying JWT access tokens (HS256, only tokens issued by this API for this API are accepted)
- **bcrypt** - password hashing
- Opaque **refresh tokens**, stored hashed (SHA-256) in the `refresh_tokens` table and rotated on every use. A rotation
  marks the old token and creates the new one in one transaction, so a failure in between leaves the old token usable.
  Presenting a rotated token again after a short grace period revokes the whole login (token family), and so does a
  logout. A login ends after a fixed maximum age (`REFRESH_TOKEN_FAMILY_MAX_AGE_MS`, 30 days), however often it is
  rotated. An hourly job removes expired tokens and every token of a login after its maximum age; rotated tokens are
  kept as long as their login lives, so their reuse is always detected.
- The refresh token travels in the JSON body by default. A client that sends `X-Auth-Transport: cookie` gets it as an
  HttpOnly cookie instead (see [Authentication](#authentication)).
- Role/permission based access control (`user`, `admin`, `deployer`) stored in the database, plus per-list roles
  (`owner`, `editor`, `viewer`) for shared todo lists

**Security & Middleware**
- **helmet** - security headers
- **cors** - allowed origins via `ALLOWED_ORIGINS`
- **express-rate-limit** - rate limiting for `/api` and stricter limits for sensitive routes
- **compression**, **cookie-parser**

**Tooling**
- **Vitest** + **Supertest** - unit and integration tests
- **ESLint** (typescript-eslint) - linting
- **nodemon**, **ts-node**, **tsc-alias** - development and build
- **Docker / Docker Compose** - API and updater images, Postgres, Adminer and the frontend
- **GitHub Actions** - lint, build, test and image push to GHCR (development and release)

## Getting Started

```bash
nvm use                # Node 24
npm ci
cp .env.example .env   # and fill in the variables listed below
npm run docker:db      # starts only Postgres via Docker Compose
npm run db:migrate     # applies the migrations from ./drizzle
npm run dev            # starts the API with nodemon
```

In `.env` the `DATABASE_URL` must use `localhost` as host (`postgres` only exists inside of the compose network).
The Postgres container reads `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` from `.env.database`.

### Environment Variables

Validated at startup in `env.ts` (the process exits when something is missing or invalid). See `.env.example`
for all values with their defaults.

| Variable | Description |
|---|---|
| `APP_STAGE` | `dev`, `test` or `production` (default `dev`; the docker image sets `production`) |
| `PORT` | Port of the API (default `3000`) |
| `DATABASE_URL` | Must start with `postgresql://` (not needed for tests) |
| `ALLOWED_ORIGINS` | Comma separated list of foreign origins that may call the API from a browser (CORS); none by default, the frontend uses the same origin. No wildcard |
| `LOG_FILE` | Optional path of a log file, written in addition to stdout (rotated daily or at 10 MB, newest 14 files kept) |
| `LOG_LEVEL` | `trace`, `debug`, `info`, `warn`, `error` or `fatal` |
| `ACCESS_TOKEN_SECRET` | Signs the JWT access tokens. In production at least 32 characters and no placeholder are required (e.g. `openssl rand -base64 48`) |
| `ACCESS_TOKEN_TTL` | Lifetime of the access token as a number with a unit (`s`, `m`, `h`, `d`, `w`, `y`), default `15m` |
| `REFRESH_TOKEN_TTL_MS` | Lifetime of a refresh token in ms (default 7 days); a login ends after `REFRESH_TOKEN_FAMILY_MAX_AGE_MS` at the latest |
| `REFRESH_TOKEN_MAX_PER_USER` | Maximum number of active logins per user, default `6`; the oldest are removed |
| `REFRESH_TOKEN_FAMILY_MAX_AGE_MS` | Maximum lifetime of a login, however often its refresh token is rotated, default 30 days; a change applies to existing logins too |
| `BCRYPT_SALT_ROUNDS` | Cost factor for bcrypt (min. 8) |
| `TRUST_PROXY` | Number of reverse proxies in front of the API (default `0`), see [Request Limits](#request-limits) |
| `RATE_LIMIT_PER_IP` / `RATE_LIMIT_WINDOW_MS` | Requests per IP (min. 100) within the time window |
| `LOGIN_RATE_LIMIT_MAX` / `LOGIN_RATE_LIMIT_WINDOW_MS` | Failed login attempts per IP (default `10` per 15 minutes) |
| `LOGIN_ACCOUNT_RATE_LIMIT_MAX` / `LOGIN_ACCOUNT_RATE_LIMIT_WINDOW_MS` | Failed login attempts per account, from any IP (default `10` per 15 minutes) |
| `TOKEN_RATE_LIMIT_MAX` / `TOKEN_RATE_LIMIT_WINDOW_MS` | Requests to `/auth/refresh` and `/auth/logout` per IP, each counted separately (default `60` per 15 minutes) |
| `REGISTER_RATE_LIMIT_MAX` / `REGISTER_RATE_LIMIT_WINDOW_MS` | Registrations per IP (default `5` per hour) |
| `INVITATION_RATE_LIMIT_MAX` / `INVITATION_RATE_LIMIT_WINDOW_MS` | Invitations to todo lists per user, unknown usernames included (default `20` per hour) |
| `DOCKER_OPERATION_RATE_LIMIT_MAX` / `DOCKER_OPERATION_RATE_LIMIT_WINDOW_MS` | Docker operations (pull, deploy, restart) per IP (default `10` per 15 minutes) |
| `EXPOSE_ERROR_DETAILS` | Developer flag (default `false`): responses contain the complete error and the reason of a 403. Refused when `APP_STAGE=production` |
| `UPDATER_*` | Only used by the updater container (`UPDATER_PROJECT_DIR`, poll interval, health and command timeouts), see `env.ts` |

### Scripts

| Script | Description |
|---|---|
| `npm run dev` | Start the API with nodemon |
| `npm run build` / `npm start` | Compile with `tsconfig.build.json` (without tests) / start the compiled app |
| `npm test` / `npm run test:run` | Run the tests in watch mode / once |
| `npm run test:ui` / `test:coverage` | Run the tests with the Vitest UI / with coverage |
| `npm run lint` / `lint:fix` | Lint the code |
| `npm run db:generate` / `db:migrate` / `db:push` / `db:studio` / `db:drop` | Drizzle Kit commands |
| `npm run user:create -- --email … --username … --role admin` | Create a user or add roles, see [Roles](#roles-and-permissions) |
| `npm run docker:db` / `docker:up` / `docker:adminer` | Start only Postgres / the whole stack with a locally built API image / Adminer |
| `npm run docker:down` / `docker:logs` / `docker:restart` / `docker:reset` | Stop the services / follow the Postgres logs / restart Postgres / recreate the containers |

Releases are created with `npm version` on the `main` branch; the CI verifies that the release tag matches
the version in `package.json`.

## API Overview

All routes live under `/api`. Everything except the routes marked as public requires a
`Authorization: Bearer <accessToken>` header.

| Route | Description |
|---|---|
| `GET /health` | Health check including database state (public) |
| `GET /version` | Name, version, stage and commit of the running API (public) |
| `POST /auth/register`, `/auth/login`, `/auth/refresh` | Registration, login and token rotation (public) |
| `POST /auth/logout` | Ends the login of the given refresh token, all its tokens included (needs no access token); in cookie mode it also removes the cookie |
| `/todos` | CRUD for todos, plus `GET /todos/:todoId/comments` (the discussion) and `GET /todos/:todoId/comments/events` (live updates as SSE) |
| `/todo-comments` | Create, read, update and delete comments, including replies (`GET /todo-comments/:commentId/replies`) and `@mentions` |
| `/todo-lists` | CRUD for todo lists, their todos, members, invitations and the transfer of ownership |
| `/todo-list-invitations` | The own invitations: list, accept and decline |
| `/todo-list-contacts` | Suggestions for invitations: the users the current user already shares a list with |
| `/users` | List, read, update and delete users (own user or admin) |
| `/admin` | User roles (`admin`) and [Docker operations](#docker-operations) (`deployer`) |

### Todo lists and access

A todo either belongs to a list or only to its creator. All access rules live in `TodoService`
(`canAccessTodo`, `canEditTodo`, `canDeleteTodo`):

- **Todo in a list:** every member may read it and take part in its discussion, `editor` and `owner` may change it,
  the `owner` (or the `editor` who created it) may delete it. The creator has no extra rights there.
- **Todo without a list:** only its creator (or an admin).
- Lists are shared by invitation (only the owner invites), members can leave, and the owner can transfer the list.
  Limits against abuse (lists per user, todos per list, members, open invitations) are defined in
  `src/modules/todo-lists/limits.ts`.
- The discussion of a todo is moderated by the list owner (or the creator of a todo without list) and admins:
  they can remove comments (a placeholder stays visible). Only the author can change a comment, admins included.
- A todo that leaves its list (the list is deleted, or the todo is taken out) goes back to its creator, but only to a
  creator who is still in the list. A former member would get the discussion that went on without them: their todos
  are deleted with the list and cannot be taken out (409), like the todos of deleted users. Moving them into another
  list stays possible.

### Roles and permissions

Permissions (`todos:read`, `todo-lists:share`, `users:delete`, ...) are defined in
`src/modules/authorization/permissions.ts`.

| Role | Permissions |
|---|---|
| `user` | Own todos, lists, comments and profile (default role of every account) |
| `admin` | `admin:all` and `users:list`. `admin:all` grants every permission **except** the docker ones |
| `deployer` | Only the docker operations: `admin:docker:status`, `admin:docker:logs`, `admin:docker:pull`, `admin:docker:deploy`, `admin:docker:restart` |

Controlling docker gives full control over the host, so these permissions are never covered by `admin:all` and have
to be granted with the role `deployer` (roles are combined). Every admin may grant and revoke every role, `deployer`
included; an admin cannot remove their own role `admin`, and the last admin keeps it. Routes of the admin area check the permissions against
the database on every request, so a revoked role takes effect immediately.

Users and roles are created with `src/scripts/createUser.ts`, e.g. the first admin of an empty database. The
password is asked for twice without being shown (without a terminal it is read from the first line of stdin).

```bash
# development
npm run user:create -- --email admin@example.com --username admin --role admin

# in the running api container
docker compose --env-file deploy.env exec api node dist/src/scripts/createUser.js \
  --email admin@example.com --username admin --role admin --role deployer
```

Options: `--email` (required), `--username` (required for a new user), `--first-name`, `--last-name`,
`--role` (repeatable or comma separated), `--help`. For an existing user only the roles are added. A logged-in user
has to log in again to get the new roles into the access token.

### Docker operations

The API never talks to docker itself. Operations are queued in the table `deployments` and executed one after another
by the separate **updater** container (`src/modules/updater`, image `todo-api-updater`), the only container with
access to the docker socket. It runs fixed `docker compose` commands for the service `api` only, never through a
shell. Only released versions (`1.2.3`) can be pulled or deployed, and only one operation can be queued or running
at a time.

A deploy that does not become healthy is rolled back: the updater puts the previous `API_IMAGE_TAG` line of
`deploy.env` back exactly as it was (also a tag written by hand, e.g. `latest`) and starts the API from it. When it
changes `deploy.env`, the file keeps its owner and mode, so it stays editable on the host without `sudo`.
Migrations are not rolled back (drizzle has no down migrations; a failed migration changes nothing, all pending ones
run in one transaction). When the failed version did apply migrations, the updater still rolls back, so the API stays
reachable, but the operation says so: the previous version then runs on the newer schema until a fixed version is
deployed.

| Route | Permission | Description |
|---|---|---|
| `GET /api/admin/version` | `admin:docker:status` | Version of the running API |
| `GET /api/admin/deployments?limit=20` | `admin:docker:status` | History of the operations, newest first |
| `GET /api/admin/deployments/:deploymentId` | `admin:docker:status` | One operation including the end of its output |
| `POST /api/admin/deployments/pull` | `admin:docker:pull` | Body `{ "tag": "1.2.3" }`, pulls that API image |
| `POST /api/admin/deployments/deploy` | `admin:docker:deploy` | Body `{ "tag": "1.2.3" }`, switches the API to that version, rolls back automatically if it does not become healthy |
| `POST /api/admin/deployments/restart` | `admin:docker:restart` | Restarts the API container |
| `GET /api/admin/containers` | `admin:docker:status` | Status snapshot of all containers of the compose project (`stale: true` when the updater does not report) |
| `GET /api/admin/containers/:service/logs?tail=200` | `admin:docker:logs` | The last log lines of one service |

The `POST` routes answer `202` with the status url in the `Location` header and `409` while another operation is
queued or running. Migrations only run forwards, so check them before rolling back across a migration.

## Docker

| File | Purpose |
|---|---|
| `docker-compose.yml` | Base configuration for production: Postgres without a host port, Adminer on demand (`--profile tools`), the API, the frontend and the updater from GHCR in fixed versions; only the frontend has a published port |
| `docker-compose.dev.yml` | Development only: publishes Postgres on `127.0.0.1:5432` and the API on `127.0.0.1:3000`, builds the images locally; frontend (`--profile frontend`, from `../todo-frontend`) and updater (`--profile updater`) only on demand |

The `npm run docker:*` scripts always use both files.

### Development
- `npm run docker:db` starts only Postgres, the API runs on the host with `npm run dev`.
- `npm run docker:up` starts the whole stack with an API image built from the local `Dockerfile`.
  Do not run it together with `npm run dev`, both use port 3000.
- `npm run docker:adminer` starts Adminer on `http://localhost:8080`.

### Production
- Required next to `docker-compose.yml`: `.env.api` (API settings), `.env.database` (Postgres) and `deploy.env`
  (image versions and updater settings, see `deploy.env.example`).
- Start every command with the env file, e.g. `docker compose --env-file deploy.env up -d`.
- The frontend's nginx serves the web app and forwards `/api` to the API inside of the compose network.
- The API image runs migrations on start (`entrypoint.sh`), runs as the unprivileged user `node` and has a
  `HEALTHCHECK` on `/api/health`.
- Postgres data (`./postgres_data`) and API logs (`./api_logs`) are bind mounts next to the compose file;
  `api_logs` must be writable for uid 1000.
- The container logs (`docker compose logs`) of every service are limited to 5 files of 10 MB (`logging` in `docker-compose.yml`), so
  they do not pile up; the limit applies once the containers are recreated.

## Error Handling

Errors are answered by `globalErrorHandler` (`src/middleware/globalErrorHandler.ts`) through the response helpers
of `ExpressAPI` (`respondBadRequest`, `respondConflict`, ...).

- Throw an `HttpError` (`src/utils/HttpError.ts`, e.g. `HttpError.conflict("...")`) when the message is meant for the client.
- Unique and foreign key violations of the database are mapped to 409 and 400 without exposing the query.
- Every 403 answers only `Insufficient Permissions!`, so a response does not reveal which permission or rule is
  missing. The reason is logged as `Access denied`.
- Every other error is answered with a generic text. For 5xx errors it contains an error id (also sent as
  `X-Error-ID` header) which can be looked up in the logs.
- Values of failed database queries and common secret fields are removed from the logs (`src/utils/logger.ts`).

## Authentication

- Access tokens are JWTs signed with HS256 and carry `iss`, `aud` and `sub` (the user id). They are only accepted when
  algorithm, issuer, audience, expiry and the structure of the claims are correct.
- A missing, invalid or expired token means "not authenticated": public routes keep working, protected routes answer
  `401` with `WWW-Authenticate: Bearer error="invalid_token"`, which is the signal for a client to refresh.
- **Refresh token as cookie (opt-in):** with the header `X-Auth-Transport: cookie`, register, login and refresh set the
  refresh token as cookie `refresh_token` (`HttpOnly`, `SameSite=Strict`, `Path=/api/auth`, `Secure` when the request
  came in over https, which needs a correct `TRUST_PROXY` behind a proxy) and leave it out of the body. Refresh and
  logout then read it from the cookie when the body has none. In this mode a refresh without a token answers `401`, a
  logout `200` and it always removes the cookie. A failed refresh leaves the cookie alone, so a second tab that lost a
  race does not log the user out.
- Without the header nothing changes and a sent cookie is ignored, so the API and an older frontend can be deployed
  separately. A site of another origin cannot use the cookie: the browser does not send it (`SameSite=Strict`), and
  the custom header requires a CORS preflight that only `ALLOWED_ORIGINS` pass.

## Request Limits

- Throttled requests are rejected before their body is parsed. Only JSON bodies up to 100 kb are accepted.
- `/api` has a general limit per IP, login, registration, token, invitation and docker routes have stricter ones.
  All counters are held in memory, so they are valid per instance and reset on restart.
- Behind a reverse proxy set `TRUST_PROXY` to the number of proxies, otherwise all clients share the IP of the proxy.
  Never set it without a proxy: the `X-Forwarded-For` header could be forged to bypass the limits. In the compose
  setup the frontend's nginx always counts as one proxy.

## Project Structure

```
todo-api/
├── src/
│   ├── db/
│   │   ├── schema/index.ts         # Collects all module schemas for Drizzle
│   │   ├── index.ts                # Database connection (postgres.js) and waitForDatabase
│   │   └── migrate.ts              # Migration runner (used by entrypoint.sh)
│   ├── middleware/                 # Authentication, permissions and access checks, validation,
│   │                               # rate limits, error handler, request logging
│   ├── modules/
│   │   ├── core/
│   │   │   ├── BaseModule.ts       # Base class for all modules (dependsOn)
│   │   │   ├── APIModule.ts        # Base class for modules that expose Express routes
│   │   │   ├── moduleLoader.ts     # Finds and loads all *API.ts / *Service.ts files at startup
│   │   │   └── resolveModule.ts    # Creates the module singletons, detects dependency cycles
│   │   ├── express/                # ExpressAPI (app setup, routing, response helpers), VersionService
│   │   ├── authentication/         # Register, login, JWT, refresh tokens and their cleanup job
│   │   ├── authorization/          # Roles, permissions and their resolution per user
│   │   ├── users/                  # User management
│   │   ├── todos/                  # Todos, comments (replies, mentions) and their live events (SSE)
│   │   ├── todo-lists/             # Todo lists, members, invitations, contacts and limits
│   │   ├── admin/                  # Admin API: user roles and the queue of the docker operations
│   │   └── updater/                # Updater process that executes the docker operations
│   ├── scripts/                    # Command line scripts, e.g. createUser (users and roles)
│   ├── utils/                      # logger, HttpError, dbErrors, passwords, typedHandler, ...
│   └── index.ts                    # Application entry point
├── tests/                          # Test setup (PGlite database, Express app) and helpers
├── drizzle/                        # SQL migrations
├── .github/workflows/ci.yml        # Lint, build, test, Docker push
├── Dockerfile / entrypoint.sh      # API image (default target) and updater image (target updater)
├── docker-compose.yml              # Base configuration for production
├── docker-compose.dev.yml          # Additions for development only
├── .env.example / deploy.env.example
├── tsconfig.json                   # IDE and type checking (includes tests)
├── tsconfig.build.json             # Production build (excludes tests)
├── drizzle.config.ts / env.ts / eslint.config.mjs / nodemon.json / vitest.config.mjs
└── package.json
```

Every feature module follows the same pattern: `XAPI` (routes, extends `APIModule`), `XService`
(business logic, extends `BaseModule`), `schema/` (Drizzle tables plus Zod schemas) and `test/`.
Modules are singletons, found automatically by `moduleLoader` at startup, and declare their dependencies with
`this.dependsOn(...)` in the constructor; a dependency cycle stops the start with every cycle in the error.

## Testing

Tests run against an in-memory PGlite database that gets all migrations applied, so no running Postgres is
needed. Use `npm run test:run`; the Node version from `.nvmrc` is required.
