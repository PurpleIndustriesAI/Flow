# Security and privacy

Flow performs sensitive browser automation and recording. Use it only on authorized systems and accounts. Keep the bridge on loopback. Do not expose the bridge through a proxy or public listener.

Owner approval is required for new browser pairings. A client identifier is not proof of identity. Reconnection requires the pairing token. Revoke access and remove unused pairings. Use time limited control grants where possible.

Runtime data can contain private information in screenshots, page titles, URLs, request data and generated interfaces. Credential redaction is not a guarantee of complete personal information removal. Use an isolated browser profile and synthetic accounts for testing. Never upload real recordings, local databases or credential files. On Windows, ensure the user data directory inherits restricted access permissions; on Unix systems pairing credentials are written with owner only permissions.

Report vulnerabilities through a private channel controlled by the repository owner. Do not include live secrets, personal information or complete captured sessions in public reports.

A public release must pass the checks in RELEASE_CHECKLIST.md. The existence of this policy does not certify the software as secure.
