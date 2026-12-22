# EcoCycle API (assignment-10-server)

Express backend for the Next.js frontend in `D:\assignment-10`.

## Start locally

1. Run `npm install` to install the locked dependencies.
2. Copy `.env.example` to `.env` if needed and set `MONGODB_URI` to the MongoDB URI used by the frontend.
3. Run `npm run dev` in this folder.
4. Run `npm run dev` in `D:\assignment-10` in a separate terminal.

The server defaults to port 5000 and allows the frontend origin `http://localhost:3000`. Set `CLIENT_URL` and `NEXT_PUBLIC_API_URL` for other environments. The frontend proxies `/api/backend/*` to the Express `/api/*` routes, while its Better Auth routes use `/api/auth/*`.

- `GET http://localhost:5000/api/health` checks the API process.
- `GET http://localhost:3000/api/backend/health` checks the frontend-to-backend connection.
- `GET http://localhost:5000/api/ready` reports MongoDB connection readiness (HTTP 503 if unavailable).

The installed packages support the Express foundation, MongoDB and Mongoose, request validation (Zod), JWT verification (Jose), CORS, security headers and rate limiting. Auth, role access, business routes, payment, uploads and AI will need implementation in their respective project phases.
