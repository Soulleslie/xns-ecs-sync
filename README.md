# xns-ecs-sync

NovaXNS 的 ECS 默认地址自动同步 Surge 模块。

## 用途

在 Surge 里用 NovaXNS 做 DoH、并让 DoH 查询走代理时，NovaXNS 看到的是代理节点的 IP。在控制台把「覆盖 EDNS Client Subnet (ECS) 模式」设为「只覆盖中国大陆列表域名」并填写本地网段，可以让大陆域名按本地运营商调度 CDN。

本模块在 Surge 启动和网络切换时，**直连**请求 NovaXNS 的「ECS 默认地址更新 API」，让这个网段自动跟随当前网络（家里宽带、手机流量、出差），DoH 查询本身仍可走代理。

## 前提

1. NovaXNS 控制台 → 实验性功能：
   - 「覆盖 EDNS Client Subnet (ECS) 模式」选非「不覆盖」的模式，例如「只覆盖中国大陆列表域名」；
   - 打开「启用 ECS 地址更新 API」，复制显示的 Global ECS API 地址。
2. Surge iOS 5.22.0+ / Mac 6.9.0+（`engine-started` 事件；更早的版本只在网络切换时同步）。

## 安装

在 Surge 中「模块 → 从 URL 安装模块」，填入：

```
https://raw.githubusercontent.com/Soulleslie/xns-ecs-sync/main/surge/xns-ecs-sync.sgmodule
```

然后「编辑参数」，把 `api` 填为上面复制的地址。

**该地址含账号凭证，请勿公开分享，也不要提交到任何仓库。** 参数只保存在本机 Surge 中。

## 行为

| 触发 | 动作 |
|---|---|
| Surge 启动完成 | 同步一次 |
| 网络切换 | 等待 3 秒后同步一次；被限流时等限流结束再试一次 |
| 面板自动刷新（10 分钟） | 只显示上次结果，不发请求 |
| 面板手动点击刷新 | 立即同步 |

- 请求指定 `DIRECT` 策略，模块另加 `DOMAIN,ecs-api.xns.one,DIRECT` 兜底。
- API 只支持 GET，3 分钟内只能更新一次。
- 仅在 ECS 地址被更新或同步失败时发通知；地址没变或被限流时不打扰。
- 日志中的 API 地址会隐藏账号 ID。

## 注意

ECS 默认地址是**账号级**的：多台设备共用一个账号时，以最后一次同步为准。

## 版本固定

模块中的脚本地址指向固定提交，脚本更新不会自动改变已安装模块的行为。修改脚本后，需要把模块中三处 `script-path` 更新为新提交的地址。
