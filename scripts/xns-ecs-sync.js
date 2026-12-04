/*
 * xns-ecs-sync
 * Surge 启动、网络切换和定时触发时，直连请求 NovaXNS 的 ECS 默认地址更新 API，
 * 让 ECS 默认覆盖地址跟随当前网络出口。面板自动刷新只显示上次结果，手动刷新立即同步。
 *
 * 参数（模块 argument）：api=<Global ECS API 地址>&trigger=<start|event|cron|panel>
 * API 只支持 GET，3 分钟内只能更新一次，返回 {"ok":true,"updated":true|false,"msg":"...","ip":"x.x.x.0"}。
 */

var STORE_KEY = "xns_ecs_sync_state";
var API_PATTERN = /^https:\/\/ecs-api\.xns\.one\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/update$/;
var REQUEST_TIMEOUT = 15; // Surge 的 $httpClient timeout 单位是秒
var HTTP_RETRY = 3; // 网络错误、5xx、429、非 JSON 响应最多尝试 3 次（含首次）
var HTTP_RETRY_DELAY_MS = 1500;
var SETTLE_DELAY_MS = { event: 3000, start: 2000, cron: 0, panel: 0 }; // 等网络就绪
var MAX_LIMIT_WAIT_S = 300; // 被限流时最多等待多久再重试一次

var isPanel = typeof $input !== "undefined" && $input && $input.purpose === "panel";
var isAutoPanel = isPanel && typeof $trigger !== "undefined" && $trigger === "auto-interval";

/* ---------- 工具 ---------- */

