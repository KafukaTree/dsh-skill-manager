<img src="https://raw.githubusercontent.com/KafukaTree/dsh-skill-manager/v0.3.4/icon.svg" alt="技能管理器的魔法书标志" width="80" height="80">

# DSH 技能管理器

在 DeepSeek Harness 侧栏集中查看 Agent 技能。打开管理器即可浏览跨工作区共用的全局技能，也可以按工作区和模式查看每项技能的来源与调用方式。

## 安装

打开 DSH 的「插件」→「添加插件」，输入完整的 npm 包名，然后安装。已在 DSH 桌面版 `0.2.3-alpha.3` 验证。

```text
@kafukatree/dsh-skill-manager
```

需要单独的安装包时，从 GitHub Releases 下载 `.tgz`，在 DSH 中用文件的本地路径安装。安装成功后，从侧栏打开「技能管理器」。[npm 包](https://www.npmjs.com/package/@kafukatree/dsh-skill-manager) · [下载安装包](https://github.com/KafukaTree/dsh-skill-manager/releases/latest)

## 使用

- **查找技能**　「工作区」菜单首项是「全局技能」。带有「项目技能」标记的工作区，其本地技能会单独列在列表顶部的「项目技能」分组。下方仍可浏览全局技能，也可以按模式、名称或调用方式筛选。
- **列表排序**　「默认排序」把每个分组中已开启的技能排在前面，同一状态按最近更新时间排列。「名称 A–Z」和「名称 Z–A」只按名称排列。
- **导入技能**　展开「添加技能」旁的箭头，可以选本地 Markdown、技能目录或压缩包，也可以从 Claude Code、Codex、Gemini CLI 或公开 GitHub 仓库导入。核对预览后，选择保存位置。
- **创建技能**　选择「让 Agent 创建技能」，在新会话的 `/skill-creator` 草稿中补上需求并发送。从「全局技能」发起时，草稿会指定 DSH 个人技能目录。从具体工作区发起时，默认在该项目中创建。
- **管理自己的技能**　可以管理技能目录、调整调用方式，或在删除后恢复自己的技能和工具包。

## 本地开发

使用 Node.js 22.19 或更高版本。在仓库根目录执行下面两条命令即可构建浏览器端。安装包包含编译好的客户端。

```sh
npm ci
npm run build
```

在 DSH 工作区中运行 `npm test`，集成测试会使用本机安装的 DSH Host 库。

常规构建直接使用仓库中的设计资源。如果修改了[界面画板](./design/skill-manager.pen)，请使用 Python 3.10+ 和 Pen CLI（已验证 0.3.17）重新导出并核对结果。将 `pen` 加入 `PATH`，或用 `PENX_PEN_CLI` 指定本机可执行文件。

```sh
python3 scripts/export-design.py
npm run design:check
npm run build
```

## 许可

插件源码和原创黑白标志采用 MIT 许可证。界面控件使用 Lucide 图标，相关版权和许可随包分发。[MIT](./LICENSE) · [Lucide 与 Feather](./LICENSE-lucide.txt)
