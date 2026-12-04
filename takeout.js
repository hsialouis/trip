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
// 收藏網址的「0x前半段:0x後半段」前半段是 S2 格子編號，解出來是大約位置（中位數誤差約 3 公里）。
// 拿來先粗篩地區、再當地點搜尋的位置偏好，不用每個地點都查地圖。
const LOOKUP_IJ = (() => {
  const t = new Int32Array(1024), P2IJ = [[0, 1, 3, 2], [0, 2, 3, 1], [3, 2, 0, 1], [3, 1, 0, 2]], P2O = [1, 0, 0, 3];
  const rec = (lv, i, j, orig, pos, o) => {
    if (lv === 4) { t[(pos << 2) + orig] = (((i << 4) + j) << 2) + o; return; }
    lv++; i <<= 1; j <<= 1; pos <<= 2;
    for (let k = 0; k < 4; k++) { const ij = P2IJ[o][k]; rec(lv, i + (ij >> 1), j + (ij & 1), orig, pos + k, o ^ P2O[k]); }
  };
  for (let o = 0; o < 4; o++) rec(0, 0, 0, o, 0, o);
  return t;
})();
export function s2LatLng(hex) {
  let id; try { id = BigInt(hex); } catch (e) { return null; }
  if (!id) return null;
  const face = Number(id >> 61n); if (face > 5) return null;
  let bits = face & 1, i = 0, j = 0;
  for (let k = 7; k >= 0; k--) {
    const nb = k === 7 ? 2 : 4;
    bits += Number((id >> BigInt(k * 8 + 1)) & ((1n << BigInt(2 * nb)) - 1n)) << 2;
    bits = LOOKUP_IJ[bits];
    i += (bits >> 6) * 2 ** (k * 4); j += ((bits >> 2) & 15) * 2 ** (k * 4);
    bits &= 3;
  }
  const uv = s => s >= 0.5 ? (4 * s * s - 1) / 3 : (1 - 4 * (1 - s) * (1 - s)) / 3;
  const u = uv((i + 0.5) / 2 ** 30), v = uv((j + 0.5) / 2 ** 30);
  const [x, y, z] = [[1, u, v], [-u, 1, v], [-u, -v, 1], [-1, -v, -u], [v, -1, -u], [v, u, -1]][face];
  return { lat: Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI, lng: Math.atan2(y, x) * 180 / Math.PI };
}
function approxFromURL(url) {
  const m = /!1s(0x[0-9a-f]+):0x[0-9a-f]+/i.exec(String(url || ""));
  return m && !/^0x0+$/i.test(m[1]) ? s2LatLng(m[1]) : null;
}

function nameFromURL(url) {
  const m = /\/maps\/place\/([^/]+)/.exec(String(url || ""));
  if (!m) return "";
  try { return decodeURIComponent(m[1].replace(/\+/g, " ")); } catch (e) { return ""; }
}

const baseName = p => p.split("/").pop().replace(/\.(csv|json)$/i, "");

