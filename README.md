# Open Canvas Studio

Open Canvas Studio 是一个从零实现的节点式多媒体画布。项目采用 MIT 许可证，可以用于商业项目、托管服务和二次开发，但接入的模型、素材与第三方服务仍需遵守各自条款。

## 当前能力

- 无限画布平移与缩放
- AI 文本、AI 图像、AI 视频、图片、视频、音频、注释、智能拼图和图转视频节点
- 节点拖拽、端口连线、边选择、框选、多选组拖动、对齐分布、复制粘贴、撤销重做和小地图
- 多画布页面、可复用工作流、按依赖批量运行
- AI 生图尺寸、质量和 1-8 张批量结果配置（实际上限由所接模型决定）
- 图片放大、背景移除、视频压缩、音频提取和封面帧
- 图片中心裁剪、旋转、镜像、亮度、对比度与饱和度调整
- 素材收藏/标签/重命名、JSON 与 1×/2×/4× PNG 导出、服务端项目同步与 IndexedDB 离线缓存
- SQLite 持久化会话与异步任务、进度、刷新/服务重启续接和 FFmpeg 进程取消
- 自动版本历史与一键恢复
- 项目修订号与并发冲突副本保护，避免多设备互相覆盖
- 带有效期、可撤销的项目只读分享链接，并限制为项目实际引用素材
- API Key 服务端加密、供应商连通性测试、登录保护和安全响应头
- 设置面板系统诊断、受控任务工作池和队列过载保护
- Docker、Nginx、systemd 与域名 HTTPS 部署示例

## 运行

首次运行安装独立依赖：

```bash
./setup.sh
./start.sh
```

然后访问 `http://127.0.0.1:8788/`。

## Docker 与域名部署

```bash
cp .env.example .env
# 编辑 .env，设置足够长的 OCS_ADMIN_PASSWORD
docker compose up -d --build
```

容器只映射到服务器本机 `127.0.0.1:8788`。使用 `nginx.example.conf` 配置域名反向代理，再通过 Certbot 配置 HTTPS。`data/` 目录包含上传素材、项目、历史版本、加密供应商配置与密钥文件，需要纳入备份且禁止公开下载目录列表。

生产环境至少设置：

```bash
OCS_ADMIN_PASSWORD='使用足够长的独立密码'
OCS_HOST=127.0.0.1
OCS_PORT=8788
OCS_MAX_CONCURRENT_JOBS=2
OCS_MAX_PENDING_JOBS=50
OCS_ALLOW_SYNC_TOOLS=0
```

第三方模型通过“设置”面板接入官方开放 API。会员网页账号、Cookie 和未公开接口不会被读取或转用。

## 备份与维护

创建包含 SQLite、素材、项目、历史版本和加密密钥的一致备份：

```bash
venv/bin/python maintenance.py backup --output ./backups
venv/bin/python maintenance.py verify
venv/bin/python maintenance.py audit
venv/bin/python maintenance.py prune-jobs --days 30
```

备份包权限自动设置为 `600`。恢复时先停止服务，将压缩包内 `open-canvas-studio-data/` 的内容恢复到 `OCS_DATA_DIR`，确认 `.secret` 与 `providers.enc` 同时恢复，再启动服务并运行 `maintenance.py verify`。

健康检查地址为 `/api/health`，会同时验证 SQLite 和数据目录可写状态。登录后的 `/api/system` 与设置面板会显示数据库、FFmpeg、背景移除、任务并发和磁盘状态。公网部署必须由 Nginx/Caddy 终止 HTTPS；应用会根据 `X-Forwarded-Proto: https` 设置安全 Cookie 和 HSTS。

## Clean-room 边界

本项目不包含 AI CanvasPro 的源代码、素材、品牌、授权校验或付费功能实现。后续相似能力均通过独立设计与公开 API 文档实现。
