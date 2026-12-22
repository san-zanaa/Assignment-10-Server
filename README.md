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

## Customer dashboard overview

`GET /api/customer/dashboard?requestsPage=1&paymentsPage=1` returns customer-owned overview metrics and up to five requests and payments per page. Send a Better Auth JWT as `Authorization: Bearer <token>`. Express verifies the token using the Next.js `/api/auth/jwks` endpoint, checks issuer and audience, confirms the live session and customer role, and scopes every domain query to the verified user ID. Responses are private and uncached.

Use the same MongoDB database for Next.js Better Auth and Express. Set `BETTER_AUTH_URL` to the Next.js origin and, if overriding `JWT_ISSUER` or `JWT_AUDIENCE`, use matching values on both servers. The default audience is `ecocycle-api`. Run both services for the dashboard to load.

### Read contract

- `collectionRequests`: `customerId`, `_id`, `requestNumber`, `status`, `paymentStatus`, `createdAt` (date), optional numeric `estimatedFee` and `finalFee`, and `categories` containing snapshot `categoryName`, numeric `estimatedWeight`, optional `actualWeight`, `processingStatus`, `recyclableWeight` and `nonRecyclableWeight`.
- `payments`: `customerId`, `_id`, `requestNumber`, numeric `amount` in BDT, `status`, `createdAt` and `verifiedAt` (date when gateway verification succeeded). Only paid records with a verification date count toward total paid.
- Pending requests count nonterminal lifecycle states; completed collections count requests collected or later. Recycling totals include processed category lines on paid requests only.
- Both collections use stable descending `createdAt` and `_id` pagination. Add the ownership/date indexes when the domain write workflows are introduced.

The overview endpoint performs no writes and creates no example or placeholder records. Pickup creation, payment processing, notifications and recycling operations remain future phases.
