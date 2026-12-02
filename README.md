# Eridanus Live2D

[Eridanus](https://github.com/avilliai/Eridanus) 的独立 Live2D 桌面宠物与副驾驶客户端（Electron + Cubism 4 + PIXI），支持打包为独立 `.exe`，直接通过网络鉴权接入已部署在本地或公网的 `Eridanus :5007` 服务，无需在客户端本机部署完整 Python 后端。

## 核心特性

- **公网 `:5007` 鉴权接入**：支持 **WebUI 账号 + 密码**（`POST /api/login`）与 **Live2D 独立口令**（`POST /live2dchat/auth`），Token 自动注入 HTTP / WebSocket 请求头与会话 Cookie。
- **内置纯 JS `.wpk` / `.lpk` 解包器**：支持拖放或面板导入 Live2DViewerEX 模型包（兼容 `STM_1_0` 与 `STD2_0`），自动解密 `.bin3` 资源、推断 `EyeBlink`/`LipSync` 参数组、保留 `HitAreas` 与 `KeyTrigger`。
- **100% 桌面语音与口型同步**：无手势限制自动播放 Web Audio，完整调用服务端 Breeze-TTS / GPT-SoVITS 并驱动模型口型；支持屏蔽原模型自带语音/台词。
- **上下文共享与原图/跨设备下载**：通过 `/api/ws` 走与 WebUI Chat 相同的通道（服务端映射至 `master id`，与 QQ 共享对话身份；JM 等原图免除混淆；历史面板点击图片或文件可经 `/api/chat/file` 跨设备保存至本机）。
- **本机屏幕感知副驾驶**：在客户端本机抓取屏幕缩略图与当前活动窗口信息随消息发送给远端 Eridanus（支持聊天附带、一键观察 `👀` 与主动观察节流）。
- **桌面交互细节**：WebGL Alpha 像素级鼠标穿透、滚轮缩放自动调整窗口防裁切、`Idle` 无缝循环、右键菜单与系统托盘。

## 开发与打包 `.exe`

```bash
npm install
npm start       # 本地启动调试
npm run build   # 打包 Windows x64 便携版 .exe 至 dist/
```

## 服务端配合要求

请使用支持远程鉴权及跨端副驾驶的 Eridanus 服务端（`web/server_new.py`、`run/live2d/webchat.py`、`framework_common/framework_util/DualBotManager.py`、`run/core_reply/main.py` 已兼容 Bearer / Query token、远程屏幕图片透传以及 `/api/chat/file` 跨设备下载）。
