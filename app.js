"use strict";
// 東横イン空室チェック（Web 版）。
// 取得は Supabase Edge Function（supabase/functions/bookmonitor-toyoko）経由。
// 判定は app/Sources/BookMonitor/Availability.swift と同じ。

const API = "https://xzbogtrgdjrfdoralkgq.supabase.co/functions/v1/bookmonitor-toyoko";
const STORE_KEY = "bookmonitor.web.conditions.v1";
const PASS_KEY = "bookmonitor.web.passphrase";
/** サイトに負荷をかけないよう、リクエスト間に空ける時間 */
const REQUEST_INTERVAL_MS = 3000;
const MAX_HOTELS = 80;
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
    destinations: normalizeDestinations(c),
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

/**
 * 行き先（ホテル一覧を取る単位）。type は area（エリア）か prefecture（エリアに分かれていない県）。
 * pref は都道府県 id（以前の形式から読んだ area は不明なので null）
 */
function normalizeDestinations(c) {
  const list = Array.isArray(c.destinations) ? [...c.destinations] : [];
  // 以前の形式（エリアか都道府県を1つだけ持つ）
  if (Number.isInteger(c.area)) list.push({ type: "area", id: c.area });
  else if (Number.isInteger(c.prefecture)) list.push({ type: "prefecture", id: c.prefecture });
  const seen = new Set();
  return list
    .filter((d) => d && (d.type === "area" || d.type === "prefecture") && Number.isInteger(d.id))
    .map((d) => ({
      type: d.type,
      id: d.id,
      pref: d.type === "prefecture" ? d.id : Number.isInteger(d.pref) ? d.pref : null,
      name: d.type === "prefecture" ? `${PREFECTURES[d.id - 1]?.name ?? ""}すべて`
        : typeof d.name === "string" ? d.name.slice(0, 60) : "",
    }))
    .filter((d) => !seen.has(destKey(d)) && seen.add(destKey(d)))
    .slice(0, 10);
}

const destKey = (d) => `${d.type}:${d.id}`;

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
    li.querySelector(".act-copy").onclick = () => duplicateCondition(c);
    li.querySelector(".act-edit").onclick = () => openEditor(c);
    li.querySelector(".act-edit").disabled = busy;
    li.querySelector(".act-delete").onclick = () => removeCondition(c);
    li.querySelector(".act-delete").disabled = busy;
    li.querySelector(".act-share").onclick = () => share(c);

    const r = results.get(c.id);
    const close = li.querySelector(".act-close");
    close.hidden = !r || busy;
    close.onclick = () => {
      results.delete(c.id);
      render();
    };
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

/** 確認ダイアログ。OK なら true */
function confirmDialog(message, okLabel, { danger = false } = {}) {
  const d = $("confirmDialog");
  $("confirmMsg").textContent = message;
  $("confirmOk").textContent = okLabel;
  $("confirmOk").classList.toggle("danger", danger);
  d.returnValue = "";
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true });
  });
}

function showLink(url) {
  $("linkText").value = url;
  $("linkDialog").showModal();
  $("linkText").select();
}

/** 条件を複製して元の条件のすぐ下に置き、日程などを変えられるよう編集画面を開く */
function duplicateCondition(c) {
  const copy = { ...structuredClone(c), id: crypto.randomUUID() };
  conditions.splice(conditions.indexOf(c) + 1, 0, copy);
  saveConditions();
  render();
  openEditor(copy, "複製した条件を編集");
  // 複製するのはたいてい日程を変えるため
  $("fIn").focus();
  editor.keepInView = $("fIn");
}

async function removeCondition(c) {
  if (!(await confirmDialog(`「${c.name || c.hotels[0].name}」を削除しますか？`, "削除", { danger: true }))) return;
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
    if (e?.name !== "AbortError") showLink(url);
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
  // 行き先は種類と id だけで比べる（Mac 版のリンクはエリアの都道府県・名前が空で、編集・保存すると補われるため）
  const key = (x) => JSON.stringify({ ...x, id: "", destinations: x.destinations.map(destKey) });
  if (!conditions.some((x) => key(x) === key(c))) {
    conditions.unshift(c);
    saveConditions();
  }
  notice(`共有リンクの条件「${c.name || c.hotels[0].name}」を追加しました。`);
}

// MARK: - 追加・編集

