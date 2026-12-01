"use strict";
// 東横イン空室チェック（Web 版）。
// 取得は Supabase Edge Function（supabase/functions/bookmonitor-toyoko）経由。
// 判定は app/Sources/BookMonitor/Availability.swift と同じ。

const API = "https://xzbogtrgdjrfdoralkgq.supabase.co/functions/v1/bookmonitor-toyoko";
const STORE_KEY = "bookmonitor.web.conditions.v1";
const PASS_KEY = "bookmonitor.web.passphrase";
/** サイトに負荷をかけないよう、リクエスト間に空ける時間 */
const REQUEST_INTERVAL_MS = 3000;
const MAX_HOTELS = 50;
/** 1泊あたりの上限価格の初期値（円） */
const DEFAULT_MAX_PRICE = 11000;
/** 出張では使えないプラン（判定から除外する） */
const RESTRICTED_PLAN_KEYWORDS = ["学割", "受験生"];

const PREFECTURES = (() => {
  const regions = [
    ["北海道", ["北海道"]],
    ["東北", ["青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県"]],
    ["関東", ["茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県"]],
    ["中部", ["新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県"]],
    ["近畿", ["三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県"]],
    ["中国・四国", ["鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県"]],
    ["九州・沖縄", ["福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県"]],
  ];
  const list = [];
  for (const [region, names] of regions) for (const name of names) list.push({ id: list.length + 1, name, region });
  return list;
})();

const $ = (id) => document.getElementById(id);
const yen = (n) => n.toLocaleString("ja-JP");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// MARK: - 日付（すべて JST の yyyy-MM-dd）

function todayJST() {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function nightsOf(c) {
  const a = Date.parse(c.checkin + "T00:00:00Z");
  const b = Date.parse(c.checkout + "T00:00:00Z");
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.round((b - a) / 86400_000)) : 1;
}

function displayDate(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const w = "日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}(${w})`;
}

const SMOKING_LABEL = { all: "禁煙・喫煙どちらでも", smoking: "喫煙のみ", noSmoking: "禁煙のみ" };

function summary(c) {
  return `${displayDate(c.checkin)}〜${displayDate(c.checkout)}（${nightsOf(c)}泊）  ${c.people}名 ${c.rooms}室  ${SMOKING_LABEL[c.smoking] ?? c.smoking}`;
}

// MARK: - 保存（このブラウザの localStorage）

function loadConditions() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]");
    return Array.isArray(list) ? list.map(normalize).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function saveConditions() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(conditions));
  } catch {
    // 保存できない環境（プライベートブラウズなど）では、開いている間だけ使える
  }
}

function getPass() {
  try {
    return localStorage.getItem(PASS_KEY) ?? "";
  } catch {
    return sessionPass;
  }
}

let sessionPass = "";
function setPass(v) {
  sessionPass = v;
  try {
    localStorage.setItem(PASS_KEY, v);
  } catch { /* 開いている間だけ使う */ }
}

/** 保存データ・共有リンクから読んだ条件を検証してそろえる */
function normalize(c) {
  if (!c || typeof c !== "object") return null;
  const date = /^\d{4}-\d{2}-\d{2}$/;
  if (!date.test(c.checkin) || !date.test(c.checkout) || c.checkout <= c.checkin) return null;
  const hotels = (Array.isArray(c.hotels) ? c.hotels : [])
    .filter((h) => h && /^[0-9A-Za-z]{1,10}$/.test(h.code) && typeof h.name === "string")
    .slice(0, MAX_HOTELS)
    .map((h) => ({ code: h.code, name: h.name.slice(0, 100) }));
  if (hotels.length === 0) return null;
  const int = (v, def, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : def);
  return {
    id: typeof c.id === "string" ? c.id : crypto.randomUUID(),
    name: typeof c.name === "string" ? c.name.slice(0, 60) : "",
    area: Number.isInteger(c.area) ? c.area : null,
    prefecture: Number.isInteger(c.prefecture) ? c.prefecture : null,
    checkin: c.checkin,
    checkout: c.checkout,
    people: int(c.people, 1, 1, 9),
    rooms: int(c.rooms, 1, 1, 9),
    smoking: ["all", "smoking", "noSmoking"].includes(c.smoking) ? c.smoking : "all",
    hotels,
    roomTypes: (Array.isArray(c.roomTypes) ? c.roomTypes : []).filter((s) => typeof s === "string" && s.trim()).slice(0, 10),
    maxPricePerNight: int(c.maxPricePerNight, DEFAULT_MAX_PRICE, 0, 10_000_000),
    useMembershipPrice: c.useMembershipPrice === true,
  };
}

