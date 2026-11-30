# QuickBook Payment & Booking Architecture (Interview Guide)

## 1. End-to-End Payment & Booking Flowchart

```mermaid
flowchart TD
    A["1. User selects seats -> POST /user/bookings/lock"] --> B["Validate show & DB seat availability"]
    B --> C{"Redis SET NX EX with userId:lockToken"}
    C -- "Any seat already locked" --> D["Rollback partial locks via Lua compare-and-delete -> 409 Conflict"]
    C -- "All seats locked" --> E["Return lockToken & 300s TTL"]

    E --> F["2. Checkout -> POST /user/payments/create-order (showId, lockToken)"]
    F --> G{"verifySeatLocks & DB bookedSeats check"}
    G -- "Expired or taken" --> H["Return 409 -> No Razorpay order created"]
    G -- "Valid" --> I["Create Razorpay Order + Save Payment (PENDING, seats, lockToken)"]

    I --> J["3. User pays in Razorpay Checkout"]
    J --> K["Razorpay payment.captured webhook OR POST /user/payments/verify"]
    K --> L["Verify HMAC signature + fetch/verify Razorpay status"]
    L --> M{"Booking already exists for paymentId?"}
    M -- "Yes (Duplicate event)" --> N["Return existing CONFIRMED booking (Never refund)"]
    M -- "No" --> O["Atomic Payment claim (processingLockUntil)"]

    O --> P{"Payment status?"}
    P -- "authorized (not captured)" --> Q{"Lock & DB seats still valid?"}
    Q -- "No" --> R["Skip capture -> Mark AUTH_VOIDED (auto-expires) + Notify user"]
    Q -- "Yes" --> S["Mark AUTHORIZED -> Wait for capture"]

    P -- "captured" --> T{"verifySeatLocks (userId:lockToken)"}
    T -- "Expired / Ownership mismatch" --> U["Abort booking -> Initiate idempotent Razorpay Refund"]
    T -- "Owned by this attempt" --> V["Start MongoDB Transaction"]

    V --> W["Conditional Show.findOneAndUpdate ($nin bookedSeats, availableSeats >= count)"]
    W -- "No match / E11000 / DB error" --> X["Abort MongoDB TX -> Initiate idempotent Razorpay Refund"]
    W -- "Success" --> Y["Create Booking (CONFIRMED) + Update Payment (CAPTURED) -> Commit TX"]

    Y --> Z["Release Redis lock via Lua compare-and-delete"]
    Z --> AA["Post-commit: Generate QR + Send Email (retryable if failed, never refunds)"]

    U --> AB["Track refundStatus (PENDING -> PROCESSING -> PROCESSED / FAILED) + Email user"]
    X --> AB
    AB --> AC["Frontend shows Booking Failed & Refund Status (with Refresh / Retry Sync)"]
```

---

## 2. How to Explain This in an Interview (30-Second Pitch)

> *"In a ticket booking system, there is an inherent distributed-systems gap between temporary seat holds in Redis, external payment capture in Razorpay, and final booking persistence in MongoDB. Because Razorpay and MongoDB cannot share a two-phase commit, a user can finish paying right after their 5-minute Redis lock expires, allowing another user to grab the same seats.*
>
> *To solve this, I treat Redis as an optimistic concurrency guard with attempt-scoped `lockToken`s and Lua compare-and-delete scripts, treat MongoDB as the final source of truth using transactions, conditional atomic updates, and partial unique indexes, and use an idempotent Saga compensation flow to automatically refund and track any captured payment whose seats could not be confirmed."*

---

## 3. Five Key Engineering Pillars to Highlight

### 1. Attempt-Scoped Redis Locks & Lua Atomicity (`src/utils/redis/seatLock.js`)
- **Why `userId` alone isn't enough:** If a user opens two tabs or retries after expiry, `userId` cannot distinguish booking attempts. Every lock generates a unique `lockToken` stored as `userId:lockToken` via `SET key value NX EX 300`.
- **Preventing the TOCTOU bug:** A naive `GET` followed by `DEL` can delete *another* user's lock if the key expires between those two commands. We use an atomic Redis **Lua script** (compare-and-delete) for both cleanup and partial multi-seat acquisition rollbacks.

