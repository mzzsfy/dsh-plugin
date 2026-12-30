# 账号自定义地址

## 背景

余额查询可能经过反代/中转站，请求地址与官方默认不同。账号的「API 地址」按是否带路径区分两种语义；自定义端点的「请求 URL」始终是完整地址。

## 场景

- **Given** 预设平台账号的地址只写域名，如 `https://www.kkhub.com/`、`www.kkhub.com`、`https://www.kkhub.com`；**When** 发起查询；**Then** 以该域名替换默认主机，接口路径仍使用平台定义（如 `/user/balance`）。
- **Given** 省略协议（如 `www.kkhub.com`）；**When** 保存账号；**Then** 按 `https://` 归一后落盘；其他协议按 URL 解析校验拒绝。
- **Given** 预设平台账号的地址带路径，如 `https://www.kkhub.com/api/user/self`；**When** 发起查询；**Then** 原样作为完整请求地址，不再拼接平台路径。
- **Given** 地址带查询串；**When** 发起查询；**Then** 同样视为完整请求地址。
- **Given** 平台使用平台默认地址（未填写覆盖）；**When** 发起查询；**Then** 按默认基址拼接平台路径，默认基址自身带路径（如 Kimi 的 `/coding`）不触发完整覆盖语义。
- **Given** Command Code 账号填写带路径的地址；**When** 查询四步控制面接口；**Then** 路径仍作为控制面根地址拼接各接口，不按完整请求地址处理。
- **Given** 自定义端点填写省略协议的地址；**Then** 按 `https://` 归一，地址即完整请求 URL。

## 验证入口

`npm test` 的 `custom-url.test.mjs`。
