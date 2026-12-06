/*
 * xns ECS 跟随节点
 * 通过代理策略组请求 NovaXNS 的 Global ECS API，让「ECS 默认覆盖地址」跟随当前主力节点的出口网段。
 * 配合 xns 覆盖模式「只覆盖非中国大陆列表域名」：海外域名用节点网段，国内列表域名仍用主动 ECS（本机真实出口）。
 *
 * 参数（模块 argument）：api=<Global ECS API>&policy=<策略组名>&trigger=<start|cron|panel>
 * 只调用 Global API，不调用 ChinaFetch API。
 * 保护：调用前先经同一策略查出口 IP，出口在中国大陆（节点全挂回落直连等）或查不到时不调用，避免把家庭网段写回去。
 * API 只支持 GET，3 分钟内只能更新一次，返回 {"ok":true,"updated":true|false,"msg":"...","ip":"x.x.x.0"}。
 */

var STORE_KEY = "xns_ecs_follow_state";
var API_PATTERN = /^https:\/\/ecs-api\.xns\.one\/[A-Za-z0-9_-]+\/global\/update$/;
// 用域名访问（双栈），让节点按自己的 IPv4/IPv6 偏好出站，和随后请求 API 时的出口保持一致。
// 节点优先 IPv6 时 API 会写入 IPv6 地址，xns 会因此对海外域名返回 500，必须跳过。
var TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
var TIMEOUT = 15; // 秒
var NOTIFY_GAP_MS = 60 * 60 * 1000; // 同类通知至少间隔 1 小时

var isPanel = typeof $input !== "undefined" && $input && $input.purpose === "panel";
var isAutoPanel = isPanel && typeof $trigger !== "undefined" && $trigger === "auto-interval";

