## Verilock product

## Overview
Verilock is enterprise multi-factor authentication (MFA) software designed for mobile-first security. It combines RFC 6238 TOTP one-time codes, tap-to-approve push notifications, and country-level geo-fencing in one iOS and Android mobile app, with centralized application registration and full audit logs.

## Key Features
Fast setup: register an application centrally, generate a QR code or User Auth Key per user, scan it in the Verilock app, and confirm with a one-time validation code. Also works with third-party TOTP services such as Gmail, GitHub, and Microsoft Account.

Rotating six-digit TOTP codes (SHA1-based, RFC 6238) that regenerate every 30 seconds, with the secret key stored once and never re-sent.

Tap (push) authentication delivered via FCM and APNs with cryptographically signed, verifiable push responses showing login location and timestamp.

Per-application country-level geo-fencing that blocks unauthorized regional logins at the authentication layer before they reach the application.

Full audit and security logs for every authentication event, including blocked attempts from disallowed regions.

Admin-controlled recovery by re-issuing a QR code or Auth Key, without depending on personal cloud account sync.

## How It Works and Reported Benefits
Compared with personal tools like Google Authenticator, Verilock adds enterprise centralized app registration, signed push approvals, per-application country geo-fencing, admin-controlled recovery, and full audit logging. It sits alongside InfraSight and EICE Ops in the EICE Enterprise IT and Security portfolio.