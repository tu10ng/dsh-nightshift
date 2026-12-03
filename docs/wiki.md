# 团队 wiki（Wiki.js）

夜班的知识库存在每个人本机的 `~/.dsh/nightshift/knowledge/`，和团队共用的一个 Wiki.js 双向同步。大家都在 wiki 上看、编辑、看历史、改回旧版本，不用登录。wiki 部署在一台大家都能访问的机器上，和 DSH 开不开无关。

## 部署（Windows，不需要 Docker 或 WSL）

1. 装 Node.js 20 以上。
2. 从 [Wiki.js 的 Releases](https://github.com/requarks/wiki/releases) 下载 **2.5.x** 版本的 `wiki-js-windows.tar.gz`，解压到一个目录，比如 `D:\wiki`。3.x 需要 PostgreSQL 17，这里用 2.5 加 SQLite。
3. 在这个目录里新建 `config.yml`：

   ```yaml
   port: 3000
   bindIP: 0.0.0.0
   db:
     type: sqlite
     storage: D:/wiki/wiki.sqlite
   ssl:
     enabled: false
   logLevel: info
   offline: false
   ha: false
   dataPath: ./data
   ```

4. 在这个目录里运行 `node server`。第一次用浏览器打开 `http://<这台机器>:3000`，按向导建管理员账号。
5. 用管理员登录，在管理后台：
   - **语言**：下载并选用「中文」，语言代码 `zh`。
   - **用户组 → Guests**：权限勾上读写页面和查看历史（`read:pages`、`read:history`、`read:source`、`write:pages`、`manage:pages`），页面规则改成对全部路径允许。这样不登录也能编辑。
   - **API 访问**：打开 API，新建一个 key，权限选全部。
6. 防火墙放行 3000 端口。

之后每次开机运行一次 `node server` 就行，也可以把它注册成计划任务。

## 连接

每个人在夜班页 → 知识库 → 设置里填 wiki 地址（如 `http://192.168.1.10:3000`）和 API key，点「保存并测试」。第一次同步会把本机已有的条目推上去，再把 wiki 上别人的条目拉下来。

## 约定

- 一个条目对应 wiki 上的一页，页面路径就是条目路径；`常驻/` 下的页面是常驻规定，每一轮都会放进 Router 和 Worker 的上下文，合计不超过 8000 字。
- wiki 的首页（`home`）只在 wiki 上，不同步。
- 在 wiki 上新建页面就是新建条目，下次同步时各人本机都会拉到。
