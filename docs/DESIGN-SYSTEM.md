# Marvelous Docs 前端统一设计规范（Design System）

本规范是项目所有 UI 组件、布局、样式与动效的**单一权威约束**（配合 `styles/tokens.css` 与 `apps/web/test/design-system.test.ts` 自动守卫执行）。任何新增组件或重构改动都必须遵守本规范，不得在局部页面另起一套尺寸、圆角、断点或动画规则。

---

## 1. 布局规范（Layout）

### 1.1 断点体系（Breakpoints）
- **视口断点收敛为 3 档**，禁止继续新增零散像素断点（`390px`、`420px`、`680px`、`820px`、`1024px`、`1180px` 等历史断点逐步向这 3 档收口）：
  - `mobile`：`max-width: 600px`（手机单列、底部 Tab Bar、全宽抽屉）
  - `tablet`：`max-width: 960px`（平板/窄窗、可收起侧栏）
  - `desktop`：`min-width: 961px`（桌面三栏或停靠工作区）
- **局部自适应优先用 Container Query**：工具栏、顶部栏、编辑器卡片、弹窗内部排版必须测量自身容器宽度，不得用视口断点猜测侧栏开关后的可用宽度：
  - `@container editor-column`：按 `860px / 760px / 610px / 525px / 350px` 五档渐进折叠次要分组到 `.tb-more`，保留高频核心排版按钮。
  - `@container topbar`：按 `680px / 560px` 两档折叠上级面包屑与保存状态提示，防止与标题、协作者和操作按钮重叠。

### 1.2 空间网格（4px Grid）
所有内边距、外边距与栅格间距从 `tokens.css` 的 4px 基准阶梯取用：
- `--space-1: 4px` / `--space-2: 8px` / `--space-3: 12px` / `--space-4: 16px` / `--space-5: 20px` / `--space-6: 24px` / `--space-8: 32px`。

### 1.3 应用壳体槽位（Shell Layout Contract）
- 左侧导航栏：`--shell-sidebar-w`（`254px`）
- 顶部栏：`--shell-topbar-h`（`56px`）
- 主内容区：`minmax(0, 1fr)`（必须允许 `min-width: 0` 收缩，防止长内容撑破横向滚动）
- 右侧辅助槽位（同屏互斥，禁止三栏并排挤压正文）：
  - 统一工作台 / 评论 / 历史面板：`--shell-panel-w`（`304px`）
  - AI 助手停靠栏：`clamp(340px, 32vw, 440px)`

---

## 2. 样式与 Token 规范（Tokens & Styling）

### 2.1 色彩与主题边界
- **严禁裸色值**：组件 CSS 中禁止出现 `#hex` 或非渠道变量 `rgba(数字...)`，全部走 `tokens.css` 与 `themes.css` 的语义变量（由 `test/theme.test.ts` 强制校验）。
- **双主题同构原则**：`paper` 与 `handdrawn` 主题共享**完全一致**的布局、盒模型与排版几何；`handdrawn-*.css` 只允许声明画皮属性（颜色、背景纹理、阴影、手绘圆角），禁止改写宽高、间距、字号或网格结构（由 `test/theme-layout.test.ts` 强制校验）。

### 2.2 字号阶梯（Type Scale）
统一使用 7 档语义字号变量：
- `--text-xs: 11px`（角标、辅助时间、次级元信息）
- `--text-sm: 12px`（按钮、菜单项、导航条目、提示文案）
- `--text-md: 13px`（工具列表项、表单标签、次级标题）
- `--text-base: 14px`（正文字号基准）
- `--text-lg: 16px`（卡片标题、弹窗副标题）
- `--text-xl: 20px`（页面/弹窗主标题）
- `--text-display: 28px`（首页/空状态展示标题）

### 2.3 控件尺寸与图标槽位
- **控件高度 3 档**（移动端触控区域最小 `--control-touch: 44px`）：
  - `--control-sm: 28px`（紧凑图标按钮、批量条按钮）
  - `--control-md: 32px`（标准按钮、输入框、AI 控制行）
  - `--control-lg: 36px`（主要操作按钮、列表项）
- **图标尺寸 4 档**：
  - `--icon-xs: 14px` / `--icon-sm: 16px` / `--icon-md: 18px` / `--icon-lg: 24px`
  - 使用 `<ArtIcon size="xs|sm|md|lg" />` 显式声明尺寸，禁止依赖全局默认 `28px` 造成侧栏/按钮内图标撑大。

