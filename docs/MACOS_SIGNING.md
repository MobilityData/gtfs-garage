# macOS signing

Releases sign and notarize the macOS app with MobilityData's Developer ID, the
same certificate gtfs-validator uses. Pull request builds stay unsigned. Signing
starts as soon as this repository can read the secrets below; no code change is
needed. Until then releases ship an unsigned app and the run shows a warning.

## Setup (organization admin)

The secrets already exist as MobilityData organization secrets, limited to
selected repositories. In the organization's **Settings > Secrets and variables
> Actions**, open each one and add `gtfs-garage` to its repository access:

| Secret | What it is |
|---|---|
| `MACOS_DEVELOPER_ID_APPLICATION_CERTIFICATE_P12_BASE64` | The Developer ID Application certificate and its private key, as a base64 `.p12` |
| `MACOS_DEVELOPER_ID_APPLICATION_CERTIFICATE_PASSWORD` | The `.p12` password |
| `MACOS_DEVELOPER_ID_APPLICATION_CERTIFICATE_NAME` | The identity, `Developer ID Application: <name> (<team ID>)`. Optional; found in the certificate when missing |
| `MACOS_NOTARIZATION_USERNAME` | The Apple ID that submits for notarization |
| `MACOS_NOTARIZATION_TEAM_ID` | The Apple developer team ID |
| `MACOS_NOTARIZATION_PASSWORD` | An app-specific password for that Apple ID |

`MACOS_KEYCHAIN_PASSWORD` is not needed.

## Check it

1. Run the **Desktop app** workflow by hand (Actions > Desktop app > Run
   workflow) on any branch, with **Sign and notarize** ticked, or
   `gh workflow run desktop.yml --ref <branch> -f sign=true`.
2. The macOS job's log shows `Signing with Developer ID Application: ...` and
   `Notarizing`, which takes a few minutes.
3. Download the `desktop-macOS` artifact and run:

   ```bash
   spctl -a -vv -t open --context context:primary-signature GTFS-Garage-*.dmg
   ```

   It should say `accepted` and `source=Notarized Developer ID`.

Then remove the "Open Anyway" notes from `README.md` and from the release notes
in `.github/workflows/release.yml`.

## When it fails

- **"holds no Developer ID Application identity"**: the `.p12` is another kind
  of certificate. Only Developer ID Application works outside the App Store.
- **Notarization status `Invalid`**: Apple's log, printed above the error, names
  each file it rejected and why.
- **Notarization returns 401**: the app-specific password was revoked. Create a
  new one at account.apple.com > Sign-In and Security > App-Specific Passwords
  and update the secret; gtfs-validator uses it too.
- **Certificate expired**: Developer ID certificates last five years. A renewed
  certificate goes in the same secrets and serves both repositories.

## Sign a local build

With the Developer ID in your keychain:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<team ID>)"
export APPLE_ID=... APPLE_TEAM_ID=... APPLE_APP_PASSWORD=...   # optional: notarize too
scripts/package-desktop.sh
```
