# Building & Releasing `SmartPrint-Setup.exe`

SmartPrint provides both:
- **Built-in pre-linked ZIP (`GET /api/owner/connector/download`)** — served straight from Render with `.env` (`SMARTPRINT_URL`, `SMARTPRINT_TRUSTED_ORIGINS`, `SMARTPRINT_PAIRING_TOKEN`) pre-filled for the owner's shop.
- **Standalone Windows Installer (`SmartPrint-Setup.exe`)** — built with [installer/smartprint-setup.iss](file:///c:/SmartPrint_version2.0/installer/smartprint-setup.iss) and [scripts/build-setup-exe.mjs](file:///c:/SmartPrint_version2.0/scripts/build-setup-exe.mjs), bundling Node.js portable, `SumatraPDF.exe`, the Windows System Tray companion ([connector/tray.ps1](file:///c:/SmartPrint_version2.0/connector/tray.ps1)), and the `smartprint://pair` handler.

## Build via GitHub Actions (Recommended)
1. Tag and push a connector release:
   ```bash
   git tag connector-v3.2.0
   git push origin connector-v3.2.0
   ```
2. GitHub Actions ([.github/workflows/release-connector.yml](file:///c:/SmartPrint_version2.0/.github/workflows/release-connector.yml)) builds `SmartPrint-Setup.exe`, verifies a silent install on `windows-latest`, and publishes it to GitHub Releases.
3. Optional: Set `CONNECTOR_INSTALLER_URL` in Render to the released `SmartPrint-Setup.exe` URL so the **Download Installer (.exe)** button appears alongside **Download Connector (.zip)** on every shop's Printers page.

## Build Locally on Windows
Install [Inno Setup 6](https://jrsoftware.org/isinfo.php), then run:
```powershell
node scripts/build-setup-exe.mjs --bundle-runtime --compile
```
Outputs `dist/SmartPrint-Setup.exe` and `dist/SHA256SUMS.txt`.
