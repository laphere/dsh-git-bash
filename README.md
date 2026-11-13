# dsh-git-bash

在 Windows 上向 DSH 工具注册表注册名为 `bash` 的工具，后端**固定为 Git Bash（MSYS2）**。
最小、零依赖的 cordis 插件：运行时只用 `node:` 内置模块，不 import 任何 `@deepseek-ai/*`
（本机 profile 的 node_modules 里这些是断链，import 即崩），工具用普通对象
`ctx.tools.register(...)` 注册。

## 为什么做

- 官方 `@deepseek-ai/dsh-tool-bash` 在 Windows 被显式关闭：本机安装的
  `dsh-base/cordis.patch.yml` 第 281–283 行是
  `disabled: !!js process.platform === 'win32'`，PTC 三个预设里同样禁用。
- 官方执行器 `@deepseek-ai/dsh-bash-local` 硬编码 `spawn ['bash','-c',command]`，
  靠 PATH 解析；本机 PATH 上的 bash 是 **WSL 的 `C:\Windows\System32\bash.exe`**，
  照官方那条路走会把命令丢进 Linux。所以必须显式指定并校验 Git Bash 路径。
- 本机 Git for Windows 在 `D:\Program Files\Git`（git 2.56.1.windows.1，
  bash = `D:\Program Files\Git\bin\bash.exe`）。

## shell 解析（apply 时解析一次）

照 Claude Code 的检测链，全不命中则抛出明确错误并提示设置 `DSH_BASH_PATH`：

1. 环境变量 `DSH_BASH_PATH`
2. `C:\Program Files\Git\bin\bash.exe`
3. `C:\Program Files (x86)\Git\bin\bash.exe`
4. 遍历 PATH+PATHEXT 找 `git` → `join(git目录, '..', '..', 'bin', 'bash.exe')`

每个候选都做探针校验，**用来拒绝 WSL**：

- `--version` 必须退出 0，且不得含 `linux-gnu`（WSL 实测输出
  `GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)`）；
- `uname -o` 必须报 `Msys`（WSL 报 `GNU/Linux`，独立 Cygwin 报 `Cygwin`，都拒）；
- `uname` 不可用时以 `--version` 三元组 `pc-msys`/`pc-cygwin` 兜底。

> **与任务书的偏差（有意的）**：任务书背景写「--version 输出必须含 msys（本机
> 5.2.26）」。实测 2026-11-13，本机 `D:\Program Files\Git\bin\bash.exe` 已是
> bash 5.3.15，`--version` 报 `x86_64-pc-cygwin`（Git for Windows 5.3+ 的三元组
> 就是这样），**不含 msys**；`uname -o` 才报 `Msys`。若坚持原判定，本机会拒绝
> 唯一可用的 Git Bash。故判定改为 `uname -o` 为主、`--version` 三元组兜底——
> WSL 在两条路上仍被拒，Cygwin（`uname -o` = `Cygwin`）也被拒。

## 工具规格

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `command` | string 必填 | 非空；要执行的 bash 命令 |
| `description` | string 必填 | 5–10 个词的主动语态描述（UI 展示） |
| `workdir` | string 可选 | 相对路径按会话工作目录解析；缺省用会话工作目录 |
| `timeoutMs` | number 可选 | 默认 120000，上限 600000 |

- 输出 `{ exitCode:number, stdout:string, stderr:string, timedOut:boolean }`；
  每流 **64 KiB** 上限，超出保留尾部并加 `[truncated: kept the last N of M bytes]` 提示；
  UTF-8 解码；**非零退出码是正常结果，不是工具错误**。
- render：stdout + `[stderr]` 段 + `[exit code: N]`；超时加 `[timed out after N ms]`。
- 执行：每次调用新进程 `<bash> --noprofile --norc -c <command>`（`shell:false`）；
  env 继承宿主 `process.env`，追加 `TERM=dumb`、`NO_COLOR=1`、`PAGER=cat`、`GIT_PAGER=cat`。
- 超时：先 `kill`，2 秒后仍在则 `taskkill /T /F /PID` 杀进程树。
- cwd：`workdir` 解析后；否则 `ctx.workingDirectory.ensure(exec.agent)` 包 try/catch，
  兜底 `process.cwd()`。

## 安装（三步）

1. `C:\Users\laphe\.dsh\profiles\desktop\package.json` 两处各加一行：

   ```jsonc
   {
     "dsh": {
       "profile": {
         "bundles": [
           // ...原有条目...
           "dsh-git-bash"          // ← 追加
         ]
       }
     },
     "dependencies": {
       // ...原有条目...
       "dsh-git-bash": "link:D:/MyWorkspaces/myProject/dsh-git-bash"   // ← 追加
     }
   }
   ```

2. 在 profile 目录跑 `pnpm install`（或走桌面端 **Plugins** 面板安装本地目录）。
3. 重启 DSH。

## 验证

- 安装前自测（13 项，应全绿）：

  ```
  cd D:\MyWorkspaces\myProject\dsh-git-bash
  node test/self-test.mjs
  ```

  覆盖：解析出 Git Bash（`uname -o` = Msys）、WSL bash 被拒、DSH_BASH_PATH 优先、
  echo/stderr/UTF-8、退出码透传、workdir、缺失 workdir 报错、64 KiB 截断、超时击杀。
- 重启后：新会话让模型调一次 `bash`（如 `echo ok`）；或用 host Inspect 的
  `Tool/listTools` 确认 `bash` 出现在工具列表；**Plugins** 面板应显示
  `dsh-git-bash` 行为 enabled。

## 卸载 / 回滚

1. 从 profile `package.json` 删掉上面两处（bundles 行 + dependencies 行）；
2. （可选）profile 目录再跑一次 `pnpm install` 清掉 link；
3. 重启 DSH。

仓库目录 `D:\MyWorkspaces\myProject\dsh-git-bash` 可直接整删，不牵连其它仓库。
官方 `tool-bash` 在 win32 本来就是禁用状态，回滚后回到现状（只有 pwsh）。

## 故障排查

- 报 `dsh-git-bash: no usable Git Bash (MSYS) bash.exe found.` →
  设置用户级环境变量 `DSH_BASH_PATH` 指向 bash.exe（如
  `D:\Program Files\Git\bin\bash.exe`），重启 DSH。
- 若未来有人在 Windows 手动启用官方 `tool-bash` 行，会与本插件重名冲突
  （registry 报 `tool "bash" is already registered`）——二选一，保留其一。
- Windows `process.env` 大小写坑：env 块里是 `Path`，`{...process.env}` 摊平成
  普通对象后 `PATH` 读不到（普通对象大小写敏感）。本插件内部对 PATH/PATHEXT/
  DSH_BASH_PATH 做了大小写不敏感读取；自测脚本用原型视图规避。

## 其它

- PTC / 预设可见性研究（装完重启后若模型看不到 bash 该查什么、要不要挂预设）：
  见 [notes/visibility.md](notes/visibility.md)。结论：**不需要改预设**。
