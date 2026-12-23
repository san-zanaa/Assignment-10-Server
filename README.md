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

## Initial Admin setup

Set `ADMIN_EMAIL`, `ADMIN_PASSWORD` and `ADMIN_ROLE=ADMIN` in the backend's ignored `.env` file. `ADMIN_NAME` is optional. Configure the same MongoDB database and `BETTER_AUTH_URL` used by the Next.js app. Start the Next.js authentication service, then run `npm run seed:admin` in this backend directory.

The command uses Better Auth registration for password hashing and promotes only the newly created account to the stored `admin` role. If the configured email already belongs to an Admin, the command succeeds without changing the account or password. It refuses an email belonging to any other role or an initial setup when a different Admin already exists. Public registration stays customer-only. Use the common `/login` page to sign in.

## Customer dashboard overview

`GET /api/customer/dashboard?requestsPage=1&paymentsPage=1` returns customer-owned overview metrics and up to five requests and payments per page. Send a Better Auth JWT as `Authorization: Bearer <token>`. Express verifies the token using the Next.js `/api/auth/jwks` endpoint, checks issuer and audience, confirms the live session and customer role, and scopes every domain query to the verified user ID. Responses are private and uncached.

Use the same MongoDB connection and database for Next.js Better Auth and Express. Both accept `MONGODB_URI` (preferred) or `MONGODB_URL`. The API retries an initial database connection failure every five seconds and `/api/ready` reports HTTP 503 until a connection is available. An API health response only confirms that the process is listening. For a deployed frontend, configure its server-only `API_URL` (or `NEXT_PUBLIC_API_URL`) with the reachable Express origin; configure `CLIENT_URL` and `BETTER_AUTH_URL` in Express with the deployed frontend origin. Set `BETTER_AUTH_URL` to the Next.js origin and, if overriding `JWT_ISSUER` or `JWT_AUDIENCE`, use matching values on both servers. The default audience is `ecocycle-api`. Run both services for the dashboard to load.

### Read contract

- `collectionRequests`: `customerId`, `_id`, `requestNumber`, `status`, `paymentStatus`, `createdAt` (date), optional numeric `estimatedFee` and `finalFee`, and `categories` containing snapshot `categoryName`, numeric `estimatedWeight`, optional `actualWeight`, `processingStatus`, `recyclableWeight` and `nonRecyclableWeight`.
- `payments`: `customerId`, `_id`, `requestNumber`, numeric `amount` in BDT, `status`, `createdAt` and `verifiedAt` (date when gateway verification succeeded). Only paid records with a verification date count toward total paid.
- Pending requests count nonterminal lifecycle states; completed collections count requests collected or later. Recycling totals include processed category lines on paid requests only.
- Both collections use stable descending `createdAt` and `_id` pagination. Add the ownership/date indexes when the domain write workflows are introduced.

The overview endpoint performs no writes and creates no example or placeholder records.

## Operator dashboard overview

`GET /api/operator/dashboard` returns statistics, today's scheduled pickups, recent assignments, and collection progress for the authenticated Operator. It does not accept an operator ID. The existing Better Auth JWT middleware checks the live session and role, then derives the operator identity from the verified token subject. Every collection query scopes `operator.id` to that identity. The response includes only the profile fields and request summary fields used by the dashboard, and is returned with private no-store caching.

Today's schedule and dates use the Bangladesh calendar. Actual collected weight includes valid numeric actual weights on requests that have reached a collection status. Month-to-date actual weight is attributed using the `COLLECTED` status history timestamp; completed this week uses the `COMPLETED` history timestamp. A daily trend is not returned because the current operator workflow does not provide a complete daily collection history.

## Operator assigned pickup requests

- `GET /api/operator/requests` supports `search`, `status`, `category`, `pickupDate`, `sort`, and `page`. Filters, totals, category options and page rows all use `operator.id` from the verified session. The `newAssignedRequests` statistic counts assignments with `operator.assignedAt` in the prior seven days. Search is limited to request number and customer name; response fields are limited to pickup customer/contact, waste lines, address/area, dates, status, and assignment details.
- `GET /api/operator/requests/:requestNumber` uses both the request number and authenticated `operator.id` in the database lookup. Requests assigned to a different operator return the same not-found response as unknown requests.
- `POST /api/operator/requests/:requestNumber/collect` accepts an empty JSON object only. The update is conditional on the authenticated operator assignment and current `SCHEDULED` status. It stores the `COLLECTED` status, collection timestamp, and status history event atomically, including the verified actor ID, previous `SCHEDULED` status, new status, and timestamp. Concurrent or repeated confirmations cannot add another event; a request that is no longer scheduled returns HTTP 409, while missing or unassigned requests return HTTP 404. It cannot set payment, completion, fee, weights, customer, or assignment fields. Actual-weight recording remains outside the current implemented operator workflow.
- Admin assignment now stores `operator.assignedAt`; older records without that field are presented as unrecorded.

