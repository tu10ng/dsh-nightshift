## 代理环境下载、离线更新与管理台升级

- 管理端优先使用 GitHub CLI，继承现有代理设置；未安装 gh 时才使用 HTTPS fetch。增加超时、重试和错误提示。
- 不能连接 GitHub 时，可从其他电脑下载 update.nightshift，导入后校验签名，再确认升级。
- 管理程序、页面和业务服务一起升级和回退。首次从 0.7.0 / 0.7.1 管理台接入，需要一次性部署新版 Windows 启动器，请按 [迁移说明](https://github.com/tu10ng/dsh-nightshift/blob/v0.7.2/docs/updates.md) 保留旧版本和配置。
- 团队成员不用重装插件。运行中的 DSH 保留原版，已下载的更新在没有未结束计划的下次 DSH 启动时生效。
