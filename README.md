# Kumaresh Gold and Digi Silver backend

Local demo API for 22K Gold and Digi Silver. It runs on Node.js 22.13 or later and uses the built-in SQLite module.

## Installation

Install Node.js 22.13 or later and check `node --version` from the project folder. The project has no third-party dependencies, so you can run it as soon as a supported Node executable is available. npm is optional and provides shortcuts for startup and tests.

## Configuration

Both environment variables are optional. The local demo requires no API keys.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | TCP port on the loopback interface. |
| `DB_PATH` | `kumaresh-demo.sqlite` | SQLite file path, relative to the working directory unless absolute. Use `:memory:` for a disposable session. |

You can set these in your shell or copy `.env.example` to a local `.env` and load it explicitly with Node. The npm start script reads the shell environment. Keep custom database files in an ignored path, or use an ignored extension such as `.sqlite`.

## Startup and health check

From the project folder, use one of these commands:

```powershell
npm start -- --demo
node server.mjs --demo
node --env-file=.env server.mjs --demo
```

The API listens on `127.0.0.1`. With the default port, check it in a second terminal:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/v1/health
```

Expect HTTP 200 with `status` set to `ok` and `mode` set to `demo`. Use the configured port if you changed it. Press Ctrl+C in the server terminal to stop it.

On the original Windows workstation, the Codex runtime provides a compatible Node executable when the system Node on PATH is version 20:

```powershell
$backendNode = 'C:\Users\admin\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
& $backendNode server.mjs --demo
& $backendNode --test
```

## API

All paths below are relative to `/v1`. Send JSON bodies as `application/json`. Send the session token using the Bearer authorization scheme on customer endpoints. Catalog and rate reads are public on the local listener.

OTP verification allows five failed attempts across unexpired challenges for a phone. A resend replaces the current challenge while preserving that limit. MPIN sign-in retains its per-phone limit and also caps verification at 30 checks per minute per server process.

| Operation | Endpoint and input |
|---|---|
| Sign in | `POST /auth/otp-challenges` with `phone` in international format. In demo mode the response returns `demoCode`. Verify it with `POST /auth/otp-challenges/{id}/verify` and `code`. Resend uses `POST /auth/otp-challenges/{id}/resend`. |
| Set, use, or recover MPIN | Set the first MPIN with `PUT /me/mpin` after OTP sign-in. `POST /auth/mpin/sign-in` accepts `phone` and `mpin`. To reset an existing MPIN, start at `POST /auth/mpin/recovery`, verify the OTP at the usual verification endpoint, and use the returned recovery token for `PUT /me/mpin`. The recovery token expires after 10 minutes. After the reset, use the new `token` and `expiresAt` returned by `PUT /me/mpin`. |
| Sign out | `DELETE /me/session` with the current bearer token and an empty body. Returns HTTP 200 with `signedOut` set to `true`. Subsequent requests with that token return HTTP 401. Other sessions stay active. |
| Review onboarding | `GET /me/profile`, `GET /me/onboarding`, and `POST /me/onboarding/profile/confirm`. `GET /me/kyc` reads status. Submit a sample using `POST /me/kyc/submissions` with `documentType` of `pan` or `aadhaar` and `useSample: true`, or call `POST /me/kyc/defer`. For bank details, use `GET /me/bank-account`, `PUT /me/bank-account` with `useSample: true`, or `POST /me/onboarding/bank/skip`. |
| Find rates and schemes | `GET /metals/{metal}/rates` and `GET /metals/{metal}/savings/schemes`. Scheme details are available at `GET /metals/{metal}/savings/schemes/{id}`. Use `gold` or `silver` for `{metal}`. |
| Quote a purchase or contribution | `POST /metals/{metal}/quotes` with integer `amountPaise` and `purpose` of `purchase` or `contribution`. For a purchase, supply a `purity` from the rates endpoint. For a contribution, supply a catalog `schemeId` or an existing `planId`. |
| Review an order | `POST /metals/{metal}/orders` with `quoteId`. Retrieve the result at `GET /metals/{metal}/orders/{id}`. Reusing the quote returns the same order. |
| Simulate payment | `POST /metals/{metal}/orders/{id}/payment-attempts` with an `Idempotency-Key` header and `scenario` of `succeeded`, `failed`, or `pending`. Use `GET /metals/{metal}/orders/{id}/payment-attempts/{attempt}` to check status. Resolve a pending attempt with `POST /demo/metals/{metal}/orders/{id}/payment-attempts/{attempt}/resolve` and `status` of `succeeded` or `failed`. Read the posted credit at `GET /metals/{metal}/orders/{id}/confirmation`. |
| View plans, wallet, and history | `GET /me/metals/{metal}/savings/plans`, `GET /me/metals/{metal}/wallet`, and `GET /me/metals/{metal}/transactions`. Append the plan or transaction ID to its list endpoint for details. `GET /me/activity` combines the metals. History reads support `limit` and `offset`. |
| Reserve Gold for pickup | `GET /shops/kumaresh/gold/pickup-items`. Send `shopId` and `itemId` to `POST /gold/pickup-quotes`. Submit the resulting `quoteId` to `POST /gold/pickup-requests`. Retrieve the reservation at `GET /gold/pickup-requests/{id}`. |

## Testing

Run `npm test` or `node --test` from the project folder with a supported Node version. The integration suite starts its own local servers and uses in-memory SQLite databases. You can run it with the demo server stopped. The tests cover account onboarding, Gold and Silver wallet isolation, payment idempotency, and Gold pickup.

## Demo data and open business rules

- The 22K rate and monthly Swarna Vriddhi scheme use preview sample values. Digi Silver uses a placeholder rate, purity identifier, and monthly scheme. The 24K-based daily and weekly Gold schemes were left out while their 22K replacements remain undecided.
- Quotes are valid for order or reservation creation for five minutes in the demo. The order stores its accepted quote, and gram calculations use integer micrograms with downward rounding. Prices, rule thresholds, cadence, expiry, and rounding are demo settings pending production approval.
- Successful savings checkout posts the contribution and creates a plan awaiting authorization if the customer did not supply an existing plan. Future recurring debits, authorization, and plan lifecycle need approved rules and integration.
- OTP delivery, KYC, bank linking, and payments use local simulations. The demo returns the OTP to the client and displays a sample bank account without collecting account or KYC documents. Live providers, eligibility gates, fees and taxes, and reversals require separate implementation.
- Pickup uses matching 22K Gold and requires a positive available Gold balance in the demo. It reserves stock and wallet weight. Cancellation, expiry, final collection, and settlement at the shop need approved rules.
- 24K Gold, Sell Gold, and Silver pickup are outside this implementation.
