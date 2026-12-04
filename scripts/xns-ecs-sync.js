/*
 * xns-ecs-sync
 * Surge 启动和网络切换时，直连请求 NovaXNS 的 ECS 默认地址更新 API，
 * 让 ECS 默认覆盖地址跟随当前网络出口。面板显示最近一次结果，手动刷新会立即同步。
 *
 * 参数（模块 arguments）：api=<Global ECS API 地址>
 * API 只支持 GET，3 分钟内只能更新一次，返回 {"ok":true,"updated":true|false,"msg":"...","ip":"x.x.x.0"}。
 */

var STORE_KEY = "xns_ecs_sync_last";
var API_PATTERN = /^https:\/\/ecs-api\.xns\.one\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/update$/;
var EVENT_DELAY_MS = 3000; // 网络切换后等待网络就绪
var MAX_WAIT_SECONDS = 300; // 被限流时最多等待多久再重试

var isPanel = typeof $input !== "undefined" && $input && $input.purpose === "panel";
var isAutoPanel = isPanel && typeof $trigger !== "undefined" && $trigger === "auto-interval";

function readArgs() {
  var out = {};
  if (typeof $argument !== "string") return out;
  $argument.split("&").forEach(function (part) {
    var i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

// 日志和通知里隐藏 API 地址中的账号 ID
function maskApi(url) {
  return String(url).replace(/(ecs-api\.xns\.one\/)([A-Za-z0-9_-]{3})[A-Za-z0-9_-]*/, "$1$2***");
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function networkLabel() {
  try {
    if (typeof $network === "undefined" || !$network) return "未知网络";
    if ($network.wifi && $network.wifi.ssid) return "Wi-Fi " + $network.wifi.ssid;
    var iface = ($network.v4 && $network.v4.primaryInterface) || "";
    if (iface.indexOf("pdp_ip") === 0) return "蜂窝网络";
    return iface ? iface : "未知网络";
  } catch (e) {
    return "未知网络";
  }
}

function now() {
  var d = new Date();
  var p = function (n) { return (n < 10 ? "0" : "") + n; };
  return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function request(api) {
  return new Promise(function (resolve) {
    $httpClient.get(
      { url: api, policy: "DIRECT", timeout: 15, headers: { "Cache-Control": "no-cache" } },
      function (error, response, body) {
        if (error) return resolve({ error: String(error) });
        var status = response && response.status;
        var json = null;
        try { json = JSON.parse(body); } catch (e) {}
        resolve({ status: status, json: json });
      }
    );
  });
}

// 返回 {kind, ip, msg}；kind: updated / unchanged / limited / failed
function classify(res) {
  if (res.error) return { kind: "failed", msg: "请求失败：" + res.error };
  var j = res.json;
  if (res.status !== 200 || !j) return { kind: "failed", msg: "HTTP " + res.status };
  var msg = String(j.msg || "");
  if (j.ok && j.updated) return { kind: "updated", ip: j.ip, msg: msg };
  if (j.ok && /unchanged/i.test(msg)) return { kind: "unchanged", ip: j.ip, msg: msg };
  var m = msg.match(/try again after\s*(\d+)\s*m/i);
  if (m) return { kind: "limited", wait: Number(m[1]) * 60, msg: msg };
  return { kind: "failed", msg: msg || "未知响应" };
}

function loadLast() {
  try { return JSON.parse($persistentStore.read(STORE_KEY) || "null"); } catch (e) { return null; }
}

function saveLast(rec) {
  $persistentStore.write(JSON.stringify(rec), STORE_KEY);
}

var LABEL = { updated: "已更新", unchanged: "未变化", limited: "稍后再试", failed: "失败" };

function panelResult(rec) {
  if (!rec) return { title: "xns ECS", content: "尚无记录，点击刷新立即同步", icon: "network", "icon-color": "#8E8E93" };
  var lines = [];
  lines.push("ECS 网段：" + (rec.ip ? rec.ip + "/24" : "—"));
  lines.push("状态：" + (LABEL[rec.kind] || rec.kind) + " · " + rec.time);
  lines.push("网络：" + rec.net);
  if (rec.kind === "failed" || rec.kind === "limited") lines.push(rec.msg);
  var color = rec.kind === "failed" ? "#FF3B30" : rec.kind === "limited" ? "#FF9500" : "#34C759";
  return { title: "xns ECS", content: lines.join("\n"), icon: "network", "icon-color": color };
}

async function main() {
  var args = readArgs();
  var api = args.api || "";

  if (isAutoPanel) return panelResult(loadLast());

  if (!API_PATTERN.test(api)) {
    var bad = { kind: "failed", msg: "模块参数 api 未填写或格式不对", time: now(), net: networkLabel() };
    if (!isPanel) $notification.post("xns ECS 同步", "参数错误", bad.msg);
    return isPanel ? panelResult(bad) : null;
  }

  if (!isPanel) await sleep(EVENT_DELAY_MS);

  var result = classify(await request(api));

  // 事件触发时被限流：等限流结束后再试一次，保证最终同步的是当前网络
  if (result.kind === "limited" && !isPanel) {
    var wait = Math.min((result.wait || 180) + 10, MAX_WAIT_SECONDS);
    console.log("xns ECS 同步：被限流，" + wait + " 秒后重试");
    await sleep(wait * 1000);
    result = classify(await request(api));
  }

  var last = loadLast();
  var rec = {
    kind: result.kind,
    ip: result.ip || (last && last.ip) || "",
    msg: result.msg,
    time: now(),
    net: networkLabel()
  };
  saveLast(rec);
  console.log("xns ECS 同步（" + maskApi(api) + "）：" + rec.kind + " " + (rec.ip || "") + " " + rec.msg + " [" + rec.net + "]");

  if (!isPanel) {
    if (rec.kind === "updated") $notification.post("xns ECS 同步", "ECS 已更新为 " + rec.ip + "/24", rec.net);
    else if (rec.kind === "failed") $notification.post("xns ECS 同步", "同步失败", rec.msg);
  }
  return isPanel ? panelResult(rec) : null;
}

main()
  .then(function (r) { r ? $done(r) : $done(); })
  .catch(function (e) {
    console.log("xns ECS 同步异常：" + e);
    isPanel ? $done({ title: "xns ECS", content: "脚本异常：" + e, icon: "network", "icon-color": "#FF3B30" }) : $done();
  });