const editor = {
  editingId: null,
  /** 選んだ行き先（エリア）。hotels はそのエリアのホテル（読み込み中は null） */
  dests: [],
  /** 行き先に含まれないホテル（以前に URL から追加した条件など） */
  extraHotels: [],
  selected: new Set(),
  /** ホテル一覧が上に読み込まれても画面に残しておく入力欄（複製直後のチェックイン日）。画面をスクロールしたら外す */
  keepInView: null,
  areasByPref: null,
  /** 一覧に出している都道府県 */
  pref: null,
};

function setupEditor() {
  for (const type of ["wheel", "touchmove"]) {
    $("editor").addEventListener(type, () => (editor.keepInView = null), { passive: true });
  }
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

  pref.onchange = () => showAreas(Number(pref.value) || null);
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

/** 都道府県のエリアをチェックボックスで出す（選んだエリアは都道府県を切り替えても残る） */
async function showAreas(prefId) {
  editor.pref = prefId;
  const ul = $("areaList");
  ul.replaceChildren();
  ul.hidden = true;
  if (!prefId) {
    $("areaMsg").textContent = "";
    return;
  }
  $("areaMsg").textContent = "エリアを読み込んでいます…";
  let areas;
  try {
    areas = (await ensureAreas())[prefId] ?? [];
  } catch (e) {
    $("areaMsg").textContent = `エリアを読み込めませんでした: ${e.message}`;
    return;
  }
  if (editor.pref !== prefId) return;
  $("areaMsg").textContent = "";
  // 先頭は都道府県全体（エリアに分かれていない県はこれだけ）
  const prefName = `${PREFECTURES[prefId - 1].name}すべて`;
  const options = [
    { type: "prefecture", id: prefId, pref: prefId, name: prefName },
    ...areas.map((a) => ({ type: "area", id: a.id, pref: prefId, name: a.name })),
  ];
  for (const d of options) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = editor.dests.some((x) => destKey(x) === destKey(d));
    box.onchange = () => (box.checked ? addDest(d) : removeDest(d));
    label.append(box, document.createTextNode(d.name));
    li.append(label);
    ul.append(li);
  }
  ul.hidden = false;
}

async function addDest(d) {
  if (editor.dests.some((x) => destKey(x) === destKey(d))) return;
  const dest = { ...d, hotels: null, error: null };
  editor.dests.push(dest);
  showHotels();
  await loadDestHotels(dest, true);
}

function removeDest(d) {
  const dest = editor.dests.find((x) => destKey(x) === destKey(d));
  if (!dest) return;
  editor.dests = editor.dests.filter((x) => x !== dest);
  const stillListed = new Set(allHotels().map((h) => h.code));
  for (const h of dest.hotels ?? []) if (!stillListed.has(h.code)) editor.selected.delete(h.code);
  showHotels();
  if (editor.pref) syncAreaChecks();
}

function syncAreaChecks() {
  // チップの「×」で外したときに、エリアのチェックも外す
  showAreas(editor.pref);
}

/** 行き先のホテル一覧を読む。selectAll なら全軒を選んだ状態にする */
async function loadDestHotels(dest, selectAll) {
  try {
    const params = dest.type === "area" ? { area: dest.id } : { prefecture: dest.id };
    const res = await api({ action: "hotels", ...params, ...condParams(formCond()) });
    dest.hotels = res.hotels;
    if (res.name && dest.type === "area") dest.name = res.name;
    if (selectAll) for (const h of res.hotels) editor.selected.add(h.code);
  } catch (e) {
    dest.hotels = [];
    dest.error = e.message;
  }
  if (editor.dests.includes(dest)) showHotels();
}

/** 一覧に出ているホテル（行き先の順、重複なし） */
function allHotels() {
  const seen = new Set();
  const list = [];
  for (const h of [...editor.dests.flatMap((d) => d.hotels ?? []), ...editor.extraHotels]) {
    if (!seen.has(h.code)) {
      seen.add(h.code);
      list.push(h);
    }
  }
  return list;
}

