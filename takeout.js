// Google Takeout 匯入：在瀏覽器裡讀 Takeout 的 .zip（或直接選 .csv / .json），整理出每份 Google 地圖收藏清單。
// 檔案只在這台裝置讀取，不會上傳到任何地方；只有勾選匯入的地點會寫進旅行。

// ---------- 讀 zip（用瀏覽器內建的 DecompressionStream，不需要外部套件） ----------
async function inflateRaw(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const out = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export async function readZip(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not-zip");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder("utf-8");
  const files = [];
  for (let n = 0; n < count && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), cmtLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + cmtLen;
    if (name.endsWith("/") || !/\.(csv|json)$/i.test(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = u8.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = await inflateRaw(raw);
    else continue;
    files.push({ name, text: dec.decode(data) });
  }
  return files;
}

// ---------- CSV ----------
export function parseCSV(text) {
  text = text.replace(/^﻿/, "");
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

// ---------- 從 Google 地圖網址取出識別碼與座標 ----------
// 收藏網址通常長這樣：https://www.google.com/maps/place/店名/data=!4m2!3m1!1s0x3442a…:0x1b2c…
// 「:0x」後面那段就是地點的 CID；舊格式則是 ?cid=1234。
export function placeKey(url) {
  const s = String(url || "");
  let m = /!1s0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(s) || /[?&]ftid=0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(s);
  if (m) { try { return "cid:" + BigInt(m[1]).toString(); } catch (e) { return "cid:" + m[1].toLowerCase(); } }
  m = /[?&]cid=(\d+)/.exec(s); if (m) return "cid:" + m[1];
  m = /[?&]query_place_id=([\w-]+)/.exec(s) || /place_id:([\w-]+)/.exec(s); if (m) return "pid:" + m[1];
  return "";
}
export function coordsFromURL(url) {
  const s = decodeURIComponent(String(url || ""));
  const m = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(s) || /\/search\/(-?\d+\.\d+),\s*(-?\d+\.\d+)/.exec(s) || /[?&]q(?:uery)?=(-?\d+\.\d+),\s*(-?\d+\.\d+)/.exec(s) || /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(s);
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng) ? { lat, lng } : null;
}
function nameFromURL(url) {
  const m = /\/maps\/place\/([^/]+)/.exec(String(url || ""));
  if (!m) return "";
  try { return decodeURIComponent(m[1].replace(/\+/g, " ")); } catch (e) { return ""; }
}

const baseName = p => p.split("/").pop().replace(/\.(csv|json)$/i, "");

// ---------- 把檔案整理成清單 ----------
// 回傳 [{ name, file, places: [{ name, note, url, key, lat, lng, address }] }]
export function listsFromFiles(files) {
  const lists = [];
  for (const f of files) {
    if (/\.csv$/i.test(f.name)) {
      const rows = parseCSV(f.text); if (rows.length < 2) continue;
      const head = rows[0].map(h => h.trim().toLowerCase());
      const iu = head.indexOf("url"); if (iu < 0) continue;
      const it = Math.max(0, head.indexOf("title"));
      const io = head.indexOf("note"), ic = head.indexOf("comment"), ig = head.indexOf("tags");
      const places = rows.slice(1).map(r => {
        const url = (r[iu] || "").trim();
        const note = [io >= 0 ? r[io] : "", ic >= 0 ? r[ic] : "", ig >= 0 && r[ig] ? "#" + r[ig] : ""].map(x => (x || "").trim()).filter(Boolean).join("\n");
        const c = coordsFromURL(url);
        return { name: ((r[it] || "").trim() || nameFromURL(url)), note, url, key: placeKey(url), lat: c ? c.lat : null, lng: c ? c.lng : null, address: "" };
      }).filter(x => x.name || x.url);
      if (places.length) lists.push({ name: baseName(f.name), file: f.name, places });
    } else if (/\.json$/i.test(f.name)) {
      let d; try { d = JSON.parse(f.text); } catch (e) { continue; }
      if (!d || d.type !== "FeatureCollection" || !Array.isArray(d.features)) continue;
      const places = d.features.map(ft => {
        const pr = ft.properties || {}, loc = pr.location || pr.Location || {};
        const url = pr.google_maps_url || pr["Google Maps URL"] || "";
        const g = ft.geometry && Array.isArray(ft.geometry.coordinates) ? ft.geometry.coordinates : null;
        const geo = loc["Geo Coordinates"] || {};
        let lat = g ? +g[1] : +geo.Latitude, lng = g ? +g[0] : +geo.Longitude;
        if (!(isFinite(lat) && isFinite(lng)) || (!lat && !lng)) { const c = coordsFromURL(url); lat = c ? c.lat : null; lng = c ? c.lng : null; }
        const name = loc.name || loc["Business Name"] || pr.name || pr.Title || loc.address || loc.Address || "";
        return { name: String(name).trim(), note: String(pr.Comment || pr.comment || "").trim(), url, key: placeKey(url), lat, lng, address: String(loc.address || loc.Address || pr.address || "").trim() };
      }).filter(x => x.name);
      if (places.length) lists.push({ name: baseName(f.name), file: f.name, places });
    }
  }
  return lists;
}

export async function readTakeout(fileList) {
  const files = [];
  for (const f of fileList) {
    if (/\.zip$/i.test(f.name) || f.type === "application/zip" || f.type === "application/x-zip-compressed") files.push(...await readZip(await f.arrayBuffer()));
    else if (/\.(csv|json)$/i.test(f.name)) files.push({ name: f.name, text: await f.text() });
  }
  return listsFromFiles(files);
}

// 依清單名稱猜類別與是否代表「去過了」
export function guessKind(name) {
  const s = String(name).toLowerCase();
  if (/住|宿|飯店|酒店|旅館|民宿|hotel|stay|hostel/.test(s)) return "stay";
  if (/買|購|伴手|商店|shop|store|market/.test(s)) return "buy";
  if (/吃|食|餐|飯|麵|咖啡|甜|酒吧|居酒屋|拉麵|燒肉|早午|宵夜|food|eat|restaurant|cafe|coffee|bar|dessert|bakery/.test(s)) return "eat";
  return "play";
}
export function guessVisited(name) {
  return /去過|吃過|已去|已吃|到此一遊|visited|been there|done/i.test(String(name));
}
