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
access to the docker socket. It runs fixed `docker compose` commands for the services `api` and `frontend` only (an
allow-list, every operation carries its `service`, default `api`), never through a shell. Only released versions
(`1.2.3`) can be pulled or deployed, and only one operation can be queued or running at a time, for both services
together.

**A deploy has no gap.** The old container keeps serving until the new one is healthy and the gateway was switched:

1. `docker compose exec -T gateway nginx -t`: the gateway has to be running. If not, the operation fails here with a
   clear error and nothing was pulled, started or stopped.
2. The containers of the service are listed. More than one (e.g. an interrupted rollout) is refused here, before
   anything is pulled, started or stopped.
3. `docker compose pull <service>` with the new tag (a missing image stops here, nothing was touched). The ids of the
   running container(s) of the service are remembered.
4. `docker compose up -d --no-deps --no-recreate --scale <service>=2 <service>` starts a second container with the new
   version next to the old one. The gateway still sends all requests to the old one, the new one gets none.
5. The updater waits until exactly that new container is healthy (healthcheck of the image; an image without one counts
   as healthy after 15 seconds of running).
6. Healthy: the name of the new container is written to `gateway/targets/<service>.conf`, then
   `docker compose exec -T gateway nginx -t` and `docker compose exec -T gateway nginx -s reload` switch the gateway to
   it (a reload is graceful, requests that are running finish). If the test or the reload fails, the previous file is
   put back, the new container is removed and the operation ends `rolled_back` (the old container never stopped serving).
7. After a drain time (`UPDATER_DRAIN_MS`, default 3000 ms) `docker stop -t 30` (SIGTERM, the API finishes its
   requests) and `docker rm` remove the old container, then the new tag is written to `deploy.env` (`API_IMAGE_TAG`
   or `FRONTEND_IMAGE_TAG`). If stopping the old container fails, the new tag is still written (the new version is what
   runs and what the gateway serves) but the operation ends `failed` and names the old container, which then has to be
   stopped and removed by hand.
8. Not healthy (or the start failed): the gateway is never switched, only the new container is stopped and removed, the
   old one was never touched and `deploy.env` stays as it was (status `rolled_back`; `failed` when no container of the
   service runs any more). A new version that keeps running but never becomes healthy is only detected once Docker
   reports it unhealthy: with the healthcheck of the api image (30 s start period, 30 s interval, 3 retries) that takes
   about 90 s. A container that exits is detected right away.

