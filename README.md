# xns ECS 跟随节点

Surge 模块：经代理策略组请求 [NovaXNS](https://xns.one) 的 Global ECS API，让「ECS 默认覆盖地址」跟随当前主力节点的出口网段。

配合 xns 覆盖模式「只覆盖非中国大陆列表域名」使用：

- 中国大陆列表内的域名：不覆盖，由主动 ECS 使用本机真实出口（DoH 需直连 xns）。
- 列表外的海外域名：使用默认覆盖地址，即节点出口网段，不暴露家庭网段。

## 安装

Surge →「模块」→「从 URL 安装模块」：

```
https://raw.githubusercontent.com/Soulleslie/xns-ecs-sync/main/surge/xns-ecs-follow.sgmodule
```

安装后编辑参数：

| 参数 | 说明 |
|---|---|
| `api` | xns 控制台「实验性功能 → ECS 默认地址更新 API」里的 **Global ECS API**（`https://ecs-api.xns.one/<ID>/global/update`）。不要填 ChinaFetch API。地址含账号凭证，勿公开。 |
| `policy` | 请求所走的策略组，默认 `Proxy`。 |
| `interval_minutes` | 定时同步间隔，可选 5、10、15、20、30，默认 10。 |

xns 后台需要：覆盖模式选「只覆盖非中国大陆列表域名」，并开启「启用 ECS 地址更新 API」。

## 工作方式

1. Surge 启动时和每隔 `interval_minutes` 分钟，经 `policy` 访问双栈的 `https://www.cloudflare.com/cdn-cgi/trace`，查询节点出口 IP 和地区。
2. 出口在中国大陆、地区未知或查询失败时跳过，不调用 API，避免节点失效回落直连时写入家庭网段；出口是 IPv6 时也跳过并提醒（见下文）。
3. 检查通过后经同一策略调用 Global ECS API。API 写入的网段与出口不一致时提示。
4. 本机上次写入的网段被其他设备改写时，下次运行自动恢复并提醒。
5. 面板显示当前 ECS 网段、节点出口和上次结果，点击刷新立即同步。

只调用 Global API，不调用 ChinaFetch API。

### 双栈节点

API 在双栈 CDN 上。经代理访问时 Surge 只把域名交给节点，由节点自己选 IPv4 还是 IPv6。节点用 IPv6 访问时，API 会写入 IPv6 地址，xns 随后对海外域名返回 HTTP 500。

因此节点服务器需要设为 IPv4 优先，例如：

- Xray：直连出站 `sockopt.domainStrategy` 设为 `UseIPv4v6`，或 `UseIP` 加 `happyEyeballs`（`prioritizeIPv6: false`）；
- sing-box：直连出站 `domain_resolver.strategy`（旧版 `domain_strategy`）设为 `prefer_ipv4`。

模块每次调用前都会检查：节点访问双栈网站走的是 IPv6，就跳过这次同步，在面板和通知里提醒，不会写入 IPv6。

## 注意

- 不要同时使用直连调用 API 的同步任务，否则会把家庭网段写回去。
- 多台设备都启用且主力节点不同时，会轮流改写默认覆盖地址，建议只在一台设备上启用。

旧版「xns ECS 自动同步」（直连同步本机出口）已停用，历史版本见提交记录。