### 2. MongoDB as the Final Source of Truth (`src/services/bookingService.js`, `src/models/bookingSchema.js`)
- Redis locks can expire or face network stalls, so `createBooking()` never relies on Redis alone.
- Inside `session.withTransaction()`, it executes an atomic conditional `Show.findOneAndUpdate` checking `bookedSeats: { $nin: seatLabels }` and `priceMap.<category>.availableSeats >= count`.
- At the schema level, two **partial unique indexes** act as an unbreakable safety net:
  - `{ showId: 1, seats: 1 }` where `bookingStatus: "CONFIRMED"` — physically prevents double-booking any seat.
  - `{ paymentId: 1 }` where `paymentId` is a string — physically prevents duplicate bookings for one payment.

### 3. Idempotency Against Simultaneous `/verify` + Duplicate Webhooks (`src/services/paymentService.js`)
- Razorpay can fire `payment.captured` webhooks multiple times, often at the exact same millisecond the frontend calls `POST /user/payments/verify`.
- **How we avoid refunding a valid booking:** Before touching anything, we check if a `Booking` already exists for that `paymentId`. Then we acquire an atomic DB lease (`processingLockUntil`) on the `Payment` document using `findOneAndUpdate`. Only one request enters `createBooking()`; concurrent callers poll briefly and return the confirmed booking instead of hitting a seat conflict and triggering a false refund.
- Webhook signatures are verified against the raw request body (`req.rawBody`) using HMAC-SHA256.

### 4. Saga Compensation & Idempotent Refunds (`src/services/refundService.js`)
- **Captured payment + unavailable seats:** `initiateRefundForPayment()` atomically claims the refund on `Payment`, checks `Booking` again to ensure we never refund a confirmed ticket, checks `razorpay.payments.fetchMultipleRefund` on retries to avoid duplicate refunds after network timeouts, calls `razorpay.payments.refund`, and tracks `PENDING` / `PROCESSING` / `PROCESSED` / `FAILED` (synced via `refund.*` webhooks and `reconcilePendingRefunds()`).
- **Authorized-only payment (Scenario A):** If a payment is `authorized` but not `captured` when seats become unavailable, we **skip capture** (`AUTH_VOIDED`) instead of calling refund (since Razorpay does not support refunding uncaptured payments and auto-expires uncaptured holds).

### 5. Decoupled Post-Commit Side Effects (`src/services/bookingService.js`, Frontend `Payments.jsx`)
- QR code upload (Cloudinary) and email sending (Brevo) happen **strictly after** the MongoDB transaction commits.
- If QR or email fails, the booking stays `CONFIRMED`, no refund is triggered, and status fields (`qrStatus`, `emailStatus`) allow safe retries via `POST /user/bookings/:bookingId/retry-notifications`.
- On the frontend, `Payments.jsx` verifies the exact `razorpay_order_id` instead of polling `/bookings/me`, so it immediately shows the **Booking Failed — Automatic Refund Initiated** view with live refund status when a lock expires during checkout.

---

## 4. Likely Follow-Up Questions & Quick Answers

- **Q: Why not put the Razorpay refund inside the MongoDB transaction?**
  - *A:* External HTTP calls should never sit inside a database transaction — holding DB locks over network I/O causes contention, and a MongoDB rollback cannot undo an external payment capture. Instead, we commit/abort the local DB transaction first and execute refund as an idempotent compensating action.
- **Q: What if the user finishes paying, the lock expired, and *nobody else* booked the seats?**
  - *A:* Because the lock expired, another user could already be locking or paying for those seats in Redis, or seats could have changed. Enforcing lock ownership (`verifySeatLocks`) at confirmation time ensures deterministic rules and protects concurrent shoppers; the original user receives an automatic full refund and can re-select seats cleanly.
- **Q: What if the server crashes after payment capture fails confirmation, before the refund API responds?**
  - *A:* `refundStatus` (`PENDING` / `FAILED`) and `refundRetryable` are persisted in MongoDB. A reconciliation job (`reconcilePendingRefunds()`) or user-triggered sync checks `fetchMultipleRefund` first (in case Razorpay created the refund before the crash) and safely retries without creating duplicate refunds.

