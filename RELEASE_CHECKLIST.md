# Public release gate

Candidate version: 2.2.0. No stable release should be published until the following checks pass.

1. Make an encrypted private backup. Audit all branches, tags, commit messages, commit identities, historic blobs, pull requests, issues, attachments, releases, repository metadata and binary asset metadata. The current source has undergone targeted cleanup but historical objects must be reviewed separately. Rotate any real credential that was ever tracked. Use a reviewed history rewrite with a private backup, or publish a reviewed clean source snapshot in a fresh repository if history cannot safely be sanitized. Remove or sanitize stale refs before changing visibility. Check cached views and pull request refs where applicable. Preserve mandatory third party notices; obtain permission from the rights holder before changing attribution.
2. Run a current dependency vulnerability audit with actual versions. Inspect browser extension permissions, user consent, token storage, generated CLI network boundaries, authenticated routes, redaction and runtime data handling. Test malicious origins, expired grants, spoofed client identifiers and rejected pairing. Do not run GitHub Actions.
3. On each of Windows, macOS and Linux, run node tests/run_tests.mjs and the backend runner through the supported Command Core interpreter. Record the OS version, interpreter version, browser versions, commit SHA, results and any skipped tests. Verify real Chromium and Firefox pairing, recording, revocation and restart behavior in isolated profiles.
4. Explicitly test desktop screenshots and active window detection. Foreground window identification and process listener enumeration currently have Windows specific implementations. Do not advertise feature parity on macOS or Linux unless these gaps have been resolved and verified. Confirm Command Core availability and the interpreter configuration on each platform.
5. Confirm the license permits the intended distribution. Public visibility and an open source license are distinct.
6. Once all gates pass, create the release tag from the verified commit, publish release notes and checksums for any built assets, then independently verify repository visibility and release metadata using an authorized administrator session.

No platform execution evidence or release publication is implied by this checklist.