- `POST /api/operator/requests/:requestNumber/weights` accepts `{ weights: [{ categoryIndex, actualWeight }] }` for every saved category, with zero-based snapshot indices and positive numeric weights from 0.01 to 10,000 kg (two decimal places). Only the assigned Operator may finalize an unpaid `COLLECTED` request; previously saved weights cannot be changed. The server calculates the final fee from saved prices, writes weights and the actor/timestamp history event atomically, and advances to `AWAITING_PAYMENT`. Payment status is untouched. Concurrent/repeated submissions return 409.

- `POST /api/operator/requests/:requestNumber/recycling` accepts `{ categoryIndex, recyclableWeight, nonRecyclableWeight }`. The request and payment must both be `PAID`, the Operator must own the assignment, and the two non-negative weights must exactly match the saved actual weight in integer hundredths. Each category is processed once, with actor and timestamp recorded. The request remains `PAID` during partial processing and becomes `COMPLETED` only when every category is processed and balanced. Status and category snapshot conditions prevent duplicate or concurrent writes.

## Operator profile

`GET /api/operator/profile` returns the authenticated active Operator's name, email, ID, existing image, creation date and account status from the Better Auth user record. `PATCH /api/operator/profile` accepts only `{ name }` (trimmed, 2–100 characters), using the same name validation as Admin Operator Management. The verified session identity and active Operator filter are used for both reads and writes. Query IDs and extra fields are rejected. Phone and assigned service area are not modeled on the current Operator account, and profile image upload is unavailable.

## Operator collection history

`GET /api/operator/history?search=&category=&status=ALL&from=&to=&sort=newest&page=1` returns the verified Operator's collected, awaiting-payment, paid and completed requests, with ten records per page, count and owned category filters. Search covers the request number and customer name/contact snapshot. Date filters use Bangladesh local dates and the actual stored collection date, falling back to the recorded COLLECTED event for older requests. Undated records are listed last and excluded by date filters. The response contains only operational history fields and is private/no-store. The existing pickup index setup includes the operator/status/collection-date index.

## Operator pickup schedule

`GET /api/operator/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD&status=ALL&upcomingDate=` returns date-range calendar events, a daily upcoming list and five schedule counters. Date bounds use Bangladesh local midnight. Every query is scoped to `operator.id` from the verified Operator session. Calendar ranges are limited to 63 calendar dates, calendar and upcoming items are sorted by scheduled time, and responses are private/no-store. The endpoint is read-only; official schedule changes remain Admin-controlled.

## Customer payment history

`GET /api/customer/payments?search=&status=ALL&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1` returns customer-owned payment summaries and up to ten records per page. Search matches a transaction ID or pickup request number; supported statuses are `UNPAID`, `PENDING`, `PAID`, and `FAILED`. Date bounds use Bangladesh local calendar days. Summary counts cover all of the customer's records; the paid amount includes only `PAID` records with a verified date. The endpoint is read-only, uses the same verified customer middleware and ownership scope as the dashboard, and returns only selected payment fields with private no-store caching.

No payment gateway is configured in this backend. The endpoint reads existing records only; it does not create transactions, verify payments, or change statuses. Method and provider reference fields appear only when already present on an existing payment record.

## Request waste pickup

Both endpoints require the existing customer JWT and live session verification.

- `GET /api/customer/pickup-options` returns active `categories` with valid numeric two-decimal `pricePerKg` (BDT) and active `serviceAreas`; both use `_id`, `name`, and `active`. Unpriced categories cannot be booked. The response includes the booking limits and current Bangladesh date. No default catalogue is seeded.
- `POST /api/customer/requests` accepts `idempotencyKey` (UUID), `categories` (one to ten lines with `categoryId`, numeric `estimatedWeight` in kg, and optional `notes`), `contactName`, `phone`, `serviceAreaId`, `address`, `preferredDate` (`YYYY-MM-DD`), `preferredTime` (`HH:mm` in Bangladesh), and optional `instructions`. Extra fields such as owner, prices, status and operator are rejected. Preferred date/time must be in the future. Estimated weight is 0.01–10,000 kg per category, with two-decimal precision.
- The server calculates the sum of weight times price using integer hundredths and rounds the total once to the nearest paisa; it snapshots `categoryName`, `unitPrice`, `estimatedWeight`, `notes` and `processingStatus: PENDING`. The request contains `customerId`, authenticated `customer` snapshot, `pickup` contact/address/area/time/instructions, `estimatedFee`, `currency: BDT`, `requestNumber`, `status: REQUESTED`, `paymentStatus: UNPAID` and timestamps.
- New submissions return HTTP 201 with the saved request ID, request number, status, payment status and estimated fee. Identical replays return HTTP 200 with the original record; conflicting payloads for the same customer and idempotency key return HTTP 409. The first submission ensures unique request-number and customer/idempotency indexes plus the customer history index.

Booking is available only when real active priced categories and service areas exist. Payment gateway verification and notifications remain future phases. Recycling processing requires an existing paid request.