function readArgs() {
  var out = {};
  if (typeof $argument !== "string") return out;
  var arg = $argument.trim();
  if (/^(["'])[\s\S]*\1$/.test(arg)) arg = arg.slice(1, -1).trim(); // 去掉外层引号
  if (/^https:\/\//.test(arg)) return { api: arg }; // 整串直接填了地址
  arg.split("&").forEach(function (part) {
    var i = part.indexOf("=");
    if (i <= 0) return;
    var v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) {}
    out[part.slice(0, i).trim()] = v;
  });
  return out;
}

// 日志和面板中隐藏 API 地址里的账号 ID
function maskApi(url) {
  return String(url).replace(/(ecs-api\.xns\.one\/)([A-Za-z0-9_-]{3})[A-Za-z0-9_-]*/, "$1$2***");
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function pad(n) { return (n < 10 ? "0" : "") + n; }
function fmtTime(ts) {
  if (!ts) return "—";
  var d = new Date(ts);
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function primaryInterface() {
  try {
    return ($network.v4 && $network.v4.primaryInterface) || ($network.v6 && $network.v6.primaryInterface) || "";
  } catch (e) {
    return "";
  }
}

function networkLabel() {
  var iface = primaryInterface();
  try {
    if ($network.wifi && $network.wifi.ssid) return "Wi-Fi " + $network.wifi.ssid;
  } catch (e) {}
  if (iface.indexOf("pdp_ip") === 0) return "📶 蜂窝网络";
  return iface ? "本机网络（" + iface + "）" : "未知网络";
}

function loadState() {
  try { return JSON.parse($persistentStore.read(STORE_KEY) || "{}") || {}; } catch (e) { return {}; }
}
function saveState(s) { $persistentStore.write(JSON.stringify(s), STORE_KEY); }

function notify(subtitle, body) {
  $notification.post("xns ECS 自动同步", subtitle, body || "");
}

/* ---------- 请求 ---------- */

function describeError(error) {
  var text = error === null || error === undefined ? "" :
    typeof error === "object" ? String(error.message || error.error || "") : String(error);
  text = text.trim();
  return text && text !== "null" ? text : "网络请求失败（超时 / 握手失败 / 被拦截）";
}

function requestOnce(api) {
  return new Promise(function (resolve) {
    $httpClient.get(
      { url: api, policy: "DIRECT", timeout: REQUEST_TIMEOUT, headers: { "Cache-Control": "no-cache" } },
      function (error, response, body) {
        if (error) return resolve({ error: describeError(error) });
        var json = null;
        try { json = JSON.parse(body); } catch (e) {}
        resolve({ status: response && (response.status || response.statusCode), json: json, body: body });
      }
    );
  });
}

function retryable(r) {
  if (r.error) return true;
  if (r.status === 429 || r.status >= 500) return true;
  return r.status === 200 && !r.json; // 200 但不是 JSON（例如被 CDN 替换的页面）
}

async function request(api) {
  var r;
  for (var attempt = 1; attempt <= HTTP_RETRY; attempt++) {
    r = await requestOnce(api);
    r.attempts = attempt;
    if (!retryable(r)) break;
    if (attempt < HTTP_RETRY) await sleep(HTTP_RETRY_DELAY_MS * attempt);
  }
  return r;
}

// kind: updated / unchanged / limited / failed
function classify(r) {
  var tries = r.attempts > 1 ? "（已尝试 " + r.attempts + " 次）" : "";
  if (r.error) return { kind: "failed", msg: r.error + tries };
  var j = r.json;
  if (r.status !== 200 || !j) {
    return { kind: "failed", msg: "HTTP " + r.status + "：" + String(r.body || "").replace(/\s+/g, " ").slice(0, 60) + tries };
  }
  var msg = String(j.msg || "");
  if (j.ok && j.updated) return { kind: "updated", ip: j.ip, msg: msg };
  if (j.ok && /unchanged/i.test(msg)) return { kind: "unchanged", ip: j.ip, msg: msg };
  var m = msg.match(/try again after\s*(\d+)\s*m/i);
  if (m) return { kind: "limited", wait: Number(m[1]) * 60, msg: msg };
  return { kind: "failed", msg: (msg || "未知响应") + tries };
}

/* ---------- 面板 ---------- */

var STATUS = {
  updated: "✅ 已更新", unchanged: "✅ 未变化", limited: "⏳ 等待限流结束",
  failed: "❌ 同步失败", offline: "⏸ 无网络，已跳过"
};

function panel(state, note) {
  var lines = [];
  lines.push("ECS 网段：" + (state.ip ? state.ip + "/24" : "尚未同步"));
  if (state.lastKind) lines.push("上次同步：" + (STATUS[state.lastKind] || state.lastKind) + " · " + fmtTime(state.lastTime));
  if (state.net) lines.push("网络：" + state.net);
  if (state.changedTime) lines.push("上次变化：" + fmtTime(state.changedTime) + (state.prevIp ? "（原 " + state.prevIp + "）" : ""));
  if (state.lastKind === "failed" && state.lastMsg) lines.push(state.lastMsg);
  if (note) lines.push(note);
  var ok = state.lastKind !== "failed";
  // 标题带状态图标；面板不设 icon，避免 Mac 上占用卡片空间
  return { title: "xns ECS " + (ok ? "✅" : "❌"), content: lines.join("\n") || "点击刷新立即同步" };
}

/* ---------- 主流程 ---------- */

async function main() {
  var args = readArgs();
  var api = args.api || "";
  var trigger = isPanel ? "panel" : (args.trigger || "event");
  var state = loadState();

  if (isAutoPanel) return panel(state, "自动刷新只显示上次结果，点击刷新立即同步");

  if (!API_PATTERN.test(api)) {
    var msg = "模块参数 api 未填写或格式不对";
    if (!isPanel) notify("参数错误", msg);
    return isPanel ? { title: "xns ECS ❌", content: msg } : null;
  }

  if (!isPanel && !primaryInterface()) {
    console.log("xns ECS 自动同步[" + trigger + "]：当前无网络，跳过");
    return null;
  }

  // 已有实例在等限流结束并会重试，本次无需重复等待
  if (!isPanel && state.pendingUntil && state.pendingUntil > Date.now()) {
    console.log("xns ECS 自动同步[" + trigger + "]：已有等待中的重试，跳过");
    return null;
  }

  if (SETTLE_DELAY_MS[trigger]) await sleep(SETTLE_DELAY_MS[trigger]);

  var result = classify(await request(api));

  if (result.kind === "limited" && !isPanel) {
    var wait = Math.min((result.wait || 180) + 10, MAX_LIMIT_WAIT_S);
    state = loadState();
    state.pendingUntil = Date.now() + wait * 1000;
    saveState(state);
    console.log("xns ECS 自动同步[" + trigger + "]：被限流，" + wait + " 秒后重试");
    await sleep(wait * 1000);
    result = classify(await request(api));
  }

  state = loadState(); // 等待期间可能有其他实例写入
  delete state.pendingUntil;
  var prevKind = state.lastKind;
  if ((result.kind === "updated" || result.kind === "unchanged") && result.ip) {
    if (state.ip !== result.ip) {
      if (state.ip) state.prevIp = state.ip;
      state.changedTime = Date.now();
    }
    state.ip = result.ip;
  }
  state.lastKind = result.kind;
  state.lastMsg = result.msg;
  state.lastTime = Date.now();
  state.net = networkLabel();
  saveState(state);

  console.log("xns ECS 自动同步[" + trigger + "]（" + maskApi(api) + "）：" + result.kind + " " +
    (result.ip || "") + " " + result.msg + " [" + state.net + "]");

  if (!isPanel) {
    if (result.kind === "updated") notify("ECS 已更新为 " + result.ip + "/24", state.net);
    // 连续失败只通知一次，避免频繁切网时刷屏
    else if (result.kind === "failed" && prevKind !== "failed") notify("同步失败", result.msg);
  }
  return isPanel ? panel(state) : null;
}

main()
  .then(function (r) { r ? $done(r) : $done(); })
  .catch(function (e) {
    console.log("xns ECS 自动同步异常：" + e);
    isPanel ? $done({ title: "xns ECS ❌", content: "脚本异常：" + e }) : $done();
  });
