# iPhone Backup Data Extractor

A fast, completely local browser utility that extracts photos, videos, contacts, messages, and other core data from unencrypted iPhone backups. The tool runs **100% locally** in your browser without uploading a single byte to the internet.

## 🚀 Quick Start

1. **Clone or Download** this repository.
2. Open `index.html` in a modern browser (Chrome, Edge, or Safari).
3. Select your desired data types and batch sizes.
4. Click **Select Backup Folder** and choose the root of your unencrypted iPhone backup (usually a folder named with a long string like `00008101-000...` containing `Manifest.db`).
5. Wait for the scan, then click **Download selected** to get ZIP archives of your media.

## ✨ Features

- **Zero-Server Processing**: Secure extraction via the File System Access API. Your data never leaves your machine.
- **Smart Metadata Recovery**: Automatically parses `Manifest.db`, EXIF headers, and QuickTime/ISOBMFF atoms to restore original filenames, creation dates, and GPS coordinates.
- **Deduplication**: Automatically handles same-second file collisions (e.g., `IMG_0042_1.JPG`).
- **Memory Safe**: Utilizes lazy SQLite BLOB scanning and streaming logic to prevent out-of-memory crashes on massive backups (100GB+).
- **Theme Support**: Includes both Dark and Light modes.

## ⏱️ Expected Parsing Times

Because it runs entirely client-side, scan times depend heavily on your disk speed (SSD vs HDD) and browser:
- **Small Backups (< 20GB):** 10–30 seconds
- **Medium Backups (20GB - 80GB):** 30 seconds–2 minutes
- **Large Backups (100GB+):** 2–5 minutes

*Note: Extracting and building the ZIPs takes additional time as it reads raw file bytes.*

## ⚠️ Known Limitations & Shortcomings

While the tool uses advanced binary parsing to reconstruct metadata, Apple's backup structure has some inherent limitations:
- **Screenshots**: Screenshots taken on the device often lack standard EXIF creation dates in the backup.
- **Downloaded Videos**: Videos saved from third-party apps (WhatsApp, TikTok, etc.) may lack original created/updated dates or standard QuickTime metadata.
- **Encrypted Backups**: This tool **cannot** read backups encrypted with a password. You must create an unencrypted backup via Finder/iTunes first.
- **Cloud-Only Media**: Photos/videos optimized for iCloud (where only a low-res thumbnail is on the device) will only extract at their local thumbnail resolution.

## 🛠️ Technical Architecture

- **Vanilla HTML/CSS/JS**: No build steps required.
- **sql.js (WebAssembly)**: Parses the `Manifest.db` SQLite database to map raw SHA-1 hashes back to original file names and folders (e.g., `Media/DCIM/100APPLE/IMG_0042.HEIC`).
- **JSZip**: Assembles the extracted files into chunked `.zip` batches right in the browser memory.

## 🔒 Privacy

Your privacy is guaranteed. The code only uses client-side JavaScript APIs and no external servers (except CDNs to load font/icon libraries). You can run this tool entirely offline after loading the page.
