# How a connected assistant returns to the library

The assistant journey covers consent, saves, citations and practice.
[ADR 0017](../docs/adr/0017-each-agent-gets-a-library-scope-and-a-separate-set-of-actions.md) defines the content and actions.

## One grant, one connection

The app can ask for `offline_access` at consent. It adds no library operation.
Approval binds the client, Space, resource, rights and deadline to one grant.
A previous access token cannot gain renewal. An existing approval code without a grant ID follows the original time and client checks.

The issuer takes the same Space and client lock as consent and revocation.
It examines the owner, client, resource, live grant and plan before it issues a token.

A refresh token can outlive its access token. Only the hash of each secret enters the database.
An access token lasts at most 24 hours. The earlier of the grant and consent deadlines limits each rotation.
A narrower action request also limits every successor.

The transaction spends one code or refresh token, creates one access token and stores its renewal when permitted.
A failed transaction restores the previous state. After a lost reply, reuse of a spent refresh token revokes the family.
The client must reconnect. A delayed revoke of an earlier family leaves a new approval intact.

After rotation, the original access token cannot authorise new calls.
A queued Capture Event retains its token ID. The worker examines that exact row, its original expiry and the live grant.
A worker that uses the latest token can finish a save after the original deadline.

## Observe the result

Compare the allowed actions, first error, sequence of effects and stored state across both groupings and identities.
Ignore the random bytes of newly issued credentials. Make sure that only the expected credentials work.
The MCP SDK uses local accounts and a local job transport. A client guide does not prove a live connection.

The model uses two rotations, three clock values and a second client that must remain active.
Separate paths cover a job, a shared passage and a proposed grade.
The model treats a locked transaction as one step. The database tests exercise concurrent requests and rollback.
The Reader tests cover actual text matches, focus and saved progress.

## Release and rollback

Apply `20261220000003_oauth_renewal.sql` before the API and portal. The migration adds nullable code fields and private storage.
Old code can still issue access tokens during the upgrade. It cannot issue a refresh token.
The preflight compares the versions of the migrations before the new API starts.

Stop new renewals before you restore an API that cannot recognise spent refresh tokens.
Revoke access tokens in renewable families while the current API still enforces rotation.
Keep the private tables and existing grant restrictions. Affected clients must reconnect after the rollback.

## Acceptance checks

- [criterion:SETUP] Verify discovery, sign-in, cancellation and errors. Separate local SDK results from each client check.
- [criterion:RENEW] Renew after access expiry. Reject a wrong client, target, wider rights, expired permission and replacement.
- [criterion:REPLAY] Race two renewals. Reuse disables the family. A failed transaction spends nothing. Keep other clients active.
- [criterion:RECONNECT] Distinguish token revocation, expiry and disconnect. Keep old access deadlines and require new consent for offline access.
- [criterion:RECEIPT] Check queued, failed and completed saves, replay and unshared duplicates. Omit private details from every agent receipt.
- [criterion:CITE] Inspect all daily lists and search across two Spaces. Hide private parents and source context without permission.
- [criterion:PASSAGE] Open the exact linked or standalone text. Test changed copies, ambiguous matches, unavailable records and unchanged progress.
- [criterion:PRACTISE] Ask one question. Replay one observed answer. Open a pending grade source and return to the same grade.