// MARK: - 共有リンク（#c=<base64url の JSON>）

function encodeShare(c) {
  const { id: _id, ...rest } = c;
  const bytes = new TextEncoder().encode(JSON.stringify(rest));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeShare(s) {
  try {
    const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    const c = normalize({ ...JSON.parse(json), id: undefined });
    return c;
  } catch {
    return null;
  }
}

// MARK: - API

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(params) {
  for (;;) {
    let res;
    try {
      res = await fetch(`${API}?${new URLSearchParams(params)}`, { headers: { "x-passphrase": getPass() } });
    } catch {
      throw new ApiError(0, "通信できませんでした。ネットワークを確認してください");
    }
    let body = {};
    try {
      body = await res.json();
    } catch { /* 下でまとめて扱う */ }
    if (res.status === 401) {
      // 合言葉を聞いてやり直す
      if (!(await askPass())) throw new ApiError(401, "合言葉が必要です");
      continue;
    }
    if (!res.ok) throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
    return body;
  }
}

function condParams(c) {
  return { start: c.checkin, end: c.checkout, people: c.people, room: c.rooms, smoking: c.smoking };
}

function roomPlanURL(code, c) {
  const q = new URLSearchParams({
    hotel: code,
    people: c.people,
    room: c.rooms,
    smoking: c.smoking,
    start: c.checkin,
    end: c.checkout,
  });
  return `https://www.toyoko-inn.com/search/result/room_plan/?${q}`;
}

let passResolve = null;
function askPass() {
  return new Promise((resolve) => {
    passResolve = resolve;
    // すでに合言葉を入れていれば、それが違っていた（または変わった）
    $("passMsg").textContent = getPass()
      ? "合言葉が違います。もう一度入力してください。"
      : "このページを使うには合言葉が必要です。";
    $("pass").value = "";
    $("passDialog").showModal();
  });
}

// MARK: - 判定（Availability.swift と同じ）

const nfkc = (s) => s.normalize("NFKC");

/**
 * @returns {{kind: "vacant"|"full"|"other"|"over"|"maintenance"|"error", text: string}}
 */
function evaluate(offers, roomTypes, nights, limit, useMembershipPrice) {
  const usable = offers.filter((o) => !RESTRICTED_PLAN_KEYWORDS.some((k) => o.planName.includes(k)));
  if (usable.length === 0) return { kind: "full", text: "満室" };
  const types = roomTypes.map(nfkc);
  const typed = types.length === 0 ? usable : usable.filter((o) => types.some((t) => nfkc(o.roomType).includes(t)));
  if (typed.length === 0) {
    const others = [...new Set(usable.map((o) => o.roomType))].sort();
    return { kind: "other", text: `指定タイプは満室（空き: ${others.join(", ")}）` };
  }
  const perNight = (o) => Math.floor((useMembershipPrice ? o.membershipPrice : o.generalPrice) / nights);
  const affordable = limit > 0 ? typed.filter((o) => perNight(o) <= limit) : typed;
  if (affordable.length === 0) {
    const min = Math.min(...typed.map(perNight));
    return { kind: "over", text: `上限超え（1泊 ${yen(min)}円〜 / 上限 ${yen(limit)}円）` };
  }
  // 部屋タイプごとに最安価格と残室数をまとめる
  const best = new Map();
  for (const o of affordable) {
    const p = perNight(o);
    const b = best.get(o.roomType);
    best.set(o.roomType, { price: Math.min(b?.price ?? p, p), rooms: Math.max(b?.rooms ?? 0, o.vacantRooms) });
  }
  const kind = useMembershipPrice ? "会員価格" : "一般価格";
  const lines = [...best.entries()].sort((a, b) => a[1].price - b[1].price)
    .map(([t, v]) => `${t}: 1泊 ${yen(v.price)}円〜（${kind}）残り${v.rooms}室`);
  return { kind: "vacant", text: lines.join(" / ") };
}

/** 条件のホテルを全軒チェックし、1軒ずつ onResult に渡す */
async function check(c, onResult) {
  const nights = nightsOf(c);
  const limit = c.maxPricePerNight;
  const { prices } = await api({ action: "prices", codes: c.hotels.map((h) => h.code).join(","), ...condParams(c) });
  for (const hotel of c.hotels) {
    const st = prices[hotel.code];
    let status;
    // lowestPrice は学割などを除いた一般価格の最安値（宿泊期間の合計）
    const hotelPerNight = st ? Math.floor(st.lowestPrice / nights) : 0;
    if (!st) status = { kind: "error", text: "結果なし" };
    else if (st.underMaintenance) status = { kind: "maintenance", text: "メンテナンス中" };
    else if (!st.vacant) status = { kind: "full", text: "満室" };
    else if (c.roomTypes.length === 0 && !(limit > 0 && c.useMembershipPrice && hotelPerNight > limit)) {
      // 部屋タイプ指定なし・一般価格で判定できる場合は、追加のリクエストなしで判定する
      status = limit > 0 && hotelPerNight > limit
        ? { kind: "over", text: `上限超え（1泊 ${yen(hotelPerNight)}円〜 / 上限 ${yen(limit)}円）` }
        : { kind: "vacant", text: `空室あり（1泊 ${yen(hotelPerNight)}円〜）` };
    } else {
      await sleep(REQUEST_INTERVAL_MS);
      try {
        const { offers } = await api({ action: "rooms", code: hotel.code, ...condParams(c) });
        status = evaluate(offers, c.roomTypes, nights, limit, c.useMembershipPrice);
      } catch (e) {
        status = { kind: "error", text: `取得エラー: ${e.message}` };
      }
    }
    onResult(hotel, status);
  }
}

// MARK: - 一覧

let conditions = loadConditions();
/** 条件 id → 最新の結果（メモリ上だけ） */
const results = new Map();
let checkingId = null;

function render() {
  const list = $("list");
  list.replaceChildren();
  $("empty").hidden = conditions.length > 0;
  const today = todayJST();
  for (const c of conditions) {
    const li = $("cardTpl").content.firstElementChild.cloneNode(true);
    li.dataset.id = c.id;
    li.querySelector(".name").textContent = c.name || c.hotels[0].name;
    li.querySelector(".summary").textContent = summary(c);
    const sub = [c.hotels.length === 1 ? c.hotels[0].name : `${c.hotels.length}軒`];
    if (c.roomTypes.length) sub.push(`部屋タイプ: ${c.roomTypes.join(", ")}`);
    sub.push(c.maxPricePerNight > 0 ? `上限 1泊 ${yen(c.maxPricePerNight)}円` : "上限なし");
    if (c.useMembershipPrice) sub.push("会員価格");
    li.querySelector(".sub").textContent = sub.join(" ・ ");
    li.querySelector(".stale").hidden = c.checkin >= today;

    const btn = li.querySelector(".act-check");
    const busy = checkingId === c.id;
    btn.disabled = checkingId !== null;
    btn.querySelector(".spinner").hidden = !busy;
    btn.querySelector(".label").textContent = busy ? "チェック中…" : "この条件で今すぐチェック";
    btn.onclick = () => runCheck(c.id);
    li.querySelector(".act-edit").onclick = () => openEditor(c);
    li.querySelector(".act-edit").disabled = busy;
    li.querySelector(".act-delete").onclick = () => removeCondition(c);
    li.querySelector(".act-delete").disabled = busy;
    li.querySelector(".act-share").onclick = () => share(c);

    const r = results.get(c.id);
    if (r) {
      li.querySelector(".checked").textContent = r.error
        ? `${r.time} 取得エラー: ${r.error}`
        : `${r.time} 時点${busy ? "（チェック中）" : ""}`;
      const ul = li.querySelector(".results");
      for (const { hotel, status } of r.hotels) ul.append(resultItem(hotel, status, c));
    }
    list.append(li);
  }
}

function resultItem(hotel, status, c) {
  const li = document.createElement("li");
  const cls = { vacant: "vacant", other: "partial", over: "partial", error: "error" }[status.kind];
  li.className = "result" + (cls ? ` ${cls}` : "");
  const a = document.createElement("a");
  a.href = roomPlanURL(hotel.code, c);
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = hotel.name;
  const s = document.createElement("span");
  s.className = "status";
  s.textContent = status.text;
  li.append(a, s);
  return li;
}

async function runCheck(id) {
  const c = conditions.find((x) => x.id === id);
  if (!c || checkingId) return;
  checkingId = id;
  const time = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const r = { time, hotels: [], error: null };
  results.set(id, r);
  render();
  try {
    await check(c, (hotel, status) => {
      r.hotels.push({ hotel, status });
      render();
    });
  } catch (e) {
    r.error = e.message;
  } finally {
    checkingId = null;
    render();
  }
}

function removeCondition(c) {
  if (!confirm(`「${c.name || c.hotels[0].name}」を削除しますか？`)) return;
  conditions = conditions.filter((x) => x.id !== c.id);
  results.delete(c.id);
  saveConditions();
  render();
}

async function share(c) {
  const url = `${location.origin}${location.pathname}#c=${encodeShare(c)}`;
  try {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      await navigator.share({ title: c.name || c.hotels[0].name, url });
      return;
    }
    await navigator.clipboard.writeText(url);
    notice("この条件のリンクをコピーしました。開くと、その人のブラウザに同じ条件が追加されます。");
  } catch (e) {
    if (e?.name !== "AbortError") prompt("この条件のリンク", url);
  }
}

