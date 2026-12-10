# Direct SAML login

SAML login is implemented as an opt-in enterprise IdP mode. It does not go through OIDC discovery.

## Flow

1. Build an SP AuthnRequest and open the IdP SSO endpoint.
2. Receive the SAML response as an HTTP POST at a loopback ACS.
3. Validate the signed assertion with `@node-saml/node-saml` and check that its bearer recipient matches the loopback
   ACS.
4. Exchange the bare assertion for a refresh token with RFC 8693 token exchange.
5. Exchange that refresh token for the ID-JAG, then use the existing resource-token path.

The two token exchanges are required by the enterprise-managed authorization profile. The assertion is short-lived; the
refresh token is the durable session handle.

Run `/mcp-sso-login <server>` for the browser step. Automatic connections only use the cached SAML refresh token; if it
is missing or no longer accepted by the token endpoint, run the command again.

## Configuration

```jsonc
"idpLogin": {
  "mode": "saml",
  "issuer": "https://idp.example.com",
  "entryPoint": "https://idp.example.com/saml/sso",
  "certificateFile": "/absolute/path/idp-signing-cert.pem",
  "spEntityId": "https://opencode.example.com/mcp-saml",
  "acsUrl": "http://127.0.0.1:53682/saml/acs"
}
```

Use `idpEntityId` when the assertion issuer is not the same as the configured issuer URL (for example a URN). `acsUrl`
must be HTTP on a loopback address. Use a fixed port if the IdP requires an exact ACS URL. The IdP client still needs
`idpTokenEndpoint`, `idpClientId` and optionally `idpSecretEnv`.

`wantAssertionsSigned` defaults to `true`. Setting it to `false` requires `wantAuthnResponseSigned: true` and a token
endpoint that accepts the extracted assertion without its own signature. `validateInResponseTo` defaults to `always`;
relax it only when the IdP cannot preserve the AuthnRequest ID. Encrypted assertions use the SP private key from
`decryptionKeyFile` or `decryptionKeyEnv`.

## Verification

Committed unit tests cover:

- signed and encrypted SAML login with request correlation and a distinct IdP entity ID
- assertion to refresh-token exchange
- refresh token to ID-JAG exchange
- cached refresh token reuse
- configuration validation

A local reproduction was also run against the `kristophjunge/test-saml-idp` Docker container (SimpleSAMLphp) with a
headless Chromium login. The container produced a real signed assertion; the plugin validated it, posted to the local
ACS, and sent the `saml2` subject token to a mock token endpoint. The Docker setup is a local verification aid, not part
of the committed test suite.

The browser flow was also verified against Keycloak 26.4.7 with both the response and assertion signed and request
correlation enabled. The follow-up exchanges used a local token endpoint implementing the enterprise exchange profile.

Production IdP support still depends on the IdP accepting SAML assertion token exchange and issuing a refresh token.
IdPs without RFC 8693 SAML exchange need an OIDC broker.
