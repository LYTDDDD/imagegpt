# GPT-Image-2 婚纱照批量生成工作室

一个本地运行的 GPT-Image-2 API 前端 + 反向代理，支持文生图、多图参考生成、批量图生图。

## 功能

- **文生图** — 纯文本生成图像
- **多图参考** — 上传多张参考图，prompt 中用「图1/图2」指代
- **批量图生图** — 多张合照 + 单张参考图，自动批量处理
- 支持 1K/2K/4K/6K 分辨率
- 失败自动重试、可随时停止
- API Key 本地存储，不上传

## 启动

```bash
npm install
node proxy.cjs
```

打开 http://localhost:5502/studio.html

## 文件说明

| 文件 | 作用 |
|---|---|
| `studio.html` | 工作室主界面（文生图 + 多图参考 + 批量图生图） |
| `dalle.html` | 单张生成 UI（兼容旧版） |
| `batch_wedding.html` | 婚纱照批量生成 UI（v1） |
| `proxy.cjs` | 本地反向代理 + 静态文件服务（端口 5502） |
| `generate_wedding.cjs` | 命令行批量生成脚本 |
| `cf-worker-proxy.mjs` | Cloudflare Workers 部署版代理（可选） |

## 关键技术

- HTTP/2 + PING 保活，绕过本地代理 40 秒空闲超时
- `/v1/images/edits` 端点 + `images` 参数格式，支持多图
- 原图直传，不压缩，保留细节

## API 端点

- `POST /v1/images/generations` — 文生图
- `POST /v1/images/edits` — 图生图（支持多图参考）

## License

MIT