function notice(text) {
  const n = $("notice");
  n.textContent = text;
  n.hidden = false;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => (n.hidden = true), 6000);
}

/** 共有リンクから開いたら、その条件を追加する */
function importFromHash() {
  const m = location.hash.match(/^#c=([A-Za-z0-9_-]+)$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const c = decodeShare(m[1]);
  if (!c) {
    notice("共有リンクの条件を読み取れませんでした。");
    return;
  }
  const key = (x) => JSON.stringify({ ...x, id: "" });
  if (!conditions.some((x) => key(x) === key(c))) {
    conditions.unshift(c);
    saveConditions();
  }
  notice(`共有リンクの条件「${c.name || c.hotels[0].name}」を追加しました。`);
}

// MARK: - 追加・編集

const editor = {
  editingId: null,
  tab: "area",
  /** 選べるホテル（エリアの一覧、または URL のホテル） */
  hotels: [],
  selected: new Set(),
  /** 行き先 */
  area: null,
  prefecture: null,
  destName: "",
  areasByPref: null,
  loadSeq: 0,
};

function setupEditor() {
  const pref = $("fPref");
  let group = null;
  for (const p of PREFECTURES) {
    if (!group || group.label !== p.region) {
      group = document.createElement("optgroup");
      group.label = p.region;
      pref.append(group);
    }
    group.append(new Option(p.name, p.id));
  }
  for (const id of ["fPeople", "fRooms"]) for (let i = 1; i <= 9; i++) $(id).append(new Option(String(i), i));

  for (const t of document.querySelectorAll(".tab")) t.onclick = () => setTab(t.dataset.tab);
  pref.onchange = onPrefChange;
  $("fArea").onchange = () => {
    editor.area = Number($("fArea").value) || null;
    editor.prefecture = null;
    loadHotels();
  };
  $("fUrlLoad").onclick = loadFromURL;
  $("fIn").onchange = () => {
    // チェックインを変えたら泊数を保ってチェックアウトも移動する
    const n = Number($("nights").dataset.n) || 1;
    if ($("fIn").value) $("fOut").value = addDays($("fIn").value, n);
    updateNights();
  };
  $("fOut").onchange = updateNights;
  $("allOn").onclick = () => setAll(true);
  $("allOff").onclick = () => setAll(false);
  $("cancel").onclick = () => $("editor").close();
  $("form").onsubmit = onSave;

  $("passForm").onsubmit = () => {
    setPass($("pass").value);
    passResolve?.(true);
    passResolve = null;
  };
  $("passDialog").oncancel = () => {
    passResolve?.(false);
    passResolve = null;
  };
}

function setTab(tab) {
  editor.tab = tab;
  for (const t of document.querySelectorAll(".tab")) t.setAttribute("aria-selected", String(t.dataset.tab === tab));
  for (const p of document.querySelectorAll("[data-pane]")) p.hidden = p.dataset.pane !== tab;
}

function updateNights() {
  const c = { checkin: $("fIn").value, checkout: $("fOut").value };
  const ok = c.checkin && c.checkout && c.checkout > c.checkin;
  const n = ok ? nightsOf(c) : 0;
  if (ok) $("nights").dataset.n = n;
  $("nights").textContent = ok ? `${n}泊` : "チェックアウトはチェックインより後の日にしてください";
  $("fOut").min = c.checkin ? addDays(c.checkin, 1) : "";
}

async function ensureAreas() {
  if (editor.areasByPref) return editor.areasByPref;
  const { areas } = await api({ action: "areas" });
  editor.areasByPref = areas;
  return areas;
}

async function onPrefChange() {
  const prefId = Number($("fPref").value) || null;
  const sel = $("fArea");
  sel.replaceChildren();
  sel.disabled = true;
  editor.area = null;
  editor.prefecture = null;
  showHotels([]);
  if (!prefId) return;
  $("hotelMsg").textContent = "エリアを読み込んでいます…";
  try {
    const areas = (await ensureAreas())[prefId] ?? [];
    if (areas.length === 0) {
      // エリアに分かれていない県は都道府県単位で探す
      sel.append(new Option("（県内すべて）", ""));
      editor.prefecture = prefId;
      await loadHotels();
    } else {
      sel.append(new Option("選んでください", ""));
      for (const a of areas) sel.append(new Option(a.name, a.id));
      sel.disabled = false;
      $("hotelMsg").textContent = "";
    }
  } catch (e) {
    $("hotelMsg").textContent = `エリアを読み込めませんでした: ${e.message}`;
  }
}

async function loadHotels(keepSelection = false) {
  if (!editor.area && !editor.prefecture) {
    showHotels([]);
    return;
  }
  const seq = ++editor.loadSeq;
  $("hotelMsg").textContent = "ホテルを読み込んでいます…";
  $("hotelBox").hidden = true;
  try {
    const params = editor.area ? { area: editor.area } : { prefecture: editor.prefecture };
    const res = await api({ action: "hotels", ...params, ...condParams(formCond()) });
    if (seq !== editor.loadSeq) return;
    editor.destName = res.name || PREFECTURES[editor.prefecture - 1]?.name || "";
    if (!keepSelection) editor.selected = new Set(res.hotels.map((h) => h.code));
    showHotels(res.hotels);
  } catch (e) {
    if (seq === editor.loadSeq) $("hotelMsg").textContent = `ホテルを読み込めませんでした: ${e.message}`;
  }
}

function showHotels(hotels) {
  editor.hotels = hotels;
  const ul = $("hotelList");
  ul.replaceChildren();
  for (const h of hotels) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = editor.selected.has(h.code);
    box.onchange = () => (box.checked ? editor.selected.add(h.code) : editor.selected.delete(h.code));
    label.append(box, document.createTextNode(h.name));
    li.append(label);
    ul.append(li);
  }
  $("hotelBox").hidden = hotels.length === 0;
  $("hotelMsg").textContent = hotels.length ? `${hotels.length}軒` : "";
}

