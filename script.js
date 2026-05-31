// ── Theme Toggle ─────────────────────────────────────────────────────────────
const savedTheme = localStorage.getItem('theme') || 'dark';
document.documentElement.setAttribute('data-theme', savedTheme);

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute('data-theme');
  const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', newTheme);
  localStorage.setItem('theme', newTheme);
}

// ── Global State ─────────────────────────────────────────────────────────────
let allFiles = [];
    let batches = [];
    let selected = new Set();
    let savedBatches = new Set();
    let activeTab = 'all';
    let downloadAborted = false;
    let allowedTypes = new Set();
    let manifestMap = {};   // fileID → { relativePath, domain }
    let manifestLoaded = false;
    let SQL = null;
    let manifestDb = null; // kept open for lazy per-file timestamp lookups

    const $ = id => document.getElementById(id);

    // ── Initialize sql.js ────────────────────────────────────────────────────────
    async function ensureSQL() {
      if (SQL) return SQL;
      SQL = await initSqlJs({
        locateFile: f => `https://cdn.jsdelivr.net/npm/sql.js@1.14.0/dist/${f}`
      });
      return SQL;
    }

    // ── Parse Manifest.db ────────────────────────────────────────────────────────
    async function parseManifest(dirHandle) {
      manifestMap = {};
      manifestLoaded = false;
      if (manifestDb) { try { manifestDb.close(); } catch (_) {} manifestDb = null; }
      try {
        const manifestHandle = await dirHandle.getFileHandle('Manifest.db');
        const manifestFile = await manifestHandle.getFile();
        const buf = await manifestFile.arrayBuffer();
        const sqlLib = await ensureSQL();
        manifestDb = new sqlLib.Database(new Uint8Array(buf));

        // Load fileID → name/domain only — no BLOBs, stays fast and low-memory
        const results = manifestDb.exec(
          'SELECT fileID, domain, relativePath FROM Files WHERE relativePath IS NOT NULL AND relativePath != ""'
        );
        if (results.length > 0) {
          for (const [fileID, domain, relativePath] of results[0].values) {
            manifestMap[fileID] = { relativePath, domain };
          }
        }
        // db stays open — timestamps fetched lazily per-file during download
        manifestLoaded = true;
        console.log(`Manifest.db loaded: ${Object.keys(manifestMap).length} entries`);
      } catch (e) {
        console.warn('Manifest.db not found or unreadable. Files will use hash names.', e.message);
      }
    }

    // Fetch the Birth timestamp for a single file from Manifest.db on demand.
    // fileID is the PRIMARY KEY so each lookup is O(log n) — effectively instant.
    function getManifestDate(fileID) {
      if (!manifestDb) return null;
      try {
        const r = manifestDb.exec(
          'SELECT SUBSTR(file, 1, 400) FROM Files WHERE fileID = ?',
          [fileID]
        );
        if (!r.length || !r[0].values.length) return null;
        const blob = r[0].values[0][0];
        if (!blob) return null;
        const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
        return scanBlobForDate(bytes);
      } catch (_) { return null; }
    }

    // Lightweight bplist timestamp scanner — no object allocation, safe for bulk use.
    // Scans for bplist date objects (tag 0x33 + 8-byte big-endian double = Mac Absolute Time).
    function scanBlobForDate(bytes) {
      if (!bytes || bytes.length < 9) return null;
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let earliest = null;
      for (let i = 0; i < bytes.length - 8; i++) {
        if (bytes[i] !== 0x33) continue;
        const t = dv.getFloat64(i + 1, false); // big-endian IEEE 754
        // Valid Mac Absolute Time: 2007-01-01 → 2030-01-01
        if (t > 189302400 && t < 914803200) {
          if (earliest === null || t < earliest) earliest = t;
        }
      }
      return earliest !== null ? new Date((earliest + 978307200) * 1000) : null;
    }

    // ── Binary plist parser (minimal — timestamps only) ─────────────────────────
    // Returns { birth: Date|null, modified: Date|null } from NSKeyedArchiver blob
    function parseBplistMeta(uint8) {
      try {
        if (uint8[0] !== 0x62 || uint8[1] !== 0x70) return {}; // not bplist
        const n = uint8.length;
        const dv = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
        const tOff = n - 32;
        const offsetSize = uint8[tOff + 6];
        const refSize = uint8[tOff + 7];
        const numObjects = Number(dv.getBigUint64(tOff + 8, false));
        const topObject = Number(dv.getBigUint64(tOff + 16, false));
        const otStart = Number(dv.getBigUint64(tOff + 24, false));

        function readUint(pos, sz) {
          let v = 0;
          for (let i = 0; i < sz; i++) v = v * 256 + uint8[pos + i];
          return v;
        }
        const offsets = new Array(numObjects);
        for (let i = 0; i < numObjects; i++)
          offsets[i] = readUint(otStart + i * offsetSize, offsetSize);

        const cache = {};
        function parse(idx) {
          if (idx in cache) return cache[idx];
          let p = offsets[idx];
          const m = uint8[p++];
          const hi = (m >> 4) & 0xF;
          let lo = m & 0xF;
          if (lo === 0xF) { // extended length
            const lm = uint8[p++];
            const lb = 1 << (lm & 0xF);
            lo = readUint(p, lb); p += lb;
          }
          let r;
          if (hi === 0x0) r = m === 0x09 ? true : m === 0x08 ? false : null;
          else if (hi === 0x1) { const nb = 1 << lo; r = readUint(p, nb); }
          else if (hi === 0x2) r = lo === 3 ? dv.getFloat64(p, false) : dv.getFloat32(p, false);
          else if (hi === 0x3) r = new Date((dv.getFloat64(p, false) + 978307200) * 1000); // NSDate
          else if (hi === 0x4) r = uint8.slice(p, p + lo);
          else if (hi === 0x5) r = String.fromCharCode(...uint8.slice(p, p + lo));
          else if (hi === 0x6) { let s = ''; for (let i = 0; i < lo; i++) s += String.fromCharCode(dv.getUint16(p + i * 2, false)); r = s; }
          else if (hi === 0x8) r = { __uid: readUint(p, lo + 1) }; // UID
          else if (hi === 0xA) { // array
            r = []; cache[idx] = r;
            for (let i = 0; i < lo; i++) r.push(parse(readUint(p + i * refSize, refSize)));
            return r;
          }
          else if (hi === 0xD) { // dict
            r = {}; cache[idx] = r;
            for (let i = 0; i < lo; i++) {
              const k = parse(readUint(p + i * refSize, refSize));
              const v = parse(readUint(p + (lo + i) * refSize, refSize));
              if (typeof k === 'string') r[k] = v;
            }
            return r;
          }
          else r = null;
          cache[idx] = r;
          return r;
        }

        const root = parse(topObject);
        if (root && root.$objects && Array.isArray(root.$objects)) {
          const objs = root.$objects;
          const topRef = root.$top && root.$top.root ? root.$top.root.__uid : 1;
          const obj = objs[topRef];
          if (obj && typeof obj === 'object') {
            // NSKeyedArchiver stores NSDate as { NS.time: <Apple-epoch float> },
            // or as a direct bplist date (0x33), or behind a UID. Resolve all cases.
            function toNSDate(v) {
              if (v instanceof Date) return v;
              if (!v || typeof v !== 'object') return null;
              if ('__uid' in v) return toNSDate(objs[v.__uid]);
              if ('NS.time' in v && typeof v['NS.time'] === 'number')
                return new Date((v['NS.time'] + 978307200) * 1000);
              return null;
            }
            return {
              birth: toNSDate(obj['Birth']),
              modified: toNSDate(obj['LastModified']),
            };
          }
        }
      } catch (_) { }
      return {};
    }

    // ── Media date + GPS extraction (JPEG/HEIC EXIF + QuickTime mvhd) ─────────────
    // Returns { date: Date|null, gps: {lat,lon,alt}|null }
    async function parseMediaDate(file, ext) {
      try {
        const e = ext.replace('.', '').toLowerCase();
        const isJpeg = ['jpg', 'jpeg'].includes(e);
        const isHeic = ['heic', 'heif'].includes(e);
        const isPhoto = isJpeg || isHeic || e === 'png';
        const isVideo = ['mov', 'mp4', 'm4v', '3gp'].includes(e);
        if (!isPhoto && !isVideo) return { date: null, gps: null };

        if (isJpeg) {
          const buf = await file.slice(0, 65536).arrayBuffer();
          return parseJpegExif(new Uint8Array(buf));
        }
        if (isHeic) {
          const buf = await file.slice(0, 262144).arrayBuffer();
          return scanExifSignature(new Uint8Array(buf));
        }
        if (isVideo) {
          // Read start (moov usually here for iPhone recordings)
          const headSize = Math.min(524288, file.size); // 512 KB
          const headBuf = await file.slice(0, headSize).arrayBuffer();
          const headMeta = parseQTMeta(new Uint8Array(headBuf));
          if (headMeta.date || headMeta.gps) return headMeta;
          // moov might be at the end (edited / downloaded videos — "qt-faststart" not applied)
          if (file.size > headSize) {
            const tailSize = Math.min(524288, file.size);
            const tailBuf = await file.slice(file.size - tailSize).arrayBuffer();
            const tailMeta = parseQTMeta(new Uint8Array(tailBuf));
            if (tailMeta.date || tailMeta.gps) return tailMeta;
          }
          return { date: null, gps: null };
        }
        return { date: null, gps: null };
      } catch (_) { }
      return { date: null, gps: null };
    }

    // HEIC stores EXIF as an item inside ISOBMFF with the standard
    // "Exif\0\0" + TIFF structure — just scan for the signature.
    function scanExifSignature(bytes) {
      for (let i = 0; i < bytes.length - 14; i++) {
        if (bytes[i] === 0x45 && bytes[i + 1] === 0x78 && bytes[i + 2] === 0x69 &&
          bytes[i + 3] === 0x66 && bytes[i + 4] === 0x00 && bytes[i + 5] === 0x00) {
          const t = i + 6;
          if (t + 8 <= bytes.length &&
            ((bytes[t] === 0x49 && bytes[t + 1] === 0x49) ||
              (bytes[t] === 0x4D && bytes[t + 1] === 0x4D))) {
            const r = parseTiffMeta(bytes.slice(t));
            if (r.date || r.gps) return r;
          }
        }
      }
      return { date: null, gps: null };
    }

    function parseJpegExif(bytes) {
      if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) return { date: null, gps: null };
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let i = 2;
      while (i + 4 <= bytes.length) {
        if (bytes[i] !== 0xFF) break;
        const marker = bytes[i + 1];
        const segLen = dv.getUint16(i + 2, false);
        if (marker === 0xE1 && segLen >= 6) {
          const app1 = bytes.slice(i + 4, i + 2 + segLen);
          if (app1[0] === 0x45 && app1[1] === 0x78 && app1[2] === 0x69 && app1[3] === 0x66) {
            const r = parseTiffMeta(app1.slice(6));
            // Only return if we found something useful; otherwise keep scanning
            if (r.date || r.gps) return r;
          }
        }
        if (marker === 0xDA) break; // SOS — start of scan
        if (segLen < 2) break;
        i += 2 + segLen;
      }
      return { date: null, gps: null };
    }

    function parseTiffMeta(buf) {
      if (buf.length < 8) return { date: null, gps: null };
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const le = buf[0] === 0x49;
      const r16 = o => dv.getUint16(o, le);
      const r32 = o => dv.getUint32(o, le);
      const ifd0 = r32(4);
      if (ifd0 + 2 > buf.length) return { date: null, gps: null };
      const n0 = r16(ifd0);
      let dateStr = null, exifIfd = null, gpsIfd = null;

      // Byte size per TIFF type (used to determine inline vs offset storage)
      const typeSizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
      function valOff(e) {
        const type = r16(e + 2), cnt = r32(e + 4);
        const sz = (typeSizes[type] || 1) * cnt;
        return sz > 4 ? r32(e + 8) : e + 8;
      }

      for (let i = 0; i < n0; i++) {
        const e = ifd0 + 2 + i * 12;
        if (e + 12 > buf.length) break;
        const tag = r16(e);
        if (tag === 0x8769) exifIfd = r32(e + 8);
        else if (tag === 0x8825) gpsIfd = r32(e + 8);
        else if (tag === 0x0132) dateStr = readAscii(buf, valOff(e), 20);
      }
      // Prefer DateTimeOriginal (0x9003) from Exif SubIFD; also try DateTimeDigitized (0x9004)
      if (exifIfd && exifIfd + 2 <= buf.length) {
        const nEx = r16(exifIfd);
        for (let i = 0; i < nEx; i++) {
          const e = exifIfd + 2 + i * 12;
          if (e + 12 > buf.length) break;
          const tag = r16(e);
          if (tag === 0x9003 || tag === 0x9004) {
            const s = readAscii(buf, valOff(e), 20);
            if (s) { dateStr = s; break; }
          }
        }
      }
      // GPS IFD
      let gps = null;
      if (gpsIfd && gpsIfd + 2 <= buf.length) {
        function rat(o) { const n = r32(o), d = r32(o + 4); return d ? n / d : 0; }
        const nG = r16(gpsIfd);
        let latRef = 'N', lonRef = 'E', lat = null, lon = null, alt = null;
        for (let i = 0; i < nG; i++) {
          const e = gpsIfd + 2 + i * 12;
          if (e + 12 > buf.length) break;
          const tag = r16(e), vo = r32(e + 8);
          if (tag === 0x01) latRef = String.fromCharCode(buf[e + 8]);
          else if (tag === 0x02) lat = rat(vo) + rat(vo + 8) / 60 + rat(vo + 16) / 3600;
          else if (tag === 0x03) lonRef = String.fromCharCode(buf[e + 8]);
          else if (tag === 0x04) lon = rat(vo) + rat(vo + 8) / 60 + rat(vo + 16) / 3600;
          else if (tag === 0x06) alt = rat(vo);
        }
        if (lat !== null && lon !== null) {
          gps = {
            lat: latRef === 'S' ? -lat : lat,
            lon: lonRef === 'W' ? -lon : lon,
            alt: alt,
          };
        }
      }
      return { date: exifDateToDate(dateStr), gps };
    }

    function readAscii(buf, off, maxLen) {
      let s = '';
      for (let i = 0; i < maxLen && off + i < buf.length; i++) {
        const b = buf[off + i];
        if (!b) break;
        s += String.fromCharCode(b);
      }
      return s;
    }

    function exifDateToDate(s) {
      if (!s) return null;
      // "YYYY:MM:DD HH:MM:SS"
      const m = s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
      if (!m) return null;
      const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
      return isNaN(d) ? null : d;
    }

    // Parse QuickTime/ISOBMFF for both creation date (mvhd) and GPS (©xyz).
    function parseQTMeta(bytes) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let date = null;
      let gps = null;

      function readMvhd(pos) {
        const ver = bytes[pos];
        const ct = ver === 1
          ? Number(dv.getBigUint64(pos + 4, false))
          : dv.getUint32(pos + 4, false);
        if (ct === 0) return null;
        const d = new Date((ct - 2082844800) * 1000);
        return (isNaN(d) || d.getFullYear() < 1990 || d.getFullYear() > 2035) ? null : d;
      }

      // Structured walk for 'mvhd' (date)
      let i = 0;
      while (i + 8 <= bytes.length) {
        const size = dv.getUint32(i, false);
        if (size < 8 || i + size > bytes.length + 65536) { i++; continue; }
        const type = String.fromCharCode(bytes[i+4], bytes[i+5], bytes[i+6], bytes[i+7]);
        if (type === 'moov') {
          let j = i + 8;
          while (j + 8 <= Math.min(i + size, bytes.length)) {
            const sz = dv.getUint32(j, false);
            const tp = String.fromCharCode(bytes[j+4], bytes[j+5], bytes[j+6], bytes[j+7]);
            if (tp === 'mvhd' && sz >= 28 && !date) date = readMvhd(j + 8);
            if (sz < 8) break;
            j += sz;
          }
        }
        if (size < 8) break;
        i += size;
      }

      // Loose byte scan for 'mvhd' if structural walk failed
      if (!date) {
        for (let k = 0; k + 12 <= bytes.length; k++) {
          if (bytes[k+4] === 0x6D && bytes[k+5] === 0x76 &&
              bytes[k+6] === 0x68 && bytes[k+7] === 0x64) {
            const sz = dv.getUint32(k, false);
            if (sz >= 28 && sz < 4096) {
              const d = readMvhd(k + 8);
              if (d) { date = d; break; }
            }
          }
        }
      }

      // GPS Extraction via robust text scan
      // iPhone videos store GPS as ISO 6709: +37.3297-121.9897+000.000/
      // By converting the slice to a string and matching the regex, we bypass
      // complex nested atom structures (udta -> meta -> ilst -> ©xyz -> data)
      let str = '';
      for (let c = 0; c < bytes.length; c += 65536) {
        str += String.fromCharCode.apply(null, bytes.subarray(c, c + 65536));
      }
      // Look for +XX.XXXX+YY.YYYY (with or without altitude, ending with /)
      const m = str.match(/([+-]\d{2,3}\.\d{3,})([+-]\d{2,3}\.\d{3,})([+-]\d+\.?\d*)?\//);
      if (m) {
        const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
        if (!isNaN(lat) && !isNaN(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
          gps = { lat, lon, alt: m[3] ? parseFloat(m[3]) : null };
        }
      }

      return { date, gps };
    }

    function getOriginalInfo(hashName) {
      // Try exact match, then lowercase — some backup versions use mixed-case fileID
      const entry = manifestMap[hashName] || manifestMap[hashName.toLowerCase()];
      if (!entry) return null;
      const rp = entry.relativePath;
      const fileName = rp.split('/').pop();
      const folder = rp.substring(0, rp.lastIndexOf('/')) || '';
      return { originalName: fileName, folder, relativePath: rp, domain: entry.domain };
    }

    // ── Signature detection ──────────────────────────────────────────────────────
    const HASHES = {
      '31bb7ba8914766d4ba40d6dfb6113c8b614be442': { mediaType: 'contacts', ext: '.sqlitedb' },
      '3d0d7e5fb2ce288813306e4d4636395e047a3d28': { mediaType: 'messages', ext: '.db' },
      'ca3bc056d4da0bbf88b5fb3be254f3b7147e639c': { mediaType: 'notes', ext: '.sqlite' },
      '5a4935c78a5255723f707230a451d79c540d2741': { mediaType: 'call history', ext: '.storedata' }
    };
    const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'heic', 'heif']);
    const VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', '3gp', 'avi', 'mpg', 'mpeg']);

    function detectByExt(name) {
      const ext = name.split('.').pop().toLowerCase();
      if (VIDEO_EXTS.has(ext)) return { mediaType: 'video', ext: '.' + ext };
      if (IMAGE_EXTS.has(ext)) return { mediaType: 'image', ext: '.' + ext };
      return null;
    }

    function detectByMagic(b) {
      // JPEG
      if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { mediaType: 'image', ext: '.jpg' };
      // PNG
      if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return { mediaType: 'image', ext: '.png' };
      // GIF
      if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { mediaType: 'image', ext: '.gif' };
      // WebP
      if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
        return { mediaType: 'image', ext: '.webp' };
      // BMP
      if (b[0] === 0x42 && b[1] === 0x4D) return { mediaType: 'image', ext: '.bmp' };
      // TIFF
      if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A) || (b[0] === 0x4D && b[1] === 0x4D && b[3] === 0x2A))
        return { mediaType: 'image', ext: '.tiff' };
      // ftyp box (MOV/MP4/HEIC/M4V/3GP)
      if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
        const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
        if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif1') || brand.startsWith('msf1'))
          return { mediaType: 'image', ext: '.heic' };
        if (brand.startsWith('3gp') || brand.startsWith('3GP')) return { mediaType: 'video', ext: '.3gp' };
        if (brand.startsWith('M4V')) return { mediaType: 'video', ext: '.m4v' };
        return { mediaType: 'video', ext: '.mov' }; // mp4/isom/qt/etc
      }
      // wide+mdat or moov atom
      if (b[4] === 0x77 && b[5] === 0x69 && b[6] === 0x64 && b[7] === 0x65) return { mediaType: 'video', ext: '.mov' };
      if (b[4] === 0x6D && b[5] === 0x6F && b[6] === 0x6F && b[7] === 0x76) return { mediaType: 'video', ext: '.mov' };
      return null;
    }

    // ── Scan ─────────────────────────────────────────────────────────────────────
    $('pick-btn').onclick = async () => {
      try {
        $('status').textContent = 'Opening folder…';
        const dir = await window.showDirectoryPicker({ mode: 'read' });
        await scan(dir);
      } catch (e) {
        $('status').textContent = e.name !== 'AbortError' ? 'Error: ' + e.message : '';
      }
    };

    async function scan(dir) {
      allFiles = []; selected.clear(); savedBatches.clear(); batches = [];
      allowedTypes.clear();
      if ($('chk-image').checked) allowedTypes.add('image');
      if ($('chk-video').checked) allowedTypes.add('video');
      if ($('chk-contacts').checked) allowedTypes.add('contacts');
      if ($('chk-messages').checked) allowedTypes.add('messages');
      if ($('chk-notes').checked) allowedTypes.add('notes');
      if ($('chk-callhistory').checked) allowedTypes.add('call history');

      $('prog-wrap').style.display = 'block';
      $('prog-bar').style.width = '0%';
      $('status').textContent = 'Reading Manifest.db…';

      // Try to parse Manifest.db first for real filenames
      await parseManifest(dir);

      $('status').textContent = 'Scanning…';

      let scanned = 0;
      await walk(dir, () => {
        scanned++;
        if (scanned % 200 === 0) {
          $('prog-label').textContent = `Scanned ${scanned.toLocaleString()} files, found ${allFiles.length.toLocaleString()} media files…`;
        }
      });

      $('prog-wrap').style.display = 'none';
      $('prog-label').textContent = '';

      if (!allFiles.length) {
        $('status').textContent = 'No media files found. Try selecting the inner backup folder.';
        return;
      }

      // sort by size desc, build batches
      allFiles.sort((a, b) => b.size - a.size);
      batches = [];

      let MAX_MB = parseInt($('max-batch-mb').value, 10);
      if (isNaN(MAX_MB) || MAX_MB > 1200) MAX_MB = 1200;
      const MAX_BATCH_BYTES = MAX_MB * 1024 * 1024;
      const MAX_ITEMS = 10000;

      // Group files by type only
      const filesByType = {};
      for (const f of allFiles) {
        if (!filesByType[f.mediaType]) filesByType[f.mediaType] = [];
        filesByType[f.mediaType].push(f);
      }

      for (const type in filesByType) {
        const groupFiles = filesByType[type];
        let currentBatch = [];
        let currentSize = 0;

        for (const f of groupFiles) {
          if (currentBatch.length > 0 && (currentBatch.length >= MAX_ITEMS || currentSize + f.size > MAX_BATCH_BYTES)) {
            batches.push({
              idx: batches.length,
              type: type,
              files: currentBatch,
              totalSize: currentSize
            });
            currentBatch = [];
            currentSize = 0;
          }
          currentBatch.push(f);
          currentSize += f.size;
        }
        if (currentBatch.length > 0) {
          batches.push({
            idx: batches.length,
            type: type,
            files: currentBatch,
            totalSize: currentSize
          });
        }
      }

      const totalBytes = allFiles.reduce((s, f) => s + f.size, 0);
      const sBar = $('summary-bar');
      sBar.innerHTML = `
        <div class="stat-card"><div class="stat-label">Total files</div><div class="stat-val">${allFiles.length.toLocaleString()}</div></div>
        <div class="stat-card"><div class="stat-label">Total size</div><div class="stat-val">${fmtSize(totalBytes)}</div></div>
        <div class="stat-card"><div class="stat-label">ZIP batches</div><div class="stat-val">${batches.length}</div></div>
      `;
      if (manifestLoaded) {
        sBar.innerHTML += `<div class="stat-card"><div class="stat-label">Manifest</div><div class="stat-val" style="color:var(--green);font-size:13px">✓ ${Object.keys(manifestMap).length.toLocaleString()} files</div></div>`;
      }
      for (const type of ['image', 'video', 'contacts', 'messages', 'notes', 'call history']) {
        const count = allFiles.filter(f => f.mediaType === type).length;
        if (count > 0) {
          const capType = type.charAt(0).toUpperCase() + type.slice(1);
          sBar.innerHTML += `<div class="stat-card"><div class="stat-label">${capType}</div><div class="stat-val">${count.toLocaleString()}</div></div>`;
        }
      }
      $('status').textContent = '';
      $('landing').style.display = 'none';
      $('browser').style.display = 'block';
      renderGrid();
    }

    async function walk(dirHandle, onFile) {
      for await (const entry of dirHandle.values()) {
        if (entry.kind === 'directory') {
          await walk(entry, onFile);
        } else {
          onFile && onFile();
          try {
            // Skip Apple placeholder thumbnails and hidden temp files
            if (entry.name === '5005.JPG' || entry.name.startsWith('.')) continue;

            const file = await entry.getFile();
            if (file.size < 10000) continue;

            let detected = null;
            if (HASHES[entry.name]) {
              detected = HASHES[entry.name];
            } else if (allowedTypes.has('image') || allowedTypes.has('video')) {
              const origInfo = getOriginalInfo(entry.name);
              if (origInfo) {
                // Skip files stored in Thumbnails directories (cached previews)
                if (origInfo.relativePath.includes('/Thumbnails/')) continue;
                const origExt = origInfo.originalName.split('.').pop().toLowerCase();
                if (IMAGE_EXTS.has(origExt)) detected = { mediaType: 'image', ext: '.' + origExt };
                else if (VIDEO_EXTS.has(origExt)) detected = { mediaType: 'video', ext: '.' + origExt };
              }
              if (!detected) detected = detectByExt(entry.name);
              if (!detected) {
                const buf = await file.slice(0, 16).arrayBuffer();
                detected = detectByMagic(new Uint8Array(buf));
              }
            }

            if (detected && allowedTypes.has(detected.mediaType)) {
              // If entry.name already has an extension, it IS the real filename
              // (e.g. cpl*.mov files from Media/CloudPhotoLibrary).
              // Only look up manifest for 40-char hex hashes.
              const isHash = /^[0-9a-f]{40}$/i.test(entry.name);
              const origInfo = isHash ? getOriginalInfo(entry.name) : null;
              const realName = origInfo ? origInfo.originalName
                : (entry.name.includes('.') ? null : null); // hash with no manifest = keep hash

              allFiles.push({
                handle: entry,
                name: entry.name,
                realName,
                mediaType: detected.mediaType,
                saveExt: detected.ext,
                size: file.size,
              });
            }
          } catch (e) { }
        }
      }
    }

    // ── Grid ─────────────────────────────────────────────────────────────────────
    function renderGrid() {
      const grid = $('grid');
      grid.innerHTML = '';
      const pool = activeTab === 'saved'
        ? batches.filter(b => savedBatches.has(b.idx))
        : batches.filter(b => !savedBatches.has(b.idx));

      $('tab-all-count').textContent = batches.filter(b => !savedBatches.has(b.idx)).length;
      $('tab-saved-count').textContent = savedBatches.size;

      if (!pool.length) { $('empty').style.display = 'block'; return; }
      $('empty').style.display = 'none';

      pool.forEach(batch => {
        const isSaved = savedBatches.has(batch.idx);
        const isSel = selected.has(batch.idx);
        const card = document.createElement('div');
        card.className = 'zip-card' + (isSel ? ' selected' : '') + (isSaved ? ' saved' : '');

        const capType = batch.type.charAt(0).toUpperCase() + batch.type.slice(1);

        card.innerHTML = `
      ${isSaved ? '<span class="saved-badge"><i class="ti ti-check"></i> Saved</span>' : ''}
      <div class="check-circle"><i class="ti ti-check"></i></div>
      <div class="card-body">
        <i class="ti ti-file-zip card-icon" aria-hidden="true"></i>
        <div class="card-title">${capType} Batch ${String(batch.idx + 1).padStart(String(batches.length).length, '0')}</div>
        <div class="card-sub">of ${batches.length} &nbsp;·&nbsp; ${batch.files.length.toLocaleString()} files</div>
        <div class="card-divider"></div>
        <div class="card-types">
          <span>${capType} data</span>
        </div>
        <div class="card-size">${fmtSize(batch.totalSize)}</div>
        <div class="card-size-label">uncompressed content</div>
      </div>`;
        card.onclick = () => {
          if (selected.has(batch.idx)) selected.delete(batch.idx);
          else selected.add(batch.idx);
          updateSelCount();
          renderGrid();
        };
        grid.appendChild(card);
      });
      updateSelCount();
    }

    function switchTab(tab) {
      activeTab = tab;
      $('tab-all').classList.toggle('active', tab === 'all');
      $('tab-saved').classList.toggle('active', tab === 'saved');
      $('dl-sel').style.display = tab === 'all' ? 'inline-flex' : 'none';
      $('unsave-sel').style.display = tab === 'saved' ? 'inline-flex' : 'none';
      selected.clear();
      renderGrid();
    }

    function unsaveSelected() {
      if (!selected.size) { alert('Select at least one batch first.'); return; }
      for (const idx of selected) savedBatches.delete(idx);
      selected.clear();
      renderGrid();
    }

    function rescan() {
      $('browser').style.display = 'none';
      $('landing').style.display = 'block';
      allFiles = [];
      batches = [];
      selected.clear();
      savedBatches.clear();
      $('status').textContent = '';
      $('prog-wrap').style.display = 'none';
      $('prog-label').textContent = '';
    }

    function selectAll() {
      const pool = activeTab === 'saved' ? batches.filter(b => savedBatches.has(b.idx)) : batches.filter(b => !savedBatches.has(b.idx));
      pool.forEach(b => selected.add(b.idx));
      updateSelCount(); renderGrid();
    }
    function selectNone() { selected.clear(); updateSelCount(); renderGrid(); }
    function updateSelCount() { $('sel-count').textContent = `${selected.size} selected`; }

    // ── Download ──────────────────────────────────────────────────────────────────
    async function downloadSelected() {
      if (!selected.size) { alert('Select at least one batch first.'); return; }
      const queue = [...selected].sort((a, b) => a - b).map(i => batches[i]);
      selected.clear();
      $('dl-modal').classList.add('open');
      downloadAborted = false;

      for (let qi = 0; qi < queue.length; qi++) {
        if (downloadAborted) break;
        const batch = queue[qi];
        const capType = batch.type.charAt(0).toUpperCase() + batch.type.slice(1);
        const batchName = `${capType}_Batch_${String(batch.idx + 1).padStart(String(batches.length).length, '0')}.zip`;
        $('dl-title').textContent = `Downloading ${qi + 1} of ${queue.length}`;
        $('dl-batch-label').textContent = `${batchName} · ${batch.files.length} files · ${fmtSize(batch.totalSize)}`;

        const ok = await buildAndDownload(batch, batchName);
        if (ok) {
          savedBatches.add(batch.idx);
        }
      }

      $('dl-modal').classList.remove('open');
      renderGrid();
    }

    async function buildAndDownload(batch, zipName) {
      const zip = new JSZip();
      const total = batch.files.length;

      // Phase 1 – read files, extract EXIF date + GPS, build ZIP
      $('dl-phase-text').textContent = 'Reading files…';
      const metaRows = [['filename', 'captured_at', 'latitude', 'longitude', 'altitude_m']];
      const usedNames = new Map(); // base name → count, for dedup

      for (let i = 0; i < total; i++) {
        if (downloadAborted) return false;
        const item = batch.files[i];
        setDlProg(Math.round((i / total) * 50));
        $('dl-file-name').textContent = item.realName || item.name;
        try {
          const file = await item.handle.getFile();

          // Determine base name first (before date extraction, for display)
          let safeName = item.realName || (item.name.includes('.') ? item.name : null);

          const ext = (item.saveExt || '.bin').replace(/^\.?/, '.');

          let { date: mediaDate, gps } = await parseMediaDate(file, ext.replace('.', ''));

          // Fallback 1: Manifest.db Birth timestamp (indexed PK lookup — fast)
          if (!mediaDate && /^[0-9a-f]{40}$/i.test(item.name)) {
            mediaDate = getManifestDate(item.name);
          }

          // If still no real name, build one from the date
          if (!safeName) {
            const d = mediaDate || (file.lastModified ? new Date(file.lastModified) : null);
            if (d) {
              const pad = n => String(n).padStart(2, '0');
              safeName = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${ext}`;
            } else {
              safeName = item.name + ext; // absolute last resort: keep hash
            }
          }

          // Fallback 2: file.lastModified date for zip entry
          const zipDate = mediaDate || (file.lastModified ? new Date(file.lastModified) : undefined);

          // Deduplicate ZIP names — append _1, _2, … before extension
          if (usedNames.has(safeName)) {
            const n = usedNames.get(safeName) + 1;
            usedNames.set(safeName, n);
            const dot = safeName.lastIndexOf('.');
            safeName = dot > 0 ? safeName.slice(0, dot) + '_' + n + safeName.slice(dot) : safeName + '_' + n;
          } else {
            usedNames.set(safeName, 0);
          }

          zip.file(safeName, file, { compression: 'STORE', date: zipDate });

          // Collect metadata row (GPS from EXIF — already embedded in the file itself)
          const fmt = d => d ? d.toISOString() : '';
          metaRows.push([
            safeName,
            fmt(mediaDate),
            gps ? gps.lat.toFixed(7) : '',
            gps ? gps.lon.toFixed(7) : '',
            gps && gps.alt !== null ? gps.alt.toFixed(1) : '',
          ]);
        } catch (e) { }
        if (i % 50 === 0) await tick();
      }

      // Sidecar _metadata.csv (only if any GPS was found)
      const hasGps = metaRows.slice(1).some(r => r[2] !== '');
      if (hasGps || metaRows.length > 1) {
        const csv = metaRows.map(r => r.map(v => {
          const s = String(v);
          return s.includes(',') || s.includes('"') ? '"' + s.replace(/"/g, '""') + '"' : s;
        }).join(',')).join('\r\n');
        zip.file('_metadata.csv', csv);
      }

      if (downloadAborted) return false;

      // Phase 2 – generate
      $('dl-phase-text').textContent = 'Building ZIP…';
      $('dl-file-name').textContent = 'This may take a while for large batches…';
      let lastPct = 0;
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, meta => {
        const pct = 50 + Math.round(meta.percent / 2);
        if (pct !== lastPct) { lastPct = pct; setDlProg(pct); }
      });
      if (downloadAborted) return false;

      setDlProg(100);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = zipName; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return true;
    }

    function setDlProg(pct) { $('dl-prog-inner').style.width = pct + '%'; }
    function abortDownload() { downloadAborted = true; $('dl-modal').classList.remove('open'); renderGrid(); }
    function tick() { return new Promise(r => setTimeout(r, 0)); }

    // ── Utils ─────────────────────────────────────────────────────────────────────
    function fmtSize(bytes) {
      if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
      if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
      return Math.round(bytes / 1024) + ' KB';
    }