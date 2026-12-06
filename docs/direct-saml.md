# Direct SAML login: design and decision gate

This is a design note, not an implementation. Interactive SAML login is deliberately outside the current `idpLogin`
scope.

## Why it is not just another login mode

OpenID Connect returns an ID token from the browser callback. SAML returns a signed XML assertion through an HTTP POST
to an Assertion Consumer Service (ACS). To accept it, the plugin becomes a SAML Service Provider:

- Publish or configure SP entity ID and ACS URL.
- Build an AuthnRequest and choose the redirect or POST binding.
- Receive the SAMLResponse at a loopback ACS.
- Validate the XML signature, encryption, audience, recipient, `InResponseTo`, `NotOnOrAfter`, subject confirmation and
  clock skew.
- Keep an assertion replay cache and tolerate IdP certificate rotation.
- Optionally implement Single Logout.

That is a security-sensitive parser and validation surface, not a small OAuth adapter.

## Required auth chain

The MCP enterprise-managed authorization profile allows SAML as the identity assertion, but the MCP token still comes
from the IdP's token endpoint:

```text
Browser -> IdP SSO -> SAML assertion -> plugin ACS
plugin -> IdP token endpoint: exchange SAML assertion for refresh token
plugin -> IdP token endpoint: exchange refresh token for ID-JAG
plugin -> resource authorization server: exchange ID-JAG for MCP access token
```

The current `requestJwtAuthorizationGrant` helper hardcodes
`subject_token_type=urn:ietf:params:oauth:token-type:id_token`. SAML needs a custom exchange with
`urn:ietf:params:oauth:token-type:saml2`, then a refresh token exchange. `CrossAppAccessProvider` also expects its
callback to return a completed ID-JAG, so the SAML exchange must happen behind that callback.

## Decision gate

Implement direct SAML only when all of these are true:

1. The target IdP is SAML-only. If it also speaks OIDC, use `idpLogin`; if it can be brokered by Keycloak, Entra or
   another OIDC provider, broker it instead.
2. The IdP's token endpoint supports RFC 8693 token exchange with a SAML subject token and issues a refresh token.
   Without this, a successful SAML login still cannot produce an MCP access token.
3. There is a disposable test IdP (Keycloak, SimpleSAMLphp or a vendor sandbox) available for signature, encryption and
   replay tests.
4. The extra dependency and XML validation surface pass a security review.

If any condition fails, the OIDC broker or an external SSO login agent remains the correct integration.

## Proposed shape

Keep it a separate opt-in mode so the OIDC code path stays unchanged:

```jsonc
"idpLogin": {
  "mode": "saml",
  "issuer": "https://idp.example.com",
  "entryPoint": "https://idp.example.com/sso",
  "certificateFile": "/absolute/path/to/idp-signing-cert.pem",
  "spEntityId": "https://opencode.example.com/mcp-saml",
  "acsUrl": "http://127.0.0.1:53682/saml/acs",
  "audience": "https://opencode.example.com/mcp-saml"
}
```

Do not reuse `redirectUri`; SAML has an ACS URL, bindings and an SP entity ID.

## Implementation slices

1. **SP metadata and AuthnRequest** using a maintained SAML library. Start with POST binding and signed responses.
2. **ACS validation** with an explicit test matrix: valid, wrong audience, wrong recipient, wrong `InResponseTo`,
   expired, replayed, invalid signature, encrypted assertion, rotated certificate.
3. **SAML assertion to refresh token** exchange, then reuse the existing refresh token to ID-JAG path.
4. **Cache and logout** reuse the current owner-only cache and `/mcp-sso-logout`; add IdP logout only if required.
5. **Diagnostics** add a SAML stage to `mcp_extensions_status`: identity provider metadata, certificate validity, ACS
   reachability, assertion exchange.

## Risks

- XML signature wrapping and parser vulnerabilities.
- Certificate rotation and metadata drift.
- Clock skew and assertion replay.
- IdPs that issue encrypted assertions or require artifact binding.
- Token exchange support that exists in documentation but not in the tenant.
- Dependency and license surface in the bundled Node helper.

Estimated effort: one to two weeks including tests and review, plus a real IdP tenant. The OIDC broker path is usually
hours to one day.