function setAll(on) {
  editor.selected = new Set(on ? editor.hotels.map((h) => h.code) : []);
  showHotels(editor.hotels);
}

/** 公式サイトの検索結果 URL から行き先と宿泊条件を読む（ToyokoClient.parseSearchURL と同じ） */
async function loadFromURL() {
  let u;
  try {
    u = new URL($("fUrl").value.trim());
  } catch {
    $("hotelMsg").textContent = "URL を解釈できませんでした";
    return;
  }
  const q = u.searchParams;
  const start = q.get("start");
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    $("hotelMsg").textContent = "URL に宿泊日（start）がありません。公式サイトで日付を指定して検索した結果の URL を貼り付けてください";
    return;
  }
  const end = /^\d{4}-\d{2}-\d{2}$/.test(q.get("end") ?? "") ? q.get("end") : addDays(start, 1);
  $("fIn").value = start;
  $("fOut").value = end;
  $("fPeople").value = q.get("people") ?? "1";
  $("fRooms").value = q.get("room") ?? "1";
  $("fSmoking").value = ["all", "smoking", "noSmoking"].includes(q.get("smoking")) ? q.get("smoking") : "all";
  updateNights();

  const hotel = q.get("hotel");
  editor.area = Number(q.get("area")) || null;
  editor.prefecture = editor.area ? null : Number(q.get("prefecture")) || null;
  if (hotel) {
    editor.area = editor.prefecture = null;
    $("hotelMsg").textContent = "ホテルを読み込んでいます…";
    try {
      const h = await api({ action: "hotel", code: hotel, ...condParams(formCond()) });
      editor.destName = h.name;
      editor.selected = new Set([h.code]);
      showHotels([{ code: h.code, name: h.name }]);
    } catch (e) {
      $("hotelMsg").textContent = `ホテルを読み込めませんでした: ${e.message}`;
    }
  } else if (editor.area || editor.prefecture) {
    await loadHotels();
  } else {
    $("hotelMsg").textContent = "URL にエリア・都道府県・ホテルの指定がありません";
  }
}

