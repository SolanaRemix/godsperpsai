# GODS PERPS AI V1.5 — Firebase Setup Guide

## 1. Firebase Services Used
1. **Firebase Authentication**: Email/Password + Google Sign-In, email verification, password reset, custom role claims (`OWNER`, `ADMIN`, `OPERATOR`, `USER`, `READ_ONLY`), user suspension, and session revocation.
2. **Firebase Hosting**: Serves `dist/` with strict security headers (`HSTS`, `nosniff`, `Referrer-Policy`) and proxies `/api/**` to Cloud Run `gods-perps-api` in `us-central1`.
3. **Firebase App Check**: Optional request attestation enforced server-side when `FIREBASE_APP_CHECK_ENFORCED=true` via `X-Firebase-AppCheck` header validation (`server/firebaseAuth.ts`).
4. **Firebase SQL Connect (Data Connect)**: Typed read-only `@auth(level: USER)` queries in `dataconnect/connector/queries.gql` backed directly by Cloud SQL PostgreSQL. Direct browser mutations to balances, realized PnL, or trading permissions are prohibited.

## 2. Server-Side Cryptographic Token Verification
- Implemented in `server/firebaseAuth.ts` and wired into `server/auth.ts` (`attachAuthUser`) and `POST /api/auth/firebase-sync`.
- Verifies RS256 signatures directly against Google's official X.509 certificates (`https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`), enforcing `alg=RS256`, `aud=FIREBASE_PROJECT_ID`, `iss=https://securetoken.google.com/<projectId>`, `exp`, `iat`, `auth_time`, and `sub`.
- Links verified `firebase_uid` atomically to internal PostgreSQL `users` (`ON CONFLICT (firebase_uid) DO UPDATE`).
- Never trusts any frontend-supplied `userId` or `role`.

## 3. Setup Steps
1. Copy `.firebaserc.example` to `.firebaserc` and set your Firebase project ID.
2. Enable **Email/Password** and **Google** providers in Firebase Console -> Authentication.
3. Configure `FIREBASE_PROJECT_ID` on Cloud Run.
4. Deploy Hosting & SQL Connect schema validation:
   ```bash
   bun run build
   npx firebase-tools deploy --only hosting,dataconnect --project YOUR_FIREBASE_GCP_PROJECT_ID
   ```
5. In local **PAPER** mode without `FIREBASE_PROJECT_ID`, the app runs seamlessly with local scrypt-hashed RBAC and first-run owner bootstrap (`gxqstudio@gmail.com`).
