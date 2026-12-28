# 安装 RoomCircuit 社区服务

社区服务独立运行，监听 `127.0.0.1:11465`。公网访问需要同机 HTTPS 反向代理。游戏中继、代理和证书由各自的部署流程管理。

1. 在构建机准备 Python 3.8+、Node.js 24 和 npm。在仓库根目录运行下列命令。已有 npm 缓存时可追加 `--offline`。

   ```sh
   python3 deploy/community/package.py roomcircuit-community.tar.gz
   ```

2. 将压缩包送到运行 systemd 的 Linux 服务器。服务器需要 Node.js 24、`useradd`、`flock` 和 `systemd-analyze`。使用 `sha256sum roomcircuit-community.tar.gz` 和构建机输出比对，然后在空目录解压。服务器无需 npm。

3. 单独为游戏中继启用 `ROOMCIRCUIT_WEB_BIND=127.0.0.1` 和 `ROOMCIRCUIT_WEB_PORT=11464`。用 `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'` 生成一次共享密钥，保密保存。将相同值写入游戏中继和社区配置的 `ROOMCIRCUIT_COMMUNITY_KEY`。不要向公网转发中继的社区数据接口。

4. 以 root 在解压目录运行以下命令。将示例网址换成实际 HTTPS 站点地址，末尾不加斜杠。输入上一步保存的密钥。如果中继配置了 `ROOMCIRCUIT_WEB_ORIGIN`，安装前也要导出相同的值。

   ```bash
   export SWITCH_ONLINE_NODE=/opt/node-v24.22.2-linux-x64/bin/node
   export ROOMCIRCUIT_ORIGIN=https://community.example.org
   read -rsp 'Shared key: ' ROOMCIRCUIT_COMMUNITY_KEY
   export ROOMCIRCUIT_COMMUNITY_KEY
   bash deploy/community/install-systemd.sh
   unset ROOMCIRCUIT_COMMUNITY_KEY
   ```

   首次安装会创建 `/etc/roomcircuit-community/community.env`，仅 root 可读写。已有配置时始终使用文件里的值。每行写一个 `NAME=value`，无需引号。可选设置包括 `WEB_PUSH_SUBJECT=mailto:ops@example.org` 和 `ROOMCIRCUIT_TRANSLATE_URL=http://127.0.0.1:5108/translate`。只在已运行本地翻译服务时启用后者。

5. 运行 `curl -fsS http://127.0.0.1:11465/healthz`。返回的 `ok` 表示社区服务可用，`relay` 表示已连接游戏中继。将站点的 HTTP 和 WebSocket 请求转发至社区端口，并保留原始 Host。代理需要自行设置真实客户端 IP。

6. 升级前备份 `/etc/roomcircuit-community/community.env` 和 `/var/lib/roomcircuit-community`。备份数据库时使用 SQLite 在线备份，或先停止社区服务。解压新包并重新运行第 4 步的安装脚本。启动失败时安装器会恢复原服务和版本指针。手动回退时，进入安装输出中的上一版本目录，使用相同的 Node 路径重新执行 `bash deploy/community/install-systemd.sh`。版本回退保留当前数据库和配置。