// ---------- 把檔案整理成清單 ----------
// 回傳 [{ name, file, places: [{ name, note, url, key, lat, lng, address }] }]
// CSV（Saved／已儲存）是一份份清單，但沒有座標；JSON（Maps (your places)／地圖 (你的地點)）有座標，
// 用 CID 對回 CSV 的地點，就不用再查地圖。JSON 只有在沒有任何 CSV 清單時才當成清單。
const COLS = {
  title: ["title", "標題", "标题", "タイトル"],
  note: ["note", "筆記", "笔记", "メモ"],
  url: ["url", "網址", "网址"],
  tags: ["tags", "標籤", "标签", "タグ"],
  comment: ["comment", "留言", "评论", "コメント"],
  address: ["address", "地址"]
};
function jsonPlaces(d) {
  return d.features.map(ft => {
    const pr = ft.properties || {}, loc = pr.location || pr.Location || {};
    const url = pr.google_maps_url || pr["Google Maps URL"] || "";
    const g = ft.geometry && Array.isArray(ft.geometry.coordinates) ? ft.geometry.coordinates : null;
    const geo = loc["Geo Coordinates"] || {};
    let lat = g ? +g[1] : +geo.Latitude, lng = g ? +g[0] : +geo.Longitude;
    if (!(isFinite(lat) && isFinite(lng)) || (!lat && !lng)) { const c = coordsFromURL(url); lat = c ? c.lat : null; lng = c ? c.lng : null; }
    const name = loc.name || loc["Business Name"] || pr.name || pr.Title || loc.address || loc.Address || "";
    return { name: String(name).trim(), note: String(pr.Comment || pr.comment || "").trim(), url, key: placeKey(url), lat, lng, address: String(loc.address || loc.Address || pr.address || "").trim() };
  }).filter(x => x.name);
}
export function listsFromFiles(files) {
  const lists = [], jsonLists = [], index = new Map();
  for (const f of files) {
    if (/\.csv$/i.test(f.name)) {
      const rows = parseCSV(f.text); if (rows.length < 2) continue;
      const head = rows[0].map(h => h.trim().toLowerCase());
      const col = k => head.findIndex(h => COLS[k].includes(h));
      let iu = col("url");
      if (iu < 0) iu = rows[1] ? rows.slice(1).reduce((best, r) => best >= 0 ? best : r.findIndex(c => /^https?:\/\//.test(c.trim())), -1) : -1;
      if (iu < 0) continue;
      const it = Math.max(0, col("title")), io = col("note"), ic = col("comment"), ig = col("tags"), ia = col("address");
      const places = rows.slice(1).map(r => {
        const url = (r[iu] || "").trim();
        const note = [io >= 0 ? r[io] : "", ic >= 0 ? r[ic] : "", ig >= 0 && r[ig] ? "#" + r[ig] : ""].map(x => (x || "").trim()).filter(Boolean).join("\n");
        const c = coordsFromURL(url);
        return { name: ((r[it] || "").trim() || nameFromURL(url)), note, url, key: placeKey(url), lat: c ? c.lat : null, lng: c ? c.lng : null, address: ia >= 0 ? (r[ia] || "").trim() : "", approx: approxFromURL(url) };
      }).filter(x => (x.name || x.url) && (x.key || x.lat != null || /google\.[^/]+\/maps|maps\.google\./.test(x.url)));
      if (places.length) lists.push({ name: baseName(f.name), file: f.name, places });
    } else if (/\.json$/i.test(f.name)) {
      let d; try { d = JSON.parse(f.text); } catch (e) { continue; }
      if (!d || d.type !== "FeatureCollection" || !Array.isArray(d.features)) continue;
      const places = jsonPlaces(d);
      for (const p of places) if (p.key && p.lat != null && !index.has(p.key)) index.set(p.key, p);
      // 評論／Reviews 只拿來對座標，不當清單
      if (places.length && !/評論|评论|review/i.test(baseName(f.name))) jsonLists.push({ name: baseName(f.name), file: f.name, places });
    }
  }
  for (const l of lists) for (const p of l.places) {
    const j = p.lat == null && p.key && index.get(p.key);
    if (j) Object.assign(p, { lat: j.lat, lng: j.lng, address: j.address });
  }
  return lists.concat(jsonLists);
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
  if (/停車|parking/.test(s)) return "play";
  if (/買|購|伴手|商店|shop|store|market/.test(s)) return "buy";
  if (/吃|食|餐|飯|麵|咖啡|甜|酒吧|居酒屋|拉麵|燒肉|早午|宵夜|料理|鍋|燒烤|冰|飲|粉|小吃|酒|夜市|甜點|food|eat|restaurant|cafe|coffee|bar|dessert|bakery/.test(s)) return "eat";
  return "play";
}
export function guessVisited(name) {
  return /去過|吃過|已去|已吃|到此一遊|visited|been there|done/i.test(String(name));
}