function readArgs() {
  var out = {};
  if (typeof $argument !== "string") return out;
  var arg = $argument.trim();
  if (/^(["'])[\s\S]*\1$/.test(arg)) arg = arg.slice(1, -1).trim();
  arg.split("&").forEach(function (part) {
    var i = part.indexOf("=");
    if (i <= 0) return;
    var v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) {}
    out[part.slice(0, i).trim()] = v;
  });
  return out;
}

function maskApi(url) {
  return String(url).replace(/(ecs-api\.xns\.one\/)([A-Za-z0-9_-]{3})[A-Za-z0-9_-]*/, "$1$2***");
}
function net24(ip) {
  var m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip || "");
  return m ? m[1] + ".0" : "";
}
function pad(n) { return (n < 10 ? "0" : "") + n; }
function fmtTime(ts) {
  if (!ts) return "—";
  var d = new Date(ts);
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
function loadState() {
  try { return JSON.parse($persistentStore.read(STORE_KEY) || "{}") || {}; } catch (e) { return {}; }
}
function saveState(s) { $persistentStore.write(JSON.stringify(s), STORE_KEY); }

function notifyOnce(state, key, subtitle, body) {
  var k = "notified_" + key;
  if (state[k] && Date.now() - state[k] < NOTIFY_GAP_MS) return;
  state[k] = Date.now();
  $notification.post("xns ECS 跟随节点", subtitle, body || "");
}

function get(url, policy) {
  return new Promise(function (resolve) {
    $httpClient.get(
      { url: url, policy: policy, timeout: TIMEOUT, headers: { "Cache-Control": "no-cache" } },
      function (error, response, body) {
        if (error) return resolve({ error: String((error && (error.message || error.error)) || error || "请求失败") });
        resolve({ status: response && (response.status || response.statusCode), body: body || "" });
      }
    );
  });
}

// 经指定策略查出口 IPv4 和所在地区
async function exitInfo(policy) {
  var r = await get(TRACE_URL, policy);
  if (r.error) return { error: "查询出口失败：" + r.error };
  var ip = (/^ip=(.+)$/m.exec(r.body) || [])[1];
  var loc = (/^loc=(.+)$/m.exec(r.body) || [])[1];
  ip = (ip || "").trim();
  if (ip.indexOf(":") >= 0) return { error: "节点经 IPv6 出站（" + ip.split(":").slice(0, 2).join(":") + ":…），API 会写入 IPv6 导致 xns 海外解析失败，已跳过。请让节点优先 IPv4 出站" , v6: true };
  if (!net24(ip)) return { error: "出口不是 IPv4：" + (ip || "无") };
  return { ip: ip, loc: (loc || "").trim() };
}

async function callApi(api, policy) {
  var r = await get(api, policy);
  if (r.error) return { kind: "failed", msg: r.error };
  var j = null;
  try { j = JSON.parse(r.body); } catch (e) {}
  if (r.status !== 200 || !j) return { kind: "failed", msg: "HTTP " + r.status + "：" + r.body.replace(/\s+/g, " ").slice(0, 60) };
  var msg = String(j.msg || "");
  if (j.ok && j.updated) return { kind: "updated", ip: j.ip, msg: msg };
  if (j.ok) return { kind: "unchanged", ip: j.ip, msg: msg };
  if (/try again after/i.test(msg)) return { kind: "limited", msg: msg };
  return { kind: "failed", msg: msg || "未知响应" };
}

var STATUS = {
  updated: "✅ 已更新", unchanged: "✅ 未变化", limited: "⏳ 限流中，下次再试",
  failed: "❌ 失败", skipped: "⏸ 已跳过", mismatch: "⚠️ 网段不一致"
};

function panel(state, note) {
  var lines = [];
  lines.push("ECS 网段：" + (state.ip ? state.ip + "/24" : "尚未同步"));
  if (state.exit) lines.push("节点出口：" + state.exit + (state.loc ? "（" + state.loc + "）" : ""));
  if (state.lastKind) lines.push("上次：" + (STATUS[state.lastKind] || state.lastKind) + " · " + fmtTime(state.lastTime));
  if (state.lastKind && state.lastKind !== "updated" && state.lastKind !== "unchanged" && state.lastMsg) lines.push(state.lastMsg);
  if (note) lines.push(note);
  var bad = state.lastKind === "failed" || state.lastKind === "mismatch";
  return { title: "xns ECS 跟随节点 " + (bad ? "❌" : "✅"), content: lines.join("\n") };
}

async function main() {
  var args = readArgs();
  var api = args.api || "";
  var policy = args.policy || "Proxy";
  var trigger = isPanel ? "panel" : (args.trigger || "cron");
  var dry = args.dry === "1";
  var state = loadState();

  if (isAutoPanel) return panel(state, "点击刷新立即同步");

  if (!dry && !API_PATTERN.test(api)) {
    var m = "模块参数 api 未填写，或不是 Global ECS API 地址";
    if (!isPanel) notifyOnce(state, "arg", "参数错误", m), saveState(state);
    return isPanel ? { title: "xns ECS 跟随节点 ❌", content: m } : null;
  }

  var ex = await exitInfo(policy);
  state = loadState();
  state.lastTime = Date.now();

  var result;
  if (ex.error) {
    delete state.exit;
    delete state.loc;
    result = { kind: ex.v6 ? "mismatch" : "skipped", msg: ex.error };
  } else {
    state.exit = net24(ex.ip) + "/24";
    state.loc = ex.loc;
    if (!ex.loc || ex.loc === "CN") {
      // 出口在中国大陆：节点不可用回落直连，或策略组选了直连。不能调用，否则会写入家庭网段
      result = { kind: "skipped", msg: "出口在中国大陆或地区未知（" + (ex.loc || "?") + "），未调用 API" };
    } else if (dry) {
      result = { kind: "skipped", msg: "试运行：出口检查通过，未调用 API" };
    } else {
      result = await callApi(api, policy);
      if ((result.kind === "updated" || result.kind === "unchanged") && result.ip && String(result.ip).indexOf(":") >= 0) {
        result = { kind: "mismatch", ip: result.ip, msg: "API 写入了 IPv6 地址，xns 海外解析会失败，请立即在 xns 后台改回 IPv4 网段" };
      } else if ((result.kind === "updated" || result.kind === "unchanged") && result.ip && result.ip !== net24(ex.ip)) {
        // API 看到的出口和查询到的不一致（例如 API 走了 IPv6 或不同链路）
        result = { kind: "mismatch", ip: result.ip, msg: "API 写入 " + result.ip + "，节点出口为 " + net24(ex.ip) };
      }
    }
  }

  var prevIp = state.ip;
  if (result.ip) state.ip = result.ip;
  state.lastKind = result.kind;
  state.lastMsg = result.msg;

  console.log("xns ECS 跟随节点[" + trigger + "]（" + maskApi(api) + "，策略 " + policy + "）：" +
    result.kind + " " + (result.ip || "") + " " + (result.msg || "") + " 出口 " + (state.exit || "?") + " " + (state.loc || ""));

  if (!isPanel) {
    if (result.kind === "updated" && prevIp === result.ip) {
      // 本机上次写入的就是这个网段，API 却报告「已更新」：说明期间被其他设备或旧同步任务改写过
      notifyOnce(state, "overwritten", "ECS 曾被改写，已恢复为 " + result.ip + "/24", "请检查其他设备上是否还有旧的直连同步任务");
    } else if (result.kind === "updated") {
      notifyOnce(state, "updated_" + result.ip, "ECS 已跟随节点更新为 " + result.ip + "/24", "出口地区：" + state.loc);
    } else if (result.kind === "failed" || result.kind === "mismatch") {
      notifyOnce(state, result.kind, STATUS[result.kind], result.msg);
    }
  }
  saveState(state);
  return isPanel ? panel(state) : null;
}

main()
  .then(function (r) { r ? $done(r) : $done(); })
  .catch(function (e) {
    console.log("xns ECS 跟随节点异常：" + e);
    isPanel ? $done({ title: "xns ECS 跟随节点 ❌", content: "脚本异常：" + e }) : $done();
  });