### 2.4 圆角与手绘圆角
- 基础圆角：`--radius-xs (5px)`、`--radius-sm (7px)`、`--radius-md (10px)`、`--radius-lg (14px)`、`--radius-xl (20px)`、`--radius-pill (999px)`。
- 手绘主题控件圆角统一收口为 `--radius-hand-sm`（`6px 8px 5px 7px`）与 `--radius-hand-md`（`8px 11px 7px 10px`），禁止继续在各文件中手写随机 4 值圆角。

---

## 3. UI 组件原语规范（`apps/web/src/components/ui/`）

所有跨模块复用的基础 UI 控件必须统一收口在 `components/ui/`，保持**零业务依赖**（禁止导入 `pages/` 或 `components/editor/`）：

| 原语 | 职责与使用规则 |
| --- | --- |
| `Button` | 所有普通文字按钮统一入口，支持 `variant="primary \| secondary \| ghost \| danger"` 与 `size="sm \| md \| lg"`，禁止新页面裸写 `<button className="primary-btn">` 之外的新变体 |
| `IconButton` | 所有纯图标按钮统一入口，强制要求 `label`（自动生成 `aria-label` 与 `title`），支持 `size="sm \| md \| lg"` 与 `variant="ghost \| subtle \| danger"` |
| `Badge` | 计数、状态、快捷键标签（`tone="neutral \| accent \| success \| warning \| danger"`） |
| `EmptyState` | 空列表、空搜索、空评论统一居中空状态模板（支持 `compact` 模式） |
| `ArtIcon` | 双主题图标槽位（`size="xs \| sm \| md \| lg"`），手绘主题加载 `.webp`，纸本主题自动切回 Lucide 矢量图标 |
| `Popover` | 全站唯一浮动菜单容器（Portal + 视口防裁切 + 焦点返回 + 定位后单帧展开） |
| `Dialog` | 全站唯一确认/输入模态对话框 |
| `Select` | 全站唯一下拉选择器 |

---

## 4. 动效与性能规范（Motion：适度手绘动感）

以**「零阻塞交互 + 轻量手绘温度」**为核心原则，所有交互反馈控制在 `<= 160ms`：

1. **时长上限与 JS/CSS 同步**（由 `test/design-system.test.ts` 与 `test/structure.test.ts` 强制校验）：
   - `--duration-instant: 70ms`（按压缩放 `--press-transform`）
   - `--duration-fast: 120ms`（悬停变色、Popover 展开、气泡工具条、右侧栏滑动）
   - `--duration-base: 160ms`（手绘纸张落位 `handdrawn-settle`、弹窗出现）
   - `--duration-slow: 220ms` / `--duration-lazy: 320ms`（仅限非交互阻塞的大场景或辅助装饰）
2. **手绘动感边界**：保留轻量纸张落位（`handdrawn-settle`：`translateY(6px)` + `rotate(-0.3deg)`，160ms 轻量弹簧）与按压反馈，**绝不阻塞点击与输入**。
3. **零卡顿 / 零闪烁铁律**：
   - 导航切页（首页/文档/搜索/管理中心）与右侧面板切换 Tab（工作台/评论/历史）**同步直出**，禁止在高频点击路径上使用 `document.startViewTransition` 全屏快照或全区块 `opacity: 0` 淡入。
   - `Popover` 必须在测量定位完成（`.is-positioned`）后单帧展开，**禁止菜单项逐行 `opacity: 0` 延迟闪烁**。
   - 浮层与工具条**禁止使用高开销 `backdrop-filter: blur(>=12px)`**（在平铺纸纹底图上会引起 GPU 回读卡顿）。
   - 仅动画 `transform` / `opacity` / `translate` / `rotate`，入场强制 `animation-fill-mode: backwards`，并完整响应 `prefers-reduced-motion`（`--motion-scale: 0`）。

---

## 5. 自动化守卫与渐进迁移

- **守卫测试**：
  - `apps/web/test/design-system.test.ts`：校验所有设计 Token、动效时长上限与 JS/CSS 同步、禁止重度 `backdrop-filter`、8 个基础 UI 原语完整性与规范文档链接。
  - `apps/web/test/theme.test.ts` & `theme-layout.test.ts`：校验无裸色、AA 对比度与双主题几何同构。
  - `apps/web/test/motion-tokens.test.ts` & `structure.test.ts`：校验分层导入、无硬编码时长/缓动、入场动画 `backwards` 填充。
- **渐进迁移原则**：所有新功能必须 100% 使用本规范 Token 与 `components/ui/` 原语；存量模块每次触及对应界面时顺带收敛旧类名为原语与语义变量，严禁反向新增一次性样式副本。
