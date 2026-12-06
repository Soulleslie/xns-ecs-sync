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
| `api_ipv4` | `ecs-api.xns.one` 所在 CDN 的任一 IPv4 地址，默认 `156.146.56.170`。失效时，模块访问 API 会失败，并经代理查出该域名当前的 IPv4，写进面板和通知，照着替换即可。 |

xns 后台需要：覆盖模式选「只覆盖非中国大陆列表域名」，并开启「启用 ECS 地址更新 API」。

## 工作方式

1. Surge 启动时和每隔 `interval_minutes` 分钟，经 `policy` 访问 `https://1.1.1.1/cdn-cgi/trace` 查询出口 IPv4 和地区。
2. 出口在中国大陆、地区未知、查询失败或不是 IPv4 时跳过，不调用 API，避免节点失效回落直连时写入家庭网段。
3. 检查通过后经同一策略调用 Global ECS API。API 写入的网段与出口不一致时提示。
4. 本机上次写入的网段被其他设备改写时，下次运行自动恢复并提醒。
5. 面板显示当前 ECS 网段、节点出口和上次结果，点击刷新立即同步。

只调用 Global API，不调用 ChinaFetch API。

### 双栈节点

API 在双栈 CDN 上。经代理访问时 Surge 默认只把域名交给节点，双栈节点会优先用 IPv6 连接，API 就会写入 IPv6 地址，xns 随后对海外域名返回 HTTP 500。模块因此：

- 在 `[Host]` 把 `ecs-api.xns.one` 映射到 `api_ipv4`；
- 开启 `[General] use-local-host-item-for-proxy = true`，让 Surge 把这个 IPv4 交给节点。

该选项只影响 `[Host]` 中映射到固定 IP 的域名，映射到 `server:` 的条目不受影响。

`[Host]` 只能写固定 IP，脚本无法在运行时修改，所以 `api_ipv4` 需要手动维护；失效时脚本会给出新地址。

## 注意

- 不要同时使用直连调用 API 的同步任务，否则会把家庭网段写回去。
- 多台设备都启用且主力节点不同时，会轮流改写默认覆盖地址，建议只在一台设备上启用。

旧版「xns ECS 自动同步」（直连同步本机出口）已停用，历史版本见提交记录。