The [gateway](#gateway) only sends requests to the container named in its target file, so the new version gets no
traffic before it is healthy, and the old one gets none after the switch. `restart` is the same procedure with the
current tag of `deploy.env`. The old container is never stopped before the new one is healthy, so a failed deploy needs no
rollback command. The container numbers of compose count up (`...-api-1`, then `...-api-2`), so the name of the running
container changes with every deploy.

When the updater starts it makes the target files match what runs (a service with exactly one running container points
to it, a service without one loses its file, with several nothing is changed) and reloads the gateway if a file changed.
It never stops a container for this.

Use the updater (the admin api) for deploys. With one container per service, plain `docker compose up -d` or `down` by
hand cannot break the gateway (see the fallback below), but it does not switch it carefully, so do not run it while an
operation is running.

> **Warning: never run `docker compose up -d` while two containers of `api` or `frontend` exist** (e.g. after an
> interrupted rollout). Compose scales the service back to one and removes the NEWER container, which is typically the
> one the gateway currently points to. That is an outage until the remaining container is up and the updater has
> pointed the target to it. Instead: check `docker compose ps`, read which container `gateway/targets/<service>.conf`
> names, `docker stop` and `docker rm` the other one explicitly, then restart the updater so it reconciles the target.

When the updater was stopped in the middle of a rollout, two containers of the service can remain. The updater removes
nothing on its own: the interrupted operation is marked `failed` with the ids of both containers in its error, and new
operations of that service are refused until you removed the surplus one by hand (`docker stop`, `docker rm` of the
container that is NOT named in `gateway/targets/<service>.conf`; see the warning above, not with `docker compose up`).

Migrations are not rolled back (drizzle has no down migrations; a failed migration changes nothing, all pending ones
run in one transaction). When the failed API version did apply migrations, the operation still ends with `rolled_back`
(the old container keeps serving), but says so: the previous version then runs on the newer schema until a fixed
version is deployed. The frontend has no migrations.

**Migrations must be backward compatible.** Old and new API run side by side for a few seconds during a deploy, and a
rollback runs the old version on the newer schema. So a new migration has to work with the previous API version too
(expand/contract): adding a table, a nullable column or a column with a default comes first; removing or renaming a
column or table, or a `NOT NULL` column without a default, only in a later release, when no running version uses the
old shape any more.

| Route | Permission | Description |
|---|---|---|
| `GET /api/admin/version` | `admin:docker:status` | Version of the running API |
| `GET /api/admin/deployments?limit=20` | `admin:docker:status` | History of the operations, newest first (each with its `service`) |
| `GET /api/admin/deployments/:deploymentId` | `admin:docker:status` | One operation including the end of its output |
| `POST /api/admin/deployments/pull` | `admin:docker:pull` | Body `{ "tag": "1.2.3", "service": "api" }`, pulls that image; `service` is `api` (default) or `frontend` |
| `POST /api/admin/deployments/deploy` | `admin:docker:deploy` | Body `{ "tag": "1.2.3", "service": "frontend" }`, switches the service to that version without a gap, keeps the old container if the new one does not become healthy |
| `POST /api/admin/deployments/restart` | `admin:docker:restart` | Optional body `{ "service": "frontend" }` (no body = `api`), replaces the container with a new one of the same version |
| `GET /api/admin/containers` | `admin:docker:status` | Status snapshot of all containers of the compose project (`stale: true` when the updater does not report); a service with two containers during a deploy shows its newest one with a note in `statusText` |
| `GET /api/admin/containers/:service/logs?tail=200` | `admin:docker:logs` | The last log lines of one service (both containers during a deploy) |

The `POST` routes answer `202` with the status url in the `Location` header and `409` while another operation is
queued or running. Migrations only run forwards, so check them before deploying across a migration.

The database column `deployments.service` has the default `api`, so an older API version that does not know it keeps
working during the update.

### Checking a deploy for gaps

`scripts/deploy-check.sh [base-url] [seconds]` sends `GET /api/health` and a repeatable `POST /api/todos` (answers 401,
creates nothing) in a loop against the entry point (default `http://localhost:8090`) and prints the answers per status
code when it stops. It exits with 1 when a request got a 5xx or no answer. Run it while a deploy or restart runs.

## Docker

| File | Purpose |
|---|---|
| `docker-compose.yml` | Base configuration for production: Postgres without a host port, Adminer on demand (`--profile tools`), the API, the frontend and the updater from GHCR in fixed versions, and the gateway; only the gateway has a published port |
| `docker-compose.dev.yml` | Development only: publishes Postgres on `127.0.0.1:5432` and the API on `127.0.0.1:3000`, builds the images locally; frontend and gateway (`--profile frontend`, frontend from `../todo-frontend`) and updater (`--profile updater`) only on demand |
| `gateway/nginx.conf` | Config of the gateway container (see [Gateway](#gateway)) |
| `gateway/targets/` | Written by the updater (`api.conf`, `frontend.conf`, not in git): which container the gateway forwards to |

The `npm run docker:*` scripts always use both files.

### Development
- `npm run docker:db` starts only Postgres, the API runs on the host with `npm run dev`.
- `npm run docker:up` starts the whole stack with an API image built from the local `Dockerfile`.
  Do not run it together with `npm run dev`, both use port 3000.
- `npm run docker:adminer` starts Adminer on `http://localhost:8080`.
- The whole app locally (frontend from `../todo-frontend` behind the gateway), then at `http://localhost:8090`:
  `docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile frontend up -d --build api frontend gateway`

### Production
- Required next to `docker-compose.yml`: `.env.api` (API settings), `.env.database` (Postgres) and `deploy.env`
  (image versions and updater settings, see `deploy.env.example`).
- Start every command with the env file, e.g. `docker compose --env-file deploy.env up -d`.
- The `gateway` container is the entry point: it is the only service with a published port (`FRONTEND_PORT` in
  `deploy.env`, default `8090`, the name stayed for compatibility) and the reverse proxy in front of the stack points to
  it. `FRONTEND_BIND` sets the address the port is bound to (default `0.0.0.0`, all interfaces). The frontend
  container only serves the web app and has no published port.
- The compose project name is fixed (`name: todo`). `postgres`, `gateway`, `updater` and `adminer` have fixed container
  names without a number (`todo-database`, `todo-gateway`, `todo-updater`, `todo-adminer`), `api` and `frontend` do not
  (`todo-api-1`, ...), because two containers of them run side by side during a deploy.
- The API image runs migrations on start (`entrypoint.sh`), runs as the unprivileged user `node` and has a
  `HEALTHCHECK` on `/api/health`.
- Postgres data (`./postgres_data`) and API logs (`./api_logs`) are bind mounts next to the compose file;
  `api_logs` must be writable for uid 1000.
- The container logs (`docker compose logs`) of every service are limited to 5 files of 10 MB (`logging` in `docker-compose.yml`), so
  they do not pile up; the limit applies once the containers are recreated.

### Upgrading an existing installation

Two things change with this version: the compose project name is now fixed (`todo`, before it was the name of the
project folder) and the published entry point is now the gateway (the frontend container no longer has a port). Compose
would treat the old containers as a different project, so switch once:

1. In the project folder, with the OLD compose file / old version still in place, stop the old stack:
   `docker compose --env-file deploy.env down`. If the files are already updated, use the old project name instead:
   `docker compose -p <old project name> --env-file deploy.env down`. The old name is the folder name (lower case),
   `docker compose ls` shows it.
2. Update the files (compose files, `gateway/`, `deploy.env`) and start the stack:
   `docker compose --env-file deploy.env up -d`.

The data stays, because Postgres uses the bind mount `./postgres_data`. `TRUST_PROXY` stays the same (see
[Request Limits](#request-limits)). The folder `gateway/targets` is created and filled by the updater (it reconciles on
start); until then the gateway uses the service names. This one-time switch causes a short interruption; later deploys
through the updater do not.

### Gateway

The `gateway` service (`nginxinc/nginx-unprivileged`, config in `gateway/nginx.conf`, mounted read-only) is the one
entry point of the stack: `/api/` goes to the `api` service, everything else to the `frontend` service.

**Routing.** Each service has an nginx `upstream`. In normal operation it has one server, the container the updater
named in `gateway/targets/<service>.conf` (mounted read-only at `/etc/nginx/targets`, one line
`server <container-name>:<port> resolve max_fails=0;`, the name resolves through the Docker DNS). All new requests go to exactly
that container, never to a second one that is starting. The updater rewrites the file and reloads nginx during a
deploy or restart (see [Docker operations](#docker-operations)). The folder is kept in git (`.gitkeep`), the files are not.

**Fallback.** The `upstream` also has the service name (`api`, `frontend`) as a `backup` server. It is used when the
target file is missing (fresh install, first start) or names a container that does not exist or has been removed (the
name does not resolve). So the gateway works without the updater, after `docker compose down/up`, `--force-recreate`
or any manual change: it then sends requests to all containers of the service. nginx also starts when neither exists,
the affected paths answer 502 until a container is back. nginx resolves the names again every 2 seconds (`resolver
valid=2s`). Because of that a manual change is picked up within seconds without a reload. One limit: when the target
container dies while its name still resolves, the first request that reaches it waits for the connect timeout (2 s) and
gets a 502, then the gateway uses the fallback. nginx's passive blacklisting is switched off (`max_fails=0` on both
servers): target and fallback are usually the same container, and blacklisting it after a single connection reset would
leave no live upstream and answer every request with 502 for several seconds.

**Other behaviour.** A connection that is refused or times out after 2 seconds is retried (`proxy_next_upstream error
timeout`), nothing was sent yet, so this is safe for `POST` too. `/healthz` answers 200 for the Docker healthcheck. For
`/api` it buffers nothing (the event stream of the comments), allows bodies up to 1 MB and waits up to 60 seconds for
an answer. It passes the client IP (`X-Forwarded-For`) and the protocol of an outer proxy (`X-Forwarded-Proto`), the
headers of the frontend container (CSP, cache) are passed on unchanged. A change of `gateway/nginx.conf` needs
`docker compose --env-file deploy.env up -d --force-recreate gateway` (a short interruption). The gateway needs nginx
1.27.3 or newer (`resolve` in an `upstream`), the image `nginx-unprivileged:1.30` has it.

### Reverse proxy in Docker

The stack creates the network `todo-proxy` (`${COMPOSE_PROJECT_NAME}-proxy`). Only the gateway is attached to it; api,
frontend, database and updater stay in the internal network of the stack. A reverse proxy that runs as a container on
the same host can join this network and reach the gateway directly, without the published port:

```yaml
# compose file of the reverse proxy
services:
  proxy:
    networks:
      - default
      - todo-proxy

networks:
  todo-proxy:
    external: true
```

- Forward all paths (`/api` included) to `http://todo-gateway:8080`, the port inside the container, not `FRONTEND_PORT`.
- Start this stack once before the reverse proxy: a proxy whose external network does not exist yet does not start.
  After that the network stays, also over restarts of the host. `docker compose down` of this stack keeps it while the
  proxy is attached (compose reports "Resource is still in use").
- Set `FRONTEND_BIND=127.0.0.1` in `deploy.env` (then `docker compose --env-file deploy.env up -d gateway`). The port
  is then only reachable from the host itself, so nobody can bypass the reverse proxy and send a forged
  `X-Forwarded-For`.
- `TRUST_PROXY` counts the reverse proxy and the gateway, as with the published port (see [Request Limits](#request-limits)).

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
  Never set it without a proxy: the `X-Forwarded-For` header could be forged to bypass the limits. Count every proxy
  a request to `/api` passes before it reaches the API. In the compose setup that is the gateway container (always one)
  plus the reverse proxies in front of it: `1` with only the gateway, `2` with one reverse proxy in front, `3` with
  Cloudflare and a reverse proxy. The frontend container is not in this chain (`/api` requests do not pass it), and
  the gateway replaced the nginx of the frontend, so the numbers are the same as before the gateway existed.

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
├── gateway/nginx.conf              # Config of the gateway container (entry point of the stack)
├── gateway/targets/                # Target files written by the updater (not in git)
├── scripts/deploy-check.sh         # Counts failed requests while a deploy runs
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