function formCond() {
  const today = todayJST();
  const checkin = $("fIn").value || today;
  const checkout = $("fOut").value > checkin ? $("fOut").value : addDays(checkin, 1);
  return {
    checkin,
    checkout,
    people: Number($("fPeople").value) || 1,
    rooms: Number($("fRooms").value) || 1,
    smoking: $("fSmoking").value,
  };
}

function openEditor(c) {
  editor.editingId = c?.id ?? null;
  editor.loadSeq++;
  $("editorTitle").textContent = c ? "条件を編集" : "条件を追加";
  $("formError").hidden = true;
  $("fUrl").value = "";
  $("fName").value = c?.name ?? "";
  const today = todayJST();
  $("fIn").value = c?.checkin ?? today;
  $("fOut").value = c?.checkout ?? addDays(today, 1);
  $("nights").dataset.n = "1";
  updateNights();
  $("fPeople").value = String(c?.people ?? 1);
  $("fRooms").value = String(c?.rooms ?? 1);
  $("fSmoking").value = c?.smoking ?? "all";
  $("fTypes").value = (c?.roomTypes ?? []).join(", ");
  $("fMax").value = String(c?.maxPricePerNight ?? DEFAULT_MAX_PRICE);
  $("fMember").checked = c?.useMembershipPrice ?? false;

  editor.area = c?.area ?? null;
  editor.prefecture = c?.prefecture ?? null;
  editor.destName = "";
  editor.selected = new Set((c?.hotels ?? []).map((h) => h.code));
  $("fPref").value = "";
  $("fArea").replaceChildren();
  $("fArea").disabled = true;
  setTab(c && !c.area && !c.prefecture ? "url" : "area");
  showHotels(c?.hotels ?? []);
  $("editor").showModal();

  // 編集時はエリアのホテル一覧を読み直して、選び直せるようにする
  if (c && (c.area || c.prefecture)) restoreDestination(c);
}