function showHotels() {
  // 選んだエリアのチップ
  const chips = $("destChips");
  chips.replaceChildren();
  for (const d of editor.dests) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = `${d.name || "エリア"} ×`;
    b.setAttribute("aria-label", `${d.name} を外す`);
    b.onclick = () => removeDest(d);
    chips.append(b);
  }
  chips.hidden = editor.dests.length === 0;

  // エリアごとにホテルを並べる
  const ul = $("hotelList");
  ul.replaceChildren();
  const shown = new Set();
  const groups = [
    ...editor.dests.map((d) => ({ title: d.name || "エリア", hotels: d.hotels, error: d.error })),
    { title: editor.dests.length ? "その他" : "", hotels: editor.extraHotels, error: null },
  ];
  for (const g of groups) {
    const hotels = (g.hotels ?? []).filter((h) => !shown.has(h.code));
    if (g.hotels && hotels.length === 0 && !g.error) continue;
    if (g.title) {
      const head = document.createElement("li");
      head.className = "groupHead";
      head.textContent = g.hotels === null ? `${g.title}（読み込み中…）`
        : g.error ? `${g.title}（読み込めませんでした: ${g.error}）` : `${g.title}（${hotels.length}軒）`;
      ul.append(head);
    }
    for (const h of hotels) {
      shown.add(h.code);
      const li = document.createElement("li");
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = editor.selected.has(h.code);
      box.onchange = () => {
        box.checked ? editor.selected.add(h.code) : editor.selected.delete(h.code);
        updateHotelCount();
      };
      label.append(box, document.createTextNode(h.name));
      li.append(label);
      ul.append(li);
    }
  }
  $("hotelBox").hidden = ul.childElementCount === 0;
  updateHotelCount();
  if (editor.keepInView && document.activeElement === editor.keepInView) editor.keepInView.scrollIntoView({ block: "center" });
}

function updateHotelCount() {
  const total = allHotels().length;
  const n = allHotels().filter((h) => editor.selected.has(h.code)).length;
  $("hotelMsg").textContent = total ? `${n} / ${total}軒を選択${n > MAX_HOTELS ? `（${MAX_HOTELS}軒まで）` : ""}` : "";
}

function setAll(on) {
  editor.selected = new Set(on ? allHotels().map((h) => h.code) : []);
  showHotels();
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

function openEditor(c, title) {
  editor.editingId = c?.id ?? null;
  editor.keepInView = null;
  $("editorTitle").textContent = title ?? (c ? "条件を編集" : "条件を追加");
  $("formError").hidden = true;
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

  // 編集時は、エリアのホテル一覧を読み直すまで保存済みのホテルを「その他」に出しておく
  editor.dests = (c?.destinations ?? []).map((d) => ({ ...d, hotels: null, error: null }));
  editor.extraHotels = [...(c?.hotels ?? [])];
  editor.selected = new Set((c?.hotels ?? []).map((h) => h.code));
  $("fPref").value = "";
  showAreas(null);
  showHotels();
  $("editor").showModal();
  if (c) restoreDestinations(c);
}

async function restoreDestinations(c) {
  const id = c.id;
  let areas = null;
  try {
    areas = await ensureAreas();
  } catch { /* 名前・都道府県が分からなくても、ホテルは読める */ }
  if (editor.editingId !== id) return;
  for (const d of editor.dests) {
    if (d.pref === null && areas) {
      d.pref = Number(Object.keys(areas).find((p) => areas[p].some((a) => a.id === d.id))) || null;
    }
    if (!d.name && d.pref && areas) d.name = areas[d.pref]?.find((a) => a.id === d.id)?.name ?? "";
  }
  const firstPref = editor.dests.find((d) => d.pref)?.pref;
  if (firstPref) {
    $("fPref").value = String(firstPref);
    showAreas(firstPref);
  }
  for (const d of [...editor.dests]) {
    await loadDestHotels(d, false);
    if (editor.editingId !== id) return;
  }
  // エリアの一覧に出たホテルは「その他」から外す
  const listed = new Set(editor.dests.flatMap((d) => d.hotels ?? []).map((h) => h.code));
  editor.extraHotels = editor.extraHotels.filter((h) => !listed.has(h.code));
  showHotels();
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
  if (editor.dests.some((d) => d.hotels === null)) return err("ホテルを読み込んでいます。少し待ってから保存してください");
  const hotels = allHotels().filter((h) => editor.selected.has(h.code));
  if (hotels.length === 0) return err("ホテルを1軒以上選んでください");
  if (hotels.length > MAX_HOTELS) return err(`ホテルは${MAX_HOTELS}軒までにしてください`);
  const max = Number($("fMax").value);
  if (!Number.isInteger(max) || max < 0) return err("上限価格は0以上の整数で入力してください");

  const destName = editor.dests.map((d) => d.name).filter(Boolean).join(" / ");
  const c = normalize({
    id: editor.editingId ?? crypto.randomUUID(),
    name: $("fName").value.trim() || (hotels.length === 1 ? hotels[0].name : destName),
    destinations: editor.dests.map(({ type, id, pref, name }) => ({ type, id, pref, name })),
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