async function restoreDestination(c) {
  try {
    const areas = await ensureAreas();
    const prefId = c.prefecture ?? Number(Object.keys(areas).find((p) => areas[p].some((a) => a.id === c.area)));
    if (!prefId) return;
    $("fPref").value = String(prefId);
    const sel = $("fArea");
    const list = areas[prefId] ?? [];
    sel.replaceChildren(...(list.length
      ? [new Option("選んでください", ""), ...list.map((a) => new Option(a.name, a.id))]
      : [new Option("（県内すべて）", "")]));
    sel.disabled = list.length === 0;
    sel.value = c.area ? String(c.area) : "";
    await loadHotels(true);
  } catch {
    // 読めなくても、保存済みのホテルのまま編集できる
  }
}

function onSave(ev) {
  ev.preventDefault();
  const err = (m) => {
    $("formError").textContent = m;
    $("formError").hidden = false;
  };
  const checkin = $("fIn").value;
  const checkout = $("fOut").value;
  if (!checkin || !checkout || checkout <= checkin) return err("宿泊日を確認してください");
  const hotels = editor.hotels.filter((h) => editor.selected.has(h.code));
  if (hotels.length === 0) return err("ホテルを1軒以上選んでください");
  if (hotels.length > MAX_HOTELS) return err(`ホテルは${MAX_HOTELS}軒までにしてください`);
  const max = Number($("fMax").value);
  if (!Number.isInteger(max) || max < 0) return err("上限価格は0以上の整数で入力してください");

  const c = normalize({
    id: editor.editingId ?? crypto.randomUUID(),
    name: $("fName").value.trim() || (hotels.length === 1 ? hotels[0].name : editor.destName),
    area: editor.area,
    prefecture: editor.area ? null : editor.prefecture,
    checkin,
    checkout,
    people: Number($("fPeople").value),
    rooms: Number($("fRooms").value),
    smoking: $("fSmoking").value,
    hotels,
    roomTypes: $("fTypes").value.split(/[,、，]/).map((s) => s.trim()).filter(Boolean),
    maxPricePerNight: max,
    useMembershipPrice: $("fMember").checked,
  });
  if (!c) return err("条件を保存できませんでした");
  const i = conditions.findIndex((x) => x.id === c.id);
  if (i >= 0) {
    conditions[i] = c;
    results.delete(c.id);
  } else conditions.unshift(c);
  saveConditions();
  $("editor").close();
  render();
}

// MARK: -

setupEditor();
$("add").onclick = () => openEditor(null);
importFromHash();
addEventListener("hashchange", () => {
  importFromHash();
  render();
});
render();
// 開いたときに合言葉を確かめる（必要なら、ここで一度だけ聞く）
api({ action: "ping" }).catch(() => {});
